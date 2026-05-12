# OpenCLI 浏览器轮换服务

这是一个基于 Bun 的本地浏览器轮换 API 服务。服务会按照 `config.json` 中配置的浏览器顺序进行切换：每次调用接口都会打开下一个浏览器，切换到列表末尾后再次从第一个浏览器开始。

服务启动时会读取 `data/state.json`，自动打开上一次使用的浏览器。首次启动或状态文件无效时，会打开配置列表中的第一个浏览器。

## 环境要求

- Windows
- Bun 1.x

检查 Bun 是否可用：

```powershell
bun --version
```

## 安装

```powershell
bun install
```

## 配置

编辑 `config.json`：

```json
{
  "port": 3100,
  "browsers": [
    {
      "name": "Chrome",
      "command": "start \"\" \"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\" --new-window about:blank",
      "processName": "chrome.exe"
    },
    {
      "name": "Edge",
      "command": "start \"\" \"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe\" --new-window about:blank",
      "processName": "msedge.exe"
    }
  ]
}
```

字段说明：

- `port`：API 服务端口。
- `browsers`：浏览器切换顺序。
- `name`：浏览器显示名称。
- `command`：通过 Windows shell 执行的完整启动命令。
- `processName`：切换前用 `taskkill` 关闭并等待退出的进程名。

注意：`processName` 会关闭所有同名进程。例如配置为 `chrome.exe` 时，会关闭所有 Chrome 窗口。

## 启动

```powershell
bun run start
```

也可以直接运行项目根目录的 `start-server.cmd`。

如果端口 `3100` 被占用，请修改 `config.json` 中的 `port`。

正常结束服务时，服务会关闭 `data/state.json` 中记录的当前浏览器。Windows 强制结束进程时可能无法执行退出清理。

只做类型检查：

```powershell
bun run check
```

## API 接口

健康检查：

```powershell
Invoke-RestMethod -Method Get -Uri http://localhost:3100/health
```

查看当前浏览器状态：

```powershell
Invoke-RestMethod -Method Get -Uri http://localhost:3100/browser/current
```

切换到下一个浏览器：

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:3100/browser/next
```

## 状态文件

运行状态保存在 `data/state.json`：

```json
{
  "currentIndex": 0,
  "currentName": "Chrome",
  "updatedAt": null
}
```

服务会根据这个文件在下次启动时恢复上一次打开的浏览器。

## 开发说明

- 服务使用 Bun 原生 `Bun.serve`，没有 Express、Fastify、Elysia 或 Hono 依赖。
- 启动浏览器和关闭进程都通过 Windows shell 执行；切换时会等待旧进程退出后再打开新浏览器。
- 测试接口时如果不想自动打开浏览器，可以临时设置环境变量：

```powershell
$env:TURN_BROWSER_SKIP_AUTOSTART = "1"
bun run start
```
