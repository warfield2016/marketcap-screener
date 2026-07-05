// Vercel serverless function: GET /api/cron
// The daily brief: pulls the trigger feed, joins the cap band, scores the
// hottest candidates through the Need×Ability engine (all via this app's own
// edge-cached endpoints), optionally runs Tier-2 web-SERP checks on the top
// leads, and emails a Monday-morning digest.
//
// Env (all optional — everything degrades gracefully):
//   CRON_SECRET      set it and Vercel sends "Authorization: Bearer <secret>"
//                    on scheduled runs; email only fires on authorized runs
//   RESEND_API_KEY   Resend key for the digest email
//   DIGEST_TO        recipient address
//   DIGEST_FROM      sender (default onboarding@resend.dev — Resend sandbox)
//   GOOGLE_CSE_KEY / GOOGLE_CSE_CX   Google Programmable Search (100/day free)
//                    enables Tier-2: web IR-firm detection + CFO LinkedIn lookup
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 20000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }

const CAP_MIN = 10, CAP_MAX = 500; // $M band for the digest
const BUCKET_PRIORITY = ["deficiency", "raised", "uplist", "restatement", "auditor", "late"];
const IR_DOMAINS = ["haydenir.com", "redchip.com", "mzgroup.us", "coreir.com", "crescendo-ir.com", "lythampartners.com", "gateway-grp.com", "kcsa.com", "equityny.com", "alpha-ir.com", "icrinc.com", "allianceadvisors.com", "renmarkfinancial.com", "stonegateinc.com", "jtcir.com", "tradigitalir.com", "fnkir.com", "skylineccg.com"];

function baseUrl(req) {
  const host = (req.headers && req.headers.host) || "";
  if (/^localhost|^127\./.test(host)) return "http://" + host;
  return "https://" + (process.env.VERCEL_PROJECT_PRODUCTION_URL || host || "marketcap-screener-web.vercel.app");
}
async function jget(url, ms) {
  const r = await fetchT(url, {}, ms);
  if (!r.ok) throw new Error("HTTP " + r.status + " for " + url);
  return r.json();
}
// Tier 2: Google Programmable Search (only when keyed).
let CSE_STATUS = "";
async function cse(q) {
  const key = process.env.GOOGLE_CSE_KEY, cx = process.env.GOOGLE_CSE_CX;
  if (!key || !cx) { CSE_STATUS = "no-key"; return null; }
  try {
    const u = "https://www.googleapis.com/customsearch/v1?key=" + key + "&cx=" + cx + "&num=5&q=" + encodeURIComponent(q);
    const r = await fetchT(u, {}, 8000);
    if (!r.ok) {
      if (!CSE_STATUS || /^http/.test(CSE_STATUS)) {
        let reason = "";
        try { const eb = await r.json(); reason = ((eb.error || {}).errors || [{}])[0].reason || (eb.error || {}).status || ""; reason += ": " + String((eb.error || {}).message || "").slice(0, 120); } catch (x) { /* no body */ }
        CSE_STATUS = "http " + r.status + (reason ? " (" + reason + ")" : "");
      }
      return null;
    }
    if (!CSE_STATUS) CSE_STATUS = "ok";
    const j = await r.json();
    return (j.items || []).map((it) => ({ title: it.title || "", link: it.link || "", snippet: it.snippet || "" }));
  } catch (e) { if (!CSE_STATUS) CSE_STATUS = "error"; return null; }
}
// EDGAR names ("RenovoRx, Inc.") never appear verbatim on LinkedIn or news
// pages — strip legal suffixes before querying.
function cleanName(name) {
  let s = String(name || "").trim();
  for (let i = 0; i < 2; i++) s = s.replace(/[,]?\s+(incorporated|corporation|inc|corp|ltd|plc|co|company|limited|s\.?a\.?|n\.?v\.?|a\.?g\.?)\.?$/i, "");
  return s.replace(/\s+\/[A-Z]{2}\/?$/, "").trim();
}
async function tier2(lead) {
  const out = {};
  const name = cleanName(lead.company);
  const items = await cse('"' + name + '" "investor relations"');
  if (items) {
    for (const it of items) {
      const hay = (it.link + " " + it.snippet).toLowerCase();
      const hit = IR_DOMAINS.find((d) => hay.includes(d));
      if (hit) { out.irFirmWeb = hit; break; }
    }
  }
  const li = await cse('site:linkedin.com/in "' + name + '" CFO');
  if (li && li[0] && /linkedin\.com\/in\//.test(li[0].link)) out.cfoLinkedin = li[0].link;
  return out;
}
function digestHtml(d, base) {
  const rows = d.leads.map((l, i) =>
    `<tr><td style="padding:6px 10px">${i + 1}</td>` +
    `<td style="padding:6px 10px"><a href="${base}/report.html?t=${encodeURIComponent(l.ticker)}"><b>${l.ticker}</b></a> ${l.company}</td>` +
    `<td style="padding:6px 10px;text-align:center;color:${l.tier === "Hot" ? "#dc2626" : "#ea580c"};font-weight:700">${l.score}</td>` +
    `<td style="padding:6px 10px">${l.bucket}</td>` +
    `<td style="padding:6px 10px;font-size:12px;color:#475569">${l.why}${l.cautions.length ? "<br>⚠ " + l.cautions.slice(0, 2).join("; ") : ""}${l.irFirmWeb ? "<br>incumbent (web): " + l.irFirmWeb : ""}${l.cfoLinkedin ? ` · <a href="${l.cfoLinkedin}">CFO LinkedIn</a>` : ""}</td></tr>`).join("");
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px">
<h2 style="margin:0 0 4px">IR lead brief — ${d.date}</h2>
<p style="color:#64748b;margin:0 0 14px">${d.eventsInBand} trigger events in the $${CAP_MIN}–${CAP_MAX}M band this week (${d.window}). Top scored leads:</p>
<table style="border-collapse:collapse;width:100%;font-size:13.5px">
<tr style="text-align:left;color:#64748b;font-size:11px;text-transform:uppercase"><th style="padding:6px 10px">#</th><th style="padding:6px 10px">Company</th><th style="padding:6px 10px">Score</th><th style="padding:6px 10px">Trigger</th><th style="padding:6px 10px">Why now</th></tr>
${rows}</table>
<p style="color:#94a3b8;font-size:11px;margin-top:14px">All data from public SEC filings and public market/news sources. <a href="${base}/leads.html">Open the full feed</a>.</p></div>`;
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  CSE_STATUS = ""; // per-invocation diagnostic (module state survives warm starts)
  // ?csetest=1 — one probe query + a safe fingerprint of the stored key
  // (length + edges only) to diagnose masked/mistyped env values.
  if ((req.query || {}).csetest) {
    const k = process.env.GOOGLE_CSE_KEY || "", cx = process.env.GOOGLE_CSE_CX || "";
    const items = await cse("test");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      cseStatus: CSE_STATUS, gotItems: Array.isArray(items) ? items.length : null,
      keyLen: k.length, keyStart: k.slice(0, 6), keyEnd: k.slice(-3),
      keyCharsetOk: /^[A-Za-z0-9_-]*$/.test(k), cxLen: cx.length, cx: cx,
    });
  }
  const deadline = Date.now() + 105000; // inside the 120s maxDuration
  const base = baseUrl(req);
  const isCron = !!process.env.CRON_SECRET && (req.headers.authorization === "Bearer " + process.env.CRON_SECRET);
  try {
    // The scheduled run always hits a cold cache; the feed sweep can take
    // 20-30s (worse when EDGAR is flaky), so give it one deadline-aware retry.
    const feedP = (async () => {
      try { return await jget(base + "/api/feed?days=7", 55000); }
      catch (e) {
        const left = deadline - Date.now() - 25000; // keep time to score
        if (left < 10000) throw e;
        return jget(base + "/api/feed?days=7", left);
      }
    })();
    const [feed, scr] = await Promise.all([
      feedP,
      jget(base + "/api/screener?min=" + CAP_MIN + "&max=" + CAP_MAX, 25000).catch(() => ({ rows: [] })),
    ]);
    const capmap = {};
    for (const r of scr.rows || []) capmap[r.Symbol] = r;

    // Candidate selection: in-band events from priority buckets, freshest first.
    const seen = new Set(); const cands = [];
    for (const bucket of BUCKET_PRIORITY) {
      for (const e of (feed.events || []).filter((x) => x.bucket === bucket)) {
        if (!e.ticker || seen.has(e.ticker) || !capmap[e.ticker]) continue;
        seen.add(e.ticker);
        cands.push({ ticker: e.ticker, company: e.company, bucket: e.label, why: e.why, date: e.date });
        if (cands.length >= 14) break;
      }
      if (cands.length >= 14) break;
    }

    // Score via the app's own cached signals endpoint, concurrency 3.
    const leads = [];
    let idx = 0;
    const worker = async () => {
      while (idx < cands.length && Date.now() < deadline) {
        const c = cands[idx++];
        const r = capmap[c.ticker];
        const price = String(r.LastSale || "").replace(/[^0-9.]/g, "");
        try {
          const s = await jget(base + "/api/signals?ticker=" + encodeURIComponent(c.ticker) + "&cap=" + r.MarketCap + (price ? "&price=" + price : "") + (r.IPOYear ? "&ipo=" + r.IPOYear : ""), 25000);
          leads.push({ ...c, score: s.score, tier: s.tier, need: s.need, ability: s.ability, cautions: s.cautions || [], mediaReal90d: (s.signals || {}).mediaReal90d, cap: r.MarketCap, sector: r.Sector || "" });
        } catch (e) { /* skip unscoreable */ }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    leads.sort((a, b) => (b.score || 0) - (a.score || 0));
    const top = leads.slice(0, 10);

    // Tier 2 web-SERP enrichment on the top 5 (keyed, ~10 queries/day max).
    let tier2Ran = false;
    if (process.env.GOOGLE_CSE_KEY && process.env.GOOGLE_CSE_CX) {
      tier2Ran = true;
      for (const l of top.slice(0, 5)) {
        if (Date.now() > deadline) break;
        Object.assign(l, await tier2(l));
      }
    }

    const digest = {
      date: new Date().toISOString().slice(0, 10),
      window: feed.startdt + " → " + feed.enddt,
      eventsInBand: (feed.events || []).filter((e) => e.ticker && capmap[e.ticker]).length,
      eventsTotal: feed.count, scored: leads.length, tier2Ran, tier2Status: CSE_STATUS || null,
      leads: top,
    };

    // Email only on authorized scheduled runs with a key configured.
    let emailed = false;
    if (isCron && process.env.RESEND_API_KEY && process.env.DIGEST_TO) {
      const er = await fetchT("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: process.env.DIGEST_FROM || "IR Lead Brief <onboarding@resend.dev>",
          to: [process.env.DIGEST_TO],
          subject: "IR lead brief " + digest.date + " — " + top.length + " scored leads, " + digest.eventsInBand + " in-band triggers",
          html: digestHtml(digest, base),
        }),
      }, 10000);
      emailed = er.ok;
    }

    // Never cache: a cached hit would skip the function on the scheduled run
    // and silently drop the email. One 30s compute per day is fine.
    res.setHeader("Cache-Control", "no-store");
    const authDebug = req.headers.authorization
      ? { headerLen: String(req.headers.authorization).length, expectedLen: process.env.CRON_SECRET ? ("Bearer " + process.env.CRON_SECRET).length : 0 }
      : undefined;
    return res.status(200).json({ ...digest, emailed, isCron, authDebug, note: "GET = digest preview. Scheduled runs with CRON_SECRET + RESEND_API_KEY + DIGEST_TO also email it." });
  } catch (e) { return res.status(502).json({ error: "cron failed", detail: String((e && e.message) || e) }); }
};
