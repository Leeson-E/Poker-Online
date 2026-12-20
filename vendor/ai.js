/* 四种性格的电脑对手决策层
   gto  保守·GTO       : 按牌力/位置/赔率行动，不越线
   lag  激进·开火      : 牌力或强听牌达标就下注/加注
   bluff 诈唬·偷鸡     : 弱面上高频偷池，被抓也可能再来一枪
   rock 铁公鸡·见兔撒鹰: 不成型就弃，成型了必跟到底
*/
(function (root) {
  'use strict';
  const P = root.Poker;

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /* ---- 手牌结构分析：成型牌力、听牌、补张数 ---- */
  function analyze(hole, board) {
    const all = hole.concat(board);
    const made = board.length ? P.eval7(all) : null;

    const suitCnt = { s: 0, h: 0, d: 0, c: 0 };
    for (const c of all) suitCnt[c.s]++;
    let flushSuit = null;
    for (const s in suitCnt) if (suitCnt[s] === 4) flushSuit = s;
    const flushDraw = !!(flushSuit && hole.some(c => c.s === flushSuit)) &&
      (!made || made.cat < 5);

    const present = {};
    for (const c of all) present[c.r] = true;
    if (present[14]) present[1] = true;

    let missing = {};
    if (!made || made.cat < 4) {
      for (let hi = 5; hi <= 14; hi++) {
        let have = 0, miss = 0;
        for (let k = 0; k < 5; k++) {
          const r = hi - k;
          if (present[r]) have++; else miss = r;
        }
        if (have === 4) missing[miss] = true;
      }
    }
    const straightOuts = Object.keys(missing).length;
    let outs = Math.min(15, straightOuts + (flushDraw ? 9 : 0));

    // 成型牌是否包含自己的手牌（铁公鸡判定用）
    let ownInvolved = false;
    if (made && made.cat >= 1) {
      const holeRanks = {};
      hole.forEach(c => { holeRanks[c.r] = true; });
      if (made.cat === 8 || made.cat === 4) {
        const hi = made.tie[0];
        for (let k = 0; k < 5; k++) {
          const r = (hi === 5 ? [5, 4, 3, 2, 1][k] : hi - k);
          if (holeRanks[r]) ownInvolved = true;
        }
      } else if (made.cat === 5) {
        const suit = flushSuit || null;
        ownInvolved = !!suit && hole.some(c => c.s === suit && made.tie.indexOf(c.r) >= 0);
        if (!ownInvolved) ownInvolved = hole.some(c => made.tie.indexOf(c.r) >= 0);
      } else {
        const ranks = made.tie.slice(0, made.cat === 2 ? 2 : made.cat === 1 ? 1 : made.cat >= 6 ? 2 : made.cat === 3 ? 1 : 1);
        ownInvolved = ranks.some(r => holeRanks[r]);
        // 兜底：任何洞口对子参与的成型牌都算
        if (!ownInvolved) ownInvolved = hole.some(c => all.filter(x => x.r === c.r).length >= 2);
      }
    }

    return {
      made: made,
      madeCat: made ? made.cat : 0,
      madeText: made ? P.describeHand(made) : '',
      ownInvolved: ownInvolved,
      flushDraw: flushDraw,
      straightOuts: straightOuts,
      outs: outs,
      isMonster: !!made && made.cat >= 6,
      isStrongMade: !!made && made.cat >= 3,
      isPairPlus: !!made && made.cat >= 1
    };
  }

  function positionOf(hand, seatIdx, table) {
    const n = table.seats.length;
    const order = [];
    for (let k = 1; k <= n; k++) {
      const s = (hand.button + k) % n;
      if (!hand.ss[s].folded) order.push(s);
    }
    const pos = order.indexOf(seatIdx);
    if (pos < 0 || order.length === 0) return 'early';
    const frac = pos / order.length;
    if (frac > 0.66) return 'late';
    if (frac > 0.33) return 'mid';
    return 'early';
  }

  function bounded(v, L) {
    if (L.maxRaiseTo < L.minRaiseTo) return L.maxRaiseTo;
    return clamp(v, L.minRaiseTo, L.maxRaiseTo);
  }

  function raiseTo(L, pot, frac) {
    return bounded(Math.round(L.currentBet + frac * pot), L);
  }

  function decideCore(table, hand, seatIdx, opts) {
    opts = opts || {};
    const rng = opts.rng || table.rng;
    const iters = opts.iters || 240;
    const L = hand.legalActions(seatIdx);
    if (!L) return null;

    const seat = table.seats[seatIdx];
    const ss = hand.ss[seatIdx];
    const pid = seat.personality ? seat.personality.id : 'gto';
    const bb = table.bb;

    const pot = hand.ss.reduce((a, s) => a + s.commit, 0);
    const safeEV = hand.safe ? (hand.safe.ev || 0) : 0;
    const effPot = pot + safeEV;
    const others = hand.ss.filter(s => !s.folded && s.seat !== seatIdx).length;
    const nOpp = Math.max(1, others);
    const facingBet = L.canCall;
    const toCall = L.callAmount;
    // 保险箱是赢家独得的额外筹码，按均值计入有效底池；不是实际底池，只影响 AI 的跟注/争抢意愿
    const potOdds = facingBet ? toCall / (effPot + toCall) : 0;
    const eq = P.simulateEquity(ss.cards, hand.board, nOpp, iters, rng);
    const fair = 1 / (nOpp + 1);
    const ratio = eq / fair;
    const info = analyze(ss.cards, hand.board);
    const pos = positionOf(hand, seatIdx, table);
    const pre = hand.street === 'preflop';
    const potBB = pot / bb;
    const facingRaise = pre && hand.currentBet > bb;

    // 本局该座位的诈唬连续枪记录
    hand._bluffStreak = hand._bluffStreak || {};
    const bluffStreak = hand._bluffStreak[seatIdx] || 0;

    const raisesSoFar = hand.actionsThisStreet;

    function canRaiseNow(minPotFrac) {
      if (!L.canRaise) return false;
      if (raisesSoFar >= 4) return false;
      return true;
    }
    function doRaise(frac) {
      return { type: 'raise', amount: raiseTo(L, pot, frac) };
    }
    function doOpen(mult) {
      // 翻牌前开池：按大盲倍数
      return { type: 'raise', amount: bounded(Math.round(bb * mult), L) };
    }
    function do3Bet(mult) {
      return { type: 'raise', amount: bounded(Math.round(hand.currentBet * mult), L) };
    }
    function doAllIn() { return { type: 'raise', amount: L.maxRaiseTo }; }
    function passive() {
      if (L.canCheck) return { type: 'check' };
      if (L.canCall) return { type: 'call' };
      return { type: 'fold' };
    }
    function giveUp() { return L.canCheck ? { type: 'check' } : { type: 'fold' }; }

    /* ---------------- 翻牌前 ---------------- */
    if (pre) {
      const openThresholds = { early: 1.55, mid: 1.38, late: 1.25 };
      const openTh = openThresholds[pos];

      switch (pid) {
        case 'rock': {
          if (ratio >= 1.45) {
            if (!facingRaise && L.canRaise && rng() < 0.55) return doOpen(3);
            return { type: 'call' };
          }
          return giveUp();
        }
        case 'bluff': {
          if (facingRaise) {
            if (ratio >= 1.60 && canRaiseNow()) return do3Bet(2.6);
            if (ratio >= 0.82 || potOdds <= 0.16) return { type: 'call' };
            if (L.canRaise && pos === 'late' && rng() < 0.22) return do3Bet(2.4);
            return giveUp();
          }
          if (ratio >= 0.85 || (pos === 'late' && rng() < 0.42)) {
            if (canRaiseNow()) return doOpen(3 + (rng() < 0.4 ? 1 : 0));
          }
          if (ratio >= 0.60 || (potOdds < 0.10 && ratio > 0.5)) return { type: 'call' };
          return giveUp();
        }
        case 'lag': {
          if (facingRaise) {
            if (ratio >= 1.30 && canRaiseNow()) return do3Bet(2.8);
            if (ratio >= 0.72 || (potOdds <= 0.20 && ratio >= 0.60)) return { type: 'call' };
            return giveUp();
          }
          if (ratio >= 0.95 && canRaiseNow()) return doOpen(3.5);
          if (ratio >= 0.65) return { type: 'call' };
          if (pos === 'late' && potOdds <= 0.10) return { type: 'call' };
          return giveUp();
        }
        default: { // gto
          if (facingRaise) {
            if (ratio >= 1.80 && canRaiseNow()) return do3Bet(3);
            if (ratio >= 1.30) return { type: 'call' };
            if (potOdds <= 0.24 && ratio >= 1.10) return { type: 'call' };
            return giveUp();
          }
          if (ratio >= openTh && canRaiseNow()) return doOpen(3);
          if (ratio >= openTh - 0.35) return { type: 'call' };
          if (potOdds <= 0.20 && ratio >= 0.95) return { type: 'call' };
          return giveUp();
        }
      }
    }

    /* ---------------- 翻牌后 ---------------- */
    // 已经没有继续对抗的牌力（比如公共牌被完全统治）
    const hopeless = !facingBet && eq < 0.12 && info.outs === 0;

    switch (pid) {
      case 'rock': {
        const formed = info.madeCat >= 1 && (info.ownInvolved || info.madeCat >= 4);
        if (!formed) return giveUp();
        // 成型就死跟到底：任何注都跟（含全下），两对以上才主动加一次
        if (facingBet) {
          if (L.canRaise && info.madeCat >= 2 && rng() < 0.35 && raisesSoFar < 2) {
            return doRaise(0.5 + rng() * 0.3);
          }
          return { type: 'call' };
        }
        if (info.madeCat >= 2 && L.canRaise && rng() < 0.5) return doRaise(0.6);
        return { type: 'check' };
      }

      case 'bluff': {
        const streetIdx = P.STREETS.indexOf(hand.street);
        const canBarrel = streetIdx < 2 ? (bluffStreak < 2) : (bluffStreak < 3);
        const bluffFreq = nOpp <= 2 ? 0.62 : nOpp <= 4 ? 0.4 : 0.22;

        if (!facingBet) {
          if (info.madeCat >= 5 || eq > 0.72) {
            if (canRaiseNow()) return doRaise(0.75);
            return { type: 'check' };
          }
          if (canBarrel && canRaiseNow() && rng() < bluffFreq) return doRaise(0.55 + rng() * 0.25);
          if (eq >= 0.45 && canRaiseNow() && rng() < 0.4) return doRaise(0.5);
          return { type: 'check' };
        }
        // 面对下注：有赔率就跟，没赔率就考虑再加注偷
        if (eq >= potOdds + 0.03) {
          if (L.canRaise && (eq > 0.74 || (info.outs >= 9 && rng() < 0.4)) && canRaiseNow()) return doRaise(1.0);
          return { type: 'call' };
        }
        if (canBarrel && canRaiseNow() && rng() < 0.26) {
          hand._bluffStreak[seatIdx] = bluffStreak + 1;
          return doRaise(0.9);
        }
        if (toCall <= bb * 1.5 && eq > 0.28) return { type: 'call' };
        return giveUp();
      }

      case 'lag': {
        if (!facingBet) {
          if (eq > 0.74 && canRaiseNow()) return doRaise(1.05);
          if ((eq >= 0.30 || info.outs >= 7) && canRaiseNow()) return doRaise(0.8);
          return { type: 'check' };
        }
        if (eq >= 0.5 && canRaiseNow()) {
          hand._bluffStreak[seatIdx] = bluffStreak + 1;
          return doRaise(1.0);
        }
        if (eq >= potOdds - 0.03 && eq > 0.2) {
          if (L.canRaise && info.outs >= 8 && rng() < 0.6 && canRaiseNow()) return doRaise(1.1);
          return { type: 'call' };
        }
        if (toCall <= bb && eq > 0.18) return { type: 'call' };
        return giveUp();
      }

      default: { // gto
        const needCall = potOdds + (toCall > pot * 0.75 ? 0.12 : 0.06);
        if (!facingBet) {
          if (eq >= 0.62 && eq >= fair * 1.55 && canRaiseNow()) return doRaise(0.6 + (eq > 0.85 ? 0.25 : 0));
          if (info.outs >= 9 && eq >= 0.42 && canRaiseNow() && rng() < 0.22) return doRaise(0.5);
          return { type: 'check' };
        }
        if (eq >= 0.70 && eq >= potOdds + 0.28 && canRaiseNow() && raisesSoFar < 3) return doRaise(0.85);
        if (eq >= needCall && eq >= 0.16) return { type: 'call' };
        if (toCall <= bb && eq >= potOdds + 0.02) return { type: 'call' };
        return giveUp();
      }
    }
  }

  /* ---- 把决策收敛到当前合法动作，绝不产生非法下注 ---- */
  function sanitize(action, L) {
    if (!L) return null;
    const fallback = L.canCheck ? { type: 'check' } : (L.canCall ? { type: 'call' } : { type: 'fold' });
    if (!action || !action.type) return fallback;
    if (action.type === 'raise') {
      if (!L.canRaise) return fallback;
      let amt = Math.round(Number(action.amount) || L.minRaiseTo);
      if (!isFinite(amt)) amt = L.minRaiseTo;
      if (L.maxRaiseTo < L.minRaiseTo) amt = L.maxRaiseTo;
      else amt = Math.max(L.minRaiseTo, Math.min(L.maxRaiseTo, amt));
      return { type: 'raise', amount: amt };
    }
    if (action.type === 'call') return L.canCall ? { type: 'call' } : fallback;
    if (action.type === 'check') return L.canCheck ? { type: 'check' } : fallback;
    if (action.type === 'fold') return { type: 'fold' };
    return fallback;
  }

  function decide(table, hand, seatIdx, opts) {
    const L = hand.legalActions(seatIdx);
    if (!L) return null;
    let action = null;
    try {
      action = decideCore(table, hand, seatIdx, opts);
    } catch (e) {
      if (opts && typeof opts.onError === 'function') opts.onError(e);
      action = null;
    }
    return sanitize(action, L);
  }

  root.AI = { decide: decide, analyze: analyze, positionOf: positionOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.AI;
})(typeof globalThis !== 'undefined' ? globalThis : this);