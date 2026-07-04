// Vercel serverless function: GET /api/inst?ticker=XYZ
// Institutional-ownership summary from NASDAQ 13F aggregation: ownership %,
// holder counts, new vs sold-out positions. Low institutional ownership is
// the core "we broaden your investor base" IR pitch.
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 10000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
const NH = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" };
const norm = (s) => (s || "").toUpperCase().trim().replace(/[.\/]/g, "-");
// api.nasdaq.com wants dot class-share form (BF.B), not the SEC dash form.
const nasdaqSym = (s) => s.replace(/-/g, ".");
const pct = (s) => { const v = parseFloat(String(s == null ? "" : s).replace(/[^0-9.\-]/g, "")); return isNaN(v) ? null : v; };
const int0 = (s) => { const v = parseInt(String(s == null ? "" : s).replace(/[^0-9-]/g, ""), 10); return isNaN(v) ? null : v; };

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ticker = norm((req.query || {}).ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const r = await fetchT("https://api.nasdaq.com/api/company/" + nasdaqSym(ticker) + "/institutional-holdings?limit=10&type=TOTAL&sortColumn=marketValue&sortOrder=DESC", { headers: NH }, 10000);
    if (!r.ok) { const e = new Error("upstream HTTP " + r.status); e.status = r.status; throw e; }
    const j = await r.json();
    const d = (j || {}).data || {};
    const os = d.ownershipSummary || {};
    const instPct = pct((os.SharesOutstandingPCT || {}).value);
    let holders = null, increased = null, decreased = null, newPos = null, soldOut = null;
    for (const row of ((d.activePositions || {}).rows) || []) {
      const label = (row.positions || "").toLowerCase();
      if (label.includes("total")) holders = int0(row.holders);
      else if (label.includes("increased")) increased = int0(row.holders);
      else if (label.includes("decreased")) decreased = int0(row.holders);
    }
    for (const row of ((d.newSoldOutPositions || {}).rows) || []) {
      const label = (row.positions || "").toLowerCase();
      if (label.includes("new")) newPos = int0(row.holders);
      else if (label.includes("sold out")) soldOut = int0(row.holders);
    }
    const top = (((d.holdingsTransactions || {}).table || {}).rows || []).slice(0, 10).map((h) => ({ holder: h.ownerName || "", shares: h.sharesHeld || "", value: h.marketValue || "" }));
    res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=172800");
    return res.status(200).json({
      ticker, institutionalPct: instPct, holders, increased, decreased, newPositions: newPos, soldOut,
      topHolders: top, source: "nasdaq institutional holdings (13F)",
    });
  } catch (e) { return res.status(502).json({ error: "inst failed", detail: String((e && e.message) || e) }); }
};
