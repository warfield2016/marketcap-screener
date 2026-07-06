// Vercel serverless function: GET /api/signals?ticker=XYZ[&price=1.23&cap=45000000&ipo=2024]
// IR lead score, two-axis: NEED (visibility/coverage/liquidity gaps + trigger
// events, 0-100) × ABILITY-TO-PAY (cash, recent raise, financing access, a
// 0.3-1.25 multiplier). Distress markers are CAUTIONS, not fit — a company
// that cannot fund a retainer is not a lead no matter how distressed.
// All signals from SEC primary data + NASDAQ public endpoints; auditable.
const SEC_H = { "User-Agent": "MarketCapScreener/1.0 (contact@example.com)", "Accept": "application/json" };
const NH = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" };
let TMAP = null;
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
async function jget(url, ms) { const r = await fetchT(url, { headers: SEC_H }, ms); if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; } return r.json(); }
async function tmap() { if (TMAP) return TMAP; const d = await jget("https://www.sec.gov/files/company_tickers.json", 12000); const m = {}; for (const k in d) { const t = (d[k].ticker || "").toUpperCase(); if (t) m[t] = d[k].cik_str; } TMAP = m; return m; }
const norm = (s) => (s || "").toUpperCase().trim().replace(/[\/.]/g, "-");
// SEC uses dash class-share form (BF-B); api.nasdaq.com wants dots (BF.B).
const nasdaqSym = (s) => s.replace(/-/g, ".");
const daysAgo = (d) => (Date.now() - Date.parse(d)) / 86400000;
const d10 = (ms) => new Date(ms).toISOString().slice(0, 10);
const STALE_DAYS = 450;

function pickUnits(node) { const u = node.units || {}; if (u.USD) return [u.USD, "USD"]; if (u.shares) return [u.shares, "shares"]; for (const k in u) return [u[k], k]; return [null, null]; }
// Latest point-in-time fact; same-end duplicates resolved by latest filed date.
function latestInstant(arr) {
  let b = null;
  for (const f of arr) {
    if (!f.end || f.val == null) continue;
    if (!b || f.end > b.end || (f.end === b.end && (f.filed || "") > (b.filed || ""))) b = { end: f.end, v: f.val, filed: f.filed || "" };
  }
  return b;
}
// Latest annual-duration fact; falls back to annualizing the newest YTD fact.
// (fy/fp describe the FILING, not the fact period — never trust fp==='FY'.)
function latestAnnual(arr) {
  const ann = [], ytd = [];
  for (const f of arr) {
    if (!f.end || f.val == null || !f.start) continue;
    const days = (Date.parse(f.end) - Date.parse(f.start)) / 86400000;
    const rec = { end: f.end, v: f.val, days, filed: f.filed || "" };
    if (days >= 330 && days <= 400) ann.push(rec);
    else if (days >= 80) ytd.push(rec);
  }
  const pick = (list) => { list.sort((a, b) => (a.end < b.end ? 1 : a.end > b.end ? -1 : a.filed < b.filed ? 1 : -1)); return list[0]; };
  if (ann.length) { const b = pick(ann); return { v: b.v, end: b.end, annualized: false }; }
  if (ytd.length) { const b = pick(ytd); return { v: (b.v * 365) / b.days, end: b.end, annualized: true }; }
  return null;
}
function concept(facts, taxes, names, kind) {
  const f = facts.facts || {};
  for (const tax of taxes) { const nodes = f[tax] || {}; for (const nm of names) { const node = nodes[nm]; if (!node) continue; const [arr, unit] = pickUnits(node); if (!arr) continue; const r = kind === "i" ? latestInstant(arr) : latestAnnual(arr); if (r && r.v != null) { r.unit = unit; return r; } } }
  return null;
}
function sharesSeries(facts) {
  const f = facts.facts || {};
  for (const [tax, nm] of [["dei", "EntityCommonStockSharesOutstanding"], ["us-gaap", "CommonStockSharesOutstanding"], ["us-gaap", "CommonStockSharesIssued"]]) {
    const node = (f[tax] || {})[nm]; if (!node) continue; const arr = (node.units || {}).shares; if (!arr) continue;
    const byEnd = {};
    for (const x of arr) { if (!x.end || x.val == null) continue; const cur = byEnd[x.end]; if (!cur || (x.filed || "") > (cur.filed || "")) byEnd[x.end] = { end: x.end, val: x.val, filed: x.filed || "" }; }
    const pts = Object.values(byEnd);
    pts.sort((a, b) => (a.end < b.end ? -1 : 1));
    if (pts.length) return pts;
  }
  return [];
}
// EDGAR full-text search, date-windowed (results guaranteed in-window), with
// retry — efts.sec.gov throws intermittent 5xx; a silent miss would corrupt
// the score, so failures are surfaced via {error:true}.
async function fts(cik10, q, forms, sinceDays) {
  const url = "https://efts.sec.gov/LATEST/search-index?q=" + encodeURIComponent(q) +
    "&forms=" + encodeURIComponent(forms) + "&ciks=" + cik10 +
    "&startdt=" + d10(Date.now() - sinceDays * 86400000) + "&enddt=" + d10(Date.now());
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetchT(url, { headers: SEC_H }, 9000);
      if (r.ok) {
        const j = await r.json();
        // FTS sometimes answers HTTP 200 with an error body — verify shape.
        if (j && j.hits && Array.isArray(j.hits.hits)) {
          const hits = j.hits.hits;
          let best = ""; for (const h of hits) { const d = (h._source || {}).file_date || ""; if (d > best) best = d; }
          return { hit: hits.length > 0, total: ((j.hits.total) || {}).value || hits.length, date: best };
        }
      } else if (r.status < 500 && r.status !== 429) return { hit: false, total: 0 };
    } catch (e) { /* retry */ }
    await new Promise((s) => setTimeout(s, 500 * (attempt + 1)));
  }
  return { hit: false, error: true };
}
function scanFilings(sub) {
  const rec = ((sub.filings || {}).recent) || {};
  const forms = rec.form || [], dates = rec.filingDate || [], items = rec.items || [];
  const accs = rec.accessionNumber || [], docs = rec.primaryDocument || [];
  const out = {
    regCount18: 0, regLast: "", takedownMonths: new Set(), takedownLast: "",
    raiseClosed270: "", resale424B3: "", deficiency: "", auditorChange: "", restatement: "",
    officerChange: 0, officerChangeLast: "", officerChangeAcc: "", officerChangeDoc: "",
    charter503: "", lateFilings: 0, lateLast: "", effectLast: "",
    bankruptcy: "", dereg: "", form25: "",
  };
  for (let i = 0; i < forms.length; i++) {
    const u = (forms[i] || "").toUpperCase(), d = dates[i] || "", it = items[i] || "";
    if (!d) continue;
    const age = daysAgo(d);
    if (age > 1100) continue;
    if (/^(S-1|S-3|F-1|F-3)$/.test(u) && age <= 550) { out.regCount18++; if (!out.regLast) out.regLast = d; }
    // 424B4/B5 = priced deals (proceeds to the company). 424B3 = RESALE
    // prospectus (someone else's shares, zero proceeds) — live mix is 554
    // resales vs 367 real deals per month; treating them as raises
    // fabricated the "money in the bank" ability boost.
    if (/^424B[45]$/.test(u) && age <= 370) { if (!out.takedownLast) out.takedownLast = d; if (age <= 270 && !out.raiseClosed270) out.raiseClosed270 = d; }
    if (/^424B5$/.test(u) && age <= 370) out.takedownMonths.add(d.slice(0, 7));
    if (/^424B3$/.test(u) && age <= 270 && !out.resale424B3) out.resale424B3 = d;
    if (u === "8-K" && age <= 760) {
      if (it.includes("3.01") && !out.deficiency) out.deficiency = d;
      if (it.includes("4.01") && !out.auditorChange) out.auditorChange = d;
      if (it.includes("4.02") && !out.restatement) out.restatement = d;
      if (it.includes("5.03") && !out.charter503) out.charter503 = d;
      if (it.includes("5.02")) { out.officerChange++; if (!out.officerChangeLast) { out.officerChangeLast = d; out.officerChangeAcc = accs[i] || ""; out.officerChangeDoc = docs[i] || ""; } }
      if (it.includes("3.02") && age <= 270 && !out.raiseClosed270) out.raiseClosed270 = d;
      if (it.includes("1.03") && !out.bankruptcy) out.bankruptcy = d;
    }
    // EFFECT = SEC declared a registration effective: the company can now
    // legally raise — the 0-45 day window after is peak "needs demand" time.
    if (u === "EFFECT" && age <= 400 && !out.effectLast) out.effectLast = d;
    if (/^NT /.test(u) && age <= 760) { out.lateFilings++; if (!out.lateLast) out.lateLast = d; }
    // Only 15-12B/G (class deregistration = going dark) hard-disqualifies.
    // Form 25/25-NSE fires for warrant delistings and exchange transfers by
    // healthy companies (190 in 60 days observed) — caution, not a kill.
    if (/^(15-12B|15-12G)$/.test(u) && age <= 400 && !out.dereg) out.dereg = d;
    if (/^(25|25-NSE)$/.test(u) && age <= 400 && !out.form25) out.form25 = d;
  }
  return out;
}
// Classify the most recent 8-K 5.02 before scoring it: measured 71% are
// director-only events (elections, retirements, comp) with no IR relevance.
async function classify502(cikNum, acc, doc) {
  if (!acc || !doc) return "unknown";
  try {
    const url = "https://www.sec.gov/Archives/edgar/data/" + cikNum + "/" + acc.replace(/-/g, "") + "/" + doc.split("/").pop();
    const r = await fetchT(url, { headers: { "User-Agent": SEC_H["User-Agent"] } }, 8000);
    if (!r.ok) return "unknown";
    const t = (await r.text()).slice(0, 500000).replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/\s+/g, " ");
    if (/(appoint|named|promot|hired|will serve as|has been elected as)[^.]{0,240}?(chief executive|chief financial|president|principal financial|principal executive|interim chief)/i.test(t)) return "cxo-hire";
    if (/(resign|retir|depart|steps? down|separat|terminat)[^.]{0,240}?(chief executive|chief financial|president|principal financial|principal executive)/i.test(t)) return "cxo-exit";
    if (/director/i.test(t)) return "director-only";
    return "unknown";
  } catch (e) { return "unknown"; }
}
// Live shelf: any S-3/F-3 (incl. /A) within ~3 years.
function hasShelf(sub) {
  const rec = ((sub.filings || {}).recent) || {};
  const forms = rec.form || [], dates = rec.filingDate || [];
  for (let i = 0; i < forms.length; i++) {
    const u = (forms[i] || "").toUpperCase();
    if ((u === "S-3" || u === "F-3" || u === "S-3/A" || u === "F-3/A") && dates[i] && daysAgo(dates[i]) <= 1100) return dates[i];
  }
  return "";
}
// Oldest filing date on record — proxy for how long the company has been an
// SEC registrant (newly public = prime IR lead).
function firstFilingDate(sub) {
  const files = ((sub.filings || {}).files) || [];
  let oldest = "";
  for (const f of files) { const d = f.filingFrom || ""; if (d && (!oldest || d < oldest)) oldest = d; }
  if (!oldest) { const dates = (((sub.filings || {}).recent) || {}).filingDate || []; for (const d of dates) if (d && (!oldest || d < oldest)) oldest = d; }
  return oldest;
}
async function nasdaqJson(url) {
  try { const r = await fetchT(url, { headers: NH }, 7000); if (!r.ok) return null; return await r.json(); } catch (e) { return null; }
}
// Public float (dei:EntityPublicFloat) for ~4,700 filers, merged from the
// last four quarterly XBRL frames (annual 10-K cover fact — the fat frame
// is Q2, when Dec-FYE companies measure float). Cached across warm starts.
// Float <$75M = "baby shelf": S-3 raises capped at 1/3 of float per year,
// so IR-driven market-cap growth literally raises legal raise capacity.
let FLOATMAP = null;
async function floatMap() {
  if (FLOATMAP) return FLOATMAP;
  const now = new Date();
  const quarters = [];
  // Walk back 6 quarters: the fat frame is always a Q2 instant (Dec-FYE
  // companies measure float June 30), which 4 quarters can miss.
  for (let i = 1; i <= 6; i++) {
    const q = Math.floor(now.getUTCMonth() / 3) + 1 - i;
    const y = now.getUTCFullYear() + Math.floor((q - 1) / 4);
    const qq = ((q - 1) % 4 + 4) % 4 + 1;
    quarters.push("CY" + y + "Q" + qq + "I");
  }
  const m = {};
  for (const q of quarters.reverse()) { // oldest first so newer quarters overwrite
    try {
      const r = await fetchT("https://data.sec.gov/api/xbrl/frames/dei/EntityPublicFloat/USD/" + q + ".json", { headers: SEC_H }, 9000);
      if (!r.ok) continue;
      const j = await r.json();
      for (const p of j.data || []) if (p.val != null) m[p.cik] = { val: p.val, end: p.end };
    } catch (e) { /* best effort */ }
  }
  FLOATMAP = m;
  return m;
}
// Media visibility via Google News RSS (keyless, best-effort). Classifies
// earned coverage vs newswire self-publishing vs auto-generated quote pages,
// and flags paid-promotion footprints (§17(b)-adjacent client-quality risk).
const JUNK_SRC = /chartmill|stock ?titan|marketbeat|tipranks|simply wall|gurufocus|stockinvest|defense world|etf daily|insider monkey|stocknews\.com|quiver|zacks\.com|newser|stocktwits|webull|barchart|finviz|tradingview|tradingkey|investing\.com|marketscreener|financialcontent|baystreet\.ca|bitget|kavout|stockstotrade|citybiz/i;
const WIRE_SRC = /globenewswire|pr ?newswire|business ?wire|access ?newswire|accesswire|newsfile|einpresswire|issuewire|newswire\.com|prweb/i;
const PROMO = /new to the street|redchip|uptick newswire|stock day media|smallcapvoice|money ?tv|proactive (investors?|financial news)|paid (advertisement|promotion)|sponsored (content|post)/i;
function cleanName(name) {
  let s = String(name || "").trim();
  for (let i = 0; i < 2; i++) s = s.replace(/[,]?\s+(incorporated|corporation|inc|corp|ltd|plc|co|company|limited|s\.?a\.?|n\.?v\.?|a\.?g\.?)\.?$/i, "");
  return s.replace(/\s+\/[A-Z]{2}\/?$/, "").trim();
}
const GENERIC_WORDS = new Set("one two three four five six seven eight nine ten first second american america united national general global international worldwide digital capital holdings holding group media technologies technology tech industries industrial solutions systems energy power health healthcare medical pharma mobile smart next new star gold silver summit apex prime alpha core edge wave quantum future city home life trust standard pacific atlantic eastern western northern southern security data cloud labs bio green blue red black white diamond eagle liberty freedom victory pioneer premier elite superior advanced applied brands acquisition partners ventures enterprises resources materials sciences dynamics works".split(" "));
function genericName(clean) {
  const toks = clean.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return toks.length > 0 && toks.length <= 3 && toks.every((t) => GENERIC_WORDS.has(t));
}
async function mediaCheck(name, ticker) {
  try {
    const clean = cleanName(name);
    const q = genericName(clean) ? '"' + clean + '" "' + nasdaqSym(ticker) + '"' : '"' + clean + '"';
    const url = "https://news.google.com/rss/search?q=" + encodeURIComponent(q) + "&hl=en-US&gl=US&ceid=US:en";
    const r = await fetchT(url, { headers: { "User-Agent": NH["User-Agent"] } }, 6500);
    if (!r.ok) return { error: true };
    const xml = await r.text();
    let real90 = 0, promoHit = "", m;
    const re = /<item>([\s\S]*?)<\/item>/g;
    const now = Date.now();
    while ((m = re.exec(xml))) {
      const it = m[1];
      const g = (tag) => { const x = it.match(new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">")); return x ? x[1] : ""; };
      const src = g("source"), title = g("title");
      if (PROMO.test(src) || PROMO.test(title)) { if (!promoHit) promoHit = src.replace(/<[^>]+>/g, "").trim() || "promo source"; continue; }
      const ts = Date.parse(g("pubDate"));
      if (isNaN(ts) || now - ts > 90 * 86400000) continue;
      if (WIRE_SRC.test(src) || JUNK_SRC.test(src)) continue;
      real90++;
    }
    return { real90, promoHit };
  } catch (e) { return { error: true }; }
}
const numf = (s) => { const v = parseFloat(String(s == null ? "" : s).replace(/[^0-9.\-]/g, "")); return isNaN(v) ? null : v; };

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const q = req.query || {};
  const ticker = norm(q.ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  const hintPrice = numf(q.price), hintCap = numf(q.cap), hintIpoYear = parseInt(q.ipo, 10) || null;
  try {
    const cik = (await tmap())[ticker];
    if (!cik) return res.status(404).json({ error: "ticker not found: " + ticker });
    const cik10 = String(cik).padStart(10, "0");
    const [sub, facts, gc, toxic, anR, instR, sumR, infoR] = await Promise.all([
      jget("https://data.sec.gov/submissions/CIK" + cik10 + ".json", 9000).catch((e) => { throw e; }),
      jget("https://data.sec.gov/api/xbrl/companyfacts/CIK" + cik10 + ".json", 15000).catch(() => ({})),
      fts(cik10, '"substantial doubt" "going concern"', "10-K,10-Q,20-F", 520),
      fts(cik10, '"variable conversion price"', "8-K,10-K,10-Q", 760),
      nasdaqJson("https://api.nasdaq.com/api/analyst/" + nasdaqSym(ticker) + "/ratings"),
      nasdaqJson("https://api.nasdaq.com/api/company/" + nasdaqSym(ticker) + "/institutional-holdings?limit=1&type=TOTAL"),
      nasdaqJson("https://api.nasdaq.com/api/quote/" + nasdaqSym(ticker) + "/summary?assetclass=stocks"),
      hintPrice ? Promise.resolve(null) : nasdaqJson("https://api.nasdaq.com/api/quote/" + nasdaqSym(ticker) + "/info?assetclass=stocks"),
    ]);
    const media = await mediaCheck(sub.name || ticker, ticker);
    const floats = await floatMap().catch(() => ({}));
    const pf = floats[parseInt(cik10, 10)] || null;
    const publicFloat = pf ? pf.val : null;
    const partial = !!(gc.error || toxic.error);
    const dataGaps = [];
    if (gc.error) dataGaps.push("going-concern check failed (EDGAR search unavailable)");
    if (toxic.error) dataGaps.push("toxic-financing check failed (EDGAR search unavailable)");

    // ---- Shares: split-aware dilution ----
    const ser = sharesSeries(facts);
    let dilutionYoY = null, reverseSplit = false, sharesLatest = null;
    if (ser.length >= 2) {
      const last = ser[ser.length - 1]; sharesLatest = last.val;
      let splitIdx = 0;
      for (let i = 1; i < ser.length; i++) {
        const ratio = ser[i - 1].val > 0 ? ser[i].val / ser[i - 1].val : 1;
        if (ratio < 0.6 && ratio > 0) { splitIdx = i; if (daysAgo(ser[i].end) <= 400) reverseSplit = true; }
      }
      const seg = ser.slice(splitIdx);
      if (seg.length >= 2) {
        const segLast = seg[seg.length - 1];
        const cut = Date.parse(segLast.end) - 300 * 86400000;
        let prior = null; for (let i = seg.length - 2; i >= 0; i--) { if (Date.parse(seg[i].end) <= cut) { prior = seg[i]; break; } }
        if (!prior && Date.parse(seg[0].end) < Date.parse(segLast.end) - 150 * 86400000) prior = seg[0];
        if (prior && prior.val > 0) dilutionYoY = +(((segLast.val - prior.val) / prior.val) * 100).toFixed(1);
      }
    }

    // ---- Financials: runway with staleness guard ----
    const cashF = concept(facts, ["us-gaap", "ifrs-full"], ["CashAndCashEquivalentsAtCarryingValue", "CashAndCashEquivalents", "Cash"], "i");
    const ocfF = concept(facts, ["us-gaap", "ifrs-full"], ["NetCashProvidedByUsedInOperatingActivities", "CashFlowsFromUsedInOperatingActivities"], "d");
    const revF = concept(facts, ["us-gaap", "ifrs-full"], ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "Revenue", "InterestAndDividendIncomeOperating", "PremiumsEarnedNet", "RealEstateRevenueNet"], "d");
    const staleFinancials = !!(cashF && daysAgo(cashF.end) > STALE_DAYS);
    const cash = cashF && !staleFinancials ? cashF.v : null;
    const cashUnit = cashF ? cashF.unit : null;
    if (!facts.facts) dataGaps.push("SEC financials unavailable (companyfacts fetch failed)");
    const ocf = ocfF && daysAgo(ocfF.end) <= STALE_DAYS ? ocfF.v : null;
    let runway = null;
    if (cash != null && ocf != null && ocf < 0) runway = +((cash / (Math.abs(ocf) / 12))).toFixed(1);
    const sic = parseInt(sub.sic, 10) || 0;
    const financialSector = sic >= 6000 && sic <= 6799;
    const preRevenue = !financialSector && (!revF || revF.v == null || revF.v < 1000000);

    // ---- Filing events ----
    const fl = scanFilings(sub);
    const shelf = hasShelf(sub);
    const goingConcern = !gc.error && gc.hit ? gc.date : null;
    const toxicFin = !toxic.error && toxic.hit ? toxic.date : null;
    // Classify the latest 5.02 before letting it score (one extra SEC fetch).
    const officer502 = (fl.officerChangeLast && daysAgo(fl.officerChangeLast) <= 400)
      ? await classify502(parseInt(cik10, 10), fl.officerChangeAcc, fl.officerChangeDoc)
      : null;
    // Pre-deal blank-check SPACs (SIC 6770) score high on "small and ignored"
    // but never buy IR — the lead moment is the de-SPAC, not before.
    const isSpac = sic === 6770;

    // ---- Newly public ----
    const firstFiled = firstFilingDate(sub);
    let publicDays = firstFiled ? daysAgo(firstFiled) : null;
    if (hintIpoYear) { const ipoDays = daysAgo(hintIpoYear + "-06-30"); if (publicDays == null || ipoDays < publicDays) publicDays = ipoDays; }

    // ---- Market context (NASDAQ, best-effort) ----
    let analysts = null;
    if (anR && anR.data) { const bn = anR.data.brokerNames; if (Array.isArray(bn) && bn.length) analysts = bn.length; else { const m = String(anR.data.ratingsSummary || "").match(/based on (\d+) analyst/i); analysts = m ? +m[1] : 0; } }
    // data:null means EITHER "no coverage" or "symbol unknown to NASDAQ" —
    // only trust it as zero when the summary endpoint proves the symbol exists.
    else if (anR && sumR && sumR.data) analysts = 0;
    let instPct = null;
    if (instR && instR.data && instR.data.ownershipSummary) instPct = numf((instR.data.ownershipSummary.SharesOutstandingPCT || {}).value);
    let avgVol = null, price = hintPrice;
    const sd = (sumR && sumR.data && sumR.data.summaryData) || {};
    for (const k in sd) { const label = String((sd[k] || {}).label || k).toLowerCase(); if (label.includes("average volume")) avgVol = numf((sd[k] || {}).value); if (price == null && (label.includes("previous close") || label.includes("last sale"))) price = numf((sd[k] || {}).value); }
    if (price == null && infoR && infoR.data && infoR.data.primaryData) price = numf(infoR.data.primaryData.lastSalePrice);
    const advDollars = avgVol != null && price != null ? Math.round(avgVol * price) : null;
    if (analysts == null) dataGaps.push("analyst coverage unavailable");
    if (instPct == null) dataGaps.push("institutional ownership unavailable");
    if (advDollars == null) dataGaps.push("dollar-volume unavailable");

    // ---- NEED = VISIBILITY theme (cap 40) + TRIGGER theme (cap 60) ----
    // Coverage/institutional/volume/media/newly-public all measure one latent
    // "small and ignored" factor that is static for years; uncapped it was 48
    // points and drowned out fresh triggers. Triggers now decay with age so
    // "deficiency last Tuesday" outranks "obscure since 2022".
    const matched = [];
    let vis = 0, trig = 0;
    const V = (pts, label) => { vis += pts; matched.push(label + " (+" + pts + ")"); };
    const decayed = (base, dateStr, horizon) => { if (!dateStr) return 0; const f = 1 - daysAgo(dateStr) / horizon; return f > 0 ? Math.round(base * f * 10) / 10 : 0; };
    const T = (base, dateStr, horizon, label) => { const p = decayed(base, dateStr, horizon); if (p >= 0.5) { trig += p; matched.push(label + " (+" + Math.round(p) + ")"); } };

    if (analysts === 0) V(14, "Zero sell-side coverage");
    else if (analysts != null && analysts <= 2) V(8, "Thin coverage (" + analysts + " analysts)");
    if (instPct != null && instPct < 10) V(9, "Institutional ownership <10% (" + instPct + "%)");
    else if (instPct != null && instPct < 25) V(5, "Institutional ownership <25% (" + instPct + "%)");
    if (advDollars != null && advDollars < 250000) V(8, "Dollar volume <$250K/day ($" + Math.round(advDollars / 1000) + "K)");
    else if (advDollars != null && advDollars < 1000000) V(4, "Dollar volume <$1M/day");
    if (!media.error && media.real90 === 0) V(6, "No earned media coverage in 90d");
    else if (!media.error && media.real90 <= 2) V(3, "Thin media coverage (" + media.real90 + " earned stories/90d)");
    if (publicDays != null && publicDays <= 540) V(12, "Newly public (~" + Math.round(publicDays / 30) + " mo)");
    else if (publicDays != null && publicDays <= 1100) V(6, "Public <3 years");
    vis = Math.min(40, vis);

    T(12, fl.deficiency, 180, "Listing deficiency 8-K 3.01 (" + fl.deficiency + ")"); // decays along its 180-day clock
    if (officer502 === "cxo-hire") T(10, fl.officerChangeLast, 365, "New CEO/CFO appointed (8-K 5.02 " + fl.officerChangeLast + ")");
    else if (officer502 === "cxo-exit") T(7, fl.officerChangeLast, 365, "CEO/CFO departure (8-K 5.02 " + fl.officerChangeLast + ") — successor incoming");
    else if (officer502 === "unknown") T(3, fl.officerChangeLast, 365, "Officer 8-K 5.02 (unclassified)");
    // director-only 5.02s score nothing — measured 71% of all 5.02s.
    T(8, fl.regLast, 550, "Live registration S-1/S-3 (" + (fl.regLast || "") + ")");
    if (fl.takedownMonths.size >= 3) T(4, fl.takedownLast, 365, "Serial ATM/424B5 takedowns (" + fl.takedownMonths.size + " months)");
    if (fl.lateFilings >= 1) T(5, fl.lateLast, 365, "Late filing NT (" + fl.lateFilings + "x)");
    T(3, fl.auditorChange, 365, "Auditor change 8-K 4.01");
    T(3, fl.restatement, 365, "Restatement 8-K 4.02");
    if (reverseSplit) { trig += 4; matched.push("Reverse split — uplist/compliance prep (+4)"); }
    if (fl.officerChange >= 5) { trig += 3; matched.push("Leadership churn (" + fl.officerChange + " 5.02s/24mo) (+3)"); }
    if (goingConcern && shelf) T(4, goingConcern, 520, "Going concern + live shelf — must build demand");
    if (fl.effectLast) T(6, fl.effectLast, 180, "Registration declared effective (EFFECT " + fl.effectLast + ")");
    trig = Math.min(60, trig);

    // Interaction terms (evidence-backed pairs; each gated on both parts):
    let inter = 0;
    const I = (pts, label) => { inter += pts; matched.push(label + " (+" + pts + ")"); };
    if (fl.deficiency && daysAgo(fl.deficiency) <= 270 && cash != null && cashUnit === "USD" && cash >= 5e6)
      I(8, "Deficiency + $" + (cash / 1e6).toFixed(0) + "M cash — can afford the cure");
    if (analysts === 0 && revF && revF.v != null && revF.unit === "USD" && revF.v >= 10e6)
      I(8, "Zero coverage + real revenue ($" + (revF.v / 1e6).toFixed(0) + "M) — coverable story");
    if (fl.raiseClosed270 && !media.error && media.real90 === 0)
      I(6, "Raise closed + zero earned media — money and silence");
    const babyShelf = !!(publicFloat != null && publicFloat < 75e6 && shelf);
    if (babyShelf)
      I(8, "Baby shelf: float $" + (publicFloat / 1e6).toFixed(0) + "M <$75M + live S-3 — cap growth raises legal raise capacity");

    let need = Math.min(100, Math.round(vis + trig + inter));

    // ---- TIMING (0.6–1.25): receptivity kernels, combined family-wise ----
    // Points measure HOW MUCH happened; timing measures WHETHER THE BUYING
    // WINDOW IS OPEN NOW. Kernels ramp up (a day-old CFO is onboarding, not
    // buying), plateau through the receptive window, then decay. Correlated
    // triggers combine by MAX within a family (one financing event = one
    // window); families combine noisy-or; floor 0.6 keeps chronic-need
    // companies visible.
    const dsince = (d) => (d ? daysAgo(d) : null);
    const kRaise = (t) => (t == null ? 0 : t < 7 ? 0.5 : t <= 90 ? 1 : Math.pow(2, -(t - 90) / 90));
    const kOfficer = (t, kind) => {
      if (t == null || !kind || kind === "director-only") return 0;
      const base = t < 30 ? t / 30 : t <= 120 ? 1 : Math.pow(2, -(t - 120) / 60);
      return kind === "cxo-exit" ? base * 0.7 : kind === "unknown" ? base * 0.4 : base;
    };
    const kDeficiency = (t) => {
      if (t == null) return 0;
      const deadline = reverseSplit ? 360 : 180; // second 180d window usually needs the split done
      if (t > deadline) return 0;
      return t <= 60 ? 1 : 1 - 0.75 * ((t - 60) / (deadline - 60)); // countdown, not decay
    };
    const kDebut = (t) => (t == null ? 0 : t < 30 ? 0.4 : t <= 180 ? 1 : Math.pow(2, -(t - 180) / 180));
    const kPlateau = (t, plateau, half) => (t == null ? 0 : t <= plateau ? 1 : Math.pow(2, -(t - plateau) / half));
    const famFinancing = Math.max(
      kRaise(dsince(fl.raiseClosed270)),
      kPlateau(dsince(fl.regLast), 180, 120),
      kPlateau(dsince(fl.effectLast), 45, 45), // EFFECT: can legally raise NOW
      0.8 * kPlateau(dsince(fl.takedownLast), 90, 90),
      goingConcern && shelf ? 0.7 * kPlateau(dsince(goingConcern), 180, 180) : 0
    );
    const famGovernance = kOfficer(dsince(fl.officerChangeLast), officer502);
    const famCompliance = Math.max(
      kDeficiency(dsince(fl.deficiency)),
      0.6 * kPlateau(dsince(fl.lateLast), 90, 90),
      0.5 * kPlateau(dsince(fl.auditorChange), 90, 90),
      0.5 * kPlateau(dsince(fl.restatement), 90, 90)
    );
    const famDebut = kDebut(publicDays);
    const windowOpen = 1 - (1 - famFinancing) * (1 - famGovernance) * (1 - famCompliance) * (1 - famDebut);
    const timing = +(0.6 + 0.65 * windowOpen).toFixed(2);

    // ---- ABILITY (0.3-1.25 multiplier) ----
    let ability; const abilityNotes = [];
    if (cash == null) { ability = 0.9; abilityNotes.push("cash unknown"); }
    // Non-USD reporters: runway (same-currency ratio) stays valid, but the
    // USD dollar thresholds below would misread CNY/JPY/ILS balances.
    else if (cashUnit && cashUnit !== "USD") { ability = 0.9; abilityNotes.push("non-USD reporter (" + cashUnit + " " + (cash / 1e6).toFixed(1) + "M cash — unconverted)"); }
    else if (cash >= 20e6) { ability = 1.1; abilityNotes.push("cash $" + (cash / 1e6).toFixed(0) + "M"); }
    else if (cash >= 5e6) { ability = 1.0; abilityNotes.push("cash $" + (cash / 1e6).toFixed(1) + "M"); }
    else if (cash >= 2e6) { ability = 0.8; abilityNotes.push("cash only $" + (cash / 1e6).toFixed(1) + "M"); }
    else { ability = 0.5; abilityNotes.push("cash <$2M"); }
    // Ordering matters: a raise AFTER the last balance-sheet date means the
    // cash tier is stale-low (floor it, full boost); a raise BEFORE it is
    // already inside the cash number (tiny boost only, no double count).
    const raiseAfterBS = !!(fl.raiseClosed270 && cashF && fl.raiseClosed270 > cashF.end);
    if (raiseAfterBS) { ability = Math.max(ability, 1.0) + 0.15; abilityNotes.push("raise closed " + fl.raiseClosed270 + " after last balance sheet — cash tier floored"); }
    else if (fl.raiseClosed270) { ability += 0.05; abilityNotes.push("raise closed " + fl.raiseClosed270 + " (already reflected in cash)"); }
    if (shelf) { ability += 0.05; abilityNotes.push("live shelf (" + shelf + ")"); }
    if (runway != null && runway < 6 && !fl.raiseClosed270 && !shelf) { ability *= 0.55; abilityNotes.push("runway <6mo with no financing path"); }
    if (goingConcern && !fl.raiseClosed270 && !shelf) { ability *= 0.7; abilityNotes.push("going concern with no financing path"); }
    ability = Math.max(0.3, Math.min(1.25, +ability.toFixed(2)));

    // ---- CAUTIONS (flags, not fit) ----
    const cautions = [];
    if (goingConcern) cautions.push("Going-concern doubt (" + goingConcern + ")");
    if (toxicFin) cautions.push("Variable-conversion (toxic) financing language (" + toxicFin + ")");
    if (dilutionYoY != null && dilutionYoY >= 100) cautions.push("Dilution ≥100% YoY (" + dilutionYoY + "%)");
    if (runway != null && runway < 6) cautions.push("Runway <6mo (" + runway + ")");
    if (fl.lateFilings >= 2) cautions.push("Serial late filer (" + fl.lateFilings + " NTs)");
    if (price != null && price < 1) cautions.push("Sub-$1 stock ($" + price + ")");
    if (staleFinancials) cautions.push("Financials stale >15mo — delinquent or dark");
    if (preRevenue && (cash == null || cash < 2e6)) cautions.push("Pre-revenue with minimal cash — shell risk");
    if (media.promoHit) cautions.push("Paid-promotion footprint (" + media.promoHit + ") — check §17(b) history before pitching");
    if (fl.resale424B3) cautions.push("Resale registration 424B3 live (" + fl.resale424B3 + ") — dilution overhang, not company proceeds");
    if (fl.form25) cautions.push("Form 25 delisting notice (" + fl.form25 + ")" + (price != null ? " — common still shows a live price; likely a warrant/class delisting, verify which security" : " — verify which security class"));
    if (media.error) dataGaps.push("media-visibility check unavailable");

    // ---- Hard disqualifiers ----
    let score, tier;
    if (fl.bankruptcy) { score = 0; tier = "Avoid"; cautions.unshift("Bankruptcy 8-K 1.03 (" + fl.bankruptcy + ")"); }
    else if (fl.dereg) { score = 0; tier = "Avoid"; cautions.unshift("Class deregistration Form 15 (" + fl.dereg + ") — going dark"); }
    else if (isSpac) { score = 0; tier = "Avoid"; cautions.unshift("Blank-check SPAC (SIC 6770) — pre-deal SPACs don't buy IR; watch for the de-SPAC super 8-K (items 2.01+5.06)"); }
    else {
      score = Math.min(100, Math.round(need * ability * timing));
      tier = score >= 60 ? "Hot" : score >= 40 ? "Warm" : score >= 22 ? "Watch" : "Low";
    }

    res.setHeader("Cache-Control", partial ? "no-store" : "s-maxage=3600, stale-while-revalidate=21600");
    return res.status(200).json({
      ticker, cik: cik10, score, tier, need, needVisibility: vis, needTriggers: +trig.toFixed(1), needInteractions: inter,
      ability, abilityNotes,
      timing, timingWindows: { financing: +famFinancing.toFixed(2), governance: +famGovernance.toFixed(2), compliance: +famCompliance.toFixed(2), marketDebut: +famDebut.toFixed(2) },
      matched, cautions,
      partial, dataGaps,
      signals: {
        analysts, institutionalPct: instPct, advDollars, avgVolume: avgVol, price,
        publicSinceDays: publicDays != null ? Math.round(publicDays) : null, firstFiled: firstFiled || null,
        goingConcern, toxicFinancing: toxicFin,
        runwayMonths: runway, cash, preRevenue, staleFinancials,
        registrations18mo: fl.regCount18, lastRegistration: fl.regLast || null,
        takedownMonths12mo: fl.takedownMonths.size, raiseClosed270d: fl.raiseClosed270 || null,
        shelfS3: shelf || null, effectNotice: fl.effectLast || null,
        publicFloat, babyShelf,
        dilutionYoYpct: dilutionYoY, reverseSplit, sharesOutstanding: sharesLatest,
        deficiency8K301: fl.deficiency || null, restatement8K402: fl.restatement || null,
        auditorChange8K401: fl.auditorChange || null,
        officerChanges24mo: fl.officerChange, lastOfficerChange: fl.officerChangeLast || null,
        officer502Class: officer502,
        resale424B3: fl.resale424B3 || null, form25: fl.form25 || null,
        lateFilings24mo: fl.lateFilings, bankruptcy8K103: fl.bankruptcy || null,
        deregistration: fl.dereg || null, isSpac,
        mediaReal90d: media.error ? null : media.real90,
        mediaPromo: media.promoHit || null,
      },
      sources: { fullTextSearch: "https://efts.sec.gov/LATEST/search-index", filings: "https://data.sec.gov/submissions/CIK" + cik10 + ".json", xbrl: "https://data.sec.gov/api/xbrl/companyfacts/CIK" + cik10 + ".json", market: "api.nasdaq.com analyst/institutional/summary" },
    });
  } catch (e) { return res.status(502).json({ error: "signals failed", detail: String((e && e.message) || e) }); }
};
