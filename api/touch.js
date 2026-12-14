// GET /api/touch — paper tally of the SPX 0DTE touch test on live days, priced with SPY 0DTE options (x10).
// Rules and pricing: lib/touch.js. Forecast levels: the live model for each day (lib/versions.js), same as the page.
import { forecast, toMin } from '../lib/model.js';
import { etParts, bars, regular, summarise, complete, preFromSummary } from '../lib/alpaca.js';
import { modelFor, LIVE_FROM } from '../lib/versions.js';
import { findEntries, priceEntry, occ, findBreaks, priceBreak, BREAKS } from '../lib/touch.js';

const OPT = 'https://data.alpaca.markets/v1beta1/options/bars';
let dayCache = new Map(); // completed days: date -> result
let sumCache = { key: null, sum: null };

async function optionBars(symbols, date, headers) {
  const out = new Map();
  let token = null;
  for (let page = 0; page < 10; page++) {
    // Without a paid real-time plan Alpaca refuses option data from the last 15 minutes
    // (it reports this as "OPRA agreement is not signed"), so stop 16 minutes before now.
    const end = new Date(Math.min(Date.parse(`${date}T21:30:00Z`), Date.now() - 16 * 60e3)).toISOString();
    if (end <= `${date}T13:00:00Z`) return out;
    const q = new URLSearchParams({ symbols: symbols.join(','), timeframe: '1Min', start: `${date}T13:00:00Z`, end, limit: '10000', sort: 'asc' });
    if (token) q.set('page_token', token);
    const r = await fetch(`${OPT}?${q}`, { headers });
    if (!r.ok) throw new Error(`Alpaca options data: HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
    const j = await r.json();
    for (const [s, bs] of Object.entries(j.bars || {})) {
      if (!out.has(s)) out.set(s, []);
      out.get(s).push(...bs.map((b) => ({ m: toMin(etParts(new Date(b.t)).hm), c: b.c })));
    }
    token = j.next_page_token;
    if (!token) break;
  }
  return out;
}

async function runDay(date, sum, tb, closeSpy, headers, nowMin) {
  const { model } = modelFor(date);
  const days = [...sum.values()].filter((e) => e.date < date && complete(e));
  const today = { date, open: tb[0].o, bars: tb, pre: preFromSummary(sum.get(date)) };
  const lastMin = toMin(tb[tb.length - 1].t) + 1;
  const levels = [];
  for (const m of model.models) {
    if (toMin(m.time) > lastMin) continue;
    const f = forecast(model, days, today, toMin(m.time));
    if (f.status === 'ok' && f.checkpoint === m.time) levels.push({ t: m.time, hi: f.projected_high['0.5'], lo: f.projected_low['0.5'] });
  }
  const entries = findEntries(levels, tb);
  const trades = [];
  for (const e of entries) {
    const call = e.side === 'call';
    const base = call ? Math.ceil(e.spy) : Math.floor(e.spy);
    const syms = [];
    for (let i = 0; i <= 26; i++) syms.push(occ(date, call, call ? base + i : base - i));
    const ob = await optionBars(syms, date, headers);
    trades.push(priceEntry(date, e, ob, closeSpy, nowMin));
  }
  // Break trades: credit spreads in the direction of a forecast-level break (lib/touch.js BREAKS).
  const breaks = [];
  for (const e of findBreaks(levels, tb)) {
    const call = BREAKS.find((r) => r.id === e.rule).call;
    const base = call ? Math.ceil(e.spy) : Math.floor(e.spy);
    const syms = [];
    for (let i = 0; i <= 26; i++) syms.push(occ(date, call, call ? base + i : base - i));
    const ob = await optionBars(syms, date, headers);
    breaks.push(priceBreak(date, e, ob, closeSpy, nowMin));
  }
  return { date, levels: levels.map((x) => ({ t: x.t, hi: Math.round(x.hi * 100) / 100, lo: Math.round(x.lo * 100) / 100 })), trades, breaks, complete: closeSpy != null };
}

export default async function handler(req, res) {
  try {
    const keyId = process.env.ALPACA_API_KEY_ID, secret = process.env.ALPACA_API_SECRET_KEY;
    if (!keyId || !secret) { res.status(500).json({ status: 'error', message: 'Alpaca keys are not set.' }); return; }
    const headers = { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secret };
    const now = new Date(), nowEt = etParts(now), nowMin = toMin(nowEt.hm);
    const key = `${nowEt.date}|${nowMin >= 9 * 60 + 16}|${nowMin >= 16 * 60 + 16}`;
    if (sumCache.key !== key) {
      sumCache = { key, sum: summarise(await bars({ timeframe: '30Min', start: new Date(now.getTime() - 70 * 864e5).toISOString(), end: new Date(now.getTime() - 16 * 60e3).toISOString(), feed: 'sip' }, headers)) };
    }
    const sum = sumCache.sum;
    const afterClose = nowMin >= 16 * 60 + 16;
    const dates = [...sum.values()].filter((e) => complete(e) && e.date >= LIVE_FROM && (e.date < nowEt.date || afterClose)).map((e) => e.date);
    const out = [];
    for (const date of dates) {
      if (!dayCache.has(date)) {
        const s = new Date(`${date}T06:00:00-05:00`);
        const end = new Date(Math.min(s.getTime() + 12 * 3600e3, now.getTime() - 16 * 60e3));
        const tb = (await bars({ timeframe: '1Min', start: s.toISOString(), end: end.toISOString(), feed: 'sip' }, headers))
          .filter((b) => b.date === date && regular(b)).map((b) => ({ t: b.hm, o: b.o, h: b.h, l: b.l, c: b.c }));
        if (!tb.length) continue;
        dayCache.set(date, await runDay(date, sum, tb, tb[tb.length - 1].c, headers, 16 * 60));
      }
      out.push(dayCache.get(date));
    }
    // Today while the market is open: entries so far, marked at the latest option prices.
    if (!afterClose && nowMin >= 570) {
      const dayStart = new Date(`${nowEt.date}T00:00:00-05:00`);
      let tb = (await bars({ timeframe: '1Min', start: dayStart.toISOString(), end: new Date(now.getTime() - 16 * 60e3).toISOString(), feed: 'sip' }, headers))
        .filter((b) => b.date === nowEt.date && regular(b));
      const lastSip = tb.length ? tb[tb.length - 1].hm : null;
      const iex = (await bars({ timeframe: '1Min', start: new Date(now.getTime() - 20 * 60e3).toISOString(), feed: 'iex' }, headers))
        .filter((b) => b.date === nowEt.date && regular(b) && (!lastSip || b.hm > lastSip));
      tb = tb.concat(iex).map((b) => ({ t: b.hm, o: b.o, h: b.h, l: b.l, c: b.c }));
      // A failure on today's live prices should not blank the completed days.
      if (tb.length && nowEt.date >= LIVE_FROM) {
        try { out.push(await runDay(nowEt.date, sum, tb, null, headers, nowMin)); }
        catch (e) { console.error('touch: today', e); }
      }
    }
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    res.status(200).json({ status: 'ok', live_from: LIVE_FROM, break_rules: BREAKS.map((r) => ({ id: r.id, name: r.name })), as_of_et: `${nowEt.date} ${nowEt.hm}`, days: out });
  } catch (e) {
    res.status(502).json({ status: 'error', message: String(e.message || e) });
  }
}
