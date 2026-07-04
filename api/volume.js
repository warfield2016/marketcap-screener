// Vercel serverless function: GET /api/volume?ticker=XYZ
// Last ~90 trading days of daily close + volume. Stooq first (no key), NASDAQ fallback.
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
const norm = (s) => (s || "").toUpperCase().trim().replace(/[.\/]/g, "-");

async function yahoo(sym) {
  const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(sym) + "?interval=1d&range=6mo";
  const r = await fetchT(url, { headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json" } }, 10000);
  if (!r.ok) return null;
  const j = await r.json();
  const result = (((j.chart || {}).result) || [])[0]; if (!result) return null;
  const ts = result.timestamp || []; const q = (((result.indicators || {}).quote) || [])[0] || {};
  const closes = q.close || [], vols = q.volume || [];
  const out = [];
  for (let i = 0; i < ts.length; i++) { const c = closes[i]; if (c == null) continue; const date = new Date(ts[i] * 1000).toISOString().slice(0, 10); out.push({ date, close: +(+c).toFixed(4), volume: vols[i] == null ? null : vols[i] }); }
  return out.length ? out : null;
}

async function stooq(sym) {
  const url = "https://stooq.com/q/d/l/?s=" + sym.toLowerCase() + ".us&i=d";
  const r = await fetchT(url, { headers: { "User-Agent": "Mozilla/5.0" } }, 10000);
  if (!r.ok) return null;
  const txt = await r.text();
  const lines = txt.trim().split(/\r?\n/);
  if (lines.length < 2 || !/^Date,Open/i.test(lines[0])) return null;
  const out = [];
  for (let i = 1; i < lines.length; i++) { const p = lines[i].split(","); if (p.length < 6) continue; const date = p[0], close = parseFloat(p[4]), vol = parseInt(p[5], 10); if (!date || isNaN(close)) continue; out.push({ date, close, volume: isNaN(vol) ? null : vol }); }
  return out.length ? out : null;
}
async function nasdaqHist(sym) {
  const to = new Date(), from = new Date(Date.now() - 135 * 86400000);
  const f = (d) => d.toISOString().slice(0, 10);
  const url = "https://api.nasdaq.com/api/quote/" + sym + "/historical?assetclass=stocks&fromdate=" + f(from) + "&todate=" + f(to) + "&limit=9999";
  const r = await fetchT(url, { headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" } }, 10000);
  if (!r.ok) return null;
  const j = await r.json();
  const rows = (((j.data || {}).tradesTable || {}).rows) || [];
  const out = [];
  for (const row of rows) { const date = row.date; const close = parseFloat(String(row.close).replace(/[$,]/g, "")); const vol = parseInt(String(row.volume).replace(/,/g, ""), 10); if (!date || isNaN(close)) continue; out.push({ date, close, volume: isNaN(vol) ? null : vol }); }
  out.reverse(); // NASDAQ returns newest-first; make oldest-first
  return out.length ? out : null;
}
module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ticker = norm((req.query || {}).ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    // NASDAQ first: Yahoo 429-blocks datacenter IPs and Stooq now runs a
    // JS proof-of-work wall, so both are dead weight from Vercel.
    let days = null, source = "nasdaq";
    try { days = await nasdaqHist(ticker); } catch (e) {}
    if (!days) { source = "yahoo"; try { days = await yahoo(ticker); } catch (e) {} }
    if (!days) { source = "stooq"; try { days = await stooq(ticker); } catch (e) {} }
    if (!days) return res.status(502).json({ error: "no price history available", ticker });
    days = days.slice(-90);
    const vols = days.map((d) => d.volume).filter((v) => v != null);
    const avg = vols.length ? Math.round(vols.reduce((a, b) => a + b, 0) / vols.length) : null;
    res.setHeader("Cache-Control", "s-maxage=3600");
    return res.status(200).json({ ticker, source, days, avgVolume: avg, tradingDays: days.length });
  } catch (e) { return res.status(502).json({ error: "volume failed", detail: String((e && e.message) || e) }); }
};
