# US Market-Cap Screener + Company Research

A small web app for screening US-listed micro/small caps and pulling
deep company data from public sources. No API keys required.

## Pages
- `index.html` — NASDAQ/NYSE/AMEX market-cap screener (filter, enrich rows, CSV)
- `report.html` — per-company report: contacts, financials, 10-K business
  description, liabilities/cash/cost breakdowns, exec pay, employee count,
  90-day volume; export to PDF and CSV

## Data sources
- SEC EDGAR (submissions, XBRL companyfacts, 10-K, DEF 14A proxy)
- NASDAQ (screener + quote), Stooq (daily price/volume)

## API (Vercel serverless functions, Node)
`api/screener.js`, `api/lookup.js`, `api/tenk.js`, `api/financials.js`,
`api/volume.js`, `api/comp.js`

## Deploy
Vercel: `vercel deploy --prod` from this folder, or connect this repo to
Vercel's Git integration for auto-deploy on push.

Not investment advice.
