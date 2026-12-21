// scripts/fix-dev-icon.cjs
// ─────────────────────────────────────────────────────────────────────────────
// 修复「开发态任务栏图标仍是 Electron 默认图标」问题。
//
// 【问题本质（2026-12-21 W59 实测确认，非推测）】
//   Windows 上任务栏按钮的图标来自 **进程主模块 exe 的内嵌图标资源**，
//   而不是 BrowserWindow 的 `icon` 选项。开发态 `npm run dev` 跑的是
//   `node_modules/electron/dist/electron.exe`——这个 exe 是 Electron 官方发布的，
//   内嵌的自然是 **Electron 默认图标**。
//
//   实测证据：
//     · 打包产物 e日志.exe → 含 assets/icon.ico 的 ico 帧签名（electron-builder 已注入）
//     · node_modules/electron/dist/electron.exe → **不含**该签名
//   ⇒ 所以：
//     · 打包安装版：任务栏图标 = e日志图标 ✅（无需本脚本）
//     · 开发态 npm run dev：任务栏图标 = Electron 默认图标 ❌（本脚本解决）
//
//   注意：main.js 里 8 处 `BrowserWindow({ icon: ... })` 是**正确且必要的**，
//   它决定窗口标题栏小图标 / Alt+Tab 缩略图；但对任务栏按钮无效。别删。
//
// 【本脚本做什么】
//   用 rcedit 把 assets/icon.ico 写进 `node_modules/electron/dist/electron.exe` 的
//   PE 资源段，让开发态任务栏也显示 e日志 图标。
//
// 【用法】
//   node scripts/fix-dev-icon.cjs              # 打图标（幂等，可重复跑）
//   node scripts/fix-dev-icon.cjs --restore    # 还原成原始 Electron 图标
//   node scripts/fix-dev-icon.cjs --check      # 只检测当前状态，不改动
//
// 【风险与边界】
//   · 只改**本机 node_modules** 里的 electron.exe，不碰仓库任何受版本控制的文件；
//     `npm install` / `npm ci` 重装 electron 后会还原成默认图标，重跑本脚本即可。
//   · 备份文件 electron.exe.orig 存在同目录，`--restore` 靠它还原。
//   · rcedit 从 electron-builder 缓存里取；缓存不存在时给出明确安装指引，不静默失败。
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.join(__dirname, '..')
const ELECTRON_EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
const BACKUP_EXE = ELECTRON_EXE + '.orig'
const ICON_ICO = path.join(ROOT, 'assets', 'icon.ico')

const args = process.argv.slice(2)
const MODE = args.includes('--restore') ? 'restore' : args.includes('--check') ? 'check' : 'apply'

/** 读取 ico 里第一帧的 DIB/PNG 头 16 字节，作为「exe 是否已嵌入该图标」的指纹 */
function iconFingerprint(icoPath) {
  const b = fs.readFileSync(icoPath)
  const firstOff = b.readUInt32LE(6 + 12)   // 第一个 ICONDIRENTRY 的 offset 字段
  return b.slice(firstOff, firstOff + 16)
}

function exeContains(exePath, sig) {
  const b = fs.readFileSync(exePath)
  return b.indexOf(sig) >= 0
}

/** 定位 rcedit：优先 electron-builder 缓存，其次 node_modules */
function findRcedit() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache', 'winCodeSign', 'winCodeSign-2.6.0', 'rcedit-x64.exe'),
    path.join(ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe'),
    path.join(ROOT, 'node_modules', 'app-builder-bin', 'win', 'x64', 'app-builder.exe'),
  ]
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return c } catch (e) {}
  }
  return null
}

function main() {
  if (process.platform !== 'win32') {
    console.log('[fix-dev-icon] 非 Windows 平台，无需处理（任务栏图标走系统 .icns/.desktop 机制）')
    return
  }
  if (!fs.existsSync(ELECTRON_EXE)) {
    console.error('[fix-dev-icon] 未找到 ' + ELECTRON_EXE)
    console.error('[fix-dev-icon] 请先在桌面端目录执行 npm install')
    process.exit(1)
  }
  if (!fs.existsSync(ICON_ICO)) {
    console.error('[fix-dev-icon] 未找到图标 ' + ICON_ICO)
    process.exit(1)
  }

  const sig = iconFingerprint(ICON_ICO)
  const alreadyPatched = exeContains(ELECTRON_EXE, sig)

  if (MODE === 'check') {
    console.log('[fix-dev-icon] electron.exe 路径: ' + ELECTRON_EXE)
    console.log('[fix-dev-icon] 是否已嵌入 e日志 图标: ' + (alreadyPatched ? '是 ✅' : '否 ❌（开发态任务栏会显示 Electron 默认图标）'))
    console.log('[fix-dev-icon] 备份文件: ' + (fs.existsSync(BACKUP_EXE) ? '存在' : '不存在'))
    return
  }

  if (MODE === 'restore') {
    if (!fs.existsSync(BACKUP_EXE)) {
      console.error('[fix-dev-icon] 无备份 ' + BACKUP_EXE + '，无法还原。')
      console.error('[fix-dev-icon] 替代做法：重装 electron —— cd node_modules/electron && node install.js')
      process.exit(1)
    }
    fs.copyFileSync(BACKUP_EXE, ELECTRON_EXE)
    console.log('[fix-dev-icon] ✅ 已还原为原始 Electron 图标')
    return
  }

  // ── apply ──
  if (alreadyPatched) {
    console.log('[fix-dev-icon] 已是 e日志 图标，无需重复处理（幂等）')
    return
  }

  const rcedit = findRcedit()
  if (!rcedit) {
    console.error('[fix-dev-icon] 未找到 rcedit。可任选一种方式解决：')
    console.error('  ① 先跑一次 npm run pack（electron-builder 会下载 winCodeSign 缓存，内含 rcedit）')
    console.error('  ② npm i -D rcedit')
    process.exit(1)
  }

  // 备份原始 exe（仅首次）
  if (!fs.existsSync(BACKUP_EXE)) {
    console.log('[fix-dev-icon] 备份原始 electron.exe → ' + path.basename(BACKUP_EXE))
    fs.copyFileSync(ELECTRON_EXE, BACKUP_EXE)
  }

  console.log('[fix-dev-icon] 用 rcedit 写入图标: ' + rcedit)
  try {
    execFileSync(rcedit, [ELECTRON_EXE, '--set-icon', ICON_ICO], { stdio: 'inherit' })
  } catch (e) {
    console.error('[fix-dev-icon] rcedit 执行失败:', e.message)
    console.error('[fix-dev-icon] 正在回滚...')
    if (fs.existsSync(BACKUP_EXE)) fs.copyFileSync(BACKUP_EXE, ELECTRON_EXE)
    process.exit(1)
  }

  const ok = exeContains(ELECTRON_EXE, sig)
  console.log('[fix-dev-icon] 校验: ' + (ok ? '✅ 图标已嵌入 electron.exe' : '❌ 校验未通过'))
  if (!ok) process.exit(1)
  console.log('[fix-dev-icon] 完成。重启 npm run dev 后任务栏即显示 e日志 图标。')
}

main()
