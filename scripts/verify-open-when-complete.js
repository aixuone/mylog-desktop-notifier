// 针对「下载完成后再打开」的等待逻辑（lib/openWhenComplete.js）做最小单测：
// 覆盖 ① 正常完成 ② 竞态（记录稍后才出现）③ 无进展卡死超时（风险1）④ 总超时
// ⑤ 取消/失败终态 ⑥ 成功路径不泄漏监听器。
// 用注入的假 item / 假时钟，不依赖 electron。
const { createOpenWhenComplete } = require('../lib/openWhenComplete')

let pass = 0, fail = 0
function ok(name) { pass++; console.log('PASS |', name) }
function bad(name, d) { fail++; console.log('FAIL |', name, '→', d) }

// 假 DownloadItem：手动收集监听、可手动 emit、统计残留监听
function makeItem() {
  const listeners = {}
  return {
    on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn) },
    removeListener(ev, fn) {
      if (!listeners[ev]) return
      listeners[ev] = listeners[ev].filter(f => f !== fn)
    },
    emit(ev) { (listeners[ev] || []).slice().forEach(f => f()) },
    count(ev) { return (listeners[ev] || []).length },
  }
}

// 假定时器：手动推进虚拟时间（仅用于确定性单测阶段 A 的轮询/超时）
function makeClock() {
  let vnow = 0
  const timers = []
  let seq = 0
  const setTimeout_ = (fn, ms) => { const id = { __i: seq++ }; timers.push({ id, at: vnow + ms, fn, cancelled: false }); return id }
  const clearTimeout_ = (id) => { const t = timers.find(x => x.id === id); if (t) t.cancelled = true }
  const advance = (ms) => {
    const target = vnow + ms
    let guard = 0
    while (guard++ < 5000) {
      const due = timers.filter(t => !t.cancelled && t.at <= target).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      vnow = Math.max(vnow, due.at)
      due.cancelled = true
      due.fn()
    }
    vnow = target
  }
  return { now: () => vnow, setTimeout: setTimeout_, clearTimeout: clearTimeout_, advance }
}

// 用法 1：正常完成（completed 立即打开）
{
  const rec = { id: 'x', state: 'completed', item: null }
  const p = createOpenWhenComplete({
    findRecord: (id) => (id === 'x' ? rec : undefined),
    openRecord: () => ({ ok: true, opened: 'x' }),
  })('x')
  p.then(r => r.ok && r.opened === 'x' ? ok('正常完成：completed 立即打开') : bad('正常完成', JSON.stringify(r)))
}

// 用法 2：竞态 —— 记录 3 次轮询后才出现，随后 done=completed
{
  let calls = 0, rec = null
  const item = makeItem()
  const clk = makeClock()
  const p = createOpenWhenComplete({
    findRecord: () => { calls++; if (calls >= 3 && !rec) rec = { id: 'y', state: 'progressing', item }; return rec },
    openRecord: () => ({ ok: true, opened: 'y' }),
    now: () => clk.now(), setTimeout: (f, ms) => clk.setTimeout(f, ms), clearTimeout: (t) => clk.clearTimeout(t),
    options: { recordPollIntervalMs: 100, recordAppearTimeoutMs: 5000, stallTimeoutMs: 99999, totalTimeoutMs: 999999 },
  })('y')
  clk.advance(200) // 触发 2 次轮询（记录仍无）→ 第 3 次出现
  setTimeout(() => {
    rec = rec || { id: 'y', state: 'progressing', item }
    // 现阶段进入 watch，emit done（模拟下载完成）
    rec.state = 'completed'
    item.emit('done')
  }, 0)
  p.then(r => (r.ok && r.opened === 'y') ? ok('竞态：记录稍后出现→轮询命中并打开') : bad('竞态', JSON.stringify(r)))
  p.then(() => {
    // 成功路径监听器应已清空
    if (item.count('done') === 0 && item.count('updated') === 0) ok('成功路径：监听器已清理无泄漏')
    else bad('成功路径监听器清理', 'done=' + item.count('done') + ' updated=' + item.count('updated'))
  })
}

// 用法 3：风险1 —— 无进展卡死（'updated' 从不触发）→ stall 超时返回 stillDownloading，且清理监听
{
  const item = makeItem()
  const clk = makeClock()
  const rec = { id: 'z', state: 'progressing', item }
  const p = createOpenWhenComplete({
    findRecord: () => rec,
    openRecord: () => ({ ok: true }),
    now: () => clk.now(), setTimeout: (f, ms) => clk.setTimeout(f, ms), clearTimeout: (t) => clk.clearTimeout(t),
    options: { recordPollIntervalMs: 100, recordAppearTimeoutMs: 2000, stallTimeoutMs: 200, totalTimeoutMs: 5000 },
  })('z')
  clk.advance(150) // 进入 watch 并挂 stall(200ms)；停在 150<200 尚未超时
  p.then(r => {
    if (r && r.ok === false && r.stillDownloading === true) ok('风险1：无进展 stall 超时→stillDownloading（不误报失败）')
    else bad('风险1 stall 超时', JSON.stringify(r))
    if (item.count('done') === 0 && item.count('updated') === 0) ok('风险1 超时路径：done/updated 监听已清理')
    else bad('风险1 超时监听清理', 'done=' + item.count('done') + ' updated=' + item.count('updated'))
  })
  // 再推进到 stall 触发
  clk.advance(300)
}

// 用法 4：总超时 —— 一直有进展（updated 周期触发）但始终不 done → 到 total 上限仍返回 stillDownloading
{
  const item = makeItem()
  let vnow = 0
  const timers = []
  const setT = (fn, ms) => { const id = {}; timers.push({ id, at: vnow + ms, fn, canceled: false }); return id }
  const clearT = (id) => { const t = timers.find(x => x.id === id); if (t) t.canceled = true }
  const advance = (ms) => { vnow += ms; let g = 0; while (g++ < 1000) { const d = timers.find(t => !t.canceled && t.at <= vnow); if (!d) break; d.canceled = true; d.fn() } }
  const rec = { id: 'w', state: 'progressing', item }
  const p = createOpenWhenComplete({
    findRecord: () => rec,
    openRecord: () => ({ ok: true }),
    now: () => vnow, setTimeout: setT, clearTimeout: clearT,
    options: { recordPollIntervalMs: 50, recordAppearTimeoutMs: 1000, stallTimeoutMs: 99999, totalTimeoutMs: 300 },
  })('w')
  advance(120)      // 进入 watch，armStall(99999) + total(≈180ms)
  // 模拟持续进展：每 20ms 一次 updated，重置 stall（不影响 total）
  for (let i = 0; i < 20; i++) { item.emit('updated'); advance(20) }
  p.then(r => (r && r.ok === false && r.stillDownloading === true) ? ok('风险1：总超时兜底→stillDownloading（即便一直“进展”）') : bad('总超时兜底', JSON.stringify(r)))
}

// 用法 5：失败/取消终态
{
  const item = makeItem()
  const rec = { id: 'c', state: 'progressing', item }
  const p = createOpenWhenComplete({
    findRecord: () => rec, openRecord: () => ({ ok: true }),
    options: { totalTimeoutMs: 100000 },
  })('c')
  setTimeout(() => { rec.state = 'cancelled'; item.emit('done') }, 10)
  p.then(r => (r.ok === false && r.reason === '下载已取消') ? ok('终态：取消→失败提示') : bad('终态取消', JSON.stringify(r)))
}

// 用法 6：竞态超时 —— 记录 2s 内始终不出现 → 报「下载记录不存在」
{
  const clk = makeClock()
  const p = createOpenWhenComplete({
    findRecord: () => undefined,
    openRecord: () => ({ ok: true }),
    now: () => clk.now(), setTimeout: (f, ms) => clk.setTimeout(f, ms), clearTimeout: (t) => clk.clearTimeout(t),
    options: { recordPollIntervalMs: 100, recordAppearTimeoutMs: 300, stallTimeoutMs: 99999, totalTimeoutMs: 999999 },
  })('gone')
  clk.advance(500)
  p.then(r => (r.ok === false && r.reason === '下载记录不存在') ? ok('竞态：记录始终不出现→如实报失败') : bad('竞态超时', JSON.stringify(r)))
}

setTimeout(() => {
  console.log('\n' + (fail === 0 ? `通过：${pass} 项全部 PASS` : `存在问题：${fail} 项 FAIL / ${pass} 项 PASS`))
  process.exit(fail === 0 ? 0 : 1)
}, 50)
