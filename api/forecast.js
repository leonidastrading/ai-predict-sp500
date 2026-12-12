// GET /api/forecast — today's SPY range forecast and up/down path bands.
// GET /api/forecast?date=YYYY-MM-DD — replay of a past session (all its forecasts against what happened).
// Data: Alpaca market data with the account's own keys (env ALPACA_API_KEY_ID, ALPACA_API_SECRET_KEY).
//   Prior sessions, after-hours and pre-market: SIP 30-minute bars (consolidated tape) including extended hours.
//   Today: SIP 1-minute bars up to 16 minutes ago + IEX 1-minute bars for the most recent minutes
//   (the free plan does not allow the latest 15 minutes of SIP data).
// Timeline (ET): from 9:16 the 9:00 pre-open forecast; from 9:35 the intraday forecasts; after the close, review.
import { forecast, toMin } from '../lib/model.js';
import { etParts, bars, regular, summarise, complete, preFromSummary } from '../lib/alpaca.js';
import { modelFor } from '../lib/versions.js';
import { spxPerSpy } from '../lib/spx.js';

const PREOPEN_READY = toMin('09:16'); // 9:00 bar is on the free SIP feed 15 minutes later

let cache = { key: null, sum: null };
let dcache = { key: null, sum: null };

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
    const q = (req && req.query) || {};
    const want = typeof q.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.date) && q.date < nowEt.date ? q.date : null;

    let sum;
    if (want) {
      // 30-minute bars around the requested day: enough prior sessions for the inputs.
      if (dcache.key !== want) {
        const s = new Date(`${want}T12:00:00Z`).getTime();
        const end = Math.min(s + 1.5 * 864e5, now.getTime() - 16 * 60e3);
        dcache = { key: want, sum: summarise(await bars({ timeframe: '30Min', start: new Date(s - 50 * 864e5).toISOString(), end: new Date(end).toISOString(), feed: 'sip' }, headers)) };
      }
      sum = dcache.sum;
      if (!sum.get(want) || !complete(sum.get(want))) {
        res.status(404).json({ status: 'error', message: `No completed SPY session on ${want}.` });
        return;
      }
    } else {
      // 30-minute SIP bars with extended hours over the last 60 calendar days. Refetched when the day changes,
      // once today's pre-market to 9:00 is complete, and after the close.
      const key = `${nowEt.date}|${preReady}|${nowMin >= 16 * 60 + 16}`;
      if (cache.key !== key) {
        const start = new Date(now.getTime() - 60 * 864e5).toISOString();
        const end = new Date(now.getTime() - 16 * 60e3).toISOString();
        cache = { key, sum: summarise(await bars({ timeframe: '30Min', start, end, feed: 'sip' }, headers)) };
      }
      sum = cache.sum;
    }
    const priorDays = (session) => [...sum.values()].filter((e) => e.date < session && complete(e));
    const preOf = (session) => {
      if (session === nowEt.date && !preReady) return null; // 8:30 bar not complete yet
      return preFromSummary(sum.get(session));
    };
    const replay = async (session) => {
      const s = new Date(`${session}T06:00:00-05:00`); // covers 9:30-16:00 ET in both EST and EDT
      return (await bars({ timeframe: '1Min', start: s.toISOString(), end: new Date(Math.min(s.getTime() + 12 * 3600e3, now.getTime() - 16 * 60e3)).toISOString(), feed: 'sip' }, headers))
        .filter((b) => b.date === session && regular(b));
    };

    let session = nowEt.date;
    let evalMin = nowMin;
    let live = true;
    let preopen = false;
    let todayBars = [];
    if (want) {
      session = want;
      todayBars = await replay(session);
      evalMin = 16 * 60;
      live = false;
    } else {
      // Today's regular-session minute bars.
      const dayStart = new Date(`${nowEt.date}T00:00:00-05:00`);
      const sipEnd = new Date(now.getTime() - 16 * 60e3);
      const marketStarted = nowMin >= 570;
      if (marketStarted && sipEnd > dayStart) {
        todayBars = (await bars({ timeframe: '1Min', start: dayStart.toISOString(), end: sipEnd.toISOString(), feed: 'sip' }, headers))
          .filter((b) => b.date === nowEt.date && regular(b));
      }
      const lastSip = todayBars.length ? todayBars[todayBars.length - 1].hm : null;
      const iex = !marketStarted ? [] : (await bars({ timeframe: '1Min', start: new Date(now.getTime() - 20 * 60e3).toISOString(), feed: 'iex' }, headers))
        .filter((b) => b.date === nowEt.date && regular(b) && (!lastSip || b.hm > lastSip));
      todayBars = todayBars.concat(iex);
      if (!todayBars.length) {
        const todayPre = preOf(nowEt.date);
        if (todayPre && nowMin < 570 + 15) {
          preopen = true; // pre-open forecast from the 9:00 price
        } else {
          // Market not open today (or no data): replay the last full session.
          const full = [...sum.values()].filter((e) => complete(e) && e.date <= nowEt.date);
          session = full[full.length - 1].date;
          todayBars = await replay(session);
          evalMin = 16 * 60;
          live = false;
        }
      }
    }
    const { model, version, live: modelLive } = modelFor(session);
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
    // SPX points per SPY dollar from the prior session's closes (fixed 10.03 if the SPX close cannot be fetched).
    const spx = await spxPerSpy(days);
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
      replay_date: want,
      model_version: version,
      model_live: modelLive,
      as_of_et: `${nowEt.date} ${nowEt.hm}`,
      last_bar_et: lastBar ? lastBar.t : '09:00',
      last_price: lastBar ? lastBar.c : (today.pre ? today.pre.p900 : null),
      session_high: tb.length ? Math.max(...tb.map((b) => b.h)) : null,
      session_low: tb.length ? Math.min(...tb.map((b) => b.l)) : null,
      session_complete: Boolean(want || (lastBar && toMin(lastBar.t) >= 959) || !live),
      spx_per_spy: spx.ratio,
      spx_ratio_source: spx.source,
      spx_ratio_date: spx.date,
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
