const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");

for (const page of ["index.html", "leads.html", "report.html"]) {
  const html = read(page);

  test(page + " links only to local files that exist", () => {
    const local = [...html.matchAll(/(?:href|src)="(\/[^"?#+']*)"/g)].map((m) => m[1]).filter((u) => u !== "/");
    assert.ok(local.includes("/assets/app.css") && local.includes("/favicon.ico"));
    for (const u of local) assert.ok(fs.existsSync(path.join(root, u)), u + " is missing");
  });

  test(page + " has valid inline scripts and unique ids", () => {
    const start = html.indexOf("<script>\n") + 9;
    new vm.Script(html.slice(start, html.lastIndexOf("</script>")));
    const ids = [...html.slice(0, start).matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(ids).size, ids.length);
  });
}

// The band maths lives in the page, so run just that part of its script.
test("size chart converts between dollars and position", () => {
  const js = read("index.html");
  const at = js.indexOf("const LO=");
  const ctx = vm.createContext({});
  vm.runInContext(js.slice(at, js.indexOf("const band=")) + ";this.t={pos,capAt,bandText,SIZES,NOMAX}", ctx);
  const { pos, capAt, bandText, SIZES, NOMAX } = ctx.t;
  for (const m of [10, 50, 300, 2000, 10000, 200000]) assert.equal(capAt(pos(m)), m);
  assert.equal(capAt(0), 0);
  assert.equal(capAt(1), NOMAX);
  for (let i = 1; i < SIZES.length; i++) assert.equal(SIZES[i][1], SIZES[i - 1][2]);
  assert.equal(bandText(10, 300), "worth $10M to $300M");
  assert.equal(bandText(0, 50), "worth up to $50M");
  assert.equal(bandText(200000, NOMAX), "worth $200B or more");
});

// Runs the API with a fake NASDAQ: reply(exchange, callNumber) is the JSON body.
async function screen(reply, ms = 27000) {
  const m = { exports: {} }, calls = {};
  const fake = async (url) => {
    const ex = new URL(url).searchParams.get("exchange");
    calls[ex] = (calls[ex] || 0) + 1;
    const n = calls[ex];
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => reply(ex, n) };
  };
  new Function("module", "exports", "require", "fetch", read("api/screener.js").replace("+ 27000", "+ " + ms))(m, m.exports, require, fake);
  const res = { setHeader() {}, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; } };
  await m.exports({ query: { min: "0", max: "100000000" } }, res);
  return res;
}
const rowsFor = (ex) => ({ data: { rows: [{ symbol: ex.toUpperCase(), name: ex + " Inc.", marketCap: "5000000" }] } });

test("screener gives up when NASDAQ stalls halfway through a reply", async () => {
  const res = await screen(() => new Promise(() => {}), 50);
  assert.equal(res.code, 502);
  assert.match(res.body.detail, /stopped responding/);
});

test("screener retries an exchange that comes back empty, and never hides it", async () => {
  const once = await screen((ex, n) => (ex === "nyse" && n === 1 ? { data: null } : ex === "amex" && n === 1 ? { data: { rows: [{ symbol: "A", marketCap: "" }] } } : rowsFor(ex)));
  assert.equal(once.code, 200);
  assert.equal(once.body.count, 3);
  const always = await screen((ex) => (ex === "nyse" ? { data: null } : rowsFor(ex)));
  assert.equal(always.code, 502);
  assert.match(always.body.detail, /no companies for NYSE/);
});

// A blank capture compresses to almost nothing; a drawn icon or picture does not.
test("icon and share images are not blank", () => {
  for (const [f, min] of [["assets/apple-touch-icon.png", 2000], ["assets/share.png", 20000], ["favicon.ico", 500]])
    assert.ok(fs.statSync(path.join(root, f)).size > min, f + " looks blank");
});
