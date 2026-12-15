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
