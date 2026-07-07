# Backtest report — score vs. real IR-engagement labels

Panel: **338 labeled engagements** (T-30 scoring) vs **1014 same-era 10-K-filer controls**; 338 paired T-365 self-controls.

## 1. Separation (T-30)

| | labels | controls |
|---|---|---|

| mean score | **10.3** | 7.7 |
| median | 6 | 4 |
| % ≥60 (Hot) | 0.9% | 0.6% |
| % ≥40 (Warm+) | 2.7% | 2.9% |

**Lift @Hot: 1.50x · Lift @Warm+: 0.93x**

Decile occupancy (0=lowest joint decile):

| decile | labels | controls |
|---|---|---|
| 0 | 0 | 0 |
| 1 | 0 | 0 |
| 2 | 93 | 310 |
| 3 | 18 | 117 |
| 4 | 17 | 63 |
| 5 | 36 | 119 |
| 6 | 34 | 119 |
| 7 | 41 | 95 |
| 8 | 44 | 102 |
| 9 | 55 | 89 |

## 2. Timing validity (paired self-control)

Same company, T-30 vs T-365 before engagement: score **rose into the engagement in 40.2%** of pairs, flat 18.9%, fell 40.8%.
Mean timing multiplier: T-30 = 1.00 vs T-365 = 0.90.

## 3. Signal prevalence at T-30 (share of group firing each signal)

| signal | labels | controls |
|---|---|---|
| Late filing NT | 35% | 49% |
| Live registration S-1/S-3 | 34% | 21% |
| Leadership churn | 22% | 21% |
| New CEO/CFO appointed | 14% | 15% |
| Auditor change 8-K 4.01 | 13% | 14% |
| Public <3 years | 13% | 11% |
| Registration declared effective | 21% | 8% |
| Newly public | 9% | 9% |
| Listing deficiency 8-K 3.01 | 7% | 8% |
| Restatement 8-K 4.02 | 2% | 7% |
| CEO/CFO departure | 4% | 4% |
| Serial ATM/424B5 takedowns | 1% | 1% |
| Baby shelf: float $12M <$75M + live S-3 — cap growth raises legal raise capacity | 1% | 0% |
| Baby shelf: float $41M <$75M + live S-3 — cap growth raises legal raise capacity | 1% | 0% |

## Cohort

Labels by firm: generic:153, MZ Group:51, Renmark:21, KCSA:17, Hayden IR:16, CORE IR:15, RedChip:14, Crescendo Communications:11, Skyline Corporate Communications:9, TraDigital:7, ClearThink:6, Lytham Partners:4

Labels by year: 2005:10, 2006:10, 2007:18, 2008:20, 2009:14, 2010:15, 2011:13, 2012:20, 2013:12, 2014:13, 2015:11, 2016:13, 2017:15, 2018:12, 2019:10, 2020:11, 2021:26, 2022:29, 2023:19, 2024:20, 2025:17, 2026:10

## Caveats (pre-registered)
- NASDAQ-sourced signals (analysts, institutional %, dollar volume, price),
  media, and FTS-based signals (going concern, toxic) are unavailable at
  historical dates and were nulled for BOTH labels and controls — the
  separation measured here comes from filing-derived signals only, so it is
  a LOWER BOUND on the full model's separation.
- Controls are same-era 10-K filers (not cap/sector matched) — the lift
  partially reflects "small active filers buy IR" as well as signal quality.
- Labels skew to firms that announce engagements via EDGAR-filed releases
  (pre-2018) plus GlobeNewswire (recent); wire labels required name→CIK
  resolution and dropped unresolvable (mostly OTC) companies.
