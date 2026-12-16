# W47-新邮件通知改应用内 Toast（Electron 44 试验分支）

- 任务来源：张旭男 2026-12-16 反馈「邮箱通知时桌面端提示还是走的系统提示」；要求：桌面端提示、弹窗显示 2 秒、标题 = e日志 ICON +「您收到一封新邮件」。
- 环境：`C:\ixuworkspace\wt-electron44-20261215`（`test/electron-44`，Electron 44.12.2）；本轮无验收目录新代码。
- 执行人：AI（WorkBuddy）

## 根因
- `main.js` 的 `notifyNewMail(total, delta)` 原实现用 Electron `new Notification(...)`（`Notification.isSupported()` → `n.show()`），走 Windows 系统通知中心；标题为 `'📧 新邮件'`，与要求不符。

## 改动
- `main.js`
  - 新增 `emailToastWindow` / `emailToastTimer` 状态与 `closeEmailToast()`。
  - `notifyNewMail(total, delta)` 改为创建应用内 toast BrowserWindow：
    - 340×82，frameless / transparent / alwaysOnTop(`screen-saver`) / skipTaskbar / focusable:false / showInactive（不抢焦点）；
    - 位置：主屏 workArea 右下角 margin 20；若通知中心正在显示（`notificationCenter.getWindowState()`），叠在其上方 10px；
    - 加载 `src/email-toast.html?total=&delta=`；`EMAIL_TOAST_MS = 2000` 后 `closeEmailToast()` 销毁；连发时先关旧弹窗重新计时；
    - 日志 `[Mail] new-mail toast | total= | delta= | durationMs= 2000`；
    - 原系统 `Notification` 分支删除（新邮件不再走系统通知；其它既有 `new Notification` 不受影响）。
  - `email:open-window` IPC 处理器先 `closeEmailToast()` 再 `openEmailWindow()`（toast 内点击与侧栏点击都走此通道）。
  - `before-quit` 与 `quitApp` 清理段增加 `closeEmailToast()`。
  - 仅 `SNAPORA_TEST_TRIGGER=1` 时 19800 测试端点新增 `/email-toast?total=&delta=` 用于自动化验证（不进正常流程）。
- 新增 `src/email-toast.html`
  - 白卡（圆角 12、边框 #ECECEC、阴影）+ 左侧 e日志应用图标（`../assets/icon.png`）+ 标题「您收到一封新邮件」+ 副文案「收到 N 封新邮件（共 M 封未读）」；点击卡片调用 `electronAPI.openEmailWindow()`；入场 160ms 动画。

## 校验（Electron 44.12.2 实测）
| 项 | 结果 |
|---|---|
| 触发后出现 | ~460–530ms 创建 `email-toast.html` 窗口，标题「您收到一封新邮件」 |
| 视觉 | CDP 截图确认：icon + 标题 + 副文案，白卡圆角阴影（与通知中心风格一致） |
| 2 秒自动消失 | 触发后 ~2.16s 窗口目标消失（展示约 2.0s） |
| 点击 toast | toast 关闭；邮箱窗口被打开/置前（目标 `登录入口_阿里邮箱企业版-阿里云`） |
| 日志 | `[Mail] new-mail toast | total= 3 | delta= 1 | durationMs= 2000` |
| 系统通知 | 代码中已无新邮件 `new Notification` 调用 |

## 风险 / 说明
- 免打扰（notifyMode）/ 消息通知显示设置对邮件 toast 仍不生效（与原系统通知逻辑一致）。
- 主屏定位：仅用主显示器 workArea；多屏场景若需跟随鼠标所在屏，再加 `screen.getDisplayNearestPoint(getCursorScreenPoint())`。
- 触发入口仍为邮箱未读数增长（`pollEmailUnread` 水位逻辑未改），故需邮件窗口/后台采集能读到可信未读数。
