// lib/clipboardCompat.js
// Electron 44 剪贴板兼容层
// ─────────────────────────────────────────────────────────────────────────────
// 背景（Electron 44.12.2 实测 electron.d.ts / 主进程实测）：
//   旧 API（Electron 32 可用）：clipboard.writeImage(image) / writeBuffer / readImage
//   44.x 已移除上述三个方法，改为 W3C 风格：
//     clipboard.write(ClipboardItem[]): Promise<void>
//     clipboard.read(): Promise<ClipboardItem[]>（item.getType('image/png') → Blob）
//   且 clipboard.write 仍存在但只接受 ClipboardItem[]，传旧的 { image } 会抛
//   "clipboard.write expects an array of ClipboardItem"。
//
// 影响：
//   1) 项目自身 main.js 的 clipboard:copy-image / workbench-paste-screenshot 用到 writeImage/readImage。
//   2) @open-snapora/electron 的 copyPngToClipboard（截图"完成"=复制、贴图右键复制）先调
//      clipboard.write({ image })，44 下抛错 → 截图点 √ 卡住不退出。
//
// 方案：保留新 API 为底层，在 44 上给 clipboard 对象补旧签名垫片（可写，实测可覆盖）：
//   · clipboard.write 接受 { image: NativeImage } 时转成 [new ClipboardItem({ 'image/png': Blob })]
//   · 补 clipboard.writeImage(image)（旧调用方、第三方库无需改动）
//   · 读图走异步 readClipboardImage()（readImage 旧签名是同步的，不能直接垫，改我们自己的调用点）
// 旧版 Electron 上 installClipboardCompat() 直接 no-op。
// ─────────────────────────────────────────────────────────────────────────────

const electron = require('electron')

let _installed = false

function _hasNewApi() {
  return typeof electron.ClipboardItem === 'function' &&
    typeof electron.clipboard.write === 'function' &&
    typeof electron.clipboard.read === 'function'
}

/** 安装 44.x 兼容垫片（幂等；旧版 Electron 无操作） */
function installClipboardCompat() {
  if (_installed) return
  _installed = true
  const clipboard = electron.clipboard
  if (!clipboard) return
  // 旧版：writeImage 存在，无需垫片
  if (typeof clipboard.writeImage === 'function') return
  if (!_hasNewApi()) return

  const ClipboardItemCtor = electron.ClipboardItem
  const origWrite = clipboard.write.bind(clipboard)

  const imageToClipboardItem = (image) => {
    const png = image.toPNG()
    return new ClipboardItemCtor({ 'image/png': new Blob([png], { type: 'image/png' }) })
  }

  // 兼容旧 write({ image })，其余参数形态（已是数组等）原样透传
  clipboard.write = function (data) {
    if (data && !Array.isArray(data) && data.image && typeof data.image.toPNG === 'function') {
      return origWrite([imageToClipboardItem(data.image)])
    }
    return origWrite(data)
  }
  clipboard.writeImage = function (image) {
    return origWrite([imageToClipboardItem(image)])
  }
}

/**
 * 把 NativeImage 写入系统剪贴板（兼容 Electron 32 旧 API 与 44 新 API）。
 * @returns {Promise<boolean>} 是否写入成功
 */
async function writeClipboardImage(image) {
  if (!image || (typeof image.isEmpty === 'function' && image.isEmpty())) return false
  // 旧版为原生 writeImage；44.x 为 installClipboardCompat() 补的垫片 → 两条路径统一走它
  if (typeof electron.clipboard.writeImage === 'function') {
    await electron.clipboard.writeImage(image)
    return true
  }
  if (_hasNewApi()) {
    const item = new electron.ClipboardItem({ 'image/png': new Blob([image.toPNG()], { type: 'image/png' }) })
    await electron.clipboard.write([item])
    return true
  }
  return false
}

/**
 * 从系统剪贴板读取图片（兼容新旧 API）。
 * 旧版 readImage() 同步；44 新 API 只有异步 read()，故本函数统一返回 Promise<NativeImage>。
 * @returns {Promise<Electron.NativeImage>} 无图片时返回 empty NativeImage
 */
async function readClipboardImage() {
  const clipboard = electron.clipboard
  const nativeImage = electron.nativeImage
  if (typeof clipboard.readImage === 'function') {
    return clipboard.readImage()
  }
  try {
    const items = await clipboard.read()
    for (const item of items || []) {
      const types = Array.isArray(item.types) ? item.types : []
      const hit = types.find((t) => typeof t === 'string' && t.startsWith('image/'))
      if (!hit) continue
      const blob = await item.getType(hit)
      if (!blob || typeof blob.arrayBuffer !== 'function') continue
      const buf = Buffer.from(await blob.arrayBuffer())
      if (!buf.length) continue
      const img = nativeImage.createFromBuffer(buf)
      if (img && !img.isEmpty()) return img
    }
  } catch (e) {
    console.warn('[ClipboardCompat] read image failed:', (e && e.message) || e)
  }
  return nativeImage.createEmpty()
}

module.exports = {
  installClipboardCompat,
  writeClipboardImage,
  readClipboardImage,
}
