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
//   SLACK_WEBHOOK_URL  Slack Incoming Webhook — posts the brief to a channel
async function fetchT(url, opts, ms) { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms || 20000); try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); } finally { clearTimeout(t); } }

const CAP_MIN = 10, CAP_MAX = 500; // $M band for the digest
const BUCKET_PRIORITY = ["deficiency", "raised", "uplist", "restatement", "auditor", "late"];
const IR_DOMAINS = ["haydenir.com", "redchip.com", "mzgroup.us", "coreir.com", "crescendo-ir.com", "lythampartners.com", "gateway-grp.com", "kcsa.com", "equityny.com", "alpha-ir.com", "icrinc.com", "allianceadvisors.com", "renmarkfinancial.com", "stonegateinc.com", "jtcir.com", "tradigitalir.com", "fnkir.com", "skylineccg.com"];

function baseUrl(req) {
  const host = (req.headers && req.headers.host) || "";
  if (/^localhost|^127\./.test(host)) return "http://" + host;
  return "https://" + (process.env.VERCEL_PROJECT_PRODUCTION_URL || host || "marketcap-screener-web.vercel.app");
}
const NH = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept": "application/json", "Origin": "https://www.nasdaq.com", "Referer": "https://www.nasdaq.com/" };
// Earnings-date proximity: CEOs/CFOs are unreachable in the 2-3 weeks
// before results and most receptive 1-2 weeks after — annotate the leads
// so outreach lands in the right window.
async function earningsMap(deadline) {
  const map = {};
  for (let o = -10; o <= 14; o++) {
    if (Date.now() > deadline) break;
    const d = new Date(Date.now() + o * 86400000);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const day = d.toISOString().slice(0, 10);
    try {
      const r = await fetchT("https://api.nasdaq.com/api/calendar/earnings?date=" + day, { headers: NH }, 6000);
      if (!r.ok) continue;
      const j = await r.json();
      for (const row of (((j.data || {}).rows) || [])) { const s = (row.symbol || "").toUpperCase(); if (s) map[s] = day; }
    } catch (e) { /* best effort */ }
  }
  return map;
}
// FINRA consolidated short interest: whole-market ADV + short in ~2 calls.
// The default query returns the OLDEST partition — must pin settlementDate.
async function finraBulk(deadline) {
  const base = "https://api.finra.org";
  const pr = await fetchT(base + "/partitions/group/otcMarket/name/consolidatedShortInterest", { headers: { Accept: "application/json" } }, 15000);
  if (!pr.ok) throw new Error("finra partitions HTTP " + pr.status);
  const pj = await pr.json();
  let latest = "";
  for (const p of (pj.availablePartitions || pj.partitions || [])) {
    const v = Array.isArray(p.partitions) ? p.partitions[0] : (p.partitionFields || {}).settlementDate || p.settlementDate || "";
    if (v > latest) latest = v;
  }
  if (!latest) throw new Error("finra: no partitions found");
  // FINRA clamps responses at 5,000 rows — paginate to a short page. The old
  // fixed 40k cap could silently drop in-band symbols; the 200k backstop is far
  // above the real row count. Bounded by the shared deadline so the Blob write
  // that follows is never starved (this ran unbounded and blew the 120s budget,
  // silently skipping the monthly snapshot).
  const rows = [];
  let truncated = false;
  for (let offset = 0; offset < 200000; offset += 5000) {
    const left = deadline ? deadline - Date.now() : Infinity;
    if (left < 20000) { truncated = true; break; } // reserve ~20s for blobPut
    const dr = await fetchT(base + "/data/group/otcMarket/name/consolidatedShortInterest", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ limit: 5000, offset, fields: ["symbolCode", "currentShortPositionQuantity", "averageDailyVolumeQuantity", "daysToCoverQuantity"], compareFilters: [{ fieldName: "settlementDate", fieldValue: latest, compareType: "EQUAL" }] }),
    }, Math.min(30000, left === Infinity ? 30000 : left - 15000));
    if (!dr.ok) { if (offset === 0) throw new Error("finra data HTTP " + dr.status); break; }
    const page = await dr.json();
    rows.push(...page);
    if (!Array.isArray(page) || page.length < 5000) break;
  }
  return { settlementDate: latest, rows, truncated };
}
// Monthly universe snapshot: today's NASDAQ-sourced numbers (ADV, cap, price)
// cannot be reconstructed retroactively — every month without a snapshot is
// lost backtest ground truth. Uploaded to Vercel Blob when a store is
// connected (BLOB_READ_WRITE_TOKEN); always returned in the response.
async function buildSnapshot(scr, leads, deadline) {
  const universe = (scr.rows || []).map((r) => ({ t: r.Symbol, c: r.MarketCap, p: r.LastSale, s: r.Sector, x: r.Exchange, ipo: r.IPOYear || "" }));
  const byT = new Set(universe.map((u) => u.t));
  let finra = null, finraNote = "";
  try {
    if (deadline && Date.now() > deadline - 25000) throw new Error("skipped: insufficient time before the write deadline");
    const f = await finraBulk(deadline);
    finra = { settlementDate: f.settlementDate, rows: (f.rows || []).filter((r) => byT.has((r.symbolCode || "").toUpperCase())).map((r) => ({ t: r.symbolCode, adv: r.averageDailyVolumeQuantity, short: r.currentShortPositionQuantity, dtc: r.daysToCoverQuantity })) };
    if (f.truncated) finraNote = "FINRA fetch truncated at the deadline (" + (f.rows || []).length + " rows) — some in-band symbols may lack ADV/short";
  } catch (e) { finraNote = String((e && e.message) || e); }
  return {
    schema: 2, month: new Date().toISOString().slice(0, 7), generatedAt: new Date().toISOString(),
    // Pin the snapshot to the scoring code that produced it (Track D5): a future
    // point-in-time backtest can't trust scoredLeads across scoring changes
    // without knowing which signals.js/score.js version generated them.
    codeVersion: process.env.VERCEL_GIT_COMMIT_SHA || null,
    universeCount: universe.length, universe,
    finra, finraNote: finraNote || undefined,
    scoredLeads: leads,
    note: "universe = NASDAQ screener band; finra = whole-market ADV/short joined to band; scoredLeads carry full signal vectors incl. analysts/instPct (not retroactively reconstructable)",
  };
}
async function blobPut(pathname, body) {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) return { stored: false, reason: "no BLOB_READ_WRITE_TOKEN (connect a Blob store in Vercel dashboard)" };
  try {
    const r = await fetchT("https://blob.vercel-storage.com/" + pathname, {
      method: "PUT",
      headers: { Authorization: "Bearer " + token, "x-api-version": "7", "content-type": "application/json", "x-add-random-suffix": "0" },
      body,
    }, 20000);
    const j = await r.json().catch(() => ({}));
    return { stored: r.ok, status: r.status, url: j.url || null };
  } catch (e) { return { stored: false, reason: String((e && e.message) || e) }; }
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
    `<td style="padding:6px 10px;font-size:12px;color:#475569">${l.why}${l.cautions.length ? "<br>⚠ " + l.cautions.slice(0, 2).join("; ") : ""}${l.earnings ? "<br>📅 " + l.earnings.phase : ""}${l.irFirmWeb ? "<br>incumbent (web): " + l.irFirmWeb : ""}${l.cfoLinkedin ? ` · <a href="${l.cfoLinkedin}">CFO LinkedIn</a>` : ""}</td></tr>`).join("");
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
  // Authorization gate (Vercel sends "Bearer <CRON_SECRET>" on scheduled runs).
  // Computed up front because EVERY side effect (Blob snapshot write, email,
  // Slack) and every secret-touching diagnostic below is gated on it — an
  // unauthenticated GET only ever sees the read-only digest preview.
  const isCron = !!process.env.CRON_SECRET && (req.headers.authorization === "Bearer " + process.env.CRON_SECRET);
  // ?csetest=1 — one probe query + a safe fingerprint of the stored key
  // (length + edges only) to diagnose masked/mistyped env values. Authorized
  // only: it echoes a key fingerprint + the full CX id and burns a CSE query,
  // so an anonymous caller must never reach it.
  if ((req.query || {}).csetest) {
    if (!isCron) return res.status(401).json({ error: "unauthorized" });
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

    // Earnings-window annotation for the top leads (outreach timing).
    const em = await earningsMap(deadline).catch(() => ({}));
    for (const l of top) {
      const d = em[l.ticker];
      if (!d) continue;
      const inDays = Math.round((Date.parse(d) - Date.now()) / 86400000);
      l.earnings = { date: d, inDays, phase: inDays > 2 ? "pre-print quiet — call after " + d : inDays >= -1 ? "reporting now" : "post-print window (reported " + d + ")" };
    }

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

    // Monthly universe snapshot: 1st of month on scheduled runs, or ?snapshot=1.
    // Authorized only — it runs an expensive whole-market FINRA sweep, writes a
    // fixed-path Blob (the non-reconstructable backtest ground truth), and can
    // dump the full universe via ?snapshot=full; an anonymous caller must not
    // be able to trigger, corrupt, or exfiltrate any of that.
    let snapshotResult;
    if (isCron && ((req.query || {}).snapshot || new Date().getUTCDate() === 1)) {
      const snap = await buildSnapshot(scr, leads, deadline);
      // Never overwrite the month's authoritative snapshot with a degraded one:
      // if the screener fetch failed (scr.rows === []) the universe is empty,
      // and one transient NASDAQ outage would otherwise permanently destroy the
      // month's non-reconstructable backtest ground truth.
      if (snap.universeCount < 50) {
        snapshotResult = { month: snap.month, skipped: true, universeCount: snap.universeCount, reason: "universe too small (" + snap.universeCount + ") — refusing to overwrite the month snapshot with a degraded/empty payload" };
      } else {
        const stored = await blobPut("snapshots/universe-" + snap.month + ".json", JSON.stringify(snap));
        snapshotResult = { month: snap.month, universeCount: snap.universeCount, finraRows: snap.finra ? snap.finra.rows.length : 0, finraNote: snap.finraNote, blob: stored };
        if ((req.query || {}).snapshot === "full") snapshotResult.payload = snap; // for manual archiving
      }
    }

    // Slack push on authorized scheduled runs (Incoming Webhook, free).
    let slacked = false;
    if (isCron && process.env.SLACK_WEBHOOK_URL) {
      const blocks = [
        { type: "header", text: { type: "plain_text", text: "IR lead brief — " + new Date().toISOString().slice(0, 10) } },
        { type: "context", elements: [{ type: "mrkdwn", text: `${(feed.events || []).filter((e) => e.ticker && capmap[e.ticker]).length} in-band triggers this week · <https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || "marketcap-screener-web.vercel.app"}/leads.html|open the feed>` }] },
      ];
      for (const l of top.slice(0, 8)) {
        blocks.push({
          type: "section",
          text: { type: "mrkdwn", text: `*${l.ticker} · ${l.score} ${l.tier}* — ${l.bucket}\n${l.why.slice(0, 180)}${l.earnings ? "\n:calendar: " + l.earnings.phase : ""}${l.cautions.length ? "\n:warning: " + l.cautions[0] : ""}\n<https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || "marketcap-screener-web.vercel.app"}/report.html?t=${encodeURIComponent(l.ticker)}|pre-call brief>` },
        });
      }
      try {
        const sr = await fetchT(process.env.SLACK_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ blocks }) }, 8000);
        slacked = sr.ok;
      } catch (e) { /* best effort */ }
    }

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
    // Diagnostic only: never echo the secret-derived expected length to an
    // unauthenticated caller (it narrows a brute force). headerLen is the
    // caller's OWN header length, which leaks nothing.
    const authDebug = req.headers.authorization
      ? { headerLen: String(req.headers.authorization).length, secretConfigured: !!process.env.CRON_SECRET, matched: isCron }
      : undefined;
    return res.status(200).json({ ...digest, emailed, slacked, isCron, authDebug, snapshot: snapshotResult, note: "GET = digest preview. Scheduled runs with CRON_SECRET + RESEND_API_KEY + DIGEST_TO also email it; 1st-of-month runs also snapshot the universe." });
  } catch (e) { return res.status(502).json({ error: "cron failed", detail: String((e && e.message) || e) }); }
};
