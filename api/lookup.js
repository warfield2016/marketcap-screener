// Vercel serverless function: GET /api/lookup?ticker=XYZ
// Live single-company enrichment from SEC (contacts, financials, filing-index)
// plus a best-effort NASDAQ quote. Mirrors the local enrich/verify tools.

const SEC_UA = "MarketCapScreener/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")";
const SEC_H = { "User-Agent": SEC_UA, "Accept": "application/json" };

let TMAP = null; // cached across warm invocations

async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
async function jget(url, headers, ms) {
  const r = await fetchT(url, { headers }, ms);
  if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; }
  return r.json();
}

async function tickerMap() {
  if (TMAP) return TMAP;
  const d = await jget("https://www.sec.gov/files/company_tickers.json", SEC_H, 12000);
  const m = {};
  for (const k in d) { const t = (d[k].ticker || "").toUpperCase(); if (t) m[t] = d[k].cik_str; }
  TMAP = m; return m;
}

const norm = (s) => (s || "").toUpperCase().trim().replace(/[\/.]/g, "-");

// ---- XBRL helpers (US-GAAP + IFRS) ----
const C = {
  Cash: [["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents", "Cash"], ["CashAndCashEquivalents"], "i"],
  TotalAssets: [["Assets"], ["Assets"], "i"],
  TotalLiabilities: [["Liabilities"], ["Liabilities"], "i"],
  Equity: [["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"], ["Equity", "EquityAttributableToOwnersOfParent"], "i"],
  Revenue: [["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet"], ["Revenue", "RevenueFromContractsWithCustomers"], "d"],
  NetIncome: [["NetIncomeLoss", "ProfitLoss"], ["ProfitLoss"], "d"],
  RnD: [["ResearchAndDevelopmentExpense"], ["ResearchAndDevelopmentExpense"], "d"],
  OpCashFlow: [["NetCashProvidedByUsedInOperatingActivities"], ["CashFlowsFromUsedInOperatingActivities"], "d"],
};
function pickUnits(node) {
  const u = node.units || {};
  if (u.USD) return [u.USD, "USD"];
  for (const k in u) if (k.length === 3) return [u[k], k];
  for (const k in u) return [u[k], k];
  return [null, null];
}
function latestInstant(arr) { let b = null; for (const f of arr) { if (!f.end) continue; const k = f.end + "|" + (f.fy || 0); if (!b || k > b.k) b = { k, v: f.val }; } return b ? b.v : null; }
function latestAnnual(arr) {
  // fy/fp describe the FILING, not the fact period — a 3-month Q4 fact inside
  // a 10-K carries fp='FY'. Only a 330-400 day start->end span is annual.
  const c = [];
  for (const f of arr) { if (!f.end || !f.start) continue; const days = (Date.parse(f.end) - Date.parse(f.start)) / 86400000; const an = days >= 330 && days <= 400; c.push([an ? 1 : 0, f.end, f.fy || 0, f.val]); }
  if (!c.length) return null; c.sort((a, b) => (b[0] - a[0]) || String(b[1]).localeCompare(String(a[1])) || (b[2] - a[2])); return c[0][3];
}
function getConcept(facts, def) {
  const [g, i, kind] = def; const f = facts.facts || {};
  for (const [tax, names] of [["us-gaap", g], ["ifrs-full", i]]) {
    const nodes = f[tax] || {};
    for (const nm of names) { const node = nodes[nm]; if (!node) continue; const [arr, cur] = pickUnits(node); if (!arr) continue; const v = kind === "i" ? latestInstant(arr) : latestAnnual(arr); if (v !== null && v !== undefined) return [v, cur]; }
  }
  return [null, null];
}
// Operating cash-flow burn WITH its true period length. runway must annualize
// from the actual span: a company that has only filed 10-Qs exposes a 3-month
// (or YTD) OCF, and dividing that by 12 as if annual overstates runway ~4x for
// exactly this app's microcap / recent-IPO universe.
function latestBurn(facts) {
  const f = facts.facts || {};
  for (const [tax, nm] of [["us-gaap", "NetCashProvidedByUsedInOperatingActivities"], ["ifrs-full", "CashFlowsFromUsedInOperatingActivities"]]) {
    const node = (f[tax] || {})[nm]; if (!node) continue;
    const [arr] = pickUnits(node); if (!arr) continue;
    let best = null;
    for (const x of arr) {
      if (!x.end || !x.start || x.val == null) continue;
      const days = (Date.parse(x.end) - Date.parse(x.start)) / 86400000;
      if (days < 25) continue; // skip degenerate/instant spans
      // Prefer the latest period end; at a tie prefer the longer span (a
      // 12-month FY over a same-dated 3-month Q4), then the later-filed value.
      if (!best || x.end > best.end || (x.end === best.end && (days > best.days || (days === best.days && (x.filed || "") > (best.filed || ""))))) best = { val: x.val, end: x.end, days, filed: x.filed || "" };
    }
    if (best) return best;
  }
  return null;
}
function sharesOut(facts) {
  const f = facts.facts || {};
  const cands = [["dei", "EntityCommonStockSharesOutstanding"], ["us-gaap", "CommonStockSharesOutstanding"], ["us-gaap", "CommonStockSharesIssued"], ["us-gaap", "WeightedAverageNumberOfDilutedSharesOutstanding"], ["us-gaap", "WeightedAverageNumberOfSharesOutstandingBasic"]];
  for (const [tax, nm] of cands) { const node = (f[tax] || {})[nm]; if (!node) continue; const arr = (node.units || {}).shares; if (!arr) continue; const v = latestInstant(arr); if (v != null) return v; }
  return null;
}

function within(d, days) { try { return (Date.now() - Date.parse(d)) / 86400000 <= days; } catch (e) { return false; } }

function scanFilings(sub) {
  const rec = ((sub.filings || {}).recent) || {};
  const forms = rec.form || [], dates = rec.filingDate || [], items = rec.items || [], accs = rec.accessionNumber || [], docs = rec.primaryDocument || [];
  const out = { latest10K: null, annualForm: "10-K", tenKUrl: "", shelfS3: "", offering424B: "", delist8K: "", lateNT: "" };
  for (let i = 0; i < forms.length; i++) {
    const u = (forms[i] || "").toUpperCase(), d = dates[i] || "", it = items[i] || "";
    if ((u.startsWith("10-K") || u.startsWith("20-F") || u.startsWith("40-F")) && !u.endsWith("/A") && !out.latest10K) {
      out.latest10K = d;
      out.annualForm = u.startsWith("20-F") ? "20-F" : u.startsWith("40-F") ? "40-F" : "10-K";
      const acc = (accs[i] || "").replace(/-/g, "");
      if (acc) out.tenKUrl = "https://www.sec.gov/Archives/edgar/data/" + parseInt(sub.cik, 10) + "/" + acc + "/" + (docs[i] || "");
    }
    if ((u.startsWith("S-3") || u.startsWith("F-3")) && !out.shelfS3 && within(d, 1100)) out.shelfS3 = d;
    if (u.startsWith("424B") && !out.offering424B && within(d, 550)) out.offering424B = d;
    if (u === "8-K" && (it || "").includes("3.01") && !out.delist8K && within(d, 760)) out.delist8K = d;
    if (u.startsWith("NT ") && !out.lateNT && within(d, 760)) out.lateNT = d;
  }
  return out;
}

async function nasdaqQuote(sym) {
  try {
    const r = await fetchT("https://api.nasdaq.com/api/quote/" + sym + "/info?assetclass=stocks", {
      headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" }
    }, 7000);
    if (!r.ok) return null; const j = await r.json(); const d = (j.data || {});
    return { price: ((d.primaryData || {}).lastSalePrice) || "", marketCap: d.marketCap || "" };
  } catch (e) { return null; }
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ticker = norm((req.query || {}).ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const m = await tickerMap();
    const cik = m[ticker];
    if (!cik) return res.status(404).json({ error: "ticker not found in SEC map: " + ticker });
    const cik10 = String(cik).padStart(10, "0");
    const [sub, facts, quote] = await Promise.all([
      jget("https://data.sec.gov/submissions/CIK" + cik10 + ".json", SEC_H, 9000),
      jget("https://data.sec.gov/api/xbrl/companyfacts/CIK" + cik10 + ".json", SEC_H, 15000).catch(() => ({})),
      nasdaqQuote(ticker),
    ]);
    const addr = ((sub.addresses || {}).business) || {};
    const fin = {}; let cur = "USD";
    for (const k in C) { const [v, c] = getConcept(facts, C[k]); fin[k] = v; if (c && k === "Cash") cur = c; }
    // Runway from the actual burn period (not a naive /12), skipping a stale
    // (>~18mo) cash-flow fact that would divide current cash by an old rate.
    let runway = null;
    const burn = latestBurn(facts);
    if (fin.Cash != null && burn && burn.val < 0 && within(burn.end, 550)) {
      const months = burn.days / 30.44;
      runway = +(fin.Cash / (Math.abs(burn.val) / months)).toFixed(1);
    }
    const fl = scanFilings(sub);
    const q = quote || { price: "", marketCap: "" };
    const shares = sharesOut(facts);
    const pnum = q.price ? parseFloat(String(q.price).replace(/[^0-9.]/g, "")) : NaN;
    let mcapSrc = q.marketCap ? "NASDAQ" : "";
    if (!q.marketCap && shares && isFinite(pnum) && pnum > 0) { q.marketCap = Math.round(shares * pnum); mcapSrc = "shares × price"; }
    res.setHeader("Cache-Control", "s-maxage=3600");
    return res.status(200).json({
      ticker, cik: cik10, name: sub.name || "", sic: sub.sicDescription || "",
      exchanges: [...new Set((sub.exchanges || []).filter(Boolean))].join(", "), website: sub.website || "",
      phone: sub.phone || "", reportingCurrency: cur,
      emailGuess: (function (s) { if (!s) return ""; try { var h = String(s).replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, ""); return h.indexOf(".") > 0 ? "ir@" + h : ""; } catch (e) { return ""; } })(sub.website),
      emailNote: sub.website ? "guessed from website domain, not verified" : "no website on file",
      hq: { street: [addr.street1, addr.street2].filter(Boolean).join(" "), city: addr.city || "", state: addr.stateOrCountry || "", zip: addr.zipCode || "" },
      quote: { price: q.price, marketCap: q.marketCap, marketCapSource: mcapSrc }, sharesOutstanding: shares,
      financials: fin, runwayMonths: runway,
      filings: fl,
      secUrl: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=" + cik10,
    });
  } catch (e) {
    return res.status(502).json({ error: "lookup failed", detail: String((e && e.message) || e) });
  }
};
