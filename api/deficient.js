// Vercel serverless function: GET /api/deficient
// NASDAQ's official noncompliant-companies list (live listing-deficiency
// notices) plus companies pending suspension/delisting. Every row is a
// CEO/CFO under exchange pressure with a notification date — the highest-
// intent lead list available from public data.
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
const NH = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" };

async function list(kind) {
  const r = await fetchT("https://api.nasdaq.com/api/quote/list-type-extended/listing?queryString=" + kind, { headers: NH }, 12000);
  if (!r.ok) { const e = new Error("upstream HTTP " + r.status + " for " + kind); e.status = r.status; throw e; }
  return r.json();
}
function usDate(s) { // "5/20/2026" -> "2026-05-20" for sorting
  const m = String(s || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? m[3] + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0") : "";
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  try {
    const [defR, susR] = await Promise.all([list("deficient"), list("suspended").catch(() => null)]);
    const rows = [];
    const dl = (((defR || {}).data || {}).noncomplaintCompanyList || {}).rows || [];
    for (const r of dl) {
      for (const c of r.companies || []) {
        rows.push({
          company: r.IssuerName || "",
          tickers: c.AffectedIssues || [],
          deficiency: c.Deficiency || "",
          market: c.Market || "",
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
  } catch (e) { return res.status(502).json({ error: "deficient list failed", detail: String((e && e.message) || e) }); }
};
