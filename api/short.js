// Vercel serverless function: GET /api/short?ticker=XYZ
// Short interest from NASDAQ's per-ticker feed (same host the screener uses, so
// it works server-side). Returns latest short shares, days-to-cover, and the
// change over ~30-90 days (from earlier settlement rows in the same table).
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
const norm = (s) => (s || "").toUpperCase().trim().replace(/[.\/]/g, "-");
const n = (s) => { const v = parseInt(String(s == null ? "" : s).replace(/[^0-9-]/g, ""), 10); return isNaN(v) ? null : v; };
const f = (s) => { const v = parseFloat(String(s == null ? "" : s).replace(/[^0-9.\-]/g, "")); return isNaN(v) ? null : v; };
const NH = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" };

// Recursively find the first array of row-objects that look like short-interest rows.
function findRows(obj, depth) {
  if (!obj || depth > 6) return null;
  if (Array.isArray(obj)) {
    if (obj.length && typeof obj[0] === "object" && obj[0] && (("interest" in obj[0]) || ("settlementDate" in obj[0]) || ("daysToCover" in obj[0]))) return obj;
    for (const it of obj) { const r = findRows(it, depth + 1); if (r) return r; }
    return null;
  }
  if (typeof obj === "object") { for (const k in obj) { const r = findRows(obj[k], depth + 1); if (r) return r; } }
  return null;
}

async function nasdaqShort(sym) {
  const url = "https://api.nasdaq.com/api/quote/" + sym + "/short-interest?assetclass=stocks";
  const r = await fetchT(url, { headers: NH }, 9000);
  if (!r.ok) return null;
  const j = await r.json();
  const rows = (((j.data || {}).shortInterestTable || {}).rows) || findRows(j, 0);
  if (!rows || !rows.length) return null;
  const parsed = rows.map((x) => ({ date: x.settlementDate || x.date || x.settlement || "", interest: n(x.interest != null ? x.interest : (x.shortInterest != null ? x.shortInterest : x.value)), dtc: f(x.daysToCover), vol: n(x.avgDailyShareVolume != null ? x.avgDailyShareVolume : x.averageDailyShareVolume) })).filter((x) => x.interest != null);
  if (!parsed.length) return null;
  parsed.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0)); // newest first
  const cur = parsed[0];
  const curT = Date.parse(cur.date) || Date.now();
  let older = null;
  for (const p of parsed) { const age = (curT - (Date.parse(p.date) || 0)) / 86400000; if (age >= 25) { older = p; break; } }
  const windowChangePct = (older && older.interest > 0) ? +(((cur.interest - older.interest) / older.interest) * 100).toFixed(1) : null;
  return { settlement: cur.date, shortShares: cur.interest, daysToCover: cur.dtc, avgVol: cur.vol, windowChangePct, windowFrom: older ? older.date : null, history: parsed.slice(0, 8) };
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const q = req.query || {};
  const ticker = norm((q.ticker || q.tickers || "").toString().split(",")[0]);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const s = await nasdaqShort(ticker);
    res.setHeader("Cache-Control", "s-maxage=43200");
    if (!s) return res.status(200).json({ ticker, shortShares: null, note: "no short interest returned by NASDAQ for this symbol" });
    return res.status(200).json(Object.assign({ ticker, source: "nasdaq" }, s));
  } catch (e) { return res.status(502).json({ error: "short failed", detail: String((e && e.message) || e) }); }
};
