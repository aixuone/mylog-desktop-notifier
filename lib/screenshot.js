// lib/screenshot.js
// ─────────────────────────────────────────────────────────────────────────────
// 快捷键截图（主进程控制器）
//
// 需求来源：todo rEupCp「需要增加一个支持按快捷键触发截图功能」
//          + 2026-12-12「截图工具要有置顶与下载功能，兼容 mac / windows」
//
// ── 选型变更（2026-12-12，用户明确要求换库）──────────────────────────────
// 旧库：`electron-screenshots` 0.6.2
//   · 无「贴图置顶」能力（全库搜 pin/贴图/钉住 零命中）
//   · 工具栏是编译好的 React 产物（react-screenshots），**无按钮扩展接口**
//   · 依赖原生模块 `node-screenshots`（打包需按平台分发 win32-x64 / darwin-*）
//
// 新库：`@open-snapora/electron` 1.0.7（MIT）
//   · **内置贴图置顶**：`PINNED_CHANNELS` / `resolvePinnedResources` 为一等公民，
//     截图工具栏自带「竖向 pin 按钮」→ 生成无边框、可拖动、可缩放、始终置顶的窗口
//   · **内置下载**：截图层自带 copy / save；贴图窗右键可 copy / save / close
//   · **纯 JS，无原生二进制**（实测 `find -name "*.node"` 零命中）⇒ 跨平台打包更简单
//   · peerDependencies: electron >= 30（本项目 32.3.3 ✅）
//
// ⚠️ 兼容性核实（PoC 实测，非推断）：在 Electron 32 下
//   `setupElectronSnapora()` 成功、渲染层注入 `window.electronSnapora = {capture, cancel}`、
//   `resolveOverlayResources()` / `resolvePinnedResources()` 返回正确 htmlPath。
//
// ⚠️ 备选 `electron-snapora` 需 Electron **42+**，本项目 32 不兼容，故未采用。
//
// ── 对外接口未变（main.js / 设置面板 无需改动）──────────────────────────
//   init(opts) / rebind(hotkey) / dispose() / triggerCapture() / getAccel()
//   快捷键注册与候选回退逻辑保持原样（globalShortcut.register 可能因系统占用返回 false）。
//
// ── 汉化（2026-12-12，用户口径：「带置顶的截图工具需要汉化，客户看不懂英文」）──
//   新库**内建 zh-CN 文案表**（`LOCALE_MESSAGES['zh-CN']`，30+ 条，见下），
//   只需在 `manager.capture(options)` 里传 `locale: 'zh-CN'` 即全量生效：
//     · 工具栏按钮 tooltip / aria-label：矩形·椭圆·箭头·画笔·文字·马赛克·水印
//       · 撤销·重做·保存·固定到屏幕·取消·完成 等
//       · 面板：标注工具 / 操作历史 / 标注样式 / 输出操作 / 线条宽度 / 字号 / 模糊度 …
//     · 贴图窗右键菜单（menuLabels）：操作 / 复制 / 已复制 / 保存 / 关闭
//   ⚠️ 必须走 **capture 级 options**，不能只依赖 setup 级：库的 `parseScreenshotOptions`
//      在 IPC 入口解析 captureOptions，`applyLocale()` 读的就是这份（overlay/main.js:1893）。
//   ⚠️ 不覆盖 `messages`（保持用库自带中文，便于后续升级库时自动跟进）。
// ─────────────────────────────────────────────────────────────────────────────

/** 截图 UI 语言。目前固定简体中文（产品面向国内客户）。 */
const SCREENSHOT_LOCALE = 'zh-CN'

const { globalShortcut } = require('electron')

// 候选快捷键：默认 Ctrl/⌘+Shift+A；若被占用依次回退（避免与主窗口 Ctrl+Shift+M 冲突）
const HOTKEY_CANDIDATES = [
  'CommandOrControl+Shift+A',
  'CommandOrControl+Alt+A',
  'CommandOrControl+Shift+F1',
]

let _snapora = null          // setupElectronSnapora 的返回值 { manager, preloadPath, unregister }
let _registeredAccel = null  // 实际注册成功的加速器串
let _log = function () {}
let _lastResult = null       // 最近一次截图结果（供诊断/测试）
// 隐藏/恢复主窗的回调（由 main.js 注入；本模块不直接依赖 main.js，保持独立可测）
//   hideForCapture(): 截图前把 e日志 窗口藏起来（不藏的话截进去的是自己）
//   restoreAfterCapture(): 截图结束后恢复原可见性
let _hideForCapture = null
let _restoreAfterCapture = null
// 「截图时是否隐藏 e日志窗口」的读取函数（由 main.js 注入：读 settingsStore）
//   注入而非直接 require settingsStore —— 本模块保持零外部状态依赖，便于单测。
let _shouldHideWindow = function () { return true }   // 默认 true（与产品口径一致）
let _hideInFlight = false    // 本地互斥：隐藏→截图→恢复 期间不接受新的触发

/**
 * 初始化截图能力并注册全局快捷键。
 * @param {object} opts
 * @param {string} [opts.hotkey] 首选快捷键（用户自定义），失败时仍走候选回退
 * @param {(msg:string, err?:Error)=>void} [opts.log] 日志函数
 * @param {()=>void} [opts.hideForCapture] 截图前隐藏主窗（由 main.js 注入）
 * @param {()=>void} [opts.restoreAfterCapture] 截图后恢复主窗（由 main.js 注入）
 * @param {()=>boolean} [opts.shouldHideWindow] 读取「截图时隐藏窗口」开关（由 main.js 注入）
 * @returns {{ok:boolean, accel:string|null, reason?:string}}
 */
function init(opts) {
  opts = opts || {}
  _log = typeof opts.log === 'function' ? opts.log : function () {}
  _hideForCapture = typeof opts.hideForCapture === 'function' ? opts.hideForCapture : null
  _restoreAfterCapture = typeof opts.restoreAfterCapture === 'function' ? opts.restoreAfterCapture : null
  if (typeof opts.shouldHideWindow === 'function') _shouldHideWindow = opts.shouldHideWindow
  try {
    if (_snapora) return { ok: true, accel: _registeredAccel } // 幂等

    // 懒加载：setupElectronSnapora 会注册 IPC、准备 overlay/pinned 资源，
    // 必须在 app ready 之后调用（本函数由 main.js 在 whenReady 内调用）。
    const { setupElectronSnapora } = require('@open-snapora/electron')
    _snapora = setupElectronSnapora({
      // ── busyPolicy（2026-12-25 修正）────────────────────────────────────
      // 曾用 'queue'（注释写「连按更符合预期」）—— 实测这是错的：
      //   'queue' = 忙时**排队**，前一次完成/取消后**自动弹出下一次** ⇒
      //   张旭男反馈「截完图又出现一个，点确认又出现一个」正是它造成的
      //   （连按 N 次 = 排 N 个会话，逐个弹）。
      // 库只支持两个值（源码校验：`["reject","queue"]`，其它抛 TypeError）：
      //   · 'reject' → 忙时直接返回 { status:'failed', code:'CAPTURE_BUSY' }，不再弹窗
      //   · 'queue'  → 忙时入队，稍后自动重弹（本地不要）
      // 期望行为：**同一时刻只允许一个截图浮层**；用户连按快捷键也只响应一次。
      // 时序保证（已核实库源码）：capture() 先查 #activeJobId，而 #executeCapture
      //   在**任何 await 之前**同步置位 #activeJobId ⇒ 首次调用尚未返回 Promise 时，
      //   后续调用即已被判忙 ⇒ 连按（含同一 tick 内）都能被可靠挡住。
      busyPolicy: 'reject',
      // 入库上限取 1（库**强制** 1~100 的整数，否则抛 TypeError，故不能写 0）：
      // 这是双保险 —— 即使将来有人把 busyPolicy 改回 'queue'，队列最多也只积 1 个，
      // 不会出现「连按 N 次弹 N 个」。真正的防护由上面的 busyPolicy:'reject' 承担。
      maxQueuedCaptures: 1,
    })
    _log('[Screenshot] @open-snapora/electron 已初始化（内置贴图置顶 + 下载/保存）')
    _log('[Screenshot] preload=' + _snapora.preloadPath)

    // 注册全局快捷键（首选 + 候选回退）
    const candidates = []
    if (typeof opts.hotkey === 'string' && opts.hotkey.trim()) candidates.push(opts.hotkey.trim())
    HOTKEY_CANDIDATES.forEach((k) => { if (candidates.indexOf(k) === -1) candidates.push(k) })

    const failed = []
    for (const accel of candidates) {
      try {
        if (globalShortcut.register(accel, () => { triggerCapture() })) {
          _registeredAccel = accel
          _log('[Screenshot] 全局快捷键注册成功: ' + accel)
          if (failed.length) _log('[Screenshot] 以下快捷键被占用已跳过: ' + failed.join(', '))
          return { ok: true, accel }
        }
      } catch (e) { /* 单个加速器异常不影响后续候选 */ }
      failed.push(accel)
    }

    // 全部失败：明确报错，不静默
    const reason = '所有候选快捷键均被占用: ' + failed.join(', ')
    _log('[Screenshot] 注册失败 ' + reason)
    return { ok: false, accel: null, reason }
  } catch (e) {
    _log('[Screenshot] 初始化失败: ' + (e && e.message))
    return { ok: false, accel: null, reason: (e && e.message) || 'init error' }
  }
}

/**
 * 触发一次截图（供快捷键 / 网页胶囊 / 菜单调用）。
 *
 * 2026-12-25 新增「截图时隐藏 e日志窗口」（张旭男需求，默认勾选）：
 *   勾选时：截图浮层出现**之前**先把主窗藏起来（否则截进去的是自己），
 *           截图结束（完成/取消/失败）后**一定**恢复原可见性。
 *   未勾选：完全不碰窗口，行为与从前一致。
 *
 * ⚠️ 恢复必须覆盖所有退出路径：cancelled / failed / 异常 / 连按被拒。
 *    任何一条漏掉都会让主窗「消失不回来」—— 这是比不隐藏更严重的故障。
 */
function triggerCapture() {
  try {
    if (!_snapora || !_snapora.manager) return
    // 本地互斥：隐藏→截图→恢复 期间重复触发直接忽略（与库的 busyPolicy:'reject' 双保险）。
    // 必要性：库的忙判定只在 capture() 之后生效，而我们要在 capture() **之前**做隐藏，
    // 这个窗口期里如果连按，会重复走「隐藏→恢复」，导致恢复时机错乱。
    if (_hideInFlight) {
      _log('[Screenshot] 已忽略：隐藏/截图流程进行中')
      return
    }
    const wantHide = !!(_hideForCapture && _restoreAfterCapture && _shouldHideWindow())
    if (wantHide) {
      try {
        _hideForCapture()
        _hideInFlight = true
        _log('[Screenshot] 已隐藏 e日志窗口，开始截图')
      } catch (e) {
        // 隐藏失败不阻断截图（宁可截到窗口，也不能因为隐藏失败就没法截图）
        _log('[Screenshot] 隐藏窗口失败（继续截图）: ' + (e && e.message))
        _hideInFlight = false
      }
    }
    // 恢复函数：幂等 + 覆盖所有退出路径
    const restore = () => {
      if (!_hideInFlight) return
      _hideInFlight = false
      try { _restoreAfterCapture() ; _log('[Screenshot] 已恢复 e日志窗口') } catch (e) { _log('[Screenshot] 恢复窗口失败: ' + (e && e.message)) }
    }
    // ⚠️ 必须把 locale 放在 capture 的**第一参**（captureOptions）——
    //    库把它透传给 overlay（`applyLocale`）与贴图窗（`getPinnedMenuLabels`）。
    const r = _snapora.manager.capture({ locale: SCREENSHOT_LOCALE })
    if (r && typeof r.then === 'function') {
      r.then((res) => {
        _lastResult = res
        // status: completed | cancelled | failed
        const st = res && res.status
        // 忙时被拒（busyPolicy='reject'）：不是故障，是「已有截图在进行中」的预期结果。
        // 正常用户连按快捷键会命中这里，记成「失败」会造成日志噪音与误判，故单列一条。
        const code = res && res.code
        if (st === 'completed') {
          // output.action: copy | save | pin
          const act = (res.output && res.output.action) || '?'
          _log('[Screenshot] 完成 | 输出=' + act + ' | bounds=' + JSON.stringify(res.bounds || {}))
        } else if (st === 'cancelled') {
          _log('[Screenshot] 已取消')
        } else if (code === 'CAPTURE_BUSY') {
          _log('[Screenshot] 已忽略：上一次截图尚未结束（同一时刻只允许一个截图浮层）')
        } else {
          _log('[Screenshot] 失败: ' + JSON.stringify((res && res.error) || res))
        }
        restore()
      }).catch((e) => {
        _log('[Screenshot] capture 异常: ' + (e && e.message))
        restore()
      })
    } else {
      // capture() 没有返回 Promise（异常形态）：立即恢复，不能把窗口留在隐藏态
      restore()
    }
  } catch (e) {
    _log('[Screenshot] capture 抛出异常: ' + (e && e.message))
    // 兜底：上面的 restore 是闭包内定义的，这里用状态位直接恢复
    if (_hideInFlight) {
      _hideInFlight = false
      try { if (_restoreAfterCapture) _restoreAfterCapture() } catch (e2) {}
    }
  }
}

/** 最近一次截图结果（诊断用；无则为 null） */
function getLastResult() { return _lastResult }

/** 本模块提供给 **主页面窗口** 的 preload 路径（供 main.js 挂到 webPreferences.preload） */
function getPreloadPath() { return _snapora ? _snapora.preloadPath : null }

/** 截图能力是否已就绪（snapora manager 存在）——供网页端「按能力显示」判定 */
function isReady() { return !!(_snapora && _snapora.manager) }

/** 返回当前实际生效的快捷键 */
function getAccel() { return _registeredAccel }

/**
 * 返回**当前实际生效快捷键**的展示文案（供网页胶囊弹窗显示）。
 * 把 Electron 加速器串（CommandOrControl+Shift+A）翻译成平台化可读文本：
 *   macOS: ⌘ ⇧ A ；Windows/Linux: Ctrl + Shift + A
 * 无生效键时返回 ''（调用方据此不展示快捷键行）。
 */
function getHotkeyLabel() {
  if (!_registeredAccel) return ''
  const mac = process.platform === 'darwin'
  const parts = String(_registeredAccel).split('+')
  const map = {
    commandorcontrol: mac ? '⌘' : 'Ctrl',
    cmdorctrl: mac ? '⌘' : 'Ctrl',
    command: mac ? '⌘' : 'Ctrl',
    cmd: mac ? '⌘' : 'Ctrl',
    control: mac ? '⌃' : 'Ctrl',
    ctrl: mac ? '⌃' : 'Ctrl',
    shift: mac ? '⇧' : 'Shift',
    alt: mac ? '⌥' : 'Alt',
    option: mac ? '⌥' : 'Alt',
    super: mac ? '⌘' : 'Win',
    meta: mac ? '⌘' : 'Win',
  }
  const out = parts.map((p) => {
    const k = String(p).trim().toLowerCase()
    if (map[k]) return map[k]
    if (/^f\d{1,2}$/.test(k)) return k.toUpperCase()            // F1~F12
    return String(p).trim().toUpperCase()                        // A / S / Space…
  })
  return mac ? out.join(' ') : out.join(' + ')
}

/** 供网页查询截图能力：是否就绪 + 当前快捷键可读文案 + 「截图时隐藏窗口」开关状态 */
function getWebState() {
  return {
    available: isReady(),
    hotkey: getHotkeyLabel(),
    accel: _registeredAccel || '',
    // 2026-12-25：截图胶囊弹窗里的勾选框需要回显该开关（默认 true）
    hideWindow: !!_shouldHideWindow(),
  }
}

/**
 * 重新绑定全局快捷键（设置面板改快捷键后调用，2026-12-11 需求 rEupCp-followup）。
 *
 * ⚠️ 为什么不复用 `init`：`init` 顶部有 `if (_screenshots) return ...` 的幂等短路
 *    （截图窗口只创建一次），改键时它直接返回旧 accel，新键永远不生效。
 *    故本函数只做「注销旧键 → 注册新键」，不碰截图实例。
 *
 * @param {string} hotkey 用户新设的首选快捷键
 * @returns {{ok:boolean, accel:string|null, reason?:string}}
 *          ok 且 accel 可能≠入参（新键被占用时按候选回退，行为与 init 一致）
 */
function rebind(hotkey) {
  if (!_snapora) return { ok: false, accel: null, reason: 'screenshot not initialized' }

  // ① 先摘掉旧键，否则新键与旧键相同时 register 会因「已注册」返回 false
  try { if (_registeredAccel) globalShortcut.unregister(_registeredAccel) } catch (e) { /* 旧键可能已失效 */ }
  _registeredAccel = null

  // ② 与 init 同一套候选回退逻辑：用户键优先，失败依次回退候选键
  const candidates = []
  if (typeof hotkey === 'string' && hotkey.trim()) candidates.push(hotkey.trim())
  HOTKEY_CANDIDATES.forEach((k) => { if (candidates.indexOf(k) === -1) candidates.push(k) })

  const failed = []
  for (const accel of candidates) {
    try {
      if (globalShortcut.register(accel, () => { triggerCapture() })) {
        _registeredAccel = accel
        _log('[Screenshot] 快捷键已重新绑定: ' + accel + (failed.length ? '（已跳过被占用: ' + failed.join(', ') + '）' : ''))
        return { ok: true, accel }
      }
    } catch (e) { /* 单个加速器异常不影响后续候选 */ }
    failed.push(accel)
  }

  const reason = '所有候选快捷键均被占用: ' + failed.join(', ')
  _log('[Screenshot] 重新绑定失败 ' + reason)
  return { ok: false, accel: null, reason }
}

/** 注销快捷键。退出时调用，避免残留。 */
function dispose() {
  try { if (_registeredAccel) globalShortcut.unregister(_registeredAccel) } catch (e) {}
  _registeredAccel = null
  // 释放截图管理器（新库：注销 IPC、销毁 overlay / pinned 窗口）
  try { if (_snapora && typeof _snapora.unregister === 'function') _snapora.unregister() } catch (e) {}
  try { if (_snapora && _snapora.manager && typeof _snapora.manager.dispose === 'function') _snapora.manager.dispose() } catch (e) {}
}

module.exports = {
  init, dispose, triggerCapture, getAccel, rebind,
  getLastResult, getPreloadPath, isReady, getHotkeyLabel, getWebState,
  HOTKEY_CANDIDATES,
}