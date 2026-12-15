#!/usr/bin/env python3
"""Ground-truth harvester: build (cik, ticker, firm, date) engagement labels.

Sources:
  1. EDGAR full-text search — verb+firm quoted phrases + generic phrases
     (labels come pre-joined to CIK; strongest pre-2018 coverage)
  2. GlobeNewswire keyword search — plain-curl HTML, dates in result URLs
     (fills the post-2015 gap after engagement PRs migrated off EDGAR)

Output: backtest/ground_truth.csv  (cik,ticker,name,firm,date,source,detail)
Dedupe: one label per (cik|company, firm) per 365 days, earliest date kept.
"""
import csv, json, os, re, sys, time, urllib.request, urllib.parse
from pathlib import Path

OUT = Path(__file__).parent / "ground_truth.csv"
UA = {"User-Agent": f"MarketCapScreener-research/1.0 ({os.environ.get('SEC_CONTACT', 'contact@example.com')})"}
BROWSER = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36"}

FIRMS = ["Hayden IR", "RedChip", "MZ Group", "MZ North America", "CORE IR",
         "Crescendo Communications", "KCSA", "Renmark", "Gateway Group",
         "Lytham Partners", "Alliance Advisors", "IMS Investor Relations",
         "TraDigital", "FNK IR", "Skyline Corporate Communications",
         "LHA Investor Relations", "ClearThink", "Stonegate Capital Partners"]
VERBS = ["engaged", "engages", "retained", "retains", "appointed", "appoints",
         "hired", "hires", "selected", "selects"]
GENERIC = ["new investor relations firm", "as its investor relations firm",
           "as our investor relations firm", "investor relations firm of record"]


def fts(query, startdt=None, enddt=None, max_pages=30):
    hits = []
    for page in range(max_pages):
        url = ("https://efts.sec.gov/LATEST/search-index?q=" + urllib.parse.quote('"' + query + '"')
               + (f"&startdt={startdt}&enddt={enddt}" if startdt else "")
               + (f"&from={page*100}" if page else ""))
        for attempt in range(3):
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=20) as r:
                    j = json.load(r)
                if "hits" in j:
                    break
            except Exception:
                pass
            time.sleep(1.5 * (attempt + 1))
        else:
            return hits, True  # degraded
        page_hits = j["hits"]["hits"]
        hits.extend(page_hits)
        total = j["hits"]["total"]["value"]
        if len(hits) >= min(total, 3000) or len(page_hits) < 100:
            break
        time.sleep(0.6)
    return hits, False


def harvest_edgar(labels):
    queries = [(f"{v} {f}", f) for f in FIRMS for v in VERBS] + [(g, "") for g in GENERIC]
    print(f"[edgar] {len(queries)} phrase queries", flush=True)
    degraded = 0
    for i, (q, firm) in enumerate(queries):
        hits, bad = fts(q)
        degraded += bad
        for h in hits:
            src = h.get("_source", {})
            ciks = src.get("ciks") or []
            date = src.get("file_date") or ""
            names = src.get("display_names") or [""]
            if not ciks or not date:
                continue
            labels.append({"cik": str(int(ciks[0])), "name": re.sub(r"\s*\(.*$", "", names[0]).strip(),
                           "firm": firm or "generic", "date": date, "source": "edgar-fts", "detail": q})
        if i % 20 == 0:
            print(f"[edgar] {i}/{len(queries)} queries, {len(labels)} raw labels", flush=True)
        time.sleep(0.6)
    print(f"[edgar] done: {len(labels)} raw labels, {degraded} degraded queries", flush=True)


def harvest_gnw(labels):
    verbs = ["engages", "retains", "appoints", "selects", "hires"]
    date_re = re.compile(r"/news-release/(\d{4})/(\d{2})/(\d{2})/")
    link_re = re.compile(r'href="(/news-release/\d{4}/\d{2}/\d{2}/[^"]+)"[^>]*>([^<]{5,160})<')
    n0 = len(labels)
    for f in FIRMS:
        for v in verbs:
            q = urllib.parse.quote(f'"{v} {f}"')
            for page in range(1, 4):
                url = f"https://www.globenewswire.com/en/search/keyword/{q}?page={page}"
                try:
                    with urllib.request.urlopen(urllib.request.Request(url, headers=BROWSER), timeout=20) as r:
                        html = r.read().decode("utf8", "ignore")
                except Exception:
                    break
                found = link_re.findall(html)
                if not found:
                    break
                for href, title in found:
                    m = date_re.search(href)
                    if not m:
                        continue
                    date = f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
                    # company name = headline text before the verb
                    tm = re.split(rf"\b{v}\b", title, flags=re.I)
                    company = tm[0].strip(" -–—:,") if len(tm) > 1 else ""
                    if not company or len(company) < 3:
                        continue
                    labels.append({"cik": "", "name": company, "firm": f, "date": date,
                                   "source": "globenewswire", "detail": "https://www.globenewswire.com" + href})
                time.sleep(0.5)
        time.sleep(0.3)
    print(f"[gnw] done: +{len(labels)-n0} raw labels", flush=True)


def resolve_ciks(labels):
    with urllib.request.urlopen(urllib.request.Request("https://www.sec.gov/files/company_tickers.json", headers=UA), timeout=20) as r:
        tick = json.load(r)
    by_cik, by_name = {}, {}
    strip = lambda s: re.sub(r"[^a-z0-9 ]", "", re.sub(r"[,.]?\s+(inc|corp|corporation|ltd|plc|co|company|limited|holdings?|group)\.?$", "", s.lower().strip(), flags=re.I)).strip()
    for v in tick.values():
        by_cik[str(v["cik_str"])] = v["ticker"]
        by_name.setdefault(strip(v["title"]), (str(v["cik_str"]), v["ticker"]))
    unresolved = 0
    for l in labels:
        if l["cik"]:
            l["ticker"] = by_cik.get(l["cik"], "")
            continue
        key = strip(l["name"])
        hit = by_name.get(key)
        if not hit:  # prefix match fallback
            cands = [v for k, v in by_name.items() if k and (k.startswith(key) or key.startswith(k)) and abs(len(k) - len(key)) <= 6]
            hit = cands[0] if len(cands) == 1 else None
        if hit:
            l["cik"], l["ticker"] = hit
        else:
            unresolved += 1
    print(f"[resolve] {unresolved} wire labels unresolved (dropped)", flush=True)
    return [l for l in labels if l["cik"]]


def dedupe(labels):
    labels.sort(key=lambda l: l["date"])
    kept, seen = [], {}
    for l in labels:
        key = (l["cik"], l["firm"])
        prev = seen.get(key)
        if prev and (int(l["date"][:4]) * 372 + int(l["date"][5:7]) * 31 + int(l["date"][8:10])
                     - prev) < 365:
            continue
        seen[key] = int(l["date"][:4]) * 372 + int(l["date"][5:7]) * 31 + int(l["date"][8:10])
        kept.append(l)
    return kept


def main():
    labels = []
    harvest_edgar(labels)
    harvest_gnw(labels)
    labels = resolve_ciks(labels)
    labels = dedupe(labels)
    with open(OUT, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["cik", "ticker", "name", "firm", "date", "source", "detail"])
        w.writeheader()
        w.writerows(labels)
    from collections import Counter
    years = Counter(l["date"][:4] for l in labels)
    print(f"WROTE {OUT}: {len(labels)} labels")
    print("by year:", dict(sorted(years.items())))
    print("by source:", dict(Counter(l['source'] for l in labels)))


if __name__ == "__main__":
    main()
