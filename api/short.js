// Vercel serverless function: GET /api/short?tickers=A,B,C  (or ?ticker=A)
// Short interest from FINRA's free bi-monthly Consolidated Short Interest file.
// Returns, per ticker: short shares, days-to-cover, change vs prior settlement,
// and change over ~30-90 days. One call covers many tickers (one big file fetch).
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 15000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => "" + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate());
const fmtDate = (s) => s.slice(0, 4) + "-" + s.slice(4, 6) + "-" + s.slice(6, 8);
const num = (s) => { const n = parseInt(String(s == null ? "" : s).replace(/[^0-9-]/g, ""), 10); return isNaN(n) ? null : n; };
const fnum = (s) => { const n = parseFloat(String(s == null ? "" : s).replace(/[^0-9.\-]/g, "")); return isNaN(n) ? null : n; };

async function tryFile(dateStr) {
  const url = "https://cdn.finra.org/equity/otcmarket/biweekly/shrt" + dateStr + ".csv";
  const r = await fetchT(url, { headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "text/csv,*/*" } }, 15000);
  if (!r.ok) return null;
  const txt = await r.text();
  if (!/symbol/i.test(txt.slice(0, 300))) return null;
  return txt;
}
// Walk back day-by-day (settlements are twice monthly) to find newest available file.
async function findFile(startDaysBack) {
  const start = new Date(Date.now() - (startDaysBack || 0) * 86400000);
  for (let i = 0; i < 25; i++) { const d = new Date(start.getTime() - i * 86400000); const t = await tryFile(ymd(d)); if (t) return { date: ymd(d), text: t }; }
  return null;
}
function colIndex(hdr) {
  const find = (pred) => hdr.findIndex(pred);
  return {
    sym: (function () { let i = hdr.findIndex((h) => h === "symbol"); if (i < 0) i = find((h) => h.includes("symbol") && !h.includes("code")); return i; })(),
    cur: find((h) => h.includes("current short") || h.includes("short interest")),
    prev: find((h) => h.includes("previous short")),
    dtc: find((h) => h.includes("days to cover")),
    vol: find((h) => h.includes("average daily") || h.includes("avg daily")),
    pct: find((h) => (h.includes("change") && h.includes("percent")) || h.includes("% change")),
  };
}
function parse(text, want) {
  const lines = text.split(/\r?\n/); if (lines.length < 2) return {};
  const delim = lines[0].indexOf("|") >= 0 ? "|" : ",";
  const hdr = lines[0].split(delim).map((s) => s.trim().toLowerCase());
  const c = colIndex(hdr); if (c.sym < 0 || c.cur < 0) return {};
  const out = {};
  for (let k = 1; k < lines.length; k++) {
    const p = lines[k].split(delim); if (p.length <= c.cur) continue;
    const sym = (p[c.sym] || "").trim().toUpperCase(); if (!sym || !want.has(sym)) continue;
    out[sym] = { shortShares: num(p[c.cur]), prevShort: c.prev >= 0 ? num(p[c.prev]) : null, daysToCover: c.dtc >= 0 ? fnum(p[c.dtc]) : null, avgVol: c.vol >= 0 ? num(p[c.vol]) : null, pctChangePrev: c.pct >= 0 ? fnum(p[c.pct]) : null };
  }
  return out;
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const q = req.query || {};
  const raw = (q.tickers || q.ticker || "").toString().toUpperCase();
  const want = new Set(raw.split(",").map((s) => s.trim().replace(/[.\/]/g, "-")).filter(Boolean));
  if (!want.size) return res.status(400).json({ error: "pass ?tickers=A,B or ?ticker=A" });
  try {
    const latest = await findFile(0);
    if (!latest) return res.status(502).json({ error: "no FINRA short-interest file found in the last few weeks" });
    const cur = parse(latest.text, want);
    let windowDate = null, prior = {};
    const older = await findFile(60);
    if (older && older.date !== latest.date) { windowDate = older.date; prior = parse(older.text, want); }
    const data = {};
    for (const sym of want) {
      const cc = cur[sym];
      if (!cc) { data[sym] = null; continue; }
      const pp = prior[sym];
      const windowChangePct = (pp && pp.shortShares > 0) ? +(((cc.shortShares - pp.shortShares) / pp.shortShares) * 100).toFixed(1) : null;
      data[sym] = { shortShares: cc.shortShares, daysToCover: cc.daysToCover, avgVol: cc.avgVol, pctChangePrev: cc.pctChangePrev, windowChangePct };
    }
    res.setHeader("Cache-Control", "s-maxage=43200");
    return res.status(200).json({ settlement: fmtDate(latest.date), windowSettlement: windowDate ? fmtDate(windowDate) : null, count: Object.keys(data).length, data });
  } catch (e) { return res.status(502).json({ error: "short failed", detail: String((e && e.message) || e) }); }
};
