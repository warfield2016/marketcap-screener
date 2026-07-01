// Vercel serverless function: GET /api/signals?ticker=XYZ
// Capital-need / IR-fit signal engine. Every flag is sourced from SEC primary
// data (EDGAR full-text search, XBRL, the filing index) so it is auditable.
// Returns a 0-100 IR-fit score, the matched signals with their source dates,
// and the underlying values.
const SEC_H = { "User-Agent": "MarketCapScreener/1.0 (contact@example.com)", "Accept": "application/json" };
let TMAP = null;
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
async function jget(url, ms) { const r = await fetchT(url, { headers: SEC_H }, ms); if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; } return r.json(); }
async function tmap() { if (TMAP) return TMAP; const d = await jget("https://www.sec.gov/files/company_tickers.json", 12000); const m = {}; for (const k in d) { const t = (d[k].ticker || "").toUpperCase(); if (t) m[t] = d[k].cik_str; } TMAP = m; return m; }
const norm = (s) => (s || "").toUpperCase().trim().replace(/[\/.]/g, "-");
const daysAgo = (d) => (Date.now() - Date.parse(d)) / 86400000;

function pickUnits(node) { const u = node.units || {}; if (u.USD) return u.USD; if (u.shares) return u.shares; for (const k in u) return u[k]; return null; }
function latestInstant(arr) { let b = null; for (const f of arr) { if (!f.end) continue; if (!b || f.end > b.end) b = { end: f.end, v: f.val }; } return b; }
function latestAnnual(arr) { const c = []; for (const f of arr) { if (!f.end) continue; let days = f.start ? (Date.parse(f.end) - Date.parse(f.start)) / 86400000 : null; const an = f.fp === "FY" || (days !== null && days >= 330 && days <= 400); c.push([an ? 1 : 0, f.end, f.val]); } if (!c.length) return null; c.sort((a, b) => (b[0] - a[0]) || (a[1] < b[1] ? 1 : -1)); return { v: c[0][2], end: c[0][1] }; }
function concept(facts, taxes, names, kind) {
  const f = facts.facts || {};
  for (const tax of taxes) { const nodes = f[tax] || {}; for (const nm of names) { const node = nodes[nm]; if (!node) continue; const arr = pickUnits(node); if (!arr) continue; const r = kind === "i" ? latestInstant(arr) : latestAnnual(arr); if (r && r.v != null) return r; } }
  return null;
}
function sharesSeries(facts) {
  const f = facts.facts || {};
  for (const [tax, nm] of [["dei", "EntityCommonStockSharesOutstanding"], ["us-gaap", "CommonStockSharesOutstanding"], ["us-gaap", "CommonStockSharesIssued"]]) {
    const node = (f[tax] || {})[nm]; if (!node) continue; const arr = (node.units || {}).shares; if (!arr) continue;
    const pts = arr.filter((x) => x.end && x.val != null).map((x) => ({ end: x.end, val: x.val }));
    pts.sort((a, b) => (a.end < b.end ? -1 : 1));
    if (pts.length) return pts;
  }
  return [];
}
// EDGAR full-text search, scoped to one company + form types.
async function fts(cik10, phrase, forms) {
  try {
    const url = "https://efts.sec.gov/LATEST/search-index?q=" + encodeURIComponent('"' + phrase + '"') + "&forms=" + encodeURIComponent(forms) + "&ciks=" + cik10;
    const r = await fetchT(url, { headers: SEC_H }, 9000); if (!r.ok) return { hit: false };
    const j = await r.json(); const hits = ((j.hits || {}).hits) || [];
    if (!hits.length) return { hit: false, total: 0 };
    let best = ""; for (const h of hits) { const d = (h._source || {}).file_date || ""; if (d > best) best = d; }
    return { hit: true, total: (((j.hits || {}).total) || {}).value || hits.length, date: best };
  } catch (e) { return { hit: false }; }
}
function scanFilings(sub) {
  const rec = ((sub.filings || {}).recent) || {};
  const forms = rec.form || [], dates = rec.filingDate || [], items = rec.items || [];
  const out = { raiseCount: 0, raiseLast: "", deficiency: "", auditorChange: "", restatement: "", officerChange: 0, charter503: "", lateFilings: 0 };
  for (let i = 0; i < forms.length; i++) {
    const u = (forms[i] || "").toUpperCase(), d = dates[i] || "", it = items[i] || "";
    if (!d || daysAgo(d) > 760) continue;
    if (/^(S-1|S-3|F-1|F-3|424B)/.test(u)) { out.raiseCount++; if (!out.raiseLast) out.raiseLast = d; }
    if (u === "8-K") {
      if (it.includes("3.01") && !out.deficiency) out.deficiency = d;
      if (it.includes("4.01") && !out.auditorChange) out.auditorChange = d;
      if (it.includes("4.02") && !out.restatement) out.restatement = d;
      if (it.includes("5.03") && !out.charter503) out.charter503 = d;
      if (it.includes("5.02")) out.officerChange++;
    }
    if (/^NT /.test(u)) out.lateFilings++;
  }
  return out;
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ticker = norm((req.query || {}).ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const cik = (await tmap())[ticker];
    if (!cik) return res.status(404).json({ error: "ticker not found: " + ticker });
    const cik10 = String(cik).padStart(10, "0");
    const [sub, facts, gc, toxic] = await Promise.all([
      jget("https://data.sec.gov/submissions/CIK" + cik10 + ".json", 9000),
      jget("https://data.sec.gov/api/xbrl/companyfacts/CIK" + cik10 + ".json", 15000).catch(() => ({})),
      fts(cik10, "going concern", "10-K,10-Q,20-F"),
      fts(cik10, "variable conversion price", "8-K,10-K,10-Q"),
    ]);

    // Dilution from shares-outstanding series (reverse-split aware).
    const ser = sharesSeries(facts);
    let dilutionYoY = null, reverseSplit = false, sharesLatest = null;
    if (ser.length >= 2) {
      const last = ser[ser.length - 1]; sharesLatest = last.val;
      const cut = Date.parse(last.end) - 300 * 86400000;
      let prior = null; for (let i = ser.length - 2; i >= 0; i--) { if (Date.parse(ser[i].end) <= cut) { prior = ser[i]; break; } }
      if (!prior) prior = ser[0];
      if (prior && prior.val > 0) {
        const pct = (last.val - prior.val) / prior.val * 100;
        if (pct < -40) reverseSplit = true; else dilutionYoY = +pct.toFixed(1);
      }
    }
    // Runway + pre-revenue.
    const cash = concept(facts, ["us-gaap", "ifrs-full"], ["CashAndCashEquivalentsAtCarryingValue", "CashAndCashEquivalents", "Cash"], "i");
    const ocf = concept(facts, ["us-gaap", "ifrs-full"], ["NetCashProvidedByUsedInOperatingActivities", "CashFlowsFromUsedInOperatingActivities"], "d");
    const rev = concept(facts, ["us-gaap", "ifrs-full"], ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "Revenue"], "d");
    let runway = null;
    if (cash && ocf && ocf.v < 0) runway = +(cash.v / (Math.abs(ocf.v) / 12)).toFixed(1);
    const preRevenue = !rev || rev.v == null || rev.v < 1000000;

    const fl = scanFilings(sub);
    const goingConcern = gc.hit && gc.date && daysAgo(gc.date) <= 520;
    const toxicFinancing = toxic.hit && toxic.date && daysAgo(toxic.date) <= 760;

    // ---- Composite IR-fit score (0-100) ----
    let score = 0; const matched = [];
    const add = (pts, label) => { score += pts; matched.push(label); };
    if (goingConcern) add(28, "Going-concern flag (" + gc.date + ")");
    if (runway != null && runway < 6) add(18, "Runway < 6 mo (" + runway + ")");
    else if (runway != null && runway < 12) add(10, "Runway < 12 mo (" + runway + ")");
    else if (runway != null && runway < 24) add(4, "Runway < 24 mo (" + runway + ")");
    if (fl.raiseCount >= 4) add(14, "Frequent raiser (" + fl.raiseCount + " S-1/S-3/424B in 24mo)");
    else if (fl.raiseCount >= 2) add(8, "Active raiser (" + fl.raiseCount + " offerings in 24mo)");
    else if (fl.raiseCount === 1) add(3, "Recent offering filing");
    if (dilutionYoY != null && dilutionYoY >= 100) add(14, "Dilution ≥100% YoY (" + dilutionYoY + "%)");
    else if (dilutionYoY != null && dilutionYoY >= 50) add(9, "Dilution 50-100% YoY (" + dilutionYoY + "%)");
    else if (dilutionYoY != null && dilutionYoY >= 20) add(4, "Dilution 20-50% YoY (" + dilutionYoY + "%)");
    if (fl.deficiency) add(10, "Listing deficiency 8-K 3.01 (" + fl.deficiency + ")");
    if (reverseSplit) add(6, "Reverse split (share count dropped)");
    if (toxicFinancing) add(8, "Variable-conversion financing language (" + toxic.date + ")");
    if (fl.restatement) add(6, "Restatement 8-K 4.02 (" + fl.restatement + ")");
    if (fl.auditorChange) add(4, "Auditor change 8-K 4.01 (" + fl.auditorChange + ")");
    if (fl.lateFilings >= 1) add(4, "Late filing NT (" + fl.lateFilings + "x in 24mo)");
    if (preRevenue) add(3, "Pre-revenue / minimal revenue");
    if (score > 100) score = 100;
    const tier = score >= 55 ? "Hot" : score >= 35 ? "Warm" : score >= 18 ? "Watch" : "Low";

    res.setHeader("Cache-Control", "s-maxage=3600");
    return res.status(200).json({
      ticker, cik: cik10, score, tier, matched,
      signals: {
        goingConcern: goingConcern ? gc.date : null,
        runwayMonths: runway, preRevenue,
        raiseCount24mo: fl.raiseCount, raiseLast: fl.raiseLast || null,
        dilutionYoYpct: dilutionYoY, reverseSplit, sharesOutstanding: sharesLatest,
        deficiency8K301: fl.deficiency || null, restatement8K402: fl.restatement || null,
        auditorChange8K401: fl.auditorChange || null, charterAmend8K503: fl.charter503 || null,
        officerChanges24mo: fl.officerChange, lateFilings24mo: fl.lateFilings,
        toxicFinancing: toxicFinancing ? toxic.date : null,
      },
      sources: { fullTextSearch: "https://efts.sec.gov/LATEST/search-index", filings: "https://data.sec.gov/submissions/CIK" + cik10 + ".json", xbrl: "https://data.sec.gov/api/xbrl/companyfacts/CIK" + cik10 + ".json" },
    });
  } catch (e) { return res.status(502).json({ error: "signals failed", detail: String((e && e.message) || e) }); }
};
