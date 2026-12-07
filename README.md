# SPY move forecast

A one-page site that forecasts today's SPY high-to-low range from 9:35 ET, updates it at 10:00, 11:00, 12:00, 13:30, 14:30 and 15:30, and draws how up days and down days have usually traveled from the current price. After the close it shows the day against its 9:35 forecast.

## Setup

Add two environment variables in the Vercel project (Settings → Environment Variables, for Production and Preview):

- `ALPACA_API_KEY_ID`
- `ALPACA_API_SECRET_KEY`

Paper-account keys work; the free Alpaca data plan is enough.

## Files

- `index.html` — the page (no build step).
- `api/forecast.js` — Vercel function: reads SPY bars from Alpaca and applies the model.
- `lib/model.js` — the forecast math (no network).
- `model.json` — quantile-regression coefficients and averaged path shapes, trained in QuantConnect (project "AI-research/SPX move forecast") on SPY minute bars, Jan 2015 to Dec 2026. Contains no price data.

Backtest-based statistics; not a recommendation and not investment advice.
