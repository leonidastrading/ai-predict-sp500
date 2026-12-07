// GET /api/forecast — today's SPY range forecast and up/down path bands.
// Data: Alpaca market data with the account's own keys (env ALPACA_API_KEY_ID, ALPACA_API_SECRET_KEY).
//   Prior sessions: SIP 30-minute bars (consolidated tape), regular hours only.
//   Today: SIP 1-minute bars up to 16 minutes ago + IEX 1-minute bars for the most recent minutes
//   (the free plan does not allow the latest 15 minutes of SIP data).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { forecast, toMin } from '../lib/model.js';

const model = JSON.parse(readFileSync(join(process.cwd(), 'model.json'), 'utf8'));
const BASE = 'https://data.alpaca.markets/v2/stocks/SPY/bars';
const SPX_PER_SPY = 10.03; // approximate; SPX is not available from Alpaca

const etParts = (d) => {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
};

async function bars(params, headers) {
  const out = [];
  let token = null;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ ...params, limit: '10000', adjustment: 'all', sort: 'asc' });
    if (token) q.set('page_token', token);
    const r = await fetch(`${BASE}?${q}`, { headers });
    if (!r.ok) throw new Error(`Alpaca ${params.feed} ${params.timeframe}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    out.push(...(j.bars || []));
    token = j.next_page_token;
    if (!token) break;
  }
  return out.map((b) => ({ ...etParts(new Date(b.t)), o: b.o, h: b.h, l: b.l, c: b.c }));
}

const regular = (b) => toMin(b.hm) >= 570 && toMin(b.hm) < 960; // bar starts 9:30..15:59 ET

let dailyCache = { key: null, days: null };

export default async function handler(req, res) {
  try {
    const keyId = process.env.ALPACA_API_KEY_ID;
    const secret = process.env.ALPACA_API_SECRET_KEY;
    if (!keyId || !secret) {
      res.status(500).json({ status: 'error', message: 'Alpaca keys are not set. Add ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY in the Vercel project settings.' });
      return;
    }
    const headers = { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secret };
    const now = new Date();
    const nowEt = etParts(now);

    // Prior sessions (30-minute SIP bars over the last 60 calendar days), cached per ET date.
    if (dailyCache.key !== nowEt.date) {
      const start = new Date(now.getTime() - 60 * 864e5).toISOString();
      const end = new Date(now.getTime() - 16 * 60e3).toISOString();
      const b30 = (await bars({ timeframe: '30Min', start, end, feed: 'sip' }, headers)).filter(regular);
      const byDay = new Map();
      for (const b of b30) {
        if (!byDay.has(b.date)) byDay.set(b.date, []);
        byDay.get(b.date).push(b);
      }
      const days = [];
      for (const [date, bs] of byDay) {
        if (bs.length < 13) continue; // full sessions only (13 half-hour bars)
        days.push({ date, o: bs[0].o, h: Math.max(...bs.map((x) => x.h)), l: Math.min(...bs.map((x) => x.l)), c: bs[bs.length - 1].c });
      }
      dailyCache = { key: nowEt.date, days };
    }
    let days = dailyCache.days.filter((d) => d.date < nowEt.date);

    // Session to show: today if it has bars, otherwise the most recent full session.
    const dayStart = new Date(`${nowEt.date}T00:00:00-05:00`);
    const sipEnd = new Date(now.getTime() - 16 * 60e3);
    let todayBars = [];
    const marketStarted = toMin(nowEt.hm) >= 570;
    if (marketStarted && sipEnd > dayStart) {
      todayBars = (await bars({ timeframe: '1Min', start: dayStart.toISOString(), end: sipEnd.toISOString(), feed: 'sip' }, headers))
        .filter((b) => b.date === nowEt.date && regular(b));
    }
    const lastSip = todayBars.length ? todayBars[todayBars.length - 1].hm : null;
    const iex = !marketStarted ? [] : (await bars({ timeframe: '1Min', start: new Date(now.getTime() - 20 * 60e3).toISOString(), feed: 'iex' }, headers))
      .filter((b) => b.date === nowEt.date && regular(b) && (!lastSip || b.hm > lastSip));
    todayBars = todayBars.concat(iex);

    let session = nowEt.date;
    let evalMin = toMin(nowEt.hm);
    let live = true;
    if (!todayBars.length) {
      // Market not open yet today (or closed): replay the last full session as of 15:30.
      const lastDay = dailyCache.days[dailyCache.days.length - 1];
      session = lastDay.date;
      days = dailyCache.days.filter((d) => d.date < session);
      const s = new Date(`${session}T06:00:00-05:00`); // covers 9:30-16:00 ET in both EST and EDT
      todayBars = (await bars({ timeframe: '1Min', start: s.toISOString(), end: new Date(s.getTime() + 12 * 3600e3).toISOString(), feed: 'sip' }, headers))
        .filter((b) => b.date === session && regular(b));
      evalMin = 16 * 60;
      live = false;
    }
    const tb = todayBars.map((b) => ({ t: b.hm, o: b.o, h: b.h, l: b.l, c: b.c }));
    const today = { date: session, open: tb[0].o, bars: tb };

    const fc = forecast(model, days, today, Math.min(evalMin, 16 * 60));
    // Morning (9:35) forecast for the same session, to compare with what actually happened.
    const morning = forecast(model, days, today, toMin('09:35'));

    // 5-minute path so far for the chart.
    const path = [];
    const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    path.push({ t: '09:30', c: tb[0].o });
    for (const b of tb) { const end = toMin(b.t) + 1; if (end % 5 === 0) path.push({ t: hhmm(end), c: b.c }); }
    const lastBar = tb[tb.length - 1];
    // After the close (or before today's open) show the session against its 9:35 forecast.
    const review = !live || toMin(lastBar.t) >= 959;
    const shown = review && morning.status === 'ok' ? morning : fc;

    res.status(200).json({
      status: shown.status,
      message: shown.message,
      live,
      review,
      session,
      as_of_et: `${nowEt.date} ${nowEt.hm}`,
      last_bar_et: lastBar.t,
      last_price: lastBar.c,
      session_high: Math.max(...tb.map((b) => b.h)),
      session_low: Math.min(...tb.map((b) => b.l)),
      session_complete: toMin(lastBar.t) >= 959,
      spx_per_spy: SPX_PER_SPY,
      path_so_far: path,
      forecast: shown,
      morning_forecast: morning.status === 'ok' ? { range_pct: morning.range_pct, range_usd: morning.range_usd } : null,
      model_info: { train: model.train, checkpoints: model.models.map((m) => ({ time: m.time, ...m.test })) },
    });
  } catch (e) {
    res.status(502).json({ status: 'error', message: String(e.message || e) });
  }
}
