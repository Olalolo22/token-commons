import test from "node:test";
import assert from "node:assert/strict";
import {
  DEMO_ENGAGEMENT_PLAN,
  DEMO_GAP_DAYS_AGO,
  EMBEDDED_DEMO_MARKETS,
  buildBackdatedDemoSnapshots,
  isoDaysAgo,
} from "./seed-timeline";

const FIXED_NOW_MS = Date.parse("2026-12-14T15:30:00.000Z");

test("EMBEDDED_DEMO_MARKETS covers all five demo tokens with positive finite prices", () => {
  const expectedIds = [
    "solana",
    "jupiter-exchange-solana",
    "jito-governance-token",
    "pyth-network",
    "helium",
  ];
  for (const id of expectedIds) {
    const row = EMBEDDED_DEMO_MARKETS[id];
    assert.ok(row, `missing embedded demo market for ${id}`);
    assert.equal(row.id, id);
    assert.ok(
      row.current_price !== null && Number.isFinite(row.current_price) && row.current_price > 0,
      `invalid current_price for ${id}`,
    );
  }
});

test("buildBackdatedDemoSnapshots creates ~27 daily snapshots across 30 days with an honest 2-day gap", () => {
  const anchor = EMBEDDED_DEMO_MARKETS.solana;
  const snaps = buildBackdatedDemoSnapshots("SOL", anchor, FIXED_NOW_MS);

  // 29 historical days (days -29..-1) minus 2 deliberate gap days = 27 snapshots
  assert.equal(snaps.length, 29 - DEMO_GAP_DAYS_AGO.size);

  const daysAgoSet = new Set(snaps.map((s) => s.daysAgo));
  for (const gapDay of DEMO_GAP_DAYS_AGO) {
    assert.equal(daysAgoSet.has(gapDay), false, `gap day -${gapDay} should be omitted`);
  }

  // Strictly ascending timestamps, distinct UTC days, all prior to day 0, positive prices
  const utcDays = new Set<string>();
  let prevMs = -Infinity;
  for (const s of snaps) {
    const ms = Date.parse(s.retrievedAt);
    assert.ok(Number.isFinite(ms), "retrievedAt should be valid ISO");
    assert.ok(ms > prevMs, "snapshots should be strictly ascending in time");
    assert.ok(ms < FIXED_NOW_MS, "backdated snapshots must be strictly before now");
    prevMs = ms;

    const utcDay = s.retrievedAt.slice(0, 10);
    assert.equal(utcDays.has(utcDay), false, `duplicate UTC day ${utcDay}`);
    utcDays.add(utcDay);

    assert.ok(s.priceUsd > 0 && Number.isFinite(s.priceUsd));
    assert.equal(s.payload.current_price, s.priceUsd);
    assert.equal(s.observedAt, s.retrievedAt);
  }
});

test("buildBackdatedDemoSnapshots returns empty array if anchor price is missing or non-positive", () => {
  const broken = { ...EMBEDDED_DEMO_MARKETS.solana, current_price: null };
  assert.deepEqual(buildBackdatedDemoSnapshots("SOL", broken, FIXED_NOW_MS), []);

  const zero = { ...EMBEDDED_DEMO_MARKETS.solana, current_price: 0 };
  assert.deepEqual(buildBackdatedDemoSnapshots("SOL", zero, FIXED_NOW_MS), []);
});

test("DEMO_ENGAGEMENT_PLAN spreads activity across >=3 tokens and multiple UTC days with strict causal ordering", () => {
  const planByKey = new Map(DEMO_ENGAGEMENT_PLAN.map((p) => [p.takeKey, p]));
  const distinctDaysBySym = new Map<string, Set<string>>();

  for (const plan of DEMO_ENGAGEMENT_PLAN) {
    const takeIso = isoDaysAgo(FIXED_NOW_MS, plan.takeDaysAgo);
    const takeMs = Date.parse(takeIso);
    assert.ok(takeMs <= FIXED_NOW_MS, `${plan.takeKey} take timestamp must not be in the future`);

    if (!distinctDaysBySym.has(plan.sym)) distinctDaysBySym.set(plan.sym, new Set());
    distinctDaysBySym.get(plan.sym)!.add(takeIso.slice(0, 10));

    // Fork strictly after parent Take
    if (plan.parentTakeKey) {
      const parent = planByKey.get(plan.parentTakeKey);
      assert.ok(parent, `missing parent ${plan.parentTakeKey} for ${plan.takeKey}`);
      const parentMs = Date.parse(isoDaysAgo(FIXED_NOW_MS, parent.takeDaysAgo));
      assert.ok(
        takeMs > parentMs,
        `fork ${plan.takeKey} (${takeIso}) must be strictly after parent ${plan.parentTakeKey}`,
      );
    }

    // Endorsements strictly after Take and unique per (take, person)
    const seenEndorsers = new Set<number>();
    for (const e of plan.endorsements) {
      assert.equal(
        seenEndorsers.has(e.personIndex),
        false,
        `duplicate endorser ${e.personIndex} on ${plan.takeKey}`,
      );
      seenEndorsers.add(e.personIndex);

      const eIso = isoDaysAgo(FIXED_NOW_MS, e.daysAgo, e.offsetHours ?? 0);
      const eMs = Date.parse(eIso);
      assert.ok(eMs > takeMs, `endorsement on ${plan.takeKey} must be strictly after Take`);
      assert.ok(eMs <= FIXED_NOW_MS, `endorsement on ${plan.takeKey} must not be in the future`);
      distinctDaysBySym.get(plan.sym)!.add(eIso.slice(0, 10));
    }

    // Challenges strictly after Take
    for (const c of plan.challenges) {
      const cIso = isoDaysAgo(FIXED_NOW_MS, c.daysAgo, c.offsetHours ?? 0);
      const cMs = Date.parse(cIso);
      assert.ok(cMs > takeMs, `challenge on ${plan.takeKey} must be strictly after Take`);
      assert.ok(cMs <= FIXED_NOW_MS, `challenge on ${plan.takeKey} must not be in the future`);
      assert.ok(c.body.trim().length > 0, `challenge body on ${plan.takeKey} must be non-empty`);
      distinctDaysBySym.get(plan.sym)!.add(cIso.slice(0, 10));
    }
  }

  // At least 3 of the 5 tokens have multi-day activity
  const multiDayTokens = [...distinctDaysBySym.entries()].filter(([, days]) => days.size >= 3);
  assert.ok(
    multiDayTokens.length >= 3,
    `expected >=3 tokens with multi-day activity, got ${multiDayTokens.length}`,
  );
});
