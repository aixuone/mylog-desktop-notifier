// 剪贴板权限回归：确认 setupScreenShare() 注册的 setPermissionCheckHandler
// 对 Electron 真实权限名 'clipboard-sanitized-write' 返回 allow。
//
// 背景：曾把权限名写成 'clipboard-write'（Chromium 叫法），而 Electron 的
// setPermissionCheckHandler / setPermissionRequestHandler 只认 'clipboard-sanitized-write'，
// 导致渲染进程 navigator.clipboard.write（复制图片）永远 NotAllowedError。
const fs = require('fs')
const vm = require('vm')
const path = require('path')
const Module = require('module')

const noop = () => {}
const handlers = {}
let permCheck = null
let permRequest = null

const img = () => ({
  isEmpty: () => false, resize: () => img(), setTemplateImage: noop,
  toPNG: () => Buffer.alloc(0), getSize: () => ({ width: 16, height: 16 }),
})

function makeWin() {
  const wc = {
    _url: 'about:blank',
    getURL() { return this._url },
    on: noop, once: noop, send: noop, stop: noop,
    executeJavaScript: () => Promise.resolve(),
    setWindowOpenHandler: noop,
    session: { setDisplayMediaRequestHandler: noop, setPermissionRequestHandler: noop },
  }
  const w = {
    webContents: wc,
    id: 1,
    isDestroyed: () => false, isVisible: () => false, isMinimized: () => false,
    isFocused: () => false, show: noop, hide: noop, focus: noop, restore: noop,
    loadURL: (u) => { wc._url = u }, loadFile: noop,
    setBounds: noop, getBounds: () => ({ x: 0, y: 0, width: 360, height: 520 }),
    setProgressBar: noop, setMenu: noop, setTitle: noop,
    on: noop, once: noop, removeAllListeners: noop,
  }
  return new Proxy(w, {
    get(t, p) {
      if (p in t) return t[p]
      if (typeof p === 'symbol') return undefined
      return noop
    },
  })
}

const electron = {
  app: {
    getPath: () => 'C:/tmp', setPath: noop,
    // 保持 never-resolve：避免触发完整初始化（找端口/建窗），
    // 改为在 code 末尾导出 setupScreenShare 直接调用（权限注册就在里面）
    whenReady: () => new Promise(() => {}),
    on: noop, getVersion: () => '1.0.0', isPackaged: false,
    requestSingleInstanceLock: () => true, quit: noop,
    commandLine: { appendSwitch: noop, hasSwitch: () => false, getSwitchValue: () => '' },
    getLoginItemSettings: () => ({}), setLoginItemSettings: noop, setAsDefaultProtocolClient: noop,
    disableHardwareAcceleration: noop, setAppUserModelId: noop,
    getName: () => 'x', getAppPath: () => 'C:/tmp', show: noop,
  },
  BrowserWindow: function () { return makeWin() },
  ipcMain: { on: (c, f) => { handlers[c] = f }, handle: (c, f) => { handlers[c] = f }, removeAllListeners: noop, removeHandler: noop },
  shell: { openExternal: noop, openPath: noop, showItemInFolder: noop },
  Tray: function () { return { setToolTip: noop, setImage: noop, setContextMenu: noop, on: noop, popUpContextMenu: noop, destroy: noop, isDestroyed: () => false } },
  Menu: { buildFromTemplate: () => ({ popup: noop }), setApplicationMenu: noop, getApplicationMenu: () => null },
  nativeImage: { createFromPath: () => img(), createFromBuffer: () => img(), createEmpty: () => img(), createFromDataURL: () => img() },
  nativeTheme: { on: noop, shouldUseDarkColors: false },
  screen: {
    getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }),
    getAllDisplays: () => [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
    getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  },
  globalShortcut: { register: noop, unregister: noop, unregisterAll: noop, isRegistered: () => false },
  dialog: {
    showOpenDialog: () => Promise.resolve({ canceled: true }),
    showSaveDialog: () => Promise.resolve({ canceled: true }),
    showMessageBox: () => Promise.resolve({ response: 0 }),
    showErrorBox: noop,
  },
  Notification: function () { return { show: noop, on: noop } },
  session: {
    defaultSession: {
      setPermissionRequestHandler: (f) => { permRequest = f },
      setPermissionCheckHandler: (f) => { permCheck = f },
      setDisplayMediaRequestHandler: noop,
      webRequest: { onBeforeSendHeaders: noop, onHeadersReceived: noop },
    },
  },
  protocol: { registerSchemesAsPrivileged: noop, handle: noop, isProtocolHandled: () => false },
  powerMonitor: { on: noop },
  systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: () => Promise.resolve(true) },
  desktopCapturer: { getSources: () => Promise.resolve([]) },
  clipboard: { readText: () => '', writeText: noop, readImage: () => ({ isEmpty: () => true }), writeImage: noop },
  net: { request: () => ({ on: noop, end: noop, write: noop }) },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: () => Buffer.alloc(0), decryptString: () => '' },
  webContents: { getAllWebContents: () => [] },
}

const origLoad = Module._load
Module._load = function (req) {
  if (req === 'electron') return electron
  return origLoad.apply(this, arguments)
}

const sandbox = {
  console: { log: noop, warn: noop, error: noop, info: noop, debug: noop },
  require: (m) => {
    if (m === 'electron') return electron
    if (m.startsWith('.')) return Module._load(path.resolve(process.cwd(), m), module, false)
    return Module._load(m, module, false)
  },
  process: {
    platform: 'win32', env: {}, argv: [], execPath: 'x', version: 'v20', versions: {},
    nextTick: (f) => f(), on: noop, cwd: () => process.cwd(), resourcesPath: 'C:/tmp', type: 'browser',
  },
  __dirname: process.cwd(),
  __filename: path.join(process.cwd(), 'main.js'),
  setTimeout: () => 0, setInterval: () => 0, clearTimeout: noop, clearInterval: noop, setImmediate: () => 0,
  Buffer, URL, URLSearchParams, TextDecoder, TextEncoder, AbortController,
  Promise, Date, Math, JSON, RegExp, Error, String, Number, Object, Array, Symbol,
  Map, Set, WeakMap, WeakSet, Reflect, Proxy, Intl, structuredClone,
}
sandbox.global = sandbox
sandbox.globalThis = sandbox
sandbox.module = {}
sandbox.exports = {}

const code = fs.readFileSync(path.join(process.cwd(), 'main.js'), 'utf8')
  // 追加导出 hook：以真实函数体调用权限注册逻辑（setupScreenShare 内含 setPermission*Handler）
  + '\n;globalThis.__hookSetupPermission = setupScreenShare;'
try {
  vm.runInNewContext(code, sandbox, { filename: 'main.js', timeout: 30000 })
  sandbox.__hookSetupPermission()
} catch (e) {
  console.log('[载入/调用失败]', e && e.name, ':', e && e.message)
  process.exit(1)
}

let bad = 0
const MAIN = 'https://data.tygps.com/mylog-pc/'
const WC = { getURL: () => MAIN }

if (typeof permCheck !== 'function') {
  console.log('FAIL | setPermissionCheckHandler 未注册')
  bad++
} else {
  // Electron 真实权限名（clipboard-sanitized-write）必须放行
  const cases = [
    ['clipboard-sanitized-write', true],
    ['clipboard-read', true],
    ['media', true],
    ['camera', false], // 非安全清单：不允许
  ]
  for (const [perm, expect] of cases) {
    const got = permCheck(WC, perm, MAIN)
    const ok = got === expect
    if (!ok) bad++
    console.log((ok ? 'PASS | ' : 'FAIL | ') + perm + ' → ' + got + '（期望 ' + expect + '）')
  }
  // 非可信来源必须拒绝
  const gotEvil = permCheck({ getURL: () => 'https://evil.example.com/' }, 'clipboard-sanitized-write', 'https://evil.example.com/')
  const okEvil = gotEvil === false
  if (!okEvil) bad++
  console.log((okEvil ? 'PASS | ' : 'FAIL | ') + '非可信来源 clipboard-sanitized-write → ' + gotEvil + '（期望 false）')
}

if (typeof permRequest === 'function') {
  let allowed = null
  permRequest(WC, 'clipboard-sanitized-write', (v) => { allowed = v }, { requestingUrl: MAIN })
  const ok = allowed === true
  if (!ok) bad++
  console.log((ok ? 'PASS | ' : 'FAIL | ') + 'request handler clipboard-sanitized-write → ' + allowed + '（期望 true）')
}

console.log(bad === 0 ? '\n通过：剪贴板写权限已放行（clipboard-sanitized-write）' : '\n存在问题：' + bad)
process.exit(bad === 0 ? 0 : 1)
