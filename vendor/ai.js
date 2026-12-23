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

  // 翻前手牌的结构性潜力（对子/同花/连张/高张），用于便宜赔率下的边缘牌看翻
  function preflopPotential(hole) {
    const a = hole && hole[0], b = hole && hole[1];
    if (!a || !b) return { pair: false, suited: false, connected: false, high: false, good: false };
    const pair = a.r === b.r;
    const suited = a.s === b.s;
    const hi = Math.max(a.r, b.r);
    const lo = Math.min(a.r, b.r);
    const connected = (hi - lo) <= 4;
    const high = hi >= 11;
    return { pair: pair, suited: suited, connected: connected, high: high, good: pair || suited || connected || high };
  }

  // 公共牌纹理：是否成对、同花面、连张面（影响强牌保护与吓人牌面施压）
  function boardTexture(board) {
    board = board || [];
    const rankCnt = {}, suitCnt = {};
    for (const c of board) {
      rankCnt[c.r] = (rankCnt[c.r] || 0) + 1;
      suitCnt[c.s] = (suitCnt[c.s] || 0) + 1;
    }
    const paired = Object.keys(rankCnt).some(r => rankCnt[r] >= 2);
    const flushBoard = Object.keys(suitCnt).some(s => suitCnt[s] >= 3);
    const ranks = Object.keys(rankCnt).map(Number).sort((x, y) => x - y);
    let connected = false;
    for (let i = 1; i < ranks.length; i++) {
      if (ranks[i] - ranks[i - 1] <= 2) { connected = true; break; }
    }
    const high = ranks.some(r => r >= 13);
    return { paired: paired, flushBoard: flushBoard, connected: connected, high: high,
      wet: paired || flushBoard || connected };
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
    const foldedCount = hand.ss.filter(s => s.folded).length;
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

    // 筹码厚度、牌面纹理、街序、本街是否先过牌
    const stackBB = (seat.chips || 0) / bb;
    const shortStack = stackBB < 12;
    const longStack = stackBB > 40;
    const wet = boardTexture(hand.board);
    const streetIdx = P.STREETS.indexOf(hand.street);
    const checkedBefore = !!facingBet && ss.lastAction === '过牌';

    // 对手姿态：小注/本街几乎没有连续动作/前面已有人弃牌，视为偏弱或不愿投入
    const smallBet = facingBet && potOdds <= 0.22;
    const oppWeak = facingBet && (smallBet || (toCall <= bb * 2 && hand.actionsThisStreet <= 2)) && nOpp <= 3;
    const oppStrong = facingBet && (potOdds >= 0.4 || hand.actionsThisStreet >= 4);

    // 牌力档位
    const strongNow = eq >= 0.70 || info.isStrongMade;
    const monster = eq >= 0.85 || info.isMonster;
    const semiBluff = info.madeCat < 2 &&
      (info.outs >= 6 || (info.flushDraw && info.outs >= 4) || (eq >= 0.34 && eq < 0.56));
    const potential = preflopPotential(ss.cards);

    // 本局该座位的诈唬连续枪记录
    hand._bluffStreak = hand._bluffStreak || {};
    const bluffStreak = hand._bluffStreak[seatIdx] || 0;

    const raisesSoFar = hand.actionsThisStreet;

    function canRaiseNow() {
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

    function rrange(a, b) { return a + rng() * (b - a); }
    // 下注尺度随机化：强牌在小/中/大/超池之间分布，避免固定档位被反读
    function sizeStrong() {
      const r = rng();
      if (shortStack) {
        return r < 0.5 ? rrange(0.8, 1.05) : rrange(1.05, 1.3);
      }
      if (monster) {
        if (r < 0.2) return rrange(0.55, 0.78);
        if (r < 0.82) return rrange(0.78, 1.05);
        return rrange(1.05, 1.32);
      }
      if (r < 0.22) return rrange(0.45, 0.66);
      if (r < 0.8) return rrange(0.66, 0.95);
      return rrange(0.95, 1.25);
    }
    function sizeSemi() {
      if (shortStack) return rrange(0.8, 1.1);
      const r = rng();
      return r < 0.78 ? rrange(0.5, 0.85) : rrange(0.85, 1.12);
    }
    function sizeBluff() {
      if (shortStack) return rrange(0.75, 1.05);
      const r = rng();
      if (r < 0.2) return rrange(0.4, 0.56);
      if (r < 0.85) return rrange(0.56, 0.86);
      return rrange(0.95, 1.25);
    }
    function sizeOver() { return rrange(1.15, 1.5); }

    // 强牌在无人下注时是否先藏一手（过牌埋伏）
    function wantSlowPlay() {
      if (facingBet || !strongNow) return false;
      let p = monster ? 0.34 : 0.42;
      if (pid === 'lag') p -= 0.12;
      if (pid === 'rock') p += 0.18;
      if (pid === 'bluff') p += 0.04;
      if (nOpp >= 3) p += 0.14;          // 多人池等底池变厚
      if (pos === 'late') p += 0.08;     // 位置好更愿意等
      if (wet) p -= 0.18;                // 牌面湿润要防听牌，不宜一直藏
      if (shortStack) p -= 0.2;          // 短码没空间慢打
      if (longStack) p += 0.04;
      if (streetIdx >= 2) p -= 0.05;     // 河牌继续藏容易丢价值
      return rng() < clamp(p, 0.06, 0.62);
    }

    // 先过牌、对手下注后的反加（过牌-加注）；强牌或半诈唬各有概率
    function checkRaiseAction() {
      if (!checkedBefore || !facingBet || !L.canRaise || raisesSoFar >= 3) return null;
      if (strongNow) {
        let p = monster ? 0.68 : 0.54;
        if (pid === 'lag') p += 0.08;
        if (pid === 'rock') p -= 0.18;
        if (pid === 'bluff') p += 0.05;
        if (nOpp >= 3) p += 0.08;
        if (wet) p += 0.08;
        if (oppWeak) p += 0.12;
        if (oppStrong) p -= 0.1;
        if (shortStack) p -= 0.12;
        if (rng() < clamp(p, 0.12, 0.82)) return doRaise(sizeStrong());
      } else if (pid !== 'rock' && (semiBluff || eq >= 0.42)) {
        let p = oppWeak ? 0.34 : 0.14;
        if (bluffStreak >= 1) p *= 0.6;
        if (rng() < p) {
          hand._bluffStreak[seatIdx] = bluffStreak + 1;
          return doRaise(sizeSemi());
        }
      }
      return null;
    }

    // 翻前便宜边缘牌：赔率、人数、位置、结构潜力、筹码厚度共同决定是否多看一眼
    function cheapEdgeCall() {
      if (!facingBet) return false;
      if (pid === 'rock') {
        // 铁公鸡仍最紧：只在几乎免费、位置好、且有结构潜力时松一点点
        return potOdds <= 0.06 && pos === 'late' &&
          (potential.pair || potential.suited || potential.connected) && ratio >= 0.7;
      }
      const multi = nOpp >= 2;
      const goodPos = pos !== 'early';
      if (!multi && !goodPos) {
        return potOdds <= 0.05 && ratio >= 0.95;
      }
      if (potOdds <= 0.10 && (potential.good || ratio >= 0.8)) return ratio >= 0.55;
      if (potOdds <= 0.15 && (multi || pos === 'late') && (potential.good || ratio >= 0.85)) return ratio >= 0.64;
      if (shortStack && potOdds <= 0.18 && ratio >= 0.8) return true;
      return false;
    }

    // 翻后极便宜的跟注（小注/免费牌），给听牌和边缘牌一点机会
    function cheapPostflopCall() {
      if (!facingBet) return false;
      if (pid === 'rock') return potOdds <= 0.05 && info.outs >= 4;
      if (potOdds <= 0.06) return true;
      if (potOdds <= 0.12 && (info.outs >= 5 || semiBluff)) return true;
      if (potOdds <= 0.18 && eq >= 0.32) return true;
      return false;
    }

    // 半诈唬主动进攻（有补牌/中等胜率的牌去偷池，而不是纯空气）
    function semiOpenAction() {
      if (facingBet || !L.canRaise || raisesSoFar >= 4) return null;
      if (strongNow) return null;
      let freq = pid === 'lag' ? 0.62 : pid === 'bluff' ? 0.58 : pid === 'gto' ? 0.4 : 0;
      if (shortStack) freq *= 0.8;
      if (nOpp >= 3) freq *= 0.8;
      if (semiBluff && rng() < freq) return doRaise(sizeSemi());
      return null;
    }

    // 偶尔的反常超池施压：少人池、后两条街、牌面有威慑、自身不是强牌
    function overbetAction(rare) {
      if (facingBet || !L.canRaise || raisesSoFar >= 3) return null;
      if (nOpp > 2 || streetIdx < 1 || strongNow) return null;
      if (!wet && rng() < 0.6) return null;
      if (rng() < rare) return doRaise(sizeOver());
      return null;
    }

    function openSize(base) { return base + rrange(-0.3, 0.5); }
    function threeBetSize(base) { return base + rrange(-0.2, 0.35); }

    /* ---------------- 翻牌前 ---------------- */
    if (pre) {
      const openThresholds = { early: 1.55, mid: 1.38, late: 1.25 };
      const openTh = openThresholds[pos];

      switch (pid) {
        case 'rock': {
          if (ratio >= 1.45) {
            if (!facingRaise && L.canRaise && rng() < 0.55) return doOpen(openSize(3));
            return { type: 'call' };
          }
          if (cheapEdgeCall()) return { type: 'call' };
          return giveUp();
        }
        case 'bluff': {
          if (facingRaise) {
            if (ratio >= 1.60 && canRaiseNow()) return do3Bet(threeBetSize(2.6));
            if (ratio >= 0.82 || potOdds <= 0.16) return { type: 'call' };
            if (L.canRaise && pos === 'late' && rng() < 0.22) return do3Bet(threeBetSize(2.4));
            if (cheapEdgeCall()) return { type: 'call' };
            return giveUp();
          }
          if (ratio >= 0.85 || (pos === 'late' && rng() < 0.42)) {
            if (canRaiseNow()) return doOpen(openSize(3 + (rng() < 0.4 ? 1 : 0)));
          }
          if (ratio >= 0.60 || (potOdds < 0.10 && ratio > 0.5)) return { type: 'call' };
          if (cheapEdgeCall()) return { type: 'call' };
          return giveUp();
        }
        case 'lag': {
          if (facingRaise) {
            if (ratio >= 1.30 && canRaiseNow()) return do3Bet(threeBetSize(2.8));
            if (ratio >= 0.72 || (potOdds <= 0.20 && ratio >= 0.60)) return { type: 'call' };
            if (cheapEdgeCall()) return { type: 'call' };
            return giveUp();
          }
          if (ratio >= 0.95 && canRaiseNow()) return doOpen(openSize(3.5));
          if (ratio >= 0.65) return { type: 'call' };
          if (pos === 'late' && potOdds <= 0.10) return { type: 'call' };
          if (cheapEdgeCall()) return { type: 'call' };
          return giveUp();
        }
        default: { // gto
          if (facingRaise) {
            if (ratio >= 1.80 && canRaiseNow()) return do3Bet(threeBetSize(3));
            if (ratio >= 1.30) return { type: 'call' };
            if (potOdds <= 0.24 && ratio >= 1.10) return { type: 'call' };
            if (cheapEdgeCall()) return { type: 'call' };
            return giveUp();
          }
          if (ratio >= openTh && canRaiseNow()) return doOpen(openSize(3));
          if (ratio >= openTh - 0.35) return { type: 'call' };
          if (potOdds <= 0.20 && ratio >= 0.95) return { type: 'call' };
          if (cheapEdgeCall()) return { type: 'call' };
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
        if (!formed) {
          if (cheapPostflopCall()) return { type: 'call' };
          return giveUp();
        }
        const cr = checkRaiseAction();
        if (cr) return cr;
        // 成型就死跟到底：任何注都跟（含全下），两对以上才主动加一次
        if (facingBet) {
          if (L.canRaise && info.madeCat >= 2 && rng() < 0.35 && raisesSoFar < 2) {
            return doRaise(sizeStrong());
          }
          return { type: 'call' };
        }
        if (L.canRaise && info.madeCat >= 2 && rng() < 0.5) {
          if (wantSlowPlay()) return { type: 'check' };
          return doRaise(sizeStrong());
        }
        return { type: 'check' };
      }

      case 'bluff': {
        const canBarrel = streetIdx < 2 ? (bluffStreak < 2) : (bluffStreak < 3);
        let bluffFreq = nOpp <= 2 ? 0.62 : nOpp <= 4 ? 0.4 : 0.22;
        // 对手示弱时更愿意施压；大注/多人/已被跟过则收敛，减少硬开第三枪
        if (oppWeak) bluffFreq = Math.min(0.85, bluffFreq + 0.12);
        if (oppStrong) bluffFreq *= 0.7;
        if (bluffStreak >= 1) bluffFreq *= 0.75;

        const cr = checkRaiseAction();
        if (cr) return cr;

        if (!facingBet) {
          if (info.madeCat >= 5 || eq > 0.72) {
            if (wantSlowPlay() && L.canCheck) return { type: 'check' };
            if (canRaiseNow()) return doRaise(sizeStrong());
            return { type: 'check' };
          }
          const semi = semiOpenAction();
          if (semi) return semi;
          const over = overbetAction(0.09);
          if (over) return over;
          if (canBarrel && canRaiseNow() && rng() < bluffFreq) {
            hand._bluffStreak[seatIdx] = bluffStreak + 1;
            return doRaise(sizeBluff());
          }
          if (eq >= 0.45 && canRaiseNow() && rng() < 0.4) return doRaise(sizeSemi());
          return { type: 'check' };
        }
        // 面对下注：有赔率就跟，没赔率就考虑再加注偷
        if (eq >= potOdds + 0.03) {
          if (L.canRaise && (eq > 0.74 || (info.outs >= 9 && rng() < 0.4)) && canRaiseNow()) {
            return doRaise(sizeStrong());
          }
          if (semiBluff && L.canRaise && canRaiseNow() && rng() < 0.3) {
            hand._bluffStreak[seatIdx] = bluffStreak + 1;
            return doRaise(sizeSemi());
          }
          return { type: 'call' };
        }
        const pushFreq = (canBarrel && oppWeak) ? 0.34 : (canBarrel ? 0.2 : 0);
        if (pushFreq > 0 && canRaiseNow() && rng() < pushFreq) {
          hand._bluffStreak[seatIdx] = bluffStreak + 1;
          return doRaise(sizeBluff());
        }
        if (cheapPostflopCall()) return { type: 'call' };
        if (toCall <= bb * 1.5 && eq > 0.28) return { type: 'call' };
        return giveUp();
      }

      case 'lag': {
        const cr = checkRaiseAction();
        if (cr) return cr;
        if (!facingBet) {
          if (eq > 0.74 && canRaiseNow()) {
            if (wantSlowPlay()) return { type: 'check' };
            return doRaise(sizeStrong());
          }
          const semi = semiOpenAction();
          if (semi) return semi;
          if ((eq >= 0.30 || info.outs >= 7) && canRaiseNow()) return doRaise(sizeSemi());
          return { type: 'check' };
        }
        if (eq >= 0.5 && canRaiseNow()) {
          hand._bluffStreak[seatIdx] = bluffStreak + 1;
          return doRaise(sizeStrong());
        }
        if (eq >= potOdds - 0.03 && eq > 0.2) {
          if (L.canRaise && info.outs >= 8 && rng() < 0.6 && canRaiseNow()) return doRaise(sizeSemi());
          return { type: 'call' };
        }
        if (cheapPostflopCall()) return { type: 'call' };
        if (toCall <= bb && eq > 0.18) return { type: 'call' };
        return giveUp();
      }

      default: { // gto
        const needCall = potOdds + (toCall > pot * 0.75 ? 0.12 : 0.06);
        const cr = checkRaiseAction();
        if (cr) return cr;
        if (!facingBet) {
          if (eq >= 0.62 && eq >= fair * 1.55 && canRaiseNow()) {
            if (wantSlowPlay()) return { type: 'check' };
            return doRaise(sizeStrong());
          }
          const semi = semiOpenAction();
          if (semi) return semi;
          const over = overbetAction(0.04);
          if (over) return over;
          if (info.outs >= 9 && eq >= 0.42 && canRaiseNow() && rng() < 0.22) return doRaise(sizeSemi());
          return { type: 'check' };
        }
        if (eq >= 0.70 && eq >= potOdds + 0.28 && canRaiseNow() && raisesSoFar < 3) return doRaise(sizeStrong());
        if (semiBluff && L.canRaise && canRaiseNow() && eq >= potOdds + 0.05 && rng() < 0.22) {
          return doRaise(sizeSemi());
        }
        if (eq >= needCall && eq >= 0.16) return { type: 'call' };
        if (cheapPostflopCall()) return { type: 'call' };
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
