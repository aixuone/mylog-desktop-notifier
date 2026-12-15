// lib/notificationCenter.js
// ─────────────────────────────────────────────────────────────────────────────
// 通知中心主进程控制器（v2 架构级重做）
//
// 设计文档：docs/notification-center-prd.md
//
// 核心不变量（Invariant）
//   I1. 窗口「出现」的唯一入口是 pushMessage（真实新消息）与 pushSysAlert（系统通知）。
//       SYNC_UNREAD 只做内容校正，**无权开关窗口** —— 这是「闪动」的架构级根治点。
//   I2. 窗口一旦可见（phase === 'shown'），绝不 hide()，只 setBounds()；直到超时/用户操作。
//   I3. 展示栈（stack）在新批次内只增不减（除已读/归零）；同会话再来消息只更新已有行。
//   I4. 窗口高度以渲染进程实测为准（nc-resize），主进程不猜、不占位。
//
// 状态机
//   idle ──pushMessage──▶ arming(150ms 首屏合并) ──nc-measure 回传──▶ shown
//     ▲                                                                 │
//     └──────────── 超时 / ✕ / 点完最后一条 / 全部已读 ─────────────────┘
// ─────────────────────────────────────────────────────────────────────────────

const path = require('path')
const fs = require('fs')
const { ipcMain, screen } = require('electron')

const W = 360
const MIN_H = 132
const MAX_H = 520
const ARM_MS = 150          // 首屏合并窗口：这段时间内到达的会话一次成型
const MEASURE_FALLBACK_MS = 200  // 等渲染层回传真实高度的兜底

function createNotificationCenter(deps) {
  const {
    BrowserWindow, webPreferences, getWindowRect, settingsStore, ringtoneResolver,
    onUnreadChange, openExternal, broadcast, isWebConnected,
    sendToAppClient, hasAppClient, focusMainWindow,
    isMainWindowActive,
  } = deps

  const _broadcast = { fn: broadcast }
  const _openExternal = { fn: openExternal }
  const _sendToAppClient = { fn: sendToAppClient || function () {} }
  const _hasAppClient = { fn: hasAppClient || function () { return false } }
  const _focusMainWindow = { fn: focusMainWindow || function () {} }
  // 主窗口是否前台可见且有焦点（失焦/被遮挡/最小化→false）。默认 true（向后兼容：未注入时按旧行为「activeConvId 匹配即抑制」）。
  const _isMainWindowActive = { fn: (typeof isMainWindowActive === 'function') ? isMainWindowActive : function () { return true } }

  // 判断「该会话是否应被抑制弹窗」：用户打开了它「且」网页/主窗口此刻正被看着。
  // 若窗口失焦/被遮挡/收起（约束②），即使打开着该会话也要照常弹窗。
  //
  // ★ 2026-11-03 报障：停在【运营】会话、切到钉钉后，运营的新消息一条都不弹（别的会话照弹）。
  //   根因是这里只看主进程 `mainPageWindow.isFocused()` —— 浏览器访问网页、窗口被遮挡、
  //   多窗口等场景下该值会失真，主进程仍以为用户在看，于是把该会话的提醒全部吞掉。
  //   现在改为「网页自己上报的 pageActive」优先：false 时一律不抑制（照弹），
  //   只有网页明确说在前台、且主窗口也确实在前台时才抑制。
  function isActiveConvInForeground(cid) {
    if (!activeConvId || activeConvId !== cid) return false
    if (activeConvPageActive === false) return false
    return _isMainWindowActive.fn()
  }

  let win = null

  // ── 数据 ──
  const unreadMap = new Map()   // conversationId -> item（全量权威未读：含免打扰、含未进栈的）
  const stack = []              // 展示栈，索引 0 = 列表最上面（最新入栈）
  const ringed = new Set()      // 本栈内已响过铃的会话（同会话只响一次，S1.2）
  let syncBaselineDone = false  // 首次同步只建基线，不弹（S5.5）

  // ── 生命周期 ──
  let phase = 'idle'            // 'idle' | 'arming' | 'shown'
  let armTimer = null
  let hideTimer = null
  let measureTimer = null
  let pendingShow = false
  let lastHeight = 0            // 渲染层回传的真实高度（唯一可信）
  let appliedHeight = 0         // 上次 setBounds 的高度（避免重复 setBounds 抖动）
  let activeConvId = null       // 网页端当前正在查看的会话
  // 网页端上报的「页面是否被用户看着」：false = 已切到别的应用/最小化，true = 前台。
  // null = 老版本网页端没上报，退回只看主窗口 isFocused()（旧行为）。
  let activeConvPageActive = null
  let lastFocusId = null        // 最近一条触发提醒的会话（仅供高亮）
  let allowEmptyShow = false    // 仅 showWindow()（诊断/手动打开面板）允许显示空态窗口
  const GRACE_MS = 2500         // pushMessage 刚加入的会话在此时窗内不被 sync 误删
  const DISMISS_COOLDOWN_MS = 1200  // 点提醒/切会话后，短时间内抑制该会话 SYNC 触发的重开（解决「打开后回弹」）
  const notifiedThisCycle = new Set()  // 本轮提醒周期已纳入展示的会话（同会话只弹一次，解决「连发乱闪 / 弹多个窗」）
  const focusedCooldown = new Map()   // cid -> 时间戳：点提醒打开后短时间内，抑制该会话 SYNC 触发的重开（解决「打开后回弹」）

  const sysAlerts = []          // { id, type, sticky, data, ringtonePath }
  const approvals = []

  // ───────────────────────────────────────────────────────────────────────────
  // 窗口
  // ───────────────────────────────────────────────────────────────────────────
  function preCreate() {
    const rect = getWindowRect(W, MIN_H)
    win = new BrowserWindow({
      width: W, height: MIN_H, x: rect.x, y: rect.y,
      show: false,
      frame: false,
      transparent: false,
      backgroundColor: '#F5F6F8',
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      focusable: false,
      hasShadow: true,
      webPreferences,
    })
    win.loadFile(path.join(__dirname, '..', 'src', 'notification-center.html'))
    // 页面加载/崩溃必须留痕：渲染层挂了的表现就是「窗口在、但什么都没有」
    win.webContents.once('did-finish-load', () => {
      console.log('[NC] notification-center.html loaded')
      pushState()
    })
    win.webContents.on('did-fail-load', (e, code, desc, url) => {
      console.log('[NC] did-fail-load', code, desc, url)
    })
    win.webContents.on('render-process-gone', (e, details) => {
      console.log('[NC] render-process-gone', JSON.stringify(details || {}))
    })
    win.on('closed', () => { console.log('[NC] window closed'); win = null; phase = 'idle'; notifiedThisCycle.clear() })
  }

  function send(channel, data) {
    if (win && !win.isDestroyed()) {
      try { win.webContents.send(channel, data) } catch (e) {}
    }
  }

  function isVisible() {
    return !!(win && !win.isDestroyed() && win.isVisible())
  }

  function clampH(h) {
    const v = Math.round(Number(h) || 0)
    return Math.max(MIN_H, Math.min(MAX_H, v))
  }

  // 应用高度：底边锚定（getWindowRect 已按「底边 20px 边距」算 y），高度变大时向上生长（S3.2）
  function applyHeight(h) {
    if (!win || win.isDestroyed()) return
    const nh = clampH(h)
    lastHeight = nh
    if (nh === appliedHeight) return
    console.log('[NC] height', appliedHeight, '->', nh, '(raw', h + ')')
    appliedHeight = nh
    const rect = getWindowRect(W, nh)
    win.setBounds({ x: rect.x, y: rect.y, width: W, height: nh })
    // 对抗 Windows 上 alwaysOnTop + focusable:false 窗口 resize 后 DWM 不重绘的已知问题
    try { win.setContentBounds(win.getContentBounds()) } catch (e) {}
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 状态推送（单一快照，渲染层只负责画）
  // ───────────────────────────────────────────────────────────────────────────
  function stackItems() {
    const out = []
    for (let i = 0; i < stack.length; i++) {
      const it = unreadMap.get(stack[i])
      if (it) out.push(it)
    }
    return out
  }

  function pushState() {
    send('nc-state', {
      settings: settingsStore.getMerged(),
      unread: stackItems(),
      sysAlerts: sysAlerts.slice(),
      focusId: lastFocusId,
      canClose: !hasStickyAlert(),
      phase,
    })
  }

  function hasStickyAlert() {
    for (let i = 0; i < sysAlerts.length; i++) if (sysAlerts[i].sticky) return true
    return false
  }

  function totalUnread() {
    let t = 0
    for (const it of unreadMap.values()) t += (it.count || 0)
    return t
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 展示：idle → arming → shown
  // ───────────────────────────────────────────────────────────────────────────
  function present(immediate) {
    console.log('[NC] present | phase=', phase, '| visible=', isVisible(), '| stack=', stack.length, '| immediate=', !!immediate)
    if (isVisible()) { allowEmptyShow = false; pushState(); resetHideTimer(); return }
    if (phase === 'arming') { allowEmptyShow = false; pushState(); return }   // 合并窗口内：只更新内容，不重置计时器
    phase = 'arming'
    pushState()
    if (immediate) { doShow(); return }
    if (armTimer) clearTimeout(armTimer)
    armTimer = setTimeout(() => { armTimer = null; doShow() }, ARM_MS)
  }

  function doShow() {
    if (armTimer) { clearTimeout(armTimer); armTimer = null }
    console.log('[NC] doShow | stack=', stack.length, '| sys=', sysAlerts.length, '| lastH=', lastHeight)
    if (!stack.length && !sysAlerts.length && !allowEmptyShow) { phase = 'idle'; console.log('[NC] doShow aborted (empty)'); return }
    allowEmptyShow = false
    if (!win || win.isDestroyed()) preCreate()
    // 先用已知高度定尺寸（避免默认尺寸先闪），再向渲染层要一次真实高度，
    // 收到后立刻 show —— 保证「以最终高度一次性出现」（S3.1）。
    applyHeight(MIN_H)   // 先用最小高度占位（此时窗口仍隐藏）；真正高度由下方 nc-measure→nc-resize 实测后定，绝不拿上次旧高度当显示高度
    pendingShow = true
    send('nc-measure')
    if (measureTimer) clearTimeout(measureTimer)
    measureTimer = setTimeout(() => {
      measureTimer = null
      if (!pendingShow) return
      // 兜底：渲染层未在 MEASURE_FALLBACK_MS 内回传高度时，再要一次实测高度并稍候，
      // 确保 show 时内容已渲染（复用隐藏窗口时避免旧内容一闪）
      send('nc-measure')
      measureTimer = setTimeout(() => {
        measureTimer = null
        if (pendingShow) actuallyShow()
      }, 150)
    }, MEASURE_FALLBACK_MS)
  }

  function actuallyShow() {
    if (!pendingShow) { console.log('[NC] actuallyShow skipped (pendingShow=false)'); return }
    pendingShow = false
    if (measureTimer) { clearTimeout(measureTimer); measureTimer = null }
    if (!win || win.isDestroyed()) { console.log('[NC] actuallyShow aborted (no window)'); return }
    phase = 'shown'
    console.log('[NC] actuallyShow | h=', appliedHeight, '| visibleBefore=', win.isVisible())
    if (!win.isVisible()) {
      // 展示前置顶：被其他窗口盖住后仍能弹出（S5.1）
      try { win.setAlwaysOnTop(true, 'screen-saver') } catch (e) { try { win.setAlwaysOnTop(true) } catch (_) {} }
      win.showInactive()             // 不抢焦点
      if (!win.isVisible()) win.show()   // 极端情况兜底
      try { win.webContents.send('nc-show') } catch (e) {}
    }
    try { win.moveTop() } catch (e) {}
    resetHideTimer()
  }

  function clearTimers() {
    if (armTimer) { clearTimeout(armTimer); armTimer = null }
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    if (measureTimer) { clearTimeout(measureTimer); measureTimer = null }
    send('nc-countdown', { running: false })   // 窗口收起/手动关闭：停止倒计时显示
  }

  // 关闭栈：唯一的「窗口消失」出口
  // forceHide=true（用户按 ✕）时即使有常驻系统通知也真的把窗口收起来；
  // 常驻提醒本身仍留在 sysAlerts 里，下次重新推送/展示时还会出现。
  function closeStack(reason, forceHide) {
    clearTimers()
    pendingShow = false
    // 存在常驻系统通知时，消息栈清空但窗口要留着（S4.1/S4.3）
    if (!forceHide && hasStickyAlert()) {
      phase = isVisible() ? 'shown' : 'idle'
      pushState()
      console.log('[NC] Stack cleared (sticky alert kept):', reason)
      return
    }
    // 收起冷却：本轮周期结束，下一轮同会话可正常再弹
    notifiedThisCycle.clear()
    stack.length = 0
    ringed.clear()
    lastFocusId = null
    phase = 'idle'
    if (isVisible()) win.hide()
    pushState()
    console.log('[NC] Stack closed:', reason)
  }

  function resetHideTimer() {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    if (hasStickyAlert()) { send('nc-countdown', { running: false }); return }  // 常驻通知：不自动隐藏（S4.1/S4.2）→ 不显示倒计时
    const st = settingsStore.getMerged()
    const dur = (st.messageNotify && st.messageNotify.duration) || 5
    // 固定停留时长（用户要求 7→5）：默认 5 秒，与堆叠行数无关，行为可预期。
    // 不再随行数加时，避免「多会话停留过久占屏」与「单条消息却按多行高度显示」的困惑。
    const secs = Math.max(3, Math.min(10, dur))
    console.log('[NC] hide timer', secs + 's | duration setting=', dur)
    // 关闭倒计时：把真实关闭秒数推给渲染层，关闭按钮显示「N秒 关闭」（与隐藏严格同步）
    send('nc-countdown', { running: true, total: secs })
    hideTimer = setTimeout(() => { hideTimer = null; closeStack('timeout') }, secs * 1000)
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 栈操作
  // ───────────────────────────────────────────────────────────────────────────
  function addToStack(cid) {
    if (stack.indexOf(cid) >= 0) return false
    stack.unshift(cid)          // 新行插到最上面（S1.5）
    lastFocusId = cid
    return true
  }

  function removeFromStack(cid) {
    const i = stack.indexOf(cid)
    if (i >= 0) stack.splice(i, 1)
    ringed.delete(cid)
    if (lastFocusId === cid) lastFocusId = null
  }

  function isBlockedByMode() {
    const st = settingsStore.getMerged()
    return st.notifyMode === 'dnd' || st.notifyMode === 'blockChat'
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 消息到达
  // ───────────────────────────────────────────────────────────────────────────
  const dupSig = new Map()      // convId -> { sig, at }：双通道/重复推送去重

  function pushMessage(payload) {
    const p = payload || {}
    const cid = p.conversationId || p.senderId || 'unknown'
    const now = Date.now()

    // 用户正打开该会话「且」主窗口在前台焦点 → 不提醒（S2.4 + 约束②）。
    // 窗口失焦/被遮挡/收起时 isMainWindowActive 为 false → 照常弹窗（用户可能没在看屏幕）。
    if (isActiveConvInForeground(cid)) {
      console.log('[NC] Suppress toast (active conversation in foreground):', cid, '| activeConvId=', activeConvId, '| mainWindowActive=', _isMainWindowActive.fn(), '| pageActive=', activeConvPageActive)
      return
    }

    const muted = !!p.muted
    const content = p.content || '发来一条消息'
    // 去重签名：同会话 + 同内容 + 同权威计数，300ms 内重复到达视为同一条消息（S2.6）
    const sig = cid + '\u0001' + content + '\u0001' + (p.unreadCount == null ? '' : p.unreadCount)
    const prevSig = dupSig.get(cid)
    const isDup = !!(prevSig && prevSig.sig === sig && (now - prevSig.at) < 300)
    dupSig.set(cid, { sig, at: now })

    const authRaw = p.unreadCount
    const authoritative = (typeof authRaw === 'number' && authRaw > 0)
    const existing = unreadMap.get(cid)
    const prevCount = existing ? (existing.count || 0) : 0

    let item = existing
    if (existing) {
      // 计数：有权威未读数就以它为准（网页端 SYNC 与 PUSH 同源，取权威值天然幂等，双通道不会翻倍）；
      // 没有权威值时才自增，并用 300ms 同签名去重防止同一条消息被推两次。
      existing.count = authoritative ? authRaw : (isDup ? prevCount : prevCount + 1)
      existing.last = content
      existing.time = now
      existing.pushedAt = now
      if (p.senderName) existing.name = p.senderName
      if (p.senderAvatar) existing.avatar = p.senderAvatar
      if (p.url) existing.url = p.url
      if (p.senderId) existing.senderId = p.senderId
      if (p.senderNick != null) existing.senderNick = p.senderNick
      existing.isGroup = !!p.isGroup
      existing.muted = muted
    } else {
      item = {
        conversationId: cid,
        name: p.senderName || '未知用户',
        avatar: p.senderAvatar || '',
        last: content,
        count: authoritative ? authRaw : 1,
        time: now,
        pushedAt: now,
        url: p.url || '',
        senderId: p.senderId || '',
        senderNick: p.senderNick || '',
        isGroup: !!p.isGroup,
        muted,
      }
      unreadMap.set(cid, item)
    }

    if (onUnreadChange) onUnreadChange(totalUnread())

    // 免打扰 / 全局免打扰 → 不进栈、不响铃（S2.1/S2.2/S2.3）
    if (muted || isBlockedByMode()) {
      console.log('[NC] Suppress toast (muted/mode):', cid, '| muted=', muted, '| mode=', settingsStore.getMerged().notifyMode)
      if (phase !== 'idle') pushState()
      return
    }

    // 合并规则（解决「同会话连发乱闪 / 弹多个窗」）：
    // 本轮提醒周期内同一会话只触发一次 present（展示/续期）；后续同会话新消息只刷新内容 + 续期，
    // 不重开窗口、不重播动画。窗口收起后本轮结束，下一轮同会话可正常再弹（D14）。
    if (notifiedThisCycle.has(cid)) {
      if (isVisible()) { pushState(); resetHideTimer() }
      return
    }
    notifiedThisCycle.add(cid)
    addToStack(cid)

    // 响铃：同一会话在本栈内只响一次，不同会话各响一次（S1.2/S1.5）
    const willRing = !ringed.has(cid)
    if (willRing) {
      ringed.add(cid)
      const rp = ringtoneResolver.resolve('message', p.senderId)
      if (rp) send('nc-play', { path: rp })
    }

    console.log('[NC] Message:', cid, '| stack=', stack.length, '| count=', item.count, '| isDup=', isDup, '| ring=', willRing)

    // 展示：已可见 → 只刷新 + 续期；arming → 只刷新；idle → 开栈
    present(false)
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 权威未读同步：只校正内容，不开栈（I1）
  // ───────────────────────────────────────────────────────────────────────────
  function syncUnread(items) {
    const now = Date.now()
    const authIds = new Set()
    const grew = []                    // 本次同步里「未读增长」的会话（兜底提醒用）
    // 基线：进程启动后的第一次同步只记录各会话未读数，绝不弹窗（S5.5）。
    // 注意空列表也算有效基线 —— 它说明「此刻确实没有未读」，之后的 1 才是真新消息。
    const isBaseline = !syncBaselineDone
    let stackAdded = false

    ;(items || []).forEach((it) => {
      if (!it || !it.conversationId) return
      const c = (typeof it.count === 'number' && it.count > 0) ? it.count : 0
      if (c <= 0) return
      authIds.add(it.conversationId)
      // 未读增长判定：以前一份 unreadMap 里的 count 作为基准，而不是单独的「上次同步值」。
      // 理由：markRead（点提醒/已读）、sync 清理这两条「归零」路径都会删掉 unreadMap 项，
      // 基准随之回到 0 —— 若维护独立的上次值，点过提醒的会话下次 count 从 1 重新计数时
      // 会被误判为「没增长」而彻底静音（实测复现：点一次提醒后该会话再也不弹）。
      const prevItem = unreadMap.get(it.conversationId)
      const prevC = prevItem ? (prevItem.count || 0) : 0
      if (!isBaseline && c > prevC) grew.push(it.conversationId)
      const muted = !!it.muted
      const ex = unreadMap.get(it.conversationId)
      if (ex) {
        ex.count = c
        if (it.name) ex.name = it.name
        if (it.avatar) ex.avatar = it.avatar
        if (it.last) ex.last = it.last
        if (it.url) ex.url = it.url
        if (it.senderId) ex.senderId = it.senderId
        // ★ 2026-12-11 修复（用户报障「群消息弹窗发送人显示错误」）：
        //   senderNick / isGroup 必须**与 last 同步更新**。
        //   旧实现只更新 `last`，不更新 `senderNick` ⇒ 群聊里内容换成新发言人的话，
        //   昵称还停留在**上一次**那个人的名字 ⇒ **发送人与消息内容对不上**
        //   （用户报障子问题②原文：「弹窗提示的发送人错误，与消息匹配不到一起」）。
        //   注意 `senderNick` 可能是空串（单聊 / SDL 未带），故用 `!= null` 判定
        //   而不是 truthy —— 空串是有效值（表示"本条无发言人"），需要如实覆盖旧值。
        if (it.senderNick != null) ex.senderNick = it.senderNick
        if (it.isGroup != null) ex.isGroup = !!it.isGroup
        ex.muted = muted
        ex.syncedAt = now
      } else {
        unreadMap.set(it.conversationId, {
          conversationId: it.conversationId,
          name: it.name || '未知用户',
          avatar: it.avatar || '',
          last: it.last || '发来一条消息',
          count: c,
          time: now,
          pushedAt: 0,           // 非 pushMessage 产生 → 允许被下次 sync 清理
          syncedAt: now,
          url: it.url || '',
          senderId: it.senderId || '',
          // ★ 2026-12-11 修复（用户报障子问题①「第一条未读群消息不显示发送人」）：
          //   旧实现新建条目时**只写 senderId，不写 senderNick / isGroup** ⇒
          //   靠 SYNC_UNREAD 建立的首条群消息 senderNick 恒为空 ⇒
          //   渲染层 `var nick = it.isGroup ? it.senderNick : ''` 取到空串 ⇒ 不显示发言人；
          //   直到该会话再来一条走 pushMessage（会写这两个字段）才恢复。
          //   群消息的主要到达通道正是 SYNC_UNREAD（日志实证 632 条 isGroup:true 走此路径），
          //   所以"第一条不显示、第二条才显示"必然复现。
          senderNick: it.senderNick != null ? it.senderNick : '',
          isGroup: !!it.isGroup,
          muted,
        })
        // 只在「窗口已经在展示/即将展示」时补行（防 WS 丢包导致漏行）；
        // arming 期（150ms 首屏合并）也算即将展示，此时补行才能一次成型（S1.4）。
        // 窗口未展示时**绝不**因为 sync 而开栈 —— 否则历史未读会被反复弹出来（S5.5）。
        if ((phase === 'shown' || phase === 'arming') && !muted) {
          if (addToStack(it.conversationId)) stackAdded = true
        }
      }
    })

    // 已读/归零：从聚合与栈中移除。刚被 pushMessage 加入的保留一小段时间，避免竞态误删。
    for (const [cid, it] of unreadMap) {
      if (authIds.has(cid)) continue
      if (it.pushedAt && (now - it.pushedAt) < GRACE_MS) continue
      // 主窗口不在前台、且该会话正显示在提醒窗里：不要把「后台自动已读」当成真的读过而提前收起，
      // 让提醒按设定时长自然关闭（用户人不在屏幕前，提醒必须待够 5s，解决「闪一下就没」）。
      // 窗口在前台（用户正看着）时仍照常按已读收起。
      // 2026-11-03：判据同样纳入网页上报的 pageActive —— 网页已切走（false）时绝不能被"未读归零"收掉。
      const pageWatched = (activeConvPageActive !== false) && _isMainWindowActive.fn()
      if (phase === 'shown' && stack.includes(cid) && !pageWatched) continue
      unreadMap.delete(cid)
      removeFromStack(cid)
    }

    syncBaselineDone = true
    if (onUnreadChange) onUnreadChange(totalUnread())
    pushState()

    if (stackAdded) resetHideTimer()

    // ── 兜底：网页端只发了 SYNC、没发 SHOW_MESSAGE_NOTIFICATION 时补提醒 ──
    // 这不是假设：v6 SDK 下 layout.vue 曾用 deep watch 的 oldValue 做增量判断，
    // 而 deep watch 的新旧值同引用 → 比较恒 false → SHOW 一次都没发过，
    // 桌面端表现为「完全没有消息提示」。SYNC 的 unreadCount 增长是同一事实的另一路证据，
    // 这里用它兜底，桌面端就不再依赖网页端某一段逻辑是否正确。
    // 安全性：SHOW 已先到时该会话已在栈内（addToStack 返回 false）且已响过铃 → 不会重复。
    if (grew.length && !isBlockedByMode()) {
      for (let i = 0; i < grew.length; i++) {
        const cid = grew[i]
        const it = unreadMap.get(cid)
        if (!it || it.muted) continue
        if (isActiveConvInForeground(cid)) continue   // 用户正打开该会话且主窗口在前台 → 不弹（失焦/遮挡则仍弹）
        notifyFromSync(it)
      }
    }

    // 栈已空（都被读掉了）→ 收起（S2.8）
    if (!stack.length && !hasStickyAlert() && phase !== 'idle') closeStack('synced-empty')
  }

  // 由 SYNC 增长驱动的提醒：与 pushMessage 共用入栈/响铃/展示，但不改 unreadMap
  function notifyFromSync(it) {
    const cid = it.conversationId
    // 点提醒打开后短时间内，该会话的 SYNC 重开抑制（解决「打开后回弹」）；新消息 SHOW 不受影响
    if (focusedCooldown.has(cid)) {
      if (Date.now() < focusedCooldown.get(cid)) {
        console.log('[NC] Sync-fallback suppressed (recently focused conv):', cid)
        return
      }
      focusedCooldown.delete(cid)
    }
    // 本轮已提醒过的会话只刷新内容 + 续期，不重开 / 不重播动画
    if (notifiedThisCycle.has(cid)) {
      if (isVisible()) { pushState(); resetHideTimer() }
      return
    }
    const added = addToStack(cid)
    const willRing = !ringed.has(cid)
    if (!added && !willRing) {
      console.log('[NC] Sync-fallback skip (already notified):', cid)
      return
    }
    if (willRing) {
      ringed.add(cid)
      const rp = ringtoneResolver.resolve('message', it.senderId)
      if (rp) send('nc-play', { path: rp })
    }
    notifiedThisCycle.add(cid)
    console.log('[NC] Sync-fallback notify:', cid, '| added=', added, '| ring=', willRing, '| stack=', stack.length)
    present(false)
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 已读
  // ───────────────────────────────────────────────────────────────────────────
  // soft=true：来自网页端的「乐观已读」（MARK_READ / SYNC_UNREAD 归零）。
  // 若目标会话正在提醒窗里显示，则不拆窗、让它按设定时长待着；真实未读由下次 SYNC_UNREAD 校准（不丢消息）。
  // soft=false（默认）：用户主动行为（点提醒 / 工作台标已读），立即生效。
  function markRead(id, soft) {
    if (id === 'all' || id == null) {
      if (soft) {
        // 仅清掉「当前没在显示」的会话；正在显示的提醒按设定时长待着
        for (const cid of [...unreadMap.keys()]) {
          if (!stack.includes(cid)) unreadMap.delete(cid)
        }
        if (stack.length || hasStickyAlert()) { pushState(); if (onUnreadChange) onUnreadChange(totalUnread()); return }
      }
      unreadMap.clear()
      closeStack('read-all')
      if (onUnreadChange) onUnreadChange(totalUnread())
      return
    }
    // 软删除且正显示在提醒窗里：保留展示，等其自行关闭；真实未读由下次 SYNC_UNREAD 校准
    if (soft && stack.includes(id)) {
      console.log('[NC] Soft markRead ignored (still displayed):', id)
      return
    }
    unreadMap.delete(id)
    removeFromStack(id)
    if (!stack.length && !hasStickyAlert()) closeStack('read-one')
    else { pushState(); if (phase === 'shown') resetHideTimer() }
    if (onUnreadChange) onUnreadChange(totalUnread())
  }

  // 网页端上报当前正在查看的会话
  // 职责单一：只记录「用户正在看哪个会话」，用于抑制该会话的弹窗（activeConvId === cid 时不弹）。
  // 绝不在这里 markRead —— 已读是网页端的事（它判定用户真正读完才下发 MARK_READ）。
  // 旧逻辑一切换会话就对目标会话 markRead，正是「未读被自动已读、该会话再也不弹窗」这个 bug 的根因。
  function setActiveConversation(id, pageActive) {
    activeConvId = id || null
    if (typeof pageActive === 'boolean') activeConvPageActive = pageActive
    console.log('[NC] Active conversation:', activeConvId, '| pageActive=', activeConvPageActive)
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 系统通知（允许开窗：粘性提醒必须被看到，属 I1 的显式例外）
  // ───────────────────────────────────────────────────────────────────────────
  function pushSysAlert(alert) {
    if (!alert || !alert.id) return
    if (alert.type === 'offline') {
      const ex = sysAlerts.find((a) => a.type === 'offline')
      if (ex) { ex.time = Date.now(); pushState(); present(false); return }   // S4.6
    }
    sysAlerts.push(alert)
    pushState()
    present(false)
    if (alert.ringtonePath) send('nc-play', { path: alert.ringtonePath })
  }

  function dismissSysAlert(id) {
    const idx = sysAlerts.findIndex((a) => a.id === id)
    if (idx >= 0) sysAlerts.splice(idx, 1)
    pushState()
    if (hasStickyAlert()) return
    if (stack.length) resetHideTimer()
    else if (phase !== 'idle') closeStack('sys-cleared')
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 审批 / 联系人 / 设置
  // ───────────────────────────────────────────────────────────────────────────
  function syncApprovals(items) {
    approvals.length = 0
    ;(items || []).forEach((it) => {
      if (!it || !it.id) return
      approvals.push({
        id: String(it.id),
        title: String(it.title || '审批事项'),
        applicant: String(it.applicant || ''),
        time: it.time || Date.now(),
        status: String(it.status || 'pending'),
        url: String(it.url || ''),
      })
    })
    approvals.sort((a, b) => (b.time || 0) - (a.time || 0))
    return approvals.slice()
  }

  function syncContacts(list) { settingsStore.saveContacts(list) }

  // 设置变更：只推状态（不重开/重置计时，避免改设置把窗口时长莫名拉长）
  function notifySettingsChanged() { pushState() }

  // ───────────────────────────────────────────────────────────────────────────
  // 点击提醒
  // ───────────────────────────────────────────────────────────────────────────
  function focusConversation(data) {
    const d = data || {}
    const convId = d.conversationId || ''
    console.log('[NC] focusConversation cid=', JSON.stringify(convId), 'hasApp=', _hasAppClient.fn())
    if (_hasAppClient.fn() && (convId || d.url)) {
      _focusMainWindow.fn(d.url || '', convId)
      _sendToAppClient.fn({ type: 'FOCUS_CONVERSATION', conversationId: convId, url: d.url || '' })
    }
    // 点了就算已读：即使网页端跳转失败，也不会在弹窗里反复出现；
    // 网页端下一次 SYNC_UNREAD 会以真实未读数把它带回来（不丢消息）。
    // 注意：只有拿到明确的会话 id 才动数据 —— 旧写法 `convId || 'all'` 在 cid 为空时
    // 会把整个列表清空（误伤其它会话），以用户体验为重改成保守策略（D12）。
    // 点提醒即视为「正在看这个会话」：同步记到 activeConvId，使随后网页 SYNC_UNREAD
    // （仍认为该会话未读）在 notifyFromSync 的 grew 守卫里被抑制，不再「回弹」；
    // 另加短时 focusedCooldown 兜住 SYNC 竞态。离开会话由网页 ACTIVE_CONVERSATION 覆盖。
    // 注意：仅作用于「点提醒」这一路；网页端直接 markRead（如 D14）不在此列，仍会按新消息重弹。
    if (convId) {
      activeConvId = convId
      focusedCooldown.set(convId, Date.now() + DISMISS_COOLDOWN_MS)
      markRead(convId)
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 诊断 API（保持与旧版签名一致）
  // ───────────────────────────────────────────────────────────────────────────
  function fileUrlToPath(u) {
    if (!u || u.indexOf('file://') !== 0) return u
    let p = u.replace('file://', '')
    if (p[0] === '/') p = p.slice(1)
    return decodeURIComponent(p)
  }

  function getWindowState() {
    if (!win || win.isDestroyed()) return { exists: false, visible: false, onScreen: false, bounds: null, phase }
    const b = win.getBounds()
    const visible = win.isVisible()
    const onScreen = screen.getAllDisplays().some((d) => {
      const wa = d.workArea
      return b.x < wa.x + wa.width && b.x + b.width > wa.x &&
             b.y < wa.y + wa.height && b.y + b.height > wa.y
    })
    return { exists: true, visible, onScreen, bounds: { x: b.x, y: b.y, width: b.width, height: b.height }, phase }
  }

  function previewRingtone(callType, callerId, silent) {
    const rp = ringtoneResolver.resolve(callType, callerId)
    let exists = false
    if (rp) { try { exists = fs.existsSync(fileUrlToPath(rp)) } catch (e) { exists = false } }
    if (rp && !silent) send('nc-play', { path: rp })
    const st = settingsStore.getMerged()
    const muted = st.notifyMode === 'dnd' || !st.ringtoneEnabled || st.notifyMode === 'silent' ||
                  (callType === 'message' && st.notifyMode === 'blockChat')
    return { path: rp, exists, muted }
  }

  function pushTest() {
    pushMessage({
      conversationId: '__diag__',
      senderId: '__diag__',
      senderName: '诊断测试',
      content: '这是一条测试通知，用于验证弹窗是否可见。',
      url: '',
    })
  }

  function hideWindow() {
    clearTimers()
    pendingShow = false
    notifiedThisCycle.clear()
    if (isVisible()) win.hide()
    stack.length = 0
    ringed.clear()
    phase = 'idle'
  }

  function diagFocusTest(data) {
    const sent = [], opened = [], focused = [], appSent = []
    const origB = _broadcast.fn, origO = _openExternal.fn, origF = _focusMainWindow.fn, origA = _sendToAppClient.fn
    _broadcast.fn = (m) => { sent.push(m) }
    _openExternal.fn = (u) => { opened.push(u) }
    _focusMainWindow.fn = () => { focused.push(true) }
    _sendToAppClient.fn = (m) => { appSent.push(m) }
    try { focusConversation(data || {}) } finally {
      _broadcast.fn = origB
      _openExternal.fn = origO
      _focusMainWindow.fn = origF
      _sendToAppClient.fn = origA
    }
    return {
      webConnected: !!(isWebConnected && isWebConnected()),
      appConnected: _hasAppClient.fn(),
      sent, opened, focused, appSent,
      action: appSent.length ? 'appFocus' : (focused.length ? 'appFocus' : (sent.length ? 'broadcast' : (opened.length ? 'external' : 'none'))),
    }
  }

  function diagSysAlertTest() {
    pushSysAlert({ id: '__diag_offline__', type: 'offline', sticky: true, data: {} })
    pushSysAlert({ id: '__diag_kick__', type: 'kick', sticky: true, data: {} })
    const pushed = sysAlerts.slice().map((a) => a.type)
    const stickyAfterPush = hasStickyAlert()
    const winVisibleWhileSticky = isVisible()
    const ncCloseSuppressed = hasStickyAlert()
    dismissSysAlert('__diag_offline__')
    const afterDismissOne = sysAlerts.slice().map((a) => a.type)
    dismissSysAlert('__diag_kick__')
    const afterDismissAll = sysAlerts.slice().map((a) => a.type)
    try { hideWindow() } catch (e) {}
    return { pushed, stickyAfterPush, winVisibleWhileSticky, ncCloseSuppressed, afterDismissOne, afterDismissAll }
  }

  function diagSysAlertSimulate() {
    pushSysAlert({ id: '__diag_offline__', type: 'offline', sticky: true, data: {} })
    pushSysAlert({ id: '__diag_kick__', type: 'kick', sticky: true, data: {} })
    return { pushed: sysAlerts.slice().map((a) => a.type), sticky: hasStickyAlert(), visible: isVisible() }
  }

  function diagSysAlertClear() {
    dismissSysAlert('__diag_offline__')
    dismissSysAlert('__diag_kick__')
    return { remaining: sysAlerts.slice().map((a) => a.type) }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // IPC（渲染进程 → 主进程）
  // ───────────────────────────────────────────────────────────────────────────
  ipcMain.on('nc-open-conversation', (e, d) => focusConversation(d))
  ipcMain.on('nc-mark-read', (e, id) => markRead(id))
  ipcMain.on('nc-dismiss-sysalert', (e, id) => dismissSysAlert(id))
  ipcMain.on('nc-close', (e, force) => {
    if (hasStickyAlert() && !force) return   // S4.3
    closeStack('user', !!force)
  })
  ipcMain.on('nc-resize', (e, h) => {
    applyHeight(h)
    if (pendingShow) actuallyShow()          // 高度已定，立刻以最终高度出现（S3.1）
  })
  ipcMain.on('nc-reconnect', () => {
    if (broadcast) broadcast({ type: 'RECONNECT_REQUEST' })
  })

  return {
    preCreate, pushMessage, markRead, pushSysAlert, dismissSysAlert,
    syncUnread, syncContacts, syncApprovals, notifySettingsChanged,
    showWindow: () => { allowEmptyShow = true; present(true) },
    setActiveConversation,
    getSysAlerts: () => sysAlerts.slice(),
    getUnread: () => [...unreadMap.values()],
    getApprovals: () => approvals.slice(),
    // 诊断
    getWindowState, previewRingtone, pushTest, hideWindow,
    diagFocusTest, diagSysAlertTest, diagSysAlertSimulate, diagSysAlertClear,
  }
}

module.exports = { createNotificationCenter, NC_W: W, NC_MIN_H: MIN_H, NC_MAX_H: MAX_H }
