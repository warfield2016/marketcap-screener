#!/usr/bin/env python3
"""Analyze backtest/panel.csv -> backtest/report.md

Pre-registered metrics (docs/IMPROVEMENTS.md Track D):
  1. Label-vs-control separation at T-30: mean score, tier mix, lift at
     Hot threshold and per score-decile
  2. Timing validity (paired, self-controlled): same company scored at
     T-30 vs T-365 — does the score rise into the engagement?
  3. Signal prevalence: which signals fire for engagers vs controls
Honest caveats carried in the report: NASDAQ-sourced + media + FTS signals
are null at historical dates for BOTH groups (documented sensitivity).
"""
import csv, statistics as st
from collections import Counter, defaultdict
from pathlib import Path

P = Path(__file__).parent
rows = list(csv.DictReader(open(P / "panel.csv")))
for r in rows:
    r["score"] = float(r["score"] or 0)
    r["timing"] = float(r["timing"] or 0)

lab30 = [r for r in rows if r["kind"] == "label" and r["when"] == "T-30"]
lab365 = {(r["cik"], r["date"]): r for r in rows if r["kind"] == "label" and r["when"] == "T-365"}
ctl30 = [r for r in rows if r["kind"] == "control" and r["when"] == "T-30"]

def mean(x): return round(st.mean(x), 1) if x else 0
def frac(x, pred): return sum(1 for v in x if pred(v)) / len(x) if x else 0

L = [r["score"] for r in lab30]
C = [r["score"] for r in ctl30]
lift_hot = (frac(L, lambda s: s >= 60) / frac(C, lambda s: s >= 60)) if frac(C, lambda s: s >= 60) else float("inf")
lift_warm = (frac(L, lambda s: s >= 40) / frac(C, lambda s: s >= 40)) if frac(C, lambda s: s >= 40) else float("inf")

# paired timing check
pairs = []
for r in lab30:
    k = (r["cik"], r["date"])
    if k in lab365:
        pairs.append((r["score"], lab365[k]["score"], r["timing"], lab365[k]["timing"]))
rose = frac(pairs, lambda p: p[0] > p[1])
flat = frac(pairs, lambda p: p[0] == p[1])

# decile lift
allscores = sorted(L + C)
def decile_edges(n=10):
    return [allscores[int(len(allscores) * i / n)] for i in range(1, n)]
edges = decile_edges()
def decile(s):
    d = 0
    for e in edges:
        if s >= e: d += 1
    return d
ld = Counter(decile(s) for s in L)
cd = Counter(decile(s) for s in C)

# signal prevalence
def prev(rows_):
    c = Counter()
    for r in rows_:
        for sig in (r["topSignals"] or "").split("; "):
            sig = sig.split(" (+")[0].split(" (")[0].strip()
            if sig: c[sig] += 1
    return c
pl, pc = prev(lab30), prev(ctl30)

firms = Counter(r["firm"] for r in lab30)
years = Counter(r["date"][:4] for r in lab30)

out = []
out.append("# Backtest report — score vs. real IR-engagement labels\n")
out.append(f"Panel: **{len(lab30)} labeled engagements** (T-30 scoring) vs **{len(ctl30)} same-era 10-K-filer controls**; {len(pairs)} paired T-365 self-controls.\n")
out.append("## 1. Separation (T-30)\n")
out.append(f"| | labels | controls |\n|---|---|---|\n")
out.append(f"| mean score | **{mean(L)}** | {mean(C)} |")
out.append(f"| median | {st.median(L) if L else 0:.0f} | {st.median(C) if C else 0:.0f} |")
out.append(f"| % ≥60 (Hot) | {frac(L, lambda s: s>=60)*100:.1f}% | {frac(C, lambda s: s>=60)*100:.1f}% |")
out.append(f"| % ≥40 (Warm+) | {frac(L, lambda s: s>=40)*100:.1f}% | {frac(C, lambda s: s>=40)*100:.1f}% |\n")
out.append(f"**Lift @Hot: {lift_hot:.2f}x · Lift @Warm+: {lift_warm:.2f}x**\n")
out.append("Decile occupancy (0=lowest joint decile):\n\n| decile | labels | controls |\n|---|---|---|")
for d in range(10):
    out.append(f"| {d} | {ld.get(d,0)} | {cd.get(d,0)} |")
out.append("\n## 2. Timing validity (paired self-control)\n")
out.append(f"Same company, T-30 vs T-365 before engagement: score **rose into the engagement in {rose*100:.1f}%** of pairs, flat {flat*100:.1f}%, fell {(1-rose-flat)*100:.1f}%.")
out.append(f"Mean timing multiplier: T-30 = {mean([p[2] for p in pairs]):.2f} vs T-365 = {mean([p[3] for p in pairs]):.2f}.\n")
out.append("## 3. Signal prevalence at T-30 (share of group firing each signal)\n")
out.append("| signal | labels | controls |\n|---|---|---|")
sigs = [s for s, _ in (pl + pc).most_common(14)]
for s in sigs:
    out.append(f"| {s} | {pl.get(s,0)/max(1,len(lab30))*100:.0f}% | {pc.get(s,0)/max(1,len(ctl30))*100:.0f}% |")
out.append("\n## Cohort\n")
out.append("Labels by firm: " + ", ".join(f"{k}:{v}" for k, v in firms.most_common(12)))
out.append("\nLabels by year: " + ", ".join(f"{k}:{v}" for k, v in sorted(years.items())))
out.append("""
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
""")
(P / "report.md").write_text("\n".join(out))
print("\n".join(out[:30]))
print(f"\nWROTE {P/'report.md'}")
