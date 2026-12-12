// Pure forecast logic: no network. Used by api/forecast.js and by the local test.
// Model: quantile regressions trained in QuantConnect on SPY minute bars (see model.json "train").
// Each entry of model.models has a time (checkpoint), a kind and its own feature list:
//   kind 'range'     (9:00 pre-open): predicts log(day range / open) directly; paths anchored at the 9:00 price.
//   kind 'extension' (9:35 onwards):  predicts log(day range / range so far), floored at 0; paths anchored at the
//                                     price at the checkpoint.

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
const fin = (x) => typeof x === 'number' && Number.isFinite(x);

// Overnight inputs measured at 9:00 ET, as in training:
//   on9  = log((max(prev close, prev after-hours high, pre-market high) - min(same lows)) / prev close + 1e-4)
//   vr9  = log((pre-market volume + 1) / (mean pre-market volume of the prior 20 sessions + 1))
//   gap9 = 9:00 price / prev close - 1
// days: prior sessions, oldest first, each {date,o,h,l,c, post_h, post_l, pre_v}
// pre:  today's pre-market to 9:00 {h, l, v, p900}
export function overnight(days, pre) {
  if (!pre || !fin(pre.p900)) return null;
  const prev = days[days.length - 1];
  const pC = prev.c;
  const hs = [pC, prev.post_h, pre.h].filter(fin);
  const ls = [pC, prev.post_l, pre.l].filter(fin);
  const on9 = Math.log((Math.max(...hs) - Math.min(...ls)) / pC + 1e-4);
  const hist = days.slice(-20).map((d) => d.pre_v).filter(fin);
  const vr9 = hist.length >= 15 && fin(pre.v) ? Math.log((pre.v + 1) / (mean(hist) + 1)) : null;
  return { on9, vr9, gap9: pre.p900 / pC - 1, p900: pre.p900 };
}

// days: prior complete sessions, oldest first: [{date:'YYYY-MM-DD', o, h, l, c, post_h, post_l, pre_v}]
// today: {date, open, bars:[{t:'HH:MM' (bar start, ET), o,h,l,c}], pre:{h,l,v,p900}} regular-session minute bars so far
// nowMin: minutes after midnight ET to evaluate at
export function forecast(model, days, today, nowMin) {
  if (days.length < 23) throw new Error(`need 23 prior sessions, got ${days.length}`);
  const R = days.map((d) => (d.h - d.l) / d.o);
  const last = days.length - 1;
  const rets = [];
  for (let i = days.length - 22; i <= last; i++) rets.push(days[i].c / days[i - 1].c - 1);
  const dow = new Date(`${today.date}T12:00:00Z`).getUTCDay();
  const dom = Number(today.date.slice(8, 10));
  const cols = {
    r1: Math.log(R[last]), r5: Math.log(mean(R.slice(-5))), r22: Math.log(mean(R.slice(-22))), v22: Math.log(std(rets)),
    mon: dow === 1 ? 1 : 0, fri: dow === 5 ? 1 : 0, opx: dow === 5 && dom >= 15 && dom <= 21 ? 1 : 0,
  };
  // Recent-decline inputs (model v4): yesterday's return, the 5-day return, the down part of yesterday's return (all in %),
  // and the drop of the last close from the highest close of the last 22 sessions (0 at a high, negative below it).
  const cl = days.map((d) => d.c);
  cols.ret1 = 100 * (cl[last] / cl[last - 1] - 1);
  cols.ret5 = 100 * Math.log(cl[last] / cl[last - 5]);
  cols.neg1 = Math.min(cols.ret1, 0);
  cols.dd22 = 100 * Math.log(Math.min(cl[last] / Math.max(...cl.slice(-22)), 1));
  const on = overnight(days, today.pre);
  if (on) {
    cols.on9 = on.on9;
    if (on.vr9 !== null) cols.vr9 = on.vr9;
    cols.gap9 = Math.log(Math.abs(on.gap9) + 1e-4);
  }

  // Latest checkpoint at or before now.
  let mi = -1;
  for (let i = 0; i < model.models.length; i++) if (toMin(model.models[i].time) <= nowMin) mi = i;
  if (mi < 0) return { status: 'waiting', message: 'The first forecast (pre-open) is made from the 9:00 ET pre-market price, posted at about 9:16 ET.' };
  const m = model.models[mi];
  const qs = ['0.1', '0.25', '0.5', '0.75', '0.9'];

  let anchor, scale, out, ref, pred = {};
  if (m.kind === 'range') {
    if (!on) return { status: 'waiting', message: 'Pre-market data to 9:00 ET is not available yet.' };
    ref = on.p900;
    const X = m.features.map((f) => cols[f]);
    if (X.some((v) => !fin(v))) return { status: 'waiting', message: 'Not enough pre-market history for the 9:00 forecast.' };
    for (const q of ['0.1', '0.5', '0.9']) {
      const { coef, intercept } = m.q[q];
      pred[q] = Math.exp(coef.reduce((s, c, j) => s + c * X[j], intercept)); // day range as a fraction of the price
    }
    anchor = ref;
    out = { checkpoint: m.time, kind: m.kind, open: null, high_so_far: null, low_so_far: null, price_at_checkpoint: ref, range_so_far_pct: null,
      features: Object.fromEntries(m.features.map((f, j) => [f, X[j]])) };
  } else {
    const O = today.open;
    const cpMin = toMin(m.time);
    // Values "at 9:35" = bars that started before 9:35 (9:30..9:34), matching the training data.
    const upto = (today.bars || []).filter((b) => toMin(b.t) < cpMin);
    if (!upto.length) return { status: 'waiting', message: 'No bars yet for today.' };
    const hk = Math.max(...upto.map((b) => b.h));
    const lk = Math.min(...upto.map((b) => b.l));
    const ct = upto[upto.length - 1].c;
    const rs = Math.max((hk - lk) / O, 1e-5);
    cols.gap = Math.log(Math.abs(O / days[last].c - 1) + 1e-4);
    cols.rs = Math.log(rs + 1e-5);
    cols.ms = Math.log(Math.abs(ct / O - 1) + 1e-5);
    const X = m.features.map((f) => cols[f]);
    if (X.some((v) => !fin(v))) return { status: 'waiting', message: `Missing input for the ${m.time} forecast (pre-market data).` };
    for (const q of ['0.1', '0.5', '0.9']) {
      const { coef, intercept } = m.q[q];
      pred[q] = rs * Math.exp(Math.max(0, coef.reduce((s, c, j) => s + c * X[j], intercept)));
    }
    ref = O;
    anchor = ct;
    out = { checkpoint: m.time, kind: m.kind, open: O, high_so_far: hk, low_so_far: lk, price_at_checkpoint: ct, range_so_far_pct: 100 * (hk - lk) / O,
      features: Object.fromEntries(m.features.map((f, j) => [f, X[j]])), _hk: hk, _lk: lk };
  }
  // Keep the band ordered.
  const lo = Math.min(pred['0.1'], pred['0.5']);
  const hi = Math.max(pred['0.9'], pred['0.5']);
  const Rh = pred['0.5'];
  scale = ref * Rh; // dollars per unit of the normalised path shapes
  const hiRef = m.kind === 'range' ? anchor : out._hk;
  const loRef = m.kind === 'range' ? anchor : out._lk;
  // High/low split: by where the price sits in the range so far (0 = at the low, 1 = at the high), when the model has it.
  let hiExt = m.high_ext, loExt = m.low_ext;
  if (m.kind !== 'range' && m.pos_ext) {
    const pos = (anchor - out._lk) / Math.max(out._hk - out._lk, 1e-9);
    let b = 0;
    m.pos_ext.bins.forEach((edge, j) => { if (pos >= edge) b = j; });
    hiExt = m.pos_ext.high_ext[b];
    loExt = m.pos_ext.low_ext[b];
    out.range_position = pos;
  }
  delete out._hk; delete out._lk;
  const fan = (shape) => Object.fromEntries(qs.map((q) => [q, shape[q].map((v) => anchor + v * scale)]));

  return {
    status: 'ok',
    ...out,
    range_pct: { p10: 100 * lo, p50: 100 * Rh, p90: 100 * hi },
    range_usd: { p10: ref * lo, p50: ref * Rh, p90: ref * hi },
    projected_high: Object.fromEntries(qs.map((q) => [q, hiRef + hiExt[q] * scale])),
    projected_low: Object.fromEntries(qs.map((q) => [q, loRef - loExt[q] * scale])),
    close_move_usd: Object.fromEntries(qs.map((q) => [q, m.close_move[q] * scale])),
    up_share: m.up_share,
    path_times: m.times,
    path_up: fan(m.fan_up),
    path_down: fan(m.fan_down),
    test: m.test,
  };
}
