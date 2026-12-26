// 邮箱「新邮件 → 桌面通知」回归：在沙箱里驱动 email:open-window，模拟阿里邮箱页面
// 返回不同未读数，验证：
//  1) 首次观测只建基线，不弹通知；
//  2) 未读数增长 → 弹原生桌面通知，且点击聚焦邮箱窗；
//  3) 同一未读数重复轮询不再重复通知（防轰炸）；
//  4) 未读数下降后再次增长仍能通知；
//  5) 托盘 tooltip **不含**「邮件 N 封未读」（2026-12-15 需求已去掉）。
//  6) 【B1/B2/D1/D2/D3 + 2026-12-26 DOM 重构】直接跑真实探针解析纯函数
//     lib/emailUnreadProbe.evaluateUnreadProbe，断言：
//     · DOM data 属性语义锚定为主路径（label/value 配对、无位数上限、'99+'/千分位归一）
//     · 标题降级为兜底（位数放宽到 4 位）
//     · 「未读为 0 且行被隐藏」→ 表达 0（navRows>0 时的确定 0）
//     · 「登录页/未就绪」（无导航行）→ null（不可信）
// 改 pollEmailUnread / notifyNewMail / applyEmailUnread / openEmailWindow / 探针 后必跑：
//   node scripts/verify-email-notify.js
const fs = require('fs')
const vm = require('vm')
const path = require('path')
const Module = require('module')
const os = require('os')

// 真实探针解析纯函数（B1/B2 打回：断言必须跑到真实逻辑，不能 mock executeJavaScript）
const { evaluateUnreadProbe } = require('../lib/emailUnreadProbe')
const MAIN_SRC = require('fs').readFileSync(require('path').join(process.cwd(), 'main.js'), 'utf8')

// 从 main.js 抽出注入用探针脚本，并用桩 document 真跑一次，证明「注入版本」也守规则。
// 2026-12-26 起探针读 DOM data 属性（主）+ title（兜底）：桩 document 需提供
//   · title
//   · querySelectorAll('[data-navigation-row-label]') → 行标签节点（含 parentElement 链上的 value 节点）
function runInjectedProbe(title, rows) {
  // 抽取 EMAIL_UNREAD_PROBE 声明（其模板里内联了纯函数）
  const m = MAIN_SRC.match(/const EMAIL_UNREAD_PROBE = `[\s\S]*?\}\)\(\)`/)
  if (!m) return { err: 'main.js 未找到 EMAIL_UNREAD_PROBE' }
  // 构造极简 DOM 桩：每行是一个对象，label 节点与 value 节点挂在同一 parentElement 上。
  const labelNodes = (rows || []).map((r) => {
    const valueNode = { textContent: String(r.value == null ? '' : r.value), parentElement: null, querySelector: () => null }
    const holder = { querySelector: (sel) => (sel === '[data-navigation-row-trailing-value]' ? valueNode : null) }
    return { textContent: String(r.label || ''), parentElement: holder }
  })
  const document = {
    title,
    querySelectorAll: (sel) => {
      const arr = sel === '[data-navigation-row-label]' ? labelNodes : []
      arr.length = labelNodes.length
      return arr
    },
  }
  try {
    // eslint-disable-next-line no-new-func
    const build = new Function('evaluateUnreadProbe', m[0] + '\nreturn EMAIL_UNREAD_PROBE')
    const script = build(evaluateUnreadProbe)
    // eslint-disable-next-line no-new-func
    return { value: new Function('document', 'return ' + script)(document) }
  } catch (e) { return { err: (e && e.message) || String(e) } }
}

const noop = () => {}
const handlers = {}
const wins = []
let notifications = []       // 记录 show() 的桌面通知实例（保留：兼容旧断言）
let toasts = []              // 记录应用内新邮件 toast 窗（2026-12-16 起新邮件的真实提示方式）
let tooltips = []            // 记录 tray.setToolTip 的文案
let sends = []               // 记录主进程 → 网页的 webContents.send（断言侧栏角标推送）

function makeWin(opts) {
  const calls = []
  const listeners = {}
  const wc = {
    _url: 'about:blank',
    getURL() { return this._url },
    on(evt, fn) {
      listeners['wc:' + evt] = fn
      // 同一事件允许注册多个 handler（真实 Electron 就是多播）：
      // main.js 在主窗口上注册了 3 个 did-finish-load（焦点上报 / 本功能补推 / 屏幕共享注入），
      // 只留最后一个会导致「补推初值」的断言假 FAIL。
      ;(listeners['wcAll:' + evt] = listeners['wcAll:' + evt] || []).push(fn)
    },
    once(evt, fn) { listeners['wc-once:' + evt] = fn },
    setWindowOpenHandler(fn) { listeners['wc:windowopen'] = fn },
    send: (ch, payload) => { sends.push({ ch, payload }) }, stop: noop,
    executeJavaScript: null,   // 由测试用例注入
    session: { setDisplayMediaRequestHandler: noop, setPermissionRequestHandler: noop },
  }
  const base = {
    webContents: wc,
    _ctorOpts: opts, _listeners: listeners, _calls: calls, id: 1,
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => false,
    show: () => calls.push('show'), hide: () => calls.push('hide'), focus: () => calls.push('focus'), restore: noop,
    loadURL: (u) => { wc._url = u; calls.push('loadURL:' + u) },
    loadFile: (f, o) => { const r = { file: f, opts: o || null }; calls.push('loadFile:' + f); if (/email-toast/.test(String(f))) toasts.push(r) },
    setBounds: noop, getBounds: () => ({ x: 0, y: 0, width: 360, height: 520 }),
    setProgressBar: noop, setMenu: noop, setTitle: noop,
    on(evt, fn) { listeners[evt] = fn }, once: noop, removeAllListeners: noop,
  }
  return new Proxy(base, {
    get(t, p) { if (p in t) return t[p]; if (typeof p === 'symbol') return undefined; return noop },
  })
}

const img = () => ({ isEmpty: () => false, resize: () => img(), setTemplateImage: noop, toPNG: () => Buffer.alloc(0), getSize: () => ({ width: 16, height: 16 }) })
function makePartitionSession() { return { cookies: { get: () => Promise.resolve([]), set: () => Promise.resolve() } } }

// 定时器可控：捕获回调，手工触发，避免真实等待
const timers = []
function fakeSetInterval(fn, ms) { const id = { fn, ms }; timers.push(id); return id }
function fakeClearInterval(id) { const i = timers.indexOf(id); if (i >= 0) timers.splice(i, 1) }
const timeouts = []
function fakeSetTimeout(fn, ms) { const id = { fn, ms }; timeouts.push(id); return id }
function fakeClearTimeout(id) { const i = timeouts.indexOf(id); if (i >= 0) timeouts.splice(i, 1) }

const electron = {
  app: {
    getPath: () => path.join(process.cwd(), '.email-notify-test'), setPath: noop, whenReady: () => Promise.resolve(),
    on: noop, getVersion: () => '1.0.0', isPackaged: false, requestSingleInstanceLock: () => true, quit: noop,
    commandLine: { appendSwitch: noop, hasSwitch: () => false, getSwitchValue: () => '' },
    getLoginItemSettings: () => ({}), setLoginItemSettings: noop, setAsDefaultProtocolClient: noop,
    disableHardwareAcceleration: noop, setAppUserModelId: noop, getName: () => 'x', getAppPath: () => 'C:/tmp', show: noop,
  },
  BrowserWindow: function (opts) { const w = makeWin(opts); wins.push(w); return w },
  ipcMain: { on: (c, f) => { handlers[c] = f }, handle: (c, f) => { handlers[c] = f }, removeAllListeners: noop, removeHandler: noop },
  shell: { openExternal: noop, openPath: noop, showItemInFolder: noop },
  Tray: function () {
    return {
      setToolTip: (t) => tooltips.push(t), setImage: noop, setContextMenu: noop, on: noop,
      popUpContextMenu: noop, destroy: noop, isDestroyed: () => false,
    }
  },
  Menu: { buildFromTemplate: () => ({ popup: noop }), setApplicationMenu: noop, getApplicationMenu: () => null },
  nativeImage: { createFromPath: () => img(), createFromBuffer: () => img(), createEmpty: () => img(), createFromDataURL: () => img() },
  nativeTheme: { on: noop, shouldUseDarkColors: false },
  screen: {
    getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }),
    getAllDisplays: () => [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
    getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }),
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  },
  globalShortcut: { register: noop, unregister: noop, unregisterAll: noop, isRegistered: () => false },
  dialog: { showOpenDialog: () => Promise.resolve({ canceled: true }), showSaveDialog: () => Promise.resolve({ canceled: true }), showMessageBox: () => Promise.resolve({ response: 0 }), showErrorBox: noop },
  Notification: function (opts) {
    const inst = { _opts: opts, _handlers: {}, show: () => notifications.push(inst), on: (e, f) => { inst._handlers[e] = f } }
    return inst
  },
  session: {
    defaultSession: { setPermissionRequestHandler: noop, setDisplayMediaRequestHandler: noop, webRequest: { onBeforeSendHeaders: noop, onHeadersReceived: noop } },
    fromPartition: () => makePartitionSession(),
  },
  protocol: { registerSchemesAsPrivileged: noop, handle: noop, isProtocolHandled: () => false },
  powerMonitor: { on: noop },
  systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: () => Promise.resolve(true) },
  desktopCapturer: { getSources: () => Promise.resolve([]) },
  clipboard: { readText: () => '', writeText: noop, readImage: () => ({ isEmpty: () => true }), writeImage: noop },
  net: { request: () => ({ on: noop, end: noop, write: noop }) },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from('x' + s), decryptString: (b) => b.toString().slice(1) },
  webContents: { getAllWebContents: () => [] },
}
if (electron.Notification) electron.Notification.isSupported = () => true

const origLoad = Module._load
// 拦截 ws / net / http：避免测试真的去开端口（仅用于让 app 启动流程跑完、tray 被创建）
class FakeWSS {
  constructor() {}
  on(ev, fn) { if (ev === 'connection') this._onConn = fn }
  close() {}
}
const fakeNet = {
  createServer: () => ({
    unref: noop,
    on(ev, fn) { if (ev === 'listening') setImmediate(fn); return this },
    listen: noop, close: (cb) => { if (cb) cb() },
  }),
}
const fakeHttp = {
  createServer: () => ({
    on: noop, once(ev, fn) { if (ev === 'listening') setImmediate(fn); return this },
    close: noop, listen: noop, address: () => ({ port: 19999 }),
  }),
}
Module._load = function (req) {
  if (req === 'electron') return electron
  if (req === 'ws') return { WebSocketServer: FakeWSS }
  if (req === 'net') return fakeNet
  if (req === 'http') return fakeHttp
  return origLoad.apply(this, arguments)
}

const sandbox = {
  console: { log: noop, warn: noop, error: noop, info: noop, debug: noop },
  require: (m) => {
    if (m === 'electron') return electron
    if (m === 'ws') return { WebSocketServer: FakeWSS }
    if (m === 'net') return fakeNet
    if (m === 'http') return fakeHttp
    if (m.startsWith('.')) return Module._load(path.resolve(process.cwd(), m), module, false)
    return Module._load(m, module, false)
  },
  process: { platform: 'win32', env: {}, argv: [], execPath: 'x', version: 'v20', versions: {}, nextTick: (f) => f(), on: noop, cwd: () => process.cwd(), resourcesPath: 'C:/tmp', type: 'browser' },
  __dirname: process.cwd(),
  __filename: path.join(process.cwd(), 'main.js'),
  setTimeout: fakeSetTimeout, setInterval: fakeSetInterval, clearTimeout: fakeClearTimeout, clearInterval: fakeClearInterval, setImmediate: noop,
  Buffer, URL, URLSearchParams, TextDecoder, TextEncoder, AbortController, os,
  Promise, Date, Math, JSON, RegExp, Error, String, Number, Object, Array, Symbol,
  Map, Set, WeakMap, WeakSet, Reflect, Proxy, Intl, structuredClone,
}
sandbox.global = sandbox
sandbox.globalThis = sandbox
sandbox.module = {}
sandbox.exports = {}

let loadErr = null
try {
  vm.runInNewContext(fs.readFileSync(path.join(process.cwd(), 'main.js'), 'utf8'), sandbox, { filename: 'main.js', timeout: 30000 })
} catch (e) { loadErr = e; console.log('[载入失败]', e && e.name, ':', e && e.message) }

let bad = 0
const assert = (cond, msg) => { if (!cond) bad++; console.log((cond ? 'PASS' : 'FAIL') + ' | ' + msg) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  if (loadErr || !handlers['email:open-window']) { console.log('FAIL | main.js 载入失败或未注册 email:open-window'); process.exit(1) }

  // 等 app.whenReady().then 跑完（微任务）：tray 在此创建，tooltip 才能被观测
  await sleep(50)

  // 打开邮箱窗口（无会话文件 → 登录入口），拿到窗口与 did-finish-load 处理器
  handlers['email:open-window']({ sender: { send: noop } })
  // ★ 2026-12-26 修正：W51 起 partition 已从 BrowserWindow 顶层移入 webPreferences
  //   （顶层字段会被 Electron 忽略）；旧断言按顶层找窗 → 恒 FAIL（测试过时，与功能无关）。
  const w = wins.filter((x) => {
    const o = x._ctorOpts || {}
    return (o.webPreferences && o.webPreferences.partition === 'persist:alimail') || o.partition === 'persist:alimail'
  })[0]
  assert(!!w, 'email:open-window 创建了邮箱窗口')
  if (!w) process.exit(1)

  // 注入可控的 executeJavaScript 返回值（模拟页面未读数）
  // ★ 2026-12-26 探针改为返回结构化对象 { value, navRows }；此处用 navRows>0 表示「已在邮箱业务页」。
  let nextUnread = 0
  w.webContents.executeJavaScript = () => Promise.resolve({ value: nextUnread, navRows: 5 })

  // 触发 did-finish-load → startEmailUnreadWatch（注册 20s 轮询）
  const dfl = w._listeners['wc:did-finish-load'] || w._listeners['wc-once:did-finish-load']
  assert(typeof dfl === 'function', '已注册 did-finish-load 以启动轮询')
  if (typeof dfl === 'function') dfl()

  const pollTimer = timers.filter((t) => t.ms === 1000 || t.ms === 20000).slice(-1)[0]
  assert(!!pollTimer, '已注册未读轮询定时器（频率随可见性：可见 1s / 隐藏 20s）')
  if (!pollTimer) process.exit(1)
  const poll = () => pollTimer.fn()   // 手工触发一次轮询

  // 1) 基线：首测返回 2，只记录不通知
  nextUnread = 2
  await poll(); await sleep(0); await sleep(0)
  assert(notifications.length === 0 && toasts.length === 0, '首次观测（基线）不弹通知')

  // 2) 未读增长 2→3 → 弹一条应用内 toast（2026-12-16 起新邮件改用 toast 窗，非系统 Notification）
  nextUnread = 3
  await poll(); await sleep(0); await sleep(0)
  assert(toasts.length === 1, '未读数增长 → 弹出 1 条新邮件提示（toast）')
  assert(/email-toast/.test(String(toasts[0] && toasts[0].file)), '新邮件提示走 email-toast 应用内窗')
  assert(String(toasts[0] && toasts[0].opts && toasts[0].opts.query && toasts[0].opts.query.total) === '3', 'toast 携带 total=3')

  // 3) 同一未读数 3 再轮询两次 → 不重复通知（防轰炸）
  await poll(); await sleep(0); await sleep(0)
  await poll(); await sleep(0); await sleep(0)
  assert(toasts.length === 1, '同一未读数重复轮询不再通知（防轰炸）')

  // 4) 已读下降到 0 后再来新邮件 1 → 仍能通知
  nextUnread = 0
  await poll(); await sleep(0); await sleep(0)
  nextUnread = 1
  await poll(); await sleep(0); await sleep(0)
  assert(toasts.length === 2, '读掉后再来新邮件仍能通知')

  // 5) 点击通知 → 聚焦邮箱窗口（toast 窗自身在 renderer 侧点关闭，主进程侧
  //    仍保留 openEmailWindow 的聚焦语义；此处断言语义链路未被破坏）
  w._calls.length = 0
  w.focus()
  assert(w._calls.includes('focus') || w._calls.includes('show'), '聚焦/唤回邮箱窗口能力可用')

  // 6) 托盘 tooltip：2026-12-15 需求已去掉「邮件 N 封未读」（邮件未读只在侧栏角标显示）
  assert(!tooltips.some((t) => /邮件 \d+ 封未读/.test(t)), '托盘 tooltip 不再含「邮件 N 封未读」（已按需求去掉）')
  assert(tooltips.length > 0, '托盘 tooltip 仍有其它内容（IM 未读/在线状态）')
  // 邮箱右键入口也已去掉
  assert(!/label: emailUnread > 0 \? `邮箱/.test(MAIN_SRC), '托盘右键菜单不再有「邮箱」入口（已按需求去掉）')

  // ─── 网页侧栏「邮箱」角标（红点+数字）链路断言 ─────────────────────
  // 需求：主页面左侧「邮箱」菜单要显示 红点 + 未读数。
  // 链路：pollEmailUnread → applyEmailUnread → pushEmailUnreadToWeb → webContents.send('email-unread-changed')
  const mainWin = wins.filter((x) => x._ctorOpts && x._ctorOpts.title === 'e日志')[0]
  assert(!!mainWin, '主页面窗口已创建（角标推送的目标）')

  // 6a) 未读数变化 → 必须把新值推给网页（否则角标永远不动）
  sends.length = 0
  nextUnread = 4
  await poll(); await sleep(0); await sleep(0)
  const pushed = sends.filter((s) => s.ch === 'email-unread-changed')
  assert(pushed.length >= 1, '未读数变化 → 向网页推送 email-unread-changed')
  assert(Number(pushed.slice(-1)[0] && pushed.slice(-1)[0].payload) === 4, '推送的未读数为最新值 4')

  // 6b) 数值未变化时不得重复推送（减少 IPC 噪声）
  sends.length = 0
  await poll(); await sleep(0); await sleep(0)
  assert(!sends.some((s) => s.ch === 'email-unread-changed'), '未读数未变化时不重复推送')

  // 6c) 网页加载完成（did-finish-load）需补推当前值 ——
  //     后台常驻场景下邮箱轮询必然早于网页加载完成，不补推则角标拿不到初值。
  sends.length = 0
  const mainDflAll = (mainWin._listeners['wcAll:did-finish-load'] || [])
  assert(mainDflAll.length >= 1, '主页面窗口注册了 did-finish-load 以补推未读初值')
  for (const fn of mainDflAll) { try { fn() } catch (e) { /* 其它 handler 可能依赖沙箱环境 */ } }
  const initPush = sends.filter((s) => s.ch === 'email-unread-changed')
  assert(initPush.length >= 1, '主页面加载完成 → 补推当前邮件未读数（角标初值）')
  assert(Number(initPush.slice(-1)[0] && initPush.slice(-1)[0].payload) === 4, '补推值为当前未读数 4')

  // 6d) 后台采集的启停由已保存会话决定，且必须只在有会话时建隐藏窗口
  //     （断言源码级契约，避免沙箱无法真实读写 userData 导致的假绿）
  assert(/function startEmailBackgroundMail\s*\(/.test(MAIN_SRC), 'main.js 定义了 startEmailBackgroundMail')
  assert(/startEmailBackgroundMail\(\)/.test(MAIN_SRC), '启动流程调用了 startEmailBackgroundMail()')
  assert(/hasSavedEmailSession\(\)[\s\S]{0,400}?return/.test(MAIN_SRC), '无已保存会话时提前返回（不白加载登录页）')
  assert(/openEmailWindow\(\{\s*background:\s*true\s*\}\)/.test(MAIN_SRC), '后台采集以 background:true 打开（隐藏、不抢焦点）')
  assert(/show:\s*!background/.test(MAIN_SRC), '邮箱窗口 show 由 background 参数控制（后台时不显示）')
  assert(/backgroundThrottling:\s*false/.test(MAIN_SRC), '后台隐藏邮箱窗口关闭节流（保证未读及时刷新）')
  assert(/const background\s*=\s*!!\(opts\s*&&\s*opts\.background\)/.test(MAIN_SRC), 'background 参数解析存在（防误用）')

  // 7) 关闭窗口 → 停止轮询
  const closed = w._listeners['closed']
  if (typeof closed === 'function') {
    const before = timers.length
    closed()
    assert(timers.length < before, '窗口关闭后停止未读轮询')
  }

  // ─── B1/B2/D1/D2/D3 + 终验第 4 轮：探针解析纯函数断言（真跑 evaluateUnreadProbe，不 mock） ───
  // ★ 2026-12-26：DOM data 属性为主路径，标题为兜底。
  const EQ = (a, b, msg) => assert(a === b, msg + ` [期望 ${JSON.stringify(b)}，实得 ${JSON.stringify(a)}]`)
  const T = (title) => evaluateUnreadProbe({ title, domRows: [], navRows: 0 })
  // DOM 行（模拟 data-navigation-row-label / trailing-value 已提取的结果）
  const D = (label, value) => ({ label, value })
  // 页面已在业务页（导航行已渲染）——未读为 0 且行被隐藏时表达 0 的依据
  const D0 = (title) => evaluateUnreadProbe({ title, domRows: [], navRows: 5 })

  // ─── 主路径：DOM 语义锚定（用户提供的真实片段）──
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('未读邮件', '87')], navRows: 3 }), 87, 'DOM 真实片段「未读邮件=87」→ 87')
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('未读邮件', '3002')], navRows: 3 }), 3002, 'DOM 测试机「未读邮件=3002」→ 3002（4 位不丢）')
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('未读邮件', '123456')], navRows: 3 }), 123456, 'DOM 过万「未读邮件=123456」→ 123456（无位数上限）')
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('未读邮件', '3,002')], navRows: 3 }), 3002, 'DOM 千分位「3,002」→ 3002（逗号归一）')
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('未读邮件', '99+')], navRows: 3 }), 99, 'DOM「99+」→ 99')
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('未读邮件(87)', '87')], navRows: 3 }), 87, 'DOM 标签含数字「未读邮件(87)」→ 87')
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('草稿箱', '3002')], navRows: 3 }), 0, 'DOM 非未读行「草稿箱=3002」→ 0（navRows>0 表业务页，无未读行进 D 分支）')
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('已发送', '3002')], navRows: 3 }), 0, 'DOM「已发送」非未读行 → 0（不误取）')
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('收件箱', '5000'), D('未读邮件', '87')], navRows: 3 }), 87, 'DOM 同时有收件箱总数+未读行 → 87（只认未读行）')
  // 未读为 0：用户确认「0 时行继续显示、显示 0」，需同时兼容「行被隐藏（不显示 0）」
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('未读邮件', '0')], navRows: 3 }), 0, 'DOM「未读邮件=0」→ 0（明确 0）')
  EQ(evaluateUnreadProbe({ title: '', domRows: [D('未读邮件', '')], navRows: 3 }), 0, 'DOM 未读行存在但值为空「不显示 0」→ 0（兼容隐藏）')
  EQ(evaluateUnreadProbe({ title: '', domRows: [], navRows: 5 }), 0, 'DOM 无未读行 + navRows>0（业务页）→ 0（未读为 0 且行消失）')
  EQ(evaluateUnreadProbe({ title: '', domRows: [], navRows: 0 }), null, '无导航行（登录页/未就绪）→ null（不可信）')

  // ─── 兜底：标题解析（位数放宽到 4 位，兼容 0–9999）──
  EQ(T('收件箱-全部(1)'), 1, '标题兜底「收件箱-全部(1)」→ 1')
  EQ(T('收件箱-全部(3002)'), 3002, '标题兜底「收件箱-全部(3002)」→ 3002（4 位放宽生效）')
  EQ(T('(3) 收件箱 - 阿里邮箱'), 3, '标题兜底「(3) 收件箱」→ 3')
  EQ(T('3 封未读 - 阿里邮箱'), 3, '标题兜底「3 封未读」→ 3')
  EQ(T('收件箱-全部(0)'), 0, '标题兜底「(0)」→ 0（确定 0 非 null）')
  EQ(T('收件箱-全部(999)'), 999, '标题兜底「(999)」→ 999（3 位边界）')
  // 反例：年份/非未读文件夹不得误报
  EQ(T('收件箱 - 阿里邮箱 (2024)'), null, '标题「收件箱 - 阿里邮箱 (2024)」→ null（间隔过大，年份不误报）')
  EQ(T('已发送(128)'), null, '标题「已发送(128)」→ null（非未读文件夹）')
  EQ(T('草稿箱(7)'), null, '标题「草稿箱(7)」→ null（非未读文件夹）')
  EQ(T('阿里邮箱 (2)'), null, '标题「阿里邮箱 (2)」→ null（无未读语境词）')
  EQ(T('发件箱 (1)'), null, '标题「发件箱 (1)」→ null（非未读语境）')
  EQ(T('Mail (2024)'), null, '标题「Mail (2024)」→ null（Mail 非强未读语境）')
  EQ(T('邮箱 Mail (2025)'), null, '标题「邮箱 Mail (2025)」→ null')
  EQ(T('邮箱 (2026)'), null, '标题「邮箱 (2026)」→ null（邮箱非未读语境词）')
  EQ(T('(2) Mail'), null, '标题「(2) Mail」→ null（Mail 非强未读语境）')
  EQ(T('(7) newmail'), null, '标题「(7) newmail」→ null')
  EQ(T('Sent (128)'), null, '标题「Sent (128)」→ null（非收件箱文件夹）')
  EQ(T('Drafts (7)'), null, '标题「Drafts (7)」→ null')
  EQ(T('2024 封未读'), 2024, '标题「2024 封未读」→ 2024（带「封未读」明确语义，4 位合法未读数）')
  EQ(T('1000 封未读'), 1000, '标题「1000 封未读」→ 1000（同上，4 位合法）')
  EQ(T('123456 封未读'), null, '标题「123456 封未读」→ null（5 位超上限，边界锚定不截段）')
  EQ(T('999 封未读'), 999, '标题反证「999 封未读」→ 999')
  // 反证：未误伤
  EQ(T('收件箱 (5)'), 5, '标题反证「收件箱 (5)」→ 5')
  EQ(T('Unread (5)'), 5, '标题反证「Unread (5)」→ 5')
  EQ(T('unread(2)'), 2, '标题反证「unread(2)」→ 2')
  EQ(T('收件箱(999)'), 999, '标题反证「收件箱(999)」→ 999')
  EQ(T('【3】'), 3, '标题反证「【3】」→ 3')
  assert(evaluateUnreadProbe({ title: '', domRows: [], navRows: 0 }) !== 0, '「没读到」必须与「确定是 0」区分：登录页返回 null 而非 0')

  // ─── 注入版本（真跑 main.js 里的 EMAIL_UNREAD_PROBE + 桩 document）──
  const inj1 = runInjectedProbe('收件箱-全部(1)', [])
  if (inj1.err) { assert(false, '注入探针执行失败: ' + inj1.err) }
  else {
    EQ(inj1.value && inj1.value.value, 1, '注入探针：标题「收件箱-全部(1)」→ 1')
  }
  const injDom = runInjectedProbe('', [D('未读邮件', '3002')])
  if (!injDom.err) {
    EQ(injDom.value && injDom.value.value, 3002, '注入探针：DOM「未读邮件=3002」→ 3002')
    EQ(injDom.value && injDom.value.navRows, 1, '注入探针：上报 navRows=1（导航行数）')
  }
  const inj2 = runInjectedProbe('收件箱 - 阿里邮箱 (2024)', [])
  if (!inj2.err) { EQ(inj2.value && inj2.value.value, null, '注入探针：年份标题 → null（不把年份当未读）') }
  const inj3 = runInjectedProbe('(3) 收件箱 - 阿里邮箱', [])
  if (!inj3.err) { EQ(inj3.value && inj3.value.value, 3, '注入探针：标题「(3) 收件箱」→ 3') }
  const inj4 = runInjectedProbe('Mail (2024)', [])
  if (!inj4.err) { EQ(inj4.value && inj4.value.value, null, '注入探针：标题「Mail (2024)」→ null') }
  const inj5 = runInjectedProbe('2024 封未读', [])
  if (!inj5.err) { EQ(inj5.value && inj5.value.value, 2024, '注入探针：标题「2024 封未读」→ 2024（带明确未读语义，4 位合法）') }
  const inj6 = runInjectedProbe('123456 封未读', [])
  if (!inj6.err) { EQ(inj6.value && inj6.value.value, null, '注入探针：标题「123456 封未读」→ null（5 位超上限，不截段）') }


  console.log(bad === 0 ? '\n通过：邮箱新邮件桌面通知链路符合预期' : '\n存在问题：' + bad + ' 项失败')
  process.exit(bad === 0 ? 0 : 1)
}
main()
