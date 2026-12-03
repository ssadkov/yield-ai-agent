/**
 * Advisor credit balance for one wallet, in dollars of NEAR AI usage.
 *
 * Shown to people in AI credits: one credit is one cent of NEAR AI usage (`CREDIT_USD`). The
 * dashboard's Boost card and this ledger show the same number.
 *
 * Sources, in the order they are spent:
 * 1. a monthly free allowance funded by the staked AI pool;
 * 2. AI credits earned in Yield AI Boost (Season 3 on: one per cent of Grain, each lapsing six months
 *    after the hour that earned it; counted by yieldai.app's Boost API);
 * 3. the wallet's own Safe yield: the performance fee the Safe program has taken (realized) and accrued on its Kamino
 *    gain (collected on exit, so it is granted before it is realized);
 * 4. credits bought through NEAR Intents 1-Click.
 * Spending is the real NEAR AI cost of each request (or an estimate until billing reports it).
 * Only what a month spends above the free allowance draws on earned Boost credits, then yield, then
 * purchases, so paid credits are used last.
 *
 * Known gap: earned credits drop out after six months while spending is counted for all time, so from
 * 2027-05-17 (first Season 3 credits lapse) a long-time user's balance reads slightly low. Fix before then.
 */

/**
 * Whether the Solana Safe's performance fee is spent on AI (pool 3 above). Off since 2026-12-03:
 * the fee is still taken on-chain, but AI credits come from Boost, the free allowance and purchases.
 * Page copy, the advisor's knowledge and its tools read this flag, so turning it on restores them.
 */
export const SAFE_YIELD_PAYS_FOR_AI = false;

/** Dollars of NEAR AI usage per AI credit. */
export const CREDIT_USD = 0.01;

/** Whole credits for a dollar amount, rounded down (never shows more than there is). */
export function usdToCredits(usd: number): number {
  return Number.isFinite(usd) && usd > 0 ? Math.floor(usd / CREDIT_USD + 1e-9) : 0;
}

/** Average questions a person can still ask: each question is about `questionUsd`. */
export function questionsFor(availableUsd: number, questionUsd: number): number {
  return questionUsd > 0 && availableUsd > 0 ? Math.floor(availableUsd / questionUsd) : 0;
}

export type MonthSpend = { month: string; usd: number };

export type CreditBalance = {
  freeMonthlyUsd: number;
  freeLeftUsd: number;
  /** Boost AI credits earned and still valid, in dollars. */
  earnedUsd: number;
  earnedLeftUsd: number;
  yieldUsd: number;
  yieldLeftUsd: number;
  purchasedUsd: number;
  purchasedLeftUsd: number;
  spentThisMonthUsd: number;
  availableUsd: number;
};

/** "YYYY-MM" in UTC. */
export function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

export function computeBalance(input: {
  freeMonthlyUsd: number;
  /** Boost AI credits earned and still valid, in dollars (credits × CREDIT_USD). */
  earnedUsd?: number;
  /** Accrued performance fee on the wallet's Safe yield, in dollars. */
  yieldUsd?: number;
  purchasedUsd: number;
  spendByMonth: readonly MonthSpend[];
  now: Date;
}): CreditBalance {
  const { freeMonthlyUsd, purchasedUsd, spendByMonth, now } = input;
  const yieldUsd = Math.max(0, input.yieldUsd ?? 0);
  const earnedUsd = Math.max(0, input.earnedUsd ?? 0);
  const current = monthKey(now);
  let paidUsed = 0;
  let spentThisMonth = 0;
  for (const row of spendByMonth) {
    const usd = Math.max(0, row.usd);
    paidUsed += Math.max(0, usd - freeMonthlyUsd);
    if (row.month === current) spentThisMonth += usd;
  }
  const freeLeft = Math.max(0, freeMonthlyUsd - spentThisMonth);
  const fromEarned = Math.min(paidUsed, earnedUsd);
  const earnedLeft = earnedUsd - fromEarned;
  const afterEarned = paidUsed - fromEarned;
  const fromYield = Math.min(afterEarned, yieldUsd);
  const yieldLeft = yieldUsd - fromYield;
  const purchasedLeft = purchasedUsd - (afterEarned - fromYield);
  return {
    freeMonthlyUsd,
    freeLeftUsd: freeLeft,
    earnedUsd,
    earnedLeftUsd: earnedLeft,
    yieldUsd,
    yieldLeftUsd: yieldLeft,
    purchasedUsd,
    purchasedLeftUsd: purchasedLeft,
    spentThisMonthUsd: spentThisMonth,
    availableUsd: freeLeft + earnedLeft + yieldLeft + Math.max(0, purchasedLeft),
  };
}

/** Upper bound reserved before a request is forwarded; replaced by the billed cost later. */
export function estimateRequestUsd(maxTokens: number, outputUsdPerMillion = 0.5, inputUsd = 0.001): number {
  return inputUsd + (maxTokens * outputUsdPerMillion) / 1_000_000;
}

/**
 * Purchase sizes: any amount from $1 to $50, to the cent. The 1-Click route cost is small
 * (2026-11-11, paying with Solana USDC: $1 of credits cost 1.020 USDC, $5 cost 5.061).
 */
export const PURCHASE_OPTIONS_USD = [1, 5, 10, 20] as const;
export const MIN_PURCHASE_USD = 1;
export const MAX_PURCHASE_USD = 50;

/**
 * A purchase amount in the destination token's base units (USDC: 6 decimals), or null when it is
 * not a whole number of cents within MIN..MAX. Exact: `1.1` is 110 cents, never 1.0999….
 */
export function purchaseAmountUnits(amountUsd: unknown, decimals = 6): { usd: number; units: string } | null {
  const value = typeof amountUsd === "number" ? amountUsd : typeof amountUsd === "string" && amountUsd.trim() ? Number(amountUsd) : NaN;
  if (!Number.isFinite(value) || decimals < 2) return null;
  const cents = Math.round(value * 100);
  if (Math.abs(value * 100 - cents) > 1e-6) return null;
  if (cents < MIN_PURCHASE_USD * 100 || cents > MAX_PURCHASE_USD * 100) return null;
  return { usd: cents / 100, units: String(BigInt(cents) * BigInt(10) ** BigInt(decimals - 2)) };
}
