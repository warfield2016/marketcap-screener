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
  const r = await fetchT("https://api.nasdaq.com/api/company/" + nasdaqSym(ticker) + "/institutional-holdings?limit=100&type=TOTAL&sortColumn=marketValue&sortOrder=DESC", { headers: NH }, 12000);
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
  // Full 13F institutional-holder list (funds/asset managers holding the stock).
  // NASDAQ reports marketValue "In 1,000s", so ×1000 for a true dollar figure.
  const num = (s) => { const n = parseFloat(String(s || "").replace(/[^0-9.\-]/g, "")); return isFinite(n) ? n : null; };
  const rows = (((d.holdingsTransactions || {}).table || {}).rows || []);
  const institutionalHolders = rows.map((h) => {
    const v = num(h.marketValue);
    return {
      holder: h.ownerName || "", date: h.date || "",
      shares: h.sharesHeld || "", sharesNum: num(h.sharesHeld),
      changePct: h.sharesChangePCT || "", changeShares: h.sharesChange || "",
      valueUsd: v != null ? Math.round(v * 1000) : null,
      url: h.url ? ("https://www.nasdaq.com" + h.url) : null,
    };
  });
  const top = institutionalHolders.slice(0, 10).map((h) => ({ holder: h.holder, shares: h.shares, value: h.valueUsd }));
  res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=172800");
  return res.status(200).json({
    ticker, institutionalPct: instPct, holders, increased, decreased, newPositions: newPos, soldOut,
    topHolders: top, institutionalHolders,
    institutionalHolderCount: institutionalHolders.length,
    source: "nasdaq institutional holdings (13F)",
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
    const r = await fetchT("https://www.sec.gov/files/company_tickers.json", { headers: { "User-Agent": "MarketCapScreener/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")" } }, 12000);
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
// Company website from NASDAQ's profile (CompanyUrl). SEC's submissions website
// is almost always blank, so THIS is what lets per-person email guesses actually
// generate. Returns "" on any failure (email guesses just stay empty).
async function nasdaqWebsite(ticker) {
  try {
    const r = await fetchT("https://api.nasdaq.com/api/company/" + nasdaqSym(ticker) + "/company-profile", { headers: NH }, 8000);
    if (!r.ok) return "";
    const d = ((await r.json()) || {}).data || {};
    const v = d.CompanyUrl && typeof d.CompanyUrl === "object" ? d.CompanyUrl.value : d.CompanyUrl;
    return String(v || "").trim();
  } catch (e) { return ""; }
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

// ---- holders: Form 3/4/5 insider holdings + SC 13D/13G >5% holders ---------
// Folded into this dispatcher (kind=holders) instead of a standalone
// api/holders.js so the deployment stays within the 12 Serverless Function
// Hobby cap. Reached via the /api/holders -> /api/market?kind=holders rewrite.
// All helpers are IIFE-scoped to avoid any collision with this file's helpers.
const holders = (function () {
const SEC_H = { "User-Agent": "MarketCapScreener/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")", "Accept": "application/json" };
let TMAP = null;
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
async function jget(url, ms) { const r = await fetchT(url, { headers: SEC_H }, ms); if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; } return r.json(); }
async function tget(url, ms) { const r = await fetchT(url, { headers: { "User-Agent": SEC_H["User-Agent"] } }, ms); if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; } return r.text(); }
async function tmap() { if (TMAP) return TMAP; const d = await jget("https://www.sec.gov/files/company_tickers.json", 12000); const m = {}; for (const k in d) { const t = (d[k].ticker || "").toUpperCase(); if (t) m[t] = d[k].cik_str; } TMAP = m; return m; }
const norm = (s) => (s || "").toUpperCase().trim().replace(/[\/.]/g, "-");

// --- XML helpers (Form 3/4/5 ownership documents) --------------------------
// Strip control chars (incl. bare CR/LF/TAB) from every captured value: filing
// free-text is attacker-influenceable and flows into a CSV export, where a lone
// \r would split a row and bypass the client's formula-injection guard.
const clean = (s) => String(s == null ? "" : s).replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
function tag(xml, name) { const m = xml.match(new RegExp("<" + name + ">\\s*(?:<value>)?([^<]*)", "i")); return m ? clean(m[1]) : ""; }
function tagAll(xml, name) { const re = new RegExp("<" + name + ">\\s*(?:<value>)?([^<]*)", "ig"); const out = []; let m; while ((m = re.exec(xml))) { const v = clean(m[1]); if (v) out.push(v); } return out; }
const numOf = (s) => { const n = parseFloat(String(s).replace(/[^0-9.\-]/g, "")); return isFinite(n) ? n : null; };
// Isolate the holder's COMMON-STOCK (non-derivative) position from a Form 3/4/5
// XML doc. We deliberately IGNORE the <derivativeTable> (options/RSUs/warrants)
// so a share count is never conflated with a derivative-security count, and we
// SUM the latest running balance of each distinct (security class, direct/
// indirect) lot rather than taking one line — a holder can own several classes
// and both directly and indirectly.
function nonDerivPosition(xml) {
  const m = xml.match(/<nonDerivativeTable>([\s\S]*?)<\/nonDerivativeTable>/i);
  const table = m ? m[1] : "";
  if (!table) return { shares: null, price: null, ownership: null };
  const blocks = table.split(/<nonDerivative(?:Transaction|Holding)>/i).slice(1);
  const lots = {}; // "securityTitle|D|I" -> latest balance for that lot
  let lastPrice = null;
  for (const b of blocks) {
    const px = numOf(tag(b, "transactionPricePerShare"));
    if (px && px > 0) lastPrice = px; // last non-zero common-stock trade price
    const bal = numOf(tag(b, "sharesOwnedFollowingTransaction"));
    if (bal == null) continue;
    const title = (tag(b, "securityTitle") || "").toLowerCase();
    const di = (tag(b, "directOrIndirectOwnership") || "D").toUpperCase().slice(0, 1);
    lots[title + "|" + di] = { shares: bal, di }; // later block wins = latest balance
  }
  const lotv = Object.values(lots).filter((e) => e.shares != null);
  if (!lotv.length) return { shares: null, price: lastPrice, ownership: null };
  const shares = lotv.reduce((s, e) => s + (e.shares || 0), 0);
  const held = lotv.filter((e) => e.shares > 0).map((e) => (e.di === "I" ? "indirect" : "direct"));
  const set = new Set(held);
  const ownership = set.size >= 2 ? "direct + indirect" : (set.has("indirect") ? "indirect" : (set.has("direct") ? "direct" : null));
  return { shares, price: lastPrice, ownership };
}

const ENTITY = /\b(l\.?l\.?c\.?|l\.?p\.?|inc\.?|corp\.?|corporation|ltd\.?|plc|holdings?|company|group|partners?|capital|management|advis[oe]rs?|associates|trust|fund|ventures?|gmbh|s\.?a\.?|bank|securities|asset|investments?)\b/i;
const isEntity = (s) => ENTITY.test(s || "");
// EDGAR names are "LAST First Middle" — render "First Middle Last"; keep entities as-is.
function displayName(raw) {
  const s = (raw || "").trim();
  if (!s) return "";
  if (isEntity(s)) return s;
  if (s.includes(",")) { const [last, rest] = s.split(",", 2); return (rest.trim() + " " + last.trim()).replace(/\s+/g, " ").trim(); }
  const parts = s.split(/\s+/);
  if (parts.length >= 2) return parts.slice(1).join(" ") + " " + parts[0];
  return s;
}
function relationship(xml) {
  const off = /<isOfficer>\s*(?:<value>)?\s*(1|true)/i.test(xml);
  const dir = /<isDirector>\s*(?:<value>)?\s*(1|true)/i.test(xml);
  const ten = /<isTenPercentOwner>\s*(?:<value>)?\s*(1|true)/i.test(xml);
  const title = tag(xml, "officerTitle");
  const roles = [];
  if (off) roles.push(title || "Officer");
  if (dir) roles.push("Director");
  if (ten) roles.push("10% owner");
  return { off, dir, ten, title, label: roles.join(" · ") || "Insider" };
}

// --- Contact-research helpers (deep links, not verified data) ---------------
const CONTACT_NOTE = "LinkedIn / email-finder links are research shortcuts, not verified contacts. Corporate-email guesses are unverified patterns. A verified direct email or phone requires a paid people-data provider (Hunter, RocketReach, Apollo, ZoomInfo) — plug a key in here to auto-resolve.";
function firstLast(displayed) {
  const p = (displayed || "").replace(/\b(jr|sr|ii|iii|iv|md|phd|cfa|cpa)\.?$/i, "").trim().split(/\s+/).filter(Boolean);
  if (p.length < 2) return null;
  return { first: p[0].toLowerCase().replace(/[^a-z]/g, ""), last: p[p.length - 1].toLowerCase().replace(/[^a-z]/g, "") };
}
function emailGuesses(displayed, domain) {
  const d = (domain || "").replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").trim().toLowerCase();
  const fl = firstLast(displayed);
  if (!d || !fl || !fl.first || !fl.last) return [];
  return [`${fl.first}.${fl.last}@${d}`, `${fl.first[0]}${fl.last}@${d}`];
}
// allowEmailGuess: only true for insiders, whose employer IS the subject company
// (so the company domain is the right one). Outside >5% holders work elsewhere —
// guessing their email at the subject's domain would be structurally wrong — so
// they get the finder links (which search by name) but no domain-pattern guess.
function research(displayed, company, domain, allowEmailGuess) {
  if (isEntity(displayed)) {
    return { kind: "entity", web: "https://www.google.com/search?q=" + encodeURIComponent('"' + displayed + '" investor relations OR contact') };
  }
  const q = '"' + displayed + '" ' + (company || "");
  return {
    kind: "person",
    linkedin: "https://www.google.com/search?q=" + encodeURIComponent('site:linkedin.com/in ' + q),
    hunter: domain ? "https://hunter.io/search/" + encodeURIComponent((domain || "").replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "")) : null,
    rocketreach: "https://rocketreach.co/search?q=" + encodeURIComponent(displayed + " " + (company || "")),
    apollo: "https://app.apollo.io/#/people?q=" + encodeURIComponent(displayed + " " + (company || "")),
    emailGuesses: allowEmailGuess ? emailGuesses(displayed, domain) : [],
  };
}

// --- SC 13D / 13G outside-holder feed (subject = this company) --------------
async function outsideHolders(cik10, deadline) {
  // browse-edgar returns filings where the CIK is the *subject* company, so it
  // surfaces 13D/13G filed by outside investors (which never appear in the
  // company's own submissions JSON). The Atom entry does NOT carry the filer
  // name, so for each filing we open the -index.htm and read the "(Filed by)"
  // company span — the reliable structured source for the holder's identity.
  const out = [];
  if (Date.now() > deadline) return out; // no budget left — skip the whole 13D/G pass
  let atom;
  try {
    atom = await tget("https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=" + cik10 +
      "&type=SC+13&dateb=&owner=include&count=20&output=atom", 8000);
  } catch (e) { return out; } // browse-edgar unavailable — degrade to empty
  const entries = atom.split(/<entry>/i).slice(1);
  const filings = [];
  for (const e of entries) {
    const form = (e.match(/<filing-type>([^<]+)</i) || e.match(/<category[^>]*term="([^"]+)"/i) || [])[1] || "SC 13";
    const date = (e.match(/<filing-date>([^<]+)</i) || [])[1] || "";
    const href = (e.match(/<filing-href>([^<]+)</i) || e.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || "";
    if (href) filings.push({ form: form.trim(), date: date.slice(0, 10), href });
  }
  const seen = new Set();
  for (const f of filings) {
    if (Date.now() > deadline || out.length >= 10) break;
    let holders = [];
    try {
      const html = await tget(f.href.replace(/&amp;/g, "&"), 7000);
      const re = /<span class="companyName">\s*([^<]*?)\s*\(Filed by\)/ig;
      let m; while ((m = re.exec(html))) { const n = clean(m[1]); if (n) holders.push(n); }
    } catch (e) { /* skip unreadable index */ }
    await new Promise((s) => setTimeout(s, 110)); // SEC fair-access spacing
    if (!holders.length) continue;
    // A 13D group can list several filers; emit each once, newest filing kept.
    for (const raw of holders) {
      const key = raw.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        holder: displayName(raw), rawName: raw,
        form: f.form, date: f.date,
        filingUrl: f.href.replace(/&amp;/g, "&"),
        isEntity: isEntity(raw),
      });
    }
  }
  return out;
}

  return async function (ticker, res, req) {
    res.setHeader("Access-Control-Allow-Origin", "*");
      const q = (req && req.query) || {};
    const price = numOf(q.price);           // current market price (frontend passes CUR quote)
    let domain = (q.domain || "").trim();   // caller-supplied domain (usually empty)
    if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
    try {
      const cik = (await tmap())[ticker];
      if (!cik) return res.status(404).json({ error: "ticker not found: " + ticker });
      const cik10 = String(cik).padStart(10, "0");
      // Resolve the company domain from NASDAQ (parallel with submissions, zero
      // added latency) when the caller didn't supply one — this is what makes
      // email guesses generate, since SEC's website field is almost always blank.
      const [sub, domResolved] = await Promise.all([
        jget("https://data.sec.gov/submissions/CIK" + cik10 + ".json", 9000),
        domain ? Promise.resolve(domain) : nasdaqWebsite(ticker),
      ]);
      domain = domResolved || domain || "";
      const domainClean = domain.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/.*$/, "").trim().toLowerCase();
      const company = sub.name || "";
      const rec = ((sub.filings || {}).recent) || {};
      const forms = rec.form || [], dates = rec.filingDate || [], accs = rec.accessionNumber || [], docs = rec.primaryDocument || [];
  
      // Walk newest-first Form 3/4/5 filings, collecting per-holder share totals.
      const targets = [];
      for (let i = 0; i < forms.length && targets.length < 14; i++) {
        if (/^[345](\/A)?$/.test(forms[i] || "")) targets.push(i);
      }
      const byName = {};
      const deadline = Date.now() + 42000; // stay inside the 60s maxDuration
      for (const i of targets) {
        if (Object.keys(byName).length >= 12 || Date.now() > deadline) break;
        const acc = (accs[i] || "").replace(/-/g, "");
        const doc = (docs[i] || "").split("/").pop(); // strip xslF345X0N/ stylesheet prefix
        if (!acc || !doc || !/\.xml$/i.test(doc)) continue;
        try {
          const xml = await tget("https://www.sec.gov/Archives/edgar/data/" + parseInt(cik10, 10) + "/" + acc + "/" + doc, 8000);
          const raw = tag(xml, "rptOwnerName");
          const name = displayName(raw);
          if (!name) continue;
          const rel = relationship(xml);
          // Common-stock position only (never the derivative/option count), summed
          // across all non-derivative lots. See nonDerivPosition().
          const pos = nonDerivPosition(xml);
          const shares = pos.shares;
          const filingPrice = pos.price; // last non-zero common-stock trade price
          // Keep the newest filing per holder (targets are already newest-first,
          // so the first time we see a name is the most recent).
          if (!byName[name]) {
            // Prefer the CURRENT market price for a "value of stake today" figure,
            // falling back to the filing's trade price only when no quote is passed.
            const usedPrice = price != null ? price : filingPrice;
            byName[name] = {
              name, rawName: raw,
              role: rel.label,
              isTenPct: rel.ten, isOfficer: rel.off, isDirector: rel.dir,
              shares,
              valueUsd: (shares != null && usedPrice != null) ? Math.round(shares * usedPrice) : null,
              pricePerShare: usedPrice,
              priceSource: price != null ? "current market price" : (filingPrice ? "filing (last reported trade)" : null),
              ownership: pos.ownership,
              asOf: dates[i] || "",
              form: forms[i] || "",
              filingUrl: acc ? ("https://www.sec.gov/Archives/edgar/data/" + parseInt(cik10, 10) + "/" + acc + "/" + doc) : null,
              source: "SEC Form " + (forms[i] || "3/4/5"),
              isEntity: isEntity(raw),
              research: research(name, company, domainClean, true), // insider → employer is the subject company
            };
          }
        } catch (e) { /* skip unreadable filing */ }
        await new Promise((s) => setTimeout(s, 110)); // SEC fair-access spacing
      }
  
      const insiders = Object.values(byName).sort((a, b) => (b.shares || 0) - (a.shares || 0));
      const outside = await outsideHolders(cik10, deadline);
      // Finder links for outside holders, but NO email guess (their employer isn't
      // the subject company, so the subject's domain would be the wrong domain).
      for (const h of outside) h.research = research(h.holder, company, domainClean, false);

      res.setHeader("Cache-Control", "s-maxage=43200, stale-while-revalidate=86400");
      return res.status(200).json({
        ticker, cik: cik10, company,
        priceUsed: price != null ? price : null,
        domainUsed: domainClean || null,
        insiders,
        outsideHolders: outside,
        counts: { insiders: insiders.length, outsideHolders: outside.length },
        note: "Insider holdings from SEC Form 3/4/5 ownership XML — common-stock (non-derivative) position only, summed across all lots; options/RSUs/warrants excluded; entities/funds included. >5% outside holders from SC 13D/13G filings where this company is the subject (open the filing for exact share count & percent). Dollar value = shares × current market price when a quote is supplied, else the last filed trade price.",
        contactNote: CONTACT_NOTE,
        source: "SEC Forms 3/4/5 + SC 13D/13G (EDGAR)",
      });
    } catch (e) { return res.status(502).json({ error: "holders failed", detail: String((e && e.message) || e) }); }
  };
  
})();

const KINDS = { analysts, inst, short, volume, visibility, profile, holders };

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const q = req.query || {};
  const kind = String(q.kind || "").toLowerCase();
  if (kind === "shortbulk") {
    try { return await shortBulk(res); }
    catch (e) { return res.status(502).json({ error: "shortbulk failed", detail: String((e && e.message) || e) }); }
  }
  const ticker = norm((q.ticker || q.tickers || "").toString().split(",")[0]);
  if (!KINDS[kind]) return res.status(400).json({ error: "pass ?kind=analysts|inst|short|volume|visibility|profile|holders|shortbulk" });
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try { return await KINDS[kind](ticker, res, req); }
  catch (e) { return res.status(502).json({ error: kind + " failed", detail: String((e && e.message) || e) }); }
};
