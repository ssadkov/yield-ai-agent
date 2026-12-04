// Run with `pnpm test` (Node's built-in runner; Node 22.18+ strips the types).
import assert from "node:assert/strict";
import { test } from "node:test";
import { computeBalance, dayKey, estimateRequestUsd, monthKey, purchaseAmountUnits, questionsFor, usdToCredits } from "./ledger.ts";

test("purchase amounts: any cents from $1 to $50", () => {
  assert.deepEqual(purchaseAmountUnits(1), { usd: 1, units: "1000000" });
  assert.deepEqual(purchaseAmountUnits("2.5"), { usd: 2.5, units: "2500000" });
  assert.deepEqual(purchaseAmountUnits(1.1), { usd: 1.1, units: "1100000" });
  assert.deepEqual(purchaseAmountUnits(50), { usd: 50, units: "50000000" });
  assert.equal(purchaseAmountUnits(0.99), null);
  assert.equal(purchaseAmountUnits(50.01), null);
  assert.equal(purchaseAmountUnits(1.005), null);
  assert.equal(purchaseAmountUnits("abc"), null);
  assert.equal(purchaseAmountUnits(""), null);
  assert.equal(purchaseAmountUnits(null), null);
  assert.equal(purchaseAmountUnits(Infinity), null);
});

const now = new Date("2026-11-11T10:00:00Z");

test("new wallet gets the free allowance only", () => {
  const b = computeBalance({ freeMonthlyUsd: 0.05, purchasedUsd: 0, spendByDay: [], now });
  assert.equal(b.freeLeftUsd, 0.05);
  assert.equal(b.availableUsd, 0.05);
});

test("free allowance is used before purchased credits", () => {
  const b = computeBalance({
    freeMonthlyUsd: 0.05,
    purchasedUsd: 1,
    spendByDay: [{ day: "2026-11-01", usd: 0.03 }],
    now,
  });
  assert.equal(b.purchasedLeftUsd, 1);
  assert.ok(Math.abs(b.freeLeftUsd - 0.02) < 1e-12);
  assert.ok(Math.abs(b.availableUsd - 1.02) < 1e-12);
});

test("spend above the allowance comes from purchases, each month on its own", () => {
  const b = computeBalance({
    freeMonthlyUsd: 0.05,
    purchasedUsd: 1,
    spendByDay: [
      { day: "2026-10-01", usd: 0.25 },
      { day: "2026-11-01", usd: 0.1 },
    ],
    now,
  });
  // October: 0.20 paid; November: 0.05 paid, free allowance used up.
  assert.ok(Math.abs(b.purchasedLeftUsd - 0.75) < 1e-12);
  assert.equal(b.freeLeftUsd, 0);
  assert.ok(Math.abs(b.availableUsd - 0.75) < 1e-12);
});

test("overspent wallet has nothing available", () => {
  const b = computeBalance({ freeMonthlyUsd: 0, purchasedUsd: 0.1, spendByDay: [{ day: "2026-11-01", usd: 0.2 }], now });
  assert.equal(b.availableUsd, 0);
  assert.ok(b.purchasedLeftUsd < 0);
});

test("Safe yield pays before purchased credits", () => {
  // October 0.25 spent → 0.20 above the allowance; November 0.10 → 0.05 above. 0.25 paid in total.
  const b = computeBalance({
    freeMonthlyUsd: 0.05,
    yieldUsd: 0.15,
    purchasedUsd: 1,
    spendByDay: [
      { day: "2026-10-01", usd: 0.25 },
      { day: "2026-11-01", usd: 0.1 },
    ],
    now,
  });
  assert.equal(b.yieldLeftUsd, 0);
  assert.ok(Math.abs(b.purchasedLeftUsd - 0.9) < 1e-12);
  assert.ok(Math.abs(b.availableUsd - 0.9) < 1e-12);
});

test("unspent Safe yield adds to what is available", () => {
  const b = computeBalance({ freeMonthlyUsd: 0.05, yieldUsd: 3.4, purchasedUsd: 0, spendByDay: [], now });
  assert.ok(Math.abs(b.availableUsd - 3.45) < 1e-12);
  assert.equal(b.yieldLeftUsd, 3.4);
});

test("helpers", () => {
  assert.equal(monthKey(now), "2026-11");
  assert.ok(Math.abs(estimateRequestUsd(900) - 0.00145) < 1e-12);
});

test("earned Boost credits are spent after the free allowance and before purchases", () => {
  const b = computeBalance({
    freeMonthlyUsd: 0.05,
    earnedUsd: 2.06,
    purchasedUsd: 1,
    spendByDay: [
      { day: "2026-11-01", usd: 0.05 },
      { day: "2026-12-01", usd: 0.07 },
    ],
    now: new Date("2026-12-03T12:00:00Z"),
  });
  // December: 0.05 free, 0.02 from Boost credits; purchases untouched.
  assert.equal(b.freeLeftUsd, 0);
  assert.ok(Math.abs(b.earnedLeftUsd - 2.04) < 1e-12);
  assert.equal(b.purchasedLeftUsd, 1);
  assert.ok(Math.abs(b.availableUsd - 3.04) < 1e-12);
});

test("credits: one per cent, rounded down", () => {
  assert.equal(usdToCredits(2.06), 206);
  assert.equal(usdToCredits(2.0399), 203);
  assert.equal(usdToCredits(0.07), 7);
  assert.equal(usdToCredits(-1), 0);
  assert.equal(usdToCredits(Number.NaN), 0);
  assert.equal(questionsFor(2.04, 0.002), 1020);
  assert.equal(questionsFor(1, 0), 0);
});

test("badge holders get a daily allowance from BADGE_DAILY_FROM, each day on its own", () => {
  const b = computeBalance({
    freeMonthlyUsd: 0.05,
    freeDailyUsd: 0.1,
    dailyFrom: "2026-12-04",
    earnedUsd: 1,
    purchasedUsd: 0,
    spendByDay: [
      { day: "2026-12-01", usd: 0.08 }, // before the switch: monthly, 0.03 above
      { day: "2026-12-04", usd: 0.15 }, // 0.05 above the day's 0.10
      { day: "2026-12-05", usd: 0.04 }, // today, within it
    ],
    now: new Date("2026-12-05T09:00:00Z"),
  });
  assert.equal(b.freePeriod, "day");
  assert.equal(b.freeAllowanceUsd, 0.1);
  assert.ok(Math.abs(b.freeLeftUsd - 0.06) < 1e-12);
  assert.ok(Math.abs(b.earnedLeftUsd - 0.92) < 1e-12);
  assert.ok(Math.abs(b.availableUsd - 0.98) < 1e-12);
  assert.ok(Math.abs(b.spentThisMonthUsd - 0.27) < 1e-12);
});

test("without a badge the monthly allowance still applies", () => {
  const b = computeBalance({
    freeMonthlyUsd: 0.05,
    freeDailyUsd: 0,
    purchasedUsd: 0,
    spendByDay: [{ day: "2026-12-05", usd: 0.02 }],
    now: new Date("2026-12-05T09:00:00Z"),
  });
  assert.equal(b.freePeriod, "month");
  assert.ok(Math.abs(b.freeLeftUsd - 0.03) < 1e-12);
  assert.equal(dayKey(new Date("2026-12-05T23:59:59Z")), "2026-12-05");
});
