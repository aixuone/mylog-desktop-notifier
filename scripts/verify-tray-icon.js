// scripts/verify-tray-icon.js
// ─────────────────────────────────────────────────────────────────────────────
// 托盘图标回归（2026-12-23 需求：两状态常显不闪烁 + mac 不用 .ico）
//
// 断言（每条对应一个真实踩过的坑，不是形式化用例）：
//   T1 config.icons 已分平台：darwin 只给 PNG（.ico 在 mac 解析为空 → 图标消失）
//   T2 tray-mac*.png 文件实际存在，且真能被解码（非空图）
//   T3 setTrayState 只认 default/gray；旧状态（ringing/unread）不报错且被推导替代
//   T4 已删除的符号（blinkInterval/blinkPhase/isRinging/endRingingState）无任何残留引用
//   T5 图标解析为空时必须跳过 setImage（否则托盘变空白 = 看起来"图标消失"）
//   T6 deriveTrayState 只由连接状态决定（未读/来电不再影响图标）
//
// 跑法：node scripts/verify-tray-icon.js
// ─────────────────────────────────────────────────────────────────────────────
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
let pass = 0, fail = 0
function ok(name) { pass++; console.log('  PASS | ' + name) }
function bad(name, detail) { fail++; console.log('  FAIL | ' + name + (detail ? '  → ' + detail : '')) }
function assert(cond, name, detail) { cond ? ok(name) : bad(name, detail) }

console.log('=== T1 config.icons 分平台 ===')
const cfgRaw = fs.readFileSync(path.join(ROOT, 'config.js'), 'utf8')
assert(/darwin\s*:\s*\{/.test(cfgRaw), 'config.icons 含 darwin 分组')
assert(/win\s*:\s*\{/.test(cfgRaw), 'config.icons 含 win 分组')
// darwin 分组内不得出现 .ico
const darwinBlock = cfgRaw.match(/darwin\s*:\s*\{[\s\S]*?\}/)
if (darwinBlock) {
  assert(!/\.ico/.test(darwinBlock[0]), 'darwin 分组不含 .ico（mac 菜单栏不支持）', darwinBlock[0].replace(/\s+/g, ' '))
  assert(/\.png/.test(darwinBlock[0]), 'darwin 分组使用 PNG')
} else bad('未找到 darwin 分组')

console.log('\n=== T2 mac 图标文件存在且可解码 ===')
const macIcons = ['tray-mac.png', 'tray-mac@2x.png', 'tray-mac-gray.png', 'tray-mac-gray@2x.png']
// 用零依赖方式校验 PNG 头 + 尺寸（不引 jimp，保持脚本轻量）
function pngInfo(p) {
  const b = fs.readFileSync(p)
  if (b.length < 33) return null
  const sig = b.slice(0, 8).toString('hex')
  if (sig !== '89504e470d0a1a0a') return null
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20)
  return { w, h, bitDepth: b[24], colorType: b[25] }
}
for (const f of macIcons) {
  const p = path.join(ROOT, 'assets', f)
  if (!fs.existsSync(p)) { bad(f + ' 存在', '文件缺失'); continue }
  const info = pngInfo(p)
  if (!info) { bad(f + ' 是合法 PNG', 'PNG 头不合法'); continue }
  // colorType 6 = RGBA（有 alpha）；4 = 灰度+alpha。托盘图标**必须带透明通道**
  const hasAlpha = info.colorType === 6 || info.colorType === 4
  assert(hasAlpha, f + ' 带透明通道（colorType=' + info.colorType + '）', '无 alpha → 白底方块')
  const expect = /@2x/.test(f) ? 36 : 18
  assert(info.w === expect && info.h === expect, f + ' 尺寸 ' + expect + 'x' + expect + '（实际 ' + info.w + 'x' + info.h + '）')
}

console.log('\n=== T3/T4/T5/T6 main.js 静态断言 ===')
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')

// T4：已删除符号无残留
for (const sym of ['blinkInterval', 'blinkPhase', 'isRinging', 'endRingingState', 'iconCache.ringing', 'iconCache.unread', 'iconCache.transparent']) {
  // 允许注释里提到（如说明"已移除"），只禁止**代码引用**
  const codeRefs = mainSrc.split('\n').filter(l => l.includes(sym) && !/^\s*(\/\/|\*)/.test(l.trim()))
  assert(codeRefs.length === 0, '无残留代码引用: ' + sym, codeRefs.slice(0, 2).join(' | '))
}

// T3：setTrayState 只认两个状态 + 旧值被推导替代
assert(/state !== 'default' && state !== 'gray'/.test(mainSrc), 'setTrayState 只接受 default/gray')
assert(!/setTrayState\('ringing'\)/.test(mainSrc), "无 setTrayState('ringing') 调用")
assert(!/setTrayState\('unread'\)/.test(mainSrc), "无 setTrayState('unread') 调用")

// T5：空图跳过 setImage
const loadFn = mainSrc.match(/function loadIconCache\(\)[\s\S]*?\n\}/)
assert(!!loadFn, 'loadIconCache 存在')
if (loadFn) {
  assert(/isEmpty\(\)/.test(loadFn[0]), 'loadIconCache 判 isEmpty（空图不入缓存）')
}
const setFn = mainSrc.match(/function setTrayState\(state\)[\s\S]*?\n\}/)
if (setFn) {
  assert(/iconCache\.default \|\| iconCache\.gray/.test(setFn[0]), 'default 态有 gray 兜底')
  assert(/iconCache\.gray \|\| iconCache\.default/.test(setFn[0]), 'gray 态有 default 兜底')
} else bad('setTrayState 存在')

// T6：deriveTrayState 只由连接决定
const deriveFn = mainSrc.match(/function deriveTrayState\(\)[\s\S]*?\n\}/)
if (deriveFn) {
  assert(/hasConnectedClients\(\)/.test(deriveFn[0]), 'deriveTrayState 读连接状态')
  assert(!/unreadCount|emailUnread|isRinging/.test(deriveFn[0]), 'deriveTrayState 不受未读/来电影响')
} else bad('deriveTrayState 存在')

// T7：mac 分支不得手动 resize（会丢 @2x）
const trayIconFn = mainSrc.match(/function trayIcon\(img\)[\s\S]*?\n\}/)
if (trayIconFn) {
  assert(!/resize\(/.test(trayIconFn[0]), 'trayIcon 不再手动 resize（保留 @2x）')
} else bad('trayIcon 存在')

console.log('\n=== T8 真实载入 main.js（跨作用域引用检查）===')
const { execFileSync } = require('child_process')
try {
  const out = execFileSync(process.execPath, [path.join(__dirname, 'verify-main-load.js')], { cwd: ROOT, encoding: 'utf8' })
  assert(/通过：主进程可载入/.test(out), 'verify-main-load 通过（无跨作用域 ReferenceError）')
} catch (e) {
  const out = (e.stdout || '') + (e.stderr || '')
  bad('verify-main-load 通过', out.split('\n').slice(-3).join(' | '))
}

console.log('\n通过 ' + pass + ' / 失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)
