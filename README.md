# OpenCLI Turn Browser

[中文文档](README.zh-CN.md)

一个基于 Bun 的本地浏览器轮换 API 服务。服务会按 `config.json` 中的浏览器顺序切换，每次调用接口打开下一个浏览器；切换到末尾后再次从第一个开始。

服务启动时会读取 `data/state.json`，自动打开上一次使用的浏览器。首次启动或状态无效时，会打开配置列表中的第一个浏览器。

## Requirements

- Windows
- Bun 1.x

检查 Bun：

```powershell
bun --version
```

## Install

```powershell
bun install
```

## Configuration

编辑 `config.json`：

```json
{
  "port": 3100,
  "fingerprint": {
    "enabled": true
  },
  "browsers": [
    {
      "name": "Chrome",
      "command": "start \"\" \"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\" --user-data-dir=\"D:\\A_Tools\\Opencli_TurnBrowser\\profiles\\chrome\" --profile-directory=\"Default\" --new-window about:blank",
      "processName": "chrome.exe"
    },
    {
      "name": "Edge",
      "command": "start \"\" \"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe\" --user-data-dir=\"D:\\A_Tools\\Opencli_TurnBrowser\\profiles\\edge\" --profile-directory=\"Default\" --new-window about:blank",
      "processName": "msedge.exe"
    }
  ]
}
```

字段说明：

- `port`: API 服务端口。
- `browsers`: 浏览器切换顺序。
- `name`: 浏览器显示名称。
- `command`: 通过 Windows shell 执行的完整启动命令。
- `processName`: 切换前用 `taskkill` 关闭并等待退出的进程名。

`--user-data-dir` 用于固定浏览器用户数据目录，浏览器登录状态会保存在该目录中。`profiles/` 已被 `.gitignore` 忽略，不会提交登录数据。

`fingerprint.enabled` 开启后，每次重新打开浏览器都会随机追加一组命令行指纹参数，包括 User-Agent、语言、窗口尺寸、窗口位置、缩放比例和 WebRTC 策略。固定 `--user-data-dir` 会保留账号登录信息。

窗口尺寸会被限制在一屏以内，并默认从屏幕左上角打开。可通过环境变量 `TURN_BROWSER_SCREEN_WIDTH` 和 `TURN_BROWSER_SCREEN_HEIGHT` 覆盖屏幕可用尺寸。

服务会在 `data/fingerprints.json` 中按浏览器名称记录上一次指纹；同一种浏览器下次打开时会避开上一次的完整指纹组合。内置取值池包含多组 Chromium/Edge User-Agent、语言、窗口尺寸、缩放比例和 WebRTC 策略。

注意：命令行参数只能改变部分浏览器指纹，Canvas、WebGL、字体、硬件并发数等深层指纹需要浏览器扩展或专用指纹浏览器支持。

注意：`processName` 会关闭所有同名进程，例如 `chrome.exe` 会关闭所有 Chrome 窗口。

## Usage

启动服务：

```powershell
bun run start
```

也可以直接运行项目根目录的 `start-server.cmd`。

如果端口 `3100` 被占用，请修改 `config.json` 的 `port`。

正常结束服务时，服务会关闭 `data/state.json` 中记录的当前浏览器。Windows 强制结束进程时可能无法执行退出清理。

浏览器启动后，服务会调用 `opencli daemon status` 验证 OpenCLI 扩展是否已连接；未连接时启动或切换会返回错误。

只做类型检查：

```powershell
bun run check
```

## API

健康检查：

```powershell
Invoke-RestMethod -Method Get -Uri http://localhost:3100/health
```

查看当前浏览器状态：

```powershell
Invoke-RestMethod -Method Get -Uri http://localhost:3100/browser/current
```

查看 OpenCLI 扩展连接状态：

```powershell
Invoke-RestMethod -Method Get -Uri http://localhost:3100/opencli/status
```

切换到下一个浏览器：

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:3100/browser/next
```

## State

运行状态保存在 `data/state.json`：

```json
{
  "currentIndex": 0,
  "currentName": "Chrome",
  "updatedAt": null,
  "openCliExtension": {
    "connected": false,
    "version": null,
    "profiles": []
  },
  "fingerprint": null
}
```

服务会根据这个文件在下次启动时恢复上一次浏览器。

## Development Notes

- 服务使用 Bun 原生 `Bun.serve`，没有 Express/Fastify/Elysia/Hono 依赖。
- 服务请求空闲超时设置为 60 秒，避免浏览器关闭、启动和 OpenCLI 扩展连接验证期间触发 Bun 默认 10 秒超时。
- 启动浏览器和关闭进程都通过 Windows shell 执行；切换时会等待旧进程退出后再打开新浏览器。
- 测试接口时如果不想自动打开浏览器，可以临时设置环境变量：

```powershell
$env:TURN_BROWSER_SKIP_AUTOSTART = "1"
bun run start
```
