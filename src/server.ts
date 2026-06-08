import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

type BrowserConfig = {
  name: string;
  command: string;
  processName: string;
};

type AppConfig = {
  port?: number;
  fingerprint?: FingerprintConfig;
  googleBrowser?: BrowserConfig;
  browsers: BrowserConfig[];
};

type BrowserState = {
  currentIndex: number;
  currentName: string;
  activeBrowserName: string;
  activeBrowserType: "queue" | "google";
  activeBrowserIndex: number | null;
  updatedAt: string | null;
  openCliExtension: OpenCliExtensionStatus;
  fingerprint: BrowserFingerprint | null;
};

type OpenCliExtensionStatus = {
  connected: boolean;
  version: string | null;
  profiles: string[];
};

type FingerprintConfig = {
  enabled: boolean;
};

type BrowserFingerprint = {
  userAgent: string;
  acceptLanguage: string;
  windowSize: string;
  windowPosition: string;
  deviceScaleFactor: number;
  webRtcPolicy: string;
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
const FINGERPRINTS_PATH = `${DATA_DIR}/fingerprints.json`;
const PROCESS_CLOSE_TIMEOUT_MS = 15000;
const PROCESS_CLOSE_POLL_MS = 500;
const BROWSER_LAUNCH_TIMEOUT_MS = 3000;
const BROWSER_APPEAR_TIMEOUT_MS = 15000;
const BROWSER_APPEAR_POLL_MS = 500;
const WINDOWS_PROGRAM_TIMEOUT_MS = 10000;
const OPENCLI_EXTENSION_TIMEOUT_MS = 120000;
const SERVER_IDLE_TIMEOUT_SECONDS = 60;
const START_COMMAND_PATTERN = /^start\s+""\s+"([^"]+)"\s*(.*)$/i;
const SESSION_FILE_PATTERN = /^(Session|Tabs)_/;
const TAB_GROUP_SESSION_COMMAND_IDS = new Set([25, 27]);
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

type FingerprintStore = Record<string, BrowserFingerprint>;

type BrowserProcess = {
  processId: number;
  parentProcessId: number;
};

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.7680.177 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.7680.177 Safari/537.36 Edg/146.0.0.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 Edg/145.0.0.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36"
];

const ACCEPT_LANGUAGES = [
  "zh-CN,zh;q=0.9,en;q=0.8",
  "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
  "zh-CN,zh;q=0.9",
  "en-US,en;q=0.9,zh-CN;q=0.8",
  "en-US,en;q=0.9",
  "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
  "ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7",
  "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7"
];
const WINDOW_SIZES = [
  { width: 1280, height: 720 },
  { width: 1280, height: 800 },
  { width: 1365, height: 768 },
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1470, height: 956 },
  { width: 1536, height: 864 },
  { width: 1536, height: 960 },
  { width: 1600, height: 900 },
  { width: 1680, height: 945 },
  { width: 1680, height: 1050 }
];
const DEVICE_SCALE_FACTORS = [0.66, 0.75, 0.9, 1];
const WEBRTC_POLICIES = ["default", "default_public_interface_only", "default_public_and_private_interfaces", "disable_non_proxied_udp"];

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

  const browser = {
    name: name.trim(),
    command: command.trim(),
    processName: processName.trim()
  };

  if (!browserUserDataDir(browser)) {
    throw new AppError(`browsers[${index}].command must include --user-data-dir for safe process matching`, {
      status: 500,
      code: "INVALID_BROWSER_CONFIG"
    });
  }

  return browser;
}

function validateFingerprintConfig(value: unknown): FingerprintConfig {
  if (value === undefined) {
    return { enabled: true };
  }

  if (!isRecord(value)) {
    throw new AppError("config.fingerprint must be an object", {
      status: 500,
      code: "INVALID_CONFIG"
    });
  }

  return {
    enabled: value.enabled !== false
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
  const googleBrowser = raw.googleBrowser;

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

  if (googleBrowser === undefined) {
    throw new AppError("config.googleBrowser is required", {
      status: 500,
      code: "GOOGLE_BROWSER_NOT_CONFIGURED"
    });
  }

  return {
    port: port as number,
    fingerprint: validateFingerprintConfig(raw.fingerprint),
    googleBrowser: validateBrowser(googleBrowser, -1),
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
    const activeBrowserName = raw.activeBrowserName;
    const activeBrowserType = raw.activeBrowserType;
    const activeBrowserIndex = raw.activeBrowserIndex;
    const updatedAt = raw.updatedAt;
    const openCliExtension = raw.openCliExtension;
    const fingerprint = raw.fingerprint;

    if (!Number.isInteger(currentIndex) || typeof currentName !== "string") {
      return null;
    }

    return {
      currentIndex: currentIndex as number,
      currentName,
      activeBrowserName: typeof activeBrowserName === "string" ? activeBrowserName : currentName,
      activeBrowserType: activeBrowserType === "google" ? "google" : "queue",
      activeBrowserIndex:
        activeBrowserIndex === null || Number.isInteger(activeBrowserIndex) ? (activeBrowserIndex as number | null) : (currentIndex as number),
      updatedAt: typeof updatedAt === "string" ? updatedAt : null,
      openCliExtension: isRecord(openCliExtension)
        ? {
            connected: openCliExtension.connected === true,
            version: typeof openCliExtension.version === "string" ? openCliExtension.version : null,
            profiles: Array.isArray(openCliExtension.profiles)
              ? openCliExtension.profiles.filter((profile): profile is string => typeof profile === "string")
              : []
          }
        : {
            connected: false,
            version: null,
            profiles: []
          },
      fingerprint: parseFingerprintState(fingerprint)
    };
  } catch {
    return null;
  }
}

function parseFingerprintState(value: unknown): BrowserFingerprint | null {
  if (!isRecord(value)) {
    return null;
  }

  if (
    typeof value.userAgent !== "string" ||
    typeof value.acceptLanguage !== "string" ||
    typeof value.windowSize !== "string" ||
    typeof value.windowPosition !== "string" ||
    typeof value.deviceScaleFactor !== "number" ||
    typeof value.webRtcPolicy !== "string"
  ) {
    return null;
  }

  return {
    userAgent: value.userAgent,
    acceptLanguage: value.acceptLanguage,
    windowSize: value.windowSize,
    windowPosition: value.windowPosition,
    deviceScaleFactor: value.deviceScaleFactor,
    webRtcPolicy: value.webRtcPolicy
  };
}

async function readFingerprintStore(): Promise<FingerprintStore> {
  const file = Bun.file(FINGERPRINTS_PATH);

  if (!(await file.exists())) {
    return {};
  }

  try {
    const raw = await file.json();

    if (!isRecord(raw)) {
      return {};
    }

    const store: FingerprintStore = {};

    for (const [browserName, fingerprint] of Object.entries(raw)) {
      const parsed = parseFingerprintState(fingerprint);

      if (parsed) {
        store[browserName] = parsed;
      }
    }

    return store;
  } catch {
    return {};
  }
}

async function writeFingerprintStore(store: FingerprintStore): Promise<void> {
  await ensureDataDir();
  await Bun.write(FINGERPRINTS_PATH, `${JSON.stringify(store, null, 2)}\n`);
}

function fingerprintsAreEqual(left: BrowserFingerprint | null, right: BrowserFingerprint | null): boolean {
  if (!left || !right) {
    return false;
  }

  return (
    left.userAgent === right.userAgent &&
    left.acceptLanguage === right.acceptLanguage &&
    left.windowSize === right.windowSize &&
    left.windowPosition === right.windowPosition &&
    left.deviceScaleFactor === right.deviceScaleFactor &&
    left.webRtcPolicy === right.webRtcPolicy
  );
}

function stateIsValid(state: BrowserState | null, config: Required<AppConfig>): state is BrowserState {
  if (!state) {
    return false;
  }

  return state.currentIndex >= 0 && state.currentIndex < config.browsers.length;
}

async function writeState(
  index: number,
  browser: BrowserConfig,
  openCliExtension: OpenCliExtensionStatus,
  fingerprint: BrowserFingerprint | null,
  activeBrowserType: "queue" | "google",
  activeBrowserIndex: number | null
): Promise<BrowserState> {
  const state: BrowserState = {
    currentIndex: index,
    currentName: browser.name,
    activeBrowserName: browser.name,
    activeBrowserType,
    activeBrowserIndex,
    updatedAt: new Date().toISOString(),
    openCliExtension,
    fingerprint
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
    args: parseCommandArgs(match[2].trim())
  };
}

function parseCommandArgs(args: string): string[] {
  if (args === "") {
    return [];
  }

  const result: string[] = [];
  let current = "";
  let quote: string | null = null;

  for (const char of args) {
    if ((char === `"` || char === "'") && quote === null) {
      quote = char;
      current += char;
      continue;
    }

    if (char === quote) {
      quote = null;
      current += char;
      continue;
    }

    if (/\s/.test(char) && quote === null) {
      if (current !== "") {
        result.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  if (current !== "") {
    result.push(current);
  }

  return result.map((arg) => arg.replace(/^([^=]+)=["'](.+)["']$/, "$1=$2"));
}

function randomItem<T>(items: T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

function getScreenBounds(): { width: number; height: number } {
  const width = Number(process.env.TURN_BROWSER_SCREEN_WIDTH);
  const height = Number(process.env.TURN_BROWSER_SCREEN_HEIGHT);

  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
    return {
      width,
      height
    };
  }

  return {
    width: 1920,
    height: 1040
  };
}

function createWindowSize(): string {
  const screen = getScreenBounds();
  const safeWidth = Math.max(800, screen.width - 16);
  const safeHeight = Math.max(600, screen.height - 16);
  const candidates = WINDOW_SIZES.map((size) => ({
    width: Math.min(size.width, safeWidth),
    height: Math.min(size.height, safeHeight)
  })).filter((size) => size.width <= safeWidth && size.height <= safeHeight);
  const selected = randomItem(candidates);

  return `${selected.width},${selected.height}`;
}

function createRandomFingerprint(): BrowserFingerprint {
  return {
    userAgent: randomItem(USER_AGENTS),
    acceptLanguage: randomItem(ACCEPT_LANGUAGES),
    windowSize: createWindowSize(),
    windowPosition: "0,0",
    deviceScaleFactor: randomItem(DEVICE_SCALE_FACTORS),
    webRtcPolicy: randomItem(WEBRTC_POLICIES)
  };
}

function createFingerprint(previous: BrowserFingerprint | null): BrowserFingerprint {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const fingerprint = createRandomFingerprint();

    if (!fingerprintsAreEqual(fingerprint, previous)) {
      return fingerprint;
    }
  }

  const fallback = createRandomFingerprint();
  return {
    ...fallback,
    windowPosition: fallback.windowPosition === "0,0" ? "1,1" : "0,0"
  };
}

function removeArgByPrefixes(args: string[], prefixes: string[]): string[] {
  return args.filter((arg) => !prefixes.some((prefix) => arg === prefix || arg.startsWith(`${prefix}=`)));
}

function applyFingerprintArgs(args: string[], fingerprint: BrowserFingerprint | null): string[] {
  if (!fingerprint) {
    return args;
  }

  const baseArgs = removeArgByPrefixes(args, [
    "--user-agent",
    "--accept-lang",
    "--window-size",
    "--window-position",
    "--force-device-scale-factor",
    "--force-webrtc-ip-handling-policy"
  ]);

  return [
    ...baseArgs,
    `--user-agent=${fingerprint.userAgent}`,
    `--accept-lang=${fingerprint.acceptLanguage}`,
    `--window-size=${fingerprint.windowSize}`,
    `--window-position=${fingerprint.windowPosition}`,
    `--force-device-scale-factor=${fingerprint.deviceScaleFactor}`,
    `--force-webrtc-ip-handling-policy=${fingerprint.webRtcPolicy}`
  ];
}

async function runWindowsCommandText(command: string, timeoutMs = WINDOWS_PROGRAM_TIMEOUT_MS): Promise<{ exitCode: number | "timeout"; stdout: string }> {
  const process = Bun.spawn(["cmd.exe", "/d", "/s", "/c", command], {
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

function parseOpenCliStatus(stdout: string): OpenCliExtensionStatus {
  const extensionMatch = stdout.match(/Extension:\s+connected(?:\s+\(([^)]+)\))?/i);
  const bulletProfiles = Array.from(stdout.matchAll(/^\s*(?:•|-)\s+([^:\s]+):\s+connected\b/gim)).map((match) => match[1]);
  const inlineProfiles =
    stdout
      .match(/^Profiles:\s+(.+)$/im)?.[1]
      ?.split(",")
      .map((profile) => profile.trim().split(/\s+/)[0])
      .filter(Boolean) ?? [];

  return {
    connected: Boolean(extensionMatch),
    version: extensionMatch?.[1] ?? null,
    profiles: bulletProfiles.length > 0 ? bulletProfiles : inlineProfiles
  };
}

async function readOpenCliStatus(): Promise<OpenCliExtensionStatus> {
  const { exitCode, stdout } = await runWindowsCommandText("opencli daemon status");

  if (exitCode === "timeout") {
    throw new AppError("timed out while reading OpenCLI daemon status", {
      status: 500,
      code: "OPENCLI_STATUS_TIMEOUT"
    });
  }

  if (exitCode !== 0) {
    throw new AppError("failed to read OpenCLI daemon status", {
      status: 500,
      code: "OPENCLI_STATUS_FAILED"
    });
  }

  return parseOpenCliStatus(stdout);
}

async function waitForOpenCliExtension(): Promise<OpenCliExtensionStatus> {
  const deadline = Date.now() + OPENCLI_EXTENSION_TIMEOUT_MS;
  let lastStatus: OpenCliExtensionStatus = {
    connected: false,
    version: null,
    profiles: []
  };

  while (Date.now() < deadline) {
    lastStatus = await readOpenCliStatus();

    if (lastStatus.connected) {
      return lastStatus;
    }

    await sleep(PROCESS_CLOSE_POLL_MS);
  }

  throw new AppError("OpenCLI extension is not connected after browser launch", {
    status: 500,
    code: "OPENCLI_EXTENSION_NOT_CONNECTED"
  });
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

function quotePowerShellString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function browserLaunchSpec(browser: BrowserConfig): LaunchSpec {
  return parseLaunchSpec(browser.command);
}

function browserUserDataDir(browser: BrowserConfig): string | null {
  const launchSpec = browserLaunchSpec(browser);

  if (launchSpec.kind !== "executable") {
    return null;
  }

  const arg = launchSpec.args.find((value) => value === "--user-data-dir" || value.startsWith("--user-data-dir="));

  if (!arg) {
    return null;
  }

  if (arg === "--user-data-dir") {
    return null;
  }

  return arg.slice("--user-data-dir=".length);
}

function browserProfileDirectory(browser: BrowserConfig): string {
  const launchSpec = browserLaunchSpec(browser);

  if (launchSpec.kind !== "executable") {
    return "Default";
  }

  const arg = launchSpec.args.find((value) => value === "--profile-directory" || value.startsWith("--profile-directory="));

  if (!arg || arg === "--profile-directory") {
    return "Default";
  }

  return arg.slice("--profile-directory=".length);
}

async function removeSavedTabGroupSyncData(profilePath: string): Promise<void> {
  const syncLevelDbPath = join(profilePath, "Sync Data", "LevelDB");
  await rm(syncLevelDbPath, { recursive: true, force: true });
  await mkdir(syncLevelDbPath, { recursive: true });
}

async function removeSessionTabGroupCommands(profilePath: string): Promise<number> {
  const sessionsPath = join(profilePath, "Sessions");
  let entries;

  try {
    entries = await readdir(sessionsPath, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return 0;
    }

    throw error;
  }

  let removedCount = 0;

  for (const entry of entries) {
    if (!entry.isFile() || !SESSION_FILE_PATTERN.test(entry.name)) {
      continue;
    }

    const sessionPath = join(sessionsPath, entry.name);
    const bytes = await readFile(sessionPath);

    if (bytes.length < 8 || bytes.subarray(0, 4).toString("ascii") !== "SNSS") {
      continue;
    }

    const chunks: Buffer[] = [bytes.subarray(0, 8)];
    let offset = 8;
    let removedFromFile = 0;

    while (offset + 3 <= bytes.length) {
      const size = bytes.readUInt16LE(offset);

      if (size < 1 || offset + 2 + size > bytes.length) {
        throw new AppError(`invalid browser session file ${sessionPath}`, {
          status: 500,
          code: "INVALID_BROWSER_SESSION"
        });
      }

      const commandId = bytes[offset + 2];
      const recordEnd = offset + 2 + size;

      if (TAB_GROUP_SESSION_COMMAND_IDS.has(commandId)) {
        removedFromFile += 1;
      } else {
        chunks.push(bytes.subarray(offset, recordEnd));
      }

      offset = recordEnd;
    }

    if (offset !== bytes.length) {
      throw new AppError(`invalid browser session file ${sessionPath}`, {
        status: 500,
        code: "INVALID_BROWSER_SESSION"
      });
    }

    if (removedFromFile > 0) {
      await writeFile(sessionPath, Buffer.concat(chunks));
      removedCount += removedFromFile;
    }
  }

  return removedCount;
}

async function cleanBrowserTabGroups(browser: BrowserConfig): Promise<void> {
  const userDataDir = browserUserDataDir(browser);

  if (!userDataDir) {
    return;
  }

  const profilePath = join(userDataDir, browserProfileDirectory(browser));
  await removeSavedTabGroupSyncData(profilePath);
  const removedSessionCommands = await removeSessionTabGroupCommands(profilePath);
  console.log(`Cleaned tab groups for "${browser.name}" (${removedSessionCommands} session commands removed)`);
}

async function findConfiguredBrowserProcesses(browser: BrowserConfig): Promise<BrowserProcess[]> {
  const userDataDir = browserUserDataDir(browser);

  if (!userDataDir) {
    return [];
  }

  const script = [
    `$name = ${quotePowerShellString(browser.processName)};`,
    `$profile = ${quotePowerShellString(userDataDir)};`,
    "Get-CimInstance Win32_Process -Filter \"Name = '$name'\" |",
    "  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($profile) } |",
    "  ForEach-Object { \"$($_.ProcessId),$($_.ParentProcessId)\" }"
  ].join(" ");
  const { exitCode, stdout } = await runWindowsProgramText(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script]);

  if (exitCode !== 0) {
    return [];
  }

  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [processId, parentProcessId] = line.split(",").map((value) => Number(value.trim()));
      return { processId, parentProcessId };
    })
    .filter((process) => Number.isInteger(process.processId) && process.processId > 0 && Number.isInteger(process.parentProcessId));
}

function rootBrowserProcessIds(processes: BrowserProcess[]): number[] {
  const matchedIds = new Set(processes.map((process) => process.processId));

  return processes.filter((process) => !matchedIds.has(process.parentProcessId)).map((process) => process.processId);
}

async function isProcessIdRunning(processId: number): Promise<boolean> {
  const { exitCode, stdout } = await runWindowsProgramText(["tasklist.exe", "/FI", `PID eq ${processId}`, "/NH"]);

  if (exitCode !== 0) {
    return false;
  }

  return stdout.includes(String(processId));
}

async function isConfiguredBrowserRunning(browser: BrowserConfig): Promise<boolean> {
  return (await findConfiguredBrowserProcesses(browser)).length > 0;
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

async function waitForBrowserLaunch(browser: BrowserConfig, launchedProcess: Bun.Subprocess | null): Promise<void> {
  const deadline = Date.now() + BROWSER_APPEAR_TIMEOUT_MS;
  const launchedProcessExit = launchedProcess ? launchedProcess.exited : null;

  while (Date.now() < deadline) {
    if (await isConfiguredBrowserRunning(browser)) {
      return;
    }

    if (launchedProcess?.pid && (await isProcessIdRunning(launchedProcess.pid))) {
      return;
    }

    if (launchedProcessExit) {
      const result = await Promise.race([
        launchedProcessExit.then((exitCode) => ({ kind: "exit" as const, exitCode })),
        sleep(BROWSER_APPEAR_POLL_MS).then(() => ({ kind: "tick" as const }))
      ]);

      if (result.kind === "exit") {
        break;
      }
    } else {
      await sleep(BROWSER_APPEAR_POLL_MS);
    }
  }

  throw new AppError(`browser process ${browser.processName} did not start`, {
    status: 500,
    code: "BROWSER_PROCESS_NOT_STARTED"
  });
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

async function killConfiguredBrowser(browser: BrowserConfig): Promise<void> {
  const initialProcessIds = rootBrowserProcessIds(await findConfiguredBrowserProcesses(browser));

  if (initialProcessIds.length === 0) {
    return;
  }

  for (const processId of initialProcessIds) {
    const exitCode = await runWindowsProgram(["taskkill.exe", "/PID", String(processId), "/F", "/T"]);

    if (exitCode === "timeout") {
      throw new AppError(`timed out while closing browser ${browser.name}`, {
        status: 500,
        code: "BROWSER_CLOSE_COMMAND_TIMEOUT"
      });
    }

    if (exitCode !== 0 && exitCode !== 128) {
      if (!(await isProcessIdRunning(processId))) {
        continue;
      }

      throw new AppError(`failed to close browser ${browser.name}`, {
        status: 500,
        code: "BROWSER_CLOSE_FAILED"
      });
    }
  }

  const deadline = Date.now() + PROCESS_CLOSE_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (!(await isConfiguredBrowserRunning(browser))) {
      return;
    }

    await sleep(PROCESS_CLOSE_POLL_MS);
  }

  throw new AppError(`browser ${browser.name} is still running after close timeout`, {
    status: 500,
    code: "BROWSER_CLOSE_TIMEOUT"
  });
}

async function launchBrowser(browser: BrowserConfig, fingerprint: BrowserFingerprint | null): Promise<void> {
  await killConfiguredBrowser(browser);
  await cleanBrowserTabGroups(browser);

  const launchSpec = parseLaunchSpec(browser.command);
  let launchedProcess: Bun.Subprocess | null = null;

  if (launchSpec.kind === "executable") {
    launchedProcess = Bun.spawn([launchSpec.exePath, ...applyFingerprintArgs(launchSpec.args, fingerprint)], {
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

  await waitForBrowserLaunch(browser, launchedProcess);
}

async function closeAllConfiguredBrowsers(config: Required<AppConfig>): Promise<void> {
  const browsersByProfile = new Map<string, BrowserConfig>();

  for (const browser of [...config.browsers, config.googleBrowser]) {
    const userDataDir = browserUserDataDir(browser);
    const key = userDataDir ?? browser.command;
    browsersByProfile.set(key, browser);
  }

  for (const browser of browsersByProfile.values()) {
    await killConfiguredBrowser(browser);
  }
}

async function openBrowserConfig(
  config: Required<AppConfig>,
  browser: BrowserConfig,
  stateIndex: number,
  activeBrowserType: "queue" | "google",
  activeBrowserIndex: number | null
): Promise<BrowserState> {
  console.log(`Opening ${activeBrowserType} browser "${browser.name}"`);
  const fingerprintStore = await readFingerprintStore();
  const fingerprint = config.fingerprint.enabled ? createFingerprint(fingerprintStore[browser.name] ?? null) : null;
  await launchBrowser(browser, fingerprint);
  const openCliExtension = await waitForOpenCliExtension();
  if (fingerprint) {
    fingerprintStore[browser.name] = fingerprint;
    await writeFingerprintStore(fingerprintStore);
  }
  return await writeState(stateIndex, browser, openCliExtension, fingerprint, activeBrowserType, activeBrowserIndex);
}

async function openBrowserAtIndex(config: Required<AppConfig>, index: number): Promise<BrowserState> {
  const browser = config.browsers[index];

  if (!browser) {
    throw new AppError(`browser index ${index} is not configured`, {
      status: 500,
      code: "INVALID_BROWSER_INDEX"
    });
  }

  console.log(`Opening browser at index [${index}] with name "${browser.name}"`);
  return await openBrowserConfig(config, browser, index, "queue", index);
}

async function openStartupBrowser(config: Required<AppConfig>): Promise<BrowserState> {
  const state = await readState();
  const index = stateIsValid(state, config) ? state.currentIndex : 0;

  if (state?.activeBrowserType === "google" && stateIsValid(state, config)) {
    console.log(`Opening startup Google browser while preserving currentIndex [${index}]`);
    return await openBrowserConfig(config, config.googleBrowser, index, "google", null);
  }

  const browser = config.browsers[index];
  console.log(`Opening startup browser [${index}] "${browser?.name}"`);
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
    const nextBrowser = config.browsers[nextIndex];

    console.log(`Switching from queue index [${currentIndex}] to [${nextIndex}] "${nextBrowser?.name}"`);

    await closeAllConfiguredBrowsers(config);

    return await openBrowserAtIndex(config, nextIndex);
  } finally {
    switchInProgress = false;
  }
}

async function openGoogleBrowser(config: Required<AppConfig>): Promise<BrowserState> {
  if (switchInProgress) {
    throw new AppError("browser switch is already in progress", {
      status: 409,
      code: "SWITCH_IN_PROGRESS"
    });
  }

  switchInProgress = true;

  try {
    const state = await readState();
    const currentIndex = stateIsValid(state, config) ? state.currentIndex : 0;

    console.log(`Opening non-rotating Google browser while preserving currentIndex [${currentIndex}]`);
    await closeAllConfiguredBrowsers(config);
    return await openBrowserConfig(config, config.googleBrowser, currentIndex, "google", null);
  } finally {
    switchInProgress = false;
  }
}

async function currentBrowser(config: Required<AppConfig>): Promise<BrowserState | null> {
  const state = await readState();
  return stateIsValid(state, config) ? state : null;
}

async function closeCurrentBrowser(config: Required<AppConfig>): Promise<void> {
  console.log("Closing all configured browsers");
  await closeAllConfiguredBrowsers(config);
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
  const startTime = Date.now();
  
  // Log incoming request
  console.log(`[${new Date().toISOString()}] ${request.method} ${url.pathname} - IP: ${request.headers.get('x-forwarded-for') || 'unknown'}`);

  try {
    let response: Response;

    if (request.method === "GET" && url.pathname === "/health") {
      response = jsonResponse({ ok: true });
    } else if (request.method === "GET" && url.pathname === "/browser/current") {
      const browserState = await currentBrowser(config);
      if (browserState) {
        console.log(`Current browser: [${browserState.currentIndex}] "${browserState.currentName}"`);
      } else {
        console.log("No active browser");
      }
      response = jsonResponse({ browser: browserState });
    } else if (request.method === "GET" && url.pathname === "/opencli/status") {
      response = jsonResponse({ openCliExtension: await readOpenCliStatus() });
    } else if (request.method === "POST" && url.pathname === "/browser/next") {
      const newState = await switchToNextBrowser(config);
      console.log(`Switched to browser: [${newState.currentIndex}] "${newState.currentName}"`);
      response = jsonResponse({ browser: newState });
    } else if (request.method === "POST" && url.pathname === "/browser/google") {
      const newState = await openGoogleBrowser(config);
      console.log(`Opened Google browser without changing currentIndex: [${newState.currentIndex}]`);
      response = jsonResponse({ browser: newState });
    } else {
      response = jsonResponse(
        {
          error: {
            code: "NOT_FOUND",
            message: "route not found"
          }
        },
        404
      );
    }

    // Log successful response
    const duration = Date.now() - startTime;
    console.log(`[${new Date().toISOString()}] ${request.method} ${url.pathname} - Status: ${response.status} - Duration: ${duration}ms`);
    
    return response;
  } catch (error) {
    // Log error response
    const duration = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.log(`[${new Date().toISOString()}] ${request.method} ${url.pathname} - Error: ${errorMessage} - Duration: ${duration}ms`);
    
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
    idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS,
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
