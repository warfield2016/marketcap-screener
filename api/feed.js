// Vercel serverless function: GET /api/feed?days=7
// Market-wide trigger feed: every company that fired an IR-buying trigger in
// the window, from EDGAR full-text search run UNSCOPED (no company filter) —
// forms + date window + the structured 8-K items[] array. This is the
// Monday-morning call list generator.
const SEC_H = { "User-Agent": "MarketCapScreener/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")", "Accept": "application/json" };
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 12000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }

const d10 = (d) => d.toISOString().slice(0, 10);

async function fts(forms, startdt, enddt, from, deadline, q) {
  const url = "https://efts.sec.gov/LATEST/search-index?forms=" + encodeURIComponent(forms) +
    (q ? "&q=" + encodeURIComponent(q) : "") +
    "&startdt=" + startdt + "&enddt=" + enddt + (from ? "&from=" + from : "");
  for (let attempt = 0; attempt < 3; attempt++) {
    if (deadline && Date.now() > deadline) break; // stay inside maxDuration
    try {
      const r = await fetchT(url, { headers: SEC_H }, 9000);
      if (r.ok) {
        const j = await r.json();
        // FTS sometimes answers HTTP 200 with {"message":"Internal server error"}.
        if (j && j.hits && Array.isArray(j.hits.hits)) return { total: ((j.hits.total) || {}).value || 0, hits: j.hits.hits };
      } else if (r.status < 500 && r.status !== 429) break;
    } catch (e) { /* retry */ }
    await new Promise((s) => setTimeout(s, 700 * (attempt + 1)));
  }
  return { total: 0, hits: [], failed: true };
}

// display_names: "Example Pharma Ltd.  (ABCD, ABCDW)  (CIK 0001234567)"
function parseName(dn) {
  const s = String(dn || "");
  const cikM = s.match(/\(CIK\s+(\d+)\)\s*$/);
  let rest = cikM ? s.slice(0, cikM.index) : s;
  let tickers = [];
  const tm = rest.match(/\(([A-Z][A-Z0-9.,\- ]{0,40})\)\s*$/);
  if (tm) { tickers = tm[1].split(",").map((x) => x.trim()).filter((x) => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(x)); rest = rest.slice(0, tm.index); }
  return { company: rest.trim(), tickers, cik: cikM ? cikM[1] : "" };
}

// items[] alone can't tell a CEO/CFO appointment from a director election, or a
// cash placement from a note conversion, or a live deficiency from a cure —
// that needs the filing text (done per-lead in signals.js at score time). So
// the ambiguous buckets are labelled honestly and flagged `unverified`; the
// score/report resolve them. Each event carries its filing URL for a one-click
// check. (Measured: only ~1 in 5 Item 5.02s is a CXO appointment.)
const BUCKETS8K = [
  { item: "3.01", bucket: "deficiency", label: "Listing 8-K (3.01)", why: "Item 3.01 — usually a listing-deficiency notice (180-day clock, board-visible urgency), but also covers a compliance-regained notice or a voluntary exchange transfer. Verify it is a live deficiency.", unverified: true },
  { item: "5.02", bucket: "officer", label: "Officer/board 8-K (5.02)", why: "Officer OR board change (Item 5.02) — ~1 in 5 is a CEO/CFO appointment (owns the IR budget, most receptive in the first ~100 days); the rest are director elections, retirements or comp changes. Open the filing or score the lead to confirm.", unverified: true },
  { item: "4.01", bucket: "auditor", label: "Auditor change", why: "Auditor change — governance story to manage; often precedes uplisting or cleanup" },
  { item: "4.02", bucket: "restatement", label: "Restatement", why: "Restatement — credibility repair requires proactive investor communication" },
  { item: "3.02", bucket: "raised", label: "Unregistered sale (8-K 3.02)", why: "Private placement OR a note conversion / shares-for-services — may be fresh cash, may be zero proceeds. Confirm the deal is cash before treating as funded.", unverified: true },
  { item: "1.03", bucket: "distress", label: "Bankruptcy filing", why: "Chapter 11 — usually a disqualifier now, watchlist for post-emergence relaunch" },
  { item: "5.03", bucket: "split", label: "Charter amendment / split", why: "Charter amendment — often a reverse split prepping an uplisting or compliance fix" },
];
const FORMSETS = [
  { forms: "424B4,424B5", bucket: "raised", label: "Priced offering", why: "Priced a deal — has cash for a retainer and pressure to support the stock post-dilution" },
  { forms: "S-1,F-1", bucket: "registering", label: "New registration (S-1/F-1)", why: "Going public or raising — needs investor demand; ideal engagement is months before listing" },
  { forms: "S-3,F-3", bucket: "shelf", label: "New shelf (S-3/F-3)", why: "Shelf filed — a raise is coming and its price depends on liquidity/visibility built now" },
  { forms: "8-A12B", bucket: "uplist", label: "Exchange registration (8-A)", why: "Registered a class on an exchange — new listing or OTC uplisting completing" },
  { forms: "NT 10-K,NT 10-Q", bucket: "late", label: "Late filing (NT)", why: "Filed late — under pressure, needs credibility comms; check cash before pitching" },
  { forms: "10-12B", bucket: "spinoff", label: "Spin-off registration", why: "SpinCo forming — inherits a mismatched holder base and zero coverage at separation" },
  // EDGAR renamed SC 13D -> "SCHEDULE 13D" in the Dec-2024 13D/G modernization.
  { forms: "SCHEDULE 13D", bucket: "activist", label: "Activist 13D", why: "Activist/block holder surfaced — management suddenly needs to know and court its base" },
  // FPI deficiency notices arrive as 6-K furnishings, not 8-K 3.01 — an
  // 8-K-only sweep missed every foreign issuer (3 of 9 review companies
  // were FPIs). Phrase-scoped: ~26 hits/week market-wide, one page.
  { forms: "6-K", q: '"minimum bid price"', bucket: "deficiency", label: "Listing deficiency (FPI 6-K)", why: "Foreign issuer disclosing a bid-price deficiency — same 180-day clock, but furnished on 6-K where 8-K item scans are blind. Could also be a cure notice — verify.", unverified: true },
];

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const q = req.query || {};
  const days = Math.min(14, Math.max(1, parseInt(q.days, 10) || 7));
  const end = new Date(); const start = new Date(Date.now() - days * 86400000);
  const startdt = d10(start), enddt = d10(end);
  const events = [];
  let truncated = false, failures = 0;
  const seen = new Set();
  const FUNDY = /\b(etf|trust|fund|portfolio|series|unit investment)\b/i;
  const push = (src, bucketDef, form) => {
    const p = parseName((src.display_names || [])[0]);
    if (!p.cik) return;
    // ETF trusts spam 8-A12B with new series; they are never IR leads.
    if ((bucketDef.bucket === "uplist" || bucketDef.bucket === "registering") && !p.tickers.length && FUNDY.test(p.company)) return;
    const key = bucketDef.bucket + "|" + p.cik + "|" + src.file_date;
    if (seen.has(key)) return;
    seen.add(key);
    const accNoDash = (src.adsh || "").replace(/-/g, "");
    events.push({
      bucket: bucketDef.bucket, label: bucketDef.label, why: bucketDef.why,
      company: p.company, tickers: p.tickers, ticker: p.tickers[0] || "",
      cik: p.cik, form: form || src.form || "", items: src.items || [],
      date: src.file_date || "", unverified: !!bucketDef.unverified,
      url: accNoDash ? "https://www.sec.gov/Archives/edgar/data/" + parseInt(p.cik, 10) + "/" + accNoDash + "/" : "",
      state: (src.biz_states || [])[0] || "",
    });
  };

  // Wall-clock budget: stay under the 60s maxDuration and return a graceful
  // partial result instead of letting Vercel kill the function (504).
  const deadline = Date.now() + 48000;
  try {
    // 1) 8-K sweep with pagination (items[] is in every hit).
    let from = 0, total = Infinity;
    const MAXPAGES = 12;
    for (let page = 0; page < MAXPAGES && from < total; page++, from += 100) {
      if (Date.now() > deadline) { truncated = true; failures++; break; }
      const r = await fts("8-K", startdt, enddt, from, deadline);
      if (r.failed) { failures++; break; }
      total = Math.min(r.total, 10000);
      for (const h of r.hits) {
        const src = h._source || {};
        const exact = (src.form || "").toUpperCase();
        if (exact.endsWith("/A")) continue; // amendments re-list items already seen
        const items = src.items || [];
        for (const b of BUCKETS8K) if (items.includes(b.item)) push(src, b, exact);
      }
      if (r.hits.length < 100) break;
      await new Promise((s) => setTimeout(s, 150));
    }
    if (total > MAXPAGES * 100) truncated = true;

    // 2) Form-based sets (registrations, priced deals, uplists, late filers...),
    // paginated up to 3 pages each — busy weeks exceed 100 424Bs.
    for (const fs of FORMSETS) {
      let ffrom = 0, ftotal = Infinity;
      for (let page = 0; page < 3 && ffrom < ftotal; page++, ffrom += 100) {
        if (Date.now() > deadline) { truncated = true; failures++; break; }
        const r = await fts(fs.forms, startdt, enddt, ffrom, deadline, fs.q);
        if (r.failed) { failures++; break; }
        ftotal = Math.min(r.total, 10000);
        for (const h of r.hits) {
          const src = h._source || {};
          const exact = (src.form || "").toUpperCase();
          if (exact.endsWith("/A")) continue; // amendments are paperwork, not events
          push(src, fs, exact);
        }
        if (r.hits.length < 100) break;
        await new Promise((s) => setTimeout(s, 150));
      }
      if (ftotal > 300) truncated = true;
      if (Date.now() > deadline) break;
    }

    events.sort((a, b) => (a.date < b.date ? 1 : -1));
    const counts = {};
    for (const e of events) counts[e.bucket] = (counts[e.bucket] || 0) + 1;
    res.setHeader("Cache-Control", failures ? "no-store" : "s-maxage=1800, stale-while-revalidate=7200");
    return res.status(200).json({
      days, startdt, enddt, count: events.length, counts, truncated,
      partial: failures > 0, events,
      note: "Companies without a ticker in display_names are pre-IPO registrants or non-listed filers — for S-1s those are the earliest leads.",
      source: "EDGAR full-text search (efts.sec.gov), unscoped by company",
    });
  } catch (e) { return res.status(502).json({ error: "feed failed", detail: String((e && e.message) || e) }); }
};
