// lib/appLog.js
// ─────────────────────────────────────────────────────────────────────────────
// 轻量落盘日志：把关键前缀的 console 输出同时写进 userData/logs/notify-YYYYMMDD.log
//
// 为什么需要它：桌面端打包后没有可见的 stdout，「完全没提醒」这类问题
// 只能在用户机器上复现，必须让日志留在磁盘上，否则只能靠猜。
//
// 设计约束：
//   - 零侵入：不改造已有的 console.log 调用点，只按前缀过滤（[NC] / [WS] / [Dedup] …）
//   - 不阻塞主进程：createWriteStream 追加写，异常一律吞掉（日志不能反过来搞崩应用）
//   - 有界：见下方「保留策略」（2026-12-21 W59 重写）
// ─────────────────────────────────────────────────────────────────────────────
//
// 【2026-12-21 W59 保留策略重写】张旭男需求：logs 只留 7 天；目录总量不得超 50MB。
//
// ⚠️ 旧实现的三个真实缺陷（实测证据，非推测）：
//   1) 跨天不切文件：`filePath` 在 init() 里按「启动那一刻」的日期定死，进程常驻
//      （托盘应用可连开数周）⇒ 所有日志持续追加进启动日的文件。实测
//      `notify-20261219.log` 在 12-21 仍在增长（多个自然日混在一个文件里）。
//   2) 5MB 轮转从未生效：`rotateIfNeeded()` 只在 init() 调一次，且只检查
//      「启动时那个文件」⇒ 运行期涨到 5MB 也没人管。实测单文件最大 19.9MB
//      （notify-20261205.log），远超注释里承诺的 5MB。
//   3) 完全没有清理：logs 目录实测累积 36 个文件 / 175MB。
//
// ⚠️ 新策略（两条规则同时生效，任一超标即清理）：
//   规则① 按年龄：mtime 早于 7 天前 → 删除
//   规则② 按总量：目录内日志总字节 > 50MB → 从**最旧**开始删，直到 ≤ 50MB
//   触发点：init 时全量清一次 + 每 30 分钟兜底一次 + 单文件轮转时立即清一次
//
// ⚠️ 安全边界（防止清理误伤）：
//   - 只处理文件名匹配 /^notify-.*\.log$/ 的文件；用户手动放进 logs 的其它文件不碰
//   - **正在写入的当前文件永不删除**（filePath 豁免），否则会把活着的日志句柄删掉
//   - 删除失败（被占用等）只跳过，不抛错、不影响写日志主流程
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('fs')
const path = require('path')

// ─── 保留策略参数（集中在此，便于后续调整）──────────────
const RETENTION_DAYS = 7                        // 规则①：保留天数
const MAX_TOTAL_BYTES = 50 * 1024 * 1024        // 规则②：logs 目录日志总量上限 50MB
const MAX_FILE_BYTES = 5 * 1024 * 1024          // 单文件超过则轮转（归档改名 + 新建）
const RETENTION_INTERVAL_MS = 30 * 60 * 1000    // 规则兜底检查间隔 30 分钟
const LOG_FILE_RE = /^notify-.*\.log$/          // 仅治理自己产出的日志

let stream = null
let filePath = ''
let dirPath = ''
let patched = false
let bytesWritten = 0          // 当前文件已写字节（含启动时既有内容），用于 5MB 轮转判断
let lastDayCheck = 0          // 上次跨天检查时间戳（节流，避免每次 write 都 new Date）
let retentionTimer = null

// 需要落盘的前缀（其余日志太吵，不写）
// ⚠️ 2026-12-12：白名单里补 `Screenshot` —— 截图模块（lib/screenshot.js）用 `[Screenshot]` 前缀，
//    此前不在白名单 ⇒ 初始化/快捷键注册/截图结果**全部不进日志**，
//    排查「截图没反应」时看不到任何线索（旧库时代就存在，换库后一并修）。
// ⚠️ 2026-12-14：白名单里补 `Mail` —— 邮件未读采集（main.js 的 [Mail] 前缀）此前同样不在
//    白名单 ⇒ 「未读角标为什么没有数字」在**打包后完全无法自查**（无 stdout）：
//    到底是没会话、没启动后台窗口、还是标题解析不出未读，日志里一条都看不到。
//    该功能的边界本来就多（见 docs/pm/W3-邮件桌面通知.md），必须可诊断。
const KEEP_RE = /^\[(NC|NCR|WS|Dedup|Log|Notify|Tray|TrayMenu|Menu|Screenshot|Snapora|Mail)\]|^\[error\]|^\[warn\]/

function pad(n) { return ('0' + n).slice(-2) }

function stamp() {
  const d = new Date()
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
    '.' + ('00' + d.getMilliseconds()).slice(-3)
}

function fmt(v) {
  if (typeof v === 'string') return v
  if (v instanceof Error) return v.stack || v.message
  try { return JSON.stringify(v) } catch (e) { return String(v) }
}

/** 当天日志文件名（按自然日切分，人可直接读） */
function nameForDay(d) {
  return 'notify-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.log'
}

/** 打开（或重新打开）写入流，并同步当前文件字节数（追加模式下必须，否则轮转判断会失真） */
function openStream() {
  try { if (stream) stream.end() } catch (e) {}
  stream = fs.createWriteStream(filePath, { flags: 'a' })
  stream.on('error', () => { stream = null })
  try { bytesWritten = fs.statSync(filePath).size } catch (e) { bytesWritten = 0 }
}

// ─── 保留策略实现 ────────────────────────────────────────

/** 列出 logs 目录下由本模块产出的日志文件，按 mtime 升序（最旧在前） */
function listLogFiles() {
  if (!dirPath) return []
  let names
  try { names = fs.readdirSync(dirPath) } catch (e) { return [] }
  const out = []
  for (const name of names) {
    if (!LOG_FILE_RE.test(name)) continue
    const full = path.join(dirPath, name)
    try {
      const st = fs.statSync(full)
      if (!st.isFile()) continue
      out.push({ full, name, size: st.size, mtime: st.mtimeMs })
    } catch (e) { /* 并发被删/无权限：跳过 */ }
  }
  out.sort((a, b) => a.mtime - b.mtime)
  return out
}

/**
 * 执行保留策略（规则①年龄 + 规则②总量）。
 * 幂等、可在任意时机重复调用；任何异常都吞掉，绝不影响日志写入主流程。
 * @returns {{removed: string[], freedBytes: number, totalBytes: number}}
 */
function enforceRetention() {
  const result = { removed: [], freedBytes: 0, totalBytes: 0 }
  if (!dirPath) return result

  const cutoff = Date.now() - RETENTION_DAYS * 86400000
  const files = listLogFiles()
  const keep = []

  // 规则①：mtime 超过 7 天 → 删（当前正在写的文件豁免）
  for (const f of files) {
    if (f.mtime < cutoff && f.full !== filePath) {
      try {
        fs.unlinkSync(f.full)
        result.removed.push(f.name)
        result.freedBytes += f.size
        continue
      } catch (e) { /* 被占用：保留，下轮再试 */ }
    }
    keep.push(f)
  }

  // 规则②：剩余总量 > 50MB → 从最旧删到 ≤ 上限
  let total = keep.reduce((s, f) => s + f.size, 0)
  for (const f of keep) {
    if (total <= MAX_TOTAL_BYTES) break
    if (f.full === filePath) continue     // 正在写入的当前文件绝不删
    try {
      fs.unlinkSync(f.full)
      result.removed.push(f.name)
      result.freedBytes += f.size
      total -= f.size
    } catch (e) { /* 同上 */ }
  }

  result.totalBytes = total
  return result
}

/** 单文件超 5MB → 归档改名（notify-YYYYMMDD.<ts>.log）后新建同名文件继续写 */
function rotateIfTooBig() {
  if (bytesWritten <= MAX_FILE_BYTES) return false
  try { if (stream) stream.end() } catch (e) {}
  const archived = filePath.replace(/\.log$/, '.' + Date.now() + '.log')
  try { fs.renameSync(filePath, archived) } catch (e) { /* 改名失败则继续原地追加 */ }
  openStream()
  return true
}

/**
 * 跨天切换：托盘应用常驻数周，必须按自然日换文件，否则所有日志挤在启动日。
 * 用 lastDayCheck 节流（30s 内不重复判断），避免 write 热路径频繁 new Date。
 */
function ensureCurrentDay() {
  const now = Date.now()
  if (now - lastDayCheck < 30000) return
  lastDayCheck = now
  if (!dirPath) return
  const want = nameForDay(new Date(now))
  if (path.basename(filePath) !== want) {
    filePath = path.join(dirPath, want)
    openStream()
    enforceRetention()      // 换文件是天然清理点
  }
}

function write(line) {
  if (!stream) return
  try {
    const s = stamp() + ' ' + line + '\n'
    stream.write(s)
    bytesWritten += Buffer.byteLength(s)
    if (bytesWritten > MAX_FILE_BYTES) {
      rotateIfTooBig()
      enforceRetention()    // 轮转即清理，避免极端高频日志撑爆目录
    }
  } catch (e) {}
  ensureCurrentDay()
}

/**
 * 初始化。必须在 app ready 前后尽早调用（getPath('userData') 在 ready 前已可用）。
 * @param {string} userDataDir
 */
function init(userDataDir) {
  try {
    dirPath = path.join(userDataDir, 'logs')
    fs.mkdirSync(dirPath, { recursive: true })
    filePath = path.join(dirPath, nameForDay(new Date()))
    openStream()
    write('=== session start pid=' + process.pid + ' ===')

    // 启动即清理一次，并落盘结果（便于验证策略是否真的生效）
    const r = enforceRetention()
    if (r.removed.length) {
      write('[Log] retention removed=' + r.removed.length +
        ' freed=' + Math.round(r.freedBytes / 1024) + 'KB total=' + Math.round(r.totalBytes / 1024) + 'KB')
    }

    // 兜底定时清理：长时间运行（托盘常驻）也能持续收敛，不必等下次启动
    if (retentionTimer) clearInterval(retentionTimer)
    retentionTimer = setInterval(() => {
      try {
        const rr = enforceRetention()
        if (rr.removed.length) {
          write('[Log] retention(timer) removed=' + rr.removed.length +
            ' total=' + Math.round(rr.totalBytes / 1024) + 'KB')
        }
      } catch (e) {}
    }, RETENTION_INTERVAL_MS)
    if (retentionTimer.unref) retentionTimer.unref()
  } catch (e) {
    stream = null
  }
  return { file: filePath, dir: dirPath }
}

/** 劫持 console.log/warn/error：原始行为保留，额外落盘。重复调用无副作用。 */
function patchConsole() {
  if (patched) return
  patched = true

  const origLog = console.log.bind(console)
  console.log = function () {
    origLog.apply(null, arguments)
    const s = Array.prototype.map.call(arguments, fmt).join(' ')
    if (KEEP_RE.test(s)) write(s)
  }

  const origWarn = console.warn.bind(console)
  console.warn = function () {
    origWarn.apply(null, arguments)
    write('[warn] ' + Array.prototype.map.call(arguments, fmt).join(' '))
  }

  const origErr = console.error.bind(console)
  console.error = function () {
    origErr.apply(null, arguments)
    write('[error] ' + Array.prototype.map.call(arguments, fmt).join(' '))
  }
}

/** 主进程主动写一行（不受前缀过滤） */
function log(tag, msg) {
  const s = '[' + tag + '] ' + (typeof msg === 'string' ? msg : fmt(msg))
  console.log(s)
}

function getFile() { return filePath }
function getDir() { return dirPath }
function close() {
  try { if (retentionTimer) clearInterval(retentionTimer) } catch (e) {}
  retentionTimer = null
  try { if (stream) stream.end() } catch (e) {}
  stream = null
}

module.exports = {
  init, patchConsole, log, getFile, getDir, close,
  // 导出策略常量与清理函数：便于写验收脚本直接断言（见 tests/）
  enforceRetention, listLogFiles,
  RETENTION_DAYS, MAX_TOTAL_BYTES, MAX_FILE_BYTES,
}
