// Vercel serverless function: GET /api/market?kind=analysts|inst|short|volume&ticker=XYZ
// Consolidated per-ticker market-data endpoint (Hobby plan allows max 12
// functions). vercel.json rewrites keep the original paths working:
//   /api/analysts -> /api/market?kind=analysts   (analyst coverage)
//   /api/inst     -> /api/market?kind=inst       (institutional ownership)
//   /api/short    -> /api/market?kind=short      (short interest)
//   /api/volume   -> /api/market?kind=volume     (90-day price/volume)
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
const NH = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" };
const norm = (s) => (s || "").toUpperCase().trim().replace(/[.\/]/g, "-");
// api.nasdaq.com wants dot class-share form (BF.B); SEC/Yahoo/Stooq use dashes.
const nasdaqSym = (s) => s.replace(/-/g, ".");
const int0 = (s) => { const v = parseInt(String(s == null ? "" : s).replace(/[^0-9-]/g, ""), 10); return isNaN(v) ? null : v; };
const flt = (s) => { const v = parseFloat(String(s == null ? "" : s).replace(/[^0-9.\-]/g, "")); return isNaN(v) ? null : v; };

// ---- analysts ----
async function analysts(ticker, res) {
  const T = nasdaqSym(ticker);
  const [ratR, tgtR] = await Promise.all([
    fetchT("https://api.nasdaq.com/api/analyst/" + T + "/ratings", { headers: NH }, 10000).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetchT("https://api.nasdaq.com/api/analyst/" + T + "/targetprice", { headers: NH }, 10000).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  const rd = (ratR || {}).data || null;
  // "Symbol not exists" = data gap (null), NOT confirmed zero coverage.
  const notExists = /not exist|not found/i.test(JSON.stringify(((ratR || {}).status || {}).bCodeMessage || ""));
  let count = null;
  if (rd) {
    if (Array.isArray(rd.brokerNames) && rd.brokerNames.length) count = rd.brokerNames.length;
    else { const m = String(rd.ratingsSummary || "").match(/based on (\d+) analyst/i); if (m) count = +m[1]; }
    if (count == null && rd.ratingsSummary === null && !rd.meanRatingType) count = 0;
  } else if (ratR && !notExists) count = 0; // known symbol, no analyst data = uncovered
  const td = ((tgtR || {}).data || {}).consensusOverview || {};
  res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=172800");
  return res.status(200).json({
    ticker, analystCount: count, covered: count == null ? null : count > 0,
    meanRating: (rd && rd.meanRatingType) || null, brokers: (rd && rd.brokerNames) || [],
    priceTarget: td.priceTarget != null ? td.priceTarget : null, source: "nasdaq analyst pages",
  });
}

// ---- institutional holdings ----
async function inst(ticker, res) {
  const r = await fetchT("https://api.nasdaq.com/api/company/" + nasdaqSym(ticker) + "/institutional-holdings?limit=10&type=TOTAL&sortColumn=marketValue&sortOrder=DESC", { headers: NH }, 10000);
  if (!r.ok) { const e = new Error("upstream HTTP " + r.status); e.status = r.status; throw e; }
  const d = ((await r.json()) || {}).data || {};
  const os = d.ownershipSummary || {};
  const instPct = flt((os.SharesOutstandingPCT || {}).value);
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
}

// ---- short interest ----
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
async function short(ticker, res) {
  const url = "https://api.nasdaq.com/api/quote/" + nasdaqSym(ticker) + "/short-interest?assetclass=stocks";
  const r = await fetchT(url, { headers: NH }, 9000);
  let s = null;
  if (r.ok) {
    const j = await r.json();
    const rows = (((j.data || {}).shortInterestTable || {}).rows) || findRows(j, 0);
    if (rows && rows.length) {
      const parsed = rows.map((x) => ({ date: x.settlementDate || x.date || x.settlement || "", interest: int0(x.interest != null ? x.interest : (x.shortInterest != null ? x.shortInterest : x.value)), dtc: flt(x.daysToCover), vol: int0(x.avgDailyShareVolume != null ? x.avgDailyShareVolume : x.averageDailyShareVolume) })).filter((x) => x.interest != null);
      if (parsed.length) {
        parsed.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
        const cur = parsed[0];
        const curT = Date.parse(cur.date) || Date.now();
        let older = null;
        for (const p of parsed) { const age = (curT - (Date.parse(p.date) || 0)) / 86400000; if (age >= 25) { older = p; break; } }
        const windowChangePct = (older && older.interest > 0) ? +(((cur.interest - older.interest) / older.interest) * 100).toFixed(1) : null;
        s = { settlement: cur.date, shortShares: cur.interest, daysToCover: cur.dtc, avgVol: cur.vol, windowChangePct, windowFrom: older ? older.date : null, history: parsed.slice(0, 8) };
      }
    }
  }
  res.setHeader("Cache-Control", "s-maxage=43200");
  if (!s) return res.status(200).json({ ticker, shortShares: null, note: "no short interest returned by NASDAQ for this symbol" });
  return res.status(200).json(Object.assign({ ticker, source: "nasdaq" }, s));
}

// ---- 90-day price/volume ----
async function yahoo(sym) {
  const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(sym) + "?interval=1d&range=6mo";
  const r = await fetchT(url, { headers: { "User-Agent": NH["User-Agent"], "Accept": "application/json" } }, 10000);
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
  const url = "https://api.nasdaq.com/api/quote/" + nasdaqSym(sym) + "/historical?assetclass=stocks&fromdate=" + f(from) + "&todate=" + f(to) + "&limit=9999";
  const r = await fetchT(url, { headers: NH }, 10000);
  if (!r.ok) return null;
  const j = await r.json();
  const rows = (((j.data || {}).tradesTable || {}).rows) || [];
  const out = [];
  for (const row of rows) { const date = row.date; const close = parseFloat(String(row.close).replace(/[$,]/g, "")); const vol = parseInt(String(row.volume).replace(/,/g, ""), 10); if (!date || isNaN(close)) continue; out.push({ date, close, volume: isNaN(vol) ? null : vol }); }
  out.reverse(); // NASDAQ returns newest-first; make oldest-first
  return out.length ? out : null;
}
async function volume(ticker, res) {
  // NASDAQ first: Yahoo 429-blocks datacenter IPs and Stooq runs a JS
  // proof-of-work wall, so both are dead weight from Vercel.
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
}

const KINDS = { analysts, inst, short, volume };

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const q = req.query || {};
  const kind = String(q.kind || "").toLowerCase();
  const ticker = norm((q.ticker || q.tickers || "").toString().split(",")[0]);
  if (!KINDS[kind]) return res.status(400).json({ error: "pass ?kind=analysts|inst|short|volume" });
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try { return await KINDS[kind](ticker, res); }
  catch (e) { return res.status(502).json({ error: kind + " failed", detail: String((e && e.message) || e) }); }
};
