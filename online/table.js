/* 德州扑克 · 联机版牌桌
   房主权威：房主浏览器里跑 HoldemTable，通过 Supabase broadcast 分发状态
   频道：game:{房间码} 公共状态 + 动作上行；game:{房间码}:{座位号} 只发该座位的手牌
   外观与单机版同一套：绿毡椭圆桌 / 座位环绕 / 金边庄家圆盘 / 牌面 SVG */
(function () {
  'use strict';

  var P = window.Poker, AI = window.AI;
  if (!P || !AI) { console.error('[table] 引擎没加载'); return; }

  var T = {
    active: false, role: 'guest', code: null,
    mySeatNo: 0, myIdx: -1,
    table: null, running: false,
    waiters: {}, seatCh: {}, pub: null, seatSub: null,
    snap: null, map: [], snapMe: -1,
    runsResolve: null, runsTimer: null,
    nego: null, runTick: null,
    equity: null, eqKey: '',
    bust: false, refilling: false,
    preHand: false,       // 处于下一局开始前的补注等待阶段（看完底牌、尚未发新一手）
    /* v0.11 新增 */
    skipSeats: {},        // 主动离桌、但从牌局里还没摘掉的座位
    topupHand: -1,        // 已经处理过补筹码弹窗的手数，避免每帧重复弹
    autoTopupHand: -1,    // 已自动补过的手数（桌面 1~1999 时局间自动补满）
    autoFailHand: -1,     // 自动补注失败（仓库不足）的手数，用于提示
    pendingTopup: {},     // 房主侧：筹码为 0、正在等本人确认补注的座位号 → {name,since}
    clockTick: null,
    topping: false,
    /* v0.12 新增 */
    runView: -1,          // 发多次时正在播第几条线（-1 = 没在播）
    /* v0.15 新增：轮到自己时的读秒 */
    turnSeat: -1,         // 正在等谁行动（-1 = 没人在等）
    turnStart: 0,         // 这一手开始等的时刻
    turnMs: 22000,        // 和 waitAction 的超时保持一致
    countShown: -1,       // 上一次画出来的秒数，用来判断「减一秒」
    countTick: null,
    /* v0.18 新增：连续超时踢人 + 自己点离开 */
    timeouts: {},         // 座位号 → 连续超时次数
    kickSeats: {},        // 待踢出的座位号（手牌结束那一刻统一执行）
    confirmLeave: false,  // 「离开房间」确认框是否打开
    achvSeen: {}          // 全桌成就广播去重：handNo_seatNo_id
  };

  var BUYIN = 2000;       // 一桌带入额，也是每局开始前要补到的目标

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function $(id) { return document.getElementById(id); }
  function money(n) { return (n || 0).toLocaleString('en-US'); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function toast(m) { if (window.Lobby && Lobby.toast) Lobby.toast(m); }
  function sb() { return window.Lobby.sb(); }
  // 顶部时间：只到分，例如 14:07
  function nowHM() {
    var d = new Date();
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  function loadCss() {
    if (document.getElementById('pk-css')) return;
    var l = document.createElement('link');
    l.id = 'pk-css'; l.rel = 'stylesheet'; l.href = 'table.css?v=29';
    document.head.appendChild(l);
  }

  /* ---------------- 牌面 ---------------- */
  var SUIT_SVG = {
    s: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 1.6C12 1.6 21.2 11.2 21.2 15.1C21.2 18 19.1 20 16.6 20C14.4 20 12.9 18.6 12.4 17.5L14.9 22.2H9.1L11.6 17.5C11.1 18.6 9.6 20 7.4 20C4.9 20 2.8 18 2.8 15.1C2.8 11.2 12 1.6 12 1.6Z"/></svg>',
    c: '<svg viewBox="0 0 24 24"><circle fill="currentColor" cx="12" cy="6.6" r="4.4"/><circle fill="currentColor" cx="5.6" cy="13.8" r="4.4"/><circle fill="currentColor" cx="18.4" cy="13.8" r="4.4"/><path fill="currentColor" d="M9.5 15.6H14.5L17 22.4H7Z"/></svg>',
    h: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 21.8C12 21.8 2.6 15.1 2.6 8.8C2.6 5.1 5.5 2.7 8.6 2.7C10.5 2.7 11.5 3.8 12 4.8C12.5 3.8 13.5 2.7 15.4 2.7C18.5 2.7 21.4 5.1 21.4 8.8C21.4 15.1 12 21.8 12 21.8Z"/></svg>',
    d: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 2.2L21.5 12L12 21.8L2.5 12Z"/></svg>'
  };

  function pcard(c, up, extra) {
    if (!c) return '<div class="pcard slot"></div>';
    if (!up) return '<div class="pcard back"></div>';
    var red = (c.s === 'h' || c.s === 'd');
    return '<div class="pcard ' + (red ? 'red ' : '') + (extra || '') + '">' +
      '<span class="rank">' + (P.RANK_SYM[c.r] || c.r) + '</span>' +
      '<span class="pip">' + (SUIT_SVG[c.s] || '') + '</span></div>';
  }

  // 全下摊牌过程中，落后玩家头像上方的「反超牌」气泡：一张点数/花色牌代表一种出路
  // playIn=true 时播一次入场动画；同一手后续刷新重建传 false，避免反复闪烁
  function outsBubble(chips, playIn) {
    if (!chips || !chips.length) return '';
    var parts = chips.map(function (x) {
      if (x.suit) {
        var red = (x.suit === 'h' || x.suit === 'd');
        return '<i class="ob-card suit' + (red ? ' red' : '') + '">' + (SUIT_SVG[x.suit] || '') + '</i>';
      }
      return '<i class="ob-card">' + (P.RANK_SYM[x.rank] || x.rank) + '</i>';
    }).join('');
    return '<div class="outs-bubble' + (playIn ? '' : ' static') + '">' + parts + '</div>';
  }

  /* ---------------- 座位坐标（自己永远在正下方） ---------------- */
  var RINGS = {
    2: [[50, 87], [50, 10]],
    3: [[50, 87], [15, 22], [85, 22]],
    4: [[50, 87], [9, 60], [50, 10], [91, 60]],
    5: [[50, 87], [10, 68], [28, 10], [72, 10], [90, 68]],
    6: [[50, 87], [10, 74], [17, 24], [50, 10], [83, 24], [90, 74]]
  };
  function seatPos(i, n, me) {
    var ring = RINGS[n] || RINGS[6];
    var k = (me >= 0) ? ((i - me + n) % n) : (i % n);
    var p = ring[k % ring.length];
    return { x: p[0], y: p[1] };
  }

  /* ---------------- 最大牌型高亮 ---------------- */
  function combos5(cards) {
    var out = [], n = cards.length;
    for (var a = 0; a < n - 4; a++) for (var b = a + 1; b < n - 3; b++)
      for (var c = b + 1; c < n - 2; c++) for (var d = c + 1; d < n - 1; d++)
        for (var e = d + 1; e < n; e++) out.push([cards[a], cards[b], cards[c], cards[d], cards[e]]);
    return out;
  }
  function bestFive(cards) {
    if (!cards || cards.length < 5) return null;
    var best = null, bestHand = null;
    combos5(cards).forEach(function (five) {
      var h = P.eval7(five);
      if (!bestHand || P.cmpHand(h, bestHand) > 0) { bestHand = h; best = five; }
    });
    return best;
  }

  /* ---------------- 频道 ---------------- */
  async function openChannels() {
    closeChannels();
    var code = T.code;
    T.pub = sb().channel('game:' + code, { config: { broadcast: { self: true } } });
    T.pub.on('broadcast', { event: 'state' }, function (m) { onState(m.payload); });
    T.pub.on('broadcast', { event: 'action' }, function (m) { onRemoteAction(m.payload); });
    T.pub.on('broadcast', { event: 'runpick' }, function (m) { onRemoteRunPick(m.payload); });
    T.pub.on('broadcast', { event: 'runvote' }, function (m) { onRemoteRunVote(m.payload); });
    T.pub.on('broadcast', { event: 'refill' }, function (m) { onRemoteRefill(m.payload); });
    T.pub.on('broadcast', { event: 'leaveT' }, function (m) { onRemoteLeave(m.payload); });
    T.pub.on('broadcast', { event: 'closed' }, function () { onClosed(); });
    T.pub.on('broadcast', { event: 'kicked' }, function (m) { onKicked(m.payload); });
    T.pub.on('broadcast', { event: 'autoout' }, function (m) { onAutoOut(m.payload); });
    T.pub.on('broadcast', { event: 'achv' }, function (m) { onRemoteAchv(m.payload); });
    await T.pub.subscribe();

    if (T.mySeatNo) {
      T.seatSub = sb().channel('game:' + code + ':' + T.mySeatNo, { config: { broadcast: { self: false } } });
      T.seatSub.on('broadcast', { event: 'priv' }, function (m) { onPriv(m.payload); });
      await T.seatSub.subscribe();
    }
  }
  function closeChannels() {
    if (T.pub) { try { sb().removeChannel(T.pub); } catch (e) {} T.pub = null; }
    if (T.seatSub) { try { sb().removeChannel(T.seatSub); } catch (e) {} T.seatSub = null; }
    Object.keys(T.seatCh).forEach(function (k) { try { sb().removeChannel(T.seatCh[k]); } catch (e) {} });
    T.seatCh = {};
  }

  /* ---------------- host ---------------- */
  async function hostStart(opts) {
    var lobby = window.Lobby;
    var rows = lobby.getSeats().slice().sort(function (a, b) { return a.seat_no - b.seat_no; });
    if (rows.length < 2) { toast('至少两个人（含 AI）才能开局'); return; }
    var alive = rows.filter(function (s) { return s.chips > 0; });
    if (alive.length < 2) { toast('有座位筹码为 0，先从仓库补满再开局'); return; }

    T.role = 'host';
    T.code = lobby.getRoom();
    T.map = alive.map(function (s) { return s.seat_no; });
    var myProfileId = lobby.getProfile().id;
    T.mySeatNo = (alive.filter(function (s) { return s.profile_id === myProfileId; })[0] || {}).seat_no || 0;
    T.myIdx = T.map.indexOf(T.mySeatNo);

    loadCss();
    await openChannels();
    for (var i = 0; i < alive.length; i++) {
      var sNo = alive[i].seat_no;
      if (!alive[i].is_ai) {
        var ch = sb().channel('game:' + T.code + ':' + sNo, { config: { broadcast: { self: false } } });
        await ch.subscribe();
        T.seatCh[sNo] = ch;
      }
    }

    // 盲注翻倍开关来自房间配置（开局前可改，开局后锁定）；缺省视为开启。
    var startMeta = (window.Lobby && window.Lobby.getRoomState) ? window.Lobby.getRoomState() : null;
    var blindDoubleOn = !(startMeta && startMeta.blindDouble === false);
    T.table = new P.HoldemTable({
      sb: 10, bb: 20, startStack: 2000, blindDouble: blindDoubleOn,
      safeChance: (opts && opts.safeChance !== undefined) ? opts.safeChance : undefined,
      forceSafe: !!(opts && opts.forceSafe),
      seats: alive.map(function (s) {
        return { name: s.nickname || ('座位' + s.seat_no), isHuman: !s.is_ai, chips: Math.max(0, s.chips) };
      })
    });
    // 全下后不走引擎的「座位 0 是不是人」判断，统一交给协商流程
    T.table.onRunout = function () { return true; };
    // 异常中断（刷新/掉线/杀进程）后房主重新开局：若上次是未正常结束的对局，
    // 接续手数与盲注级别；中断时正在打的这一手无法还原，从下一手开始计。
    T.resumedFromHand = 0;
    try {
      var prevMeta = (window.Lobby && window.Lobby.getRoomState) ? window.Lobby.getRoomState() : null;
      if (prevMeta && Number(prevMeta.handNo) > 0 && prevMeta.reset !== true) {
        T.table.handNo = Number(prevMeta.handNo);
        T.resumedFromHand = Number(prevMeta.handNo);
        T.table.log('已从第 ' + (Number(prevMeta.handNo) + 1) + ' 手接续，中断的一手不计', 'muted');
      }
    } catch (e) {}
    // 天赋：引擎每手发完底牌会回调这里，按每个座位自己的天赋参数决定要不要换牌
    T.skipSeats = {};
    T.timeouts = {};
    T.kickSeats = {};
    T.topupHand = -1;
    T.autoTopupHand = -1;
    T.autoFailHand = -1;
    T.pendingTopup = {};
    T.table.log('牌局开始', 'hand');

    T.active = true; T.running = true;
    render();
    if (T.resumedFromHand > 0) toast('已接续到第 ' + (T.resumedFromHand + 1) + ' 手，盲注保持不变');
    hostLoop();
  }

  async function hostLoop() {
    var t = T.table;
    var idle = 0;
    while (T.running) {
      try {
        if (!t.hand || t.hand.ended) {
          await sleep(t.handNo === 0 ? 500 : 2000);
          if (!T.running) break;
          // 有人在外面观战等位、这桌有 AI 或空位：这一局开始前把他换上来
          await handleKicks();   // 连续两次超时的人：请出房间（房主被请出则只摘座位，牌局继续）
          if (!T.running) break;
          await adoptSeated();   // 座位表里已经是真人、牌桌里还没他（含刚 take_seat 的观战者）
          if (!T.running) break;
          await trySeatSwap();   // 还有人满桌观战：腾一把椅子（空位优先，其次 AI）出来给他坐
          if (!T.running) break;
          dropGhosts();          // 人自己离房、座位表已经没了的座位，从牌桌上摘掉
          if (T.table && T.table.seats.length < 2) {
            T.table.log('桌上不足两人，牌局结束', 'muted');
            pushAll();
            await sleep(900);
            await hostStop();
            break;
          }
          // 每局开始前：1~1999 自动从仓库补满（短等广播）；0 筹码弹窗等本人确认，桌面显示“补注中”
          T.preHand = true;
          await waitBeforeHand();
          T.preHand = false;
          if (!T.running) break;
          t.startHand();
          // 已经主动离桌的人，这一手直接算弃牌，不再占行动位
          applySkips();
          pushAll();
          await sleep(420);
          idle = 0;
          continue;
        }
        var h = t.hand;

        // 全下后协商发牌次数（先全下的人选，其他人投票）
        if (h.awaitRunChoice) {
          pushAll();
          var n = await negotiateRuns(h);
          if (!T.running) break;
          try { h.runOutTimes(n); } catch (e) { console.warn('[table] runout', e); }
          // 发多次：一条线一条线地推，让前端逐次播发牌动画
          await playRunouts(h);
          if (!T.running) break;
          pushAll();
          await sleep(700);
          idle = 0;
          continue;
        }

        var idx = h.nextToAct;
        if (idx < 0 || idx >= t.seats.length) {
          idle++;
          if (idle > 25) {
            idle = 0;
            try { h.runOutTimes(1); } catch (e) { h.ended = true; }
            pushAll();
          } else {
            await sleep(200);
          }
          continue;
        }
        idle = 0;

        var seat = t.seats[idx];
        if (seat.isHuman) {
          var act = await waitAction(idx);
          if (!T.running) break;
          try { h.act(idx, act); } catch (e) { console.warn('[table] act', e); }
          pushAll();
          await sleep(200);
        } else {
          await sleep(400 + Math.random() * 800);
          if (!T.running) break;
          var a = null;
          try { a = AI.decide(t, h, idx, {}); } catch (e) { a = null; }
          if (!a) { var L0 = h.legalActions(idx); a = (L0 && L0.canCheck) ? { type: 'check' } : { type: 'fold' }; }
          try { h.act(idx, a); } catch (e) { console.warn('[table] ai act', e); }
          pushAll();
          await sleep(200);
        }
      } catch (e) {
        console.error('[table] loop error', e);
        await sleep(800);
      }
    }
  }

  function waitAction(idx) {
    return new Promise(function (resolve) {
      T.turnSeat = idx; T.turnStart = Date.now(); T.countShown = -1;
      var timer = setTimeout(function () {
        delete T.waiters[idx];
        if (T.turnSeat === idx) { T.turnSeat = -1; T.turnStart = 0; }
        // 连续两次超时 → 这个人算掉线，这一手结束就把他请出房间
        var no = T.map[idx];
        if (no) {
          T.timeouts[no] = (T.timeouts[no] || 0) + 1;
          if (T.timeouts[no] >= 2) {
            T.kickSeats[no] = true;
            // 座位表、请人出房都得由房主做：把自己的超时次数报给他
            if (T.role !== 'host' && T.pub) T.pub.send({ type: 'broadcast', event: 'autoout', payload: { seatNo: no, n: T.timeouts[no] } });
          }
        }
        var L = T.table && T.table.hand ? T.table.hand.legalActions(idx) : null;
        resolve(L && L.canCheck ? { type: 'check' } : { type: 'fold' });
        toast(T.timeouts[no] >= 2 ? '连续两次超时，本手结束就请你出房间' : ('超时自动' + (L && L.canCheck ? '过牌' : '弃牌')));
      }, T.turnMs);
      T.waiters[idx] = { resolve: resolve, timer: timer };
      pushAll();
    });
  }

  function submitAction(tableIdx, action) {
    var w = T.waiters[tableIdx];
    if (!w) return false;
    clearTimeout(w.timer);
    delete T.waiters[tableIdx];
    var no = T.map[tableIdx];
    if (no) T.timeouts[no] = 0;              // 手动操作了，超时计数清零
    if (T.turnSeat === tableIdx) { T.turnSeat = -1; T.turnStart = 0; }
    w.resolve(action);
    return true;
  }

  /* ---------- 真人补位：空位 / AI 让给真人 ----------
     一局开始前做两件事：
     ① adoptSeated：座位表里已经是真人、牌桌里还没有他（含刚 take_seat 进来的观战者）→ 直接换上桌；
        座位号已经在牌桌上（原来是 AI）就顶掉那个 AI，牌桌上根本没有这个号就往后加一格。
     ② trySeatSwap：还有人在外面喊位（满桌观战）→ 腾一张椅子出来（优先空位，其次 AI），
        喊他 take_seat，等座位表里出现后交给 ① 处理。 */
  function seatObj(row) {
    return {
      index: 0,
      name: row.nickname || ('座位' + row.seat_no),
      isHuman: true,
      chips: Math.max(0, Number(row.chips) || 0),
      personality: null,
      hands: 0, wins: 0, net: 0, lastPersonalityId: null
    };
  }

  async function installSeat(row) {
    var no = row.seat_no;
    var ti = T.map.indexOf(no);
    var s = seatObj(row);
    if (ti >= 0) {
      if (T.table.seats[ti] && T.table.seats[ti].isHuman) return false;   // 已经在桌上
      s.index = ti;
      T.table.seats[ti] = s;
    } else {
      if (T.table.seats.length >= 6) return false;
      s.index = T.table.seats.length;
      T.table.seats.push(s);
      T.map.push(no);
    }
    delete T.skipSeats[no];
    if (!T.seatCh[no]) {
      try {
        var ch = sb().channel('game:' + T.code + ':' + no, { config: { broadcast: { self: false } } });
        await ch.subscribe();
        T.seatCh[no] = ch;
      } catch (e) {}
    }
    T.table.log(s.name + ' 坐上 ' + no + ' 号位' + (ti >= 0 ? '（顶替 AI）' : ''), 'hand');
    pushAll();
    return true;
  }

  async function adoptSeated() {
    var lobby = window.Lobby;
    if (!lobby || !lobby.getSeats) return 0;
    var rows = (lobby.getSeats() || []).slice();
    var n = 0;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!r || r.is_ai) continue;
      var ti = T.map.indexOf(r.seat_no);
      if (ti >= 0 && T.table.seats[ti] && T.table.seats[ti].isHuman) continue;
      if (await installSeat(r)) n++;
    }
    return n;
  }

  async function trySeatSwap() {
    var lobby = window.Lobby;
    if (!lobby || !lobby.takeSpectator) return false;
    var want = null;
    try { want = lobby.takeSpectator(); } catch (e) { want = null; }
    if (!want) return false;

    var rows = (lobby.getSeats() || []).slice();
    var has = {};
    rows.forEach(function (s) { has[s.seat_no] = s; });

    var target = 0, aiRow = null;
    // ① 牌桌里本来有、现在空出来了
    for (var k = 0; k < T.map.length; k++) if (!has[T.map[k]]) { target = T.map[k]; break; }
    // ② 牌桌里根本没有的空位
    if (!target) {
      for (var n2 = 1; n2 <= 6; n2++) if (T.map.indexOf(n2) < 0 && !has[n2]) { target = n2; break; }
    }
    // ③ 把 AI 换下去（挑座位号最大的那个）
    if (!target) {
      aiRow = rows.filter(function (s) { return s.is_ai; })
        .sort(function (a, b) { return b.seat_no - a.seat_no; })[0] || null;
      if (!aiRow) { lobby.pushBackSpectator(want); return false; }
      target = aiRow.seat_no;
    }

    var backupAi = null;
    if (aiRow) {
      var cur = T.map.indexOf(target) >= 0 ? T.table.seats[T.map.indexOf(target)] : null;
      backupAi = { room_code: T.code, seat_no: aiRow.seat_no, nickname: aiRow.nickname, is_host: false, is_ai: true, chips: Math.max(0, cur ? cur.chips : 0), online: true };
      var del = await sb().from('seats').delete().eq('room_code', T.code).eq('seat_no', aiRow.seat_no);
      if (del.error) { lobby.pushBackSpectator(want); return false; }
    }

    // 喊人：走房间频道（观战的人监听的是 room-xxx，不是 game-xxx）
    if (lobby.announceSeatFree) lobby.announceSeatFree(target);
    else if (T.pub) T.pub.send({ type: 'broadcast', event: 'seatFree', payload: { seat_no: target } });

    // 等观战的人自己坐进座位表，最多 3 秒
    var got = false;
    for (var i = 0; i < 15; i++) {
      await sleep(200);
      if (!T.running) break;
      try {
        var r = await sb().from('seats').select('seat_no,nickname,is_ai,chips,profile_id')
          .eq('room_code', T.code).eq('seat_no', target).maybeSingle();
        if (r.data && !r.data.is_ai && r.data.profile_id === want.profile_id) { got = true; break; }
      } catch (e) {}
    }
    if (!got) {
      if (backupAi) { try { await sb().from('seats').insert(backupAi); } catch (e) {} }
      lobby.pushBackSpectator(want);
      return false;
    }
    // 交给 adoptSeated 统一上桌（这一轮顺手把别的已入座真人也认领掉）
    await adoptSeated();
    return true;
  }

  /* 观战的人补位成功后，把自己从「没座位」切成「有座位」 */
  function refreshMe() {
    var lobby = window.Lobby;
    if (!lobby || !lobby.mySeatNo) return;
    var no = lobby.mySeatNo();
    if (!no) return;
    T.mySeatNo = no;
    T.myIdx = (T.map || []).indexOf(no);
    if (!T.seatSub && T.code) {
      T.seatSub = sb().channel('game:' + T.code + ':' + no, { config: { broadcast: { self: false } } });
      T.seatSub.on('broadcast', { event: 'priv' }, function (m) { onPriv(m.payload); });
      T.seatSub.subscribe();
    }
    render();
  }

  /* ---------- 全下发牌次数：先全下者提案 + 其他人投票 ---------- */
  function aiPickRuns() { return Math.random() < 0.62 ? 1 : 2; }

  function waitNegoPick(ms) {
    return new Promise(function (resolve) {
      var ng = T.nego;
      if (!ng) { resolve(aiPickRuns()); return; }
      var done = false;
      ng.pickResolve = function (v) {
        if (done) return;
        done = true; clearTimeout(ng.timer); ng.timer = null; ng.pickResolve = null;
        resolve(v);
      };
      ng.timer = setTimeout(function () {
        if (done) return;
        done = true; ng.pickResolve = null;
        resolve(aiPickRuns());
      }, ms);
      pushAll();
    });
  }

  function waitNegoVotes(ms) {
    return new Promise(function (resolve) {
      var ng = T.nego;
      if (!ng) { resolve({ agree: 0, total: 0 }); return; }
      var done = false;
      function tally() {
        var agree = 0;
        ng.voters.forEach(function (s) { if (ng.votes[s] === true) agree++; });
        return { agree: agree, total: ng.voters.length };
      }
      function fin() {
        if (done) return;
        done = true; clearTimeout(ng.timer); ng.timer = null;
        ng.voteResolve = null; ng.checkVotes = null;
        resolve(tally());
      }
      function tryFinish() {
        if (ng.voters.every(function (s) { return Object.prototype.hasOwnProperty.call(ng.votes, s); })) fin();
      }
      ng.voteResolve = fin; ng.checkVotes = tryFinish;
      ng.timer = setTimeout(fin, ms);
      ng.voters.forEach(function (s) {
        var seat = T.table.seats[s];
        if (seat && !seat.isHuman) {
          setTimeout(function () {
            if (T.nego !== ng || ng.phase !== 'vote') return;
            if (Object.prototype.hasOwnProperty.call(ng.votes, s)) return;
            // AI 立场与自身偏好一致：提案次数等于自己偏好才同意，避免嘴上反对、稍后又选同一套
            var pref = (ng.aiPref && ng.aiPref[s]) || 1;
            ng.votes[s] = (pref === ng.n);
            pushAll();
            tryFinish();
          }, 700 + Math.random() * 900);
        }
      });
      pushAll();
    });
  }

  function castVote(ti, agree) {
    var ng = T.nego;
    if (!ng || ng.phase !== 'vote') return;
    if (ng.voters.indexOf(ti) < 0) return;
    if (Object.prototype.hasOwnProperty.call(ng.votes, ti)) return;
    ng.votes[ti] = !!agree;
    pushAll();
    if (ng.checkVotes) ng.checkVotes();
  }

  function onRemoteRunPick(payload) {
    if (T.role !== 'host' || !T.nego || !payload) return;
    var ti = T.map.indexOf(payload.seatNo);
    if (ti < 0 || ti !== T.nego.proposer || T.nego.phase !== 'propose') return;
    if (T.nego.pickResolve) T.nego.pickResolve(Math.max(1, Math.min(3, payload.n | 0)));
  }
  function onRemoteRunVote(payload) {
    if (T.role !== 'host' || !T.nego || !payload) return;
    var ti = T.map.indexOf(payload.seatNo);
    if (ti < 0) return;
    castVote(ti, payload.agree);
  }

  /* ---------- 破产补筹码：桌面输光后由自己决定从线上仓库重新买入 ---------- */
  function myChipsNow() {
    if (T.snap && T.snap.me >= 0 && T.snap.seats[T.snap.me]) return T.snap.seats[T.snap.me].chips;
    if (T.role === 'host' && T.table && T.myIdx >= 0 && T.table.seats[T.myIdx]) return T.table.seats[T.myIdx].chips;
    return 0;
  }

  async function refillMe() {
    if (!window.Lobby || !window.Lobby.topUp) { toast('暂时不能补筹码，刷新页面试试'); return; }
    if (T.refilling) return;
    T.refilling = true;
    var added = 0;
    try { added = await window.Lobby.topUp(myChipsNow()); } catch (e) { added = 0; }
    T.refilling = false;
    if (!added || added <= 0) return;
    T.bust = false;
    if (T.role === 'host' && T.table && T.myIdx >= 0 && T.table.seats[T.myIdx]) {
      T.table.seats[T.myIdx].chips += added;
      delete T.skipSeats[T.mySeatNo];
      delete T.pendingTopup[T.mySeatNo];
      T.table.log('你从线上仓库补入 ' + added + ' 筹码', 'muted');
      pushAll();
    } else if (T.pub) {
      T.pub.send({ type: 'broadcast', event: 'refill', payload: { seatNo: T.mySeatNo, amount: added } });
    }
  }

  function onRemoteRefill(p) {
    if (T.role !== 'host' || !p || !T.table) return;
    var ti = T.map.indexOf(p.seatNo);
    if (ti < 0 || !T.table.seats[ti]) return;
    var amt = Math.max(0, Math.min(2000, Number(p.amount) || 0));
    if (!amt) return;
    T.table.seats[ti].chips += amt;
    delete T.skipSeats[p.seatNo];
    delete T.pendingTopup[p.seatNo];
    T.table.log(T.table.seats[ti].name + ' 从线上仓库补入 ' + amt + ' 筹码', 'muted');
    pushAll();
  }

  /* ---------- 每局开始前：1~1999 自动补满；0 筹码等本人弹窗确认 ---------- */
  function zeroSeats() {
    var out = [];
    var t = T.table;
    if (!t) return out;
    for (var i = 0; i < t.seats.length; i++) {
      if (!t.seats[i].isHuman) continue;
      if (T.skipSeats[T.map[i]]) continue;
      if (t.seats[i].chips <= 0) out.push(i);
    }
    return out;
  }

  function poorAutoSeats() {
    var out = [];
    var t = T.table;
    if (!t) return out;
    for (var i = 0; i < t.seats.length; i++) {
      if (!t.seats[i].isHuman) continue;
      if (T.skipSeats[T.map[i]]) continue;
      if (t.seats[i].chips > 0 && t.seats[i].chips < BUYIN) out.push(i);
    }
    return out;
  }

  async function waitBeforeHand() {
    var t = T.table;
    if (!t) return;
    var t0 = Date.now();
    var autoDeadline = t0 + 4000;   // 1~1999 的自动补注：最多等 4 秒广播，不阻塞开局
    var zeroDeadline = t0 + 60000;  // 0 筹码：等本人点「补注/离桌」，最长 60 秒，超时先跳过这一手
    while (T.running) {
      var z = zeroSeats();
      var a = poorAutoSeats();
      z.forEach(function (ti) {
        var no = T.map[ti];
        if (!T.pendingTopup[no]) { T.pendingTopup[no] = { name: t.seats[ti].name, since: Date.now() }; }
      });
      Object.keys(T.pendingTopup).forEach(function (no) {
        var ti = T.map.indexOf(Number(no));
        if (ti < 0 || t.seats[ti].chips > 0 || T.skipSeats[Number(no)]) { delete T.pendingTopup[no]; }
      });
      pushAll();
      var now = Date.now();
      if (!z.length && (!a.length || now >= autoDeadline)) break;
      if (z.length && now >= zeroDeadline) {
        // 超时仍未确认：这一手先跳过（不删座位），弹窗保留；补注后下一手正常上桌
        z.forEach(function (ti) { T.skipSeats[T.map[ti]] = true; });
        Object.keys(T.pendingTopup).forEach(function (no) { delete T.pendingTopup[no]; });
        pushAll();
        break;
      }
      await sleep(400);
    }
  }

  // 已经点「不补，离桌」的人：这一手直接算弃牌，注码留在池里
  function applySkips() {
    var h = T.table && T.table.hand;
    if (!h) return;
    var changed = false;
    Object.keys(T.skipSeats).forEach(function (k) {
      var ti = T.map.indexOf(Number(k));
      if (ti < 0 || !h.ss[ti]) return;
      if (h.ss[ti].folded) return;
      h.ss[ti].folded = true;
      h.ss[ti].allIn = false;
      changed = true;
    });
    if (!changed) return;
    try {
      if (h.contenders().length <= 1) h.finishByFold();
      else {
        h.nextToAct = h.nextActiveAfter(h.bbSeat);
        if (h.isStreetComplete()) h.advanceStreet();
      }
    } catch (e) { console.warn('[table] skip', e); }
  }

  function onRemoteLeave(p) {
    if (T.role !== 'host' || !p || !p.seatNo) return;
    T.skipSeats[p.seatNo] = true;
    if (T.table) {
      var ti = T.map.indexOf(p.seatNo);
      var nm = (ti >= 0 && T.table.seats[ti]) ? T.table.seats[ti].name : ('座位' + p.seatNo);
      T.table.log(nm + ' 离开房间，本手自动弃牌', 'muted');
      // 手牌已结束（局间补注弹窗时点的离桌）就别再驱动引擎结算，applySkips 会在开局时处理
      if (ti >= 0 && T.table.hand && !T.table.hand.ended) foldSeatNow(ti);
    }
    pushAll();
  }

  // 把一个座位直接算弃牌（正等着他行动的就交回引擎，让它正常推进）
  function foldSeatNow(ti) {
    var h = T.table && T.table.hand;
    if (!h || !h.ss || !h.ss[ti]) return;
    if (h.ss[ti].folded) return;
    if (T.waiters[ti]) { submitAction(ti, { type: 'fold' }); return; }
    h.ss[ti].folded = true;
    h.ss[ti].allIn = false;
    try {
      if (h.contenders().length <= 1) h.finishByFold();
      else if (h.isStreetComplete()) h.advanceStreet();
    } catch (e) { console.warn('[table] foldNow', e); }
  }

  /* ---------- 连续两次超时：请出房间（房主被请出，牌局继续） ---------- */
  function dropSeatAt(ti) {
    if (!T.table || ti < 0 || ti >= T.table.seats.length) return;
    var no = T.map[ti];
    T.table.seats.splice(ti, 1);
    T.table.seats.forEach(function (s, k) { s.index = k; });
    T.map.splice(ti, 1);
    if (T.table.buttonIndex > ti) T.table.buttonIndex--;
    else if (T.table.buttonIndex >= T.table.seats.length) T.table.buttonIndex = 0;
    if (T.myIdx > ti) T.myIdx--;
    else if (T.myIdx === ti) T.myIdx = -1;
    if (no && T.seatCh[no]) { try { sb().removeChannel(T.seatCh[no]); } catch (e) {} delete T.seatCh[no]; }
  }

  async function kickSeatNow(seatNo) {
    var lobby = window.Lobby;
    var row = (lobby && lobby.getSeats ? (lobby.getSeats() || []) : [])
      .filter(function (s) { return s.seat_no === seatNo; })[0] || null;
    var nm = row ? row.nickname : ('座位' + seatNo);
    var isMe = (seatNo === T.mySeatNo);
    // 先通知本人：他自己退房时 leave_seat 会把桌面筹码结算回仓库；
    // 等一会儿再删座位行，不然行没了就结算不成了（筹码会白丢）
    if (!isMe && T.pub) T.pub.send({ type: 'broadcast', event: 'kicked', payload: { seatNo: seatNo } });
    if (!isMe) await sleep(1200);
    try { await sb().from('seats').delete().eq('room_code', T.code).eq('seat_no', seatNo); } catch (e) {}
    if (lobby && lobby.dropSeatCache) { try { lobby.dropSeatCache(seatNo); } catch (e) {} }
    delete T.skipSeats[seatNo];
    delete T.timeouts[seatNo];
    var ti = T.map.indexOf(seatNo);
    if (ti >= 0) dropSeatAt(ti);
    if (isMe) {
      T.mySeatNo = 0; T.myIdx = -1;
      T.table.log('你连续两次超时，已被请出座位（牌局继续）', 'muted');
      toast('你连续两次超时，已被请出座位，牌局继续');
    } else {
      T.table.log(nm + ' 连续两次超时，已被请出房间', 'muted');
    }
  }

  async function handleKicks() {
    var keys = Object.keys(T.kickSeats);
    if (!keys.length) return;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      delete T.kickSeats[k];
      await kickSeatNow(Number(k));
    }
    pushAll();
    if (!T.table || T.table.seats.length < 2) {
      T.table.log('桌上不足两人，牌局结束', 'muted');
      pushAll();
      await sleep(900);
      await hostStop();
    }
  }

  // 座位表里已经没有的座位（人自己离房了）：手牌结束后从牌桌里摘掉
  function dropGhosts() {
    var lobby = window.Lobby;
    if (!lobby || !lobby.getSeats || !T.table) return 0;
    var rows = lobby.getSeats() || [];
    var has = {};
    rows.forEach(function (s) { has[s.seat_no] = true; });
    var n = 0;
    for (var i = T.map.length - 1; i >= 0; i--) {
      if (has[T.map[i]]) continue;
      dropSeatAt(i); n++;
    }
    return n;
  }

  /* ---------- 发多次：共享公共牌不重发，只逐张慢发本线新增的牌 ---------- */
  function sameCard(a, b) { return !!a && !!b && a.r === b.r && a.s === b.s; }

  // 全下前已发出的公共牌在每条线里是同一份（引擎 prepareRuns 的共享前缀），
  // 求所有线的最长公共前缀长度；切到下一条线时这些牌保留，不清空、不重播动画。
  function sharedBoardLen(runList) {
    if (!runList || !runList.length) return 0;
    var first = runList[0].board || [];
    var len = first.length;
    for (var r = 1; r < runList.length; r++) {
      var b = runList[r].board || [];
      var i = 0;
      while (i < len && i < b.length && sameCard(first[i], b[i])) i++;
      len = i;
    }
    return len;
  }

  async function playRunouts(h) {
    T.runView = -1; T.runStage = -1;
    T.dealtKeys = {};
    var rs = (h && h.result && h.result.runs) ? h.result.runs : null;
    if (!rs || rs.length < 2) return;
    var shared = sharedBoardLen(rs);
    for (var r = 0; r < rs.length; r++) {
      if (!T.running) break;
      T.runView = r;
      // 保留共享前缀（翻牌/转牌），只把本线新增的后缀收掉，再从 shared 之后逐张慢发
      T.runStage = shared;
      pushAll();
      await sleep(320);
      var board = rs[r].board || [];
      for (var k = shared + 1; k <= board.length; k++) {
        if (!T.running) return;
        T.runStage = k;
        pushAll();
        await sleep(1500);         // 未发的公共牌放慢到每张 1.5 秒，便于看清
      }
      T.runStage = board.length;
      pushAll();
      if (!T.running) break;
      await sleep(900);        // 留一点时间给这一条线的收池明细看
    }
    T.runView = -1; T.runStage = -1;
  }

  async function negotiateRuns(h) {
    var order = (h.seqAllin || []).slice();
    if (!order.length) {
      h.ss.forEach(function (s) { if (s.allIn && !s.folded && s.cards && s.cards.length === 2) order.push(s.seat); });
    }
    if (!order.length) return 1;
    var inPlay = [];
    h.ss.forEach(function (s) { if (!s.folded && s.cards && s.cards.length === 2) inPlay.push(s.seat); });

    var ng = { order: order, inPlay: inPlay, phase: 'propose', round: 0, proposer: order[0],
      n: 0, voters: [], votes: {}, proposals: [], aiPref: {}, deadline: 0, timer: null,
      pickResolve: null, voteResolve: null, checkVotes: null };
    T.nego = ng;

    // 按全下顺序依次提议：每人选好次数后由其余存活者投票，过半即通过，否则换下一位提议
    for (var r = 0; r < order.length; r++) {
      var p = order[r];
      var voters = inPlay.filter(function (s) { return s !== p; });
      ng.phase = 'propose'; ng.round = r; ng.proposer = p; ng.n = 0;
      ng.voters = voters; ng.votes = {}; ng.deadline = Date.now() + 15000;
      pushAll();

      var n;
      var pSeat = T.table.seats[p];
      if (pSeat && !pSeat.isHuman) {
        await sleep(900);
        if (!T.running) { T.nego = null; return 1; }
        n = aiPickRuns();
        ng.aiPref[p] = n;
      } else {
        n = await waitNegoPick(15000);
      }
      if (!T.running) { T.nego = null; return 1; }
      n = Math.max(1, Math.min(3, Math.floor(n) || 1));
      ng.proposals.push(n);

      ng.phase = 'vote'; ng.n = n; ng.votes = {}; ng.deadline = Date.now() + 15000;
      pushAll();
      var res = await waitNegoVotes(15000);
      if (!T.running) { T.nego = null; return n; }

      // 提案人视为同意自己的提案：同意票 = 投票同意数 + 提案人，需超过存活总人数一半
      var all = voters.length + 1;
      var yes = res.agree + 1;
      if (res.total === 0 || yes * 2 > all) {
        T.table.log('发牌次数商定：发 ' + n + ' 次（' + yes + '/' + all + ' 同意）', 'street');
        T.nego = null;
        return n;
      }
      T.table.log('发 ' + n + ' 次的提议没过半（' + yes + '/' + all + ' 同意），换下一位决定', 'muted');
    }

    var pick = ng.proposals.length ? ng.proposals[Math.floor(Math.random() * ng.proposals.length)] : 1;
    T.table.log('没有达成一致，在提过的方案里随机：发 ' + pick + ' 次', 'street');
    T.nego = null;
    return pick;
  }

  function sendRunPick(n) {
    if (T.role === 'host') {
      if (T.nego && T.nego.pickResolve) T.nego.pickResolve(Math.max(1, Math.min(3, n | 0)));
      return;
    }
    if (T.pub) T.pub.send({ type: 'broadcast', event: 'runpick', payload: { seatNo: T.mySeatNo, n: n | 0 } });
    if (T.snap && T.snap.run) { T.snap.run.canPropose = false; T.snap.run.picked = n | 0; render(); }
  }
  function sendRunVote(agree) {
    if (T.role === 'host') { castVote(T.myIdx, agree); return; }
    if (T.pub) T.pub.send({ type: 'broadcast', event: 'runvote', payload: { seatNo: T.mySeatNo, agree: !!agree } });
    if (T.snap && T.snap.run) { T.snap.run.canVote = false; T.snap.run.myVoted = !!agree; render(); }
  }

  function onRemoteAction(payload) {
    if (T.role !== 'host' || !T.table || !payload) return;
    var ti = T.map.indexOf(payload.seatNo);
    if (ti < 0) return;
    var L = T.table.hand && T.table.hand.legalActions(ti);
    if (!L) return;
    var a = payload.action || {};
    var safe = { type: a.type };
    if (a.type === 'raise' || a.type === 'allin') {
      var amt = Number(a.amount);
      if (!isFinite(amt)) amt = L.minRaiseTo;
      safe.amount = Math.max(L.minRaiseTo, Math.min(L.maxRaiseTo, Math.round(amt)));
      if (!L.canRaise) safe.type = L.canCheck ? 'check' : (L.canCall ? 'call' : 'fold');
    }
    if (safe.type === 'check' && !L.canCheck) safe.type = 'fold';
    if (safe.type === 'call' && !L.canCall) safe.type = L.canCheck ? 'check' : 'fold';
    submitAction(ti, safe);
  }

  /* ---------------- 快照 ---------------- */
  function raw(cs) { return (cs || []).map(function (c) { return { r: c.r, s: c.s }; }); }

  function buildSnap(forIdx) {
    var t = T.table, h = t.hand;
    var snap = {
      handNo: t.handNo,
      sb: t.sb || 10,
      bb: t.bb || 20,
      blindLevel: (typeof t.blindLevel === 'function') ? t.blindLevel() : 0,
      blindDouble: t.blindDouble !== false,
      street: h ? h.street : 'preflop',
      streetCn: h ? (P.STREET_CN[h.street] || '') : '',
      board: h ? raw(h.board) : [],
      boardLen: h ? h.board.length : 0,
      pot: t.currentPot(),
      pots: (function () {
        try { return t.potBreakdown().map(function (p) { return { label: p.label, amount: p.amount, kind: p.kind }; }); } catch (e) { return []; }
      })(),
      ended: !!(h && h.ended),
      preHand: !!T.preHand,
      toAct: h ? h.nextToAct : -1,
      awaitRun: !!(h && h.awaitRunChoice),
      button: t.buttonIndex,
      n: t.seats.length,
      map: T.map.slice(),
      seats: t.seats.map(function (s, i) {
        var ss = h ? h.ss[i] : null;
        return {
          name: s.name, chips: s.chips, isAi: !s.isHuman,
          bet: ss ? ss.streetBet : 0,
          folded: ss ? ss.folded : false,
          allIn: ss ? ss.allIn : false,
          last: ss && ss.lastAction ? ss.lastAction : '',
          cards: null, handText: '', win: false
        };
      }),
      me: forIdx
    };

    if (h && forIdx >= 0 && h.ss[forIdx]) {
      snap.seats[forIdx].cards = raw(h.ss[forIdx].cards);
      var L = h.legalActions(forIdx);
      snap.legal = L ? {
        toCall: L.toCall, canCheck: L.canCheck, canCall: L.canCall, canRaise: L.canRaise,
        minRaiseTo: L.minRaiseTo, maxRaiseTo: L.maxRaiseTo, pot: L.pot, streetBet: L.streetBet,
        currentBet: L.currentBet, chips: L.maxRaiseTo - L.streetBet
      } : null;
    }

    // 摊牌 / 结算
    if (h && h.showdown) {
      h.showdown.forEach(function (sd) {
        if (!snap.seats[sd.seat]) return;
        snap.seats[sd.seat].cards = raw(sd.cards);
        snap.seats[sd.seat].handText = sd.text;
      });
      snap.showdown = true;
    }
    if (h && h.result) {
      var winSeats = [];
      (h.result.potDetails || []).forEach(function (p) {
        var line = (p.runs && p.runs.length) ? p.runs[p.runs.length - 1].seats : p.seats;
        winSeats = winSeats.concat(line || []);
      });
      winSeats.forEach(function (i) { if (snap.seats[i]) snap.seats[i].win = true; });
      snap.result = {
        pot: h.result.pot, byFold: h.result.byFold,
        potCommitted: h.result.committed, refund: h.result.refund,
        pots: (h.result.pots || []).map(function (p) { return { label: p.label, amount: p.amount }; }),
        summary: h.result.summary || [],
        safe: h.result.safe || null,
        runs: h.result.runs ? h.result.runs.length : 1,
        // 逐条线的公共牌 + 收池（发多次时给客户端播发牌动画用）
        runList: h.result.runs ? h.result.runs.map(function (rd) {
          return { board: raw(rd.board), pays: (rd.pays || []).map(function (p) { return { seat: p.seat, amount: p.amount }; }) };
        }) : null,
        // 成就判定要用的动作流水与全下人数
        actions: (h.actions || []).map(function (a) {
          return { seat: a.seat, type: a.type, street: a.street, amount: a.amount || 0 };
        }),
        allInCount: (h.ss || []).filter(function (s) { return s.allIn; }).length
      };
    }
    // 偷鸡 / NICE FOLD：弃牌者底牌不会下发，房主按“弃牌当下”的公共牌与手牌计算，
    // 只把与本人相关的布尔结果放进其私有快照，不向其他客户端泄露任何对手底牌。
    snap.bluffBetter = false;
    snap.niceFold = false;
    if (h && h.result && forIdx >= 0) {
      var afMe = h.ss[forIdx];
      if (afMe && afMe.cards && afMe.cards.length === 2) {
        // 偷鸡：存在某个对手，在他自己弃牌的那一刻牌力严格大于本人（且发生在翻牌后）。
        // 不能用弃牌后才发出的公共牌做反事实比较。
        if (h.result.byFold) {
          snap.bluffBetter = h.ss.some(function (o, i) {
            if (i === forIdx || !o || !o.cards || o.cards.length !== 2 || !o.folded) return false;
            var fb = o.foldBoard;
            if (!fb || fb.length < 3) return false;
            var mineAtFold = P.eval7(afMe.cards.concat(fb));
            var hisAtFold = P.eval7(o.cards.concat(fb));
            return P.cmpHand(hisAtFold, mineAtFold) > 0;
          });
        }
        // NICE FOLD：本人翻牌后已有成牌（一对及以上），弃牌当下确实被更强的牌压制时选择弃牌。
        //  - 一对 / 两对：要求与最强对手同一牌型档、仅踢脚/具体牌略大（“落后不大”）；
        //  - 三条及以上（cat>=3）：只要弃牌当下存在更强的成牌（合理弃牌），即计入，不再限制同档。
        if (afMe.folded && afMe.foldBoard && afMe.foldBoard.length >= 3) {
          var nfMine = P.eval7(afMe.cards.concat(afMe.foldBoard));
          if (nfMine && nfMine.cat >= 1) {
            var nfBest = null;
            (afMe.foldOppSeats || []).forEach(function (j) {
              var o = h.ss[j];
              if (!o || !o.cards || o.cards.length !== 2) return;
              var oh = P.eval7(o.cards.concat(afMe.foldBoard));
              if (!nfBest || P.cmpHand(oh, nfBest) > 0) nfBest = oh;
            });
            var nfBehind = nfBest && P.cmpHand(nfBest, nfMine) > 0;
            if (nfBehind && (nfMine.cat >= 3 || nfBest.cat === nfMine.cat)) {
              snap.niceFold = true;
            }
          }
        }
      }
    }
    // 宝箱：发牌时掉落（未开出）+ 房主侧正在等补注的座位
    snap.chest = (h && h.safe) ? { prize: h.safe.prize, awarded: !!h.safe.awarded } : null;
    snap.topupPending = Object.keys(T.pendingTopup || {}).map(function (no) {
      return { seat: Number(no), name: (T.pendingTopup[no] && T.pendingTopup[no].name) || ('座位' + no) };
    });
    // 发多次：正在播第几条线（0 起）、已经亮出几张公共牌；没在播时为 -1
    snap.runView = (typeof T.runView === 'number') ? T.runView : -1;
    snap.runStage = (typeof T.runStage === 'number') ? T.runStage : -1;
    // 全下发牌次数：提案 / 投票进度（按接收者定制）
    if (T.nego && T.role === 'host') {
      var ng = T.nego;
      var agreeN = 0;
      ng.voters.forEach(function (s) { if (ng.votes[s] === true) agreeN++; });
      var votedN = 0;
      ng.voters.forEach(function (s) { if (Object.prototype.hasOwnProperty.call(ng.votes, s)) votedN++; });
      snap.run = {
        phase: ng.phase, proposer: ng.proposer,
        proposerName: (t.seats[ng.proposer] || {}).name || ('座位' + ng.proposer),
        n: ng.n, round: ng.round,
        voters: ng.voters.length, voted: votedN, agree: agreeN,
        canPropose: (ng.phase === 'propose' && ng.proposer === forIdx),
        canVote: (ng.phase === 'vote' && ng.voters.indexOf(forIdx) >= 0 && !Object.prototype.hasOwnProperty.call(ng.votes, forIdx)),
        myVoted: Object.prototype.hasOwnProperty.call(ng.votes, forIdx) ? !!ng.votes[forIdx] : null,
        picks: ng.proposals.slice(),
        left: Math.max(0, Math.ceil((ng.deadline - Date.now()) / 1000))
      };
    }
    // 天赋触发（本手谁换到了天赋牌）
    snap.logs = t.logs.slice(-60);
    return snap;
  }

  // 断线/刷新保留：房主把局况（手数、盲注、底池、各座筹码）节流写入 rooms.state，
  // 并把变化的桌面筹码实时写回 seats，供重连展示、补注判断与首页使用。不阻塞牌局。
  function persistMeta(force, running) {
    if (T.role !== 'host' || !T.table || !T.code) return Promise.resolve();
    var t = T.table;
    var now = Date.now();
    var handNo = t.handNo || 0;
    var sbv = t.sb || 10, bbv = t.bb || 20;
    var level = (typeof t.blindLevel === 'function') ? t.blindLevel() : 0;
    var street = t.hand ? t.hand.street : 'preflop';
    var pot = 0;
    try { pot = t.currentPot(); } catch (e) {}
    if (running === undefined) running = true;
    var handChanged = !T.metaLast || T.metaLast.handNo !== handNo || T.metaLast.sb !== sbv || T.metaLast.bb !== bbv;
    if (!force && running && !handChanged && now - (T.metaTimer || 0) < 2500) return Promise.resolve();
    T.metaTimer = now;
    T.metaLast = { handNo: handNo, sb: sbv, bb: bbv };

    var chips = {};
    for (var i = 0; i < T.map.length; i++) {
      chips[String(T.map[i])] = Math.max(0, Math.round(t.seats[i].chips));
    }
    var iso = new Date().toISOString();
    var state = {
      v: 1, running: running, reset: false, handNo: handNo, sb: sbv, bb: bbv, level: level,
      blindDouble: (t.blindDouble !== false),
      street: street, pot: pot, chips: chips, updatedAt: iso
    };
    var roomP = Promise.resolve();
    try {
      roomP = sb().from('rooms').update({ state: state, updated_at: iso }).eq('code', T.code);
    } catch (e) {}

    // 座位筹码只在变化时写，减少请求；补注 RPC 与重连读到的就是当前桌面值
    if (!T.chipLast) T.chipLast = {};
    for (var j = 0; j < T.map.length; j++) {
      var no = T.map[j], c = chips[String(no)];
      if (T.chipLast[String(no)] === c) continue;
      T.chipLast[String(no)] = c;
      try { sb().from('seats').update({ chips: c }).eq('room_code', T.code).eq('seat_no', no); } catch (e) {}
    }
    return roomP;
  }

  function pushAll() {
    if (T.role !== 'host' || !T.pub) return;
    T.pub.send({ type: 'broadcast', event: 'state', payload: buildSnap(-1) });
    T.map.forEach(function (seatNo, ti) {
      var ch = T.seatCh[seatNo];
      if (ch) ch.send({ type: 'broadcast', event: 'priv', payload: buildSnap(ti) });
    });
    T.snap = buildSnap(T.myIdx);
    render();
    persistMeta(false);
  }

  /* ---------------- guest ---------------- */
  function onRemoteAchv(p) {    if (!p || !p.id) return;
    var key = (p.handNo || 0) + '_' + p.seatNo + '_' + p.id;
    if (T.achvSeen[key]) return;
    T.achvSeen[key] = 1;
    var isMe = (p.seatNo === T.mySeatNo);
    // 别人达成：弹全桌横幅；自己达成时本机已弹「恭喜达成」，不重复
    if (!isMe && window.Achv && window.Achv.remoteToast) {
      try { window.Achv.remoteToast(p.name || ('座位' + p.seatNo), p.id, p.n); } catch (e) {}
    }
    // 房主把全桌成就写进牌桌日志并立即同步，所有客户端的日志流水都能看到
    if (T.role === 'host' && T.table && T.table.log) {
      try {
        T.table.log('【成就】' + (p.name || ('座位' + p.seatNo)) + ' 达成「' + (p.aname || p.id) + '」', 'achv');
        pushAll();
      } catch (e) {}
    }
  }

  function onState(payload) {
    if (!payload) return;
    if (!T.active) {
      T.active = true; T.role = 'guest';
      T.code = Lobby.getRoom();
      T.mySeatNo = Lobby.mySeatNo();
      T.map = payload.map || [];
      T.myIdx = T.map.indexOf(T.mySeatNo);
      loadCss();
      if (!T.seatSub && T.mySeatNo) {
        T.seatSub = sb().channel('game:' + T.code + ':' + T.mySeatNo, { config: { broadcast: { self: false } } });
        T.seatSub.on('broadcast', { event: 'priv' }, function (m) { onPriv(m.payload); });
        T.seatSub.subscribe();
      }
      // 第一次收到状态就把自己的天赋参数报给房主，房主发牌时按座位生效
    }
    if (!T.snap || T.snap.me < 0) T.snap = payload;
    render();
  }

  function onPriv(payload) {
    if (!payload) return;
    T.snap = payload;
    T.active = true;
    render();
  }

  function onClosed() {    T.active = false; T.running = false; T.snap = null; T.table = null;
    document.body.classList.remove('pk-full');
    toast('牌局已结束');
    if (window.Lobby.refreshAndRenderRoom) Lobby.refreshAndRenderRoom();
  }

  // 有真人那边报「我连续超时两次了」：房主记下来，这一手结束就请他出房间
  function onAutoOut(p) {
    if (!p || !p.seatNo || T.role !== 'host') return;
    var no = +p.seatNo;
    T.kickSeats[no] = true;
    if (T.table) {
      var ti = T.map.indexOf(no);
      var nm = (ti >= 0 && T.table.seats[ti]) ? T.table.seats[ti].name : ('座位 ' + no);
      T.table.log(nm + ' 连续两次超时，本手结束就请出房间', 'warn');
    }
  }

  // 被房主请出（连续两次超时）：直接退房回大厅
  function onKicked(p) {
    if (!p || !p.seatNo || p.seatNo !== T.mySeatNo) return;
    toast('连续两次超时，你已被请出这个房间');
    leave();
    if (window.Lobby && window.Lobby.leaveRoom) window.Lobby.leaveRoom();
  }

  function guestAction(type, amount) {
    if (!T.pub) return;
    T.pub.send({ type: 'broadcast', event: 'action', payload: { seatNo: T.mySeatNo, action: { type: type, amount: amount } } });
    render();
  }

  async function watch() {
    if (T.role === 'host') return;
    T.role = 'guest';
    T.code = window.Lobby.getRoom();
    T.mySeatNo = window.Lobby.mySeatNo();
    if (T.pub) return;
    T.pub = sb().channel('game:' + T.code, { config: { broadcast: { self: false } } });
    T.pub.on('broadcast', { event: 'state' }, function (m) { onState(m.payload); });
    T.pub.on('broadcast', { event: 'closed' }, function () { onClosed(); });
    await T.pub.subscribe();
  }

  /* ---------------- 胜率 ---------------- */
  function eqText(snap) {
    if (!snap || snap.ended || snap.me < 0) return null;
    var me = snap.seats[snap.me];
    if (!me || me.folded || !me.cards || me.cards.length !== 2) return null;
    var alive = snap.seats.filter(function (s) { return !s.folded; }).length - 1;
    if (alive <= 0) return null;
    var key = snap.handNo + '|' + snap.boardLen + '|' + alive + '|' + me.cards.map(function (c) { return c.r + c.s; }).join('');
    if (key !== T.eqKey) {
      T.eqKey = key;
      try { T.equity = P.simulateEquity(me.cards, snap.board, alive, 300, Math.random); }
      catch (e) { T.equity = null; }
    }
    return T.equity;
  }

  /* ---------------- 桌面上的自己：头像/名字/筹码在左，手牌在右 ----------------
     只画牌和身份信息，牌型/胜率放底栏。弃牌后手牌收起，身份信息照常显示。 */
  function myCardsHtml(snap) {
    var me = snap.me;
    if (me < 0 || !snap.seats[me]) return '';
    var s = snap.seats[me];
    var isBest = !!(T.bestSeats && T.bestSeats[me]);
    var folded = !!s.folded;
    var hasCards = !!(s.cards && s.cards.length === 2);

    var dealer = (snap.button === me) ? '<div class="pk-dealer">D</div>' : '';

    var tagCls = 'pk-tag', tagTxt = '&nbsp;';
    if (folded) {
      tagCls = 'pk-tag fold'; tagTxt = '弃牌';
    } else if (s.allIn) {
      tagCls = 'pk-tag allin'; tagTxt = '全下';
    } else if (s.last) {
      tagCls = (/加注|下注/.test(s.last) ? 'pk-tag raise' : 'pk-tag');
      tagTxt = s.last + (s.bet > 0 && s.last !== '过牌' ? ' ' + money(s.bet) : '');
    }

    var seatCls = 'pk-seat me inline' +
      (snap.toAct === me && !snap.ended ? ' act' : '') +
      (folded ? ' fold' : '') + (s.allIn ? ' allin' : '');

    var who = '<div class="' + seatCls + '">' +
      '<div class="row"><div class="pk-avwrap"><div class="pk-avatar">' + esc(s.name.slice(0, 1)) + '</div>' + dealer + '</div>' +
      '<div class="pk-id"><span class="nm">' + esc(s.name) + '</span>' +
      '<span class="ch">' + money(s.chips) + '</span></div></div>' +
      '<div class="' + tagCls + '">' + tagTxt + '</div>' +
      ((T.outsHtmlMap || {})[me] || '') +
      '</div>';

    var hand = '';
    if (hasCards) {
      var mine = (T.bestHole && T.bestHole[me]) || null;
      hand = '<div class="pk-myhand' + (folded ? ' folded-hand' : '') + '">' + s.cards.map(function (c) {
        var key = c.r + c.s;
        var extra = [];
        if (s.win && !folded) extra.push('win');
        if (mine && mine[key] && !folded) extra.push('best');
        if (folded) extra.push('folded-dim');
        return pcard(c, true, extra.join(' '));
      }).join('') + '</div>';
    }

    return '<div class="pk-mycards' + (isBest ? ' bestwin' : '') + '">' + who + hand + '</div>';
  }

  function myHandText(snap) {
    var me = snap.me;
    if (me < 0 || !snap.seats[me]) return '';
    var s = snap.seats[me];
    if (!s.cards || s.cards.length !== 2) return '';
    // 翻牌前也把两张底牌列出来；公共牌满 3 张后再补当前最大成牌描述（对齐单机版）
    var txt = '手牌 ' + P.cardsText(s.cards);
    var board = (T.viewBoard && T.viewBoard.length >= 3) ? T.viewBoard : (snap.board || []);
    if (board.length >= 3) {
      var t = s.handText || '';
      if (!t) {
        try {
          t = P.describeHand(P.eval7(s.cards.concat(board)));
        } catch (e) { t = ''; }
      }
      if (t) txt += ' · ' + t;
    }
    return txt;
  }

  /* ---------------- 上方中间的读秒 ---------------- */
  function paintCount() {
    var e = $('pkCount');
    if (!e) { if (T.countTick) { clearInterval(T.countTick); T.countTick = null; } return; }
    var mine = (T.turnSeat >= 0 && T.turnStart > 0 && T.snap && T.snap.me === T.turnSeat && !T.snap.ended);
    if (!mine) {
      if (T.countShown !== -2) { T.countShown = -2; e.className = 'pk-count'; e.textContent = ''; }
      return;
    }
    var left = Math.max(0, Math.ceil((T.turnStart + T.turnMs - Date.now()) / 1000));
    if (left === T.countShown) return;
    T.countShown = left;
    var hot = left <= 5;
    e.className = 'pk-count on';
    e.textContent = left + '';
    if (hot) {
      void e.offsetWidth;                 // 强制重排，让动画每一秒重新播一次
      e.className = 'pk-count on hot';
    }
  }

  /* ---------------- 渲染 ---------------- */
  function render() {
    if (!T.active) return;
    var view = $('view');
    if (!view) return;
    var snap = T.snap;
    if (!snap) {
      view.innerHTML = '<div class="card"><h1>牌桌准备中…</h1><p class="sub">等房主发牌</p></div>';
      return;
    }

    var me = snap.me;
    var n = snap.n || snap.seats.length;
    var isHost = T.role === 'host';

    if (!snap.ended) eqText(snap); else { T.equity = null; T.eqKey = ''; }

    // 成就判定：每手结算后判一次（同一手幂等），横幅只有自己看得到
    if (window.Achv && window.Achv.check) { try { window.Achv.check(snap); } catch (e) {} }
    if (window.Achv && window.Achv.refreshTotal) { try { window.Achv.refreshTotal(snap); } catch (e) {} }

    // ---- 当前要显示的公共牌 + 谁的最大组合 ----
    // 发多次时按「正在播第几条线 · 已亮出几张」来画，播完停在最后一条线
    var viewBoard = snap.board || [];
    var playingRun = !!(snap.ended && snap.result && snap.result.runList && snap.result.runList.length > 1 && snap.runView >= 0);
    if (playingRun) {
      var rl = snap.result.runList[snap.runView] || { board: [] };
      var stg = (typeof snap.runStage === 'number' && snap.runStage >= 0) ? snap.runStage : (rl.board || []).length;
      viewBoard = (rl.board || []).slice(0, stg);
    }

    // 每换一手重置发牌动画去重集合与反超牌缓存
    if (T._dealHand !== snap.handNo) {
      T._dealHand = snap.handNo;
      T.dealtKeys = {};
      T.outsCache = null;
      T.outsAnimated = {};
    }

    // 多条线共享的公共牌前缀长度：这些牌只静态展示，不重播发牌动画
    var runShared = playingRun ? sharedBoardLen(snap.result.runList) : 0;

    // 反超牌：摊牌/发多次过程中公共牌未满 5 张、且至少两家有手牌时，给落后者算出路
    var outsMap = {};
    if (snap.ended && viewBoard.length < 5) {
      var holes = [];
      snap.seats.forEach(function (s, i) {
        if (!s.folded && s.cards && s.cards.length === 2) holes.push({ seat: i, cards: s.cards });
      });
      if (holes.length >= 2) {
        var rv = (typeof snap.runView === 'number') ? snap.runView : -1;
        var okey = snap.handNo + '|' + rv + '|' + viewBoard.length + '|' +
          viewBoard.map(function (c) { return c.r + c.s; }).join('');
        if (!T.outsCache || T.outsCache.key !== okey) {
          try { T.outsCache = { key: okey, map: P.outsKnown(holes, viewBoard, null) || {} }; }
          catch (e) { T.outsCache = { key: okey, map: {} }; }
        }
        outsMap = T.outsCache.map;
      }
    }
    T.outsMap = outsMap;
    // 同一手同一座位只在气泡首次出现时播一次入场动画；之后 innerHTML 重建用 static，不再闪
    var outsHtmlMap = {};
    Object.keys(outsMap).forEach(function (si) {
      var ak = snap.handNo + '|' + si;
      var first = !(T.outsAnimated && T.outsAnimated[ak]);
      if (first) {
        if (!T.outsAnimated) T.outsAnimated = {};
        T.outsAnimated[ak] = 1;
      }
      outsHtmlMap[si] = outsBubble(outsMap[si], first);
    });
    T.outsHtmlMap = outsHtmlMap;
    // 并列最大的人都算进去：每个人的最佳五张都高亮，但只高亮「真的进了这五张」的牌
    var bestSet = {}, bestSeats = {}, bestText = '', bestHole = {};
    if (snap.ended && viewBoard.length >= 5) {
      var ranked = [];
      snap.seats.forEach(function (s, i) {
        if (!s.cards || s.cards.length !== 2 || s.folded) return;
        ranked.push({ i: i, hand: P.eval7(s.cards.concat(viewBoard)), cards: s.cards });
      });
      if (ranked.length) {
        var top = ranked[0].hand;
        for (var rj = 1; rj < ranked.length; rj++) if (P.cmpHand(ranked[rj].hand, top) > 0) top = ranked[rj].hand;
        var boardKeys = {};
        viewBoard.forEach(function (c) { boardKeys[c.r + c.s] = true; });
        var winners = [], union = {}, unionN = 0;
        ranked.forEach(function (x) {
          if (P.cmpHand(x.hand, top) !== 0) return;
          bestSeats[x.i] = true;
          var five = bestFive(x.cards.concat(viewBoard)) || [];
          // 自己这手只亮进入最大五张的那张/两张手牌
          var hk = {};
          five.forEach(function (c) { if (!boardKeys[c.r + c.s]) hk[c.r + c.s] = true; });
          bestHole[x.i] = hk;
          winners.push(five);
          five.forEach(function (c) {
            if (boardKeys[c.r + c.s] && !union[c.r + c.s]) { union[c.r + c.s] = true; unionN++; }
          });
        });
        // 公共牌：并列时取并集，但永远不超过 5 张（超过就退回第一个赢家的组合）
        if (unionN > 5 && winners.length) {
          union = {};
          winners[0].forEach(function (c) { if (boardKeys[c.r + c.s]) union[c.r + c.s] = true; });
          Object.keys(bestHole).forEach(function (k) {
            var hk2 = {};
            winners[0].forEach(function (c) { if (!boardKeys[c.r + c.s]) hk2[c.r + c.s] = true; });
            bestHole[k] = hk2;
          });
        }
        bestSet = union;
        try { bestText = P.describeHand(top); } catch (e) { }
      }
    }
    T.viewBoard = viewBoard; T.bestSeats = bestSeats; T.bestText = bestText;
    T.bestHole = bestHole;

    // ---- 座位 ----
    var seatsHtml = '';
    var pendingMap = {};
    (snap.topupPending || []).forEach(function (p) { pendingMap[p.seat] = true; });
    for (var i = 0; i < snap.seats.length; i++) {
      var s = snap.seats[i];
      var pos = seatPos(i, n, me);
      var isPending = !!pendingMap[snap.map[i]];
      var cls = 'pk-seat' + (i === me ? ' me' : '') + (snap.toAct === i && !snap.ended ? ' act' : '') +
        (s.folded ? ' fold' : '') + (s.allIn ? ' allin' : '') + (isPending ? ' pending' : '');

      var showCards = (s.cards && s.cards.length) ? (i === me || snap.showdown) : false;
      var cardsHtml = '';
      if (i !== me) {
        if (s.cards && s.cards.length) {
          cardsHtml = '<div class="pk-cards">' + s.cards.map(function (c) {
            var extra = [];
            if (showCards && s.win) extra.push('win');
            if (showCards && bestHole[i] && bestHole[i][c.r + c.s]) extra.push('best');
            return pcard(c, showCards, extra.join(' '));
          }).join('') + '</div>';
        } else if (s.folded) {
          // 弃牌：保留两张小暗牌（背面），不消失
          cardsHtml = '<div class="pk-cards"><div class="pcard back"></div><div class="pcard back"></div></div>';
        } else if (!snap.ended && !snap.showdown) {
          cardsHtml = '<div class="pk-cards"><div class="pcard back"></div><div class="pcard back"></div></div>';
        }
      }

      // 动作标签 / 胜率
      var tagCls = 'pk-tag', tagTxt = '&nbsp;';
      if (isPending) {
        tagCls = 'pk-tag wait'; tagTxt = '补注中';
      } else if (s.folded) {
        tagCls = 'pk-tag fold'; tagTxt = '弃牌';
      } else if (s.allIn) {
        tagCls = 'pk-tag allin'; tagTxt = '全下';
      } else if (s.last) {
        tagCls = (/加注|下注/.test(s.last) ? 'pk-tag raise' : 'pk-tag');
        tagTxt = s.last + (s.bet > 0 && s.last !== '过牌' ? ' ' + money(s.bet) : '');
      }

      var dealer = (snap.button === i) ? '<div class="pk-dealer">D</div>' : '';

      // 对手下注金额：内联贴在手牌朝桌心的一侧。
      // 右半座位（含右上/右下）放在手牌左边，左半座位放在手牌右边，顶部居中默认在右。
      var handRow = cardsHtml;
      if (i !== me && s.bet > 0) {
        var betInline = '<div class="pk-bet inline"><span class="chip"></span>' + money(s.bet) + '</div>';
        handRow = (pos.x > 50)
          ? '<div class="pk-handrow">' + betInline + cardsHtml + '</div>'
          : '<div class="pk-handrow">' + cardsHtml + betInline + '</div>';
      }

      // 自己不再单独占一个座位卡：头像/名字/筹码并进桌面下方的「自己」那一块
      if (i !== me) {
        seatsHtml += '<div class="' + cls + '" style="left:' + pos.x + '%;top:' + pos.y + '%">' +
          '<div class="row"><div class="pk-avwrap"><div class="pk-avatar">' + esc(s.name.slice(0, 1)) + '</div>' + dealer + '</div>' +
          '<div class="pk-id"><span class="nm">' + esc(s.name) + '</span>' +
          '<span class="ch">' + money(s.chips) + '</span></div></div>' +
          (outsHtmlMap[i] || '') +
          handRow +
          '<div class="' + tagCls + '">' + tagTxt + '</div>' +
          '</div>';
      }

      // 自己的下注筹码仍用桌面绝对定位：摆到手牌右上、朝桌心方向
      if (i === me && s.bet > 0) {
        seatsHtml += '<div class="pk-bet" style="left:' + (pos.x + 13) + '%;top:' + (pos.y - 7) + '%"><span class="chip"></span>' + money(s.bet) + '</div>';
      }
    }

    // ---- 公共牌 ----
    var boardHtml = '';
    for (var bi = 0; bi < 5; bi++) {
      var c = viewBoard[bi];
      if (!c) { boardHtml += '<div class="pcard slot"></div>'; continue; }
      var ex = bestSet[c.r + c.s] ? 'best' : '';
      // 仅本次新补的公共牌（共享前缀之后、当前最后一张）播一次发牌动画；
      // 同一阶段的重复渲染不重播（dealtKeys 去重）
      if (playingRun && bi >= runShared && bi === viewBoard.length - 1) {
        var dk = snap.handNo + '|' + snap.runView + '|' + bi + '|' + c.r + c.s;
        if (!T.dealtKeys) T.dealtKeys = {};
        if (!T.dealtKeys[dk]) { T.dealtKeys[dk] = 1; ex += ' pk-deal'; }
      }
      boardHtml += pcard(c, true, ex);
    }
    // 发多次播放进度 + 牌型最大提示（并排放一行，别叠到别的东西上）
    var chipList = [];
    if (playingRun) {
      chipList.push({ t: '第 ' + (snap.runView + 1) + ' / ' + snap.result.runList.length + ' 次发牌', c: 'gold' });
    } else if (snap.ended && snap.result && snap.result.runList && snap.result.runList.length > 1) {
      chipList.push({ t: '已发 ' + snap.result.runList.length + ' 次', c: 'dim' });
    }
    if (bestText) {
      var bn = Object.keys(bestSeats).map(function (k) { return snap.seats[+k] ? snap.seats[+k].name : ''; })
        .filter(Boolean).join('、');
      chipList.push({ t: '牌型最大：' + bestText + (bn ? '　' + bn : ''), c: 'gold' });
    }
    // 宝箱结算（图标在底池旁，这里放中奖明细）
    if (snap.result && snap.result.safe) {
      var sf0 = snap.result.safe;
      var who0 = sf0.split
        ? (sf0.parts || []).map(function (p) { return esc(p.name) + ' ' + money(p.prize); }).join('、')
        : esc(sf0.name) + ' 独得 ' + money(sf0.prize);
      chipList.push({ t: '🎁 宝箱 ' + who0 + (sf0.reason ? '（' + esc(sf0.reason) + '）' : ''), c: 'gold' });
    }
    // 有人筹码为 0、正在等他确认补注
    if (snap.topupPending && snap.topupPending.length) {
      chipList.push({ t: snap.topupPending.map(function (p) { return esc(p.name); }).join('、') + ' 补注中…', c: 'wait' });
    }
    var chipHtml = chipList.length ? '<div class="pk-chips">' + chipList.map(function (x) {
      return '<span class="pk-chip ' + x.c + '">' + esc(x.t) + '</span>';
    }).join('') + '</div>' : '';

    // ---- 底池（宝箱图标紧贴底池数字） ----
    var chestIco = '';
    if (snap.chest && !snap.chest.awarded) {
      chestIco = '<span class="pk-chest" title="本局掉落宝箱，赢家独得">🎁</span>';
    } else if (snap.result && snap.result.safe) {
      chestIco = '<span class="pk-chest done" title="宝箱已开出">🎁</span>';
    }
    var potHtml = '<div class="pk-pot"><span class="lbl">底池</span><span class="val">' + money(snap.pot) + '</span>' + chestIco + '</div>';
    if (snap.pots && snap.pots.length > 1) {
      potHtml += '<div class="pk-sidepots">' + snap.pots.map(function (p) {
        return '<span class="pk-sidepot"><b>' + esc(p.label) + '</b> ' + money(p.amount) + '</span>';
      }).join('') + '</div>';
    }

    // ---- 结算横幅 ----
    var bannerTxt = '';
    if (snap.ended && snap.result) {
      var winNames = snap.result.summary.filter(function (x) { return x.gain > 0; })
        .map(function (x) { return (snap.seats[x.seat] ? snap.seats[x.seat].name : '') + ' +' + money(x.gain); });
      bannerTxt = winNames.join('，') || '无人收池';
      if (snap.result.byFold) bannerTxt += '（其余弃牌）';
    }
    var bannerHtml = '<div class="pk-banner' + (bannerTxt ? ' show' : '') + '">' + esc(bannerTxt) + '</div>';

    // ---- 操作区 / 底栏 ----
    var legal = snap.legal;
    var mainHtml = '';
    var betHtml = '';
    var noteHtml = '';
    var paraHtml = myCardsHtml(snap);
    var myS = (me >= 0 && snap.seats[me]) ? snap.seats[me] : null;

    // 局间自动补注：桌面还有筹码但不足 2,000（1~1999），从仓库自动补满；0 筹码走弹窗
    if (snap.ended && myS && myS.chips > 0 && myS.chips < BUYIN && T.autoTopupHand !== snap.handNo) {
      T.autoTopupHand = snap.handNo;
      T.autoFailHand = -1;
      refillMe().then(function (added) {
        if (!added) T.autoFailHand = snap.handNo;
        if (T.snap) render();
      });
    }

    if (snap.ended) {
      noteHtml = '本手结束，下一手马上开始…';
    } else if (me < 0) {
      noteHtml = '观战中：这桌满了，下一局有空位（或换下 AI）就把你补上';
    } else if (snap.run) {
      var rn = snap.run;
      if (rn.phase === 'propose') {
        noteHtml = rn.canPropose ? ('你先全下了·选发牌次数（' + rn.left + ' 秒）')
          : (esc(rn.proposerName) + ' 先全下·正在选发牌次数…');
      } else {
        noteHtml = esc(rn.proposerName) + ' 提议发 ' + rn.n + ' 次·同意 ' + rn.agree + '/' + rn.voters;
      }
    } else if (snap.awaitRun) {
      noteHtml = '全体全下·正在协商发牌次数…';
    } else if (legal && snap.toAct === me) {
      var needCall = legal.canCall ? Math.min(legal.toCall, myS ? myS.chips : 0) : 0;
      var lo = legal.minRaiseTo, hi = legal.maxRaiseTo;
      var canR = !!legal.canRaise;
      // 同一行动回合内保留滑块/输入框数值，避免状态推送重渲染时清掉正在输入的数字
      var turnKey = snap.handNo + '|' + snap.street + '|' + (snap.actions ? snap.actions.length : 0) + '|' + lo + '|' + hi;
      if (T.raiseKey !== turnKey) { T.raiseKey = turnKey; T.raiseVal = lo; }
      var rv = Number(T.raiseVal);
      if (!isFinite(rv)) rv = lo;
      rv = Math.max(lo, Math.min(hi, rv));
      var raiseLabel = canR
        ? (rv >= hi ? ('全下 ' + money(rv))
          : ((legal.currentBet > 0 ? '加注到 ' : '下注 ') + money(rv)))
        : '加注';
      var step = Math.max(1, Math.min(10, Math.round((hi - lo) / 40) || 5));
      var mainRow = [];
      mainRow.push('<button class="fold" id="pkFold">弃牌</button>');
      mainRow.push('<button class="primary" id="pkCheck"' + (legal.canCheck ? '' : ' disabled') + '>过牌</button>');
      mainRow.push('<button class="primary" id="pkCall"' + (legal.canCall ? '' : ' disabled') + '>跟注' +
        (legal.canCall ? ' ' + money(needCall) : '') + '</button>');
      mainRow.push('<button id="pkAllin"' + (canR ? '' : ' disabled') + '>全下</button>');
      mainRow.push('<button class="primary" id="pkRaise"' + (canR ? '' : ' disabled') + '>' + raiseLabel + '</button>');
      mainHtml = mainRow.join('');
      // 下注块常驻：可加注时可用；只能全下/无加注区间时整体禁用置灰（不消失，对齐单机版）
      var betOn = canR && hi > lo;
      var bMin = lo, bMax = hi > lo ? hi : lo + 1, bVal = rv;
      var bDis = betOn ? '' : ' disabled';
      var presetRow =
        '<button class="q" data-frac="0.5"' + bDis + '>½池</button>' +
        '<button class="q" data-frac="0.75"' + bDis + '>¾池</button>' +
        '<button class="q" data-frac="1"' + bDis + '>1池</button>' +
        '<button class="q" data-frac="1.5"' + bDis + '>超池</button>';
      var sliderRow =
        '<input type="range" id="pkRange" min="' + bMin + '" max="' + bMax + '" step="' + step + '" value="' + bVal + '"' + bDis + '>' +
        '<input type="text" class="amt" id="pkAmt" inputmode="numeric" value="' + bVal + '"' + bDis + '>';
      // 与单机版一致：上面拉条+自定义金额，下面四个池快捷
      betHtml = '<div class="pk-bet-slider">' + sliderRow + '</div>' +
        '<div class="pk-bet-presets">' + presetRow + '</div>';
      // 底池 / 需跟注已在桌面和按钮上显示，这里只留一句最简提示，别把底栏撑宽
      noteHtml = '轮到你了';
    } else {
      var who = (snap.toAct >= 0 && snap.seats[snap.toAct]) ? snap.seats[snap.toAct].name : '';
      noteHtml = (who ? '等待 ' + esc(who) + ' 行动…' : '等待中…');
    }

    // 非自己行动回合 / 观战 / 局间：五个主按钮与下注块固定占位但禁用，避免底栏跳动、控件消失
    if (!mainHtml) {
      mainHtml =
        '<button class="fold" id="pkFold" disabled>弃牌</button>' +
        '<button class="primary" id="pkCheck" disabled>过牌</button>' +
        '<button class="primary" id="pkCall" disabled>跟注</button>' +
        '<button id="pkAllin" disabled>全下</button>' +
        '<button class="primary" id="pkRaise" disabled>加注</button>';
    }
    if (!betHtml) {
      var dMin = (typeof lo === 'number' && isFinite(lo)) ? lo : 0;
      var dMax = (typeof hi === 'number' && isFinite(hi) && hi > dMin) ? hi : dMin + 1;
      var dVal = (typeof rv === 'number' && isFinite(rv)) ? rv : dMin;
      betHtml =
        '<div class="pk-bet-slider">' +
        '<input type="range" id="pkRange" min="' + dMin + '" max="' + dMax + '" step="1" value="' + dVal + '" disabled>' +
        '<input type="text" class="amt" id="pkAmt" inputmode="numeric" value="' + dVal + '" disabled></div>' +
        '<div class="pk-bet-presets">' +
        '<button class="q" data-frac="0.5" disabled>½池</button>' +
        '<button class="q" data-frac="0.75" disabled>¾池</button>' +
        '<button class="q" data-frac="1" disabled>1池</button>' +
        '<button class="q" data-frac="1.5" disabled>超池</button></div>';
    }

    // 底栏左侧：我的名字 / 筹码 / 手牌 / 胜率
    var barLeft = '';
    if (myS) {
      var eqTxt = (T.equity != null && !snap.ended) ? '胜率≈' + (T.equity * 100).toFixed(1) + '%' : '';
      var ht = myHandText(snap);
      barLeft = '<div class="nb">' + esc(myS.name || '') + '</div>' +
        '<div class="nl">筹码 ' + money(myS.chips) + '</div>' +
        (ht && !myS.folded ? '<div class="nl hand">' + esc(ht) + '</div>' : '') +
        (eqTxt && !myS.folded ? '<div class="nl eq">' + eqTxt + '</div>' : '');
    }

    // ---- 每局开始前：筹码为 0 才弹窗，补满继续 / 不补离桌；1~1999 已自动补 ----
    // 「离开房间」确认框优先，别两个弹窗叠在一起
    var topupModal = '';
    // 0 筹码弹窗只在下一局开始前的等待阶段弹，本局结束看底牌期间不挡
    if (!T.confirmLeave && snap.preHand && myS && myS.chips <= 0 && T.topupHand !== snap.handNo) {
      topupModal = topupModalHtml(myS);
      noteHtml = '筹码已输光：补注后继续，不补则离桌';
    } else if (!T.confirmLeave && snap.ended && myS && myS.chips > 0 && myS.chips < BUYIN) {
      noteHtml = (T.autoFailHand === snap.handNo)
        ? '仓库余额不足，未能补满；每天签到可领筹码'
        : '正在从线上仓库自动补满到 ' + money(BUYIN) + '…';
    }

    // ---- 结算明细 ----
    var resHtml = '';
    if (snap.result) {
      var r = snap.result;
      var lines = [];
      lines.push('本手底池 <b>' + money(r.pot) + '</b>' + (r.byFold ? '（其余弃牌）' : ''));
      (r.summary || []).forEach(function (x) {
        var nm = snap.seats[x.seat] ? snap.seats[x.seat].name : ('座位' + x.seat);
        if (x.gain > 0) lines.push(esc(nm) + ' 收 <b>' + money(x.gain) + '</b>（净 ' + (x.net >= 0 ? '+' : '') + money(x.net) + '）');
        else if (x.refund > 0) lines.push(esc(nm) + ' 退回未跟注 ' + money(x.refund));
      });
      if (r.runs > 1) lines.push('分 ' + r.runs + ' 次发牌，桌面停在最后一次');
      resHtml = '<div class="pk-res">' + lines.join('<br>') + '</div>';
    }

    // ---- 日志流水 ----
    var logHtml = (snap.logs || []).map(function (l) {
      return '<div class="lg-row' + (l.cls ? ' lg-' + l.cls : '') + '">' +
        '<span class="lg-h">' + l.hand + '</span><span class="lg-m">' + esc(l.msg) + '</span></div>';
    }).join('');

    view.innerHTML =
      '<div class="card pk-card">' +
      '<div class="pk-layout">' +
      '<div class="pk-main">' +
      '<div class="pk-head">' +
      '<h2>第 ' + snap.handNo + ' 手</h2>' +
      '<span class="badge2 pk-blind">盲 ' + money(snap.sb || 10) + '/' + money(snap.bb || 20) + '</span>' +
      '<span class="badge2">' + esc(snap.streetCn || '') + '</span>' +
      '<span class="badge2">房间 ' + T.code + '</span>' +
      '<span class="badge2 clock" id="pkClock">' + nowHM() + '</span>' +
      '<div class="pk-count" id="pkCount"></div>' +
      '<div class="grow"></div>' +
      (isHost ? '<button class="ghost" id="pkStop">结束牌局</button>'
        : '<button class="ghost" id="pkLeave">离开房间</button>') +
      '</div>' +
      '<div class="pk-stage' + (snap.seats.length === 2 ? ' n2' : '') + '">' +
      '<div class="pk-felt"></div>' +
      potHtml +
      '<div class="pk-board">' + boardHtml + '</div>' +
      chipHtml +
      '<div class="pk-stageline">' + esc(snap.streetCn || '') + '</div>' +
      bannerHtml +
      '<div class="pk-seats">' + seatsHtml + '</div>' +
      paraHtml +
      '</div>' +
      '</div>' +
      '<aside class="pk-side">' +
      '<div class="pk-sideh"><span>日志流水</span>' +
      '<span style="display:flex;gap:7px;align-items:center">' +
      '<b id="pkAchv" style="cursor:pointer;color:#ecc777;font-weight:400">成就</b>' +
      '<span>第 ' + snap.handNo + ' 手</span></span></div>' +
      '<div class="pk-log" id="pkLog">' + (logHtml || '<div class="lg-row"><span class="lg-m">暂无记录</span></div>') + '</div>' +
      resHtml +
      '</aside>' +
      '</div>' +
      '<div class="pk-bar' + (barLeft ? '' : ' no-left') + '">' +
      (barLeft ? '<div class="pk-bar-l">' + barLeft + '</div>' : '') +
      '<div class="pk-bar-mid">' +
      '<div class="pk-bar-c">' + noteHtml + '</div>' +
      '<div class="pk-acts pk-mainacts">' + mainHtml + '</div>' +
      '</div>' +
      '<div class="pk-betrow">' + betHtml + '</div>' +
      '</div>' +
      runModalHtml(snap) +
      topupModal +
      leaveConfirmHtml(snap) +
      '</div>';

    // 绑定
    document.body.classList.add('pk-full');
    var lg = $('pkLog'); if (lg) lg.scrollTop = lg.scrollHeight;
    var st = $('pkStop'); if (st) st.onclick = hostStop;
    var lvb = $('pkLeave');
    if (lvb) lvb.onclick = function () { T.confirmLeave = true; render(); };
    Array.prototype.forEach.call(document.querySelectorAll('[data-leave]'), function (b) {
      b.onclick = function () {
        var yes = b.getAttribute('data-leave') === '1';
        T.confirmLeave = false;
        if (!yes) { render(); return; }
        leaveTable();
      };
    });
    var pt = $('pkAchv'); if (pt) pt.onclick = function () { if (window.Achv) window.Achv.open(); };
    Array.prototype.forEach.call(document.querySelectorAll('[data-run]'), function (b) {
      b.onclick = function () { sendRunPick(Number(b.getAttribute('data-run'))); };
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-runvote]'), function (b) {
      b.onclick = function () { sendRunVote(b.getAttribute('data-runvote') === '1'); };
    });
    var f = $('pkFold'); if (f) f.onclick = function () { doAction({ type: 'fold' }); };
    var ck = $('pkCheck'); if (ck) ck.onclick = function () { doAction({ type: 'check' }); };
    var cl = $('pkCall'); if (cl) cl.onclick = function () { doAction({ type: 'call' }); };
    var ra = $('pkRaise');
    var rg = $('pkRange');
    var am = $('pkAmt');
    function clampRaise(v) {
      v = Math.round(Number(v));
      if (!isFinite(v)) v = legal ? legal.minRaiseTo : 0;
      if (legal) v = Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, v));
      return v;
    }
    function syncRaiseLabel(v) {
      if (!ra || !legal) return;
      v = Number(v);
      ra.textContent = (v >= legal.maxRaiseTo) ? ('全下 ' + money(v))
        : ((legal.currentBet > 0 ? '加注到 ' : '下注 ') + money(v));
    }
    if (rg) {
      rg.oninput = function () {
        var v = clampRaise(rg.value);
        T.raiseVal = v;
        if (am) am.value = v;
        syncRaiseLabel(v);
      };
    }
    if (am) {
      am.oninput = function () {
        // 打字过程中不回写输入框，避免打断输入；只同步滑块位置和按钮文案
        var v = Math.round(Number(am.value));
        if (!isFinite(v)) return;
        T.raiseVal = v;
        if (rg) rg.value = Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, v));
        syncRaiseLabel(Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, v)));
      };
      am.onchange = function () {
        var v = clampRaise(am.value);
        T.raiseVal = v;
        am.value = v;
        if (rg) rg.value = v;
        syncRaiseLabel(v);
      };
      am.onkeydown = function (e) {
        if (e.key === 'Enter') { am.blur(); }
      };
    }
    if (ra) ra.onclick = function () {
      var v = clampRaise(am ? am.value : (rg ? rg.value : legal.minRaiseTo));
      T.raiseVal = v;
      if (v >= legal.maxRaiseTo) doAction({ type: 'allin' });
      else doAction({ type: 'raise', amount: v });
    };
    var al = $('pkAllin'); if (al) al.onclick = function () { doAction({ type: 'allin' }); };
    Array.prototype.forEach.call(document.querySelectorAll('[data-topup]'), function (b) {
      b.onclick = function () {
        var yes = b.getAttribute('data-topup') === '1';
        T.topupHand = snap.handNo;
        T.autoTopupHand = snap.handNo;
        if (!yes) { leaveTable(); return; }
        b.disabled = true;
        b.textContent = '正在补…';
        refillMe().then(function () { if (T.snap) render(); });
      };
    });
    Array.prototype.forEach.call(document.querySelectorAll('.pk-betrow .q'), function (btn) {
      btn.onclick = function () {
        if (!legal || !legal.canRaise) return;
        var frac = Number(btn.getAttribute('data-frac'));
        var base = Number(legal.currentBet || 0);
        var target = Math.round(base + frac * (snap.pot || 0));
        target = Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, target));
        T.raiseVal = target;
        if (rg) rg.value = target;
        if (am) am.value = target;
        syncRaiseLabel(target);
      };
    });

    // 顶部时间：每 20 秒对一次，只到分
    if (!T.clockTick) {
      T.clockTick = setInterval(function () {
        var e = $('pkClock');
        if (!e) { clearInterval(T.clockTick); T.clockTick = null; return; }
        e.textContent = nowHM();
      }, 20000);
    }

    // 轮到自己时的读秒：上方中间一个数字，最后 5 秒标红放大、每减一秒闪一下
    if (!T.countTick) {
      T.countTick = setInterval(function () { paintCount(); }, 200);
    }
    paintCount();

    // 发牌次数弹窗倒计时
    if (T.runTick) { clearInterval(T.runTick); T.runTick = null; }
    var leftEl = $('pkRunLeft');
    if (leftEl) {
      var startLeft = Number(leftEl.getAttribute('data-left')) || 0;
      var t0 = Date.now();
      T.runTick = setInterval(function () {
        var e2 = $('pkRunLeft');
        if (!e2) { clearInterval(T.runTick); T.runTick = null; return; }
        var left = Math.max(0, startLeft - Math.round((Date.now() - t0) / 1000));
        e2.textContent = left + ' 秒';
      }, 500);
    }
  }

  // 「离开房间」确认框（对局中离开会自动弃牌）
  function leaveConfirmHtml(snap) {
    if (!T.confirmLeave) return '';
    var inHand = !!(snap && !snap.ended && snap.seats && snap.me >= 0 && snap.seats[snap.me] && !snap.seats[snap.me].folded);
    return '<div class="pk-modal"><div class="pk-mbox">' +
      '<div class="pk-mt">离开这个房间？</div>' +
      '<div class="pk-ms">' + (inHand ? '这一手还没打完：<b>离开后本手自动弃牌</b>，已经下去的筹码不退。' : '离开后桌面筹码会写回线上仓库。') + '</div>' +
      '<div class="pk-mb"><button class="primary" data-leave="1">离开</button><button data-leave="0">继续打</button></div>' +
      '</div></div>';
  }

  // 全下发牌次数弹窗
  function runModalHtml(snap) {
    var r = snap.run;
    if (!r) return '';
    var title = '', sub = '', btns = '';
    if (r.phase === 'propose') {
      if (r.canPropose) {
        title = '你先全下了，由你选择跑几次';
        sub = '大家选得一样就直接按这个来；<span id="pkRunLeft" data-left="' + r.left + '">' + r.left + ' 秒</span>内不选则随机';
        btns = '<button class="primary" data-run="1">发 1 次</button>' +
          '<button data-run="2">发 2 次</button>' +
          '<button data-run="3">发 3 次</button>';
      } else {
        title = esc(r.proposerName) + ' 先全下，正在决定发几次';
        sub = '等他选好会弹窗让你投票';
      }
    } else if (r.phase === 'vote') {
      if (r.canVote) {
        title = esc(r.proposerName) + ' 提议发 ' + r.n + ' 次';
        sub = '提案人算自己同意一票，同意需过半，<span id="pkRunLeft" data-left="' + r.left + '">' + r.left + ' 秒</span>内不投视为不同意';
        btns = '<button class="primary" data-runvote="1">同意</button><button data-runvote="0">不同意</button>';
      } else if (r.myVoted !== null) {
        title = '已投 ' + (r.myVoted ? '同意' : '不同意') + '（提议发 ' + r.n + ' 次）';
        sub = '已投 ' + r.voted + '/' + r.voters + ' 人，同意 ' + r.agree + ' 人';
      } else {
        title = esc(r.proposerName) + ' 提议发 ' + r.n + ' 次，正在投票';
        sub = '已投 ' + r.voted + '/' + r.voters + ' 人，同意 ' + r.agree + ' 人';
      }
    }
    if (!title) return '';
    return '<div class="pk-modal"><div class="pk-mbox">' +
      '<div class="pk-mt">' + title + '</div>' +
      '<div class="pk-ms">' + sub + '</div>' +
      '<div class="pk-mb">' + btns + '</div>' +
      '</div></div>';
  }

  // 桌面筹码不到 2,000：弹窗选择「补到 2,000」或「不补，离桌」
  function topupModalHtml(myS) {
    var bank = (window.Lobby && window.Lobby.getProfile) ? (window.Lobby.getProfile().bankroll || 0) : 0;
    var need = Math.max(0, BUYIN - myS.chips);
    var can = Math.min(need, Math.max(0, bank));
    var sub = can > 0
      ? '桌面 <span class="hi">' + money(myS.chips) + '</span>　线上仓库 <span class="hi">' + money(bank) + '</span><br>' +
        '从仓库补 <span class="hi">' + money(can) + '</span> 到 ' + money(BUYIN) + '，不用自己输金额'
      : '桌面 <span class="hi">' + money(myS.chips) + '</span>　线上仓库 <span class="warn">已空</span><br>' +
        '不够补到 ' + money(BUYIN) + '，每天签到可得 2,000';
    var btns = (can > 0 ? '<button class="primary" data-topup="1">补到 ' + money(BUYIN) + '</button>' : '') +
      '<button data-topup="0">不补，离桌</button>';
    return '<div class="pk-modal"><div class="pk-mbox">' +
      '<div class="pk-mt">筹码已输光，补注后继续</div>' +
      '<div class="pk-ms">' + sub + '</div>' +
      '<div class="pk-mb">' + btns + '</div>' +
      '</div></div>';
  }

  function doAction(action) {    if (T.role === 'host') {
      if (!T.table || !T.table.hand) return;
      submitAction(T.myIdx, action);
    } else {
      guestAction(action.type, action.amount);
    }
  }

  /* ---------------- 结束 ---------------- */
  async function hostStop() {
    if (T.role !== 'host') return;
    T.running = false;
    Object.keys(T.waiters).forEach(function (k) { clearTimeout(T.waiters[k].timer); delete T.waiters[k]; });
    T.turnSeat = -1; T.turnStart = 0; T.countShown = -1;
    if (T.nego && T.nego.pickResolve) { try { T.nego.pickResolve(1); } catch (e) {} }
    T.nego = null;
    try {
      var t = T.table;
      T.chipLast = T.chipLast || {};
      for (var i = 0; i < T.map.length; i++) {
        var finalChips = Math.max(0, t.seats[i].chips);
        await sb().from('seats').update({ chips: finalChips }).eq('room_code', T.code).eq('seat_no', T.map[i]);
        T.chipLast[String(T.map[i])] = finalChips;
      }
      // 正常结束：标记对局已停，重开时从第 1 手开始（区别于掉线/刷新的异常中断）
      await persistMeta(true, false);
    } catch (e) { console.warn('[table] sync chips', e); }

    if (T.pub) T.pub.send({ type: 'broadcast', event: 'closed', payload: {} });
    T.active = false; T.snap = null; T.table = null; T.bust = false; T.preHand = false;
    closeChannels();
    document.body.classList.remove('pk-full');
    toast('牌局结束，筹码已写回座位');
    if (window.Lobby.refreshAndRenderRoom) Lobby.refreshAndRenderRoom();
  }

  // 弹窗里选「不补，离桌」：先告诉房主这个座位不再参与，再走正常的离房流程
  function leaveTable() {
    if (T.pub) T.pub.send({ type: 'broadcast', event: 'leaveT', payload: { seatNo: T.mySeatNo } });
    // 房主离桌等于把这局关了：先把各座位的筹码写回座位表，再退出房间
    if (T.role === 'host' && T.running) {
      hostStop().then(function () {
        if (window.Lobby && window.Lobby.leaveRoom) window.Lobby.leaveRoom();
      });
      return;
    }
    toast('已离桌');
    if (window.Lobby && window.Lobby.leaveRoom) window.Lobby.leaveRoom();
    else leave();
  }

  function leave() {    T.running = false;
    Object.keys(T.waiters).forEach(function (k) { clearTimeout(T.waiters[k].timer); delete T.waiters[k]; });
    T.turnSeat = -1; T.turnStart = 0; T.countShown = -1;
    if (T.nego) { if (T.nego.pickResolve) { try { T.nego.pickResolve(1); } catch (e) {} } T.nego = null; }
    closeChannels();
    T.active = false; T.snap = null; T.table = null; T.role = 'guest'; T.bust = false;
    T.runView = -1; T.runStage = -1; T.viewBoard = null; T.bestSeats = null;
    T.confirmLeave = false; T.timeouts = {}; T.kickSeats = {};
    T.achvSeen = {};
    document.body.classList.remove('pk-full');
  }

  // 本机达成「全桌广播类」成就时，由 app.html 派发 pk:achv，这里转发到公共频道
  window.addEventListener('pk:achv', function (e) {
    var d = (e && e.detail) || {};
    if (!T.active || !T.pub || !d.id) return;
    var nm = '';
    if (T.snap && T.snap.seats && T.snap.seats[T.snap.me]) nm = T.snap.seats[T.snap.me].name || '';
    T.pub.send({
      type: 'broadcast', event: 'achv',
      payload: {
        seatNo: T.mySeatNo, name: nm, id: d.id, aname: d.name || '',
        tier: d.tier || '', n: d.n || 1,
        handNo: d.handNo || (T.snap && T.snap.handNo) || 0
      }
    });
  });

  window.Table = {
    hostStart: hostStart,
    hostStop: hostStop,
    leave: leave,
    watch: watch,
    refill: refillMe,
    refreshMe: refreshMe,
    mySeatNo: function () { return T.mySeatNo; },
    repush: function () { if (T.role === 'host' && T.running && T.table) pushAll(); },
    chooseRuns: sendRunPick,
    isActive: function () { return T.active; },
    snap: function () { return T.snap; },
    render: render,
    debug: function () {
      var h = T.table && T.table.hand;
      return {
        role: T.role, running: T.running, active: T.active,
        handNo: T.table ? T.table.handNo : null,
        hasHand: !!h,
        awaitRun: h ? !!h.awaitRunChoice : null,
        nextToAct: h ? h.nextToAct : null,
        ended: h ? !!h.ended : null,
        street: h ? h.street : null,
        safe: (T.table && T.table.hand && h.safe) ? h.safe : null,
        snapEnded: T.snap ? T.snap.ended : null,
        waiters: Object.keys(T.waiters),
        timeouts: T.timeouts,
        kickSeats: Object.keys(T.kickSeats),
        map: T.map.slice(),
        turnSeat: T.turnSeat
      };
    }
  };
})();
