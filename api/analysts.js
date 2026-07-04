// Vercel serverless function: GET /api/analysts?ticker=XYZ
// Sell-side analyst coverage from NASDAQ: how many analysts cover the name
// and which brokers. Zero coverage is the single most universal IR pitch
// (~45% of small caps have none) — this powers the coverage-gap column.
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 10000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
const NH = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" };
const norm = (s) => (s || "").toUpperCase().trim().replace(/[.\/]/g, "-");
// api.nasdaq.com wants dot class-share form (BF.B), not the SEC dash form.
const nasdaqSym = (s) => s.replace(/-/g, ".");

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ticker = norm((req.query || {}).ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const T = nasdaqSym(ticker);
    const [ratR, tgtR] = await Promise.all([
      fetchT("https://api.nasdaq.com/api/analyst/" + T + "/ratings", { headers: NH }, 10000).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetchT("https://api.nasdaq.com/api/analyst/" + T + "/targetprice", { headers: NH }, 10000).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    const rd = (ratR || {}).data || null;
    // "Symbol not exists" = NASDAQ doesn't know the ticker (OTC/renamed) —
    // that is a data gap (null), NOT confirmed zero coverage.
    const notExists = /not exist|not found/i.test(JSON.stringify(((ratR || {}).status || {}).bCodeMessage || ""));
    // "Based on 5 analysts offering..." — brokerNames is the ground truth when present.
    let count = null;
    if (rd) {
      if (Array.isArray(rd.brokerNames) && rd.brokerNames.length) count = rd.brokerNames.length;
      else { const m = String(rd.ratingsSummary || "").match(/based on (\d+) analyst/i); if (m) count = +m[1]; }
      if (count == null && rd.ratingsSummary === null && !rd.meanRatingType) count = 0;
    } else if (ratR && !notExists) count = 0; // known symbol, no analyst data = uncovered
    const td = ((tgtR || {}).data || {}).consensusOverview || {};
    res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=172800");
    return res.status(200).json({
      ticker, analystCount: count,
      covered: count == null ? null : count > 0,
      meanRating: (rd && rd.meanRatingType) || null,
      brokers: (rd && rd.brokerNames) || [],
      priceTarget: td.priceTarget != null ? td.priceTarget : null,
      source: "nasdaq analyst pages",
    });
  } catch (e) { return res.status(502).json({ error: "analysts failed", detail: String((e && e.message) || e) }); }
};
