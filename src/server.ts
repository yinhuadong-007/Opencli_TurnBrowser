import { mkdir } from "node:fs/promises";

type BrowserConfig = {
  name: string;
  command: string;
  processName: string;
};

type AppConfig = {
  port?: number;
  browsers: BrowserConfig[];
};

type BrowserState = {
  currentIndex: number;
  currentName: string;
  updatedAt: string | null;
};

type Server = ReturnType<typeof Bun.serve>;

type AppErrorOptions = {
  status: number;
  code: string;
  cause?: unknown;
};

const CONFIG_PATH = "config.json";
const DATA_DIR = "data";
const STATE_PATH = `${DATA_DIR}/state.json`;
const PROCESS_CLOSE_TIMEOUT_MS = 5000;
const PROCESS_CLOSE_POLL_MS = 250;
const BROWSER_LAUNCH_TIMEOUT_MS = 3000;
const BROWSER_APPEAR_TIMEOUT_MS = 5000;
const WINDOWS_PROGRAM_TIMEOUT_MS = 10000;
const START_COMMAND_PATTERN = /^start\s+""\s+"([^"]+)"\s*(.*)$/i;
let switchInProgress = false;

type LaunchSpec =
  | {
      kind: "executable";
      exePath: string;
      args: string[];
    }
  | {
      kind: "shell";
      command: string;
    };

class AppError extends Error {
  status: number;
  code: string;
  cause?: unknown;

  constructor(message: string, options: AppErrorOptions) {
    super(message);
    this.name = "AppError";
    this.status = options.status;
    this.code = options.code;
    this.cause = options.cause;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8"
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonFile(path: string): Promise<unknown> {
  const file = Bun.file(path);

  if (!(await file.exists())) {
    throw new AppError(`${path} does not exist`, {
      status: 500,
      code: "FILE_NOT_FOUND"
    });
  }

  try {
    return await file.json();
  } catch (error) {
    throw new AppError(`${path} contains invalid JSON`, {
      status: 500,
      code: "INVALID_JSON",
      cause: error
    });
  }
}

function validateBrowser(value: unknown, index: number): BrowserConfig {
  if (!isRecord(value)) {
    throw new AppError(`browsers[${index}] must be an object`, {
      status: 500,
      code: "INVALID_BROWSER_CONFIG"
    });
  }

  const name = value.name;
  const command = value.command;
  const processName = value.processName;

  if (typeof name !== "string" || name.trim() === "") {
    throw new AppError(`browsers[${index}].name is required`, {
      status: 500,
      code: "INVALID_BROWSER_CONFIG"
    });
  }

  if (typeof command !== "string" || command.trim() === "") {
    throw new AppError(`browsers[${index}].command is required`, {
      status: 500,
      code: "INVALID_BROWSER_CONFIG"
    });
  }

  if (typeof processName !== "string" || processName.trim() === "") {
    throw new AppError(`browsers[${index}].processName is required`, {
      status: 500,
      code: "INVALID_BROWSER_CONFIG"
    });
  }

  return {
    name: name.trim(),
    command: command.trim(),
    processName: processName.trim()
  };
}

async function loadConfig(): Promise<Required<AppConfig>> {
  const raw = await readJsonFile(CONFIG_PATH);

  if (!isRecord(raw)) {
    throw new AppError("config.json must contain an object", {
      status: 500,
      code: "INVALID_CONFIG"
    });
  }

  const port = raw.port === undefined ? 3100 : raw.port;
  const browsers = raw.browsers;

  if (!Number.isInteger(port) || (port as number) <= 0 || (port as number) > 65535) {
    throw new AppError("config.port must be an integer from 1 to 65535", {
      status: 500,
      code: "INVALID_CONFIG"
    });
  }

  if (!Array.isArray(browsers) || browsers.length === 0) {
    throw new AppError("config.browsers must contain at least one browser", {
      status: 500,
      code: "NO_BROWSERS_CONFIGURED"
    });
  }

  return {
    port: port as number,
    browsers: browsers.map(validateBrowser)
  };
}

async function ensureDataDir(): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
}

async function readState(): Promise<BrowserState | null> {
  const file = Bun.file(STATE_PATH);

  if (!(await file.exists())) {
    return null;
  }

  try {
    const raw = await file.json();
    if (!isRecord(raw)) {
      return null;
    }

    const currentIndex = raw.currentIndex;
    const currentName = raw.currentName;
    const updatedAt = raw.updatedAt;

    if (!Number.isInteger(currentIndex) || typeof currentName !== "string") {
      return null;
    }

    return {
      currentIndex: currentIndex as number,
      currentName,
      updatedAt: typeof updatedAt === "string" ? updatedAt : null
    };
  } catch {
    return null;
  }
}

function stateIsValid(state: BrowserState | null, config: Required<AppConfig>): state is BrowserState {
  if (!state) {
    return false;
  }

  return (
    state.currentIndex >= 0 &&
    state.currentIndex < config.browsers.length &&
    config.browsers[state.currentIndex]?.name === state.currentName
  );
}

async function writeState(index: number, browser: BrowserConfig): Promise<BrowserState> {
  const state: BrowserState = {
    currentIndex: index,
    currentName: browser.name,
    updatedAt: new Date().toISOString()
  };

  await ensureDataDir();
  await Bun.write(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

async function runWindowsCommand(command: string): Promise<number> {
  const process = Bun.spawn(["cmd.exe", "/d", "/s", "/c", command], {
    stdout: "ignore",
    stderr: "pipe"
  });

  return await process.exited;
}

async function runWindowsCommandWithTimeout(command: string, timeoutMs: number): Promise<number | "timeout"> {
  const process = Bun.spawn(["cmd.exe", "/d", "/s", "/c", command], {
    stdout: "ignore",
    stderr: "pipe"
  });

  const timeout = sleep(timeoutMs).then(() => "timeout" as const);
  const result = await Promise.race([process.exited, timeout]);

  if (result === "timeout") {
    process.kill();
  }

  return result;
}

function parseLaunchSpec(command: string): LaunchSpec {
  const match = command.match(START_COMMAND_PATTERN);

  if (!match) {
    return { kind: "shell", command };
  }

  return {
    kind: "executable",
    exePath: match[1],
    args: match[2].trim() === "" ? [] : match[2].trim().split(/\s+/)
  };
}

async function runWindowsCommandText(command: string): Promise<{ exitCode: number; stdout: string }> {
  const process = Bun.spawn(["cmd.exe", "/d", "/s", "/c", command], {
    stdout: "pipe",
    stderr: "ignore"
  });
  const stdout = await new Response(process.stdout).text();
  const exitCode = await process.exited;

  return { exitCode, stdout };
}

async function runWindowsProgram(command: string[], timeoutMs = WINDOWS_PROGRAM_TIMEOUT_MS): Promise<number | "timeout"> {
  const process = Bun.spawn(command, {
    stdout: "ignore",
    stderr: "ignore"
  });

  const timeout = sleep(timeoutMs).then(() => "timeout" as const);
  const result = await Promise.race([process.exited, timeout]);

  if (result === "timeout") {
    process.kill();
  }

  return result;
}

async function runWindowsProgramText(command: string[], timeoutMs = WINDOWS_PROGRAM_TIMEOUT_MS): Promise<{ exitCode: number | "timeout"; stdout: string }> {
  const process = Bun.spawn(command, {
    stdout: "pipe",
    stderr: "ignore"
  });
  const stdoutPromise = new Response(process.stdout).text();
  const timeout = sleep(timeoutMs).then(() => "timeout" as const);
  const exitCode = await Promise.race([process.exited, timeout]);

  if (exitCode === "timeout") {
    process.kill();
    return { exitCode, stdout: "" };
  }

  const stdout = await stdoutPromise;

  return { exitCode, stdout };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isProcessRunning(processName: string): Promise<boolean> {
  const { exitCode, stdout } = await runWindowsProgramText(["tasklist.exe", "/FI", `IMAGENAME eq ${processName}`, "/NH"]);

  if (exitCode !== 0) {
    return false;
  }

  return stdout.toLowerCase().includes(processName.toLowerCase());
}

async function killBrowserProcess(processName: string): Promise<void> {
  const exitCode = await runWindowsProgram(["taskkill.exe", "/IM", processName, "/F", "/T"]);

  if (exitCode === "timeout") {
    throw new AppError(`timed out while closing browser process ${processName}`, {
      status: 500,
      code: "BROWSER_CLOSE_COMMAND_TIMEOUT"
    });
  }

  if (exitCode !== 0 && exitCode !== 128) {
    throw new AppError(`failed to close browser process ${processName}`, {
      status: 500,
      code: "BROWSER_CLOSE_FAILED"
    });
  }

  const deadline = Date.now() + PROCESS_CLOSE_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (!(await isProcessRunning(processName))) {
      return;
    }

    await sleep(PROCESS_CLOSE_POLL_MS);
  }

  throw new AppError(`browser process ${processName} is still running after close timeout`, {
    status: 500,
    code: "BROWSER_CLOSE_TIMEOUT"
  });
}

async function launchBrowser(browser: BrowserConfig): Promise<void> {
  const launchSpec = parseLaunchSpec(browser.command);

  if (launchSpec.kind === "executable") {
    Bun.spawn([launchSpec.exePath, ...launchSpec.args], {
      detached: true,
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore"
    });
  } else {
    const exitCode = await runWindowsCommandWithTimeout(launchSpec.command, BROWSER_LAUNCH_TIMEOUT_MS);

    if (exitCode !== 0 && exitCode !== "timeout") {
      throw new AppError(`failed to launch browser ${browser.name}`, {
        status: 500,
        code: "BROWSER_LAUNCH_FAILED"
      });
    }
  }

  const deadline = Date.now() + BROWSER_APPEAR_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (await isProcessRunning(browser.processName)) {
      return;
    }

    await sleep(PROCESS_CLOSE_POLL_MS);
  }

  throw new AppError(`browser process ${browser.processName} did not start`, {
    status: 500,
    code: "BROWSER_PROCESS_NOT_STARTED"
  });
}

async function openBrowserAtIndex(config: Required<AppConfig>, index: number): Promise<BrowserState> {
  const browser = config.browsers[index];

  if (!browser) {
    throw new AppError(`browser index ${index} is not configured`, {
      status: 500,
      code: "INVALID_BROWSER_INDEX"
    });
  }

  await launchBrowser(browser);
  return await writeState(index, browser);
}

async function openStartupBrowser(config: Required<AppConfig>): Promise<BrowserState> {
  const state = await readState();
  const index = stateIsValid(state, config) ? state.currentIndex : 0;
  return await openBrowserAtIndex(config, index);
}

async function switchToNextBrowser(config: Required<AppConfig>): Promise<BrowserState> {
  if (switchInProgress) {
    throw new AppError("browser switch is already in progress", {
      status: 409,
      code: "SWITCH_IN_PROGRESS"
    });
  }

  switchInProgress = true;

  try {
  const state = await readState();
  const currentIndex = stateIsValid(state, config) ? state.currentIndex : -1;
  const nextIndex = (currentIndex + 1) % config.browsers.length;
  const previousBrowser = currentIndex >= 0 ? config.browsers[currentIndex] : null;

  if (previousBrowser) {
    await killBrowserProcess(previousBrowser.processName);
  }

  return await openBrowserAtIndex(config, nextIndex);
  } finally {
    switchInProgress = false;
  }
}

async function currentBrowser(config: Required<AppConfig>): Promise<BrowserState | null> {
  const state = await readState();
  return stateIsValid(state, config) ? state : null;
}

async function closeCurrentBrowser(config: Required<AppConfig>): Promise<void> {
  const state = await readState();

  if (!stateIsValid(state, config)) {
    return;
  }

  await killBrowserProcess(config.browsers[state.currentIndex].processName);
}

function errorResponse(error: unknown): Response {
  if (error instanceof AppError) {
    return jsonResponse(
      {
        error: {
          code: error.code,
          message: error.message
        }
      },
      error.status
    );
  }

  console.error(error);
  return jsonResponse(
    {
      error: {
        code: "INTERNAL_ERROR",
        message: "internal server error"
      }
    },
    500
  );
}

async function handleRequest(request: Request, config: Required<AppConfig>): Promise<Response> {
  const url = new URL(request.url);

  try {
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ ok: true });
    }

    if (request.method === "GET" && url.pathname === "/browser/current") {
      return jsonResponse({ browser: await currentBrowser(config) });
    }

    if (request.method === "POST" && url.pathname === "/browser/next") {
      return jsonResponse({ browser: await switchToNextBrowser(config) });
    }

    return jsonResponse(
      {
        error: {
          code: "NOT_FOUND",
          message: "route not found"
        }
      },
      404
    );
  } catch (error) {
    return errorResponse(error);
  }
}

function registerShutdownHandlers(server: Server, config: Required<AppConfig>): void {
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    console.log(`Received ${signal}, closing current browser and stopping server...`);

    try {
      await closeCurrentBrowser(config);
    } catch (error) {
      console.error("Shutdown browser close failed:", error);
    } finally {
      server.stop(true);
      process.exit(0);
    }
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

export async function main(): Promise<void> {
  await ensureDataDir();
  const config = await loadConfig();

  if (process.env.TURN_BROWSER_SKIP_AUTOSTART !== "1") {
    try {
      await openStartupBrowser(config);
    } catch (error) {
      console.error("Startup browser launch failed:", error);
      throw error;
    }
  }

  const server = Bun.serve({
    port: config.port,
    fetch: (request) => handleRequest(request, config)
  });
  registerShutdownHandlers(server, config);

  console.log(`Browser switch API listening on http://localhost:${config.port}`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
