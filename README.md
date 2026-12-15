# US Market-Cap Screener and IR Lead Finder

[![tests](https://github.com/warfield2016/marketcap-screener/actions/workflows/test.yml/badge.svg)](https://github.com/warfield2016/marketcap-screener/actions/workflows/test.yml)

**Live:** https://marketcap-screener-web.vercel.app

A web app for finding and qualifying **investor-relations leads** among US
micro/small-cap public companies — built entirely on free, key-less public
data (SEC EDGAR + NASDAQ). Screen the universe, watch trigger events, rank by
who needs IR *and can pay for it*, and walk into every call with a pitch sheet.

## Pages
- `index.html` — market-cap screener (NASDAQ/NYSE/AMEX) with a draggable size
  chart of the whole market and **IR-fit scoring**: ranks shown companies by *Need × Ability-to-pay*, fills analyst
  coverage + institutional-ownership columns, hover a score for the reasons.
- `leads.html` — **the Monday-morning lead feed**: every company that fired an
  IR-buying trigger this week (priced offerings, S-1s, new shelves, listing
  deficiencies, officer changes, auditor changes, late filers, 8-A uplistings,
  spin-offs, activist 13Ds), collapsed to **one row per company** carrying all
  of its trigger labels. "Score & enrich" fills the IR-fit score plus phone, HQ
  country, business, and incumbent-IR-agency status per lead; joined with market
  caps, plus the live NASDAQ deficiency list and the IPO pipeline. Lead
  status/notes persist locally; suppression list; CRM-ready CSV export (incl.
  country, business, phone, IR-firm status).
- `report.html` — per-company **pre-call brief**: contacts, CEO/CFO names
  (Form 3/4), analyst coverage, institutional ownership, incumbent-IR-firm
  detection, auto-generated pitch angles, financials, 10-K business
  description, exec pay, 90-day volume; PDF/CSV export.

The three pages share `assets/app.css` (light, dark and print styles) and
`assets/theme.js`.

## Scoring model (api/signals.js → lib/score.js)
`score = Need (0-100) × Ability-to-pay (0.3-1.25) × Timing (0.6-1.25)`
- **Need** (visibility gaps capped at 40 + trigger events capped at 60 +
  interaction terms): zero/thin analyst coverage, low institutional %, dollar
  volume below the ~$250K/day institutional floor, thin earned media, newly
  public, listing deficiency, classified officer change (CEO/CFO vs
  director-only), live registrations, EFFECT notices, late filings, reverse
  split, baby-shelf (<$75M float + live S-3).
- **Ability**: cash balance, priced cash raise (424B4/B5) closed vs the last
  balance-sheet date, live shelf; discounted when runway <6mo with no financing
  path. (An unregistered 8-K 3.02 sale is a trigger, not proof of cash.)
- **Timing**: per-trigger receptivity kernels — a raise is a dead lead the week
  it closes and a hot lead ~2 weeks later; a deficiency is a 180-day countdown;
  a new CEO/CFO is most vendor-receptive in their first ~100 days.
- **Cautions** (flags, never fit points): going concern, toxic financing,
  ≥100% dilution, sub-$1 stock, stale financials, shell risk, resale 424B3.
- **Avoid** (score 0): bankruptcy 8-K 1.03, Form 15 deregistration, blank-check
  SPAC (SIC 6770).

## Data sources (all free, no API keys)
- SEC EDGAR: submissions JSON (8-K item codes), XBRL companyfacts, full-text
  search (efts.sec.gov — also unscoped as the trigger feed), Form 3/4/5 XML
  (officer names), press-release exhibits (IR-firm detection)
- NASDAQ public JSON: screener, quote/summary, short interest, analyst
  ratings, institutional holdings, IPO calendar, noncompliant-companies list

## API (Vercel serverless functions, Node)
`screener` `lookup` `signals` `feed` `deficient` `ipos` `analysts` `inst`
`officers` `irfirm` `tenk` `financials` `volume` `comp` `short`

## Daily brief (api/cron.js)
A Vercel cron hits `/api/cron` daily (11:00 UTC): scores the week's hottest
in-band triggers and returns a digest JSON (cached 6h — GET it anytime as a
preview). Optional env vars unlock more:
- `CRON_SECRET` — Vercel sends it as a Bearer token on scheduled runs;
  email only fires on authorized runs
- `RESEND_API_KEY` + `DIGEST_TO` (+ `DIGEST_FROM`) — emails the digest
- `GOOGLE_CSE_KEY` + `GOOGLE_CSE_CX` — Tier-2 web-SERP checks on the top 5
  leads (incumbent-IR-firm detection beyond EDGAR, CFO LinkedIn lookup);
  Google Programmable Search free tier is 100 queries/day, the cron uses ~10

## Does the score work?
Partly. `backtest/` tests it against 338 past investor-relations engagements
found in public filings, and 1,014 companies that filed 10-Ks in the same years.

| | IR engagements | Comparison companies |
|---|---|---|
| Mean score 30 days before | 10.3 | 7.7 |
| Share in the top tenth of scores | 16.3% | 8.8% |
| Live S-1/S-3 registration | 34% | 21% |
| Late filing notice | 35% | 49% |

- The very top scores are more common among companies that hired an IR firm, but
  the 40+ tier is **not** (2.7% against 2.9%).
- Late filings point the wrong way, so that signal needs a lower weight.
- Analyst, ownership, volume and media data can't be rebuilt for past dates, so
  only the filing-based part of the score was tested.

Use it to sort a list for research, not to predict who will sign. Full results:
[backtest/report.md](backtest/report.md).

## Run locally
Needs Node 18 or later and no packages.

```bash
export SEC_CONTACT="you@example.com"   # the SEC asks for a contact email
node dev-server.js                     # http://localhost:3210
npm test
```

## Documentation
Full usage guide — every page, endpoint, the scoring model, and
recommended workflows: [USAGE.md](USAGE.md)

## Deploy
Vercel: `vercel deploy --prod` from this folder, or connect the repo to
Vercel's Git integration for auto-deploy on push.

All data comes from public SEC filings and public exchange pages. This tool is
for issuer-facing business development only — it is not investment advice and
produces no investor-facing content.

## About this repository
Built from June to July 2026 in a private repository and published in December
2026. Commit dates are original; commit messages were shortened and some files
removed to keep private details out.

MIT licensed.
