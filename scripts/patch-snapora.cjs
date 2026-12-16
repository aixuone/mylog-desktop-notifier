// scripts/patch-snapora.cjs
// ─────────────────────────────────────────────────────────────────────────────
// @open-snapora/electron@1.0.7 行为补丁（Electron 44 试验分支）
//
// 背景（用户 2026-12-16 反馈，源码见 overlay src/main.ts:1119 beginDirectElementMove /
//        :1116 beginSelectInteraction / :1150 updateDirectMoveHover）：
//   库为了「对齐 Lark」，在非「选择」工具下也允许：
//     1) 点击/拖动已有标注边线（outline，8px 容差）直接选中并移动该标注；
//     2) 文字工具点击已有文字直接拖走；
//     3) 任意工具下拖已选中元素的 4 个 resize 控制点。
//   用户要求：只有最左侧「选择」光标才能移动/缩放已有内容，其它工具点击已有内容应继续绘制新内容。
//
// 做法：postinstall 阶段直接改写 dist/overlay/assets/main-*.js 压缩产物（库发布物含 sourcemap 源，
//       但未提供关闭该行为的配置项，SCREENSHOT_OPTION_KEYS 无相关 key）：
//     · beginDirectElementMove → 恒返回 false
//     · 文字工具的「点击已有文字进入 move」分支删除
//     · resize 控制点拖动仅在 activeTool === 'select' 时生效
//     · hover 光标反馈同样只在 select 工具下提示 move / resize
// 幂等：已打过（含 MARK 特征）直接跳过；目标字符串缺失且未打补丁 → 报错退出，避免升级库后静默失效。
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('fs')
const path = require('path')

const PKG = '@open-snapora/electron'
const MARK = '/*elog-patch:select-only-move*/'

const RULES = [
  {
    name: 'beginDirectElementMove 恒 false',
    old: 'function Pe(t,e){const n=l.getState(),o=Tt(It(n),e,M()*8,"outline");return o?(y.dataset.canMove="true",C={kind:"move-element",pointerId:t,origin:e,before:o,started:!1,temporary:!0},!0):!1}',
    neu: 'function Pe(){return!1}',
  },
  {
    name: 'resize 控制点仅 select 工具可拖',
    old: 'u=s.find(c=>c.id===a.selectedElementId);if(u){const c=re(u,i,r);',
    neu: 'u=s.find(c=>c.id===a.selectedElementId);if(a.activeTool==="select"&&u){const c=re(u,i,r);',
  },
  {
    name: '文字工具不再拖走已有文字',
    old: 'else if(a.activeTool==="text"){const c=Tt(s.filter(d=>d.type==="text"),i,r);if(c){l.select(c.id),C={kind:"move-element",pointerId:t.pointerId,origin:i,before:c,started:!0,temporary:!1};return}if(Pe(t.pointerId,i))return;l.select(null)',
    neu: 'else if(a.activeTool==="text"){if(Pe(t.pointerId,i))return;l.select(null)',
  },
  {
    name: 'hover 控制点光标仅 select',
    old: 'if(s){const c=re(s,i,r);if(c){delete y.dataset.canMove,',
    neu: 'if(n.activeTool==="select"&&s){const c=re(s,i,r);if(c){delete y.dataset.canMove,',
  },
  {
    name: 'hover 边线 move 光标仅 select',
    old: 'n.activeTool!=="watermark"&&Tt(a,i,r,"outline")!==void 0?(y.dataset.canMove="true",y.style.cursor="move")',
    neu: 'n.activeTool==="select"&&Tt(a,i,r,"outline")!==void 0?(y.dataset.canMove="true",y.style.cursor="move")',
  },
]

function findOverlayBundle() {
  const assetsDir = path.join(__dirname, '..', 'node_modules', PKG, 'dist', 'overlay', 'assets')
  if (!fs.existsSync(assetsDir)) return null
  const files = fs.readdirSync(assetsDir).filter((f) => /^main-[^/]+\.js$/.test(f))
  return files.length ? path.join(assetsDir, files[0]) : null
}

function main() {
  const file = findOverlayBundle()
  if (!file) {
    console.warn('[patch-snapora] 未找到 overlay bundle（依赖未安装？），跳过')
    return
  }
  let src = fs.readFileSync(file, 'utf8')
  if (src.includes(MARK)) {
    console.log('[patch-snapora] 已打过补丁，跳过:', path.basename(file))
    return
  }
  const missing = []
  let out = src
  for (const rule of RULES) {
    if (!out.includes(rule.old)) { missing.push(rule.name); continue }
    out = out.replace(rule.old, rule.neu)
  }
  if (missing.length) {
    console.error('[patch-snapora] 补丁片段缺失（库版本变更？）:', missing.join(' / '), '文件:', path.basename(file))
    process.exit(1)
  }
  out = MARK + '\n' + out
  fs.writeFileSync(file, out)
  console.log('[patch-snapora] 已应用', RULES.length, '处补丁 →', path.basename(file))
}

main()
