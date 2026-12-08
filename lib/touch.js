// SPX 0DTE "touch" paper test, priced with SPY 0DTE options as a stand-in (1 SPX contract ~ 10 SPY contracts).
// Rules (same as the QuantConnect backtest):
//   - The forecast high/low (median) of the latest checkpoint is the active level. When a new checkpoint takes over,
//     a side is armed only if price is more than $0.50 (about 5 SPX points) away from its level.
//   - When SPY comes within $0.50 of an armed level: sell a call at the high, a put at the low.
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
export function findEntries(levels, bars) {
  const cps = levels.map((x) => ({ ...x, m: toMin(x.t) }));
  const out = [];
  let cp = -1, arm = { h: false, l: false };
  const done = { h: false, l: false };
  for (const b of bars) {
    const start = toMin(b.t);
    let k = -1;
    cps.forEach((x, i) => { if (x.m <= start) k = i; });
    if (k < 0) continue;
    const { hi, lo } = cps[k];
    if (k !== cp) { cp = k; arm = { h: b.o < hi - TOUCH, l: b.o > lo + TOUCH }; }
    if (start > LAST_ENTRY) continue;
    if (arm.h && !done.h && b.h >= hi - TOUCH) { done.h = true; out.push({ side: 'call', cp: cps[k].t, level: hi, entryMin: start + 1, spy: b.c }); }
    if (arm.l && !done.l && b.l <= lo + TOUCH) { done.l = true; out.push({ side: 'put', cp: cps[k].t, level: lo, entryMin: start + 1, spy: b.c }); }
  }
  return out;
}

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
