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

async function main() {
  if (!fs.existsSync(SRC_PNG)) {
    console.error(`[generate-icons] ERROR: 源图不存在 ${SRC_PNG}`)
    process.exit(1)
  }

  console.log('[generate-icons] 读取源图 icon.png ...')
  const base = await Jimp.read(SRC_PNG)
  console.log(`[generate-icons] 源图尺寸 ${base.bitmap.width}x${base.bitmap.height}`)
  console.log(`[generate-icons] 目标尺寸 ${ICO_SIZES.join('/')}`)

  // ── 1. 标准图标（exe / 打包 / 运行时窗口都用它）──
  {
    const buf = await makeIco(base)
    const out = path.join(ASSETS_DIR, 'icon.ico')
    fs.writeFileSync(out, buf)
    console.log(`  ✓ icon.ico  ${ICO_SIZES.length} 帧  ${(buf.length / 1024).toFixed(1)} KB`)
  }

  // ── 2. 灰度版（托盘未连接态）──
  {
    const buf = await makeIco(base, (img) => img.greyscale())
    const out = path.join(ASSETS_DIR, 'icon-gray.ico')
    fs.writeFileSync(out, buf)
    console.log(`  ✓ icon-gray.ico  ${ICO_SIZES.length} 帧  ${(buf.length / 1024).toFixed(1)} KB`)
  }

  // ── 3. 未读红点版（托盘未读态）──
  {
    const buf = await makeIco(base, (img) => addUnreadDot(img))
    const out = path.join(ASSETS_DIR, 'icon-unread.ico')
    fs.writeFileSync(out, buf)
    console.log(`  ✓ icon-unread.ico  ${ICO_SIZES.length} 帧  ${(buf.length / 1024).toFixed(1)} KB`)
  }

  console.log('[generate-icons] ✅ 全部完成')
  console.log('[generate-icons] 提示：换图标只需替换 assets/icon.png 后重跑本脚本；')
  console.log('[generate-icons]       图标源图建议 512×512 或 1024×1024 的正方形 PNG（带透明通道）。')
}

main().catch((err) => {
  console.error('[generate-icons] Error:', err)
  process.exit(1)
})
