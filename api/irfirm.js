// Vercel serverless function: GET /api/irfirm?ticker=XYZ
// Detects the company's incumbent IR firm (if any) from the press-release
// contact blocks it files as 8-K exhibits. Routes the pitch: no firm found =
// greenfield, known firm found = displacement (or skip if fresh engagement).
// Coverage note: only catches releases actually filed to EDGAR.
const SEC_H = { "User-Agent": "MarketCapScreener/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")", "Accept": "application/json" };
let TMAP = null;
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
async function jget(url, ms) { const r = await fetchT(url, { headers: SEC_H }, ms); if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; } return r.json(); }
async function tmap() { if (TMAP) return TMAP; const d = await jget("https://www.sec.gov/files/company_tickers.json", 12000); const m = {}; for (const k in d) { const t = (d[k].ticker || "").toUpperCase(); if (t) m[t] = d[k].cik_str; } TMAP = m; return m; }
const norm = (s) => (s || "").toUpperCase().trim().replace(/[\/.]/g, "-");

// Known micro/small-cap IR & financial-comms firms: display name, name
// patterns found in press-release contact blocks, and email domains.
const FIRMS = [
  ["Hayden IR", /hayden\s?ir/i, "haydenir.com"],
  ["RedChip", /redchip/i, "redchip.com"],
  ["MZ Group", /mz\s+(group|north america)|mzgroup/i, "mzgroup.us"],
  ["CORE IR", /core\s?ir\b/i, "coreir.com"],
  ["Crescendo Communications", /crescendo communications/i, "crescendo-ir.com"],
  ["Lytham Partners", /lytham partners/i, "lythampartners.com"],
  ["Gateway Group", /gateway (group|investor relations)/i, "gateway-grp.com"],
  ["KCSA Strategic Communications", /kcsa/i, "kcsa.com"],
  ["The Equity Group", /equity group inc/i, "equityny.com"],
  ["Three Part Advisors", /three part advisors/i, "threepa.com"],
  ["Alpha IR", /alpha ir/i, "alpha-ir.com"],
  ["ICR", /\bicr,?\s?(inc|llc)\b/i, "icrinc.com"],
  ["Alliance Advisors", /alliance advisors/i, "allianceadvisors.com"],
  ["Renmark Financial", /renmark/i, "renmarkfinancial.com"],
  ["Stonegate Capital", /stonegate capital/i, "stonegateinc.com"],
  ["Dave Gentry (RedChip)", /dave gentry/i, "redchip.com"],
  ["Lucosky Brookman IR", /lucosky/i, "lucbro.com"],
  ["IMS Investor Relations", /\bims investor relations/i, "imsinvestorrelations.com"],
  ["JTC Team", /jtc team/i, "jtcir.com"],
  ["TraDigital IR", /tradigital/i, "tradigitalir.com"],
  ["FNK IR", /fnk ir/i, "fnkir.com"],
  ["Skyline Corporate Communications", /skyline corporate/i, "skylineccg.com"],
  // Added 2026-07 after a review case (its incumbent IR firm was
  // missed) — plus the major life-sciences IR shops, since biotech dominates
  // the ICP. Name pattern is the primary matcher; domain is the @-fallback.
  ["Hanover International", /hanover international/i, "hanoverintlinc.com"],
  ["LifeSci Advisors", /lifesci\s?(advisors|communications|partners)/i, "lifesciadvisors.com"],
  ["Argot Partners", /argot partners/i, "argotpartners.com"],
  ["Burns McClellan", /burns[\s-]?mcclellan/i, "burnsmcclellan.com"],
  ["Rx Communications", /rx communications/i, "rxir.com"],
  ["Gilmartin Group", /gilmartin group/i, "gilmartinir.com"],
  ["Tiberend Strategic Advisors", /tiberend/i, "tiberend.com"],
  ["Russo Partners", /russo partners/i, "russopartners.com"],
  ["Vida Strategic Partners", /vida strategic partners/i, "vidasp.com"],
  ["Westwicke (ICR Healthcare)", /westwicke/i, "westwicke.com"],
  ["The Trout Group", /trout group/i, "troutgroup.com"],
  ["PCG Advisory", /pcg advisory/i, "pcgadvisory.com"],
  ["Genesis Select", /genesis select/i, "genesisselect.com"],
  ["The Blueshirt Group", /blueshirt/i, "blueshirtgroup.com"],
  ["Sharon Merrill Advisors", /sharon merrill/i, "investorrelations.com"],
  ["JCIR", /\bjcir\b/i, "jcir.com"],
  ["Del Mar Consulting Group", /del mar consulting/i, "delmarconsulting.com"],
  ["InvestorBrandNetwork (IBN)", /investor\s?brand\s?network/i, "investorbrandnetwork.com"],
];

async function ftsLatest(cik10, count) {
  // Company-scoped full-text search for press-release exhibits mentioning IR.
  // Retried + shape-validated: FTS intermittently 5xxs and even answers
  // HTTP 200 with an error body; a swallowed failure here would masquerade
  // as "no IR presence", which is a scored verdict.
  // 8-K AND 6-K: foreign private issuers furnish their press releases as
  // 6-Ks — an 8-K-only scan checked ZERO filings for FPIs and returned
  // "no-ir-presence" as an unverified default (3 of 9 review companies).
  const url = "https://efts.sec.gov/LATEST/search-index?q=%22investor+relations%22&forms=8-K,6-K&ciks=" + cik10;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetchT(url, { headers: SEC_H }, 10000);
      if (r.ok) {
        const j = await r.json().catch(() => null);
        if (j && j.hits && Array.isArray(j.hits.hits)) {
          const rows = j.hits.hits.map((h) => ({ id: h._id || "", date: ((h._source || {}).file_date) || "" })).filter((x) => x.id);
          rows.sort((a, b) => (a.date < b.date ? 1 : -1));
          return rows.slice(0, count);
        }
      } else if (r.status < 500 && r.status !== 429) break;
    } catch (e) { /* retry */ }
    await new Promise((s) => setTimeout(s, 600 * (attempt + 1)));
  }
  return null; // search unavailable — distinct from a genuine zero-hit result
}
function docUrl(cikNum, id) {
  const [acc, file] = id.split(":");
  if (!acc || !file) return "";
  return "https://www.sec.gov/Archives/edgar/data/" + cikNum + "/" + acc.replace(/-/g, "") + "/" + file;
}
function scan(text) {
  const found = [];
  for (const [name, re, domain] of FIRMS) {
    if (re.test(text) || text.toLowerCase().includes("@" + domain)) found.push({ firm: name, domain });
  }
  // Generic IR-contact email from the contact block.
  let email = "";
  const m = text.match(/investor\s+relations[\s\S]{0,400}?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/i) || text.match(/\bir@[\w-]+(?:\.[\w-]+)+/i);
  if (m) email = (m[1] || m[0]).toLowerCase();
  return { found, email };
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ticker = norm((req.query || {}).ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const cik = (await tmap())[ticker];
    if (!cik) return res.status(404).json({ error: "ticker not found: " + ticker });
    const cik10 = String(cik).padStart(10, "0");
    const hits = await ftsLatest(cik10, 3);
    if (hits === null) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ ticker, cik: cik10, verdict: "unknown", detectedFirm: null, contactEmail: null, evidence: [], checkedFilings: 0, note: "EDGAR full-text search unavailable — retry later; do not treat as greenfield", source: "EDGAR full-text search over 8-K press-release exhibits" });
    }
    let detected = null, contactEmail = "", evidence = [];
    for (const h of hits) {
      const url = docUrl(parseInt(cik10, 10), h.id);
      if (!url) continue;
      try {
        const r = await fetchT(url, { headers: { "User-Agent": SEC_H["User-Agent"] } }, 9000);
        if (!r.ok) continue;
        let text = (await r.text()).slice(0, 800000).replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/gi, " ");
        const { found, email } = scan(text);
        if (email && !contactEmail) contactEmail = email;
        for (const f of found) {
          if (!detected) detected = { firm: f.firm, domain: f.domain, lastSeen: h.date, sourceUrl: url };
          evidence.push({ firm: f.firm, date: h.date, url });
        }
      } catch (e) { /* skip */ }
      await new Promise((s) => setTimeout(s, 130));
    }
    // In-house vs agency heuristic when no known firm matched.
    let verdict;
    if (detected) {
      const ageDays = detected.lastSeen ? (Date.now() - Date.parse(detected.lastSeen)) / 86400000 : null;
      verdict = ageDays != null && ageDays > 540 ? "stale-agency" : "has-agency";
    } else if (hits.length === 0) verdict = "no-ir-presence";
    else verdict = "no-known-agency";
    res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=172800");
    return res.status(200).json({
      ticker, cik: cik10, verdict,
      detectedFirm: detected, contactEmail: contactEmail || null,
      evidence, checkedFilings: hits.length,
      verdictHelp: {
        "has-agency": "Known IR firm seen in recent filed releases — displacement pitch or skip if fresh",
        "stale-agency": "Known IR firm last seen >18mo ago — may have churned; strong re-pitch window",
        "no-known-agency": "Files releases with IR contact but no recognized agency — likely in-house or small shop; greenfield",
        "no-ir-presence": "No filed press releases mentioning investor relations — greenfield, weakest current IR effort",
      },
      source: "EDGAR full-text search over 8-K press-release exhibits",
    });
  } catch (e) { return res.status(502).json({ error: "irfirm failed", detail: String((e && e.message) || e) }); }
};
