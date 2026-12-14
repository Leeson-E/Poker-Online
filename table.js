/* 德州扑克 · 联机版牌桌
   房主权威：房主浏览器里跑 HoldemTable，通过 Supabase broadcast 分发状态
   频道：game:{房间码}  公共状态 + 动作上行；game:{房间码}:{座位号} 只发该座位的手牌 */
(function () {
  'use strict';

  var P = window.Poker, AI = window.AI;
  if (!P || !AI) { console.error('[table] 引擎没加载'); return; }

  var T = {
    active: false,        // 牌桌视图是否接管
    role: 'guest',        // host | guest
    code: null,
    mySeatNo: 0,
    myIdx: -1,            // 在 table.seats 里的下标
    table: null,
    running: false,
    waiters: {},
    seatCh: {},
    pub: null,
    seatSub: null,
    snap: null,
    map: [],              // tableIdx -> seatNo
    dead: false
  };

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function $(id) { return document.getElementById(id); }
  function money(n) { return (n || 0).toLocaleString('en-US'); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function toast(m) { if (window.Lobby && Lobby.toast) Lobby.toast(m); }
  function sb() { return window.Lobby.sb(); }

  /* ---------------- 样式 ---------------- */
  var CSS = [
    '.tbl{position:relative}',
    '.tbl-top{display:flex;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap}',
    '.tbl-top h1{font-size:18px;margin:0}',
    '.badge2{font-size:11px;border:1px solid rgba(236,199,119,.4);color:#ecc777;border-radius:999px;padding:1px 8px}',
    '.board{display:flex;gap:8px;justify-content:center;margin:14px 0 6px;min-height:74px;align-items:center}',
    '.pk{width:50px;height:70px;border-radius:7px;background:linear-gradient(160deg,#fdfcf7,#e8e3d4);',
    '  color:#1b1b1b;display:flex;flex-direction:column;align-items:center;justify-content:center;',
    '  font-weight:700;box-shadow:0 4px 12px rgba(0,0,0,.45);font-size:17px;line-height:1.15;flex:0 0 auto}',
    '.pk.red{color:#c02b2b}',
    '.pk.back{background:linear-gradient(160deg,#1f5a41,#0d3225);border:1px solid rgba(236,199,119,.35);color:#ecc777}',
    '.pk.sm{width:38px;height:54px;font-size:14px}',
    '.potline{text-align:center;color:#cfe6d8;font-size:13px;margin-bottom:4px}',
    '.potline b{color:#ecc777;font-size:17px}',
    '.seats2{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:14px 0}',
    '@media(max-width:720px){.seats2{grid-template-columns:repeat(2,1fr)}}',
    '.pl{border:1px solid rgba(255,255,255,.1);border-radius:12px;padding:10px;background:rgba(0,0,0,.25);font-size:12.5px;min-height:84px;position:relative}',
    '.pl.act{border-color:#ecc777;box-shadow:0 0 0 1px rgba(236,199,119,.35) inset}',
    '.pl.out{opacity:.42}',
    '.pl.me{border-color:rgba(236,199,119,.5)}',
    '.pl .nm{font-weight:600;display:flex;gap:6px;align-items:center;font-size:13px;flex-wrap:wrap}',
    '.pl .ch{color:#cfe6d8;font-variant-numeric:tabular-nums;margin-top:3px}',
    '.pl .st{color:#ecc777;margin-top:2px;min-height:16px}',
    '.pl .dc{position:absolute;right:8px;top:8px;width:20px;height:20px;border-radius:50%;background:linear-gradient(160deg,#f0cf86,#c99b3c);color:#2a1c05;font:700 11px/20px sans-serif;text-align:center}',
    '.mycards{display:flex;gap:8px;justify-content:center;margin:6px 0 12px}',
    '.acts{display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:6px}',
    '.acts button{min-width:88px}',
    '.raisebox{display:flex;gap:10px;align-items:center;justify-content:center;margin-top:10px;flex-wrap:wrap}',
    '.raisebox input[type=range]{width:200px;accent-color:#ecc777}',
    '.raisebox .val{color:#ecc777;font-variant-numeric:tabular-nums;min-width:64px;text-align:right}',
    '.res{margin-top:12px;border-top:1px solid rgba(236,199,119,.18);padding-top:10px;font-size:12.5px;color:#cfe6d8;line-height:1.8}',
    '.res b{color:#ecc777}',
    '.wait{color:#8fa89a;font-size:12.5px;text-align:center;margin-top:8px}',
    '.runbadge{display:inline-block;font-size:11px;color:#2a1c05;background:linear-gradient(180deg,#f0cf86,#c99b3c);border-radius:5px;padding:0 6px;margin-left:6px}'
  ].join('');

  function injectCss() {
    if (document.getElementById('tbl-css')) return;
    var s = document.createElement('style');
    s.id = 'tbl-css'; s.textContent = CSS;
    document.head.appendChild(s);
  }

  /* ---------------- 频道 ---------------- */
  async function openChannels() {
    closeChannels();
    var code = T.code;
    T.pub = sb().channel('game:' + code, { config: { broadcast: { self: true } } });
    T.pub.on('broadcast', { event: 'state' }, function (m) { onState(m.payload); });
    T.pub.on('broadcast', { event: 'action' }, function (m) { onRemoteAction(m.payload); });
    T.pub.on('broadcast', { event: 'closed' }, function () { onClosed(); });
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
    Object.keys(T.seatCh).forEach(function (k) {
      try { sb().removeChannel(T.seatCh[k]); } catch (e) {}
    });
    T.seatCh = {};
  }

  /* ---------------- host ---------------- */
  async function hostStart() {
    var lobby = window.Lobby;
    var seats = lobby.getSeats();
    var rows = seats.slice().sort(function (a, b) { return a.seat_no - b.seat_no; });
    if (rows.length < 2) { toast('至少两个人（含 AI）才能开局'); return; }
    var alive = rows.filter(function (s) { return s.chips > 0; });
    if (alive.length < 2) { toast('有座位筹码为 0，先从仓库补满再开局'); return; }

    T.role = 'host';
    T.code = lobby.getRoom();
    T.map = alive.map(function (s) { return s.seat_no; });
    var myProfileId = lobby.getProfile().id;
    T.mySeatNo = (alive.filter(function (s) { return s.profile_id === myProfileId; })[0] || {}).seat_no || 0;
    T.myIdx = T.map.indexOf(T.mySeatNo);

    injectCss();
    await openChannels();
    // 给每个真人座位开一条私有频道（房主自己不需要，直接本地渲染）
    for (var i = 0; i < alive.length; i++) {
      var sNo = alive[i].seat_no;
      if (!alive[i].is_ai) {
        var ch = sb().channel('game:' + T.code + ':' + sNo, { config: { broadcast: { self: false } } });
        await ch.subscribe();
        T.seatCh[sNo] = ch;
      }
    }

    T.table = new P.HoldemTable({
      sb: lobby.getProfile().smallBlind || 10,
      bb: lobby.getProfile().bigBlind || 20,
      startStack: 2000,
      seats: alive.map(function (s) {
        return { name: s.nickname || ('座位' + s.seat_no), isHuman: !s.is_ai, chips: Math.max(0, s.chips) };
      })
    });
    T.table.log('牌局开始', 'hand');

    T.active = true; T.running = true; T.dead = false;
    render();
    hostLoop();
  }

  async function hostLoop() {
    var t = T.table;
    var idle = 0;
    while (T.running) {
      try {
        if (!t.hand || t.hand.ended) {
          await sleep(t.handNo === 0 ? 500 : 2200);
          if (!T.running) break;
          t.startHand();
          pushAll();
          await sleep(450);
          idle = 0;
          continue;
        }
        var h = t.hand;
        // 全下后发牌次数：联机第一版统一发一次
        if (h.awaitRunChoice) { h.runOutTimes(1); pushAll(); await sleep(600); idle = 0; continue; }

        var idx = h.nextToAct;
        if (idx < 0 || idx >= t.seats.length) {
          idle++;
          if (idle > 25) { // 约 5 秒都没人能动，直接摊牌兜底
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
          await sleep(220);
        } else {
          await sleep(420 + Math.random() * 900);
          if (!T.running) break;
          var a = null;
          try { a = AI.decide(t, h, idx, {}); } catch (e) { a = null; }
          if (!a) { var L0 = h.legalActions(idx); a = (L0 && L0.canCheck) ? { type: 'check' } : { type: 'fold' }; }
          try { h.act(idx, a); } catch (e) { console.warn('[table] ai act', e); }
          pushAll();
          await sleep(220);
        }
      } catch (e) {
        console.error('[table] loop error', e);
        await sleep(800);
      }
    }
  }

  function waitAction(idx) {
    return new Promise(function (resolve) {
      var timer = setTimeout(function () {
        delete T.waiters[idx];
        var L = T.table.hand ? T.table.hand.legalActions(idx) : null;
        resolve(L && L.canCheck ? { type: 'check' } : { type: 'fold' });
        toast('超时自动' + (L && L.canCheck ? '过牌' : '弃牌'));
      }, 22000);
      T.waiters[idx] = { resolve: resolve, timer: timer };
      pushAll();
    });
  }

  function submitAction(tableIdx, action) {
    var w = T.waiters[tableIdx];
    if (!w) return false;
    clearTimeout(w.timer);
    delete T.waiters[tableIdx];
    w.resolve(action);
    return true;
  }

  function onRemoteAction(payload) {
    if (T.role !== 'host' || !T.table || !payload) return;
    var seatNo = payload.seatNo;
    var ti = T.map.indexOf(seatNo);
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
  function tapCards(arr) { return (arr || []).map(function (c) { return P.cardText(c); }); }

  function buildSnap(forIdx) {
    var t = T.table, h = t.hand;
    var snap = {
      handNo: t.handNo,
      street: h ? h.street : 'preflop',
      streetCn: h ? (P.STREET_CN[h.street] || '') : '',
      board: h ? tapCards(h.board) : [],
      pot: t.currentPot(),
      pots: t.potBreakdown(),
      ended: !!(h && h.ended),
      toAct: h ? h.nextToAct : -1,
      awaitRun: !!(h && h.awaitRunChoice),
      button: t.buttonIndex,
      map: T.map.slice(),
      seats: t.seats.map(function (s, i) {
        var ho = h ? h.ss[i] : null;
        return {
          name: s.name, chips: s.chips, isAi: !s.isHuman,
          bet: ho ? ho.streetBet : 0,
          folded: ho ? ho.folded : false,
          allIn: ho ? ho.allIn : false,
          lastAction: ho ? (ho.lastAction || '') : '',
          cards: null, handText: ''
        };
      }),
      me: forIdx
    };

    if (h && forIdx >= 0 && h.ss[forIdx]) {
      var mine = h.ss[forIdx];
      snap.seats[forIdx].cards = tapCards(mine.cards);
      var L = h.legalActions(forIdx);
      snap.legal = L ? {
        toCall: L.toCall, canCheck: L.canCheck, canCall: L.canCall, canRaise: L.canRaise,
        minRaiseTo: L.minRaiseTo, maxRaiseTo: L.maxRaiseTo, pot: L.pot
      } : null;
    }
    if (h && h.showdown) {
      h.showdown.forEach(function (sd) {
        if (snap.seats[sd.seat]) { snap.seats[sd.seat].cards = tapCards(sd.cards); snap.seats[sd.seat].handText = sd.text; }
      });
    }
    if (h && h.result) {
      snap.result = {
        pot: h.result.pot, byFold: h.result.byFold,
        pots: (h.result.pots || []).map(function (p) { return { label: p.label, amount: p.amount, seats: p.seats }; }),
        summary: h.result.summary || [],
        safe: h.result.safe || null,
        runs: h.result.runs || null
      };
    }
    return snap;
  }

  function pushAll() {
    if (T.role !== 'host' || !T.pub) return;
    T.pub.send({ type: 'broadcast', event: 'state', payload: buildSnap(-1) });
    T.map.forEach(function (seatNo, ti) {
      var ch = T.seatCh[seatNo];
      if (ch) ch.send({ type: 'broadcast', event: 'priv', payload: buildSnap(ti) });
    });
    var my = buildSnap(T.myIdx);
    T.snap = my;
    render();
  }

  /* ---------------- guest ---------------- */
  function onState(payload) {
    if (!payload) return;
    if (!T.active) {
      // 房间已经开始牌局了，客人才收到状态：切进牌桌
      T.active = true; T.role = 'guest';
      T.code = Lobby.getRoom();
      var mySeatNo = Lobby.mySeatNo();
      T.mySeatNo = mySeatNo;
      T.map = (payload.map || []);
      T.myIdx = T.map.indexOf(mySeatNo);
      injectCss();
      if (!T.seatSub && mySeatNo) {
        T.seatSub = sb().channel('game:' + T.code + ':' + mySeatNo, { config: { broadcast: { self: false } } });
        T.seatSub.on('broadcast', { event: 'priv' }, function (m) { onPriv(m.payload); });
        T.seatSub.subscribe();
      }
    }
    // 私有快照还没到时，先用公共快照撑住界面（看不到自己的手牌）
    if (!T.snap || T.snap.me < 0) T.snap = payload;
    render();
  }

  function onPriv(payload) {
    if (!payload) return;
    T.snap = payload;
    T.active = true;
    render();
  }

  function onClosed() {
    T.active = false; T.running = false; T.snap = null; T.table = null;
    toast('牌局已结束');
    if (window.Lobby.refreshAndRenderRoom) Lobby.refreshAndRenderRoom();
  }

  function guestAction(type, amount) {
    if (!T.pub) return;
    T.pub.send({
      type: 'broadcast', event: 'action',
      payload: { seatNo: T.mySeatNo, action: { type: type, amount: amount } }
    });
    // 本地立刻禁用按钮，等状态回来再开
    T.sent = Date.now();
    render();
  }

  /* ---------------- 渲染 ---------------- */
  function cardHtml(txt, cls) {
    if (!txt) return '';
    var red = /[♥♦]/.test(txt);
    var suit = txt.slice(-1), rank = txt.slice(0, -1);
    return '<div class="pk ' + (cls || '') + (red ? ' red' : '') + '"><div>' + rank + '</div><div style="font-size:15px">' + suit + '</div></div>';
  }
  function backHtml(cls) { return '<div class="pk back ' + (cls || '') + '">♠</div>'; }

  function render() {
    if (!T.active) return;
    var snap = T.snap;
    var view = document.getElementById('view');
    if (!view) return;

    if (!snap) {
      view.innerHTML = '<div class="card"><h1>牌桌准备中…</h1><p class="sub">等房主发牌</p></div>';
      return;
    }

    var me = snap.me;
    var mySeat = snap.seats[me] || null;
    var isHost = T.role === 'host';

    // 座位卡片
    var seatsHtml = snap.seats.map(function (s, i) {
      var cls = 'pl' + (i === me ? ' me' : '') + (snap.toAct === i ? ' act' : '') + (s.folded ? ' out' : '');
      var dc = (i === snap.button) ? '<div class="dc">D</div>' : '';
      var tags = '';
      if (s.isAi) tags += '<span class="badge ai">AI</span>';
      var stTxt = s.folded ? '已弃牌' : (s.allIn ? '全下' : (s.lastAction || ''));
      var cardsHtml = '';
      if (s.cards && s.cards.length && i !== me) {
        cardsHtml = '<div style="display:flex;gap:4px;margin-top:6px">' +
          s.cards.map(function (c) { return cardHtml(c, 'sm'); }).join('') + '</div>';
      } else if (!s.folded && snap.street !== 'preflop' && i !== me && !(s.cards && s.cards.length)) {
        cardsHtml = '<div style="display:flex;gap:4px;margin-top:6px">' + backHtml('sm') + backHtml('sm') + '</div>';
      }
      return '<div class="' + cls + '">' + dc +
        '<div class="nm">' + esc(s.name) + tags + '</div>' +
        '<div class="ch">筹码 ' + money(s.chips) + (s.bet ? '　下注 ' + money(s.bet) : '') + '</div>' +
        '<div class="st">' + esc(stTxt) + '</div>' +
        cardsHtml +
        (s.handText ? '<div style="font-size:11px;color:#ecc777;margin-top:3px">' + esc(s.handText) + '</div>' : '') +
        '</div>';
    }).join('');

    // 公共牌
    var boardHtml = '';
    if (snap.board && snap.board.length) {
      boardHtml = snap.board.map(function (c) { return cardHtml(c); }).join('');
    } else {
      boardHtml = '<span style="color:#4b6459;font-size:12px">等待翻牌</span>';
    }

    // 我的牌
    var myCards = (mySeat && mySeat.cards) ? mySeat.cards.map(function (c) { return cardHtml(c); }).join('') : '';
    if (myCards && mySeat && mySeat.handText) {
      myCards += '<div style="align-self:center;color:#ecc777;font-size:12px;margin-left:6px">' + esc(mySeat.handText) + '</div>';
    }

    // 底池
    var potHtml = '<div class="potline">底池 <b>' + money(snap.pot) + '</b>' +
      (snap.pots && snap.pots.length > 1 ? '　' + snap.pots.map(function (p) { return p.label + ' ' + money(p.amount); }).join('　') : '') +
      '</div>';

    // 操作区
    var actHtml = '';
    var legal = snap.legal;
    if (snap.ended) {
      actHtml = '<div class="wait">本手结束，下一手马上开始…</div>';
    } else if (snap.awaitRun) {
      actHtml = '<div class="wait">全部全下，发牌中…</div>';
    } else if (legal && snap.toAct === me) {
      var can = [];
      can.push('<button id="tbFold">弃牌</button>');
      if (legal.canCheck) can.push('<button id="tbCheck" class="primary">过牌</button>');
      if (legal.canCall) can.push('<button id="tbCall" class="primary">跟注 ' + money(Math.min(legal.toCall, (mySeat ? mySeat.chips : 0))) + '</button>');
      if (legal.canRaise) {
        can.push('<button id="tbRaise">加注</button>');
        can.push('<button id="tbAllin">全下 ' + money(legal.maxRaiseTo) + '</button>');
      }
      actHtml = '<div class="acts">' + can.join('') + '</div>';
      if (legal.canRaise) {
        actHtml += '<div class="raisebox"><input type="range" id="tbRange" min="' + legal.minRaiseTo + '" max="' + legal.maxRaiseTo + '" value="' + legal.minRaiseTo + '" step="10">' +
          '<span class="val" id="tbVal">' + money(legal.minRaiseTo) + '</span></div>';
      }
    } else {
      actHtml = '<div class="wait">' + (snap.toAct >= 0 && snap.seats[snap.toAct] ? ('等待 ' + esc(snap.seats[snap.toAct].name) + ' 行动…') : '等待中…') + '</div>';
    }

    // 结算区
    var resHtml = '';
    if (snap.result) {
      var r = snap.result;
      var lines = [];
      lines.push('本手底池 <b>' + money(r.pot) + '</b>' + (r.byFold ? '（其他人都弃牌）' : ''));
      (r.summary || []).forEach(function (x) {
        var nm = snap.seats[x.seat] ? snap.seats[x.seat].name : ('座位' + x.seat);
        if (x.gain > 0) lines.push(esc(nm) + ' 收 <b>' + money(x.gain) + '</b>' + (x.net >= 0 ? '' : '（净 ' + money(x.net) + '）'));
        else if (x.refund > 0) lines.push(esc(nm) + ' 退回未跟注 ' + money(x.refund));
      });
      if (r.safe) lines.push('🎁 宝箱：' + esc(r.safe.name) + ' 独得 <b>' + money(r.safe.prize) + '</b>' + (r.safe.split ? '（平分）' : ''));
      if (r.runs) lines.push('发 ' + r.runs.length + ' 次牌，桌面停在最后一次');
      resHtml = '<div class="res">' + lines.join('<br>') + '</div>';
    }

    view.innerHTML =
      '<div class="card tbl">' +
      '<div class="tbl-top">' +
      '<h1>第 ' + snap.handNo + ' 局 · ' + (snap.streetCn || '') + '</h1>' +
      '<span class="badge2">房间 ' + T.code + '</span>' +
      '<div class="grow"></div>' +
      (isHost ? '<button class="ghost" id="tbStop">结束牌局</button>' : '') +
      '</div>' +
      potHtml +
      '<div class="board">' + boardHtml + '</div>' +
      '<div class="seats2">' + seatsHtml + '</div>' +
      (myCards ? '<div class="mycards">' + myCards + '</div>' : '') +
      actHtml +
      resHtml +
      '</div>';

    // 绑定
    var stopBtn = $('tbStop');
    if (stopBtn) stopBtn.onclick = hostStop;
    var f = $('tbFold'); if (f) f.onclick = function () { doAction({ type: 'fold' }); };
    var c = $('tbCheck'); if (c) c.onclick = function () { doAction({ type: 'check' }); };
    var cl = $('tbCall'); if (cl) cl.onclick = function () { doAction({ type: 'call' }); };
    var al = $('tbAllin'); if (al) al.onclick = function () { doAction({ type: 'allin' }); };
    var rg = $('tbRange'); var rs = $('tbRaise');
    if (rg) {
      rg.oninput = function () { $('tbVal').textContent = money(rg.value); };
      if (rs) rs.onclick = function () { doAction({ type: 'raise', amount: Number(rg.value) }); };
    }
  }

  function doAction(action) {
    if (T.role === 'host') {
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
    Object.keys(T.waiters).forEach(function (k) {
      clearTimeout(T.waiters[k].timer);
      delete T.waiters[k];
    });
    // 把桌面筹码同步回 seats 表
    try {
      var t = T.table;
      for (var i = 0; i < T.map.length; i++) {
        var seatNo = T.map[i];
        var chips = t.seats[i].chips;
        await sb().from('seats').update({ chips: Math.max(0, chips) }).eq('room_code', T.code).eq('seat_no', seatNo);
      }
    } catch (e) { console.warn('[table] sync chips', e); }

    if (T.pub) T.pub.send({ type: 'broadcast', event: 'closed', payload: {} });
    T.active = false; T.snap = null; T.table = null;
    closeChannels();
    toast('牌局结束，筹码已写回座位');
    if (window.Lobby.refreshAndRenderRoom) Lobby.refreshAndRenderRoom();
  }

  function leave() {
    T.running = false;
    Object.keys(T.waiters).forEach(function (k) { clearTimeout(T.waiters[k].timer); delete T.waiters[k]; });
    closeChannels();
    T.active = false; T.snap = null; T.table = null; T.role = 'guest';
  }

  /* 客人进入房间后先待命，房主一开局就能接到状态 */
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

  window.Table = {
    hostStart: hostStart,
    hostStop: hostStop,
    leave: leave,
    watch: watch,
    isActive: function () { return T.active; },
    render: render
  };
})();
