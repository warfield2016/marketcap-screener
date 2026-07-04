// Vercel serverless function: GET /api/lists?kind=deficient|ipos
// Consolidated market-wide list endpoint (Hobby plan allows max 12
// functions). vercel.json rewrites keep the original paths working:
//   /api/deficient -> /api/lists?kind=deficient  (NASDAQ noncompliant list)
//   /api/ipos      -> /api/lists?kind=ipos       (NASDAQ IPO calendar)
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
const NH = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" };
function usDate(s) { // "5/20/2026" -> "2026-05-20" for sorting
  const m = String(s || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? m[3] + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0") : "";
}

// ---- deficient: NASDAQ's official noncompliant-companies list. Every row is
// a CEO/CFO under exchange pressure with a notification date. ----
async function listing(kind) {
  const r = await fetchT("https://api.nasdaq.com/api/quote/list-type-extended/listing?queryString=" + kind, { headers: NH }, 12000);
  if (!r.ok) { const e = new Error("upstream HTTP " + r.status + " for " + kind); e.status = r.status; throw e; }
  return r.json();
}
async function deficient(req, res) {
  const [defR, susR] = await Promise.all([listing("deficient"), listing("suspended").catch(() => null)]);
  const rows = [];
  const dl = (((defR || {}).data || {}).noncomplaintCompanyList || {}).rows || [];
  for (const r of dl) {
    for (const c of r.companies || []) {
      rows.push({
        company: r.IssuerName || "", tickers: c.AffectedIssues || [],
        deficiency: c.Deficiency || "", market: c.Market || "",
        notified: usDate(c.NotificationDate),
      });
    }
  }
  rows.sort((a, b) => (a.notified < b.notified ? 1 : -1));
  const suspended = [];
  const sl = (((susR || {}).data || {}).suspendedCompanyList || {}).rows || [];
  for (const r of sl) suspended.push({ company: r.OrganizationName || "", symbol: r.ExchangeSymbolId || "", reason: r.Reason || "", status: r.Status || "", effective: usDate(r.EffectiveDate) });
  res.setHeader("Cache-Control", "s-maxage=21600, stale-while-revalidate=86400");
  return res.status(200).json({ count: rows.length, deficient: rows, suspended, source: "nasdaq listing center" });
}

// ---- ipos: priced deals (fresh IPOs that must stand up IR), upcoming, and
// freshly filed S-1s (the 9-12-months-early pipeline). ----
function ym(d) { return d.toISOString().slice(0, 7); }
function months(n) {
  const out = []; const now = new Date();
  for (let i = 0; i < n; i++) out.push(ym(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
  return out;
}
function rowsOf(section) {
  if (!section) return [];
  if (Array.isArray(section.rows)) return section.rows;
  if (section.upcomingTable && Array.isArray(section.upcomingTable.rows)) return section.upcomingTable.rows;
  return [];
}
function mapRow(r, status) {
  return {
    symbol: r.proposedTickerSymbol || "", company: r.companyName || "",
    exchange: r.proposedExchange || "", price: r.proposedSharePrice || "",
    shares: r.sharesOffered || "", amount: r.dollarValueOfSharesOffered || "",
    date: r.pricedDate || r.expectedPriceDate || r.filedDate || "", status,
  };
}
async function ipos(req, res) {
  const n = Math.min(6, Math.max(1, parseInt((req.query || {}).months, 10) || 3));
  const payloads = await Promise.all(months(n).map(async (m) => {
    const r = await fetchT("https://api.nasdaq.com/api/ipo/calendar?date=" + m, { headers: NH }, 12000);
    if (!r.ok) return null;
    return r.json();
  }));
  const priced = [], upcoming = [], filed = [];
  const seen = new Set();
  for (const p of payloads) {
    const d = (p || {}).data || {};
    for (const r of rowsOf(d.priced)) { const k = "p" + (r.dealID || r.companyName); if (!seen.has(k)) { seen.add(k); priced.push(mapRow(r, "priced")); } }
    for (const r of rowsOf(d.upcoming)) { const k = "u" + (r.dealID || r.companyName); if (!seen.has(k)) { seen.add(k); upcoming.push(mapRow(r, "upcoming")); } }
    for (const r of rowsOf(d.filed)) { const k = "f" + (r.dealID || r.companyName); if (!seen.has(k)) { seen.add(k); filed.push(mapRow(r, "filed")); } }
  }
  const byDate = (a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0);
  priced.sort(byDate); filed.sort(byDate);
  res.setHeader("Cache-Control", "s-maxage=21600, stale-while-revalidate=86400");
  return res.status(200).json({ monthsCovered: months(n), priced, upcoming, filed, source: "nasdaq ipo calendar" });
}

const KINDS = { deficient, ipos };

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const kind = String(((req.query || {}).kind) || "").toLowerCase();
  if (!KINDS[kind]) return res.status(400).json({ error: "pass ?kind=deficient|ipos" });
  try { return await KINDS[kind](req, res); }
  catch (e) { return res.status(502).json({ error: kind + " failed", detail: String((e && e.message) || e) }); }
};
