// Pure forecast logic: no network. Used by api/forecast.js and by the local test.
// Model: quantile regressions trained in QuantConnect on SPY minute bars (see model.json "train").

export const CHECKPOINTS = ['09:35', '10:00', '11:00', '12:00', '13:30', '14:30', '15:30'];

// Grid of 5-minute marks used by the path shapes: 9:35, 9:40, ... 16:00 (78 points).
export const GRID = Array.from({ length: 78 }, (_, k) => {
  const m = 9 * 60 + 35 + 5 * k;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
});

export const toMin = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const std = (a) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); // ddof=1, as pandas
};

// days: prior complete sessions, oldest first: [{date:'YYYY-MM-DD', o, h, l, c}]
// today: {date, open, bars:[{t:'HH:MM' (bar start, ET), o,h,l,c}]} regular-session minute bars so far
// nowMin: minutes after midnight ET to evaluate at (capped to the session)
export function forecast(model, days, today, nowMin) {
  if (days.length < 23) throw new Error(`need 23 prior sessions, got ${days.length}`);
  const R = days.map((d) => (d.h - d.l) / d.o);
  const last = days.length - 1;
  const r1 = R[last];
  const r5 = mean(R.slice(-5));
  const r22 = mean(R.slice(-22));
  const rets = [];
  for (let i = days.length - 22; i <= last; i++) rets.push(days[i].c / days[i - 1].c - 1);
  const v22 = std(rets);
  const O = today.open;
  const gap = O / days[last].c - 1;
  const dow = new Date(`${today.date}T12:00:00Z`).getUTCDay();
  const dom = Number(today.date.slice(8, 10));
  const mon = dow === 1 ? 1 : 0;
  const fri = dow === 5 ? 1 : 0;
  const opx = dow === 5 && dom >= 15 && dom <= 21 ? 1 : 0;

  // Pick the latest checkpoint at or before now.
  let ci = -1;
  for (let i = 0; i < CHECKPOINTS.length; i++) if (toMin(CHECKPOINTS[i]) <= nowMin) ci = i;
  if (ci < 0) return { status: 'waiting', message: 'The first forecast is made at 9:35 ET.' };
  const cp = CHECKPOINTS[ci];
  const cpMin = toMin(cp);

  // Values "at 9:35" = bars that started before 9:35 (9:30..9:34), matching the training data.
  const upto = today.bars.filter((b) => toMin(b.t) < cpMin);
  if (!upto.length) return { status: 'waiting', message: 'No bars yet for today.' };
  const hk = Math.max(...upto.map((b) => b.h));
  const lk = Math.min(...upto.map((b) => b.l));
  const ct = upto[upto.length - 1].c;
  const rs = Math.max((hk - lk) / O, 1e-5);
  const ms = Math.abs(ct / O - 1);

  const X = [
    Math.log(r1), Math.log(r5), Math.log(r22), Math.log(v22),
    Math.log(Math.abs(gap) + 1e-4), Math.log(rs + 1e-5), Math.log(ms + 1e-5),
    mon, fri, opx,
  ];
  const m = model.models[ci];
  const pred = {};
  for (const q of ['0.1', '0.5', '0.9']) {
    const { coef, intercept } = m.q[q];
    const zq = Math.max(0, coef.reduce((s, c, j) => s + c * X[j], intercept));
    pred[q] = Math.exp(Math.log(rs) + zq); // predicted full-day range as a fraction of the open
  }
  // Keep the band ordered.
  const lo = Math.min(pred['0.1'], pred['0.5']);
  const hi = Math.max(pred['0.9'], pred['0.5']);
  const Rh = pred['0.5'];
  const scale = O * Rh; // dollars per unit of the normalised path shapes

  const qs = ['0.1', '0.25', '0.5', '0.75', '0.9'];
  const fan = (shape) => Object.fromEntries(qs.map((q) => [q, shape[q].map((v) => ct + v * scale)]));
  const gi = m.grid_index;

  return {
    status: 'ok',
    checkpoint: cp,
    features: Object.fromEntries(model.features.map((f, j) => [f, X[j]])),
    open: O,
    high_so_far: hk,
    low_so_far: lk,
    price_at_checkpoint: ct,
    range_so_far_pct: 100 * (hk - lk) / O,
    range_pct: { p10: 100 * lo, p50: 100 * Rh, p90: 100 * hi },
    range_usd: { p10: O * lo, p50: O * Rh, p90: O * hi },
    projected_high: Object.fromEntries(qs.map((q) => [q, hk + m.high_ext[q] * scale])),
    projected_low: Object.fromEntries(qs.map((q) => [q, lk - m.low_ext[q] * scale])),
    close_move_usd: Object.fromEntries(qs.map((q) => [q, m.close_move[q] * scale])),
    up_share: m.up_share,
    path_times: GRID.slice(gi),
    path_up: fan(m.fan_up),
    path_down: fan(m.fan_down),
    test: m.test,
  };
}
