// SPX 0DTE "touch" paper test, priced with SPY 0DTE options as a stand-in (1 SPX contract ~ 10 SPY contracts).
// Rules (same as the QuantConnect backtest):
//   - Every forecast high/low (median) made so far today (9:00, 9:35, 10:00 ...) is a live level. A level is armed once
//     price has been more than $0.50 (about 5 SPX points) away from it.
//   - When SPY comes within $0.50 of any armed level: sell a call at a high, a put at a low.
//     At most one call and one put a day; no new entries after 15:45 ET.
//   - Each entry is tracked at 20, 30 and 40 delta, naked and as a $10 SPY (100 SPX point) spread,
//     held to the close or bought back when it costs 2x the credit.
// Prices: SPY option 1-minute trade bars (last trade); sells fill 1 cent under, buys 1 cent over.
import { toMin } from './model.js';

export const TOUCH = 0.5;
export const LAST_ENTRY = 15 * 60 + 45;
export const DELTAS = ['0.2', '0.3', '0.4'];
const RATE = 0.045, SLIP = 0.01, FEE = 1, MULT = 100 * 10; // $ per SPX-equivalent: 100 shares x 10 SPY contracts

const ncdf = (x) => {
  // Abramowitz-Stegun approximation of the normal CDF
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
};
function bs(S, K, T, v, call) {
  const d1 = (Math.log(S / K) + (RATE + v * v / 2) * T) / (v * Math.sqrt(T)), d2 = d1 - v * Math.sqrt(T);
  return call
    ? [S * ncdf(d1) - K * Math.exp(-RATE * T) * ncdf(d2), ncdf(d1)]
    : [K * Math.exp(-RATE * T) * ncdf(-d2) - S * ncdf(-d1), ncdf(d1) - 1];
}
export function deltaFromPrice(S, K, T, px, call) {
  let lo = 0.01, hi = 4;
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (bs(S, K, T, m, call)[0] > px) hi = m; else lo = m; }
  return Math.abs(bs(S, K, T, (lo + hi) / 2, call)[1]);
}

export const occ = (date, call, K) => `SPY${date.slice(2, 4)}${date.slice(5, 7)}${date.slice(8, 10)}${call ? 'C' : 'P'}${String(Math.round(K * 1000)).padStart(8, '0')}`;

// Entries for one session. levels: [{t:'HH:MM', hi, lo}] in checkpoint order; bars: SPY 1-minute bars {t, o, h, l, c}.
// Every forecast level made so far stays live for the rest of the day. A level is armed once price has been more than
// $0.50 away from it (its first bar's open, or any later close); the first touch of any armed high (low) sells the call (put).
export function findEntries(levels, bars) {
  const lv = levels.map((x) => ({ ...x, m: toMin(x.t), ah: false, al: false }));
  const out = [];
  const done = { h: false, l: false };
  for (const b of bars) {
    const start = toMin(b.t);
    const act = lv.filter((x) => x.m <= start);
    for (const x of act) if (x.seen === undefined) { x.seen = true; x.ah = b.o < x.hi - TOUCH; x.al = b.o > x.lo + TOUCH; }
    if (start <= LAST_ENTRY) {
      if (!done.h) {
        const hit = act.filter((x) => x.ah && b.h >= x.hi - TOUCH).sort((a, z) => a.hi - z.hi)[0];
        if (hit) { done.h = true; out.push({ side: 'call', cp: hit.t, level: hit.hi, entryMin: start + 1, spy: b.c }); }
      }
      if (!done.l) {
        const hit = act.filter((x) => x.al && b.l <= x.lo + TOUCH).sort((a, z) => z.lo - a.lo)[0];
        if (hit) { done.l = true; out.push({ side: 'put', cp: hit.t, level: hit.lo, entryMin: start + 1, spy: b.c }); }
      }
    }
    for (const x of act) { if (b.c < x.hi - TOUCH) x.ah = true; if (b.c > x.lo + TOUCH) x.al = true; }
  }
  return out;
}

const CLOSE_MIN = 16 * 60;

// Last trade price of an option at or before minute m (within 15 minutes), from its 1-minute bars [{m, c}].
const priceAt = (ob, m) => {
  let p = null;
  for (const b of ob || []) { if (b.m < m && b.m >= m - 15) p = b.c; if (b.m >= m) break; }
  return p;
};

// Price one entry. ob: Map OCC symbol -> sorted bars [{m (bar start minute), c}]. closeSpy: SPY at the close (null if
// the session is still open: positions are then marked at the latest option prices). nowMin: last minute with data.
export function priceEntry(date, e, ob, closeSpy, nowMin) {
  const call = e.side === 'call';
  const S = e.spy, m = e.entryMin;
  const T = Math.max((16 * 60 - m) * 60, 60) / (365 * 24 * 3600);
  const base = call ? Math.ceil(S) : Math.floor(S);
  const cands = [];
  for (let i = 0; i <= 15; i++) {
    const K = call ? base + i : base - i;
    if ((call && K <= S) || (!call && K >= S)) continue;
    const px = priceAt(ob.get(occ(date, call, K)), m);
    if (px == null || px <= 0.02) continue;
    cands.push({ K, px, d: deltaFromPrice(S, K, T, px, call) });
  }
  const v = {};
  for (const target of DELTAS) {
    if (!cands.length) break;
    const c = cands.reduce((a, b) => (Math.abs(b.d - target) < Math.abs(a.d - target) ? b : a));
    const KL = call ? c.K + 10 : c.K - 10;
    const sym = occ(date, call, c.K), lsym = occ(date, call, KL);
    const lpx = priceAt(ob.get(lsym), m);
    const crN = c.px - SLIP;
    const crS = lpx != null ? crN - (lpx + SLIP) : null;
    // walk forward for the 2x stop (minute closes)
    let stopN = null, stopS = null, lastS = c.px, lastL = lpx;
    const sb = ob.get(sym) || [], lb = ob.get(lsym) || [];
    let j = 0;
    for (const b of sb) {
      if (b.m < m) continue;
      if (b.m >= CLOSE_MIN) break; // 4:00 pm prints are not tradable for 0DTE; settle at the close instead
      lastS = b.c;
      while (j < lb.length && lb[j].m <= b.m) { lastL = lb[j].c; j++; }
      if (stopN == null && lastS + SLIP >= 2 * crN) stopN = lastS + SLIP;
      if (crS != null && crS > 0 && stopS == null && lastL != null && (lastS + SLIP) - (lastL - SLIP) >= 2 * crS) stopS = (lastS + SLIP) - (lastL - SLIP);
    }
    const intrinsic = (K, X) => Math.max(0, call ? X - K : K - X);
    const open = closeSpy == null;
    const endN = open ? lastS : intrinsic(c.K, closeSpy);
    const endL = open ? (lastL ?? 0) : intrinsic(KL, closeSpy);
    const holdN = MULT * (crN - endN) - FEE;
    const r = {
      delta: Math.round(c.d * 100) / 100, strike: c.K, credit_n: Math.round(MULT * crN),
      hold_n: Math.round(holdN), stop_n: Math.round(stopN != null ? MULT * (crN - stopN) - 2 * FEE : holdN), stopped_n: stopN != null,
    };
    if (crS != null) {
      const holdS = MULT * (crS - (endN - endL)) - 2 * FEE;
      Object.assign(r, { credit_s: Math.round(MULT * crS), hold_s: Math.round(holdS), stop_s: Math.round(stopS != null ? MULT * (crS - stopS) - 4 * FEE : holdS), stopped_s: stopS != null });
    }
    v[target] = r;
  }
  return { ...e, time: `${String(Math.floor((m) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, open: closeSpy == null, v, priced: Object.keys(v).length > 0, as_of_min: nowMin };
}

// ---- Break trades (from the QuantConnect break tests, 9 Dec 2026), one of each a day at most, no entries after 15:45:
//   Trigger distance per rule ('through', 13 Dec 2026 backtest): 9:35 low = any trade at the level (0); 11:00 high = $0.50 beyond it.
//   - 9:35 low break: SPY trades at or below the 9:35 forecast low (after being > $0.50 above it) -> sell a 30-delta
//     call spread, 100 SPX points ($10 SPY) wide; buy back if it costs 2x the credit (1x stop), else hold to the close.
//   - 11:00 high break: SPY trades $0.50 above the 11:00 forecast high (after being > $0.50 below it) -> sell a 20-delta
//     put spread, 100 points wide; buy back at half the credit (50% profit target), no stop, else hold to the close.
export const BREAKS = [
  { id: 'low935', cp: '09:35', side: 'low', call: true, delta: 0.3, stop: 2, pt: null, through: 0, name: '9:35 low touch → sell 30-delta call spread, 1x stop' },
  { id: 'high1100', cp: '11:00', side: 'high', call: false, delta: 0.2, stop: null, pt: 0.5, through: TOUCH, name: '11:00 high break ($0.50 through) → sell 20-delta put spread, 50% target' },
];

export function findBreaks(levels, bars) {
  const out = [];
  for (const r of BREAKS) {
    const lv = levels.find((x) => x.t === r.cp);
    if (!lv) continue;
    const L = r.side === 'low' ? lv.lo : lv.hi, cpm = toMin(r.cp);
    let armed = null;
    for (const b of bars) {
      const start = toMin(b.t);
      if (start < cpm) continue;
      if (armed === null) armed = r.side === 'low' ? b.o > L + TOUCH : b.o < L - TOUCH;
      if (start > LAST_ENTRY) break;
      if (armed && (r.side === 'low' ? b.l <= L - r.through : b.h >= L + r.through)) {
        out.push({ rule: r.id, name: r.name, cp: r.cp, side: r.side, level: L, entryMin: start + 1, spy: b.c });
        break;
      }
      if (r.side === 'low' ? b.c > L + TOUCH : b.c < L - TOUCH) armed = true;
    }
  }
  return out;
}

// Price one break trade as a credit spread on SPY 0DTE options (x10 = one SPX-sized position).
export function priceBreak(date, e, ob, closeSpy, nowMin) {
  const r = BREAKS.find((x) => x.id === e.rule);
  const call = r.call, S = e.spy, m = e.entryMin;
  const T = Math.max((16 * 60 - m) * 60, 60) / (365 * 24 * 3600);
  const base = call ? Math.ceil(S) : Math.floor(S);
  const cands = [];
  for (let i = 0; i <= 15; i++) {
    const K = call ? base + i : base - i;
    if ((call && K <= S) || (!call && K >= S)) continue;
    const px = priceAt(ob.get(occ(date, call, K)), m);
    if (px == null || px <= 0.02) continue;
    cands.push({ K, px, d: deltaFromPrice(S, K, T, px, call) });
  }
  if (!cands.length) return { ...e, priced: false };
  const c = cands.reduce((a, b) => (Math.abs(b.d - r.delta) < Math.abs(a.d - r.delta) ? b : a));
  const KL = call ? c.K + 10 : c.K - 10;
  const sb = ob.get(occ(date, call, c.K)) || [], lb = ob.get(occ(date, call, KL)) || [];
  const lpx = priceAt(lb, m) ?? 0.01;
  const credit = (c.px - SLIP) - (lpx + SLIP);
  if (credit <= 0) return { ...e, priced: false };
  let lastS = c.px, lastL = lpx, j = 0, exit = null, how = null, exitMin = null;
  for (const b of sb) {
    if (b.m < m) continue;
    if (b.m >= CLOSE_MIN) break; // 4:00 pm prints are not tradable for 0DTE; settle at the close instead
    lastS = b.c;
    while (j < lb.length && lb[j].m <= b.m) { lastL = lb[j].c; j++; }
    const cost = Math.min((lastS + SLIP) - Math.max(lastL - SLIP, 0), 10);
    if (r.stop && cost >= r.stop * credit) { exit = cost; how = 'stopped'; exitMin = b.m + 1; break; }
    if (r.pt && cost <= r.pt * credit) { exit = Math.max(cost, 0); how = 'target'; exitMin = b.m + 1; break; }
  }
  const open = closeSpy == null && exit == null;
  const intrinsic = (K, X) => Math.max(0, call ? X - K : K - X);
  if (exit == null) {
    exit = closeSpy != null ? intrinsic(c.K, closeSpy) - intrinsic(KL, closeSpy) : Math.max((lastS + SLIP) - Math.max(lastL - SLIP, 0), 0);
    how = closeSpy != null ? 'expired' : 'open';
  }
  const fees = (how === 'expired' ? 2 : 4) * FEE;
  const hm = (x) => `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
  return {
    ...e, priced: true, open, time: hm(m), strike: c.K, wing: KL, delta: Math.round(c.d * 100) / 100,
    credit: Math.round(MULT * credit), exit_how: how, exit_time: exitMin ? hm(exitMin) : null, pnl: Math.round(MULT * (credit - exit) - fees),
  };
}
