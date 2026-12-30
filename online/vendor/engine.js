/* 德州扑克核心引擎：牌型评估 / 下注规则 / 边池结算
   纯逻辑，不依赖 DOM，可在 Node 中直接加载自测。 */
(function (root) {
  'use strict';

  const SUITS = ['s', 'h', 'd', 'c'];
  const SUIT_SYM = { s: '♠', h: '♥', d: '♦', c: '♣' };
  const RANK_SYM = { 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
  const HAND_NAMES = ['高牌', '一对', '两对', '三条', '顺子', '同花', '葫芦', '四条', '同花顺'];

  function makeDeck() {
    const d = [];
    for (const s of SUITS) for (let r = 2; r <= 14; r++) d.push({ r: r, s: s });
    return d;
  }

  function cardText(c) { return RANK_SYM[c.r] + SUIT_SYM[c.s]; }
  function cardsText(cs) { return cs.map(cardText).join(' '); }

  function shuffle(arr, rng) {
    rng = rng || Math.random;
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }

  /* ---------- 牌型评估（5~7 张直接求最强五张） ---------- */
  function eval7(cards) {
    const cnt = new Array(15).fill(0);
    const suitRanks = { s: [], h: [], d: [], c: [] };
    for (let i = 0; i < cards.length; i++) {
      cnt[cards[i].r]++;
      suitRanks[cards[i].s].push(cards[i].r);
    }

    // 同花 / 同花顺
    let flushSuit = null, flushLen = 0;
    for (const s of SUITS) if (suitRanks[s].length > flushLen) { flushLen = suitRanks[s].length; flushSuit = s; }
    let flushRanks = null;
    if (flushLen >= 5) {
      flushRanks = suitRanks[flushSuit].slice().sort(function (a, b) { return b - a; });
      const set = suitRanks[flushSuit];
      let sf = 0;
      for (let hi = 14; hi >= 5; hi--) {
        let ok = true;
        for (let k = 0; k < 5; k++) if (set.indexOf(hi - k) < 0) { ok = false; break; }
        if (ok) { sf = hi; break; }
      }
      if (sf) return { cat: 8, tie: [sf] };
    }

    const quads = [], trips = [], pairs = [];
    for (let r = 14; r >= 2; r--) {
      if (cnt[r] === 4) quads.push(r);
      else if (cnt[r] === 3) trips.push(r);
      else if (cnt[r] === 2) pairs.push(r);
    }

    const all = [];
    for (let r = 14; r >= 2; r--) for (let i = 0; i < cnt[r]; i++) all.push(r);

    function kick(exclude, n) {
      const out = [];
      for (let i = 0; i < all.length; i++) {
        if (exclude.indexOf(all[i]) >= 0) continue;
        out.push(all[i]);
        if (out.length === n) break;
      }
      return out;
    }

    if (quads.length) return { cat: 7, tie: [quads[0]].concat(kick([quads[0]], 1)) };

    if (trips.length) {
      let second = 0;
      if (trips.length >= 2) second = Math.max(second, trips[1]);
      if (pairs.length >= 1) second = Math.max(second, pairs[0]);
      if (second) return { cat: 6, tie: [trips[0], second] };
    }

    if (flushRanks) return { cat: 5, tie: flushRanks.slice(0, 5) };

    const present = {};
    let minR = 15, maxR = 0;
    for (let r = 2; r <= 14; r++) if (cnt[r] > 0) { present[r] = true; if (r < minR) minR = r; if (r > maxR) maxR = r; }
    let sHigh = 0;
    for (let hi = Math.min(14, maxR); hi >= 5; hi--) {
      if (present[hi] && present[hi - 1] && present[hi - 2] && present[hi - 3] && present[hi - 4]) { sHigh = hi; break; }
    }
    if (!sHigh && present[14] && present[5] && present[4] && present[3] && present[2]) sHigh = 5;
    if (sHigh) return { cat: 4, tie: [sHigh] };

    if (trips.length) return { cat: 3, tie: [trips[0]].concat(kick([trips[0]], 2)) };

    if (pairs.length >= 2) {
      const p1 = pairs[0], p2 = pairs[1];
      return { cat: 2, tie: [p1, p2].concat(kick([p1, p2], 1)) };
    }
    if (pairs.length === 1) return { cat: 1, tie: [pairs[0]].concat(kick([pairs[0]], 3)) };

    return { cat: 0, tie: all.slice(0, 5) };
  }

  function cmpHand(a, b) {
    if (a.cat !== b.cat) return a.cat - b.cat;
    const n = Math.max(a.tie.length, b.tie.length);
    for (let i = 0; i < n; i++) {
      const x = a.tie[i] || 0, y = b.tie[i] || 0;
      if (x !== y) return x - y;
    }
    return 0;
  }

  function handName(h) {
    if (!h) return '';
    if (h.cat === 8) return h.tie[0] === 14 ? '皇家同花顺' : '同花顺';
    if (h.cat === 6 || h.cat === 2) return HAND_NAMES[h.cat];
    return HAND_NAMES[h.cat];
  }

  /* ---------- 随机与胜率模拟 ---------- */
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const equityCache = new Map();

  function equityKey(hole, board, nOpp) {
    const a = hole.map(function (c) { return c.r * 4 + SUITS.indexOf(c.s); }).sort(function (x, y) { return x - y; }).join(',');
    const b = board.map(function (c) { return c.r * 4 + SUITS.indexOf(c.s); }).sort(function (x, y) { return x - y; }).join(',');
    return a + '|' + b + '|' + nOpp;
  }

  // 对抗 nOpp 个随机手牌的胜率（平局按半注计）
  function simulateEquity(hole, board, nOpp, iters, rng) {
    if (nOpp <= 0) return 1;
    iters = iters || 260;
    rng = rng || Math.random;
    const key = equityKey(hole, board, nOpp);
    const cached = equityCache.get(key);
    if (cached !== undefined && iters <= 260) return cached;

    const knownIds = {};
    for (const c of hole) knownIds[c.r + c.s] = true;
    for (const c of board) knownIds[c.r + c.s] = true;
    const deck = makeDeck().filter(function (c) { return !knownIds[c.r + c.s]; });

    const needBoard = 5 - board.length;
    const nDraw = needBoard + nOpp * 2;
    let win = 0, tie = 0;

    for (let it = 0; it < iters; it++) {
      for (let i = 0; i < nDraw; i++) {
        const j = i + Math.floor(rng() * (deck.length - i));
        const t = deck[i]; deck[i] = deck[j]; deck[j] = t;
      }
      const b = board.concat(deck.slice(0, needBoard));
      const mine = eval7(hole.concat(b));
      let beaten = false, tieFlag = false;
      for (let o = 0; o < nOpp; o++) {
        const opp = [deck[needBoard + o * 2], deck[needBoard + o * 2 + 1]];
        if (!opp[0] || !opp[1]) { beaten = true; break; }
        const oh = eval7(opp.concat(b));
        const c = cmpHand(mine, oh);
        if (c < 0) { beaten = true; break; }
        if (c === 0) tieFlag = true;
      }
      if (beaten) continue;
      if (tieFlag) tie++; else win++;
    }
    const v = win / iters + (tie / iters) * 0.5;
    if (equityCache.size > 800) equityCache.clear();
    equityCache.set(key, v);
    return v;
  }

  // 已知各家底牌时的胜率（全下摊牌用）：公共牌还差的张数枚举得完就直接算，枚举不完走蒙特卡洛
  function equityKnown(holes, board, opts) {
    opts = opts || {};
    const heads = (holes || []).filter(function (h) { return h && h.cards && h.cards.length === 2; });
    const out = {};
    heads.forEach(function (h) { out[h.seat] = 0; });
    if (!heads.length) return out;
    if (heads.length === 1) { out[heads[0].seat] = 1; return out; }

    const known = {};
    heads.forEach(function (h) { h.cards.forEach(function (c) { known[c.r + c.s] = true; }); });
    const base = (board || []).slice();
    base.forEach(function (c) { known[c.r + c.s] = true; });
    const deck = makeDeck().filter(function (c) { return !known[c.r + c.s]; });
    const need = Math.max(0, 5 - base.length);
    const tallies = new Array(heads.length).fill(0);
    let total = 0;

    function tally(fullBoard) {
      const hands = [];
      for (let i = 0; i < heads.length; i++) hands.push(eval7(heads[i].cards.concat(fullBoard)));
      let best = hands[0];
      for (let i = 1; i < hands.length; i++) if (cmpHand(hands[i], best) > 0) best = hands[i];
      let n = 0;
      const win = [];
      for (let i = 0; i < hands.length; i++) {
        if (cmpHand(hands[i], best) === 0) { n++; win.push(i); }
      }
      for (const i of win) tallies[i] += 1 / n;
      total++;
    }

    function chooseCount(n, k) {
      if (k < 0 || k > n) return 0;
      let r = 1;
      for (let i = 0; i < k; i++) r = r * (n - i) / (i + 1);
      return Math.round(r);
    }

    const combos = need === 0 ? 1 : chooseCount(deck.length, need);
    if (combos <= 6000) {
      if (need === 0) tally(base);
      else {
        const pick = new Array(need);
        const rec = function (start, depth) {
          if (depth === need) {
            const fb = base.slice();
            for (let i = 0; i < need; i++) fb.push(deck[pick[i]]);
            tally(fb);
            return;
          }
          for (let i = start; i <= deck.length - (need - depth); i++) { pick[depth] = i; rec(i + 1, depth + 1); }
        };
        rec(0, 0);
      }
    } else {
      const rng = opts.rng || Math.random;
      const iters = opts.iters || (heads.length <= 2 ? 20000 : 12000);
      const arr = deck.slice();
      for (let it = 0; it < iters; it++) {
        for (let i = 0; i < need; i++) {
          const j = i + Math.floor(rng() * (arr.length - i));
          const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
        }
        tally(base.concat(arr.slice(0, need)));
      }
    }
    heads.forEach(function (h, i) { out[h.seat] = total ? tallies[i] / total : 0; });
    return out;
  }

  /* ---------- 落后一方的「反超牌」 ---------- */
  // 返回 { seat: [{ rank: 11 }, { suit: 'd' }] }：下一张牌就能反超的那些牌，
  // 顺子听牌按点数给，同花听牌按花色给（一张牌代表一种出路）。
  // eq 传进来时按胜率判断谁落后；不传就按当前牌力判断。
  function outsKnown(holes, board, eq) {
    const out = {};
    const heads = (holes || []).filter(function (h) { return h && h.cards && h.cards.length === 2; });
    const base = (board || []).slice();
    if (heads.length < 2 || base.length >= 5) return out;
    const cur = {};
    heads.forEach(function (h) { cur[h.seat] = eval7(h.cards.concat(base)); });

    let behind;
    if (eq) {
      let maxEq = 0;
      heads.forEach(function (h) { maxEq = Math.max(maxEq, eq[h.seat] || 0); });
      // 胜率 0 的人不提示，已经领先的人也不提示
      behind = heads.filter(function (h) {
        const v = eq[h.seat] || 0;
        return v > 0.0005 && v < maxEq - 0.02;
      });
    } else {
      let best = heads[0];
      heads.forEach(function (h) { if (cmpHand(cur[h.seat], cur[best.seat]) > 0) best = h; });
      behind = heads.filter(function (h) { return h.seat !== best.seat; });
    }
    if (!behind.length) return out;

    const known = {};
    heads.forEach(function (h) { h.cards.forEach(function (c) { known[c.r + c.s] = true; }); });
    base.forEach(function (c) { known[c.r + c.s] = true; });
    const deck = makeDeck().filter(function (c) { return !known[c.r + c.s]; });

    behind.forEach(function (h) {
      const before = cur[h.seat];
      const wasFlush = before.cat === 5 || before.cat === 8;
      const rankCnt = {}, suitCnt = {};
      deck.forEach(function (c) {
        const b2 = base.concat([c]);
        const mine = eval7(h.cards.concat(b2));
        if (cmpHand(mine, before) <= 0) return;           // 这张牌没让自己变强
        for (let k = 0; k < heads.length; k++) {
          const o = heads[k];
          if (o.seat === h.seat) continue;
          if (cmpHand(eval7(o.cards.concat(b2)), mine) > 0) return;   // 强了但还是输
        }
        const isFlush = mine.cat === 5 || mine.cat === 8;
        if (isFlush && !wasFlush) suitCnt[c.s] = (suitCnt[c.s] || 0) + 1;
        else rankCnt[c.r] = (rankCnt[c.r] || 0) + 1;
      });
      const chips = [];
      const suitKeys = Object.keys(suitCnt).sort(function (a, b) { return suitCnt[b] - suitCnt[a]; });
      if (suitKeys.length) chips.push({ suit: suitKeys[0] });
      const rankKeys = Object.keys(rankCnt).map(Number)
        .sort(function (a, b) { return rankCnt[b] - rankCnt[a] || b - a; });
      rankKeys.slice(0, 2).forEach(function (r) { if (chips.length < 3) chips.push({ rank: r }); });
      if (chips.length) out[h.seat] = chips;
    });
    return out;
  }

  /* ---------- 底池分层：主池 / 边池1 / 边池2 …… ---------- */
  // 按投入档位切层：最低那一层是所有跟到的人都够资格的，就是主池；
  // 每翻过一个全下档位再切一层，从第二层起依次是边池 1、边池 2……
  // 只有一个人掏的那一层属于「没人跟的注」，原路退回，不算池子。
  function splitPots(ss) {
    const commits = ss.map(function (s) { return s.commit; });
    const levels = Array.from(new Set(commits.filter(function (c) { return c > 0; }))).sort(function (a, b) { return a - b; });
    const layers = [];
    let prev = 0;
    for (const lv of levels) {
      let amount = 0;
      const payers = [];
      for (let i = 0; i < ss.length; i++) {
        const c = Math.max(0, Math.min(commits[i], lv) - Math.min(commits[i], prev));
        if (c > 0) { amount += c; payers.push({ seat: i, amount: c }); }
      }
      if (amount > 0) {
        layers.push({
          cap: lv,
          prev: prev,
          amount: amount,
          payers: payers,
          eligible: ss.filter(function (s) { return !s.folded && s.commit >= lv; }).map(function (s) { return s.seat; })
        });
      }
      prev = lv;
    }
    let mainDone = false, sideNo = 0;
    layers.forEach(function (L) {
      // 只有一个活人够资格、而且这一层也只有他自己掏钱 → 没人跟的注，退回
      const others = L.eligible.length === 1
        ? L.payers.filter(function (p) { return p.seat !== L.eligible[0]; })
        : L.payers;
      L.refund = (L.eligible.length === 0) || (L.eligible.length === 1 && others.length === 0);
    });
    // 相邻两层的「够资格的人」完全一样时并成一层：
    // 例如 SB 弃牌留下的死盲，会让 10 以下和 10 以上各切一层，
    // 但两层都是同一批活人比牌，分成主池/边池只会让人看不懂
    function sameSeats(a, b) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }
    const merged = [];
    layers.forEach(function (L) {
      const last = merged[merged.length - 1];
      if (last && !last.refund && !L.refund && sameSeats(last.eligible, L.eligible)) {
        last.amount += L.amount;
        last.cap = L.cap;
        L.payers.forEach(function (p) {
          const had = last.payers.filter(function (x) { return x.seat === p.seat; })[0];
          if (had) had.amount += p.amount; else last.payers.push({ seat: p.seat, amount: p.amount });
        });
        return;
      }
      merged.push({
        cap: L.cap, prev: L.prev, amount: L.amount,
        payers: L.payers.map(function (p) { return { seat: p.seat, amount: p.amount }; }),
        eligible: L.eligible.slice(),
        refund: L.refund
      });
    });
    merged.forEach(function (L) {
      if (L.refund) { L.kind = 'refund'; L.label = '未跟注'; return; }
      if (!mainDone) { L.kind = 'main'; L.label = '主池'; mainDone = true; }
      else { sideNo++; L.kind = 'side'; L.label = '边池' + sideNo; }
    });
    return merged;
  }

  /* ---------- 性格定义 ---------- */
  const PERSONALITIES = [
    {
      id: 'gto', name: '保守·GTO', short: 'GTO', color: '#4a9eff',
      desc: '严格按牌力与底池赔率行动，不越线、不送钱'
    },
    {
      id: 'lag', name: '激进·开火', short: '激进', color: '#ff7a4a',
      desc: '牌力或强听牌达标就开枪，持续施压'
    },
    {
      id: 'bluff', name: '诈唬·偷鸡', short: '诈唬', color: '#c273ff',
      desc: '爱在弱面上偷池，被抓也可能再开一枪'
    },
    {
      id: 'rock', name: '铁公鸡·见兔撒鹰', short: '铁鸡', color: '#ffc44d',
      desc: '不成型就弃，成型了死跟到底'
    }
  ];

  const STREETS = ['preflop', 'flop', 'turn', 'river'];
  const STREET_CN = { preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌' };

  // 保险箱：每手按固定概率掉落，金额对玩家隐藏；AI 只知道有保险箱，按均值参与决策
  // 本桌总筹码 ≤ 20 万：箱内 2,000–10,000 之间随机（正好等于 20 万的 1%–5%）
  // > 20 万：按总筹码的 1%–5% 随机，不封顶
  const SAFE_DROP_CHANCE = 0.12;
  const SAFE_MIN = 2000;
  const SAFE_MAX = 10000;
  const SAFE_RICH_LINE = 200000;
  const SAFE_PCT_MIN = 0.01;
  const SAFE_PCT_MAX = 0.05;
  const SAFE_EV = (SAFE_MIN + SAFE_MAX) / 2;

  /* ---------- 牌桌 ---------- */
  class HoldemTable {
    constructor(opts) {
      opts = opts || {};
      const self = this;
      this.sb = opts.sb || 10;
      this.bb = opts.bb || 20;
      // 盲注翻倍开关：默认开启；关闭后始终维持初始 10/20，不随局数翻倍。
      this.blindDouble = opts.blindDouble !== false;
      this.startStack = opts.startStack || 2000;
      this.rng = opts.rng || Math.random;
      this.safeChance = opts.safeChance === undefined ? SAFE_DROP_CHANCE : Math.max(0, Math.min(1, Number(opts.safeChance) || 0));
      this.forceSafe = !!opts.forceSafe;
      this.seats = (opts.seats || []).map(function (s, i) {
        return {
          index: i,
          name: s.name || ('座位' + i),
          isHuman: !!s.isHuman,
          chips: s.chips === undefined ? self.startStack : s.chips,
          personality: s.personality || null,
          hands: 0,
          wins: 0,
          net: 0,
          lastPersonalityId: null
        };
      });
      this.buttonIndex = opts.buttonIndex === undefined ? Math.floor(this.rng() * this.seats.length) : opts.buttonIndex;
      this.handNo = 0;
      this.hand = null;
      this.logs = [];
      this.rebuys = 0;
      this.lastResult = null;
    }

    log(msg, cls) {
      this.logs.push({ hand: this.handNo, msg: msg, cls: cls || '' });
      if (this.logs.length > 400) this.logs.shift();
    }

    seatCount() { return this.seats.length; }

    // 中途退出/存档前作废当前这手牌：把已经下进池子的筹码原样退回各座位
    // 已结算的手牌筹码已经派发，不能再退，只清空牌局对象
    cancelHand() {
      if (!this.hand) return;
      if (!this.hand.ended) {
        for (const ss of this.hand.ss) {
          if (ss && ss.commit > 0) {
            this.seats[ss.seat].chips += ss.commit;
            ss.commit = 0;
          }
        }
      }
      this.hand = null;
      this.lastResult = null;
    }

    assignPersonalities() {
      // 每局为每个 AI 独立随机抽取性格：可能出现全桌同一性格，也可能某种性格无人选中
      for (let i = 0; i < this.seats.length; i++) {
        const s = this.seats[i];
        if (s.isHuman) continue;
        const p = PERSONALITIES[Math.floor(this.rng() * PERSONALITIES.length)];
        s.personality = p;
        s.lastPersonalityId = p.id;
      }
    }

    maybeDropSafe() {
      if (!this.forceSafe && this.rng() >= this.safeChance) return null;
      // 小桌（总筹码 ≤ 20 万）在 2,000–10,000 里随机；大桌按 2%–5% 抽，随筹码水涨船高
      let tableChips = 0;
      for (const s of this.seats) tableChips += Math.max(0, s.chips);
      let raw, ev;
      if (tableChips > SAFE_RICH_LINE) {
        raw = tableChips * (SAFE_PCT_MIN + this.rng() * (SAFE_PCT_MAX - SAFE_PCT_MIN));
        ev = tableChips * (SAFE_PCT_MIN + SAFE_PCT_MAX) / 2;
      } else {
        raw = SAFE_MIN + this.rng() * (SAFE_MAX - SAFE_MIN);
        ev = SAFE_EV;
      }
      const prize = Math.max(SAFE_MIN, Math.round(raw / 10) * 10);
      return { prize: prize, ev: Math.round(ev / 10) * 10, awarded: false, seat: null };
    }

    // 盲注级别：开启翻倍时每 10 局翻倍一次（第 1-10 局 10/20，11-20 局 20/40，依此类推）；
    // 关闭翻倍时固定在初始级别。小盲到 320 封顶（大盲 640），之后不再上涨。
    blindLevel() {
      if (this.blindDouble === false) return 0;
      return Math.max(0, Math.floor((this.handNo - 1) / 10));
    }
    blindSizes() {
      if (this.blindDouble === false) return { sb: 10, bb: 20 };
      var mul = Math.pow(2, this.blindLevel());
      var sb = 10 * mul;
      if (sb > 320) sb = 320;   // 小盲 320 封顶
      return { sb: sb, bb: sb * 2 };
    }
    applyBlinds() {
      const b = this.blindSizes();
      this.sb = b.sb;
      this.bb = b.bb;
      return b;
    }

    startHand() {
      // AI 拥有无限仓库：每局开始前桌面筹码不足带入额（2000）就自动补满；人类由界面走仓库补注
      for (const s of this.seats) {
        if (!s.isHuman && s.chips < this.startStack) {
          const add = this.startStack - s.chips;
          s.chips = this.startStack;
          this.rebuys++;
          this.log(s.name + ' 筹码不足，自动补满 ' + add + '（当前 ' + this.startStack + '）', 'muted');
        }
      }

      this.handNo++;
      this.applyBlinds();
      this.buttonIndex = (this.buttonIndex + 1) % this.seats.length;
      this.assignPersonalities();

      const hand = new Hand(this, { button: this.buttonIndex, handNo: this.handNo });
      this.hand = hand;
      hand.start();
      this.log('—— 第 ' + this.handNo + ' 局开始，庄家 ' + this.seats[this.buttonIndex].name + ' ——', 'hand');
      const safe = this.maybeDropSafe();
      if (safe) {
        hand.safe = safe;
        this.log('【保险箱】桌面掉落保险箱，赢家独得箱内未知筹码', 'safe');
      }

      return hand;
    }

    currentPot() {
      if (!this.hand) return 0;
      return this.hand.ss.reduce(function (a, s) { return a + s.commit; }, 0);
    }

    potBreakdown() {
      if (!this.hand) return [];
      const ss = this.hand.ss;
      const all = splitPots(ss).filter(function (p) { return p.kind !== 'refund'; });
      if (!all.length) return [];
      // 只有「有人全下、并且后面还有人把额度加到超过他的全下额」才拆主池/边池。
      // 正常下注时（各人累计投入不同、还有人没跟注也一样）桌面上只留一个池，数字持续累加
      const allinCap = ss.filter(function (s) { return s.allIn; })
        .map(function (s) { return s.commit; })
        .sort(function (a, b) { return a - b; })[0];
      const over = allinCap != null && ss.some(function (s) {
        return !s.allIn && !s.folded && s.commit > allinCap;
      });
      if (all.length === 1 || !over) {
        const last = all[all.length - 1];
        const sum = all.reduce(function (a, p) { return a + p.amount; }, 0);
        return [{ label: '主池', kind: 'main', amount: sum, cap: last.cap, eligible: last.eligible.length }];
      }
      return all.map(function (p) {
        return { label: p.label, kind: p.kind, amount: p.amount, cap: p.cap, eligible: p.eligible.length };
      });
    }
  }

  /* ---------- 单局 ---------- */
  class Hand {
    constructor(table, opts) {
      this.table = table;
      this.handNo = opts.handNo;
      this.button = opts.button;
      this.street = 'preflop';
      this.board = [];
      this.deck = shuffle(makeDeck(), table.rng);
      this.currentBet = 0;
      this.minRaise = table.bb;
      this.nextToAct = -1;
      this.ended = false;
      this.showdown = null;
      this.result = null;
      this.safe = null;
      this.actionsThisStreet = 0;
      this.sbSeat = (this.button + 1) % table.seats.length;
      this.bbSeat = (this.button + 2) % table.seats.length;
      const self = this;
      this.ss = table.seats.map(function (s, i) {
        return {
          seat: i, cards: [], streetBet: 0, commit: 0, folded: false, allIn: false,
          acted: false, raiseLocked: false, lastAction: null, lastAmount: 0
        };
      });
      this.seqAllin = [];
      this._actionCount = 0;
      // 行动历史（成就判定要用：谁在哪条街做了什么）
      this.actions = [];
    }

    start() {
      const t = this.table;
      // 发牌
      for (let n = 0; n < 2; n++) {
        for (let i = 0; i < t.seats.length; i++) {
          const seat = (this.button + 1 + i) % t.seats.length;
          this.ss[seat].cards.push(this.deck.pop());
        }
      }
      // 天赋系统：人类拿到自然牌之后再判定要不要换成「天赋牌」
      if (typeof t.talentDeal === 'function') {
        try { t.talentDeal(this); } catch (e) { /* 天赋出错不影响发牌 */ }
      }
      this.postBlind(this.sbSeat, t.sb, '小盲');
      this.postBlind(this.bbSeat, t.bb, '大盲');
      this.currentBet = Math.max(this.ss[this.sbSeat].streetBet, this.ss[this.bbSeat].streetBet);
      this.minRaise = t.bb;
      this.nextToAct = this.nextActiveAfter(this.bbSeat);
      if (this.isStreetComplete()) this.advanceStreet();
      else if (this.contenders().length <= 1) this.finishByFold();
    }

    postBlind(seatIdx, amount, label) {
      const s = this.ss[seatIdx];
      const pay = Math.min(amount, this.table.seats[seatIdx].chips);
      this.table.seats[seatIdx].chips -= pay;
      s.streetBet += pay;
      s.commit += pay;
      s.lastAction = label;
      s.lastAmount = pay;
      if (this.table.seats[seatIdx].chips <= 0) { s.allIn = true; s.lastAction = label + '全下'; }
      this.table.log(this.table.seats[seatIdx].name + ' ' + label + ' ' + pay, 'blinds');
    }

    contenders() { return this.ss.filter(function (s) { return !s.folded; }); }

    // 当前的主池 / 边池分层（按投入档位算，谁够资格进这个池子）
    pots() { return splitPots(this.ss); }

    // 主池：最低一层，所有跟到最低投入的人都有资格
    mainPot() {
      const ps = this.pots();
      return ps.filter(function (p) { return p.kind === 'main'; })[0] || null;
    }

    // 全下摊牌用：把街注收进底池（筹码已经记在 commit 里，这里只是清掉桌上的注码球）
    clearBets() {
      for (const s of this.ss) { s.streetBet = 0; s.lastAction = null; s.lastAmount = 0; }
      this.currentBet = 0;
      this.nextToAct = -1;
    }

    // 全下后逐街发牌：一次只推进一条街（翻牌 3 张 / 转牌 1 张 / 河牌 1 张）
    stepStreet() {
      if (this.street === 'river') return null;
      const idx = STREETS.indexOf(this.street);
      const next = STREETS[idx + 1];
      this.street = next;
      if (next === 'flop') { this.deck.pop(); this.board.push(this.deck.pop(), this.deck.pop(), this.deck.pop()); }
      else { this.deck.pop(); this.board.push(this.deck.pop()); }
      this.table.log('【' + STREET_CN[next] + '】公共牌 ' + cardsText(this.board) + '（全下发牌）', 'street');
      return next;
    }

    nextActiveAfter(idx) {
      const n = this.table.seats.length;
      for (let k = 1; k <= n; k++) {
        const i = (idx + k) % n;
        const s = this.ss[i];
        if (!s.folded && !s.allIn) return i;
      }
      return -1;
    }

    isStreetComplete() {
      const self = this;
      const cont = this.contenders();
      if (cont.length <= 1) return true;
      const need = cont.filter(function (s) {
        return !s.allIn && !(s.acted && s.streetBet === self.currentBet);
      });
      if (need.length === 0) return true;
      // 只剩一个人还有筹码可行动，且其已投入已达最高注，也无需继续
      if (need.length === 1) {
        const only = need[0];
        const othersAllIn = cont.filter(function (s) { return !s.folded && !s.allIn && s.seat !== only.seat; }).length === 0;
        if (othersAllIn && only.streetBet === this.currentBet) return true;
      }
      return false;
    }

    legalActions(idx) {
      const s = this.ss[idx];
      if (this.ended || idx !== this.nextToAct || s.folded || s.allIn) return null;
      const chips = this.table.seats[idx].chips;
      const toCall = Math.max(0, this.currentBet - s.streetBet);
      const L = {
        seat: idx,
        toCall: toCall,
        callAmount: Math.min(toCall, chips),
        canCheck: toCall === 0,
        canCall: toCall > 0,
        canFold: true,
        canRaise: false,
        minRaiseTo: 0,
        maxRaiseTo: s.streetBet + chips,
        currentBet: this.currentBet,
        streetBet: s.streetBet,
        pot: this.table.currentPot(),
        street: this.street,
        isAllInShove: false
      };
      const minRaiseTo = this.currentBet + Math.max(this.minRaise, this.table.bb);
      if (!s.raiseLocked && L.maxRaiseTo > this.currentBet) {
        L.canRaise = true;
        L.minRaiseTo = Math.min(minRaiseTo, L.maxRaiseTo);
        L.isAllInShove = L.maxRaiseTo < minRaiseTo;
      }
      return L;
    }

    // 某人最近一次真正投进底池的钱（不限本街），给「适才相戏尔」撤回用
    lastPaid(idx) {
      const acts = this.actions || [];
      for (let i = acts.length - 1; i >= 0; i--) {
        const a = acts[i];
        if (a.seat !== idx) continue;
        let paid = (typeof a.paid === 'number' && a.paid > 0) ? a.paid : 0;
        // 兼容没有 paid 字段的旧记录：只有跟注的 amount 就是实付
        if (!paid && (a.type === 'call' || a.type === 'callallin')) paid = a.amount || 0;
        if (paid > 0) return { amount: paid, street: a.street };
      }
      const s = this.ss[idx];
      return { amount: (s && s.streetBet > 0) ? s.streetBet : 0, street: this.street };
    }

    act(idx, action) {
      if (this.ended) throw new Error('本局已结束');
      const L = this.legalActions(idx);
      if (!L) throw new Error('不是该座位的行动回合');
      const s = this.ss[idx];
      const seatObj = this.table.seats[idx];
      const name = seatObj.name;
      const tag = name;
      this._actionCount++;
      if (this._actionCount > 400) throw new Error('行动次数异常，强制终止');
      const rec = { seat: idx, street: this.street, type: action.type, amount: 0, paid: 0 };

      if (action.type === 'fold') {
        // 冻结弃牌当下的局面：公共牌只取到当前街、仍在局的对手座位。
        // 成就（偷鸡/NICE FOLD）按“弃牌那一刻”的牌力判断，不能用弃牌后继续发出的公共牌反事实比较。
        s.foldStreet = this.street;
        s.foldBoard = this.board.slice();
        var foldOppSeats = [];
        for (var fi = 0; fi < this.ss.length; fi++) {
          if (fi !== idx && !this.ss[fi].folded) foldOppSeats.push(fi);
        }
        s.foldOppSeats = foldOppSeats;
        s.folded = true;
        s.lastAction = '弃牌';
        s.lastAmount = 0;
        s.acted = true;
        rec.type = 'fold';
        this.table.log(tag + ' 弃牌', 'fold');
      } else if (action.type === 'check') {
        if (!L.canCheck) throw new Error('不能过牌');
        s.lastAction = '过牌';
        s.lastAmount = 0;
        s.acted = true;
        rec.type = 'check';
        this.table.log(tag + ' 过牌', 'check');
      } else if (action.type === 'call') {
        if (!L.canCall) throw new Error('无需跟注');
        const pay = Math.min(this.currentBet - s.streetBet, seatObj.chips);
        seatObj.chips -= pay;
        s.streetBet += pay;
        s.commit += pay;
        s.lastAction = '跟注';
        s.lastAmount = pay;
        s.acted = true;
        if (seatObj.chips <= 0) { s.allIn = true; s.lastAction = '跟注全下'; }
        rec.type = s.allIn ? 'callallin' : 'call';
        rec.amount = pay;
        rec.paid = pay;
        this.table.log(tag + ' 跟注 ' + pay + (s.allIn ? '（全下）' : ''), 'call');
      } else if (action.type === 'raise' || action.type === 'allin') {
        if (!L.canRaise) throw new Error('不能加注');
        let raiseTo = action.type === 'allin' ? L.maxRaiseTo : Math.round(action.amount);
        if (!(raiseTo > this.currentBet)) raiseTo = L.minRaiseTo;
        if (raiseTo > L.maxRaiseTo) raiseTo = L.maxRaiseTo;
        const prevBet = this.currentBet;
        const pay = raiseTo - s.streetBet;
        if (pay <= 0) throw new Error('加注金额无效');
        seatObj.chips -= pay;
        s.streetBet = raiseTo;
        s.commit += pay;
        const raiseSize = raiseTo - prevBet;
        const isShortAllIn = s.streetBet + seatObj.chips <= 0 && raiseSize < Math.max(this.minRaise, this.table.bb);
        this.currentBet = Math.max(this.currentBet, raiseTo);
        if (raiseSize >= this.minRaise) this.minRaise = raiseSize;
        if (isShortAllIn) {
          // 短筹码全下不重新打开加注：已行动过的玩家只能跟注
          for (const o of this.ss) if (o.seat !== idx && o.acted && !o.folded && !o.allIn) o.raiseLocked = true;
          this.table.log(tag + ' 全下 ' + raiseTo + '（不足最小加注，不重开加注）', 'raise');
        } else {
          this.table.log(tag + (prevBet > 0 ? ' 加注到 ' : ' 下注 ') + raiseTo + (seatObj.chips <= 0 ? '（全下）' : ''), 'raise');
        }
        s.lastAction = seatObj.chips <= 0 ? '全下' : (prevBet > 0 ? '加注' : '下注');
        s.lastAmount = raiseTo;
        s.acted = true;
        this.lastAggressor = idx;
        if (seatObj.chips <= 0) s.allIn = true;
        rec.type = (action.type === 'allin' || s.allIn) ? 'allin' : 'raise';
        rec.amount = raiseTo;
        rec.paid = pay;
      } else {
        throw new Error('未知动作 ' + action.type);
      }

      if (s.allIn && this.seqAllin.indexOf(idx) < 0) this.seqAllin.push(idx);
      this.actions.push(rec);
      this.actionsThisStreet++;
      this.nextToAct = this.nextActiveAfter(idx);

      if (this.contenders().length <= 1) { this.finishByFold(); return; }
      if (this.isStreetComplete()) this.advanceStreet();
    }

    advanceStreet() {
      const cont = this.contenders();
      if (cont.length <= 1) { this.finishByFold(); return; }
      if (this.street === 'river') { this.doShowdown(); return; }

      // 本街结束后已经没有第二条能下注的线（只剩 0/1 人还有筹码）：牌先不发，
      // 停在当前街让玩家决定剩下的公共牌发几次
      const liveBet = cont.filter(function (s) { return !s.allIn; });
      if (liveBet.length <= 1) { this.requestRunout(); return; }

      // 收池：本街下注并入底池（commit 已累计，只需清零街注）
      for (const s of this.ss) { s.streetBet = 0; s.acted = false; s.raiseLocked = false; s.lastAction = null; s.lastAmount = 0; }
      this.currentBet = 0;
      this.minRaise = this.table.bb;
      this.actionsThisStreet = 0;
      this.lastAggressor = -1;

      const idx = STREETS.indexOf(this.street);
      this.street = STREETS[idx + 1];
      if (this.street === 'flop') { this.deck.pop(); this.board.push(this.deck.pop(), this.deck.pop(), this.deck.pop()); }
      else if (this.street === 'turn' || this.street === 'river') { this.deck.pop(); this.board.push(this.deck.pop()); }

      this.table.log('【' + STREET_CN[this.street] + '】公共牌 ' + cardsText(this.board) + '，底池 ' + this.table.currentPot(), 'street');

      this.nextToAct = this.nextActiveAfter(this.button);
      if (this.nextToAct < 0 || this.isStreetComplete()) {
        // 全部全下，牌还没发完：交给玩家决定发几次
        this.requestRunout();
        return;
      }
    }

    // 全下后不能继续下注：人类还在底池里且牌没发完时，先停下来等选择发牌次数
    requestRunout() {
      if (this.contenders().length <= 1) { this.finishByFold(); return; }
      if (this.board.length >= 5) { this.doShowdown(); return; }
      if (this.awaitRunChoice) { this.nextToAct = -1; return; }
      // 联机版：外部接管发牌次数协商
      if (typeof this.table.onRunout === 'function') {
        this.awaitRunChoice = true;
        this.nextToAct = -1;
        this.table.log('全体全下，等待确认发牌次数', 'muted');
        return;
      }
      const humanIn = !!(this.ss[0] && !this.ss[0].folded && this.ss[0].cards.length === 2);
      if (humanIn) {
        this.awaitRunChoice = true;
        this.nextToAct = -1;
        this.table.log('全部筹码已经压上，等待选择发牌次数', 'muted');
        return;
      }
      this.runOutTimes(1);
    }

    // 只把 N 条牌线算出来，先不结算（界面要逐条发牌、逐条摊牌）
    prepareRuns(n) {
      const runs = Math.max(1, Math.min(3, Math.floor(n) || 1));
      this.awaitRunChoice = false;
      this.runTimes = runs;
      if (this.contenders().length <= 1) { this.finishByFold(); return null; }
      const base = this.board.slice();
      const table = this.table;
      // 每条线从同一份剩余牌堆里重新洗牌，各自「烧一张、发一/三张」
      const stubCards = function (deck) {
        const d = deck.slice();
        const out = [];
        const seq = base.length === 0 ? [3, 1, 1] : (base.length === 3 ? [1, 1] : [1]);
        for (let i = 0; i < seq.length; i++) {
          d.pop();
          for (let k = 0; k < seq[i]; k++) out.push(d.pop());
        }
        return out.slice(0, 5 - base.length);
      };
      const boards = [];
      for (let i = 0; i < runs; i++) {
        const deck = i === 0 ? this.deck.slice() : shuffle(this.deck.slice(), table.rng);
        boards.push(base.concat(stubCards(deck)));
      }
      this.baseBoard = base;
      this.pendingBoards = boards;
      return boards;
    }

    // 把已经算好的 N 条牌线一起结算（界面播完最后一条后调用）
    settleRuns(boards) {
      const runs = boards && boards.length ? boards : this.pendingBoards;
      if (!runs || !runs.length) return;
      this.street = 'river';
      // 桌面停最后一条线上：发完之后不再切回第 1 条线的牌面
      this.board = runs[runs.length - 1].slice();
      this.boards = runs;
      this.pendingBoards = null;
      this.table.log('【全下】底池分成 ' + runs.length + ' 份，发 ' + runs.length + ' 次牌', 'street');
      for (let i = 0; i < runs.length; i++) {
        this.table.log('第 ' + (i + 1) + ' 次公共牌 ' + cardsText(runs[i]), 'street');
      }
      this.doShowdown(runs);
    }

    // 分 N 次发牌：底池按 N 份，每条线各自把公共牌发完、各自比大小（立即结算）
    runOutTimes(n) {
      const runs = Math.max(1, Math.min(3, Math.floor(n) || 1));
      this.awaitRunChoice = false;
      this.runTimes = runs;
      if (this.contenders().length <= 1) { this.finishByFold(); return; }

      if (runs === 1) {
        const self = this;
        while (self.contenders().length > 1 && self.street !== 'river') {
          const idx = STREETS.indexOf(self.street);
          self.street = STREETS[idx + 1];
          if (self.street === 'flop') { self.deck.pop(); self.board.push(self.deck.pop(), self.deck.pop(), self.deck.pop()); }
          else { self.deck.pop(); self.board.push(self.deck.pop()); }
          self.table.log('【' + STREET_CN[self.street] + '】公共牌 ' + cardsText(self.board) +
            '（全下自动发牌）', 'street');
        }
        if (this.contenders().length > 1) this.doShowdown();
        else this.finishByFold();
        return;
      }

      const boards = this.prepareRuns(runs);
      if (!boards) return;
      this.settleRuns(boards);
    }

    finishByFold() {
      const winner = this.contenders()[0];
      this.showdown = null;
      this.settle(winner ? [winner.seat] : []);
    }

    doShowdown(boards) {
      const runs = (boards && boards.length) ? boards : [this.board];
      this.boards = runs.length > 1 ? runs.map(function (b) { return b.slice(); }) : null;
      const cont = this.contenders();
      const self = this;
      // 摊牌按最后一条线算，保证和桌面上停留的牌面一致
      const first = runs[runs.length - 1];
      this.showdown = cont.map(function (s) {
        const hand = eval7(s.cards.concat(first));
        return { seat: s.seat, cards: s.cards.slice(), hand: hand, name: handName(hand), text: describeHand(hand) };
      });
      this.table.log('【摊牌】' + this.showdown.map(function (x) {
        return self.table.seats[x.seat].name + '：' + cardsText(x.cards) + ' → ' + x.text;
      }).join(' ｜ '), 'showdown');
      this.settle(null, runs);
    }

    orderFromButton() {
      const n = this.table.seats.length;
      const out = [];
      for (let k = 1; k <= n; k++) out.push((this.button + k) % n);
      return out;
    }

    settle(forceWinners, boards) {
      const t = this.table;
      const ss = this.ss;
      const runs = (boards && boards.length) ? boards : [this.board];
      const R = forceWinners ? 1 : runs.length;
      const contenders = ss.filter(function (s) { return !s.folded; });
      const evalOn = function (board) {
        return contenders.map(function (s) {
          return { seat: s.seat, hand: forceWinners ? null : eval7(s.cards.concat(board)) };
        });
      };
      const evaluatedRuns = [];
      for (let r = 0; r < R; r++) evaluatedRuns.push(evalOn(runs[r]));

      const layers = splitPots(ss);
      const payouts = new Array(t.seats.length).fill(0);
      const runPayouts = [];
      for (let r = 0; r < R; r++) runPayouts.push(new Array(t.seats.length).fill(0));
      const mainWin = new Array(t.seats.length).fill(0);
      const sideWin = new Array(t.seats.length).fill(0);
      const refunds = new Array(t.seats.length).fill(0);
      const potDetails = [];
      const order = this.orderFromButton();

      for (const pot of layers) {
        // 没人跟的注：谁掏的退给谁，不进任何池子
        if (pot.kind === 'refund') {
          for (const p of pot.payers) { payouts[p.seat] += p.amount; refunds[p.seat] += p.amount; }
          continue;
        }
        // 这一层按发牌次数等分，每条线自己判胜负
        const base = Math.floor(pot.amount / R);
        const extra = pot.amount - base * R;
        const runWinners = [];
        const allSeats = [];
        for (let r = 0; r < R; r++) {
          const amt = base + (r < extra ? 1 : 0);
          if (amt <= 0) continue;
          const eligible = evaluatedRuns[r].filter(function (e) { return pot.eligible.indexOf(e.seat) >= 0; });
          if (!eligible.length) {
            // 这一层没人够资格（极端情况）：原路退回；确实没人收就按顺序兜底
            let left = amt;
            for (const p of pot.payers) {
              if (left <= 0) break;
              const back = Math.min(left, p.amount);
              payouts[p.seat] += back; runPayouts[r][p.seat] += back; refunds[p.seat] += back; left -= back;
            }
            if (left > 0) payouts[order[0]] += left;
            continue;
          }
          let winners;
          if (forceWinners) winners = eligible.filter(function (e) { return forceWinners.indexOf(e.seat) >= 0; });
          else {
            let best = eligible[0];
            for (const e of eligible) if (cmpHand(e.hand, best.hand) > 0) best = e;
            winners = eligible.filter(function (e) { return cmpHand(e.hand, best.hand) === 0; });
          }
          if (!winners.length) winners = eligible;
          const share = Math.floor(amt / winners.length);
          let rem = amt - share * winners.length;
          for (const w of winners) {
            payouts[w.seat] += share;
            runPayouts[r][w.seat] += share;
            if (pot.kind === 'main') mainWin[w.seat] += share; else sideWin[w.seat] += share;
          }
          for (const seatIdx of order) {
            if (rem <= 0) break;
            if (winners.some(function (w) { return w.seat === seatIdx; })) {
              payouts[seatIdx]++; runPayouts[r][seatIdx]++; rem--;
              if (pot.kind === 'main') mainWin[seatIdx]++; else sideWin[seatIdx]++;
            }
          }
          runWinners.push({
            amount: amt,
            seats: winners.map(function (w) { return w.seat; }),
            hands: winners.map(function (w) { return w.hand ? handName(w.hand) : null; })
          });
          winners.forEach(function (w) { if (allSeats.indexOf(w.seat) < 0) allSeats.push(w.seat); });
        }
        if (!runWinners.length) continue;
        potDetails.push({
          label: pot.label,
          kind: pot.kind,
          amount: pot.amount,
          cap: pot.cap,
          eligible: pot.eligible.slice(),
          seats: allSeats,
          hands: runWinners[0].hands,
          runs: runWinners
        });
      }

      const totalPot = ss.reduce(function (a, s) { return a + s.commit; }, 0);
      const dealt = payouts.reduce(function (a, b) { return a + b; }, 0);
      if (dealt < totalPot) payouts[order[0]] += (totalPot - dealt);

      // 退回的只有「没人跟的注」那一层，赢池的钱不含退回
      const refundTotal = refunds.reduce(function (a, b) { return a + b; }, 0);

      const summary = [];
      payouts.forEach(function (amt, i) {
        if (amt > 0) t.seats[i].chips += amt;
      });
      ss.forEach(function (s, i) {
        const refund = refunds[i];
        const gain = payouts[i] - refund;          // 真正从底池里赢到的钱（主池 + 所有边池）
        const net = payouts[i] - s.commit;         // 这手钱的净变化（含退回）
        t.seats[i].net += net;
        if (gain > 0) t.seats[i].wins += 1;
        if (payouts[i] > 0) summary.push({
          seat: i, gain: gain, refund: refund, net: net,
          mainGain: mainWin[i], sideGain: sideWin[i]
        });
      });
      ss.forEach(function (s) { t.seats[s.seat].hands += 1; });

      // 保险箱单独结算，优先级：
      // ① 发多次牌时，赢下最多条线的人（发三次就赢两次的那位）；
      // ② 没有连胜的，给牌型最大的（按桌面停留的最后一条线比）；
      // ③ 牌型并列给这手赢到钱最多的；④ 钱也一样多就平分
      let safeAward = null;
      if (this.safe && !this.safe.awarded) {
        const gains = {};
        summary.forEach(function (x) { gains[x.seat] = x.gain; });
        const lineWins = new Array(t.seats.length).fill(0);
        for (let r = 0; r < R; r++) {
          for (let i2 = 0; i2 < t.seats.length; i2++) if (runPayouts[r][i2] > 0) lineWins[i2] += 1;
        }
        let maxLines = 0;
        lineWins.forEach(function (n) { maxLines = Math.max(maxLines, n); });

        let cand = null;
        let reason = '';
        if (R > 1 && maxLines >= 2) {
          cand = lineWins.map(function (n, i2) { return n === maxLines ? i2 : -1; })
            .filter(function (i2) { return i2 >= 0; });
          reason = '赢了 ' + maxLines + ' 条线';
        }
        if (!cand) {
          const lastEval = (evaluatedRuns[evaluatedRuns.length - 1] || []).filter(function (e) { return e.hand; });
          if (lastEval.length) {
            let bestHand = lastEval[0].hand;
            for (const e of lastEval) if (cmpHand(e.hand, bestHand) > 0) bestHand = e.hand;
            cand = lastEval.filter(function (e) { return cmpHand(e.hand, bestHand) === 0; })
              .map(function (e) { return e.seat; });
            reason = '牌型最大：' + describeHand(bestHand);
          } else {
            // 全都弃牌结束，没有牌型可比，退回「这手赢到钱最多的人」
            let maxGain = 0;
            Object.keys(gains).forEach(function (k) { maxGain = Math.max(maxGain, gains[k]); });
            cand = Object.keys(gains).filter(function (k) { return gains[k] === maxGain; })
              .map(Number);
            reason = '赢到最多';
          }
        }
        // 并列时再比这手赚到的钱
        if (cand && cand.length > 1) {
          let maxGain = 0;
          cand.forEach(function (seatIdx) { maxGain = Math.max(maxGain, gains[seatIdx] || 0); });
          const richer = cand.filter(function (seatIdx) { return (gains[seatIdx] || 0) === maxGain; });
          if (richer.length < cand.length) reason += '，并列者中收益最多';
          cand = richer;
        }
        if (cand && cand.length) {
          const prize = this.safe.prize;
          const each = Math.floor(prize / cand.length);
          let rem = prize - each * cand.length;
          const paid = {};
          cand.forEach(function (seatIdx) { paid[seatIdx] = each; });
          // 余数按按钮后的顺序一个个补，保证总金额不变
          for (const seatIdx of order) {
            if (rem <= 0) break;
            if (paid[seatIdx] !== undefined) { paid[seatIdx] += 1; rem -= 1; }
          }
          const parts = [];
          cand.forEach(function (seatIdx) {
            const amt = paid[seatIdx];
            t.seats[seatIdx].chips += amt;
            t.seats[seatIdx].net += amt;
            parts.push({ seat: seatIdx, name: t.seats[seatIdx].name, prize: amt });
          });
          this.safe.awarded = true;
          this.safe.seat = parts[0].seat;
          this.safe.seats = parts.map(function (x) { return x.seat; });
          safeAward = {
            seat: parts[0].seat,
            name: parts.map(function (x) { return x.name; }).join('、'),
            prize: prize,
            parts: parts,
            split: parts.length > 1,
            reason: reason
          };
          t.log('【保险箱】' + parts.map(function (x) {
            return x.name + ' 获得 ' + x.prize.toLocaleString('en-US');
          }).join('、') + ' 筹码（' + reason + (parts.length > 1 ? '，平分' : '') + '）', 'safe');
        }
      }

      this.ended = true;
      // 多次发牌时，逐条线的公共牌和收池明细（界面要展示）
      const runDetails = R > 1 ? runs.map(function (b, r) {
        const pays = [];
        for (let i = 0; i < t.seats.length; i++) if (runPayouts[r][i] > 0) pays.push({ seat: i, amount: runPayouts[r][i] });
        let best = null;
        for (const e of evaluatedRuns[r]) if (!best || cmpHand(e.hand, best.hand) > 0) best = e;
        return {
          board: b.slice(),
          pays: pays,
          best: best ? { seat: best.seat, text: describeHand(best.hand) } : null
        };
      }) : null;
      this.result = {
        pot: totalPot - refundTotal,
        committed: totalPot,
        refund: refundTotal,
        pots: potDetails,
        potDetails: potDetails,
        mainPot: potDetails.filter(function (p) { return p.kind === 'main'; })[0] || null,
        summary: summary,
        showdown: this.showdown,
        byFold: !!forceWinners,
        street: this.street,
        runs: runDetails,
        safe: safeAward
      };
      if (runDetails) {
        runDetails.forEach(function (rd, r) {
          const who = rd.pays.slice().sort(function (a, b) { return b.amount - a.amount; })
            .map(function (p) { return t.seats[p.seat].name + ' 收 ' + p.amount; }).join('，') || '无人收池';
          t.log('第 ' + (r + 1) + ' 次：' + cardsText(rd.board) + ' → ' + who, 'result');
        });
      }
      // 赢家明细 + 退回明细
      const winnerText = summary.filter(function (x) { return x.gain > 0; })
        .map(function (x) { return t.seats[x.seat].name + ' 收 ' + x.gain; }).join('，');
      const backText = summary.filter(function (x) { return x.refund > 0; })
        .map(function (x) { return t.seats[x.seat].name + ' 退回未跟注 ' + x.refund; }).join('，');
      t.log('结算：' + (winnerText || '无人收池') + (backText ? '；' + backText : ''), 'result');
      // 主池 / 边池归属：每个池子单独一行写清楚谁收
      potDetails.forEach(function (p) {
        const names = [];
        p.runs.forEach(function (rn) {
          (rn.seats || []).forEach(function (i) {
            const nm = t.seats[i].name;
            if (names.indexOf(nm) < 0) names.push(nm);
          });
        });
        t.log('【' + p.label + '】' + p.amount.toLocaleString('en-US') + ' → ' + (names.join('、') || '无人'), 'result');
      });
      this.nextToAct = -1;
    }
  }

  function describeHand(h) {
    if (!h) return '';
    const cat = h.cat, tie = h.tie;
    const r = function (v) { return RANK_SYM[v] || v; };
    if (cat === 8) return (tie[0] === 14 ? '皇家同花顺' : '同花顺 ' + r(tie[0]) + ' 高');
    if (cat === 7) return '四条 ' + r(tie[0]);
    if (cat === 6) return '葫芦 ' + r(tie[0]) + ' 带 ' + r(tie[1]);
    if (cat === 5) return '同花 ' + r(tie[0]) + ' 高';
    if (cat === 4) return '顺子 ' + r(tie[0]) + ' 高';
    if (cat === 3) return '三条 ' + r(tie[0]);
    if (cat === 2) return '两对 ' + r(tie[0]) + ' 与 ' + r(tie[1]);
    if (cat === 1) return '一对 ' + r(tie[0]);
    return '高牌 ' + r(tie[0]);
  }

  const api = {
    SUITS: SUITS, SUIT_SYM: SUIT_SYM, RANK_SYM: RANK_SYM,
    makeDeck: makeDeck, shuffle: shuffle, eval7: eval7, cmpHand: cmpHand,
    handName: handName, describeHand: describeHand, cardsText: cardsText, cardText: cardText,
    simulateEquity: simulateEquity, equityKnown: equityKnown, outsKnown: outsKnown, splitPots: splitPots, mulberry32: mulberry32,
    SAFE_DROP_CHANCE: SAFE_DROP_CHANCE, SAFE_MIN: SAFE_MIN, SAFE_MAX: SAFE_MAX, SAFE_EV: SAFE_EV,
    SAFE_PCT_MIN: SAFE_PCT_MIN, SAFE_PCT_MAX: SAFE_PCT_MAX, SAFE_RICH_LINE: SAFE_RICH_LINE,
    PERSONALITIES: PERSONALITIES, STREET_CN: STREET_CN, STREETS: STREETS,
    HoldemTable: HoldemTable
  };

  root.Poker = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
