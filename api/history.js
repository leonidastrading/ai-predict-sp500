// GET /api/history — track record: every checkpoint forecast for recent completed sessions against what happened.
// Nothing is stored. Each day is rebuilt from Alpaca SIP bars with the model version that was live that day
// (lib/versions.js). Days before the first live version are replays with the earliest model; its training data
// runs to 4 Dec 2026, so those days are in-sample and flatter it.
// 5-minute bars give the same high, low and price at each checkpoint as 1-minute bars (checkpoints are on 5-minute marks).
import { forecast, toMin } from '../lib/model.js';
import { etParts, bars, regular, summarise, complete, preFromSummary } from '../lib/alpaca.js';
import { modelFor, LIVE_FROM, VERSIONS } from '../lib/versions.js';

const N = 60; // sessions shown
let cache = { key: null, body: null };
const r2 = (x) => Math.round(x * 100) / 100;

async function build(now, nowEt, headers) {
  const end = new Date(now.getTime() - 16 * 60e3);
  const sum = summarise(await bars({ timeframe: '30Min', start: new Date(now.getTime() - 130 * 864e5).toISOString(), end: end.toISOString(), feed: 'sip' }, headers));
  const afterClose = toMin(nowEt.hm) >= 16 * 60 + 16;
  const done = [...sum.values()].filter((e) => complete(e) && (e.date < nowEt.date || afterClose)).sort((a, b) => (a.date < b.date ? -1 : 1));
  const targets = done.slice(23).slice(-N); // each needs 23 prior sessions for its inputs
  if (!targets.length) return { status: 'error', message: 'Not enough price history yet.' };

  const start = new Date(`${targets[0].date}T06:00:00-05:00`);
  const byDate = new Map();
  for (const b of await bars({ timeframe: '5Min', start: start.toISOString(), end: end.toISOString(), feed: 'sip' }, headers)) {
    if (!regular(b)) continue;
    if (!byDate.has(b.date)) byDate.set(b.date, []);
    byDate.get(b.date).push({ t: b.hm, o: b.o, h: b.h, l: b.l, c: b.c });
  }

  const out = [];
  for (const e of targets) {
    const tb = byDate.get(e.date);
    if (!tb || !tb.length) continue;
    const { model, version, live } = modelFor(e.date);
    const days = done.filter((x) => x.date < e.date);
    const today = { date: e.date, open: tb[0].o, bars: tb, pre: preFromSummary(e) };
    const f = [];
    const lastMin = toMin(tb[tb.length - 1].t) + 5;
    for (const m of model.models) {
      if (toMin(m.time) > lastMin) continue; // early-close days
      try {
        const x = forecast(model, days, today, toMin(m.time));
        if (x.status !== 'ok' || x.checkpoint !== m.time) continue;
        f.push({ t: m.time, p10: r2(x.range_usd.p10), p50: r2(x.range_usd.p50), p90: r2(x.range_usd.p90), hi: r2(x.projected_high['0.5']), lo: r2(x.projected_low['0.5']) });
      } catch { /* not enough inputs for this checkpoint */ }
    }
    out.push({
      date: e.date, live, version,
      open: tb[0].o, close: tb[tb.length - 1].c,
      high: Math.max(...tb.map((b) => b.h)), low: Math.min(...tb.map((b) => b.l)),
      f,
    });
  }
  return { status: 'ok', live_from: LIVE_FROM, versions: VERSIONS.map((v) => ({ from: v.from, name: v.name })), as_of_et: `${nowEt.date} ${nowEt.hm}`, days: out };
}

export default async function handler(req, res) {
  try {
    const keyId = process.env.ALPACA_API_KEY_ID;
    const secret = process.env.ALPACA_API_SECRET_KEY;
    if (!keyId || !secret) {
      res.status(500).json({ status: 'error', message: 'Alpaca keys are not set.' });
      return;
    }
    const headers = { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secret };
    const now = new Date();
    const nowEt = etParts(now);
    const key = `${nowEt.date}|${toMin(nowEt.hm) >= 16 * 60 + 16}`;
    if (cache.key !== key) cache = { key, body: await build(now, nowEt, headers) };
    res.setHeader('Cache-Control', 's-maxage=900, stale-while-revalidate=3600');
    res.status(200).json(cache.body);
  } catch (e) {
    res.status(502).json({ status: 'error', message: String(e.message || e) });
  }
}
