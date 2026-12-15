// Vercel serverless function: GET /api/comp?ticker=XYZ
// Best-effort executive compensation from the latest DEF 14A proxy (Summary
// Compensation Table). Always returns a link to the proxy; parsing is heuristic.
const SEC_H = { "User-Agent": "MarketCapScreener/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")", "Accept": "application/json" };
let TMAP = null;
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 15000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }
async function jget(url, ms) { const r = await fetchT(url, { headers: SEC_H }, ms); if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; } return r.json(); }
async function tmap() { if (TMAP) return TMAP; const d = await jget("https://www.sec.gov/files/company_tickers.json", 12000); const m = {}; for (const k in d) { const t = (d[k].ticker || "").toUpperCase(); if (t) m[t] = d[k].cik_str; } TMAP = m; return m; }
const norm = (s) => (s || "").toUpperCase().trim().replace(/[\/.]/g, "-");
function decode(s) { return s.replace(/&nbsp;|&#160;|&#xa0;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&#(\d+);/g, (m, n) => { try { return String.fromCharCode(+n); } catch (e) { return " "; } }); }
function htmlToText(html) { let t = html.slice(0, 3000000); t = t.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " "); t = t.replace(/<\/(p|div|tr|td|th|li|h[1-6]|table|br)[^>]*>/gi, "\n").replace(/<br[^>]*>/gi, "\n"); t = t.replace(/<[^>]+>/g, " "); t = decode(t); t = t.replace(/[ \t ]+/g, " ").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n"); return t.trim(); }

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const ticker = norm((req.query || {}).ticker);
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const cik = (await tmap())[ticker];
    if (!cik) return res.status(404).json({ error: "ticker not found: " + ticker });
    const cik10 = String(cik).padStart(10, "0");
    const sub = await jget("https://data.sec.gov/submissions/CIK" + cik10 + ".json", 10000);
    const rec = ((sub.filings || {}).recent) || {};
    const forms = rec.form || [], dates = rec.filingDate || [], accs = rec.accessionNumber || [], docs = rec.primaryDocument || [];
    let url = "", date = "";
    for (let i = 0; i < forms.length; i++) { const f = (forms[i] || "").toUpperCase(); if (f === "DEF 14A" || f === "DEFR14A" || f === "DEF14A") { const acc = (accs[i] || "").replace(/-/g, ""); url = "https://www.sec.gov/Archives/edgar/data/" + parseInt(cik10, 10) + "/" + acc + "/" + (docs[i] || ""); date = dates[i] || ""; break; } }
    if (!url) return res.status(404).json({ error: "no DEF 14A proxy on file", ticker });
    const r = await fetchT(url, { headers: { "User-Agent": SEC_H["User-Agent"] } }, 20000);
    if (!r.ok) return res.status(502).json({ error: "could not fetch proxy", status: r.status, proxyUrl: url });
    const text = htmlToText(await r.text());
    // Proxies mention the SCT in the table of contents first; pick the
    // occurrence actually followed by table content, else the LAST one.
    let idx = -1;
    { const re = /summary\s+compensation\s+table/gi; let m; const all = [];
      while ((m = re.exec(text))) all.push(m.index);
      for (const i of all) { const ahead = text.slice(i, i + 2500); if (/name\s+and\s+principal\s+position/i.test(ahead) || /salary/i.test(ahead) && /bonus|stock awards|total/i.test(ahead)) { idx = i; break; } }
      if (idx < 0 && all.length) idx = all[all.length - 1];
    }
    let excerpt = "", parsed = [];
    if (idx >= 0) {
      excerpt = text.slice(idx, idx + 5000);
      const lines = excerpt.split("\n").map((s) => s.trim()).filter(Boolean);
      const bad = /(table|total|year|stock|option|award|salary|bonus|plan|compensation|incentive|named|executive|principal|chief|officer|director|president|secretary|treasurer|all other|fiscal|name and|position|nonqualified|deferred|approximately|committee|grant|fair value|peer|versus|performance|units)/i;
      const nameRe = /^[A-Z][a-zA-Z.\-']+(?:\s+[A-Z][a-zA-Z.\-']+){1,3}$/;
      const corp = /\b(l\.?\s?p\.?|inc|corp|corporation|llc|ltd|plc|holdings?|company|co|group|partners|capital|management|advisors?|associates|trust|fund|bancorp|technologies|therapeutics|pharmaceuticals?|biosciences?|systems|solutions|laboratories|industries|international|ventures|securities)\b/i;
      const titleRe = /\b(chief|ceo|cfo|coo|cto|president|officer|director|chairman|founder|general counsel|secretary|treasurer|vp|vice president)\b/i;
      const seen = {};
      for (let i = 0; i < lines.length && parsed.length < 10; i++) {
        if (!nameRe.test(lines[i]) || bad.test(lines[i]) || corp.test(lines[i])) continue;
        const name = lines[i]; const amts = [];
        // Only accept a name if an executive-title keyword appears nearby —
        // kills "Peer Group"-style false names.
        let titled = false;
        for (let j = i + 1; j < Math.min(lines.length, i + 9); j++) {
          if (nameRe.test(lines[j]) && !bad.test(lines[j]) && !corp.test(lines[j])) break;
          if (titleRe.test(lines[j])) titled = true;
          (lines[j].match(/[0-9]{1,3}(?:,[0-9]{3}){1,3}/g) || []).forEach((s) => { const a = +s.replace(/,/g, ""); if (a >= 10000) amts.push(a); });
        }
        if (titled && amts.length && !seen[name]) { seen[name] = 1; parsed.push({ name, amount: Math.max.apply(null, amts) }); }
      }
    }
    res.setHeader("Cache-Control", "s-maxage=86400");
    return res.status(200).json({ ticker, proxyUrl: url, proxyDate: date, found: idx >= 0, parsed, excerpt: excerpt.slice(0, 4000) });
  } catch (e) { return res.status(502).json({ error: "comp failed", detail: String((e && e.message) || e) }); }
};
