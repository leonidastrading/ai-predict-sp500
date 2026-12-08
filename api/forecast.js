// GET /api/forecast — today's SPY range forecast and up/down path bands.
// Data: Alpaca market data with the account's own keys (env ALPACA_API_KEY_ID, ALPACA_API_SECRET_KEY).
//   Prior sessions, after-hours and pre-market: SIP 30-minute bars (consolidated tape) including extended hours.
//   Today: SIP 1-minute bars up to 16 minutes ago + IEX 1-minute bars for the most recent minutes
//   (the free plan does not allow the latest 15 minutes of SIP data).
// Timeline (ET): from 9:16 the 9:00 pre-open forecast; from 9:35 the intraday forecasts; after the close, review.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { forecast, toMin } from '../lib/model.js';

const model = JSON.parse(readFileSync(join(process.cwd(), 'model.json'), 'utf8'));
const BASE = 'https://data.alpaca.markets/v2/stocks/SPY/bars';
const SPX_PER_SPY = 10.03; // approximate; SPX is not available from Alpaca
const PREOPEN_READY = toMin('09:16'); // 9:00 bar is on the free SIP feed 15 minutes later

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
  return out.map((b) => ({ ...etParts(new Date(b.t)), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }));
}

const regular = (b) => toMin(b.hm) >= 570 && toMin(b.hm) < 960; // bar starts 9:30..15:59 ET
const preMarket = (b) => toMin(b.hm) >= 240 && toMin(b.hm) < 540; // 30-min bars starting 4:00..8:30 = 4:00-9:00
const afterHours = (b) => toMin(b.hm) >= 960 && toMin(b.hm) < 1200; // 16:00-20:00

// Per-date summary from 30-minute bars: regular-session OHLC, pre-market to 9:00, after-hours.
function summarise(b30) {
  const by = new Map();
  for (const b of b30) {
    if (!by.has(b.date)) by.set(b.date, []);
    by.get(b.date).push(b);
  }
  const out = new Map();
  for (const [date, bs] of by) {
    const reg = bs.filter(regular), pre = bs.filter(preMarket), post = bs.filter(afterHours);
    const e = { date, nreg: reg.length };
    if (reg.length) Object.assign(e, { o: reg[0].o, h: Math.max(...reg.map((x) => x.h)), l: Math.min(...reg.map((x) => x.l)), c: reg[reg.length - 1].c, last_reg: reg[reg.length - 1].hm });
    if (pre.length) Object.assign(e, { pre_h: Math.max(...pre.map((x) => x.h)), pre_l: Math.min(...pre.map((x) => x.l)), pre_v: pre.reduce((s, x) => s + (x.v || 0), 0), p900: pre[pre.length - 1].c });
    if (post.length) Object.assign(e, { post_h: Math.max(...post.map((x) => x.h)), post_l: Math.min(...post.map((x) => x.l)) });
    out.set(date, e);
  }
  return out;
}

// A completed regular session (7 half-hour bars covers early-close days).
const complete = (e) => e.nreg >= 7 && e.last_reg >= '12:30';

let cache = { key: null, sum: null };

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
    const nowMin = toMin(nowEt.hm);
    const preReady = nowMin >= PREOPEN_READY;

    // 30-minute SIP bars with extended hours over the last 60 calendar days. Refetched when the day changes,
    // once today's pre-market to 9:00 is complete, and after the close.
    const key = `${nowEt.date}|${preReady}|${nowMin >= 16 * 60 + 16}`;
    if (cache.key !== key) {
      const start = new Date(now.getTime() - 60 * 864e5).toISOString();
      const end = new Date(now.getTime() - 16 * 60e3).toISOString();
      cache = { key, sum: summarise(await bars({ timeframe: '30Min', start, end, feed: 'sip' }, headers)) };
    }
    const sum = cache.sum;
    const priorDays = (session) => [...sum.values()].filter((e) => e.date < session && complete(e));
    const preOf = (session) => {
      const e = sum.get(session);
      if (!e || e.p900 === undefined) return null;
      if (session === nowEt.date && !preReady) return null; // 8:30 bar not complete yet
      return { h: e.pre_h, l: e.pre_l, v: e.pre_v, p900: e.p900 };
    };

    // Today's regular-session minute bars.
    const dayStart = new Date(`${nowEt.date}T00:00:00-05:00`);
    const sipEnd = new Date(now.getTime() - 16 * 60e3);
    let todayBars = [];
    const marketStarted = nowMin >= 570;
    if (marketStarted && sipEnd > dayStart) {
      todayBars = (await bars({ timeframe: '1Min', start: dayStart.toISOString(), end: sipEnd.toISOString(), feed: 'sip' }, headers))
        .filter((b) => b.date === nowEt.date && regular(b));
    }
    const lastSip = todayBars.length ? todayBars[todayBars.length - 1].hm : null;
    const iex = !marketStarted ? [] : (await bars({ timeframe: '1Min', start: new Date(now.getTime() - 20 * 60e3).toISOString(), feed: 'iex' }, headers))
      .filter((b) => b.date === nowEt.date && regular(b) && (!lastSip || b.hm > lastSip));
    todayBars = todayBars.concat(iex);

    let session = nowEt.date;
    let evalMin = nowMin;
    let live = true;
    let preopen = false;
    if (!todayBars.length) {
      const todayPre = preOf(nowEt.date);
      if (todayPre && nowMin < 570 + 15) {
        preopen = true; // pre-open forecast from the 9:00 price
      } else {
        // Market not open today (or no data): replay the last full session.
        const full = [...sum.values()].filter((e) => complete(e) && e.date <= nowEt.date);
        session = full[full.length - 1].date;
        const s = new Date(`${session}T06:00:00-05:00`); // covers 9:30-16:00 ET in both EST and EDT
        todayBars = (await bars({ timeframe: '1Min', start: s.toISOString(), end: new Date(s.getTime() + 12 * 3600e3).toISOString(), feed: 'sip' }, headers))
          .filter((b) => b.date === session && regular(b));
        evalMin = 16 * 60;
        live = false;
      }
    }
    const days = priorDays(session);
    const tb = todayBars.map((b) => ({ t: b.hm, o: b.o, h: b.h, l: b.l, c: b.c }));
    const today = { date: session, open: tb.length ? tb[0].o : null, bars: tb, pre: preOf(session) };

    const fc = forecast(model, days, today, Math.min(evalMin, 16 * 60));
    const morning = tb.length ? forecast(model, days, today, toMin('09:35')) : { status: 'waiting' };
    const pre9 = forecast(model, days, today, toMin('09:00'));
    // Every later checkpoint (10:00 ... 15:30) that has been reached, so the page can show them all day and after the close.
    const lastMin = tb.length ? toMin(tb[tb.length - 1].t) + 1 : 0;
    const intraday = model.models
      .filter((m) => m.kind === 'extension' && m.time !== '09:35' && toMin(m.time) <= lastMin)
      .map((m) => forecast(model, days, today, toMin(m.time)))
      .filter((f) => f.status === 'ok');

    // 5-minute path so far for the chart.
    const path = [];
    const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    if (tb.length) {
      path.push({ t: '09:30', c: tb[0].o });
      for (const b of tb) { const end = toMin(b.t) + 1; if (end % 5 === 0) path.push({ t: hhmm(end), c: b.c }); }
    }
    // 5-minute OHLC bars (labelled by bar start) for the faint candles on the chart.
    const bars5 = [];
    for (const b of tb) {
      const st = hhmm(Math.floor(toMin(b.t) / 5) * 5);
      const last = bars5[bars5.length - 1];
      if (last && last.t === st) { last.h = Math.max(last.h, b.h); last.l = Math.min(last.l, b.l); last.c = b.c; }
      else bars5.push({ t: st, o: b.o, h: b.h, l: b.l, c: b.c });
    }
    const lastBar = tb.length ? tb[tb.length - 1] : null;
    // After the close (or on a day with no session) show the session against its 9:35 forecast.
    const review = !live || (lastBar && toMin(lastBar.t) >= 959);
    const shown = review && morning.status === 'ok' ? morning : fc;

    res.status(200).json({
      status: shown.status,
      message: shown.message,
      live,
      review: Boolean(review),
      preopen,
      session,
      as_of_et: `${nowEt.date} ${nowEt.hm}`,
      last_bar_et: lastBar ? lastBar.t : '09:00',
      last_price: lastBar ? lastBar.c : (today.pre ? today.pre.p900 : null),
      session_high: tb.length ? Math.max(...tb.map((b) => b.h)) : null,
      session_low: tb.length ? Math.min(...tb.map((b) => b.l)) : null,
      session_complete: Boolean(lastBar && toMin(lastBar.t) >= 959),
      spx_per_spy: SPX_PER_SPY,
      path_so_far: path,
      bars5,
      forecast: shown,
      // Full 9:35 and 9:00 forecasts so the page can show how the open forecasts are doing all day.
      morning_forecast: morning.status === 'ok' ? morning : null,
      preopen_forecast: pre9.status === 'ok' ? pre9 : null,
      intraday_forecasts: intraday,
      model_info: { train: model.train, checkpoints: model.models.map((m) => ({ time: m.time, ...m.test })) },
    });
  } catch (e) {
    res.status(502).json({ status: 'error', message: String(e.message || e) });
  }
}
