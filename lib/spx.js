// SPX points per SPY dollar, measured from the last completed session's closes:
//   ratio = SPX close / SPY 4:00 pm close (same day).
// SPX is not on the Alpaca feed, so its daily close comes from the Cboe index history file (FRED as a fallback).
// The SPY closes passed in are dividend-adjusted (Alpaca adjustment=all), so on an ex-dividend day the prior close
// is already on today's basis and the ratio does not jump.
// If neither source answers, the page falls back to a fixed 10.03 and says the SPX figures are approximate.
export const FALLBACK = 10.03;
const CBOE = 'https://cdn.cboe.com/api/global/us_indices/daily_prices/SPX_History.csv';
const FRED = 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=SP500&cosd=';

let memo = { at: 0, map: null };

async function text(url, ms = 4000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { signal: c.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  } finally { clearTimeout(t); }
}

// 'MM/DD/YYYY,7066.17' (Cboe) or 'YYYY-MM-DD,7066.17' (FRED) -> Map(date -> close), last `keep` rows.
export function parse(csv, keep = 400) {
  const out = new Map();
  for (const line of csv.trim().split(/\r?\n/).slice(-keep)) {
    const [d, v] = line.split(',');
    const x = Number(v);
    if (!d || !Number.isFinite(x) || x <= 0) continue;
    const m = d.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    const iso = m ? `${m[3]}-${m[1]}-${m[2]}` : /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
    if (iso) out.set(iso, x);
  }
  return out;
}

async function closes(need) {
  const fresh = memo.map && (memo.map.has(need) || Date.now() - memo.at < 10 * 60e3);
  if (fresh) return memo.map;
  let map = null;
  try { map = parse(await text(CBOE)); } catch (e) { map = null; }
  if (!map || !map.has(need)) {
    try {
      const from = new Date(Date.now() - 500 * 864e5).toISOString().slice(0, 10);
      const alt = parse(await text(FRED + from));
      if (alt.size && (!map || alt.has(need))) map = alt;
    } catch (e) { /* keep what we have */ }
  }
  if (map && map.size) memo = { at: Date.now(), map };
  return map && map.size ? map : memo.map;
}

// days: completed prior sessions, oldest first, each { date, c } (SPY regular-session close).
// Uses the most recent of them that has an SPX close (normally the session before the one shown).
export async function spxPerSpy(days) {
  const last = days.slice(-5).reverse();
  if (!last.length) return { ratio: FALLBACK, source: 'fixed', date: null };
  try {
    const map = await closes(last[0].date);
    for (const e of last) {
      const s = map && map.get(e.date);
      const r = s && e.c ? s / e.c : null;
      if (r && r > 9.5 && r < 10.5) return { ratio: Math.round(r * 1e4) / 1e4, source: 'close', date: e.date };
    }
  } catch (e) { /* fall through */ }
  return { ratio: FALLBACK, source: 'fixed', date: null };
}
