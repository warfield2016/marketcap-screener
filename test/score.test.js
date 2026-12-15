const test = require("node:test");
const assert = require("node:assert/strict");
const { computeScore } = require("../lib/score");

const asOf = Date.parse("2026-07-15");
const day = (n) => new Date(asOf - n * 86400000).toISOString().slice(0, 10);
const score = (inp) => computeScore({ asOf, cashUnit: "USD", ...inp });

test("score is need x ability x timing, capped at 100", () => {
  const r = score({ analysts: 0, cash: 8e6, fl: { regLast: day(20) } });
  assert.equal(r.score, Math.min(100, Math.round(r.need * r.ability * r.timing)));
  const hot = score({
    analysts: 0, instPct: 2, advDollars: 1e5, publicDays: 100, mediaReal90: 0, mediaError: false,
    cash: 3e7, shelf: day(30), publicFloat: 2e7, revUSD: 5e7, officer502: "cxo-hire",
    fl: { deficiency: day(10), regLast: day(20), officerChangeLast: day(60), raiseClosed270: day(30), effectLast: day(5) },
  });
  assert.equal(hot.score, 100);
  assert.equal(hot.tier, "Hot");
});

test("visibility points are capped at 40", () => {
  const r = score({ analysts: 0, instPct: 1, advDollars: 1e4, publicDays: 200, mediaReal90: 0, mediaError: false });
  assert.equal(r.vis, 40);
});

test("missing analyst data is not treated as zero coverage", () => {
  assert.equal(score({ analysts: null }).vis, 0);
  assert.equal(score({ analysts: 0 }).vis, 14);
});

test("a trigger loses points as it ages", () => {
  const at = (n) => score({ cash: 8e6, fl: { deficiency: day(n) } }).trig;
  assert.ok(at(10) > at(90));
  assert.equal(at(200), 0);
});

test("a raise is a weaker lead in its first week than a month later", () => {
  const at = (n) => score({ fl: { raiseClosed270: day(n) } }).timing;
  assert.ok(at(2) < at(30));
});

test("bankruptcy, deregistration and blank-check companies score zero", () => {
  for (const inp of [{ fl: { bankruptcy: day(5) } }, { fl: { dereg: day(5) } }, { sic: 6770 }]) {
    const r = score({ analysts: 0, cash: 3e7, ...inp });
    assert.equal(r.score, 0);
    assert.equal(r.tier, "Avoid");
  }
});

test("a live registration lifts a low-cash company, but not one with toxic financing", () => {
  const fl = { regLast: day(20) };
  assert.equal(score({ cash: 1e6, fl }).ability, 0.7);
  assert.equal(score({ cash: 1e6, fl, toxicFin: day(30) }).ability, 0.5);
});

test("a Form 25 notice is a caution, not a disqualifier", () => {
  const r = score({ analysts: 0, cash: 8e6, price: 2, fl: { form25: day(10) } });
  assert.ok(r.score > 0);
  assert.ok(r.cautions.some((c) => c.includes("Form 25")));
});

test("the timing multiplier stays between 0.6 and 1.25", () => {
  assert.equal(score({}).timing, 0.6);
  const r = score({ publicDays: 90, officer502: "cxo-hire", fl: { deficiency: day(5), regLast: day(5), officerChangeLast: day(60) } });
  assert.ok(r.timing <= 1.25);
});
