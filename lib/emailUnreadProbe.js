'use strict'

// ─── 邮件未读数探针：纯解析逻辑（可脱离 Electron/页面单独测试） ──────────────
// 语义：
//   返回值 n >= 0  → 明确读到 n 封未读（0 = 明确是 0）
//   返回值 null    → 没读到可信数字（页面未就绪/登录页），调用方不得据此通知
//
// ★ 2026-12-26 重构（需求：无论如何都要能读到并显示未读数，且兼容 3000+/过万）：
//   主路径 = **DOM data 属性语义锚定**；兜底 = 标题解析（位数放宽到 4 位）。
//
//   为什么不再只信标题（旧「保守模式」的边界已被真实场景击穿）：
//     ① 标题解析位数上限 3 位 → 未读 3000+（4 位）被整体丢弃 → 恒 null → 侧栏显「已连接·读不到」。
//     ② 标题是第三方页面自行设置的，语义不保证（可能是「未读会话数」而非收件箱未读总数）。
//     ③ 放宽位数又会把年份带进来（`收件箱 (2024)` 在 3 位下是漏报、放宽到 4 位反而变误报）。
//
//   为什么 DOM 走 data 属性、而不是 class：
//     阿里邮箱 DOM 形如（2026-12-26 用户提供真实片段）：
//       <span data-navigation-row-label="true" class="sc-ihRHuF eaHuUn sc-hIIyaw iSLJaq">未读邮件</span>
//       <span data-navigation-row-trailing-value="true" class="sc-cawJnQ dcmYSc">87</span>
//     `class="sc-ihRHuF eaHuUn"` 是 styled-components **运行时哈希**，每次发版都变，不可锚定
//     （历史上 DOM 路径翻车正源于只能靠 `class*="unread"` 通配 → 草稿箱/已发送/总数全被误取）。
//     而 `data-navigation-row-label` / `data-navigation-row-trailing-value` 是**语义化契约**，
//     改版通常保留 → 稳定、无位数上限（3000/50000 均可读）。
//     ⚠ 该节点在主文档（非 iframe），已实测确认。
//
// ⚠ 本函数会被 `evaluateUnreadProbe.toString()` 内联进注入到邮箱页面的探针脚本，
//   因此必须**完全自包含**：只引用入参与语言内建（String/parseInt/正则/Array），
//   不得引用模块作用域里的其它变量或函数。
// ⚠ DOM 提取（querySelector）在注入脚本里完成，本函数只接收**已提取的结构化行数据**
//   `input.domRows = [{ label, value }]`，保持纯函数、可单测。
function evaluateUnreadProbe(input) {
  try {
    var title = String((input && input.title) || '')
    var domRows = (input && input.domRows) || []
    // 页面内邮箱导航行数量：>0 = data 属性契约存在（= 已进邮箱业务页）；
    //   0 = 契约不存在（登录页 / 未就绪 / DOM 结构彻底改版）。
    var navRows = Number((input && input.navRows) || 0)

    // ── 主路径：DOM data 属性语义锚定 ───────────────────────────────
    // 只认「未读」语义的标签行；**刻意不含「收件箱」**（那可能是文件夹总数，不是未读数）。
    var UNREAD_LABEL = /未读邮件|未读|未阅读|unread/i
    var domVal = null
    var domMatched = false // 命中「未读」行（值可能为空 → 该未读数被页面隐藏显示 = 0）
    for (var i = 0; i < domRows.length; i++) {
      var row = domRows[i] || {}
      // 标签归一：去空白 + 去掉随行括号数字（如「未读邮件(87)」仍应命中）
      var label = String(row.label || '').replace(/\s+/g, '').replace(/[（(]\s*\d+\s*[）)]/, '')
      if (!UNREAD_LABEL.test(label)) continue
      domMatched = true
      // 值归一：去千分位逗号与空白；'99+' → 取首个数字段 99
      var vs = String(row.value == null ? '' : row.value).replace(/[,，\s]/g, '')
      var vm = vs.match(/\d+/)
      // 命中「未读」行：有数字 → 采纳；无数字（页面隐藏了 0）→ 表达 0
      domVal = vm ? parseInt(vm[0], 10) : 0
      break
    }
    if (domVal !== null) return domVal // A：未读行命中 → 直接采纳（含明确 0）

    // ── 兜底：标题解析（位数放宽到 4 位，兼容 0–9999）──────────────────
    // 「强未读」语境词（窄）：必须足以证明「其后的括号数字就是未读数」。
    //   刻意**不含** mail / inbox / newmail 等宽泛词（否则 `Mail (2024)` / `(2) Mail` 误报），
    //   也不含「邮箱」（否则 `邮箱 (2026)` 误报）。
    var STRONG_UW = '未读|未阅读|收件箱|unread'
    // 位数上限 = 4（兼容 3000+ 这类四位未读数；过万场景由 DOM 主路径覆盖，标题不承担）。
    var NUM = '\\d{1,4}'
    // 「总/计数」语义（标题级）：命中即整条丢弃（宁可漏报）。含英文 total/count（i 覆盖大写 T）。
    var totalRe = /总\s*(?:邮件|数|计)|全部邮件|共\s*\d+\s*封|total|count/i
    var tv = null
    if (title && !totalRe.test(title)) {
      var m
      // a) 行首括号数字 + 其后（≤8 字符）出现**强未读**语境词（如 (3) 收件箱 - 阿里邮箱）。
      m = title.match(new RegExp('^\\s*[(（]\\s*(' + NUM + ')\\s*[)）][^0-9(（）]{0,8}(?:' + STRONG_UW + ')', 'i'))
      if (m) tv = parseInt(m[1], 10)
      // b) 【N】/［N］ 角标（语义明确，通常即通知计数）；结构锚定（数字后须紧跟 】）→ 天然不截断。
      if (tv === null) { m = title.match(/[【\[]\s*(\d{1,4})\s*[】\]]/); if (m) tv = parseInt(m[1], 10) }
      // c) N 封未读 / N 封新邮件（自带「未读」语义）。加边界锚定 (?<!\d)…(?!\d)，
      //    确保不从更长数字段截取。
      if (tv === null) { m = title.match(/(?<!\d)(\d{1,4})(?!\d)\s*封\s*(?:新邮件|未读)/); if (m) tv = parseInt(m[1], 10) }
      // d) **强未读**语境词 + 紧邻括号数字（如 收件箱-全部(1)）。间隔 ≤4 字符；位数 ≤4。
      if (tv === null) { m = title.match(new RegExp('(?:' + STRONG_UW + ')[^0-9(（]{0,4}[(（]\\s*(' + NUM + ')\\s*[)）]', 'i')); if (m) tv = parseInt(m[1], 10) }
    }
    if (tv !== null) return tv // C：标题兜底命中（覆盖 DOM 结构改版/label 改名等场景）

    // ── D：DOM 数据契约存在（navRows>0 = 已是邮箱业务页），但既无「未读」行带数字、
    //    标题也解析不出 → 该未读数为 0 且被页面隐藏显示（用户确认：0 可能是「不显示」而非「显示 0」）
    //    → 表达 0（确定是 0）。这覆盖「未读为 0 且行被隐藏」的核心场景。
    if (navRows > 0) return 0

    // ── E：页面未就绪 / 登录页（数据契约不存在，标题也无未读语义）→ 不可信 ──
    return null
  } catch (e) {
    return null
  }
}

module.exports = { evaluateUnreadProbe }
