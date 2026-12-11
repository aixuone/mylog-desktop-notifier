'use strict'
/**
 * 「下载完成后再打开」等待逻辑（纯逻辑 + 依赖注入，不 require electron，便于单测）。
 *
 * 解决上一轮实现留下的两个真实风险（2026-12-10 验收打回）：
 *
 *   风险 1（永久挂起）：下载长时间无进展（服务器半开 / 卡死）时 DownloadItem 的
 *     'done' 永不触发，原实现让 IPC 的 Promise 永不 resolve → 网页 await 永久挂起、
 *     用户点击后毫无反馈。这里加**超时兜底**，且超时**不报失败**，而是返回
 *     `{ ok:false, stillDownloading:true }`，让网页提示「下载进行中，可在下载中心查看」
 *     —— 比误报失败更准确（大文件也可能只是慢，不是失败）。
 *
 *   风险 2（竞态）：trigger-url **预分配** id 后异步 downloadURL → will-download 才
 *     创建记录；网页拿到 id 后**立即**调用 open-when-complete 时记录可能尚未建成 →
 *     原实现直接报「下载记录不存在」（误报失败）。这里先**轮询等待记录出现**
 *     （recordPollIntervalMs 间隔，recordAppearTimeoutMs 上限），仍未出现才报失败。
 *
 * 共存设计：
 *   · 轮询阶段上限 (recordAppearTimeoutMs≈2s) 远小于总等待上限 (totalTimeoutMs)，
 *     故「等记录出现」不会把「总超时」耗光。
 *   · 总超时（totalTimeoutMs）覆盖轮询 + 等待 done 全程；另有 stallTimeoutMs 作为
 *     「无进展」探测（每次收到 'updated' 有进展即重置），专门抓「假活」的卡死下载。
 *   · 无论哪条超时路径，都通过 cleanup() 清理 'done' / 'updated' 监听与全部定时器，
 *     杜绝监听器泄漏。
 */

const DEFAULTS = {
  recordAppearTimeoutMs: 2000,   // 等记录出现（竞态兜底）的整体上限
  recordPollIntervalMs: 100,     // 轮询「记录是否已建」的间隔
  stallTimeoutMs: 45000,         // 无进展多久判定为卡死（每次 'updated' 有进展即重置）
  totalTimeoutMs: 600000,        // 绝对等待上限（即使一直在进展，也不无限等待）
}

/**
 * @param {object} deps
 * @param {(id:string)=>any} deps.findRecord  返回下载记录或 undefined
 * @param {(id:string)=>any} deps.openRecord  打开记录（可返回 Promise 或结果对象）
 * @param {()=>number} [deps.now]             时钟（默认 Date.now）
 * @param {Function} [deps.setTimeout]        定时器（默认全局 setTimeout）
 * @param {Function} [deps.clearTimeout]      清定时器（默认全局 clearTimeout）
 * @param {object} [deps.options]             覆盖 DEFAULTS（单测用极小值）
 * @returns {(id:string)=>Promise<object>}
 */
function createOpenWhenComplete(deps) {
  const findRecord = deps.findRecord
  const openRecord = deps.openRecord
  const now = deps.now || Date.now
  const setT = deps.setTimeout || setTimeout
  const clearT = deps.clearTimeout || clearTimeout
  const opt = Object.assign({}, DEFAULTS, deps.options || {})

  return function openWhenComplete(id) {
    return new Promise((resolve) => {
      let settled = false
      let appearTimer = null
      let totalTimer = null
      let stallTimer = null
      let watchedItem = null
      let onDone = null
      let onUpdated = null
      const startAt = now()
      const totalDeadline = startAt + opt.totalTimeoutMs

      const clearStall = () => { if (stallTimer) { clearT(stallTimer); stallTimer = null } }

      const cleanup = () => {
        if (appearTimer) { clearT(appearTimer); appearTimer = null }
        if (totalTimer) { clearT(totalTimer); totalTimer = null }
        clearStall()
        if (watchedItem) {
          try { if (onDone) watchedItem.removeListener('done', onDone) } catch (e) {}
          try { if (onUpdated) watchedItem.removeListener('updated', onUpdated) } catch (e) {}
          watchedItem = null
        }
        onDone = null
        onUpdated = null
      }

      const finish = (result) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }

      // 超时兜底：不报失败，交付「仍在下载中」，让网页提示去下载中心查看
      function stillDownloading() {
        finish({ ok: false, stillDownloading: true, reason: '下载仍在进行中，可在下载中心查看' })
      }

      const armStall = () => {
        clearStall()
        stallTimer = setT(stillDownloading, opt.stallTimeoutMs)
      }

      const watch = (rec) => {
        const state = rec.state
        if (state === 'completed') return finish(openRecord(id))
        if (state === 'cancelled') return finish({ ok: false, reason: '下载已取消' })
        if (state === 'interrupted') return finish({ ok: false, reason: '下载失败' })
        // progressing：等 done 收敛后再按终态处理
        const item = rec.item
        if (!item || typeof item.on !== 'function') return finish(openRecord(id))
        onDone = () => {
          if (settled) return
          if (rec.state === 'completed') finish(openRecord(id))
          else finish({ ok: false, reason: rec.state === 'cancelled' ? '下载已取消' : '下载失败' })
        }
        // 有进展即重置「无进展」探测（大文件持续下载不会被 stall 误伤）
        onUpdated = () => { if (!settled && rec.state === 'progressing') armStall() }
        watchedItem = item
        try {
          item.on('done', onDone)
          item.on('updated', onUpdated)
        } catch (e) {
          return finish(openRecord(id))
        }
        const remain = totalDeadline - now()
        if (remain <= 0) return stillDownloading()
        totalTimer = setT(stillDownloading, remain)
        armStall()
      }

      // 阶段 A：轮询等记录出现（风险2 竞态兜底）
      const pollRecord = () => {
        const rec = findRecord(id)
        if (rec) return watch(rec)
        if (now() - startAt >= opt.recordAppearTimeoutMs) {
          return finish({ ok: false, reason: '下载记录不存在' })
        }
        appearTimer = setT(pollRecord, opt.recordPollIntervalMs)
      }

      pollRecord()
    })
  }
}

module.exports = { createOpenWhenComplete, DEFAULTS }
