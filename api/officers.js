// Vercel serverless function: GET /api/officers?ticker=XYZ
// CEO/CFO and other officer names from SEC Form 3/4/5 ownership XML — the
// only free, structured source of officer names. Also surfaces how recently
// an officer changed (8-K Item 5.02), the classic "new CFO in seat" window.
const SEC_H = { "User-Agent": "MarketCapScreener/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")", "Accept": "application/json" };
let TMAP = null;
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
async function jget(url, ms) { const r = await fetchT(url, { headers: SEC_H }, ms); if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; } return r.json(); }
async function tmap() { if (TMAP) return TMAP; const d = await jget("https://www.sec.gov/files/company_tickers.json", 12000); const m = {}; for (const k in d) { const t = (d[k].ticker || "").toUpperCase(); if (t) m[t] = d[k].cik_str; } TMAP = m; return m; }
const norm = (s) => (s || "").toUpperCase().trim().replace(/[\/.]/g, "-");

function tag(xml, name) { const m = xml.match(new RegExp("<" + name + ">\\s*(?:<value>)?([^<]*)", "i")); return m ? m[1].trim() : ""; }
// EDGAR reportingOwner names are "LAST First Middle" (comma optional);
// render "First Middle Last". Entity holders (funds/LLCs) keep their name.
const ENTITY = /\b(l\.?l\.?c\.?|l\.?p\.?|inc\.?|corp\.?|corporation|ltd\.?|plc|holdings?|company|group|partners?|capital|management|advis[oe]rs?|associates|trust|fund|ventures?|gmbh|s\.?a\.?)\b/i;
function displayName(raw) {
  const s = (raw || "").trim();
  if (!s) return "";
  if (ENTITY.test(s)) return s;
  if (s.includes(",")) { const [last, rest] = s.split(",", 2); return (rest.trim() + " " + last.trim()).replace(/\s+/g, " ").trim(); }
  const parts = s.split(/\s+/);
  if (parts.length >= 2) return parts.slice(1).join(" ") + " " + parts[0];
  return s;
}
function roleOf(title) {
  const t = (title || "").toLowerCase();
  if (/chief executive|(^|[^a-z])ceo([^a-z]|$)/.test(t)) return "CEO";
  if (/chief financial|(^|[^a-z])cfo([^a-z]|$)/.test(t)) return "CFO";
  if (/chief operating|(^|[^a-z])coo([^a-z]|$)/.test(t)) return "COO";
  if (/president/.test(t)) return "President";
  return "";
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ticker = norm((req.query || {}).ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const cik = (await tmap())[ticker];
    if (!cik) return res.status(404).json({ error: "ticker not found: " + ticker });
    const cik10 = String(cik).padStart(10, "0");
    const sub = await jget("https://data.sec.gov/submissions/CIK" + cik10 + ".json", 9000);
    const rec = ((sub.filings || {}).recent) || {};
    const forms = rec.form || [], dates = rec.filingDate || [], accs = rec.accessionNumber || [], docs = rec.primaryDocument || [], items = rec.items || [];
    // Latest 8-K 5.02 = officer/director change event (appointment or exit).
    let officerChange8K = "";
    for (let i = 0; i < forms.length; i++) { if (forms[i] === "8-K" && (items[i] || "").includes("5.02")) { officerChange8K = dates[i]; break; } }
    // Walk newest-first Form 3/4/5 filings; collect unique officers.
    const targets = [];
    for (let i = 0; i < forms.length && targets.length < 8; i++) {
      if (/^[345](\/A)?$/.test(forms[i] || "")) targets.push(i);
    }
    const byName = {};
    const deadline = Date.now() + 45000; // stay inside the 60s maxDuration
    for (const i of targets) {
      if (Object.keys(byName).length >= 8 || Date.now() > deadline) break;
      const acc = (accs[i] || "").replace(/-/g, "");
      const doc = (docs[i] || "").split("/").pop(); // strip xslF345X0N/ stylesheet prefix
      if (!acc || !doc || !/\.xml$/i.test(doc)) continue;
      try {
        const r = await fetchT("https://www.sec.gov/Archives/edgar/data/" + parseInt(cik10, 10) + "/" + acc + "/" + doc, { headers: { "User-Agent": SEC_H["User-Agent"] } }, 8000);
        if (!r.ok) continue;
        const xml = await r.text();
        const isOfficer = tag(xml, "isOfficer");
        const isDirector = tag(xml, "isDirector");
        // Skip pure 10%-owner entities (funds/LLCs) — not people to call.
        if (!(isOfficer === "1" || /true/i.test(isOfficer) || isDirector === "1" || /true/i.test(isDirector))) continue;
        const name = displayName(tag(xml, "rptOwnerName"));
        if (!name || byName[name]) continue;
        const title = tag(xml, "officerTitle");
        byName[name] = {
          name, title: title || (isDirector === "1" || /true/i.test(isDirector) ? "Director" : ""),
          role: roleOf(title),
          officer: isOfficer === "1" || /true/i.test(isOfficer),
          asOf: dates[i] || "", form: forms[i],
          linkedin: "https://www.google.com/search?q=" + encodeURIComponent('site:linkedin.com/in "' + name + '" "' + (sub.name || "") + '"'),
        };
      } catch (e) { /* skip unreadable filing */ }
      await new Promise((s) => setTimeout(s, 120)); // SEC fair-access spacing
    }
    const people = Object.values(byName);
    people.sort((a, b) => (b.officer - a.officer) || ((b.role ? 1 : 0) - (a.role ? 1 : 0)));
    const pick = (role) => { const p = people.find((x) => x.role === role); return p ? p.name : null; };
    res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate=172800");
    return res.status(200).json({
      ticker, cik: cik10, company: sub.name || "",
      ceo: pick("CEO"), cfo: pick("CFO"),
      people, officerChange8K: officerChange8K || null,
      note: "Names from Form 3/4/5 ownership XML (insiders who traded recently). Companies with no recent insider filings return few or no names — check the DEF 14A proxy in that case.",
      source: "SEC Forms 3/4/5",
    });
  } catch (e) { return res.status(502).json({ error: "officers failed", detail: String((e && e.message) || e) }); }
};
