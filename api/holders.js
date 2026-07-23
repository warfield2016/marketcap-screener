// Vercel serverless function: GET /api/holders?ticker=XYZ&price=1.23&domain=example.com
//
// Shareholder / beneficial-ownership intel for a company report:
//   1. INSIDERS — parsed from SEC Form 3/4/5 ownership XML (the only free,
//      structured source of share counts). Unlike /api/officers this KEEPS the
//      share counts, computes a dollar value, and INCLUDES 10%-owner entities
//      (funds/LLCs) — the large holders an IR pitch actually cares about.
//   2. OUTSIDE >5% HOLDERS — SC 13D / 13G filings where this company is the
//      subject, via the EDGAR browse-edgar Atom feed (best-effort; name + date
//      + link, percent parsed when the filing exposes it cheaply).
//
// For each *person* (not fund/LLC) we attach contact-research helpers: a
// LinkedIn people-search deep link, email-finder deep links (Hunter /
// RocketReach / Apollo / Google), and — if a company domain is supplied — a
// couple of UNVERIFIED corporate-email pattern guesses. We never return a
// "verified" email or phone: those require a paid data provider (see
// CONTACT_NOTE). This keeps the app keyless and honest.
const SEC_H = { "User-Agent": "MarketCapScreener/1.0 (contact@example.com)", "Accept": "application/json" };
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

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const q = req.query || {};
  const ticker = norm(q.ticker);
  const price = numOf(q.price);           // current market price (frontend passes CUR quote)
  const domain = (q.domain || "").trim(); // company website domain for email guesses
  if (!ticker) return res.status(400).json({ error: "pass ?ticker=SYMBOL" });
  try {
    const cik = (await tmap())[ticker];
    if (!cik) return res.status(404).json({ error: "ticker not found: " + ticker });
    const cik10 = String(cik).padStart(10, "0");
    const sub = await jget("https://data.sec.gov/submissions/CIK" + cik10 + ".json", 9000);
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
            research: research(name, company, domain, true), // insider → employer is the subject company
          };
        }
      } catch (e) { /* skip unreadable filing */ }
      await new Promise((s) => setTimeout(s, 110)); // SEC fair-access spacing
    }

    const insiders = Object.values(byName).sort((a, b) => (b.shares || 0) - (a.shares || 0));
    const outside = await outsideHolders(cik10, deadline);
    // Finder links for outside holders, but NO email guess (their employer isn't
    // the subject company, so the subject's domain would be the wrong domain).
    for (const h of outside) h.research = research(h.holder, company, domain, false);

    res.setHeader("Cache-Control", "s-maxage=43200, stale-while-revalidate=86400");
    return res.status(200).json({
      ticker, cik: cik10, company,
      priceUsed: price != null ? price : null,
      insiders,
      outsideHolders: outside,
      counts: { insiders: insiders.length, outsideHolders: outside.length },
      note: "Insider holdings from SEC Form 3/4/5 ownership XML — common-stock (non-derivative) position only, summed across all lots; options/RSUs/warrants excluded; entities/funds included. >5% outside holders from SC 13D/13G filings where this company is the subject (open the filing for exact share count & percent). Dollar value = shares × current market price when a quote is supplied, else the last filed trade price.",
      contactNote: CONTACT_NOTE,
      source: "SEC Forms 3/4/5 + SC 13D/13G (EDGAR)",
    });
  } catch (e) { return res.status(502).json({ error: "holders failed", detail: String((e && e.message) || e) }); }
};
