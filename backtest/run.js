#!/usr/bin/env node
// Point-in-time backtest: for each engagement label at date T, reconstruct
// the signal vector as of T-30 (and T-365 as a self-control) using ONLY
// inputs filed on or before the pseudo-now, and score through lib/score.js —
// the exact production code path.
//
// Honest limitations (documented, applied EQUALLY to labels and controls so
// comparisons stay fair):
//   - NASDAQ-sourced signals (analyst count, institutional %, dollar volume,
//     price) are snapshot-only -> null at historical dates (visibility theme
//     is then driven by newly-public only; monthly Blob snapshots fix this
//     for labels from 2026-07 onward)
//   - media + going-concern/toxic FTS signals skipped (rate-limit economics)
//   - public float IS point-in-time (quarterly XBRL frames)
// Controls: N same-era 10-K filers per label from the EDGAR full index.
//
// Usage: node backtest/run.js [maxLabels] [controlsPerLabel]
const fs = require("fs");
const path = require("path");
const { computeScore } = require("../lib/score.js");

const UA = { "User-Agent": "MarketCapScreener-research/1.0 (" + (process.env.SEC_CONTACT || "contact@example.com") + ")" };
const CACHE = path.join(__dirname, "cache");
fs.mkdirSync(CACHE, { recursive: true });
const MAX_LABELS = parseInt(process.argv[2], 10) || 400;
const CONTROLS_PER = parseInt(process.argv[3], 10) || 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchT(url, ms) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms || 20000);
  try { return await fetch(url, { headers: UA, signal: c.signal }); } finally { clearTimeout(t); }
}
async function cachedJson(key, url) {
  const f = path.join(CACHE, key);
  if (fs.existsSync(f)) { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { /* refetch */ } }
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetchT(url);
      if (r.status === 404) { fs.writeFileSync(f, "null"); return null; }
      if (r.ok) { const j = await r.json(); fs.writeFileSync(f, JSON.stringify(j)); await sleep(120); return j; }
    } catch (e) { /* retry */ }
    await sleep(800 * (a + 1));
  }
  return null;
}
async function cachedText(key, url) {
  const f = path.join(CACHE, key);
  if (fs.existsSync(f)) return fs.readFileSync(f, "utf8");
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetchT(url);
      if (r.ok) { const t = await r.text(); fs.writeFileSync(f, t); await sleep(120); return t; }
      if (r.status === 404) { fs.writeFileSync(f, ""); return ""; }
    } catch (e) { /* retry */ }
    await sleep(800 * (a + 1));
  }
  return "";
}

// ---- submissions: merge recent + archived pages, filter to filed<=asOf ----
async function submissionsAll(cik) {
  const cik10 = String(cik).padStart(10, "0");
  const root = await cachedJson("sub-" + cik10 + ".json", "https://data.sec.gov/submissions/CIK" + cik10 + ".json");
  if (!root) return null;
  const cols = ["accessionNumber", "filingDate", "form", "items", "primaryDocument"];
  const merged = {};
  for (const c of cols) merged[c] = (root.filings && root.filings.recent && root.filings.recent[c]) ? [...root.filings.recent[c]] : [];
  for (const f of (root.filings && root.filings.files) || []) {
    const page = await cachedJson("subpage-" + f.name, "https://data.sec.gov/submissions/" + f.name);
    if (!page) continue;
    for (const c of cols) if (page[c]) merged[c].push(...page[c]);
  }
  return { root, merged };
}
function scanAt(merged, asOfISO, asOfMs) {
  const daysAgo = (d) => (asOfMs - Date.parse(d)) / 86400000;
  const F = merged.form, D = merged.filingDate, IT = merged.items, ACC = merged.accessionNumber, DOC = merged.primaryDocument;
  const out = { regCount18: 0, regLast: "", takedownMonthsCount: 0, takedownLast: "", raiseClosed270: "", resale424B3: "", deficiency: "", auditorChange: "", restatement: "", officerChange: 0, officerChangeLast: "", officerChangeAcc: "", officerChangeDoc: "", lateFilings: 0, lateLast: "", effectLast: "", bankruptcy: "", dereg: "", form25: "" };
  const takedownMonths = new Set();
  let firstFiled = "";
  for (let i = 0; i < F.length; i++) {
    const u = (F[i] || "").toUpperCase(), d = D[i] || "", it = IT[i] || "";
    if (!d || d > asOfISO) continue; // point-in-time: the future doesn't exist
    if (!firstFiled || d < firstFiled) firstFiled = d;
    const age = daysAgo(d);
    if (age > 1100) continue;
    if (/^(S-1|S-3|F-1|F-3)$/.test(u) && age <= 550) { out.regCount18++; if (!out.regLast || d > out.regLast) out.regLast = d; }
    if (/^424B[45]$/.test(u) && age <= 370) { if (!out.takedownLast || d > out.takedownLast) out.takedownLast = d; if (age <= 270 && (!out.raiseClosed270 || d > out.raiseClosed270)) out.raiseClosed270 = d; }
    if (/^424B5$/.test(u) && age <= 370) takedownMonths.add(d.slice(0, 7));
    if (/^424B3$/.test(u) && age <= 270 && (!out.resale424B3 || d > out.resale424B3)) out.resale424B3 = d;
    if (u === "8-K" && age <= 760) {
      if (it.includes("3.01") && (!out.deficiency || d > out.deficiency)) out.deficiency = d;
      if (it.includes("4.01") && (!out.auditorChange || d > out.auditorChange)) out.auditorChange = d;
      if (it.includes("4.02") && (!out.restatement || d > out.restatement)) out.restatement = d;
      if (it.includes("5.02")) { out.officerChange++; if (!out.officerChangeLast || d > out.officerChangeLast) { out.officerChangeLast = d; out.officerChangeAcc = ACC[i] || ""; out.officerChangeDoc = DOC[i] || ""; } }
      if (it.includes("3.02") && age <= 270 && (!out.raiseClosed270 || d > out.raiseClosed270)) out.raiseClosed270 = d;
      if (it.includes("1.03") && (!out.bankruptcy || d > out.bankruptcy)) out.bankruptcy = d;
    }
    if (/^NT /.test(u) && age <= 760) { out.lateFilings++; if (!out.lateLast || d > out.lateLast) out.lateLast = d; }
    if (u === "EFFECT" && age <= 400 && (!out.effectLast || d > out.effectLast)) out.effectLast = d;
    if (/^(15-12B|15-12G)$/.test(u) && age <= 400 && (!out.dereg || d > out.dereg)) out.dereg = d;
    if (/^(25|25-NSE)$/.test(u) && age <= 400 && (!out.form25 || d > out.form25)) out.form25 = d;
  }
  out.takedownMonthsCount = takedownMonths.size;
  let shelf = "";
  for (let i = 0; i < F.length; i++) {
    const u = (F[i] || "").toUpperCase(), d = D[i] || "";
    if (!d || d > asOfISO) continue;
    if (/^(S-3|F-3)(\/A)?$/.test(u) && daysAgo(d) <= 1100 && (!shelf || d > shelf)) shelf = d;
  }
  return { fl: out, shelf, firstFiled };
}
async function classify502(cik, acc, doc, asOfISO, dateStr, asOfMs) {
  if (!acc || !doc || !dateStr || (asOfMs - Date.parse(dateStr)) / 86400000 > 400) return null;
  const url = "https://www.sec.gov/Archives/edgar/data/" + parseInt(cik, 10) + "/" + acc.replace(/-/g, "") + "/" + doc.split("/").pop();
  const t0 = await cachedText("doc-" + acc.replace(/-/g, "") + ".txt", url);
  if (!t0) return "unknown";
  const t = t0.slice(0, 500000).replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/\s+/g, " ");
  if (/(appoint|named|promot|hired|will serve as|has been elected as)[^.]{0,240}?(chief executive|chief financial|president|principal financial|principal executive|interim chief)/i.test(t)) return "cxo-hire";
  if (/(resign|retir|depart|steps? down|separat|terminat)[^.]{0,240}?(chief executive|chief financial|president|principal financial|principal executive)/i.test(t)) return "cxo-exit";
  if (/director/i.test(t)) return "director-only";
  return "unknown";
}
// ---- XBRL facts filtered to filed<=asOf ----
function factAt(facts, taxes, names, kind, asOfISO) {
  const f = (facts && facts.facts) || {};
  for (const tax of taxes) {
    const nodes = f[tax] || {};
    for (const nm of names) {
      const node = nodes[nm];
      if (!node) continue;
      const u = node.units || {};
      const arr = u.USD || u[Object.keys(u)[0]];
      const unit = u.USD ? "USD" : Object.keys(u)[0];
      if (!arr) continue;
      let best = null;
      for (const x of arr) {
        if (!x.end || x.val == null || !x.filed || x.filed > asOfISO) continue;
        if (kind === "d") {
          if (!x.start) continue;
          const days = (Date.parse(x.end) - Date.parse(x.start)) / 86400000;
          if (days < 330 || days > 400) continue;
        }
        if (!best || x.end > best.end || (x.end === best.end && x.filed > best.filed)) best = x;
      }
      if (best) return { v: best.val, end: best.end, unit };
    }
  }
  return null;
}
// ---- point-in-time public float via quarterly frames ----
const FLOATQ = {};
async function floatAt(cik, asOfMs) {
  const d = new Date(asOfMs);
  for (let i = 1; i <= 6; i++) {
    const q = Math.floor(d.getUTCMonth() / 3) + 1 - i;
    const y = d.getUTCFullYear() + Math.floor((q - 1) / 4);
    const qq = ((q - 1) % 4 + 4) % 4 + 1;
    const key = "CY" + y + "Q" + qq + "I";
    if (!(key in FLOATQ)) {
      const j = await cachedJson("float-" + key + ".json", "https://data.sec.gov/api/xbrl/frames/dei/EntityPublicFloat/USD/" + key + ".json");
      const m = {};
      for (const p of (j && j.data) || []) if (p.val != null) m[p.cik] = p.val;
      FLOATQ[key] = m;
    }
    const v = FLOATQ[key][parseInt(cik, 10)];
    if (v != null) return v;
  }
  return null;
}

async function scoreAt(cik, asOfMs, sub) {
  const asOfISO = new Date(asOfMs).toISOString().slice(0, 10);
  const { fl, shelf, firstFiled } = scanAt(sub.merged, asOfISO, asOfMs);
  const officer502 = await classify502(cik, fl.officerChangeAcc, fl.officerChangeDoc, asOfISO, fl.officerChangeLast, asOfMs);
  const cik10 = String(cik).padStart(10, "0");
  const facts = await cachedJson("facts-" + cik10 + ".json", "https://data.sec.gov/api/xbrl/companyfacts/CIK" + cik10 + ".json");
  const cashF = factAt(facts, ["us-gaap", "ifrs-full"], ["CashAndCashEquivalentsAtCarryingValue", "CashAndCashEquivalents", "Cash"], "i", asOfISO);
  const ocfF = factAt(facts, ["us-gaap", "ifrs-full"], ["NetCashProvidedByUsedInOperatingActivities", "CashFlowsFromUsedInOperatingActivities"], "d", asOfISO);
  const revF = factAt(facts, ["us-gaap", "ifrs-full"], ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "Revenue"], "d", asOfISO);
  const stale = !!(cashF && (asOfMs - Date.parse(cashF.end)) / 86400000 > 450);
  const cash = cashF && !stale ? cashF.v : null;
  const ocf = ocfF && (asOfMs - Date.parse(ocfF.end)) / 86400000 <= 450 ? ocfF.v : null;
  const runway = cash != null && ocf != null && ocf < 0 ? +(cash / (Math.abs(ocf) / 12)).toFixed(1) : null;
  const sic = parseInt(sub.root.sic, 10) || 0;
  const publicFloat = await floatAt(cik, asOfMs);
  const publicDays = firstFiled ? (asOfMs - Date.parse(firstFiled)) / 86400000 : null;
  const preRevenue = !(sic >= 6000 && sic <= 6799) && (!revF || revF.v == null || revF.v < 1000000);
  const inputs = {
    asOf: asOfMs, analysts: null, instPct: null, advDollars: null, price: null,
    publicDays, mediaReal90: null, mediaError: true, promoHit: "",
    officer502, reverseSplit: false, dilutionYoY: null,
    goingConcern: null, toxicFin: null, shelf, cash,
    cashUnit: cashF ? cashF.unit : null, cashEnd: cashF ? cashF.end : "",
    runway, preRevenue, staleFinancials: stale, sic, publicFloat,
    revUSD: revF && revF.unit === "USD" ? revF.v : null, fl,
  };
  return computeScore(inputs);
}

// ---- controls: same-era 10-K filers from the EDGAR full index ----
async function controlsForYear(year, exclude, n, rngSeed) {
  const txt = await cachedText("idx-" + year + ".txt", "https://www.sec.gov/Archives/edgar/full-index/" + year + "/QTR2/form.idx");
  const ciks = [];
  for (const line of txt.split("\n")) {
    if (!/^10-K\s/.test(line)) continue;
    const m = line.match(/\s(\d{4,10})\s+\d{4}-\d{2}-\d{2}\s/);
    if (m) ciks.push(m[1]);
  }
  // deterministic pseudo-shuffle keyed by label so reruns are stable
  let s = rngSeed;
  const rand = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const picked = [];
  const tried = new Set();
  while (picked.length < n && tried.size < Math.min(ciks.length, 400)) {
    const c = ciks[Math.floor(rand() * ciks.length)];
    if (tried.has(c)) continue;
    tried.add(c);
    if (!exclude.has(String(parseInt(c, 10)))) picked.push(String(parseInt(c, 10)));
  }
  return picked;
}

// Real CSV parsing — company names contain commas ("Foo, Inc.").
function parseCsv(text) {
  const rows = []; let row = [], field = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') inQ = false;
      else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (ch !== "\r") field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

async function main() {
  const gt = parseCsv(fs.readFileSync(path.join(__dirname, "ground_truth.csv"), "utf8").trim()).slice(1)
    .map((p) => ({ cik: p[0], ticker: p[1], name: p[2], firm: p[3], date: p[4], source: p[5] }))
    // Alliance Advisors labels are proxy-SOLICITATION engagements (DEF 14A
    // boilerplate), a different product — excluding keeps the label = "bought
    // investor-relations services".
    .filter((l) => l.cik && /^\d{4}-\d{2}-\d{2}$/.test(l.date || "") && l.date >= "2005-01-01" && l.firm !== "Alliance Advisors");
  // stable sample
  gt.sort((a, b) => (a.cik + a.date < b.cik + b.date ? -1 : 1));
  const labels = gt.filter((_, i) => i % Math.max(1, Math.ceil(gt.length / MAX_LABELS)) === 0).slice(0, MAX_LABELS);
  const labeledCiks = new Set(gt.map((l) => l.cik));
  console.log(`labels: ${gt.length} total, scoring ${labels.length}; controls ${CONTROLS_PER}/label`);
  const rows = [];
  let done = 0;
  for (const l of labels) {
    const T = Date.parse(l.date);
    try {
      const sub = await submissionsAll(l.cik);
      if (!sub) { done++; continue; }
      const at30 = await scoreAt(l.cik, T - 30 * 86400000, sub);
      const at365 = await scoreAt(l.cik, T - 365 * 86400000, sub);
      rows.push({ kind: "label", cik: l.cik, ticker: l.ticker, firm: l.firm, date: l.date, when: "T-30", ...flat(at30) });
      rows.push({ kind: "label", cik: l.cik, ticker: l.ticker, firm: l.firm, date: l.date, when: "T-365", ...flat(at365) });
      const year = Math.min(2026, Math.max(2005, +l.date.slice(0, 4)));
      const ctrls = await controlsForYear(year, labeledCiks, CONTROLS_PER, parseInt(l.cik, 10) + year);
      for (const c of ctrls) {
        try {
          const csub = await submissionsAll(c);
          if (!csub) continue;
          const cs = await scoreAt(c, T - 30 * 86400000, csub);
          rows.push({ kind: "control", cik: c, ticker: "", firm: l.firm, date: l.date, when: "T-30", ...flat(cs) });
        } catch (e) { /* skip control */ }
      }
    } catch (e) { console.log("skip", l.cik, String(e.message || e).slice(0, 80)); }
    done++;
    if (done % 20 === 0) console.log(`progress ${done}/${labels.length}, panel rows ${rows.length}`);
  }
  const cols = ["kind", "cik", "ticker", "firm", "date", "when", "score", "tier", "need", "vis", "trig", "inter", "ability", "timing", "topSignals"];
  const esc = (v) => { const s = String(v == null ? "" : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  fs.writeFileSync(path.join(__dirname, "panel.csv"), [cols.join(",")].concat(rows.map((r) => cols.map((c) => esc(r[c])).join(","))).join("\n"));
  console.log(`WROTE backtest/panel.csv (${rows.length} rows)`);
}
function flat(r) {
  return { score: r.score, tier: r.tier, need: r.need, vis: r.vis, trig: r.trig, inter: r.inter, ability: r.ability, timing: r.timing, topSignals: (r.matched || []).slice(0, 4).join("; ") };
}
main().catch((e) => { console.error(e); process.exit(1); });
