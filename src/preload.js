// preload.js - Preload script (secure IPC bridge)
// Call & toast windows use this to safely communicate with the main process

const { contextBridge, ipcRenderer, webUtils } = require('electron')

console.log('[Preload] Loaded')

// ─── 错误页专用桥（mainpage-error.html）────────────────────────────
// 错误页是 file:// 页面，「回主页」不能用 window.location.href 跨协议跳转
// （会再走一次主窗口导航守卫，历史上出现过点了没反应）。改由主进程 loadURL。
// 单独暴露一个小对象，不往 electronAPI 里塞，避免网页侧拿到"能换主窗口地址"的能力。
contextBridge.exposeInMainWorld('mylogErr', {
  /** 让主进程把主窗口导航到主页（忽略传入值也会回落到配置里的主页地址） */
  retryMainPage: (home) => ipcRenderer.send('mainpage-retry', typeof home === 'string' ? home : ''),
})

contextBridge.exposeInMainWorld('electronAPI', {
  // ─── Call window ──────────────────────────────
  /** Send user action (accept/reject/ignore/timeout) for audio/video calls */
  sendCallAction: (action) => ipcRenderer.send('call-action', action),

  /** Receive call data (caller info + ringtone path) */
  onCallData: (callback) => ipcRenderer.on('call-data', (_, data) => callback(data)),

  /** Receive stop ringtone command */
  onStopRingtone: (callback) => ipcRenderer.on('stop-ringtone', () => callback()),

  /** Receive ringtone preload (sent on page load, before any call arrives) */
  onPreloadRingtone: (callback) => ipcRenderer.on('preload-ringtone', (_, data) => callback(data)),

  /** Receive call closed command (reset timer state) */
  onCallClosed: (callback) => ipcRenderer.on('call-closed', () => callback()),

  // ─── Meeting window ───────────────────────────
  /** Send user action (accept/reject/timeout) for meeting invitations */
  sendMeetingAction: (action) => ipcRenderer.send('meeting-action', action),

  /** Receive meeting invite data */
  onMeetingData: (callback) => ipcRenderer.on('meeting-data', (_, data) => callback(data)),

  /** Receive meeting closed command (reset timer state) */
  onMeetingClosed: (callback) => ipcRenderer.on('meeting-closed', () => callback()),

  // ─── Toast window (legacy, kept for compat) ──
  /** Close message toast */
  closeToast: () => ipcRenderer.send('close-toast'),

  /** Receive toast data (sender info + message) */
  onToastData: (callback) => ipcRenderer.on('toast-data', (_, data) => callback(data)),

  // ─── Notification center window ──────────────
  /** 全量状态快照（唯一数据源：unread / sysAlerts / focusId / settings）。
   *  通知中心 v2 起只认这一条，旧的分通道事件（nc-init/nc-unread/...）保留仅为兼容。 */
  onNcState: (callback) => ipcRenderer.on('nc-state', (_, data) => callback(data)),
  /** 主进程要求立即回传真实内容高度（show 前调用，保证以最终高度一次性出现） */
  onNcMeasure: (callback) => ipcRenderer.on('nc-measure', () => callback()),
  /** 首帧初始化数据 */
  onNcInit: (callback) => ipcRenderer.on('nc-init', (_, data) => callback(data)),
  /** 会话未读列表刷新 */
  onNcUnread: (callback) => ipcRenderer.on('nc-unread', (_, data) => callback(data)),
  /** 新增/更新系统卡 */
  onNcSysAlert: (callback) => ipcRenderer.on('nc-sysalert', (_, data) => callback(data)),
  /** 移除系统卡 */
  onNcSysAlertDismiss: (callback) => ipcRenderer.on('nc-sysalert-dismiss', (_, data) => callback(data)),
  /** 设置变更（实时响应显示方式/时长） */
  onNcSettingsChanged: (callback) => ipcRenderer.on('nc-settings-changed', (_, data) => callback(data)),
  /** 播放消息/系统铃声（path 为 null 则不播） */
  onNcPlay: (callback) => ipcRenderer.on('nc-play', (_, data) => callback(data)),
  /** 窗口由隐藏→可见时触发（渲染进程据此播放入场动画，避免列表刷新时反复闪） */
  onNcShow: (callback) => ipcRenderer.on('nc-show', () => callback()),
  /** 关闭倒计时（running=false 时停止；total 为真实关闭秒数，渲染层据此把关闭按钮显示成「N秒 关闭」） */
  onNcCountdown: (callback) => ipcRenderer.on('nc-countdown', (_, data) => callback(data)),

  /** 打开会话（主进程 shell.openExternal） */
  openConversation: (conversationId, url) => ipcRenderer.send('nc-open-conversation', { conversationId, url }),
  /** 标记已读（id 或 'all'） */
  markRead: (id) => ipcRenderer.send('nc-mark-read', id),
  /** 消隐系统卡 */
  dismissSysAlert: (id) => ipcRenderer.send('nc-dismiss-sysalert', id),
  /** 重新登录（被踢） */
  reconnect: () => ipcRenderer.send('nc-reconnect'),
  /** 收起窗口（force=true 时即便存在常驻提醒也强制关闭） */
  closeNc: (force) => ipcRenderer.send('nc-close', !!force),
  /** 动态调整通知中心高度 */
  resizeNc: (height) => ipcRenderer.send('nc-resize', height),
  /** 渲染层日志回传：渲染进程的异常主进程看不到，必须送回主进程落盘（logs/notify-*.log） */
  ncLog: (msg) => ipcRenderer.send('nc-log', String(msg)),

  // ─── Settings window ─────────────────────────
  /** 读取全部设置（invoke，返回 { settings, presets, names, localRingtones, contacts }） */
  settingsLoad: () => ipcRenderer.invoke('settings-load'),
  /**
   * 局部保存设置。
   * ⚠️ 2026-12-11 由 send 改 invoke：截图快捷键保存后需把**实际生效的 accel**
   *    回传给设置面板（用户设的键若被占用会自动回退候选键，必须如实回显）。
   *    旧调用方 `api.settingsSave(partial)` 不取返回值，改为 invoke 对它们无影响。
   */
  settingsSave: (partial) => ipcRenderer.invoke('settings-save', partial),
  /** 删除指定联系人的专属铃声设置（真正移除 key，区别于合并式 settingsSave） */
  removeContactRingtone: (cid) => ipcRenderer.send('settings-remove-contact', cid),
  /** 立即把主页面窗口刷新为指定地址（应用主页地址按钮） */
  applyMainPage: (url) => ipcRenderer.invoke('navigate-mainpage', url),
  /** 上传自定义铃声（invoke，返回 { path, name }，name=文件名去扩展名） */
  pickRingtone: () => ipcRenderer.invoke('pick-ringtone'),
  /** 重命名/清除铃声展示名（name 空白则清除自定义名），返回最新 names 映射 */
  ringtoneRename: (rel, name) => ipcRenderer.invoke('ringtone-rename', rel, name),
  /** 删除上传铃声（解除所有引用 + 物理删文件），返回最新候选数据 { names, localRingtones, urls } */
  ringtoneDelete: (rel) => ipcRenderer.invoke('ringtone-delete', rel),
  /** 设置开机启动 */
  setAutoStart: (value) => ipcRenderer.send('set-auto-start', value),
  /** 捕获快捷键期间临时注销(TRUE)/恢复(FALSE)全局显隐快捷键，避免 OS 吞掉组合键 */
  setHotkeyCapture: (on) => ipcRenderer.send('hotkey-capture', !!on),
  /** 拉取当前在线用户列表（与托盘右键菜单一致） */
  trayUsersGet: () => ipcRenderer.invoke('tray-users-get'),
  /** 订阅在线用户列表实时更新 */
  onTrayUsers: (callback) => ipcRenderer.on('tray-users-update', (_, data) => callback(data)),
  // 主窗口顶部菜单「设置」子项请求切换面板（仅当设置窗口已打开时）
  onSwitchTab: (callback) => ipcRenderer.on('settings-switch-tab', (_, tab) => callback(tab)),

  // ─── Diagnostics (自检：自动 + 手工) ──────────
  /** 打开诊断测试窗口 */
  openDiagnostics: () => ipcRenderer.send('open-diagnostics'),
  /** 拉取显示环境信息 + 权限矩阵 + 窗口状态 + 铃声校验 */
  diagDisplayInfo: () => ipcRenderer.invoke('diag:display-info'),
  /** 仅拉取主页面域权限矩阵 */
  diagPermissionMatrix: () => ipcRenderer.invoke('diag:permission-matrix'),
  /** 运行自动检查（arg.fullscreenOk 由渲染进程回填 requestFullscreen 结果） */
  diagRunAuto: (arg) => ipcRenderer.invoke('diag:run-auto', arg),
  /** 推送一条测试通知卡（手工"触发弹窗"） */
  diagPushTest: () => ipcRenderer.send('diag:push-test'),
  /** 试播消息铃声（手工"播放铃声"） */
  diagPlayRingtone: () => ipcRenderer.send('diag:play-ringtone'),
  /** 关闭测试弹窗（手工"关闭弹窗"） */
  diagCloseTest: () => ipcRenderer.send('diag:close-test'),

  // ─── 诊断扩展（P0+P1 补充项）──
  /** 屏幕共享源获取实测 */
  diagScreenCapture: () => ipcRenderer.invoke('diag:screencapture'),
  /** 运行时切换屏幕共享音频模式（mute / loopback / loopbackWithMute），排查 SDK 是否需音频轨道 */
  diagSetScreenShareAudio: (mode) => ipcRenderer.invoke('diag:set-screenshare-audio', mode),
  /** 通知点击聚焦验证（FOCUS_CONVERSATION / 回退 openExternal） */
  diagFocus: (data) => ipcRenderer.invoke('diag:focus', data),
  /** 网页端离线/被踢常驻通知验证（自校验版，跑完即清理） */
  diagSysAlert: () => ipcRenderer.invoke('diag:sysalert'),
  /** 网页端离线/被踢常驻通知模拟（保持可见，供手工确认） */
  diagSysAlertSimulate: () => ipcRenderer.invoke('diag:sysalert-simulate'),
  /** 清除手工模拟的常驻通知 */
  diagSysAlertClear: () => ipcRenderer.invoke('diag:sysalert-clear'),
  /** 铃声多场景解析（message/call/meeting/联系人专属） */
  diagRingtoneScenes: () => ipcRenderer.invoke('diag:ringtone-scenes'),
  /** 来电浮窗弹出验证 */
  diagShowCall: () => ipcRenderer.invoke('diag:show-call'),
  /** 会议浮窗弹出验证 */
  diagShowMeeting: () => ipcRenderer.invoke('diag:show-meeting'),
  /** 通知模式联动验证（dnd 下弹窗抑制 + 铃声静音） */
  diagModeLinkage: () => ipcRenderer.invoke('diag:mode-linkage'),
  /** 手动激活媒体权限（麦克风/摄像头兜底）：在主页面 origin 内 getUserMedia 并立即关闭，返回 { ok, audio:{ok,label}, video:{ok,label} } */
  mediaActivate: () => ipcRenderer.invoke('media:activate'),

  // ─── Screen-share shim 埋点（main world 注入的 shim 调用）──
  /** 上报主页面实际使用的媒体捕获路径，便于定位屏幕共享失败原因 */
  logMedia: (msg) => ipcRenderer.send('page-media-log', msg),

  // ─── Downloads (下载中心：任务列表 / 打开文件 / 打开所在目录) ──
  /** 拉取下载任务列表 */
  downloadsList: () => ipcRenderer.invoke('downloads:list'),
  /**
   * 网页触发下载进下载中心（绕过 <a target=_blank> 的跨域 download 属性失效问题），可携带真实文件名。
   * @param opts.askDir 2026-12-11 新增：true = 先弹系统「选择保存位置」对话框，用户选定后再下载；
   *                    用户取消时返回 { ok:false, canceled:true }，本次下载中止。
   *                    省略（老调用方）= 行为不变，静默存到已配置的下载目录。
   */
  downloadFile: (url, fileName, opts) =>
    ipcRenderer.invoke('downloads:trigger-url', Object.assign({ url, fileName }, opts || {})),
  /** 用系统默认程序打开已下载文件 */
  downloadsOpen: (id) => ipcRenderer.invoke('downloads:open', id),
  /** 下载完成后用系统默认程序打开（未下载则先下载）：网页点文件气泡「一次点击=下载+打开」 */
  downloadsOpenWhenComplete: (id) => ipcRenderer.invoke('downloads:open-when-complete', id),
  /** 打开文件所在目录并选中该文件 */
  downloadsOpenFolder: (id) => ipcRenderer.invoke('downloads:open-folder', id),
  /** 用系统默认浏览器打开原始 URL 重新下载 */
  downloadsOpenInBrowser: (id) => ipcRenderer.invoke('downloads:open-in-browser', id),
  /** 取消进行中的下载 */
  downloadsCancel: (id) => ipcRenderer.invoke('downloads:cancel', id),
  /** 清空已完成/失败/取消的任务记录 */
  downloadsClear: () => ipcRenderer.invoke('downloads:clear'),
  /** 读取当前下载目录 */
  downloadsGetDir: () => ipcRenderer.invoke('downloads:get-dir'),
  /** 弹出文件夹选择器更改下载目录（返回 { ok, dir } 或 { ok:false, canceled:true }） */
  downloadsPickDir: () => ipcRenderer.invoke('downloads:pick-dir'),
  /** 订阅下载目录变更（主进程更改后推送新路径） */
  onDownloadsDirChanged: (callback) => ipcRenderer.on('downloads-dir-changed', (_, dir) => callback(dir)),
  /**
   * 按 URL / id 查最近一条下载记录（2026-12-11 需求：文件消息卡片显示「打开文件 / 打开文件夹」）。
   * @returns {Promise<{ok:boolean, record?:{id,filename,savePath,state,downloaded,exists}, reason?:string}>}
   *   downloaded=true 表示「已完成且文件仍在磁盘」→ 卡片才显示两个按钮
   */
  downloadsFindByUrl: (payload) => ipcRenderer.invoke('downloads:find-by-url', payload),
  /** 按 URL 查**全部**匹配记录（一个文件可能被下载多次）；用于「跨会话/重启后仍可打开」 */
  downloadsFindAllByUrl: (payload) => ipcRenderer.invoke('downloads:find-all-by-url', payload),

  // ─── 聊天文件「本地原文件」（2026-12-12 需求二.1）────────────────────
  /**
   * 取用户在网页里选中文件的**本地绝对路径**（Electron webUtils）。
   * 仅对自己上传发送的文件有效（此时文件就在本机）；接收方拿不到，属预期。
   * @returns {string} 绝对路径；拿不到（非桌面壳 / 非本地文件）返回 ''
   */
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || ''
    } catch (e) {
      return ''
    }
  },
  /**
   * 登记「消息 → 本地原文件路径」（持久化，重启后仍有效）。
   * @param {{ keys: string[], path: string }} payload keys 可含消息 ID 与远端 URL
   */
  localFileRemember: (payload) => ipcRenderer.invoke('localfile:remember', payload),
  /**
   * 查本地原文件路径。
   * @returns {Promise<{ok:boolean, path:string, exists:boolean}>} exists=false → 调用方回退到下载
   */
  localFileResolve: (keys) => ipcRenderer.invoke('localfile:resolve', { keys }),
  /** 直接用系统默认程序打开本地路径 */
  localFileOpen: (path) => ipcRenderer.invoke('localfile:open', path),
  /** 打开本地路径所在目录并选中 */
  localFileShowInFolder: (path) => ipcRenderer.invoke('localfile:show-in-folder', path),
  /**
   * 订阅「主进程推给网页」的消息（2026-12-11 新增）。
   * 当前用途：`{ type:'DOWNLOAD_PROGRESS', payload:<下载记录快照> }` ——
   *   下载进度就地显示在聊天文件消息里（用户要求：不再弹下载中心窗口）。
   */
  onMainPageMessage: (callback) => ipcRenderer.on('mainpage-message', (_, msg) => callback(msg)),
  /** 订阅下载列表实时变化（进度/状态） */
  onDownloadsChanged: (callback) => ipcRenderer.on('downloads-changed', (_, list) => callback(list)),
  /** 获取当前登录用户（用于下载记录归属显示） */
  downloadsCurrentUser: () => ipcRenderer.invoke('downloads:current-user'),
  /** 订阅当前用户变化（切换账号时刷新归属标识） */
  onDownloadsUserChanged: (callback) => ipcRenderer.on('downloads-user-changed', (_, u) => callback(u)),

  // ─── Titlebar (自绘标题栏：头像/状态/快捷区/窗口控制) ──
  /** 窗口控制（minimize / maximize / close） */
  titlebarWin: (action) => ipcRenderer.send('titlebar:win', action),
  /** 手动拖拽兜底（begin/end）：app-region 原生拖拽失效时由主进程接管移动窗口 */
  titlebarDrag: (action) => ipcRenderer.send('titlebar:drag', action),
  /** 快捷操作（quick-action:*，转发给主页面网页） */
  titlebarQuickAction: (action) => ipcRenderer.send('titlebar:quick-action', action),
  /** 头像菜单（settings/ringtone/contacts/downloads/notify/diagnostics/devtools/logout/search） */
  titlebarMenu: (key) => ipcRenderer.send('titlebar:menu', key),
  /** 订阅连接状态（offline/reconnecting） */
  onTitlebarStatus: (callback) => ipcRenderer.on('titlebar-status', (_, data) => callback(data)),
  /** 订阅窗口最大化/全屏状态（{ maximized: boolean, fullScreen: boolean }），供标题栏"最大化/恢复"及"退出全屏"按钮判定 */
  onTitlebarState: (callback) => ipcRenderer.on('titlebar-state', (_, data) => callback(data)),
  /** 订阅审批待办数（角标） */
  onTitlebarApproval: (callback) => ipcRenderer.on('titlebar-approval', (_, count) => callback(count)),
  /** 订阅用户信息 { name, avatar }（avatar 为空时 fallback 姓名首字） */
  onTitlebarUser: (callback) => ipcRenderer.on('titlebar-user', (_, data) => callback(data)),
  /** 接收主进程转发的桌面标题栏快捷操作（网页侧 desktop-notifier.ts 需注册处理） */
  onQuickAction: (callback) => ipcRenderer.on('quick-action', (_, action) => callback(action)),
  /**
   * 订阅「主窗口是否真的有焦点」（布尔值）。
   * ⚠️ 网页自己的 `document.hasFocus()` 在 Electron 壳里不可靠（被遮挡但仍是活动窗口时返回 true），
   * 「失焦不该自动标已读」这类判断必须以主进程 `win.on('focus'/'blur')` 为准。
   */
  onWindowFocus: (callback) => ipcRenderer.on('window-focus', (_, focused) => callback(focused)),

  // ─── Workbench window ─────────────────────────
  /** 加载工作台任务数据 */
  workbenchLoad: () => ipcRenderer.invoke('workbench-load'),
  /** 添加任务 */
  workbenchAdd: (task) => ipcRenderer.invoke('workbench-add', task),
  /** 更新任务 */
  workbenchUpdate: (id, patch) => ipcRenderer.invoke('workbench-update', id, patch),
  /** 切换任务完成状态 */
  workbenchToggle: (id) => ipcRenderer.invoke('workbench-toggle', id),
  /** 删除任务 */
  workbenchDelete: (id) => ipcRenderer.invoke('workbench-delete', id),
  /** 选择本地图片文件并保存到工作台目录，返回文件名数组 */
  workbenchPickImages: () => ipcRenderer.invoke('workbench-pick-images'),
  /** 从剪贴板读取截图并保存，返回文件名或 null */
  workbenchPasteScreenshot: () => ipcRenderer.invoke('workbench-paste-screenshot'),
  /** 读取图片为 dataURL（用于缩略图展示） */
  workbenchReadImage: (filename) => ipcRenderer.invoke('workbench-read-image', filename),
  /** 用系统默认程序打开图片 */
  workbenchOpenImage: (filename) => ipcRenderer.invoke('workbench-open-image', filename),
  /** 删除图片文件 */
  workbenchDeleteImage: (filename) => ipcRenderer.invoke('workbench-delete-image', filename),
  /** 读取通讯录（含拼音字段 py/initials）供模糊搜索 */
  workbenchContacts: () => ipcRenderer.invoke('workbench-contacts'),
  /** 保存/读取地图 Key（高德地图 Web 服务） */
  workbenchSetMapKey: (key) => ipcRenderer.invoke('workbench-set-mapkey', key),
  /** 日历信息：农历/节日/法定节假日/单双休 */
  workbenchCalendarInfo: (year, month, restMode) => ipcRenderer.invoke('workbench-calendar-info', year, month, restMode),
  /** 保存单双休偏好 */
  workbenchSetRestMode: (mode) => ipcRenderer.invoke('workbench-set-restmode', mode),
  /** 侧栏聚合数据：通知(sysAlerts) / 未读消息(unread) / 审批(approvals) / 在线状态 */
  workbenchNcData: () => ipcRenderer.invoke('workbench-nc-data'),
  /** 标记某会话未读已读（供工作台侧栏点开未读消息后清计数） */
  ncMarkRead: (id) => ipcRenderer.send('nc-mark-read', id),

  // ─── Browser ──────────────────────────────────
  /** Open browser to conversation page */
  openBrowser: (url) => ipcRenderer.send('open-browser', url),

  // ─── 邮箱（阿里云邮箱网页版入口）──────────
  /** 网页侧边栏「邮箱」入口：请求主进程打开阿里云邮箱网页窗口（与托盘「邮箱」同源） */
  openEmailWindow: () => ipcRenderer.send('email:open-window'),
  /**
   * 打开「预览独立窗口」（图片/视频预览）——e日志 应用内窗口，不进系统浏览器。
   * 每次调用新建一个窗口（禁止复用）。url 必须是主站/本地页，主进程会校验。
   */
  openPreviewWindow: (url) => ipcRenderer.invoke('preview:open-window', url),
  /** 关闭当前预览窗（预览页请求；比 router.back() 可靠，不会退回无 token 的预览页） */
  closePreviewWindow: () => ipcRenderer.send('preview:close-window'),
  /**
   * 订阅「邮件未读数」（侧栏「邮箱」菜单红点+数字的数据源，主进程解析阿里邮箱页面标题得出）。
   * 语义：0 = 无未读 / 未取得可信读数（保守模式，拿不到数字时不猜）；
   *       n>0 = n 封未读。
   * 触发时机：数值变化时推送 + 页面每次加载完成补推一次当前值（不会漏初值）。
   */
  onEmailUnread: (callback) => ipcRenderer.on('email-unread-changed', (_, count) => callback(count)),
  /**
   * 订阅「未读数是否可信」（侧栏区分「已连接、0 未读」与「已连接、读不到」的数据源）。
   * 语义：true = 读到了可信未读数（含明确 0）；false = 未知（已连接但标题不含未读数）。
   * 触发时机：变化时推送 + 页面每次加载完成补推一次当前值。
   */
  onEmailUnreadKnown: (callback) => ipcRenderer.on('email-unread-known-changed', (_, known) => callback(!!known)),
  /**
   * 订阅「邮箱登录态是否失效」（侧栏「邮箱」角标变红叹号的数据源）。
   * 语义：true = 登录已过期，需重登；false = 正常。
   */
  onEmailAuthExpired: (callback) => ipcRenderer.on('email-auth-expired-changed', (_, expired) => callback(!!expired)),
  /**
   * 订阅「邮箱连接状态」（侧栏「邮箱」图标三态数据源）。
   * 语义：true = 已连接（登录着）；false = 断开（未登录/登录失效）。
   */
  onEmailConnection: (callback) => ipcRenderer.on('email-connection-changed', (_, connected) => callback(!!connected)),
  /** 主动拉取当前邮箱状态（连接/未读/失效）：layout 重挂载后校正侧栏角标 */
  getEmailWebState: () => ipcRenderer.invoke('email:get-web-state'),

  // ─── Clipboard (复制图片到系统剪贴板) ──────────
  /** 将图片字节写入系统剪贴板（主进程原生 clipboard.writeImage），供粘贴到钉钉 / 其他会话 */
  copyImage: (buffer) => ipcRenderer.invoke('clipboard:copy-image', buffer),

  // ─── 截图工具（聊天输入框工具栏「截图」胶囊，需求 5）──────────
  /**
   * 触发一次截图（与全局快捷键同一条链路：主进程 screenshot.triggerCapture）。
   * @returns {Promise<{ok:boolean, reason?:string}>} ok=false 表示截图能力不可用（未初始化/失败）。
   * 网页胶囊左键点此；失败时网页降级为不报错。
   */
  triggerScreenshot: () => ipcRenderer.invoke('screenshot:trigger'),
  /**
   * 查询截图能力状态。
   * @returns {Promise<{available:boolean, hotkey:string, accel:string, hideWindow:boolean}>}
   *   available=true 才渲染截图按钮；hotkey 为**当前实际生效**快捷键的可读文案（弹窗展示用）；
   *   hideWindow = 「截图时隐藏 e日志窗口」开关状态（胶囊弹窗勾选框回显，默认 true）。
   */
  getScreenshotState: () => ipcRenderer.invoke('screenshot:get-state'),
  /**
   * 设置「截图时隐藏 e日志窗口」（2026-12-25）。
   * @param {boolean} value true=截图前隐藏主窗、截完恢复（默认）；false=不隐藏
   * @returns {Promise<{ok:boolean, hideWindow?:boolean, reason?:string}>}
   */
  setScreenshotHideWindow: (value) => ipcRenderer.invoke('screenshot:set-hide-window', !!value),

  // ─── 画板「真·OS 全屏」覆盖窗口 ──────────────
  /** 网页端：请求开关画板全屏覆盖窗口 */
  boardOverlayToggle: () => ipcRenderer.send('board-overlay:toggle'),
  boardOverlayOpen: () => ipcRenderer.send('board-overlay:open'),
  /** 仅当主进程记录了共享源时才在屏幕上开覆盖窗（纯白板场景不弹） */
  boardOverlayOpenIfSharing: () => ipcRenderer.send('board-overlay:open-if-sharing'),
  /** 屏幕共享真正开始（SDK 调 chooseDesktopMedia）→ 通知主进程开画板覆盖窗 */
  notifyScreenShareStarted: (sourceId) => ipcRenderer.send('board-overlay:share-started', sourceId),
  /** 网页端：推全量画板状态给覆盖窗口（{ strokes, images }） */
  boardOverlayPushState: (state) => ipcRenderer.send('board-overlay:sync', state),
  /** 网页端：监听覆盖窗口采集的笔迹 */
  onBoardOverlayRemoteStroke: (callback) => ipcRenderer.on('board-overlay:remote-stroke', (_, stroke) => callback(stroke)),
  /** 网页端：监听覆盖窗口已关闭 */
  onBoardOverlayClosed: (callback) => ipcRenderer.on('board-overlay:closed', () => callback()),
  /** 网页端：监听覆盖窗口不支持（共享窗口/未共享，无法保证对齐） */
  onBoardOverlayUnsupported: (callback) => ipcRenderer.on('board-overlay:unsupported', (_, reason) => callback(reason)),
  /** 覆盖窗口：发送本地采集的笔迹 */
  boardOverlaySendStroke: (stroke) => ipcRenderer.send('board-overlay:local-stroke', stroke),
  /** 覆盖窗口：监听全量画板状态 */
  onBoardOverlayState: (callback) => ipcRenderer.on('board-overlay:state', (_, state) => callback(state)),
  /** 覆盖窗口：请求撤销（转交网页端执行 undo 并广播） */
  boardOverlayUndo: () => ipcRenderer.send('board-overlay:undo'),
  /** 覆盖窗口：请求清空（转交网页端执行 clearAll 并广播） */
  boardOverlayClear: () => ipcRenderer.send('board-overlay:clear'),
  /** 网页端：监听覆盖窗实际已打开（OS 覆盖窗 show 后由主进程发出） */
  onBoardOverlayScreenOpened: (callback) => ipcRenderer.on('board-overlay:screen-opened', () => callback()),
  /** 网页端：监听「本机（桌面端）是否正在共享屏幕」（由主进程 share-started 推送，hasScreenStream 对本人不可靠） */
  onBoardOverlaySelfScreenShare: (callback) => ipcRenderer.on('board-overlay:self-screen-share', (_, v) => callback(!!v)),
  /** 网页端：监听覆盖窗「清空」请求（由覆盖窗按钮发起，转网页端 clearAll） */
  onBoardOverlayClear: (callback) => ipcRenderer.on('board-overlay:clear', () => callback()),
  /** 覆盖窗口：切换整窗鼠标穿透（鼠标模式下让桌面可操作；工具栏悬停区由网页端切回可点） */
  boardOverlaySetIgnoreMouse: (ignore, forward) => ipcRenderer.send('board-overlay:set-ignore-mouse', !!ignore, !!forward),
  /** 网页端：监听覆盖窗口的撤销请求 */
  onBoardOverlayUndo: (callback) => ipcRenderer.on('board-overlay:undo', () => callback()),
  /** 覆盖窗口：请求关闭自身 */
  boardOverlayClose: () => ipcRenderer.send('board-overlay:close'),
  /** 覆盖窗口：上传图片 / 截图作底图（{ src, ratio }）→ 转交网页端 addImage 并广播 */
  boardOverlaySendImage: (img) => ipcRenderer.send('board-overlay:local-image', img),
  /** 网页端：监听覆盖窗提交的图片底图 */
  onBoardOverlayRemoteImage: (callback) => ipcRenderer.on('board-overlay:remote-image', (_, img) => callback(img)),
  /** 覆盖窗口：抓取当前屏幕作为底图（invoke，返回 { src, ratio } | null） */
  boardOverlayCaptureScreen: () => ipcRenderer.invoke('board-overlay:capture-screen'),
  /** 网页端：主动查询本机是否正在共享屏幕（invoke，返回 boolean） */
  boardOverlayIsSharing: () => ipcRenderer.invoke('board-overlay:is-sharing'),
  /** 屏幕共享 shim：观测到共享轨道已结束 → 通知主进程清除「本机共享中」标记 */
  notifyScreenShareStopped: () => ipcRenderer.send('board-overlay:share-stopped'),
})

// 屏幕共享 main-world shim 已迁移到 src/screenshare-shim.js，由主进程在页面加载完成后
// 通过 webContents.executeJavaScript 注入（contextIsolation=true 下 preload 包裹无法影响网页，
// 故必须注入 main world）。此处仅保留埋点上报通道供其调用。
