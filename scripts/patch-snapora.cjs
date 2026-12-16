// scripts/patch-snapora.cjs
// ─────────────────────────────────────────────────────────────────────────────
// @open-snapora/electron@1.0.7 行为补丁（Electron 44 验收环境）
//
// 2026-12-16 v3（张旭男调整，取代 v2）：
//   矩形、椭圆工具改为与画笔一致——不能移动任何已有内容（避免选框时误拖旧标注）。
//   其余同 v2：
//   1) 选择模式保持：可移动任意已有标注、可拖选中元素 4 个 resize 控制点。
//   2) 使用哪个工具就能移动哪类已有标注（箭头移动箭头、文字移动文字、马赛克移动马赛克）；
//      其它类型不能移动（在该工具下按下会正常新建标注）。
//   3) 画笔、矩形、椭圆、水印工具不能移动任何东西。
//   4) 工具栏顺序：画笔挪到矩形左边（选择 | 画笔 矩形 椭圆 箭头 文字 马赛克 水印）。
//
// 背景（库 @open-snapora/electron@1.0.7 发布物无对应配置项 SCREENSHOT_OPTION_KEYS）：
//   · overlay 源码 overlay/src/main.ts `beginDirectElementMove`：原本任意工具按 outline 命中即可移动；
//     `handleCanvasPointerDown`：任意工具可拖选中元素的 resize 手柄；文字工具点击已有文字直接移动；
//   · `updateDirectMoveHover`：hover 光标提示。
// 实现方式：postinstall 改写 dist/overlay/assets/main-*.js 压缩产物 + dist/overlay/index.html 按钮顺序。
// 幂等：已打新标记则跳过；旧 v1/v2 标记或目标片段缺失 → 报错退出（重装 @open-snapora/electron 即可）。
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('fs')
const path = require('path')

const PKG = '@open-snapora/electron'
const MARK_JS = '/*elog-patch:tool-move-and-toolbar-v3*/'
const MARK_HTML = '<!--elog-patch:brush-before-rectangle-->'
const MARK_JS_OLD = ['/*elog-patch:select-only-move*/', '/*elog-patch:tool-move-and-toolbar-v2*/']

// 工具栏显示顺序：画笔在矩形左边
const TOOLBAR_ORDER = ['brush', 'rectangle', 'ellipse', 'arrow', 'text', 'mosaic', 'watermark']

const RULES = [
  {
    name: 'Pe：仅允许同类型元素移动（箭头/文字/马赛克；画笔/矩形/椭圆/水印不可移动）',
    old: 'function Pe(t,e){const n=l.getState(),o=Tt(It(n),e,M()*8,"outline");return o?(y.dataset.canMove="true",C={kind:"move-element",pointerId:t,origin:e,before:o,started:!1,temporary:!0},!0):!1}',
    neu: 'function Pe(t,e){const s=l.getState(),n=s.activeTool;if(n!=="arrow"&&n!=="text"&&n!=="mosaic")return!1;const o=Tt(It(s).filter(d=>d.type===n),e,M()*8);return o?(y.dataset.canMove="true",C={kind:"move-element",pointerId:t,origin:e,before:o,started:!1,temporary:!0},!0):!1}',
  },
  {
    name: 'resize 控制点拖动仍仅「选择」工具可用',
    old: 'u=s.find(c=>c.id===a.selectedElementId);if(u){const c=re(u,i,r);',
    neu: 'u=s.find(c=>c.id===a.selectedElementId);if(a.activeTool==="select"&&u){const c=re(u,i,r);',
  },
  {
    name: '文字工具：点已有文字改走 Pe（同类=文字才移动；否则新建文字）',
    old: 'else if(a.activeTool==="text"){const c=Tt(s.filter(d=>d.type==="text"),i,r);if(c){l.select(c.id),C={kind:"move-element",pointerId:t.pointerId,origin:i,before:c,started:!0,temporary:!1};return}if(Pe(t.pointerId,i))return;l.select(null),t.preventDefault(),y.releasePointerCapture(t.pointerId),ai(n,i)}',
    neu: 'else if(a.activeTool==="text"){if(Pe(t.pointerId,i))return;l.select(null),t.preventDefault(),y.releasePointerCapture(t.pointerId),ai(n,i)}',
  },
  {
    name: 'hover：resize 光标仅「选择」工具',
    old: 'if(s){const c=re(s,i,r);if(c){delete y.dataset.canMove,',
    neu: 'if(n.activeTool==="select"&&s){const c=re(s,i,r);if(c){delete y.dataset.canMove,',
  },
  {
    name: '非选择工具临时拖动：单纯点击不选中（避免显示不可拖动的 resize 手柄）',
    old: 'e.temporary&&(e.started?l.select(null):t.type!=="pointercancel"&&l.select(e.before.id))',
    neu: 'e.temporary&&e.started&&l.select(null)',
  },
  {
    name: 'hover：move 光标 = 选择工具(边线) 或 同类可移动工具(箭头/文字/马赛克)',
    old: 'n.activeTool!=="watermark"&&Tt(a,i,r,"outline")!==void 0?(y.dataset.canMove="true",y.style.cursor="move")',
    neu: '(n.activeTool==="select"?Tt(a,i,r,"outline")!==void 0:(n.activeTool==="arrow"||n.activeTool==="text"||n.activeTool==="mosaic")&&Tt(a.filter(d=>d.type===n.activeTool),i,r)!==void 0)?(y.dataset.canMove="true",y.style.cursor="move")',
  },
]

function overlayDir() {
  return path.join(__dirname, '..', 'node_modules', PKG, 'dist', 'overlay')
}

function findOverlayBundle() {
  const assetsDir = path.join(overlayDir(), 'assets')
  if (!fs.existsSync(assetsDir)) return null
  const files = fs.readdirSync(assetsDir).filter((f) => /^main-[^/]+\.js$/.test(f))
  return files.length ? path.join(assetsDir, files[0]) : null
}

function patchJs() {
  const file = findOverlayBundle()
  if (!file) { console.warn('[patch-snapora] 未找到 overlay bundle（依赖未安装？），跳过'); return }
  let out = fs.readFileSync(file, 'utf8')
  if (out.includes(MARK_JS)) { console.log('[patch-snapora] JS 已打过补丁，跳过:', path.basename(file)); return }
  const oldHit = MARK_JS_OLD.find((m) => out.includes(m))
  if (oldHit) {
    console.error('[patch-snapora] 检测到旧版补丁（' + oldHit + '）：请重装 @open-snapora/electron 后重试（rm -rf node_modules/@open-snapora/electron && npm install）')
    process.exit(1)
  }
  const missing = []
  for (const rule of RULES) {
    if (!out.includes(rule.old)) { missing.push(rule.name); continue }
    out = out.replace(rule.old, rule.neu)
  }
  if (missing.length) {
    console.error('[patch-snapora] JS 补丁片段缺失（库版本变更？）:', missing.join(' / '), '文件:', path.basename(file))
    process.exit(1)
  }
  out = MARK_JS + '\n' + out
  fs.writeFileSync(file, out)
  console.log('[patch-snapora] JS 已应用', RULES.length, '处补丁 →', path.basename(file))
}

// 工具栏按钮顺序：7 个标注工具按钮按 TOOLBAR_ORDER 重排（画笔排在矩形左边）
function patchToolbarHtml() {
  const file = path.join(overlayDir(), 'index.html')
  if (!fs.existsSync(file)) { console.warn('[patch-snapora] 未找到 overlay index.html，跳过'); return }
  let html = fs.readFileSync(file, 'utf8')
  if (html.includes(MARK_HTML)) { console.log('[patch-snapora] 工具栏顺序已调整，跳过'); return }
  const tools = ['rectangle', 'ellipse', 'arrow', 'brush', 'text', 'mosaic', 'watermark']
  const re = new RegExp('(\\s*)<button\\b[^>]*\\bdata-tool="(' + tools.join('|') + ')"[\\s\\S]*?</button>', 'g')
  const matches = []
  let m
  while ((m = re.exec(html))) {
    matches.push({ index: m.index, lead: m[1], tool: m[2], block: m[0].slice(m[1].length) })
  }
  const found = matches.map((x) => x.tool)
  if (matches.length !== tools.length || tools.some((t) => !found.includes(t))) {
    console.error('[patch-snapora] 工具栏按钮解析失败：期望 7 个，实际 ' + matches.length + ' (' + found.join(',') + ')')
    process.exit(1)
  }
  const last = matches[matches.length - 1]
  const start = matches[0].index
  const end = last.index + last.lead.length + last.block.length
  const byTool = new Map(matches.map((x) => [x.tool, x.block]))
  const sep = matches[0].lead || '\n            '
  const region = MARK_HTML + sep + TOOLBAR_ORDER.map((t) => byTool.get(t)).join(sep)
  html = html.slice(0, start) + region + html.slice(end)
  fs.writeFileSync(file, html)
  console.log('[patch-snapora] 工具栏顺序已调整:', found.join(' → '), '⟹', TOOLBAR_ORDER.join(' → '))
}

function main() {
  patchJs()
  patchToolbarHtml()
}

main()
