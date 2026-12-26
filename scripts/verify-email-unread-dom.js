'use strict'
// 端到端验证：用真实阿里邮箱 DOM 结构（用户 2026-12-26 提供的片段）驱动
// main.js 里真正注入的那个 EMAIL_UNREAD_PROBE 脚本（jsdom 提供 document），
// 断言「无论如何都能读到未读数」这个核心诉求成立。
const fs = require('fs')
const path = require('path')
const { JSDOM } = require('jsdom')
const { evaluateUnreadProbe } = require('../lib/emailUnreadProbe.js')

const MAIN_SRC = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8')
const m = MAIN_SRC.match(/const EMAIL_UNREAD_PROBE = `[\s\S]*?\}\)\(\)`/)
if (!m) { console.error('FAIL | main.js 未找到 EMAIL_UNREAD_PROBE'); process.exit(1) }
const build = new Function('evaluateUnreadProbe', m[0] + '\nreturn EMAIL_UNREAD_PROBE')
const SCRIPT = build(evaluateUnreadProbe)   // 与主进程注入的完全同一段脚本

let bad = 0
const assert = (c, msg) => { if (!c) bad++; console.log((c ? 'PASS' : 'FAIL') + ' | ' + msg) }

// 用 jsdom 造真实结构：label 与 value 是同一行内的兄弟兄弟节点（同属一个 row 容器）
function makeDoc(rows, title) {
  const rowHtml = rows.map((r) =>
    '<div class="sc-row">' +
    '<span data-navigation-row-label="true" class="sc-ihRHuF eaHuUn sc-hIIyaw iSLJaq">' + r.label + '</span>' +
    '<span data-navigation-row-trailing-value="true" class="sc-cawJnQ dcmYSc">' + r.value + '</span>' +
    '</div>').join('')
  const html = '<!doctype html><html><head><title>' + title + '</title></head><body>' +
    '<nav class="sc-nav">' + rowHtml + '</nav></body></html>'
  return new JSDOM(html).window.document
}
const run = (doc) => new Function('document', 'return ' + SCRIPT)(doc)

console.log('=== 真实结构端到端（用户提供的 data 属性片段）===')
const r1 = run(makeDoc([{ label: '未读邮件', value: '87' }], '收件箱-全部(87) - 阿里邮箱'))
assert(r1 && r1.value === 87, '真实结构 张旭男机「未读邮件=87」→ 87（实得 ' + (r1 && r1.value) + '）')
assert(r1 && r1.navRows === 1, 'navRows 上报 = 1')

const r2 = run(makeDoc([{ label: '未读邮件', value: '3002' }], '收件箱-全部(3002) - 阿里邮箱'))
assert(r2 && r2.value === 3002, '真实结构 测试机「未读邮件=3002」→ 3002（实得 ' + (r2 && r2.value) + '，4 位不丢）')

const r3 = run(makeDoc([{ label: '未读邮件', value: '30002' }], '收件箱-全部(30002)'))
assert(r3 && r3.value === 30002, '真实结构 过万「未读邮件=30002」→ 30002（无位数上限）')

console.log('=== 未读=0 的两种形态 ===')
const r4 = run(makeDoc([{ label: '未读邮件', value: '0' }], '收件箱-全部(0)'))
assert(r4 && r4.value === 0, '真实结构 未读=0（显示 0）→ 0（实得 ' + (r4 && r4.value) + '）')
// 「不显示 0」：未读行仍在但值为空
const r5 = run(makeDoc([{ label: '未读邮件', value: '' }], '阿里邮箱'))
assert(r5 && r5.value === 0, '真实结构 未读行在但值空「不显示 0」→ 0（兼容，实得 ' + (r5 && r5.value) + '）')
// 「不显示 0」另一种：未读行整行消失（只剩收件箱行）
const r6 = run(makeDoc([{ label: '收件箱', value: '5000' }], '阿里邮箱'))
assert(r6 && r6.value === 0, '真实结构 未读行整行消失（仅收件箱行）→ 0（navRows>0 表业务页，实得 ' + (r6 && r6.value) + '）')

console.log('=== 反例：不该被当未读 ===')
const r7 = run(makeDoc([{ label: '草稿箱', value: '3002' }], '草稿箱(3002)'))
assert(r7 && r7.value === 0, '草稿箱行 → 0（不误取 3002，实得 ' + (r7 && r7.value) + '）')
const r8 = run(makeDoc([{ label: '收件箱', value: '5000' }, { label: '未读邮件', value: '87' }], '收件箱-全部(87)'))
assert(r8 && r8.value === 87, '同时有收件箱总数+未读行 → 87（只认未读行，实得 ' + (r8 && r8.value) + '）')

console.log('=== 登录页（无导航行）===')
const r9 = run(makeDoc([], '登录入口_阿里邮箱企业版-阿里云'))
assert(r9 && r9.value === null, '登录页（无导航行+标题无未读）→ null（不可信，实得 ' + (r9 && r9.value) + '）')
assert(r9 && r9.navRows === 0, '登录页 navRows = 0')

console.log('=== DOM 结构改版（data 属性丢失）→ 标题兜底 ===')
const r10 = run(new JSDOM('<!doctype html><html><head><title>收件箱-全部(3002) - 阿里邮箱</title></head><body><div class="sc-xxx">未读邮件</div></body></html>').window.document)
assert(r10 && r10.value === 3002, 'DOM 契约丢失 → 标题兜底仍读到 3002（实得 ' + (r10 && r10.value) + '）')

console.log(bad === 0 ? '\n通过：DOM 语义锚定端到端符合预期' : '\n存在问题：' + bad + ' 项失败')
process.exit(bad === 0 ? 0 : 1)
