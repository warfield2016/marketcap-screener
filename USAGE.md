# IR Lead-Gen Screener — Complete Usage Guide

A lead-generation platform for micro/small-cap investor-relations firms.
It finds US-listed companies likely to **need and buy IR services**, ranks
them by a two-axis score (visibility need × ability to pay a retainer), and
arms the first call with contacts and talking points — built entirely on
free, key-less public data (SEC EDGAR, NASDAQ public JSON, Google News RSS).

Live app: `https://marketcap-screener-web.vercel.app`
Local: `node dev-server.js` → http://localhost:3210

---

## 1. The three pages

### 1.1 `/` — NASDAQ Screener (universe builder)

Builds the prospect universe by market-cap band.

The page loads every listed company once, then filters in the browser, so
changing the band, exchange or sector is instant. **Refresh data** loads it
again. If that load fails, the page asks the API for just the selected band.

**Controls**
- **Size chart** — each bar counts the companies at that market cap, on a
  logarithmic scale. Drag either handle, drag the whole band, or use the arrow
  keys on a handle. The buttons under it (Nano to Mega) pick a standard size.
  Companies under $1M are counted in the results but not drawn.
- **Min / Max ($M)** — the same band as numbers. The sellable sweet spot for
  IR retainers is roughly $10M–$500M.
- **Exchanges** — NASDAQ / NYSE / AMEX, plus OTC (sized by public float).
- **Sector** — optional exact-sector filter.
- **Search box** — free-text filter over symbol/company/sector/industry/
  country; every action button operates on the *currently filtered* rows.

**Action buttons**
- **Score IR-fit (SEC)** — scores **all shown rows** (4 in parallel,
  skipping rows already scored today) through the Need×Ability engine.
  Fills the `IR-fit`, `Cov` (analyst count) and `Inst%` (institutional
  ownership) columns. Hover a score for the itemized reasons and cautions.
  `!` = scoring failed for that row — click the button again to retry only
  the failures. A ~2,000-row band takes ~20–25 min on the first run;
  progress saves every 25 rows, so closing the tab loses at most a few and
  a re-click resumes. Scores persist for the calendar day in your browser
  (localStorage) and survive reloads.
- **Enrich shown (SEC)** — pulls phone, cash and total liabilities from
  SEC for **all shown rows** (4 in parallel, cached rows skip; resumable
  the same way).
- **Short interest (FINRA)** — fills **every shown row** from a single
  market-wide FINRA consolidated pull (seconds, no per-ticker calls);
  sorts by most-shorted.
- **Download CSV** — everything visible plus all enrichment columns
  (score, tier, need, ability, matched signals, cautions, coverage,
  institutional %, short data, phone, cash, liabilities).

**Reading the score column** — color = tier: red **Hot** (≥60), orange
**Warm** (40–59), teal **Watch** (22–39), grey **Low**, dark **Avoid✕**
(hard disqualifier — bankruptcy or Form 25/15 deregistration).

Warrants, units and rights are filtered out automatically — the underlying
common stock is the lead, not its derivatives.

### 1.2 `/leads.html` — Lead Feed (the Monday-morning page)

Auto-loads on open: every company that fired an IR-buying trigger in the
window, plus the live NASDAQ deficiency list and the IPO pipeline.

**Controls**
- **Window** — 3 / 7 / 14 days of trigger events.
- **Min / Max cap** — the band used to join market caps and (by default)
  filter the feed.
- **Show** — *Only in cap band* (default) or *All triggers*; pre-IPO S-1
  registrants have no market cap yet and are always kept — they are the
  earliest leads in the whole system.

**Trigger buckets** (click chips to toggle):

| Bucket | Source | Why it's a lead signal |
|---|---|---|
| Raised money | 424B4/B5 priced deals, 8-K item 3.02 | Cash for a retainer just landed; new investors were promised a story |
| Registering (S-1/F-1) | New registrations | Going public / raising — needs demand, ideally engaged months early |
| New shelf | S-3/F-3 | A raise is coming; its price depends on liquidity built now |
| Listing deficiency | 8-K item 3.01 | 180-day exchange clock, board-visible urgency |
| Officer change | 8-K item 5.02 | New CFO/CEO reviews vendors in first 90 days (high volume — filter down) |
| Auditor change / Restatement | 8-K 4.01 / 4.02 | Governance repair needs proactive comms |
| Late filer | NT 10-K/10-Q | Distress + credibility gap (check cash before pitching) |
| Exchange listing (8-A) | Form 8-A12B | New listing or OTC uplisting completing |
| Spin-off | Form 10-12B | SpinCo inherits mismatched holders, zero coverage |
| Activist 13D | SCHEDULE 13D | Management suddenly needs to court its base |
| Bankruptcy | 8-K 1.03 | Disqualifier now; watchlist for post-emergence |

**Working the list**
- **NEW badge** — events not present on your last visit.
- **Status dropdown** per row (New/Contacted/Meeting/Proposal/Won/Lost/Bad
  timing) — persists in your browser and appears in exports.
- **Suppression list** (bottom panel) — paste tickers of existing clients
  and dead deals; they vanish from the feed and every export.
- **Export call list CSV** — HubSpot-compatible headers
  (`company_name, ticker, cik, market_cap, trigger_event, why_now,
  lead_status, lead_source, …`), dedupe on `ticker`.

**Lower panels** — the full NASDAQ noncompliant list (every live
deficiency with notification date = its 180-day clock start) and the IPO
pipeline (priced = must build IR now; filed = pitch 6–12 months early).

### 1.3 `/report.html` — Company Report (the pre-call brief)

Enter a ticker (or arrive via any "report" link). The top loads instantly:
contacts (SEC-filed phone/HQ), market data, latest financials, capital-
markets flags, and the 10-K business description on demand.

Click **"Load deep data"** for the full brief:

- **IR lead score panel** — score, tier, Need × Ability breakdown, every
  matched signal as a chip, cautions in red. "Partial" warning appears if
  EDGAR was flaky during scoring — re-run for a complete score.
- **Pitch angles** — auto-generated talking points ("Zero sell-side
  coverage…", "~$145K/day dollar volume — institutions need ~$250K…",
  "Closed a raise on … — money in the bank"). Verify before quoting.
- **Leadership & team** — CEO/CFO and officers from SEC Form 3/4/5 with
  dates; last officer-change 8-K; employee count; proxy pay parse.
- **Coverage & ownership** — analyst count + covering brokers (NASDAQ),
  institutional % + holder churn (13F aggregate).
- **Incumbent IR firm** — scans the company's EDGAR-filed press releases
  for ~22 known IR agencies. Verdicts: `has-agency` (displacement pitch or
  skip), `stale-agency` (>18mo — churn window), `no-known-agency` /
  `no-ir-presence` (greenfield). Also extracts the IR contact email when
  present. Coverage is partial by design — only releases filed to EDGAR.
- **Media visibility** — 90-day Google News classification: earned
  coverage vs the company's own press releases vs auto-generated quote
  pages, last real mention, and **paid-promotion footprint** flags (New to
  The Street, Proactive, etc. — a client-quality / §17(b) caution).
- **Short interest**, **liabilities/cash/cost breakdowns**, **90-day
  volume & price chart**.
- **Compare to sector peers** — pulls 5 same-sector, similar-cap peers
  with their analyst counts and dollar volumes, plus the auto-generated
  talking point ("median peer trades $1.2M/day vs your $85K - 14x your
  liquidity. That gap is the pitch.")
- **Draft outreach email** — assembles a 3-line first-touch email from the
  pitch angles, addressed to the CFO/CEO found in filings, with copy and
  mailto buttons. Draft-only: you send from your own client (CAN-SPAM:
  real headers, physical address, honored opt-outs are on the sender).
- **Download PDF** (print) / **Download CSV** — the whole brief flattens
  into one CSV, formula-injection-safe.

---

## 2. The scoring model (`api/signals.js`)

```
score = round( NEED (0-100) x ABILITY (0.3-1.25) x TIMING (0.6-1.25) )
NEED  = VISIBILITY (cap 40) + TRIGGERS (cap 60) + INTERACTIONS
```

**TIMING - "is the buying window open THIS week?"** Each trigger has a
receptivity kernel that ramps up (a day-old CFO is onboarding, not
buying), plateaus through the receptive window, then decays:
raise = 7-90 days; new CEO/CFO = days 30-120 (the classic vendor-review
window); deficiency = a countdown to its 180-day deadline (full value
first 60 days); market debut = days 30-180 (post-IPO quiet period first).
Correlated triggers combine by MAX within a family (one financing event =
one window: raise/S-1/ATM/shelf), families combine noisy-or, and the 0.6
floor keeps chronic-need companies visible. The report shows which
windows are open ("financing (78%), compliance clock (100%)").

**INTERACTIONS** (each needs both halves): deficiency + >=$5M cash ("can
afford the cure") +8; zero coverage + >=$10M revenue ("coverable story")
+8; raise closed + zero earned media ("money and silence") +6; **baby
shelf** (public float <$75M + live S-3: raises legally capped at 1/3 of
float per year, so IR-driven cap growth increases raise capacity) +8.

The daily digest also annotates each lead's **earnings window** (from the
NASDAQ earnings calendar): "post-print window" = call now, "pre-print
quiet" = wait until after the report.

Two themes, because visibility signals (coverage, ownership, volume,
media) all measure one slow-moving "small and ignored" factor, while
triggers are time-sensitive events - capping each prevents a statically
obscure company from outranking a fresh trigger.

**VISIBILITY theme (max 40) - "how invisible are they?"**

| Signal | Points |
|---|---|
| Zero sell-side coverage (thin 1-2 analysts: +8) | +14 |
| Newly public <=18 months (<3 years: +6) | +12 |
| Institutional ownership <10% (<25%: +5) | +9 |
| Dollar volume <$250K/day (<$1M: +4) | +8 |
| No earned media in 90d (<=2 stories: +3) | +6 |

**TRIGGER theme (max 60) - each decays linearly with age** (365-day
horizon; the deficiency decays along its own 180-day compliance clock):

| Trigger | Base points |
|---|---|
| Listing deficiency 8-K 3.01 | 12 |
| **New CEO/CFO appointed** - the 5.02 filing text is fetched and classified; director-only changes (71% of all 5.02s) score zero | 10 |
| CEO/CFO departure (successor incoming) | 7 |
| Live registration S-1/S-3 | 8 |
| Late filing NT | 5 |
| Registration declared EFFECTIVE (can legally raise now) | 6 |
| Reverse split / Serial ATM (424B5 only) / Going-concern+shelf | 4 each |
| Auditor change / Restatement / churn >=5 | 3 each |

**ABILITY - "can they fund an $8-15k/mo retainer?"**
- Base from cash: >=$20M -> 1.1 / >=$5M -> 1.0 / $2-5M -> 0.8 / <$2M ->
  0.5 / unknown -> 0.9 / non-USD reporter -> 0.9 (unconverted)
- Raise closed in 270d (424B4/B5 or 8-K 3.02 only - **resale 424B3s are
  excluded**): raise dated AFTER the last balance sheet -> cash tier
  floored at 1.0 **+0.15**; dated before it (proceeds already inside the
  cash number) -> +0.05 only
- Live S-3/F-3 shelf -> +0.05
- Runway <6mo with no financing path -> x0.55; going concern with no
  financing path -> x0.7

**CAUTIONS** (flags, never fit points): going-concern doubt, toxic
variable-conversion financing, dilution >=100% YoY, runway <6mo, serial
late filer, sub-$1 stock, stale financials, shell risk, paid-promotion
footprint, **resale registration 424B3 live (dilution overhang)**,
**Form 25 notice** (often a warrant/class delisting - verify which
security; the common may still be listed).

**AVOID (score 0)**: bankruptcy 8-K 1.03, Form 15 class deregistration
(going dark), **pre-deal blank-check SPACs (SIC 6770)** - the lead moment
is the de-SPAC, not before.

Every input is auditable — the response includes the source URLs.

---

## 3. API reference

All endpoints are GET, return JSON, and set permissive CORS. Ticker
formats: SEC dash form (`BF-B`) and dot form (`BF.B`) both accepted.

### Universe & scoring
| Endpoint | Params | Notes |
|---|---|---|
| `/api/screener` | `min`, `max` ($M), `exchanges=nasdaq,nyse,amex`, `sector`, `format=csv` | NASDAQ universe, warrants/units filtered, 5-min edge cache |
| `/api/signals` | `ticker` (req), `price`, `cap`, `ipo` (hints avoid extra fetches) | The score. `partial:true` → EDGAR flaked, result not edge-cached |
| `/api/feed` | `days` (1–14, default 7) | Market-wide trigger feed with buckets; `truncated`/`partial` flags |

### Market-wide lists (`/api/lists?kind=…` + rewrites)
| Rewrite | Notes |
|---|---|
| `/api/deficient` | Full NASDAQ noncompliant list + pending suspensions, 6h cache |
| `/api/ipos?months=N` | IPO calendar: priced / upcoming / filed, N≤6 months |

### Per-ticker market data (`/api/market?kind=…` + rewrites)
| Rewrite | Returns |
|---|---|
| `/api/analysts?ticker=X` | Analyst count, covering brokers, price target. `null` = NASDAQ doesn't know the symbol (≠ zero coverage) |
| `/api/inst?ticker=X` | Institutional %, holder counts, churn, top holders |
| `/api/short?ticker=X` | Short shares, days-to-cover, change vs prior settlement |
| `/api/volume?ticker=X` | 90 daily closes + volumes, average volume |
| `/api/visibility?ticker=X[&name=Company]` | 90-day media classification: `realCount90d`, `wireCount90d`, `lastReal`, `promoFlags`. Generic names are ticker-anchored automatically |

### Per-ticker SEC deep data
| Endpoint | Returns |
|---|---|
| `/api/lookup?ticker=X` | Contacts (phone/HQ/website), key financials, runway, filing flags, quote |
| `/api/financials?ticker=X` | Liabilities / cash / operating-cost line items from XBRL |
| `/api/tenk?ticker=X` | 10-K Item 1 business description + employee count |
| `/api/comp?ticker=X` | Executive pay from DEF 14A summary-comp table (best-effort) |
| `/api/officers?ticker=X` | CEO/CFO + officers from Form 3/4/5 XML, LinkedIn search links |
| `/api/irfirm?ticker=X` | Incumbent-IR-agency verdict + evidence + IR contact email |

### Automation
`/api/cron` — the daily brief. Plain GET = digest preview (never emails).
Scheduled runs (Vercel cron, daily 11:00 UTC) authenticate with
`Authorization: Bearer $CRON_SECRET` and additionally send the email.
`/api/cron?csetest=1` = Tier-2 diagnostics probe.

**Env vars** (all optional, everything degrades gracefully):

| Var | Purpose |
|---|---|
| `CRON_SECRET` | Authenticates scheduled runs (set) |
| `RESEND_API_KEY`, `DIGEST_TO`, `DIGEST_FROM` | Email delivery of the daily brief |
| `SLACK_WEBHOOK_URL` | Posts the daily brief to a Slack channel (Incoming Webhook) |
| `GOOGLE_CSE_KEY`, `GOOGLE_CSE_CX` | Tier-2 web checks on top 5 leads: incumbent-IR detection beyond EDGAR + CFO LinkedIn lookup (~10 of the 100 free queries/day) |

---

## 4. Recommended workflows

**The Monday routine (10 min).** Open `/leads.html` (or read the emailed
brief). Scan NEW badges in the deficiency / raised / uplist buckets. Set
statuses as you triage. Export the call-list CSV → import to HubSpot
(dedupe key: ticker). Call the top of the list; the report link next to
each row is the pre-call brief.

**Play-based prospecting.** Pick one play — *deficiency*, *fresh IPOs
(30–180 days post-pricing is the sweet spot)*, or *just-raised* — pull the
relevant list, score it, work it top-down. The two-axis score does the
triage: a Hot with clean cautions is a green light; a Hot with
going-concern + toxic-financing cautions is a client-quality risk no
matter how high the need.

**Pre-call prep (2 min per name).** Report page → Load deep data → read
Pitch angles top-to-bottom → check the Incumbent-IR verdict to choose
greenfield vs displacement framing → check cautions so you're never
surprised on the call.

**Hygiene.** Keep the suppression list current (clients, dead deals).
Re-import weekly exports into the same CRM pipeline — ticker-dedupe
updates rather than duplicates. Scores refresh daily (browser cache is
per-day; edge cache 1h).

---

## 5. Data sources, limits, and honest caveats

- **SEC EDGAR** (submissions JSON with 8-K item codes, XBRL companyfacts,
  full-text search, Form 3/4/5 XML). Fair-access etiquette is built in:
  declared User-Agent, ≤10 req/s, retries on EDGAR's intermittent
  200-with-error-body responses. FTS results cap at 100/page.
- **NASDAQ public JSON** (screener, quote, short interest, analysts,
  institutional holdings, IPO calendar, noncompliant list) — unofficial
  endpoints; cached aggressively; a NASDAQ outage degrades those columns
  to blank, never to wrong data.
- **Google News RSS** (media visibility) — keyless, 100-item cap,
  classified into earned / wire / auto-generated / promo.
- **Known limitations**: IR-firm detection only sees press releases
  *filed to EDGAR* (absence ≠ proof of no agency); officer names require
  recent Form 3/4/5 filings (fallback: the proxy link); analyst and
  institutional data are NASDAQ-listed-centric (OTC names return null);
  media classification is heuristic — spot-check before quoting on a call;
  8-K 5.02 can't distinguish a CFO hire from a director retirement without
  opening the filing.
- **Compliance posture**: 100% public data, issuer-facing B2B prospecting
  only. Outputs are not investment advice and must not be repurposed as
  investor-facing promotion (§17(b) territory — the promo-footprint
  caution exists exactly to keep risky clients visible).

---

## 6. Operations

- **Local dev**: `node dev-server.js` (mounts every `api/*.js`, mirrors
  the production rewrites, serves the pages on :3210).
- **Deploy**: `npx vercel deploy --prod --yes` from the repo root, or push
  to `main` with Vercel Git integration.
- **Function budget**: 12/12 Hobby-plan slots used — new endpoints must
  fold into the `market.js` / `lists.js` dispatchers.
- **Caching**: screener 5min · signals/volume 1h · feed 30min ·
  lists 6h · analysts/inst/visibility/officers/irfirm 24h · cron no-store.
- **Cron**: `0 11 * * *` UTC daily (Hobby = daily granularity), 120s
  budget, deadline-aware — returns a partial digest rather than timing out.
