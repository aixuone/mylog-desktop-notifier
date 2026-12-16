# W46-主窗口 URL 边界收紧 + 子帧加载失败误切错误页

- 任务来源：张旭男 2026-12-16 反馈主窗口显示「无法打开主页 地址：https://patrol.tygps.com/...」，要求定位原因并防治，主窗口只允许显示「设置路径内」的网址。
- 环境：`C:\ixuworkspace\wt-electron44-20261215`（`test/electron-44`，Electron 44.12.2）
- 执行人：AI（WorkBuddy）

## 一、根因定位（两层）

### 1. 直接原因（主窗口被错误页替换）：`did-fail-load` 未区分主帧/子帧

- `main.js` 原 `did-fail-load` 监听：`(e, errorCode, errorDescription, validatedURL) => { ... mainPageWindow.loadURL(mainpage-error.html?url=...) }`
- `webContents` 的 `did-fail-load` 对**所有帧**（含 iframe）触发（Electron d.ts:17301 第 5 参 `isMainFrame`）。
- web 端 `layout.vue` 常驻挂载 `HelmetWorkPage`（`src/views/helmetWorkPage.vue`），只要拿到 token 就设置隐藏 iframe `src=https://patrol.tygps.com/smart-account-management/?isMenuMyLog=false&token=...`。
- 该子 iframe 在线上加载失败（`ERR_CONNECTION_TIMED_OUT -118`，2026-12-16 11:03:21 日志）→ 主进程 `did-fail-load` 把这次**子帧失败**当成主窗口失败，`mainPageWindow.loadURL(错误页 ?url=patrol...)`，整个 e日志 主界面被替换成错误页，同时 WS 断开、托盘变灰。
- 此 bug 与 Electron 44 无关（32 同样会触发），是存量缺陷。

### 2. 边界缺陷：主窗口 URL 约束不够严、存在绕过通道

- `STRICT_DIR_SCOPE = false`：同站点任意路径都放行；
- `isLocalDevUrl` 一律放行任意 `localhost/127.0.0.1` 端口（不受设置约束）；
- `isLocalOrSpecialUrl` 放行 `data:/blob:/devtools:/chrome-extension:` 等非 http(s) 协议进入主框架；
- `ipcMain.handle('navigate-mainpage')` 不校验调用方（preload 的 `electronAPI.applyMainPage` 对所有加载 preload 的页面可用），任意 http(s) 都会写进设置并 `mainPageWindow.loadURL`，绕过 `will-navigate` 守卫；
- `mainpage-retry` 只校验同 host+port，不校验路径；
- `setWindowOpenHandler` 未列出的 disposition 默认 `{action:'allow'}`，越界地址可开 Electron 新窗。

## 二、改动（main.js，真实 diff 见 git show）

新增模块级统一判定（每次实时读 `settingsStore`）：
- `getMainSite()`：解析设置里的 `mainPageUrl` → `{host, port, dir}`；`dir` 为 pathname 目录（无尾斜杠自动补 `/`）。
- `isMainSiteUrl(target)`：http(s) + host/port 完全一致 + path 严格在 `dir` 前缀内（允许 `/mylog-pc` 与 `/mylog-pc/...`，拒绝 `/mylog-pc-other`、`/login` 等同站其它目录）。移除 localhost 特例——本地开发地址必须写进设置才放行。
- `isInternalMainFile(target)`：仅 `about:blank` 与 `file://<app>/src/**` 内部页（splash / 错误页）；不再放行 `data:/blob:/devtools:`。
- `isAllowedMainFrameUrl = 前两者之并`。

各处收紧：
- `did-fail-load`：`isMainFrame === false` 直接 return；`errorCode === -3 (ERR_ABORTED)` 忽略；越界 http(s) 失败时错误页追加 `reason=blocked`。
- 新增 `did-navigate` 兜底（仅主框架触发，不伤 iframe）：若有越界地址在主框架提交，立即 `stop()` 并 `loadURL(home)`拉回主页。
- `will-navigate` / `will-redirect` 守卫改用统一判定；跨站 http(s) 已打开正常页面时仍走 `openExternalOrDownload` 到系统浏览器/下载中心。
- `navigate-mainpage`：仅接受**设置窗口**（`sender === settingsWindow.webContents`）的调用，其余返回 `{ok:false,error:'forbidden'}` 并记日志；URL 做 `new URL` 与协议校验。
- `mainpage-retry`：只接受 `isMainSiteUrl(want)` 的地址，其余回落设置主页。
- `setWindowOpenHandler` 兜底分支：越界地址 deny（http(s) 交系统浏览器/下载判定），不再 allow 开窗。
- `armMainLoadTimeout`：`sameHost` 改走 `isMainSiteUrl`（越界主机不再显示"重试站外地址"错误页）。

## 三、验证（Electron 44.12.2 + 本地 web，CDP 实测）

| 用例 | 结果 |
|---|---|
| 正常启动 /mylog-pc/message→todo | 正常，Preload/WS/HTTP 正常 |
| T2 主页面调 `electronAPI.applyMainPage('https://patrol.tygps.com/...')` | `{ok:false,error:'forbidden'}`，日志「已拒绝非设置窗口的 navigate-mainpage 调用」，`settings.mainPageUrl` 未变 |
| T3 页面注入加载失败的 iframe（不可解析域名） | iframe 报 ERR_NAME_NOT_RESOLVED；主窗口仍为 `/mylog-pc/message`，无 `[MainPage] load failed`，未切错误页（修复前必切） |
| T4 CDP `Page.navigate` 主框架到 `https://example.com/` | 日志「主框架越界地址已拦截，拉回主页」，主窗口回到 `http://localhost:5173/mylog-pc/todo` |
| T5 页面 `location.href='data:text/html,...'` | 主窗口 URL 不变（被拦） |
| 线上同类场景（隐藏 patrol iframe 失败） | 旧日志 11:03:21 `-118` 后主窗口被替换为错误页；修复后子帧失败被忽略 |

## 四、风险 / 说明

- 行为变化：同站但不在设置目录内的页面（如 `https://data.tygps.com/login`、`/sso`）若线上登录流程需要主窗口跳到主页目录外，将被拦截——当前按用户要求严格收紧，如登录流程有此类跳转需把「设置的主页地址」改到更高层级（如站点根）或告知我加白名单入口。
- `patrol` 等第三方 iframe 仍可在页面内嵌加载（不注册 will-frame-navigate 约束子帧）；其任何"跳顶层"的行为会被守卫拦下。
- Electron 44 试验分支暂存；未 push/未同步验收目录（发布闸门）。
