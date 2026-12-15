// Vercel serverless function: GET /api/screener
// Pulls the NASDAQ stock screener (covers NASDAQ, NYSE and NYSE American/AMEX),
// filters by market-cap range, returns JSON (or CSV with ?format=csv).
//
// Query params:
//   min        minimum market cap in $millions (default 10)
//   max        maximum market cap in $millions (default 300)
//   exchanges  comma list of nasdaq,nyse,amex (default all three)
//   sector     optional exact sector name (case-insensitive)
//   format     "json" (default) or "csv"

const EXCHANGE_LABEL = { nasdaq: "NASDAQ", nyse: "NYSE", amex: "AMEX" };

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.nasdaq.com/market-activity/stocks/screener",
  Origin: "https://www.nasdaq.com",
};

const OUTPUT_COLUMNS = [
  "Symbol", "Company", "Exchange", "MarketCap", "MarketCap_Display",
  "LastSale", "Sector", "Industry", "Country", "IPOYear", "NasdaqURL",
];

function parseMoney(v) {
  if (v == null) return null;
  let s = String(v).trim();
  if (["", "NA", "N/A", "--", "—"].includes(s)) return null;
  s = s.replace(/\$/g, "").replace(/,/g, "").trim();
  if (s === "" || s === "0" || s === "0.00") return s.startsWith("0") ? 0 : null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function humanCap(v) {
  if (v == null) return "";
  if (v >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return "$" + (v / 1e6).toFixed(1) + "M";
  return "$" + Math.round(v).toLocaleString("en-US");
}

function extractRows(payload) {
  const d = (payload && payload.data) || {};
  if (Array.isArray(d.rows)) return d.rows;
  if (d.table && Array.isArray(d.table.rows)) return d.table.rows;
  return [];
}

async function fetchT(url, opts, ms) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms || 10000);
  try { return await fetch(url, Object.assign({ signal: c.signal }, opts || {})); }
  finally { clearTimeout(t); }
}

// Best-effort: grab Akamai cookies from the screener page so the API call
// looks like it came from a real browser session.
async function warmCookies() {
  try {
    const r = await fetchT(
      "https://www.nasdaq.com/market-activity/stocks/screener",
      { headers: BROWSER_HEADERS }, 8000
    );
    const jar =
      (r.headers.getSetCookie && r.headers.getSetCookie()) ||
      (r.headers.get("set-cookie") ? [r.headers.get("set-cookie")] : []);
    return jar.map((c) => c.split(";")[0]).join("; ");
  } catch (_) {
    return "";
  }
}

// fetchT only limits the wait for headers; NASDAQ sometimes stalls mid-body.
function within(promise, ms) {
  let t;
  const limit = new Promise((_, no) => { t = setTimeout(() => no(new Error("NASDAQ stopped responding")), Math.max(0, ms)); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(t));
}

async function fetchExchange(ex, cookie, deadline) {
  const url =
    "https://api.nasdaq.com/api/screener/stocks?tableonly=true&download=true&exchange=" +
    ex;
  const headers = Object.assign({}, BROWSER_HEADERS);
  if (cookie) headers.Cookie = cookie;
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetchT(url, { headers }, 9000);
      if (r.ok) {
        // Now and then an exchange comes back 200 but with nothing usable. No
        // exchange is empty, so retry, then fail rather than quietly leave it out.
        const rows = extractRows(await within(r.json(), deadline - Date.now()));
        if (rows.some((x) => parseMoney(x.marketCap != null ? x.marketCap : x.marketcap) > 0)) return rows;
        lastErr = new Error("NASDAQ sent no companies for " + EXCHANGE_LABEL[ex]);
      } else {
        lastErr = new Error("upstream HTTP " + r.status + " for " + ex);
        lastErr.status = r.status;
      }
      if (!r.ok && r.status < 500 && r.status !== 403 && r.status !== 429) break;
    } catch (e) { lastErr = e; }
    if (Date.now() + 2000 > deadline) break;
    await new Promise((s) => setTimeout(s, 600));
  }
  throw lastErr || new Error("fetch failed for " + ex);
}

function toCSV(rows) {
  const esc = (v) => {
    let s = String(v == null ? "" : v);
    if (/^[=+\-@]/.test(s)) s = "'" + s; // Excel formula-injection guard
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [OUTPUT_COLUMNS.join(",")];
  for (const r of rows) lines.push(OUTPUT_COLUMNS.map((c) => esc(r[c])).join(","));
  return lines.join("\n");
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  const q = req.query || {};
  const minM = parseFloat(q.min);
  const maxM = parseFloat(q.max);
  const min = (Number.isFinite(minM) ? minM : 10) * 1e6;
  const max = (Number.isFinite(maxM) ? maxM : 300) * 1e6;
  const sector = (q.sector || "").trim().toLowerCase();
  const format = (q.format || "json").toLowerCase();

  let exchanges = String(q.exchanges || "nasdaq,nyse,amex")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => EXCHANGE_LABEL[s]);
  if (!exchanges.length) exchanges = ["nasdaq", "nyse", "amex"];

  try {
    const deadline = Date.now() + 27000; // inside the 30 s maxDuration
    const cookie = await warmCookies();
    const results = await Promise.all(
      exchanges.map(async (ex) => ({ ex, rows: await fetchExchange(ex, cookie, deadline) }))
    );

    const seen = new Set();
    const out = [];
    let excludedNoCap = 0;
    for (const { ex, rows } of results) {
      for (const raw of rows) {
        const sym = (raw.symbol || "").trim();
        if (!sym || seen.has(sym)) continue;
        // Warrants/units/rights are never IR leads — the underlying common is.
        if (/\b(warrants?|rights?|units?)\b/i.test(raw.name || "")) continue;
        const cap = parseMoney(raw.marketCap != null ? raw.marketCap : raw.marketcap);
        if (cap == null || cap <= 0) { excludedNoCap++; continue; }
        if (cap < min || cap > max) continue;
        const sec = (raw.sector || "").trim();
        if (sector && sec.toLowerCase() !== sector) continue;
        seen.add(sym);
        out.push({
          Symbol: sym,
          Company: (raw.name || "").trim(),
          Exchange: EXCHANGE_LABEL[ex],
          MarketCap: cap,
          MarketCap_Display: humanCap(cap),
          LastSale: (raw.lastsale || "").trim(),
          Sector: sec,
          Industry: (raw.industry || "").trim(),
          Country: (raw.country || "").trim(),
          IPOYear: (raw.ipoyear || "").trim(),
          NasdaqURL: raw.url ? "https://www.nasdaq.com" + raw.url : "",
        });
      }
    }
    out.sort((a, b) => b.MarketCap - a.MarketCap);

    if (format === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="nasdaq_screen_' + (q.min || 10) + "-" + (q.max || 300) + 'M.csv"'
      );
      return res.status(200).send(toCSV(out));
    }

    // The page's whole-market load takes ~7 s cold, so the CDN may answer it with
    // a copy up to a day old while it fetches a new one. The page shows the
    // data's time and reloads once if the copy is old.
    const wholeMarket = min <= 0 && max >= 1e14;
    res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=" + (wholeMarket ? 86400 : 3600));
    return res.status(200).json({
      count: out.length,
      min,
      max,
      exchanges: exchanges.map((e) => EXCHANGE_LABEL[e]),
      excludedNoCap,
      generatedAt: new Date().toISOString(),
      rows: out,
    });
  } catch (e) {
    return res.status(502).json({
      error: "Could not load data from NASDAQ.",
      detail: String((e && e.message) || e),
      upstreamStatus: (e && e.status) || null,
      hint:
        "NASDAQ may be blocking this server's IP address. Try again in a moment, " +
        "or use the local Python tool, which fetches over your own connection.",
    });
  }
};
