// tests/verify-log-retention.cjs
// ─────────────────────────────────────────────────────────────────────────────
// W59 验收脚本：实证 lib/appLog.js 的保留策略真的生效（7 天 + 50MB 双规则）
//
// 为什么需要它：日志清理这类「后台自动行为」如果只靠肉眼看目录，很难证明
//   ①超期文件真的被删 ②总量真的收敛到 50MB 以下 ③正在写的文件没被误删。
//   本脚本直接对 lib/appLog.js 导出的 enforceRetention() 做黑盒断言。
//
// 用法（在桌面端仓库根目录执行）：
//   node tests/verify-log-retention.cjs
// 退出码：0 = 全部通过；1 = 有断言失败
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('fs')
const os = require('os')
const path = require('path')

const appLog = require('../lib/appLog')

let pass = 0
let fail = 0
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name) }
  else { fail++; console.log('  ❌ ' + name + (extra ? '  → ' + extra : '')) }
}

const DAY = 86400000
const MB = 1024 * 1024

function freshTmpDir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'applog-' + tag + '-'))
  return d
}

function writeLog(dir, name, bytes, mtimeOffsetDays) {
  const full = path.join(dir, name)
  fs.writeFileSync(full, Buffer.alloc(bytes, 0x41))     // 内容无所谓，只看大小/时间
  const t = (Date.now() + mtimeOffsetDays * DAY) / 1000
  fs.utimesSync(full, t, t)
  return full
}

// ─── 用例 1：7 天前 / 7 天内的文件处理 ───────────────────
console.log('\n[用例1] 按年龄清理（保留 7 天）')
{
  const root = freshTmpDir('age')
  const logs = path.join(root, 'logs')
  fs.mkdirSync(logs)
  writeLog(logs, 'notify-20260101.log', 1000, -10)   // 10 天前 → 应删
  writeLog(logs, 'notify-20260102.log', 1000, -8)    // 8 天前  → 应删
  writeLog(logs, 'notify-20260103.log', 1000, -6)    // 6 天前  → 应留
  writeLog(logs, 'notify-20260104.log', 1000, -1)    // 1 天前  → 应留
  fs.writeFileSync(path.join(logs, 'user-notes.txt'), 'me')   // 非本模块文件 → 不应碰

  appLog.init(root)                                  // init 内部会跑一次 enforceRetention
  const left = fs.readdirSync(logs).sort()

  check('超 7 天的日志被删除', !left.includes('notify-20260101.log') && !left.includes('notify-20260102.log'), left.join(','))
  check('7 天内的日志被保留', left.includes('notify-20260103.log') && left.includes('notify-20260104.log'), left.join(','))
  check('非 notify-*.log 的文件不被误删', left.includes('user-notes.txt'), left.join(','))
  check('当天日志文件已创建', left.some((n) => /^notify-\d{8}\.log$/.test(n)), left.join(','))
  appLog.close()
}

// ─── 用例 2：总量超 50MB → 从最旧删到 ≤ 50MB ─────────────
console.log('\n[用例2] 按总量清理（上限 50MB）')
{
  const root = freshTmpDir('size')
  const logs = path.join(root, 'logs')
  fs.mkdirSync(logs)
  // 造 8 个 10MB 文件（共 80MB，全部在 7 天内 → 只能靠规则②触发），最旧的 index 小
  for (let i = 0; i < 8; i++) writeLog(logs, 'notify-2026120' + (i + 1) + '.log', 10 * MB, -(7 - i))
  appLog.init(root)
  const files = appLog.listLogFiles()
  const total = files.reduce((s, f) => s + f.size, 0)

  check('清理后总量 ≤ 50MB', total <= 50 * MB + 1, '实际 ' + (total / MB).toFixed(1) + 'MB')
  check('最旧的文件被优先删除', !fs.existsSync(path.join(logs, 'notify-20261201.log')), 'notify-20261201.log 仍存在')
  check('保留了较新的文件', fs.existsSync(path.join(logs, 'notify-20261208.log')), 'notify-20261208.log 被误删')
  appLog.close()
}

// ─── 用例 3：当前正在写的文件绝不被删 ────────────────────
console.log('\n[用例3] 正在写入的文件豁免')
{
  const root = freshTmpDir('self')
  const logs = path.join(root, 'logs')
  fs.mkdirSync(logs)
  // 先 init 让 appLog 认领「当天文件」为当前写入目标
  const info = appLog.init(root)
  const cur = path.basename(info.file)
  // 把当前文件灌到 60MB（超过总量上限，规则②会想删它）并伪造为最旧
  fs.writeFileSync(info.file, Buffer.alloc(60 * MB, 0x42))
  const t = (Date.now() - 30 * DAY) / 1000
  fs.utimesSync(info.file, t, t)

  const r = appLog.enforceRetention()
  check('当前写入文件未被删除', fs.existsSync(info.file), '被删了：' + cur)
  check('enforceRetention 未把它计入 removed', !r.removed.includes(cur), r.removed.join(','))
  appLog.close()
}

// ─── 用例 4：幂等性（重复执行结果稳定） ──────────────────
console.log('\n[用例4] 幂等性')
{
  const root = freshTmpDir('idem')
  const logs = path.join(root, 'logs')
  fs.mkdirSync(logs)
  for (let i = 0; i < 5; i++) writeLog(logs, 'notify-2026120' + (i + 1) + '.log', 2 * MB, -(i + 1))
  appLog.init(root)
  const r1 = appLog.enforceRetention()
  const r2 = appLog.enforceRetention()
  check('第二次执行不再删除任何文件', r2.removed.length === 0, 'r2.removed=' + r2.removed.join(','))
  check('两次总量一致', r1.totalBytes === r2.totalBytes, r1.totalBytes + ' vs ' + r2.totalBytes)
  appLog.close()
}

console.log('\n────────────────────────────')
console.log('通过 ' + pass + ' / 失败 ' + fail)
process.exit(fail === 0 ? 0 : 1)
