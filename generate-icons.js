// generate-icons.js
// ─────────────────────────────────────────────────────────────────────────────
// 图标生成器：基于 assets/icon.png（图标源图）生成全部派生图标
//
// 用法：node generate-icons.js
//
// 产出：
//   assets/icon.ico         多尺寸（16/24/32/48/64/128/256）→ exe 图标、打包、运行时窗口
//   assets/icon-gray.ico    灰度版（托盘"未连接"态）
//   assets/icon-unread.ico  右上角红点版（托盘"未读"态）
//
// 【2026-12-21 W59 改造】张旭男需求 4：换应用图标。
//
// ⚠️ 改造前的问题：旧脚本用 createIcoFromSinglePng() 只写**单帧 256×256**。
//   而仓库里现存的 assets/icon.ico 实际是 **9 帧**（256/128/64/48/40/32/24/20/16）。
//   ⇒ 直接用旧脚本覆盖，会把多尺寸降级成 1 帧：
//      Windows 在 16/32px 场景（任务栏、资源管理器小图标视图、Alt+Tab）没有原生小图，
//      只能拿 256px 硬缩 ⇒ **发虚、发糊**。
//   ⇒ 现改为按 Windows Shell 规范输出多尺寸复合 ico（每帧各尺寸单独采样，最清晰）。
//
// ⚠️ 兼容性边界（实测事实）：本脚本把各尺寸帧以 **PNG 编码**写入 .ico。
//   PNG-in-ICO 由 Windows Vista+ 原生支持；Win10/Win11 完全正常。
//   若将来要兼容 Windows XP（不在支持范围），需改为 BMP/DIB 帧编码。
//
// ⚠️ 帧格式说明：ICO 目录项里 Width/Height 用 1 字节，
//   因此 256 必须写 0（0 代表 256）——这是 ico 规范，不是 bug。
// ─────────────────────────────────────────────────────────────────────────────

const Jimp = require('jimp')
const fs = require('fs')
const path = require('path')

const ASSETS_DIR = path.join(__dirname, 'assets')
const SRC_PNG = path.join(ASSETS_DIR, 'icon.png')

// Windows Shell 规范要求的尺寸集合（覆盖标题栏/任务栏/资源管理器/开始菜单磁贴/高 DPI）
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]

/**
 * 把多张「同尺寸 PNG」缓冲合成一个多尺寸 .ico。
 * @param {Array<{size:number,png:Buffer}>} frames 按尺寸升序
 * @returns {Buffer}
 */
function buildMultiSizeIco(frames) {
  const n = frames.length
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)     // reserved
  header.writeUInt16LE(1, 2)     // type: 1 = ICO
  header.writeUInt16LE(n, 4)     // count

  const DIR_ENTRY = 16
  let dataOffset = 6 + DIR_ENTRY * n
  const entries = []
  const datas = []

  for (const f of frames) {
    const e = Buffer.alloc(DIR_ENTRY)
    e.writeUInt8(f.size >= 256 ? 0 : f.size, 0)   // Width（256 写 0）
    e.writeUInt8(f.size >= 256 ? 0 : f.size, 1)   // Height（256 写 0）
    e.writeUInt8(0, 2)                            // 调色板数量（真彩=0）
    e.writeUInt8(0, 3)                            // reserved
    e.writeUInt16LE(1, 4)                         // color planes
    e.writeUInt16LE(32, 6)                        // bits per pixel
    e.writeUInt32LE(f.png.length, 8)              // 该帧数据字节数
    e.writeUInt32LE(dataOffset, 12)               // 该帧数据偏移
    entries.push(e)
    datas.push(f.png)
    dataOffset += f.png.length
  }

  return Buffer.concat([header, ...entries, ...datas])
}

/**
 * 从源图生成多尺寸 ico。
 * @param {Jimp} baseImage 已读入的源图（不会被修改，函数内部 clone）
 * @param {(img:Jimp)=>void} [decorate] 可选的逐尺寸装饰（如加红点/转灰度）
 * @returns {Promise<Buffer>}
 */
async function makeIco(baseImage, decorate) {
  const frames = []
  for (const size of ICO_SIZES) {
    const img = baseImage.clone().resize(size, size, Jimp.RESIZE_BICUBIC)
    if (decorate) decorate(img, size)
    frames.push({ size, png: await img.getBufferAsync(Jimp.MIME_PNG) })
  }
  return buildMultiSizeIco(frames)
}

/** 在图像右上角画一个按比例缩放的红点（未读态） */
function addUnreadDot(img) {
  const w = img.bitmap.width
  const h = img.bitmap.height
  const dotR = Math.max(2, Math.round(Math.min(w, h) * 0.2))
  const cx = w - dotR - Math.max(1, Math.round(w * 0.03))
  const cy = dotR + Math.max(1, Math.round(h * 0.03))
  for (let y = cy - dotR; y <= cy + dotR; y++) {
    for (let x = cx - dotR; x <= cx + dotR; x++) {
      if (x < 0 || x >= w || y < 0 || y >= h) continue
      const dx = x - cx, dy = y - cy
      if (dx * dx + dy * dy <= dotR * dotR) {
        img.setPixelColor(Jimp.rgbaToInt(255, 59, 48, 255), x, y)   // iOS 红 #FF3B30
      }
    }
  }
}

/** 近白判定：亮度高且低饱和 —— 用于识别源图的白色底/留白 */
function isNearWhite(r, g, b) {
  const lum = (r * 299 + g * 587 + b * 114) / 1000
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
  const sat = mx === 0 ? 0 : (mx - mn) / mx
  return lum >= 205 && sat <= 0.22
}

/**
 * 白底 → 透明（从四边漫水）。
 * ⚠️ 为什么用漫水而不是「全图把近白像素刷透明」：源图里**图形内部本身有白色元素**
 *   （如字母/边框留白）。全图刷白会把内部白色一起挖空，图形变残。
 *   漫水只处理「与图像外边界连通的近白」，内部白色原样保留。
 */
function floodUnwhite(img) {
  const W = img.bitmap.width, H = img.bitmap.height, d = img.bitmap.data
  const seen = new Uint8Array(W * H)
  const stack = []
  for (let x = 0; x < W; x++) { stack.push([x, 0], [x, H - 1]) }
  for (let y = 0; y < H; y++) { stack.push([0, y], [W - 1, y]) }
  const visit = (x, y) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return
    const i = y * W + x
    if (seen[i]) return
    const o = i * 4
    if (!isNearWhite(d[o], d[o + 1], d[o + 2])) return
    seen[i] = 1
    d[o + 3] = 0
    stack.push([x, y])
  }
  while (stack.length) { const p = stack.pop(); visit(p[0], p[1]) }
  // 抗锯齿：与透明区相邻的像素按「接近白」降 alpha，避免锯齿硬边
  for (let i = 0; i < W * H; i++) {
    const o = i * 4
    if (d[o + 3] === 0) continue
    const lum = (d[o] * 299 + d[o + 1] * 587 + d[o + 2] * 114) / 1000
    const mx = Math.max(d[o], d[o + 1], d[o + 2]), mn = Math.min(d[o], d[o + 1], d[o + 2])
    const sat = mx === 0 ? 0 : (mx - mn) / mx
    const a = Math.max(0, Math.min(1, Math.max((215 - lum) / 70, (sat - 0.08) / 0.3)))
    d[o + 3] = Math.min(255, Math.round(255 * a))
  }
  return img
}

/**
 * 生成 macOS 菜单栏托盘图标（透明底 PNG，含 @2x）。
 * ⚠️ 为什么必须是 PNG：macOS 菜单栏**不支持 .ico**（nativeImage 解析失败 → 空图 → 图标消失）。
 * ⚠️ 为什么给 @2x：Electron 的 nativeImage 会自动把同名 `x@2x.png` 作为高分辨率表示；
 *   手动 resize 到 16px 会丢掉 @2x，Retina 上只能放大 → 发糊。
 */
async function makeMacTrayIcons(base) {
  const W = base.bitmap.width, H = base.bitmap.height, d = base.bitmap.data
  let minx = W, miny = H, maxx = -1, maxy = -1
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4
    if (!isNearWhite(d[i], d[i + 1], d[i + 2])) {
      if (x < minx) minx = x; if (y < miny) miny = y; if (x > maxx) maxx = x; if (y > maxy) maxy = y
    }
  }
  const cw = maxx - minx + 1, chh = maxy - miny + 1
  const cut = floodUnwhite(base.clone().crop(minx, miny, cw, chh))
  const side = Math.max(cw, chh)
  const pad = Math.round(side * 0.08)
  const canvasSide = side + pad * 2
  const canvas = new Jimp(canvasSide, canvasSide, 0x00000000)
  const offX = Math.round((canvasSide - cw) / 2), offY = Math.round((canvasSide - chh) / 2)
  for (let y = 0; y < chh; y++) for (let x = 0; x < cw; x++) {
    canvas.setPixelColor(cut.getPixelColor(x, y), x + offX, y + offY)
  }
  const gray = (img) => {
    const g = img.clone()
    const gd = g.bitmap.data
    for (let i = 0; i < g.bitmap.width * g.bitmap.height; i++) {
      const o = i * 4
      const lum = (gd[o] * 299 + gd[o + 1] * 587 + gd[o + 2] * 114) / 1000
      const v = Math.round(lum * 0.5 + 140 * 0.5)   // 向浅灰收敛，深浅菜单栏都可见
      gd[o] = v; gd[o + 1] = v; gd[o + 2] = v
    }
    return g
  }
  const P1 = 18, P2 = 36   // 菜单栏 16pt：1x 略留呼吸 = 18px，2x = 36px
  const outs = [
    ['tray-mac.png', canvas.clone().resize(P1, P1, Jimp.RESIZE_BICUBIC)],
    ['tray-mac@2x.png', canvas.clone().resize(P2, P2, Jimp.RESIZE_BICUBIC)],
    ['tray-mac-gray.png', gray(canvas.clone().resize(P1, P1, Jimp.RESIZE_BICUBIC))],
    ['tray-mac-gray@2x.png', gray(canvas.clone().resize(P2, P2, Jimp.RESIZE_BICUBIC))],
  ]
  for (const [name, img] of outs) {
    await img.writeAsync(path.join(ASSETS_DIR, name))
    console.log(`  ✓ ${name}  ${img.bitmap.width}x${img.bitmap.height}`)
  }
}

async function main() {
  if (!fs.existsSync(SRC_PNG)) {
    console.error(`[generate-icons] ERROR: 源图不存在 ${SRC_PNG}`)
    process.exit(1)
  }

  console.log('[generate-icons] 读取源图 icon.png ...')
  const base = await Jimp.read(SRC_PNG)
  console.log(`[generate-icons] 源图尺寸 ${base.bitmap.width}x${base.bitmap.height}`)
  const genIco = process.argv.includes('--ico')

  // ── 1/2/4. .ico 系列（exe / 打包 / 运行时窗口 / 旧托盘灰）──
  //  ⚠️ 默认**不生成**：仓库基线的 icon.ico 是历史产出的 9 帧 BMP（256/128/64/48/40/32/24/20/16），
  //     而本脚本产出的是 7 帧 PNG-in-ICO。两者尺寸集不同，覆盖会改变 exe/任务栏/安装器图标，
  //     属于「换应用图标」的范畴，不应被「只想补 mac 托盘图标」的调用顺带改掉。
  //     确需重做整套 .ico 时显式传 `--ico`。
  if (genIco) {
    {
      const buf = await makeIco(base)
      fs.writeFileSync(path.join(ASSETS_DIR, 'icon.ico'), buf)
      console.log(`  ✓ icon.ico  ${ICO_SIZES.length} 帧  ${(buf.length / 1024).toFixed(1)} KB`)
    }
    {
      const buf = await makeIco(base, (img) => img.greyscale())
      fs.writeFileSync(path.join(ASSETS_DIR, 'icon-gray.ico'), buf)
      console.log(`  ✓ icon-gray.ico  ${ICO_SIZES.length} 帧  ${(buf.length / 1024).toFixed(1)} KB`)
    }
    {
      const buf = await makeIco(base, (img) => addUnreadDot(img))
      fs.writeFileSync(path.join(ASSETS_DIR, 'icon-unread.ico'), buf)
      console.log(`  ✓ icon-unread.ico  ${ICO_SIZES.length} 帧  ${(buf.length / 1024).toFixed(1)} KB  （已废弃：托盘不再用）`)
    }
  } else {
    console.log('  · 跳过 .ico 生成（默认）—— 需整套重做时加 --ico')
  }

  // ── 3. macOS 菜单栏托盘图标（透明底 PNG + @2x）—— **默认生成** ──
  //    ★ 2026-12-23：托盘已改为「两状态常显（登录/未登录）」，且 mac 不支持 .ico，
  //      故这里产出 mac 专用的 PNG 对（含 gray 变体）。
  {
    await makeMacTrayIcons(base)
  }

  console.log('[generate-icons] ✅ 全部完成')
  console.log('[generate-icons] 提示：换图标只需替换 assets/icon.png 后重跑本脚本；')
  console.log('[generate-icons]       图标源图建议 512×512 或 1024×1024 的正方形 PNG（带透明通道）。')
  console.log('[generate-icons]       mac 托盘图标的白底抠除依赖源图**四周为纯白留白**；')
  console.log('[generate-icons]       若换新 logo，请确认四周留白，否则漫水抠底可能切到图形本体。')
}

main().catch((err) => {
  console.error('[generate-icons] Error:', err)
  process.exit(1)
})
