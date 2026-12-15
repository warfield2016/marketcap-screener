// Vercel serverless function: GET /api/financials?ticker=XYZ
// Detailed balance-sheet and cost breakdowns from SEC XBRL companyfacts.
// Handles both US-GAAP and IFRS (foreign private issuers filing 20-F/40-F).
// Hides stale (old-dated) and zero rows so only current detail shows.
const SEC_H = { "User-Agent": "MarketCapScreener/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")", "Accept": "application/json" };
let TMAP = null;
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
async function jget(url, ms) { const r = await fetchT(url, { headers: SEC_H }, ms); if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; } return r.json(); }
async function tmap() { if (TMAP) return TMAP; const d = await jget("https://www.sec.gov/files/company_tickers.json", 12000); const m = {}; for (const k in d) { const t = (d[k].ticker || "").toUpperCase(); if (t) m[t] = d[k].cik_str; } TMAP = m; return m; }
const norm = (s) => (s || "").toUpperCase().trim().replace(/[\/.]/g, "-");

function pickUnits(node) { const u = node.units || {}; if (u.USD) return [u.USD, "USD"]; for (const k in u) if (k.length === 3) return [u[k], k]; for (const k in u) return [u[k], k]; return [null, null]; }
function latestInstant(arr) { let b = null; for (const f of arr) { if (!f.end) continue; const k = f.end + "|" + (f.fy || 0); if (!b || k > b.k) b = { k, v: f.val, end: f.end }; } return b; }
// fy/fp describe the FILING, not the fact period — only a 330-400 day span is annual.
function latestAnnual(arr) { const c = []; for (const f of arr) { if (!f.end || !f.start) continue; const days = (Date.parse(f.end) - Date.parse(f.start)) / 86400000; const an = days >= 330 && days <= 400; c.push([an ? 1 : 0, f.end, f.fy || 0, f.val]); } if (!c.length) return null; c.sort((a, b) => (b[0] - a[0]) || String(b[1]).localeCompare(String(a[1])) || (b[2] - a[2])); return { v: c[0][3], end: c[0][1] }; }
function getOne(facts, names, kind) {
  const f = facts.facts || {};
  for (const tax of ["us-gaap", "ifrs-full"]) { const nodes = f[tax] || {}; for (const nm of names) { const node = nodes[nm]; if (!node) continue; const [arr, cur] = pickUnits(node); if (!arr) continue; const r = kind === "i" ? latestInstant(arr) : latestAnnual(arr); if (r && r.v != null) return { value: r.v, end: r.end, cur }; } }
  return null;
}
// Each row lists US-GAAP tags first, then IFRS-full tags; getOne tries both taxonomies.
const LIA = [
  ["Accounts / trade payables", ["AccountsPayableCurrent", "AccountsPayableTradeCurrent", "TradeAndOtherCurrentPayables", "TradeAndOtherPayables"]],
  ["Accrued liabilities", ["AccruedLiabilitiesCurrent", "AccruedLiabilitiesCurrentAndNoncurrent"]],
  ["Short-term debt / borrowings", ["DebtCurrent", "ShortTermBorrowings", "LongTermDebtCurrent", "CurrentBorrowings", "ShorttermBorrowings"]],
  ["Long-term debt / borrowings", ["LongTermDebtNoncurrent", "LongTermDebt", "NoncurrentBorrowings", "LongtermBorrowings", "Borrowings"]],
  ["Convertible notes", ["ConvertibleNotesPayableCurrent", "ConvertibleNotesPayable", "ConvertibleDebtCurrent", "ConvertibleDebtNoncurrent"]],
  ["Lease liabilities", ["OperatingLeaseLiabilityCurrent", "OperatingLeaseLiabilityNoncurrent", "FinanceLeaseLiability", "LeaseLiabilities", "LeaseLiabilitiesCurrent", "LeaseLiabilitiesNoncurrent"]],
  ["Deferred revenue / contract liabilities", ["ContractWithCustomerLiabilityCurrent", "DeferredRevenueCurrent", "DeferredRevenue", "CurrentContractLiabilities", "ContractLiabilities"]],
  ["Derivative / warrant liabilities", ["DerivativeLiabilitiesCurrent", "DerivativeLiabilities", "WarrantsAndRightsOutstanding", "DerivativeFinancialLiabilities"]],
  ["Deferred tax liabilities", ["DeferredIncomeTaxLiabilitiesNet", "DeferredTaxLiabilitiesNoncurrent", "DeferredTaxLiabilities"]],
  ["Other current liabilities", ["OtherLiabilitiesCurrent", "OtherCurrentLiabilities"]],
  ["Other non-current liabilities", ["OtherLiabilitiesNoncurrent", "OtherNoncurrentLiabilities"]],
  ["Total current liabilities", ["LiabilitiesCurrent", "CurrentLiabilities"]],
  ["Total liabilities", ["Liabilities"]],
];
const CASH = [
  ["Cash & equivalents", ["CashAndCashEquivalentsAtCarryingValue", "Cash", "CashAndCashEquivalents"]],
  ["Short-term investments", ["ShortTermInvestments", "CurrentInvestments", "OtherCurrentFinancialAssets"]],
  ["Marketable securities", ["MarketableSecuritiesCurrent", "AvailableForSaleSecuritiesCurrent"]],
  ["Restricted cash", ["RestrictedCashCurrent", "RestrictedCash", "RestrictedCashAndCashEquivalents"]],
  ["Cash incl. restricted (total)", ["CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"]],
];
const OPC = [
  ["Cost of revenue / sales", ["CostOfRevenue", "CostOfGoodsAndServicesSold", "CostOfGoodsSold", "CostOfSales"]],
  ["Research & development", ["ResearchAndDevelopmentExpense"]],
  ["Selling, general & admin", ["SellingGeneralAndAdministrativeExpense", "AdministrativeExpense"]],
  ["General & administrative", ["GeneralAndAdministrativeExpense"]],
  ["Selling / distribution", ["SellingAndMarketingExpense", "MarketingExpense", "DistributionCosts", "SellingExpense"]],
  ["Depreciation & amortization", ["DepreciationDepletionAndAmortization", "DepreciationAndAmortisationExpense", "DepreciationAndAmortization"]],
  ["Finance / interest expense", ["InterestExpense", "InterestExpenseDebt", "FinanceCosts"]],
  ["Total operating expenses", ["OperatingExpenses", "CostsAndExpenses", "OperatingExpense"]],
  ["Operating income (loss)", ["OperatingIncomeLoss", "ProfitLossFromOperatingActivities"]],
];
function build(facts, defs, kind, windowDays) {
  let out = []; let cur = "";
  for (const [label, names] of defs) { const r = getOne(facts, names, kind); if (r && r.value != null) { out.push({ label, value: r.value, asOf: r.end }); if (r.cur) cur = r.cur; } }
  if (out.length) {
    const newest = out.reduce((m, r) => (r.asOf > m ? r.asOf : m), out[0].asOf);
    const cut = Date.parse(newest) - windowDays * 86400000;
    out = out.filter((r) => r.value !== 0 && Date.parse(r.asOf) >= cut);
  }
  return { rows: out, cur };
}
module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ticker = norm((req.query || {}).ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const cik = (await tmap())[ticker];
    if (!cik) return res.status(404).json({ error: "ticker not found: " + ticker });
    const cik10 = String(cik).padStart(10, "0");
    const facts = await jget("https://data.sec.gov/api/xbrl/companyfacts/CIK" + cik10 + ".json", 15000).catch(() => ({}));
    const L = build(facts, LIA, "i", 800), C = build(facts, CASH, "i", 800), O = build(facts, OPC, "d", 470);
    res.setHeader("Cache-Control", "s-maxage=3600");
    return res.status(200).json({ ticker, currency: L.cur || C.cur || O.cur || "USD", liabilities: L.rows, cash: C.rows, operatingCosts: O.rows });
  } catch (e) { return res.status(502).json({ error: "financials failed", detail: String((e && e.message) || e) }); }
};
