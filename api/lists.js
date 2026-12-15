// Vercel serverless function: GET /api/lists?kind=deficient|ipos
// Consolidated market-wide list endpoint (Hobby plan allows max 12
// functions). vercel.json rewrites keep the original paths working:
//   /api/deficient -> /api/lists?kind=deficient  (NASDAQ noncompliant list)
//   /api/ipos      -> /api/lists?kind=ipos       (NASDAQ IPO calendar)
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
const NH = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" };
function usDate(s) { // "5/20/2026" -> "2026-05-20" for sorting
  const m = String(s || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? m[3] + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0") : "";
}

// ---- deficient: NASDAQ's official noncompliant-companies list. Every row is
// a CEO/CFO under exchange pressure with a notification date. ----
async function listing(kind) {
  const r = await fetchT("https://api.nasdaq.com/api/quote/list-type-extended/listing?queryString=" + kind, { headers: NH }, 12000);
  if (!r.ok) { const e = new Error("upstream HTTP " + r.status + " for " + kind); e.status = r.status; throw e; }
  return r.json();
}
async function deficient(req, res) {
  const [defR, susR] = await Promise.all([listing("deficient"), listing("suspended").catch(() => null)]);
  const rows = [];
  const dl = (((defR || {}).data || {}).noncomplaintCompanyList || {}).rows || [];
  for (const r of dl) {
    for (const c of r.companies || []) {
      rows.push({
        company: r.IssuerName || "", tickers: c.AffectedIssues || [],
        deficiency: c.Deficiency || "", market: c.Market || "",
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
}

// ---- ipos: priced deals (fresh IPOs that must stand up IR), upcoming, and
// freshly filed S-1s (the 9-12-months-early pipeline). ----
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
async function ipos(req, res) {
  const n = Math.min(6, Math.max(1, parseInt((req.query || {}).months, 10) || 3));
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
}

const SECH = { "User-Agent": "MarketCapScreener/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")", "Accept": "application/json" };
function humanCap(v) { if (v == null) return ""; if (v >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B"; if (v >= 1e6) return "$" + (v / 1e6).toFixed(1) + "M"; return "$" + Math.round(v).toLocaleString("en-US"); }
// Public float (dei:EntityPublicFloat) is the ONLY bulk, keyless dollar-size
// metric available for OTC names — NASDAQ doesn't quote them and Yahoo/Stooq
// block server batches. ~4,300 filers per frame; walk 6 quarters (the fat frame
// is a Q2 instant) so newer values win. Non-affiliate market value as of the
// last 10-K: a slightly-conservative, possibly-stale proxy for market cap.
let OTCFLOAT = null;
async function floatMap() {
  if (OTCFLOAT) return OTCFLOAT;
  const now = new Date(); const qs = [];
  for (let i = 1; i <= 6; i++) {
    const qn = Math.floor(now.getUTCMonth() / 3) + 1 - i;
    const y = now.getUTCFullYear() + Math.floor((qn - 1) / 4);
    const qq = ((qn - 1) % 4 + 4) % 4 + 1;
    qs.push("CY" + y + "Q" + qq + "I");
  }
  const m = {};
  for (const q of qs.reverse()) { // oldest first so newer quarters overwrite
    try {
      const r = await fetchT("https://data.sec.gov/api/xbrl/frames/dei/EntityPublicFloat/USD/" + q + ".json", { headers: SECH }, 9000);
      if (!r.ok) continue;
      const j = await r.json();
      for (const p of j.data || []) if (p.val != null) m[p.cik] = { val: p.val, end: p.end };
    } catch (e) { /* best effort */ }
  }
  OTCFLOAT = m; return m;
}
// ---- otc: SEC-reporting OTC universe, cap-banded by public float so the OTC
// tick filters by size exactly like NASDAQ/NYSE/AMEX. Non-reporting Pink/Grey
// shells never appear (they don't file with the SEC). With a min/max band set,
// only companies whose public float falls in-band are returned. ----
async function otc(req, res) {
  const q = req.query || {};
  const minM = parseFloat(q.min), maxM = parseFloat(q.max);
  const band = Number.isFinite(minM) && Number.isFinite(maxM);
  const min = (Number.isFinite(minM) ? minM : 0) * 1e6;
  const max = (Number.isFinite(maxM) ? maxM : Infinity) * 1e6;
  const [mapJ, floats] = await Promise.all([
    fetchT("https://www.sec.gov/files/company_tickers_exchange.json", { headers: SECH }, 12000).then((r) => { if (!r.ok) { const e = new Error("SEC exchange map HTTP " + r.status); e.status = r.status; throw e; } return r.json(); }),
    floatMap(),
  ]);
  const F = {}; (mapJ.fields || []).forEach((f, i) => { F[f] = i; });
  const rows = []; const seen = new Set();
  let excludedNoFloat = 0, excludedOutOfBand = 0, otcTotal = 0;
  for (const d of mapJ.data || []) {
    if (String(d[F.exchange] || "").toUpperCase() !== "OTC") continue;
    const sym = String(d[F.ticker] || "").trim().toUpperCase();
    if (!sym || seen.has(sym)) continue;
    const name = String(d[F.name] || "").trim();
    if (/\b(warrants?|rights?|units?)\b/i.test(name)) continue; // never IR leads
    seen.add(sym); otcTotal++;
    const fl = floats[d[F.cik]];
    const cap = fl ? fl.val : null;
    if (band) {
      if (cap == null) { excludedNoFloat++; continue; }
      if (cap < min || cap > max) { excludedOutOfBand++; continue; }
    }
    rows.push({
      Symbol: sym, Company: name, Exchange: "OTC", cik: d[F.cik],
      MarketCap: cap, MarketCap_Display: cap != null ? humanCap(cap) : "",
      CapSource: cap != null ? "public float" + (fl.end ? " (" + fl.end + ")" : "") : "",
      LastSale: "", Sector: "", Industry: "", Country: "", IPOYear: "",
      NasdaqURL: "https://www.otcmarkets.com/stock/" + encodeURIComponent(sym) + "/overview",
    });
  }
  rows.sort((a, b) => (b.MarketCap || -1) - (a.MarketCap || -1));
  res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=604800");
  return res.status(200).json({
    count: rows.length, exchange: "OTC", band, otcTotal,
    floatCoverage: Object.keys(floats).length, excludedNoFloat, excludedOutOfBand,
    rows,
    note: "OTC size = SEC-reported public float (non-affiliate market value, as of the last 10-K) — the only bulk keyless proxy for OTC market cap. Companies with no public float on file are omitted when a cap band is set.",
    source: "SEC exchange map + dei/EntityPublicFloat frames",
  });
}

const KINDS = { deficient, ipos, otc };

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const kind = String(((req.query || {}).kind) || "").toLowerCase();
  if (!KINDS[kind]) return res.status(400).json({ error: "pass ?kind=deficient|ipos|otc" });
  try { return await KINDS[kind](req, res); }
  catch (e) { return res.status(502).json({ error: kind + " failed", detail: String((e && e.message) || e) }); }
};
