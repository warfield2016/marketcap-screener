// Vercel serverless function: GET /api/tenk?ticker=XYZ
// Pulls the latest 10-K, isolates the "Item 1. Business" section, returns a
// cleaned text excerpt plus the filing URL. Best-effort extraction across the
// many 10-K HTML layouts; always returns a link to the full filing.

const SEC_H = { "User-Agent": "MarketCapScreener/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")", "Accept": "application/json" };
let TMAP = null;
const MAXFETCH = 3000000; // cap processing to first ~3MB of the doc
const MAXOUT = 16000;     // characters of business text to return

async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 15000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
async function jget(url) { const r = await fetchT(url, { headers: SEC_H }, 12000); if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; } return r.json(); }
async function tmap() { if (TMAP) return TMAP; const d = await jget("https://www.sec.gov/files/company_tickers.json"); const m = {}; for (const k in d) { const t = (d[k].ticker || "").toUpperCase(); if (t) m[t] = d[k].cik_str; } TMAP = m; return m; }
const norm = (s) => (s || "").toUpperCase().trim().replace(/[\/.]/g, "-");

function decode(s) {
  return s.replace(/&nbsp;|&#160;|&#xa0;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"').replace(/&#39;|&rsquo;|&#8217;|&#x2019;/gi, "'").replace(/&ldquo;|&rdquo;|&#8220;|&#8221;/gi, '"')
    .replace(/&mdash;|&#8212;/gi, ", ").replace(/&ndash;|&#8211;/gi, "-")
    .replace(/&#(\d+);/g, (m, n) => { try { return String.fromCharCode(+n); } catch (e) { return " "; } });
}
function htmlToText(html) {
  let t = html.slice(0, MAXFETCH);
  t = t.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ");
  t = t.replace(/<\/(p|div|tr|td|th|li|h[1-6]|table|br)[^>]*>/gi, "\n").replace(/<br[^>]*>/gi, "\n");
  t = t.replace(/<[^>]+>/g, " ");
  t = decode(t);
  t = t.replace(/[ \t ]+/g, " ").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n");
  return t.trim();
}
function extractBusiness(text, form) {
  let startRe, endRe;
  if (form === "20-F") { // foreign private issuer: Item 4 Information on the Company -> Item 5 MD&A
    startRe = /item\s*4\b[.\s—–\-:]*(information on the company|business overview)/gi;
    endRe = /item\s*5\b[.\s—–\-:]*operating\s+(and|&)\s+financial\s+review/gi;
  } else {
    startRe = /item\s*1\.?\s*[—–\-:]*\s*business\b/gi;
    endRe = /item\s*1a\.?\s*[—–\-:]*\s*risk\s*factors\b/gi;
  }
  const starts = []; let m;
  while ((m = startRe.exec(text))) starts.push(m.index);
  const ends = []; while ((m = endRe.exec(text))) ends.push(m.index);
  if (starts.length) {
    // Prefer a start/end pair with substantial text between (skips the table of contents).
    for (let i = starts.length - 1; i >= 0; i--) {
      const s = starts[i];
      const e = ends.find((x) => x > s + 400);
      if (e && e - s > 600) return { text: text.slice(s, e), found: true };
    }
    const s = starts[starts.length - 1];
    const e = ends.find((x) => x > s) || Math.min(text.length, s + MAXOUT);
    return { text: text.slice(s, e), found: true };
  }
  if (form === "20-F") { const bo = text.search(/business\s+overview/i); if (bo >= 0) return { text: text.slice(bo, bo + MAXOUT), found: true }; }
  return { text: text.slice(0, 4000), found: false };
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ticker = norm((req.query || {}).ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const cik = (await tmap())[ticker];
    if (!cik) return res.status(404).json({ error: "ticker not found: " + ticker });
    const cik10 = String(cik).padStart(10, "0");
    const sub = await jget("https://data.sec.gov/submissions/CIK" + cik10 + ".json");
    const rec = ((sub.filings || {}).recent) || {};
    const forms = rec.form || [], dates = rec.filingDate || [], accs = rec.accessionNumber || [], docs = rec.primaryDocument || [];
    let url = "", date = "", form = "10-K";
    for (let i = 0; i < forms.length; i++) {
      const f = (forms[i] || "").toUpperCase();
      if ((f.startsWith("10-K") || f.startsWith("20-F") || f.startsWith("40-F")) && !f.endsWith("/A")) {
        form = f.startsWith("20-F") ? "20-F" : f.startsWith("40-F") ? "40-F" : "10-K";
        const acc = (accs[i] || "").replace(/-/g, "");
        url = "https://www.sec.gov/Archives/edgar/data/" + parseInt(cik10, 10) + "/" + acc + "/" + (docs[i] || "");
        date = dates[i] || ""; break;
      }
    }
    if (!url) return res.status(404).json({ error: "no annual report (10-K/20-F/40-F) on file", ticker });
    const r = await fetchT(url, { headers: { "User-Agent": SEC_H["User-Agent"] } }, 30000);
    if (!r.ok) return res.status(502).json({ error: "could not fetch annual report", status: r.status, tenKUrl: url });
    const html = await r.text();
    const text = htmlToText(html);
    const ex = extractBusiness(text, form);
    let body = ex.text.replace(/\n{2,}/g, "\n\n").trim();
    const truncated = body.length > MAXOUT;
    if (truncated) body = body.slice(0, MAXOUT) + "…";
    let employees = null;
    // Prefer the isolated Item 1 text and require a first-person anchor so
    // "competitors with 10,000 employees" in risk factors doesn't match.
    const scopes = ex.found ? [ex.text, text] : [text];
    for (const scope of scopes) {
      const em = scope.match(/(?:we|the company|our company|[A-Z][\w.]* (?:had|has))[^.\n]{0,60}?(?:had|have|has|employ(?:ed|s)?)\s+(?:approximately|about|nearly|over|more than\s+)?\s*([0-9][0-9,]{0,6})\s+(?:full[- ]?time\s+|full[- ]?time\s+equivalent\s+|fte\s+)?(?:employees|team members|people|staff)/i);
      if (em) { const n = parseInt(em[1].replace(/,/g, ""), 10); if (n > 0 && n < 3000000) { const at = Math.max(0, em.index - 70); employees = { count: n, context: scope.slice(at, em.index + em[0].length + 25).replace(/\s+/g, " ").trim() }; break; } }
    }
    res.setHeader("Cache-Control", "s-maxage=86400");
    return res.status(200).json({ ticker, form, tenKUrl: url, tenKDate: date, isolated: ex.found, truncated, business: body, employees });
  } catch (e) {
    return res.status(502).json({ error: "tenk failed", detail: String((e && e.message) || e) });
  }
};
