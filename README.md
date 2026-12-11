# ZhsMastery（智慧树掌握度助手 · 便携版）

单文件桌面程序：`dist/ZhsMastery.exe`（Node SEA 打包，无外部运行时依赖）。配置、浏览器配置和实例信息默认写在 exe 同目录；也可用 `--data-dir` 指定隔离目录。

> 本程序是本地任务面板，不是智慧树上游 API 的替代品。浏览器配置目录会保存平台登录态；登录与任务执行仍通过本机 Edge/Chrome 打开的智慧树页面完成。`--api-only` 只控制本程序不自动打开面板/托盘/标题栏，不改变既有的浏览器页面自动化流程；不导出、不伪造平台签名或 Cookie，也不绕过平台风控。

## 运行环境

- Windows 10/11。
- 本机安装 Microsoft Edge 或 Google Chrome（标准安装路径）。
- 首次登录需要学校 CAS 账号；验证码/二次验证由平台页面自行处理。
- 构建需要 Node.js 22+ 与 `npm i`。

## 启动方式

### 1. 桌面窗口（原有方式，默认）

双击 `dist/ZhsMastery.exe`。程序会：

1. 在本机 `127.0.0.1:39217` 启动本地 HTTP 服务；
2. 用 Edge/Chrome 的 app 模式打开面板；
3. 启动托盘（打开面板 / 退出）；
4. 应用窗口标题栏配色。

已有实例在运行时，再次双击会激活已有面板。数据目录、单实例文件与 `config.json` 行为与旧版一致。

### 2. API-only（无桌面窗口 / 托盘 / 标题栏）

```powershell
dist\ZhsMastery.exe --api-only
dist\ZhsMastery.exe --api-only --data-dir .\zhs-data --port 39218
```

API-only 模式：

- 只启动本地 HTTP 服务，绑定 `127.0.0.1`，不自动打开面板、不启动托盘、不写/应用标题栏脚本；
- 调用 `/api/theme` 也只更新内存主题，不会触碰桌面标题栏；
- 不会打开“应用面板窗口”，但执行登录/扫描/运行时仍会沿用原有 Edge/Chrome 自动化流程，浏览器窗口可能出现；
- 适合本机脚本、CLI、其他本地工具通过 HTTP 调用。

### CLI

```text
ZhsMastery.exe [--api-only] [--data-dir <目录>] [--port <1-65535>]
ZhsMastery.exe --help
ZhsMastery.exe --version
```

| 参数 | 说明 |
|---|---|
| `--api-only` | 仅启动本地 API，不创建桌面面板 / 托盘 / 标题栏 |
| `--data-dir <目录>` | 隔离数据目录；`config.json`、浏览器配置、`instance.json`、`instance.lock` 都在其中 |
| `--port <端口>` | 本地端口，默认 `39217`；只接受 1–65535，始终只绑定 `127.0.0.1` |
| `--help`, `-h` | 显示帮助并退出 0 |
| `--version`, `-v` | 显示版本并退出 0 |

**端口冲突**：如果端口已被占用，进程以退出码 `1` 退出，并提示改用 `--port <其他端口>`。

**数据目录独占**：每个数据目录通过 `instance.lock` 只允许一个运行中的服务。同一目录换端口也会被拒绝；不同 `--data-dir`（配不同 `--port`）可以并存。陈旧 `instance.json` 不会被信任，只有“目录锁 + 存活 PID + `/api/ping` PID 匹配”的桌面实例才允许重新打开面板。进程退出时会清理自己的锁；崩溃留下的死 PID 锁会在下次启动时回收。

**数据目录**：正常双击时默认仍使用 exe 同目录（不可写时回退到 `%LOCALAPPDATA%\ZhsMastery`）。`--data-dir` 只影响本次进程，不会迁移旧配置；可把旧 `config.json` 复制进去复用。旧配置中的未知字段会原样保留在磁盘，但不会通过状态/SSE/API 暴露。

## 界面

- 顶部：品牌、运行 / 账号 / 设置三个 tab、浏览器 / 登录 / 任务状态、明暗主题。
- 运行：课程选择与扫描、courseId/classId、任务模式（掌握度 / 视频 / 两者）、倍速、本次上限、进度、结果表、实时日志。
- 账号：CAS 机构 / 学号 / 密码登录；AI Base URL / 模型 / API Key；测试连接。
- 设置：并发进程（实验性）、页面接口模式（实验性，仅影响答题提交）、本地服务信息、边界说明。
- 密码和 API Key 在状态与 SSE 中始终显示为 `******`；输入框留空保存会保留旧值，“清除”按钮才会删除。
- 支持键盘操作：tab 上左右方向键切换页面，`Ctrl+Enter` 启动任务，`Esc` 关闭提示。
- 远端课程名、日志、结果均以纯文本渲染，不拼 HTML。

### 试跑、重试和成绩

扫描知识点后，在下拉列表按名称选择一个待提升项，点「单点试跑一轮」。结果表可以勾选多个知识点再点「重试选中知识点」。两种操作都会重新扫描当前课程，只处理仍低于阈值的选中项。单点试跑的轮数只对本次生效。

结果表展示首轮和末轮的答对数、总题数。表内首轮正确率按完整成绩的总答对数除以总题数计算，并列出缺成绩的项数。勾选重试会保留原首轮成绩；另开一次单点试跑会为该点重新记录首轮。运行错误或未读到结果时，可以从对应行复制已遮盖配置账号、密码和密钥的故障摘要。结果表保存在当前服务进程的内存中。

### 课程助手

在「账号」设置兼容 Chat Completions 的模型和 API Key。助手模型可以单独指定，留空沿用答题模型。给助手选择支持 function calling 的模型；附图和课程截图识别还需要模型支持图像输入。图片会发送至已配置的模型服务。

在「运行 → 课程助手」发送任务，可附一张 PNG、JPEG 或 WebP 图片，也可以继续回复。例如输入「查看上次有哪些知识点未达标」，或者登录并保存好课程后输入「打开当前课程，将第一个知识点滚到画面中央，识别截图里的内容」。助手使用本地浏览器配置和独立标签页，支持打开课程、读页面、滚动和定位知识点。本地接口工具可读取课程、任务摘要、缓存数量和服务状态。

进度消息和最终回复都会出现在面板。服务在内存中保留最近 24 条文字消息，下一次提问带上最近 10 条文字作为上下文，图片仅随当次请求传递。任务执行期间仍可查询本地统计；浏览器被任务占用时，助手会收到工具错误。

## 本地 HTTP API

默认地址：`http://127.0.0.1:39217/`。除 `/`、`/index.html` 返回面板 HTML 外，API 响应均为 JSON。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ping` | 存活检测，返回 `ok/app/version/url/pid/port/apiOnly`；托盘轮询使用 |
| GET | `/api/state` | 完整状态（含 `logLines`；`config.pass/apiKey` 已掩码） |
| GET | `/api/events` | SSE；首帧为 `{type:"state",full:true,state}`，之后增量 `state`/`log` |
| POST | `/api/config` | 局部更新配置；未知字段忽略但保留磁盘旧值；`******` 保留原密钥；浏览器任务进行中返回 `409`；原子替换成功后才生效 |
| POST | `/api/agent` | 发起一轮助手对话，传 `text`，可附 `image`（图片 data URL）。返回 202，回复见状态或 SSE 的 `agentMessages` |
| GET | `/api/task-summary` | 最近任务进度、首轮统计和各知识点结果 |
| POST | `/api/login` | 使用已保存账号启动 CAS 登录（异步，立即返回 `202`） |
| POST | `/api/scan-courses` | 扫描课程（等待扫描完成后返回列表；独占浏览器） |
| POST | `/api/scan-points` | 扫描知识点，返回计数和待提升项列表 `points`（独占浏览器） |
| POST | `/api/run` | 启动任务，`mode` 支持 mastery、video、both。定向掌握度任务另传 `courseId`、`classId`、`pointIds`，单点试跑加 `trial: true` |
| POST | `/api/stop` | 请求停止当前任务 |
| POST | `/api/theme` | `{"dark":true\|false}`；API-only 下不会创建标题栏 |
| POST | `/api/test-ai` | 用当前 AI 配置发一次最小测试请求 |
| GET/POST | `/api/quit` | 退出进程；保留 GET 以兼容 `tray.ps1` 的既有退出契约 |

示例（PowerShell）：

```powershell
$base = 'http://127.0.0.1:39218'
Invoke-RestMethod "$base/api/ping"
Invoke-RestMethod "$base/api/state"
Invoke-RestMethod -Method Post -Uri "$base/api/run" `
  -ContentType 'application/json' -Body '{"mode":"video"}'
Invoke-RestMethod -Method Post -Uri "$base/api/stop" `
  -ContentType 'application/json' -Body '{}'
```

### 请求约束

- 仅监听 `127.0.0.1`；`Host` 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`，防止 DNS 重绑定。端口 80 同时接受省略默认端口的 `127.0.0.1` / `localhost`。
- 浏览器请求若带 `Origin`，必须是同端口回环源；端口 80 的 `http://127.0.0.1` 规范化 Origin 同样接受。`Sec-Fetch-Site` 为 `cross-site` / `same-site` 时拒绝；无 `Origin` 的本地 CLI / 托盘请求不受影响。
- 普通 JSON 请求体上限 **64 KiB**，支持附图的 `/api/agent` 为 **2 MiB**；非空请求体必须是 `application/json` 且为 JSON 对象。
- 错误码：畸形 JSON `400`、错误方法 `405`（带 `Allow`）、非 JSON `415`、超限 `413`、跨站/非法 Host `403`、浏览器操作并发或任务中改配置 `409`、配置磁盘写入失败 `500`。
- 同一时间只允许一个独占浏览器操作（登录 / 扫描 / 运行）；重复启动返回 `409`，不会并发拉起多个浏览器流程。任务进行中拒绝 `/api/config` 修改，避免课程/提供商中途变化。
- `config` 只接受已知字段并做类型/范围校验；`workers` 1–6，`rate` 0.5–4，`limit` 0–100000，`mode` 为三种合法值。配置先写临时文件并原子替换，失败时保留旧配置和旧内存状态。

### 状态中的掩码

`/api/state`、`/api/events`、`/api/config` 响应中的 `config.pass`、`config.apiKey` 只会是：

- `""`：未设置；
- `"******"`：已设置但被掩码。

把 `"******"` 原样 POST 回 `/api/config` 会保留原值；传空字符串 `""` 才会清除。日志和错误信息也会对已知密钥做掩码。

## 平台任务依赖与边界

- 课程扫描、登录、掌握度、视频都通过本机浏览器页面完成，依赖页面已登录状态与平台页面结构。
- 每个数据目录的浏览器使用自己的临时 CDP 端口（`--remote-debugging-port=0` + 该目录 `browser-profile/DevToolsActivePort`），不会连接固定的 9223 或其他实例的监听端口；CDP 目标按新标签页的实际 target id 精确选择。
- 实验性的“页面接口模式”复选框沿用页面自身脚本提交答案，失败会回退为点击；它是答题提交开关，**不是** `--api-only` 启动参数。
- 本程序不提供绕过验证码、反爬、风控或伪造学习进度的能力；平台页面结构变化可能导致任务失败，失败原因会写入日志。
- API-only 不提供额外鉴权，安全边界是“仅回环地址 + 同源校验 + 本机用户”。不要把端口转发到局域网/公网。

## 构建

```powershell
npm i
node build.mjs
```

输出：`dist/ZhsMastery.exe`。构建脚本先用 esbuild 打包 `src/main.js`（含 `ui.html` 与 PowerShell 脚本文本），再生成 SEA blob 并注入 Node 可执行文件。

## 测试与冒烟

### 单元测试（无需构建）

```powershell
npm test
```

覆盖：密钥掩码/未知字段过滤、CLI 参数、Host/Origin（含端口 80）/`Sec-Fetch-Site` 校验、并发操作锁、运行模式、配置类型/范围校验、桌面实例复活判定、DevToolsActivePort 解析、CDP endpoint 校验、配置原子保存与失败保留。

### 冒烟测试（先构建，仅回环 + 合成数据）

```powershell
node build.mjs
npm run smoke
```

`scripts/smoke.mjs` 会：

- 在源码目录下创建临时隔离目录，写入**合成** `config.json`（假账号、假 API Key）；
- 以 `--api-only --data-dir <临时目录> --port <随机空闲端口>` 启动 exe；
- 检查：ping/state/SSE 密钥掩码、掩码保存不覆盖密钥、未知 legacy 字段不暴露但磁盘保留、畸形/超限/错误 Content-Type/错误方法、非法运行模式、跨站 Origin、`Sec-Fetch-Site`、DNS 重绑定 Host、404、UI CSP/无装饰 eyebrow；
- 检查原子保存失败返回 500 且内存/磁盘旧配置不变；
- 检查同一数据目录/不同端口被目录锁拒绝；陈旧 `instance.json` + 死 PID 锁不会打开死 URL，能被安全接管；不同数据目录可并存；
- 检查 API-only 未生成 `window.ps1` / `tray.ps1` / `titlebar.ps1` / `ui-profile` / `browser-profile`；
- 用无 Origin 的 `GET /api/quit` 结束进程，并检查 `instance.json` 与 `instance.lock` 清理；
- 全程只访问 `127.0.0.1`，不访问智慧树，不读取任何真实配置或凭据。

预期结尾：

```text
PASS quit 后 instance.lock 已清理
SMOKE OK: all checks passed
```

冒烟不执行真实登录/扫描/任务（那会访问平台），这些路径依赖真实浏览器与账号环境。

## 目录结构

```text
build.mjs               SEA 构建脚本
src/main.js             启动、目录锁、HTTP 路由、桌面壳、任务编排
src/guards.mjs          CLI/掩码/请求信任/配置校验/并发锁/桌面复活判定
src/browser.js          Edge/Chrome 启动与实例自有 CDP 端口
src/browser-port.mjs    DevToolsActivePort 解析与 endpoint 校验
src/config-store.mjs    配置原子替换
src/cdp.js              极简 CDP 客户端（按 target id 选择）
src/zhs.js              平台页面自动化（登录/课程/掌握度/视频）
src/ai.js               OpenAI 兼容答题
src/ui.html             本地面板（安全 DOM 渲染、SSE、明暗主题）
src/tray.ps1            托盘（打开面板 / GET /api/quit 退出）
src/window.ps1          窗口激活
src/titlebar.ps1        标题栏配色（仅桌面模式）
test/guards.test.mjs    单元测试
test/regressions.test.mjs CDP 端口/原子配置回归测试
scripts/smoke.mjs       回环冒烟测试
```
