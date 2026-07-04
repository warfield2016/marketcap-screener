// Vercel serverless function: GET /api/ipos[?months=3]
// NASDAQ IPO calendar: priced deals (fresh IPOs that must stand up IR from
// scratch), upcoming, and freshly filed S-1s (the 9-12-months-early pipeline).
// Merges the current month plus the previous N-1 months.
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
const NH = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" };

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

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const n = Math.min(6, Math.max(1, parseInt((req.query || {}).months, 10) || 3));
  try {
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
  } catch (e) { return res.status(502).json({ error: "ipos failed", detail: String((e && e.message) || e) }); }
};
