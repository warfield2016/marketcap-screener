// Vercel serverless function: GET /api/market?kind=analysts|inst|short|volume|visibility&ticker=XYZ
// Consolidated per-ticker market-data endpoint (Hobby plan allows max 12
// functions). vercel.json rewrites keep the original paths working:
//   /api/analysts   -> /api/market?kind=analysts   (analyst coverage)
//   /api/inst       -> /api/market?kind=inst       (institutional ownership)
//   /api/short      -> /api/market?kind=short      (short interest)
//   /api/volume     -> /api/market?kind=volume     (90-day price/volume)
//   /api/visibility -> /api/market?kind=visibility (media coverage via Google News RSS)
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
  const st = (ratR || {}).status || {};
  // A HTTP 200 body can STILL be an error (rate-limit, generic failure, or
  // "Symbol not exists.") carrying data:null — NASDAQ puts the real status in
  // the body. Only a clean rCode:200 with no coded error proves a genuine
  // "0 analysts"; an unknown symbol (rCode 400), a throttle, or an empty body
  // is a DATA GAP -> count stays null. A fabricated zero here would hand the
  // lead score a false +14 "zero coverage" (and +8 more if it has revenue).
  const statusErr = (st.rCode != null && st.rCode !== 200) || (st.bCodeMessage != null && JSON.stringify(st.bCodeMessage) !== "[]") || !!st.developerMessage;
  let count = null;
  if (rd) {
    if (Array.isArray(rd.brokerNames) && rd.brokerNames.length) count = rd.brokerNames.length;
    else { const m = String(rd.ratingsSummary || "").match(/based on (\d+) analyst/i); if (m) count = +m[1]; }
    if (count == null && rd.ratingsSummary === null && !rd.meanRatingType) count = 0;
  } else if (ratR && st.rCode === 200 && !statusErr) count = 0; // valid symbol, clean status, no ratings = genuinely uncovered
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

// ---- media visibility (Google News RSS — keyless) ----
// Auto-generated quote/screener pages: not earned coverage.
const JUNK_SRC = /chartmill|stock ?titan|marketbeat|tipranks|simply wall|gurufocus|stockinvest|defense world|etf daily|insider monkey|stocknews\.com|quiver|zacks\.com|newser|stocktwits|webull|barchart|finviz|tradingview|tradingkey|investing\.com|marketscreener|financialcontent|baystreet\.ca|bitget|kavout|stockstotrade|citybiz/i;
// Newswires carry the company's own press releases: self-published, not earned.
const WIRE_SRC = /globenewswire|pr ?newswire|business ?wire|access ?newswire|accesswire|newsfile|einpresswire|issuewire|newswire\.com|prweb/i;
// Paid-promotion footprints — a §17(b)-adjacent client-quality caution.
const PROMO = /new to the street|redchip|uptick newswire|stock day media|smallcapvoice|money ?tv|proactive (investors?|financial news)|paid (advertisement|promotion)|sponsored (content|post)/i;
let NAMEMAP = null;
async function secName(ticker) {
  if (!NAMEMAP) {
    const r = await fetchT("https://www.sec.gov/files/company_tickers.json", { headers: { "User-Agent": "MarketCapScreener/1.0 (contact@example.com)" } }, 12000);
    if (!r.ok) return "";
    const d = await r.json(); const m = {};
    for (const k in d) { const t = (d[k].ticker || "").toUpperCase(); if (t) m[t] = d[k].title || ""; }
    NAMEMAP = m;
  }
  return NAMEMAP[ticker] || "";
}
function cleanName(name) {
  let s = String(name || "").trim();
  for (let i = 0; i < 2; i++) s = s.replace(/[,]?\s+(incorporated|corporation|inc|corp|ltd|plc|co|company|limited|s\.?a\.?|n\.?v\.?|a\.?g\.?)\.?$/i, "");
  return s.replace(/\s+\/[A-Z]{2}\/?$/, "").trim(); // EDGAR "/DE/" state suffixes
}
const deent = (s) => String(s || "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/<!\[CDATA\[|\]\]>/g, "");
const GENERIC_WORDS = new Set("one two three four five six seven eight nine ten first second american america united national general global international worldwide digital capital holdings holding group media technologies technology tech industries industrial solutions systems energy power health healthcare medical pharma mobile smart next new star gold silver summit apex prime alpha core edge wave quantum future city home life trust standard pacific atlantic eastern western northern southern security data cloud labs bio green blue red black white diamond eagle liberty freedom victory pioneer premier elite superior advanced applied brands acquisition partners ventures enterprises resources materials sciences dynamics works".split(" "));
function genericName(clean) {
  const toks = clean.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return toks.length > 0 && toks.length <= 3 && toks.every((t) => GENERIC_WORDS.has(t));
}
async function visibility(ticker, res, req) {
  let name = ((req.query || {}).name || "").trim() || (await secName(ticker));
  if (!name) return res.status(404).json({ error: "no company name for " + ticker + " — pass ?name=" });
  const clean = cleanName(name);
  // Generic names ("TEN Holdings") match unrelated text; anchor with ticker.
  const q = genericName(clean) ? '"' + clean + '" "' + nasdaqSym(ticker) + '"' : '"' + clean + '"';
  const url = "https://news.google.com/rss/search?q=" + encodeURIComponent(q) + "&hl=en-US&gl=US&ceid=US:en";
  const r = await fetchT(url, { headers: { "User-Agent": NH["User-Agent"] } }, 9000);
  if (!r.ok) { const e = new Error("google news HTTP " + r.status); e.status = r.status; throw e; }
  const xml = await r.text();
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g; let m;
  while ((m = re.exec(xml)) && items.length < 100) {
    const it = m[1];
    const g = (tag) => { const x = it.match(new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">")); return x ? deent(x[1]).trim() : ""; };
    const t = Date.parse(g("pubDate"));
    items.push({ title: g("title"), source: g("source"), date: isNaN(t) ? null : new Date(t).toISOString().slice(0, 10), ts: isNaN(t) ? 0 : t });
  }
  const now = Date.now();
  const win = (days) => items.filter((x) => x.ts && now - x.ts <= days * 86400000);
  const classify = (x) => (PROMO.test(x.source) || PROMO.test(x.title)) ? "promo" : WIRE_SRC.test(x.source) ? "wire" : JUNK_SRC.test(x.source) ? "junk" : "real";
  const in90 = win(90), in30 = win(30);
  const realIn = (list) => list.filter((x) => classify(x) === "real");
  const real90 = realIn(in90), real30 = realIn(in30);
  const promo = items.filter((x) => classify(x) === "promo").slice(0, 5).map((x) => ({ source: x.source, title: x.title.slice(0, 90), date: x.date }));
  const allReal = items.filter((x) => classify(x) === "real").sort((a, b) => b.ts - a.ts);
  res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=172800");
  return res.status(200).json({
    ticker, name, query: q,
    newsCount30d: in30.length, newsCount90d: in90.length,
    realCount30d: real30.length, realCount90d: real90.length,
    wireCount90d: in90.filter((x) => classify(x) === "wire").length,
    lastReal: allReal[0] ? { date: allReal[0].date, source: allReal[0].source, title: allReal[0].title.slice(0, 120) } : null,
    promoFlags: promo, sampledMax: 100,
    note: "real = earned coverage (excludes wires, auto-generated quote pages, paid promotion). Feed caps at 100 items.",
    source: "google news rss (keyless)",
  });
}

// ---- company profile (website/description) ----
// SEC submissions almost never carry a website ("no website on file"), which
// blanks the CRM website column and starves email-finder enrichment of
// domains; NASDAQ's company-profile has CompanyUrl for most listed issuers.
async function profile(ticker, res) {
  const r = await fetchT("https://api.nasdaq.com/api/company/" + nasdaqSym(ticker) + "/company-profile", { headers: NH }, 10000);
  if (!r.ok) { const e = new Error("upstream HTTP " + r.status); e.status = r.status; throw e; }
  const body = (await r.json()) || {};
  const st = body.status || {};
  const statusErr = (st.rCode != null && st.rCode !== 200) || (st.bCodeMessage != null && JSON.stringify(st.bCodeMessage) !== "[]") || !!st.developerMessage;
  const d = body.data || {};
  const val = (k) => { const v = d[k]; return (v && typeof v === "object" ? v.value : v) || null; };
  res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=604800");
  return res.status(200).json({
    ticker, website: val("CompanyUrl"), description: val("CompanyDescription"),
    industry: val("Industry"), sector: val("Sector"), address: val("Address"),
    phone: val("Phone"), dataGap: statusErr || !body.data ? "nasdaq profile unavailable" : null,
    source: "api.nasdaq.com company-profile",
  });
}

// ---- whole-market short interest (FINRA consolidated, bulk) ----
// One response covers every listed symbol, so the screener can fill 2,000+
// rows in a single request instead of a per-ticker NASDAQ fan-out (which was
// capped at 30/click and would take ~an hour and get throttled at scale).
// FINRA publishes this bi-monthly — cache hard. Same source as cron.js.
async function shortBulk(res) {
  const base = "https://api.finra.org";
  const deadline = Date.now() + 40000; // inside the 60s maxDuration
  const pr = await fetchT(base + "/partitions/group/otcMarket/name/consolidatedShortInterest", { headers: { Accept: "application/json" } }, 15000);
  if (!pr.ok) { const e = new Error("finra partitions HTTP " + pr.status); e.status = pr.status; throw e; }
  const pj = await pr.json();
  let latest = "";
  for (const p of (pj.availablePartitions || pj.partitions || [])) {
    const v = Array.isArray(p.partitions) ? p.partitions[0] : (p.partitionFields || {}).settlementDate || p.settlementDate || "";
    if (v > latest) latest = v;
  }
  if (!latest) throw new Error("finra: no partitions found");
  const rows = [];
  let truncated = false;
  for (let offset = 0; offset < 200000; offset += 5000) {
    const left = deadline - Date.now();
    if (left < 8000) { truncated = true; break; }
    const dr = await fetchT(base + "/data/group/otcMarket/name/consolidatedShortInterest", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ limit: 5000, offset, fields: ["symbolCode", "currentShortPositionQuantity", "averageDailyVolumeQuantity", "daysToCoverQuantity"], compareFilters: [{ fieldName: "settlementDate", fieldValue: latest, compareType: "EQUAL" }] }),
    }, Math.min(30000, left - 3000));
    if (!dr.ok) { if (offset === 0) { const e = new Error("finra data HTTP " + dr.status); e.status = dr.status; throw e; } truncated = true; break; }
    const page = await dr.json();
    if (!Array.isArray(page)) break;
    for (const r of page) rows.push({ t: (r.symbolCode || "").toUpperCase(), short: r.currentShortPositionQuantity != null ? +r.currentShortPositionQuantity : null, adv: r.averageDailyVolumeQuantity != null ? +r.averageDailyVolumeQuantity : null, dtc: r.daysToCoverQuantity != null ? +r.daysToCoverQuantity : null });
    if (page.length < 5000) break;
  }
  res.setHeader("Cache-Control", "s-maxage=21600, stale-while-revalidate=86400");
  return res.status(200).json({ settlementDate: latest, count: rows.length, truncated, rows, source: "FINRA consolidated short interest (bi-monthly)" });
}

const KINDS = { analysts, inst, short, volume, visibility, profile };

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const q = req.query || {};
  const kind = String(q.kind || "").toLowerCase();
  if (kind === "shortbulk") {
    try { return await shortBulk(res); }
    catch (e) { return res.status(502).json({ error: "shortbulk failed", detail: String((e && e.message) || e) }); }
  }
  const ticker = norm((q.ticker || q.tickers || "").toString().split(",")[0]);
  if (!KINDS[kind]) return res.status(400).json({ error: "pass ?kind=analysts|inst|short|volume|visibility|profile|shortbulk" });
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try { return await KINDS[kind](ticker, res, req); }
  catch (e) { return res.status(502).json({ error: kind + " failed", detail: String((e && e.message) || e) }); }
};
