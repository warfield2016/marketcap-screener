// Local dev harness: serves the static pages and mounts every api/*.js
// Vercel-style handler at /api/<name>, so the whole app runs with plain
// `node dev-server.js` (no vercel CLI needed). Not used in deployment.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3210;
const API = {};
for (const f of fs.readdirSync(path.join(__dirname, "api"))) {
  if (f.endsWith(".js")) API["/api/" + f.slice(0, -3)] = require("./api/" + f);
}
// Mirror the vercel.json rewrites so legacy paths work locally too.
const REWRITES = {
  "/api/analysts": ["/api/market", { kind: "analysts" }],
  "/api/inst": ["/api/market", { kind: "inst" }],
  "/api/short": ["/api/market", { kind: "short" }],
  "/api/volume": ["/api/market", { kind: "volume" }],
  "/api/deficient": ["/api/lists", { kind: "deficient" }],
  "/api/ipos": ["/api/lists", { kind: "ipos" }],
  "/api/otc": ["/api/lists", { kind: "otc" }],
  "/api/visibility": ["/api/market", { kind: "visibility" }],
  "/api/profile": ["/api/market", { kind: "profile" }],
  "/api/holders": ["/api/market", { kind: "holders" }],
};

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, "http://localhost");
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (o) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(o)); return res; };
    res.send = (s) => { res.end(typeof s === "string" ? s : String(s)); return res; };

    let route = u.pathname, extraQuery = null;
    if (REWRITES[route]) { extraQuery = REWRITES[route][1]; route = REWRITES[route][0]; }
    if (API[route]) {
      req.query = Object.assign(Object.fromEntries(u.searchParams), extraQuery || {});
      try {
        await API[route](req, res);
      } catch (e) {
        if (!res.headersSent) res.status(500).json({ error: "handler crashed", detail: String((e && e.stack) || e) });
      }
      return;
    }
    const p = u.pathname === "/" ? "/index.html" : u.pathname;
    const file = path.join(__dirname, path.normalize(p).replace(/^([.][.][/\\])+/, ""));
    const hidden = path.relative(__dirname, file).split(path.sep).some((x) => x.startsWith("."));
    if (!hidden && file.startsWith(__dirname + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.setHeader("Content-Type", MIME[path.extname(file)] || "application/octet-stream");
      return res.end(fs.readFileSync(file));
    }
    res.status(404).send("not found");
  })
  .listen(PORT, "127.0.0.1", () => console.log("dev server on http://localhost:" + PORT));
