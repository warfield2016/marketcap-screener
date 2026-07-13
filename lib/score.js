// The scoring engine, extracted so production (api/signals.js) and the
// validation backtest score through ONE code path — eval/prod skew in the
// scorer would silently invalidate every backtest metric.
//
// computeScore(inputs) is pure: no fetches, no Date.now() except via
// inputs.asOf (epoch ms; the backtest passes historical pseudo-nows).
//
// score = round( NEED × ABILITY × TIMING ), capped at 100
//   NEED   = VISIBILITY theme (cap 40) + TRIGGER theme (cap 60, age-decayed)
//            + INTERACTIONS
//   ABILITY= 0.3–1.25 from cash / raise recency vs balance-sheet date / shelf
//   TIMING = 0.6–1.25 from per-trigger receptivity kernels, family-wise

function computeScore(inp) {
  const asOf = inp.asOf || Date.now();
  const daysAgo = (d) => (asOf - Date.parse(d)) / 86400000;
  const fl = inp.fl || {};
  const {
    analysts = null, instPct = null, advDollars = null, price = null,
    publicDays = null, mediaReal90 = null, mediaError = true, promoHit = "",
    officer502 = null, reverseSplit = false, dilutionYoY = null,
    goingConcern = null, toxicFin = null, shelf = "", cash = null,
    cashUnit = null, cashEnd = "", runway = null, preRevenue = false,
    staleFinancials = false, sic = 0, publicFloat = null, revUSD = null,
  } = inp;

  // ---- NEED: visibility theme (cap 40) + trigger theme (cap 60) ----
  const matched = [];
  let vis = 0, trig = 0;
  const V = (pts, label) => { vis += pts; matched.push(label + " (+" + pts + ")"); };
  const decayed = (base, dateStr, horizon) => { if (!dateStr) return 0; const f = 1 - daysAgo(dateStr) / horizon; return f > 0 ? Math.round(base * f * 10) / 10 : 0; };
  const T = (base, dateStr, horizon, label) => { const p = decayed(base, dateStr, horizon); if (p >= 0.5) { trig += p; matched.push(label + " (+" + Math.round(p) + ")"); } };

  if (analysts === 0) V(14, "Zero sell-side coverage");
  else if (analysts != null && analysts <= 2) V(8, "Thin coverage (" + analysts + " analysts)");
  if (instPct != null && instPct < 10) V(9, "Institutional ownership <10% (" + instPct + "%)");
  else if (instPct != null && instPct < 25) V(5, "Institutional ownership <25% (" + instPct + "%)");
  if (advDollars != null && advDollars < 250000) V(8, "Dollar volume <$250K/day ($" + Math.round(advDollars / 1000) + "K)");
  else if (advDollars != null && advDollars < 1000000) V(4, "Dollar volume <$1M/day");
  if (!mediaError && mediaReal90 === 0) V(6, "No earned media coverage in 90d");
  else if (!mediaError && mediaReal90 <= 2) V(3, "Thin media coverage (" + mediaReal90 + " earned stories/90d)");
  if (publicDays != null && publicDays <= 540) V(12, "Newly public (~" + Math.round(publicDays / 30) + " mo)");
  else if (publicDays != null && publicDays <= 1100) V(6, "Public <3 years");
  vis = Math.min(40, vis);

  T(12, fl.deficiency, 180, "Listing deficiency 8-K 3.01 (" + fl.deficiency + ")");
  if (officer502 === "cxo-hire") T(10, fl.officerChangeLast, 365, "New CEO/CFO appointed (8-K 5.02 " + fl.officerChangeLast + ")");
  else if (officer502 === "cxo-exit") T(7, fl.officerChangeLast, 365, "CEO/CFO departure (8-K 5.02 " + fl.officerChangeLast + ") — successor incoming");
  else if (officer502 === "unknown") T(3, fl.officerChangeLast, 365, "Officer 8-K 5.02 (unclassified)");
  T(8, fl.regLast, 550, "Live registration S-1/S-3 (" + (fl.regLast || "") + ")");
  if ((fl.takedownMonthsCount || 0) >= 3) T(4, fl.takedownLast, 365, "Serial ATM/424B5 takedowns (" + fl.takedownMonthsCount + " months)");
  // Item 3.02 unregistered sale — a financing-activity trigger only. It does
  // NOT flow into ABILITY (proceeds unproven: could be a note conversion).
  if (fl.unregSale270) T(3, fl.unregSale270, 300, "Unregistered equity sale 8-K 3.02 (" + fl.unregSale270 + ") — private placement/conversion");
  if (fl.lateFilings >= 1) T(5, fl.lateLast, 365, "Late filing NT (" + fl.lateFilings + "x)");
  T(3, fl.auditorChange, 365, "Auditor change 8-K 4.01");
  T(3, fl.restatement, 365, "Restatement 8-K 4.02");
  if (reverseSplit) { trig += 4; matched.push("Reverse split — uplist/compliance prep (+4)"); }
  if ((fl.officerChange || 0) >= 5) { trig += 3; matched.push("Leadership churn (" + fl.officerChange + " 5.02s/24mo) (+3)"); }
  if (goingConcern && shelf) T(4, goingConcern, 520, "Going concern + live shelf — must build demand");
  if (fl.effectLast) T(6, fl.effectLast, 180, "Registration declared effective (EFFECT " + fl.effectLast + ")");
  trig = Math.min(60, trig);

  // Interaction terms (each gated on both halves):
  let inter = 0;
  const I = (pts, label) => { inter += pts; matched.push(label + " (+" + pts + ")"); };
  if (fl.deficiency && daysAgo(fl.deficiency) <= 270 && cash != null && cashUnit === "USD" && cash >= 5e6)
    I(8, "Deficiency + $" + (cash / 1e6).toFixed(0) + "M cash — can afford the cure");
  if (analysts === 0 && revUSD != null && revUSD >= 10e6)
    I(8, "Zero coverage + real revenue ($" + (revUSD / 1e6).toFixed(0) + "M) — coverable story");
  if (fl.raiseClosed270 && !mediaError && mediaReal90 === 0)
    I(6, "Raise closed + zero earned media — money and silence");
  const babyShelf = !!(publicFloat != null && publicFloat < 75e6 && shelf);
  if (babyShelf)
    I(8, "Baby shelf: float $" + (publicFloat / 1e6).toFixed(0) + "M <$75M + live S-3 — cap growth raises legal raise capacity");

  const need = Math.min(100, Math.round(vis + trig + inter));

  // ---- TIMING (0.6–1.25): receptivity kernels, combined family-wise ----
  const dsince = (d) => (d ? daysAgo(d) : null);
  const kRaise = (t) => (t == null ? 0 : t < 7 ? 0.5 : t <= 90 ? 1 : Math.pow(2, -(t - 90) / 90));
  const kOfficer = (t, kind) => {
    if (t == null || !kind || kind === "director-only") return 0;
    const base = t < 30 ? t / 30 : t <= 120 ? 1 : Math.pow(2, -(t - 120) / 60);
    return kind === "cxo-exit" ? base * 0.7 : kind === "unknown" ? base * 0.4 : base;
  };
  const kDeficiency = (t) => {
    if (t == null) return 0;
    const deadline = reverseSplit ? 360 : 180;
    if (t > deadline) return 0;
    return t <= 60 ? 1 : 1 - 0.75 * ((t - 60) / (deadline - 60));
  };
  const kDebut = (t) => (t == null ? 0 : t < 30 ? 0.4 : t <= 180 ? 1 : Math.pow(2, -(t - 180) / 180));
  const kPlateau = (t, plateau, half) => (t == null ? 0 : t <= plateau ? 1 : Math.pow(2, -(t - plateau) / half));
  const famFinancing = Math.max(
    kRaise(dsince(fl.raiseClosed270)),
    0.6 * kRaise(dsince(fl.unregSale270)),
    kPlateau(dsince(fl.regLast), 180, 120),
    kPlateau(dsince(fl.effectLast), 45, 45),
    0.8 * kPlateau(dsince(fl.takedownLast), 90, 90),
    goingConcern && shelf ? 0.7 * kPlateau(dsince(goingConcern), 180, 180) : 0
  );
  const famGovernance = kOfficer(dsince(fl.officerChangeLast), officer502);
  const famCompliance = Math.max(
    kDeficiency(dsince(fl.deficiency)),
    0.6 * kPlateau(dsince(fl.lateLast), 90, 90),
    0.5 * kPlateau(dsince(fl.auditorChange), 90, 90),
    0.5 * kPlateau(dsince(fl.restatement), 90, 90)
  );
  const famDebut = kDebut(publicDays);
  const windowOpen = 1 - (1 - famFinancing) * (1 - famGovernance) * (1 - famCompliance) * (1 - famDebut);
  const timing = +(0.6 + 0.65 * windowOpen).toFixed(2);

  // ---- ABILITY (0.3-1.25 multiplier) ----
  let ability; const abilityNotes = [];
  if (cash == null) { ability = 0.9; abilityNotes.push("cash unknown"); }
  else if (cashUnit && cashUnit !== "USD") { ability = 0.9; abilityNotes.push("non-USD reporter (" + cashUnit + " " + (cash / 1e6).toFixed(1) + "M cash — unconverted)"); }
  else if (cash >= 20e6) { ability = 1.1; abilityNotes.push("cash $" + (cash / 1e6).toFixed(0) + "M"); }
  else if (cash >= 5e6) { ability = 1.0; abilityNotes.push("cash $" + (cash / 1e6).toFixed(1) + "M"); }
  else if (cash >= 2e6) { ability = 0.8; abilityNotes.push("cash only $" + (cash / 1e6).toFixed(1) + "M"); }
  else { ability = 0.5; abilityNotes.push("cash <$2M"); }
  const raiseAfterBS = !!(fl.raiseClosed270 && cashEnd && fl.raiseClosed270 > cashEnd);
  if (raiseAfterBS) { ability = Math.max(ability, 1.0) + 0.15; abilityNotes.push("raise closed " + fl.raiseClosed270 + " after last balance sheet — cash tier floored"); }
  else if (fl.raiseClosed270) { ability += 0.05; abilityNotes.push("raise closed " + fl.raiseClosed270 + " (already reflected in cash)"); }
  if (shelf) { ability += 0.05; abilityNotes.push("live shelf (" + shelf + ")"); }
  if (runway != null && runway < 6 && !fl.raiseClosed270 && !shelf) { ability *= 0.55; abilityNotes.push("runway <6mo with no financing path"); }
  if (goingConcern && !fl.raiseClosed270 && !shelf) { ability *= 0.7; abilityNotes.push("going concern with no financing path"); }
  // Ground-truth floor (2026-07 review of 9 companies, n=9 so modest):
  // low-cash companies with a LIVE financing path (registration/shelf/EFFECT/
  // closed raise) do buy IR — they fund retainers from raise proceeds, not
  // operating cash. The cash tier alone was scoring confirmed buyers 0.50-0.56.
  // toxicFin gate: a live registration can be a RESALE S-1 registering
  // noteholders' conversion shares (zero company proceeds) — with toxic-paper
  // language on file, the "financing path" is likely the noteholder's exit,
  // not fundable cash, so the floor must not rescue those shells.
  const financingPath = !!(shelf || fl.regLast || fl.effectLast || fl.raiseClosed270);
  if (financingPath && !toxicFin && ability < 0.7) { ability = 0.7; abilityNotes.push("live financing path — retainer fundable from raise proceeds (ability floored at 0.7)"); }
  ability = Math.max(0.3, Math.min(1.25, +ability.toFixed(2)));

  // ---- CAUTIONS ----
  const cautions = [];
  if (goingConcern) cautions.push("Going-concern doubt (" + goingConcern + ")");
  if (toxicFin) cautions.push("Variable-conversion (toxic) financing language (" + toxicFin + ")");
  if (dilutionYoY != null && dilutionYoY >= 100) cautions.push("Dilution ≥100% YoY (" + dilutionYoY + "%)");
  if (runway != null && runway < 6) cautions.push("Runway <6mo (" + runway + ")");
  if ((fl.lateFilings || 0) >= 2) cautions.push("Serial late filer (" + fl.lateFilings + " NTs)");
  if (price != null && price < 1) cautions.push("Sub-$1 stock ($" + price + ")");
  if (staleFinancials) cautions.push("Financials stale >15mo — delinquent or dark");
  if (preRevenue && (cash == null || cash < 2e6)) cautions.push("Pre-revenue with minimal cash — shell risk");
  if (promoHit) cautions.push("Paid-promotion footprint (" + promoHit + ") — check §17(b) history before pitching");
  if (fl.resale424B3) cautions.push("Resale registration 424B3 live (" + fl.resale424B3 + ") — dilution overhang, not company proceeds");
  if (fl.form25) cautions.push("Form 25 delisting notice (" + fl.form25 + ")" + (price != null ? " — common still shows a live price; likely a warrant/class delisting, verify which security" : " — verify which security class"));

  // ---- Hard disqualifiers ----
  const isSpac = sic === 6770;
  let score, tier;
  if (fl.bankruptcy) { score = 0; tier = "Avoid"; cautions.unshift("Bankruptcy 8-K 1.03 (" + fl.bankruptcy + ")"); }
  else if (fl.dereg) { score = 0; tier = "Avoid"; cautions.unshift("Class deregistration Form 15 (" + fl.dereg + ") — going dark"); }
  else if (isSpac) { score = 0; tier = "Avoid"; cautions.unshift("Blank-check SPAC (SIC 6770) — pre-deal SPACs don't buy IR; watch for the de-SPAC super 8-K (items 2.01+5.06)"); }
  else {
    score = Math.min(100, Math.round(need * ability * timing));
    tier = score >= 60 ? "Hot" : score >= 40 ? "Warm" : score >= 22 ? "Watch" : "Low";
  }

  return {
    score, tier, need, vis, trig: +trig.toFixed(1), inter,
    ability, abilityNotes, timing,
    timingWindows: { financing: +famFinancing.toFixed(2), governance: +famGovernance.toFixed(2), compliance: +famCompliance.toFixed(2), marketDebut: +famDebut.toFixed(2) },
    matched, cautions, isSpac, babyShelf,
  };
}

module.exports = { computeScore };
