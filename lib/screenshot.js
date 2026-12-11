// lib/screenshot.js
// ─────────────────────────────────────────────────────────────────────────────
// 快捷键截图（主进程控制器）
//
// 需求来源：todo rEupCp「需要增加一个支持按快捷键触发截图功能」
// 选型：electron-screenshots（MIT，仓库 https://github.com/nashaofu/screenshots）
//       —— 纯 Electron 截图插件，框选/马赛克/文本/画笔/箭头/矩形，一行接入。
//          其运行时依赖 node-screenshots（Apache-2.0，napi-rs 原生模块，跨平台预编译）。
//
// 设计约束（与项目既有 globalShortcut 约定保持一致）：
//   - 全局快捷键可能被系统/其它软件占用，register() 会返回 false，必须「换键重试」，
//     全部失败要给明确日志（不静默失败）。
//   - 卸载/退出时注销本模块注册的键，避免残留（与 registerMainPageHotkey 同风格）。
//   - electron-screenshots 自带 ok → 写剪贴板、save → 弹保存对话框，开箱即用；
//     本模块只做初始化、快捷键绑定与生命周期管理，不覆盖其默认行为。
// ─────────────────────────────────────────────────────────────────────────────

const { globalShortcut } = require('electron')

// 候选快捷键：默认 Ctrl/⌘+Shift+A；若被占用依次回退（避免与主窗口 Ctrl+Shift+M 冲突）
const HOTKEY_CANDIDATES = [
  'CommandOrControl+Shift+A',
  'CommandOrControl+Alt+A',
  'CommandOrControl+Shift+F1',
]

let _screenshots = null   // electron-screenshots 实例（懒加载，避免 app ready 前 require 副作用）
let _registeredAccel = null // 实际注册成功的加速器串
let _log = function () {}

/**
 * 初始化截图能力并注册全局快捷键。
 * @param {object} opts
 * @param {string} [opts.hotkey] 首选快捷键（用户自定义），失败时仍走候选回退
 * @param {(msg:string, err?:Error)=>void} [opts.log] 日志函数
 * @returns {{ok:boolean, accel:string|null, reason?:string}}
 */
function init(opts) {
  opts = opts || {}
  _log = typeof opts.log === 'function' ? opts.log : function () {}
  try {
    if (_screenshots) return { ok: true, accel: _registeredAccel } // 幂等

    // 懒加载：electron-screenshots 在构造时会创建 BrowserView 并 loadURL 其渲染资源，
    // 必须在 app ready 之后调用（本函数由 main.js 在 whenReady 内调用）。
    const Screenshots = require('electron-screenshots')
    _screenshots = new Screenshots({
      singleWindow: true, // 复用截图窗口，加快后续唤起；注意其不触发 window-all-closed
      lang: {
        operation_ok_title: '确定',
        operation_cancel_title: '取消',
        operation_save_title: '保存',
        operation_redo_title: '重做',
        operation_undo_title: '撤销',
        operation_mosaic_title: '马赛克',
        operation_text_title: '文本',
        operation_brush_title: '画笔',
        operation_arrow_title: '箭头',
        operation_ellipse_title: '椭圆',
        operation_rectangle_title: '矩形',
      },
    })
    _log('[Screenshot] electron-screenshots 已初始化')

    // 截图确认：库默认已写剪贴板（clipboard.writeImage），此处仅记录日志。
    _screenshots.on('ok', (e, buffer) => {
      _log('[Screenshot] 已复制到剪贴板，bytes=' + (buffer ? buffer.length : 0))
    })
    _screenshots.on('cancel', () => { _log('[Screenshot] 已取消') })
    _screenshots.on('afterSave', (e, buffer, bounds, isSaved) => {
      _log('[Screenshot] 保存结果 isSaved=' + isSaved)
    })

    // ESC 取消：全局注册 'esc' 会干扰其它软件，故在截图窗口聚焦时才临时注册（官方推荐做法）。
    _screenshots.on('windowCreated', ($win) => {
      try {
        $win.on('focus', () => {
          try { globalShortcut.register('esc', () => { try { _screenshots.endCapture() } catch (e) {} }) } catch (e) {}
        })
        $win.on('blur', () => { try { globalShortcut.unregister('esc') } catch (e) {} })
      } catch (e) { _log('[Screenshot] 绑定 esc 失败', e) }
    })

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

/** 触发一次截图（供快捷键/菜单调用） */
function triggerCapture() {
  try {
    if (!_screenshots) return
    const r = _screenshots.startCapture()
    if (r && typeof r.catch === 'function') r.catch((e) => _log('[Screenshot] startCapture 异常: ' + (e && e.message)))
  } catch (e) {
    _log('[Screenshot] startCapture 抛出异常: ' + (e && e.message))
  }
}

/** 返回当前实际生效的快捷键 */
function getAccel() { return _registeredAccel }

/** 注销快捷键。退出时调用，避免残留。 */
function dispose() {
  try { if (_registeredAccel) globalShortcut.unregister(_registeredAccel) } catch (e) {}
  try { globalShortcut.unregister('esc') } catch (e) {}
  _registeredAccel = null
  // 截图窗口若仍存在则销毁（singleWindow 复用模式要手动关，否则阻止退出）
  try {
    if (_screenshots && _screenshots.$win && !_screenshots.$win.isDestroyed()) _screenshots.$win.destroy()
  } catch (e) {}
}

module.exports = { init, dispose, triggerCapture, getAccel, HOTKEY_CANDIDATES }
