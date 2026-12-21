// tests/probe-icon-decode.cjs
// 探针：确认 Electron 运行时能否解码 assets/icon.ico（任务栏图标问题定位用）
// 用法：在仓库根目录执行  npx electron tests/probe-icon-decode.cjs
const { app, nativeImage } = require('electron')
const path = require('path')
const fs = require('fs')

const ROOT = path.join(__dirname, '..')

app.whenReady().then(() => {
  const rows = []
  for (const rel of ['assets/icon.ico', 'assets/icon.png', 'assets/icon-gray.ico', 'assets/icon-unread.ico']) {
    const p = path.join(ROOT, rel)
    const exists = fs.existsSync(p)
    let isEmpty = null, size = null
    if (exists) {
      const img = nativeImage.createFromPath(p)
      isEmpty = img.isEmpty()
      size = isEmpty ? null : img.getSize()
    }
    rows.push({ rel, exists, isEmpty, size, bytes: exists ? fs.statSync(p).size : 0 })
  }
  console.log('=== ICON DECODE PROBE ===')
  for (const r of rows) {
    console.log(`${r.rel}  exists=${r.exists}  isEmpty=${r.isEmpty}  size=${r.size ? r.size.width + 'x' + r.size.height : '-'}  bytes=${r.bytes}`)
  }
  console.log('=== END ===')
  app.exit(0)
})
