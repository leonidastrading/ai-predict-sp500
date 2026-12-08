// Alpaca market data helpers shared by api/forecast.js and api/history.js.
import { toMin } from './model.js';

const BASE = 'https://data.alpaca.markets/v2/stocks/SPY/bars';

export const etParts = (d) => {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
};

export async function bars(params, headers) {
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

export const regular = (b) => toMin(b.hm) >= 570 && toMin(b.hm) < 960; // bar starts 9:30..15:59 ET
const preMarket = (b) => toMin(b.hm) >= 240 && toMin(b.hm) < 540; // 30-min bars starting 4:00..8:30 = 4:00-9:00
const afterHours = (b) => toMin(b.hm) >= 960 && toMin(b.hm) < 1200; // 16:00-20:00

// Per-date summary from 30-minute bars: regular-session OHLC, pre-market to 9:00, after-hours.
export function summarise(b30) {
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
export const complete = (e) => e.nreg >= 7 && e.last_reg >= '12:30';

// Pre-market to 9:00 for a past session from its summary.
export const preFromSummary = (e) => (e && e.p900 !== undefined ? { h: e.pre_h, l: e.pre_l, v: e.pre_v, p900: e.p900 } : null);
