/**
 * Server-side credit operations shared by the routes and the NEAR AI proxy.
 */
import { computeBalance, questionsFor, SAFE_YIELD_PAYS_FOR_AI, usdToCredits, type CreditBalance } from "./ledger.ts";
import { INTENTS_ASSETS, SOLANA_USDC_ASSET } from "../agent/intentsAssets.ts";
import { clientIp, guestKey, trialLimits, trialState, type TrialState } from "./trial.ts";
import {
  averageQuestionUsd,
  trialUsageToday,
  listPurchases,
  purchasedUsd,
  setUsageCost,
  spendByDay,
  unpricedUsage,
  usageTotals,
  type Purchase,
} from "./db.ts";
import { holdsBadge } from "./badges.server.ts";
import { loadSafeSummary } from "../agent/safeSummary.server.ts";
import type { SafeSummary } from "../agent/safeSummary.ts";
import { DEFAULT_ADVISOR_MODEL } from "../advisor/models.ts";
import { TYPICAL_REQUEST_USD } from "../advisor/aiPool.ts";
import { boostCredits, type BoostCredits } from "./boostAllowance.server.ts";
import { isAptosAddress } from "../agent/aptosAgent.ts";

/** The wallet's Safe, or null when it cannot be read right now. */
async function safeOrNull(wallet: string, scanFees = false): Promise<SafeSummary | null> {
  // A native Aptos sign-in has no Solana Safe.
  if (isAptosAddress(wallet)) return null;
  try {
    return await loadSafeSummary(wallet, false, scanFees);
  } catch {
    return null;
  }
}

/** The wallet's AI budget from its Safe yield; 0 when the Safe cannot be read right now. */
export async function yieldBudgetUsd(wallet: string): Promise<number> {
  return (await safeOrNull(wallet))?.aiBudgetUsdc ?? 0;
}

/** USDC the Safe holds, idle or in Kamino. */
function safeDepositUsdc(safe: SafeSummary | null): number {
  return safe?.exists ? safe.idleUsdc + safe.kamino.valueUsdc : 0;
}

/**
 * Open chat (and its uncensored model) is for wallets with skin in the game: USDC in their Safe,
 * or credits they bought. Everyone else gets Yield Advisor.
 */
export async function openChatUnlocked(wallet: string): Promise<boolean> {
  if ((await purchasedUsd(wallet)) > 0) return true;
  if (safeDepositUsdc(await safeOrNull(wallet)) > 0) return true;
  const boost = await boostCredits(wallet);
  return Boolean(boost && (boost.eligible || boost.earnedCredits >= 1));
}

export const ONE_CLICK = "https://1click.chaindefuser.com/v0";
const SOLANA_USDC = SOLANA_USDC_ASSET;

/** What a buyer may pay with (shared with Safe deposits). Solana assets are sent by the connected wallet; others by hand. */
export const PAYMENT_ASSETS = INTENTS_ASSETS;

export function freeMonthlyUsd(): number {
  const value = Number(process.env.ADVISOR_FREE_USD_PER_MONTH ?? "0.05");
  return Number.isFinite(value) && value >= 0 ? value : 0.05;
}

/** Daily free allowance for Yield AI badge holders, in place of the monthly one: 10 credits a day (decided 2026-12-04). */
export function badgeFreeDailyUsd(): number {
  const value = Number(process.env.ADVISOR_BADGE_FREE_USD_PER_DAY ?? "0.1");
  return Number.isFinite(value) && value >= 0 ? value : 0.1;
}

/** Where purchases are paid to: USDC on Solana at `CREDITS_RECEIVER` unless configured otherwise. */
export function purchaseDestination(): { asset: string; recipient: string; decimals: number } | null {
  const recipient = process.env.CREDITS_RECEIVER?.trim();
  if (!recipient) return null;
  return { asset: process.env.CREDITS_DESTINATION_ASSET?.trim() || SOLANA_USDC, recipient, decimals: 6 };
}

/** Free-trial state for a visitor without a wallet session; null when there is no trial for them. */
export async function visitorTrial(request: Request): Promise<{ guest: string; state: TrialState } | null> {
  const guest = guestKey(clientIp(request));
  if (!guest) return null;
  const usage = await trialUsageToday(guest);
  return {
    guest,
    state: trialState({
      guestRequestsToday: usage.guestRequests,
      allGuestsUsdToday: usage.allGuestsUsd,
      limits: trialLimits(),
    }),
  };
}

/** Replace estimates with NEAR AI's billed cost for requests that have one by now. */
export async function reconcileCosts(): Promise<number> {
  const key = process.env.NEAR_AI_API_KEY?.trim();
  if (!key) return 0;
  const ids = await unpricedUsage(50);
  if (ids.length === 0) return 0;
  const response = await fetch("https://cloud-api.near.ai/v1/billing/costs", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ requestIds: ids }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return 0;
  const json = (await response.json()) as { requests?: { requestId: string; costNanoUsd: number }[] };
  let updated = 0;
  for (const row of json.requests ?? []) {
    if (Number.isFinite(row.costNanoUsd)) {
      await setUsageCost(row.requestId, row.costNanoUsd / 1e9);
      updated += 1;
    }
  }
  return updated;
}

export async function walletBalance(wallet: string): Promise<CreditBalance> {
  await reconcileCosts().catch(() => 0);
  return balanceFrom(wallet, await safeOrNull(wallet));
}

async function balanceFrom(wallet: string, safe: SafeSummary | null): Promise<CreditBalance> {
  const [purchased, spend, boost, badge] = await Promise.all([
    purchasedUsd(wallet),
    spendByDay(wallet),
    boostCredits(wallet),
    holdsBadge(wallet),
  ]);
  return computeBalance({
    freeMonthlyUsd: freeMonthlyUsd(),
    freeDailyUsd: badge ? badgeFreeDailyUsd() : 0,
    earnedUsd: boost?.earnedUsd ?? 0,
    // Not drawn on for now (decided 2026-12-03): the Safe's yield stays the user's. Set back to
    // `safe?.aiBudgetUsdc ?? 0` to let the performance fee pay for AI again.
    yieldUsd: SAFE_YIELD_PAYS_FOR_AI ? (safe?.aiBudgetUsdc ?? 0) : 0,
    purchasedUsd: purchased,
    spendByDay: spend,
    now: new Date(),
  });
}

export type ModelPrice = { model: string; inputUsdPerMillion: number; outputUsdPerMillion: number };

let priceCache: { at: number; price: ModelPrice } | null = null;

/** Public NEAR AI price of the primary advisor model (`GET /v1/models`), cached for an hour. */
export async function advisorModelPrice(): Promise<ModelPrice | null> {
  if (priceCache && Date.now() - priceCache.at < 60 * 60_000) return priceCache.price;
  try {
    const response = await fetch("https://cloud-api.near.ai/v1/models", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    const json = (await response.json()) as { data?: { id: string; pricing?: { input?: number; output?: number } }[] };
    const row = json.data?.find((m) => m.id === DEFAULT_ADVISOR_MODEL);
    if (!row?.pricing?.input || !row.pricing.output) return null;
    const price = { model: row.id, inputUsdPerMillion: row.pricing.input, outputUsdPerMillion: row.pricing.output };
    priceCache = { at: Date.now(), price };
    return price;
  } catch {
    return null;
  }
}

/** Until there is enough history: about two typical requests (one answer, one tool round). */
const FALLBACK_QUESTION_USD = 2 * TYPICAL_REQUEST_USD;
let questionCache: { at: number; usd: number } | null = null;

/** Measured average cost of one question (cached an hour), or the fallback. */
export async function questionUsd(): Promise<number> {
  if (questionCache && Date.now() - questionCache.at < 60 * 60_000) return questionCache.usd;
  const measured = await averageQuestionUsd().catch(() => null);
  const usd = measured?.usd ?? FALLBACK_QUESTION_USD;
  questionCache = { at: Date.now(), usd };
  return usd;
}

/** The balance in AI credits (one cent each), as both this app and the yieldai.app dashboard show it. */
export function creditsView(balance: CreditBalance, boost: BoostCredits | null, perQuestionUsd: number) {
  return {
    available: usdToCredits(balance.availableUsd),
    /** Free credits per period (`freePeriod`): a day for badge holders, else a month. */
    freeAllowance: usdToCredits(balance.freeAllowanceUsd),
    freePeriod: balance.freePeriod,
    /** Older dashboards read this; same number as `freeAllowance`. */
    freeMonthly: usdToCredits(balance.freeAllowanceUsd),
    freeLeft: usdToCredits(balance.freeLeftUsd),
    earned: usdToCredits(balance.earnedUsd),
    earnedLeft: usdToCredits(balance.earnedLeftUsd),
    yieldLeft: usdToCredits(balance.yieldLeftUsd),
    purchasedLeft: usdToCredits(Math.max(0, balance.purchasedLeftUsd)),
    perDay: boost ? Math.floor(boost.perDayCredits) : 0,
    nextExpiry: boost?.nextExpiry ?? null,
    questions: questionsFor(balance.availableUsd, perQuestionUsd),
    questionUsd: perQuestionUsd,
  };
}

/** What the available dollars buy on the primary model: output tokens, or typical advisor requests. */
export function estimateRemaining(availableUsd: number, price: ModelPrice | null) {
  return {
    model: price?.model ?? DEFAULT_ADVISOR_MODEL,
    outputTokens: price ? Math.floor((availableUsd / price.outputUsdPerMillion) * 1_000_000) : null,
    typicalRequests: Math.floor(availableUsd / TYPICAL_REQUEST_USD),
    typicalRequestUsd: TYPICAL_REQUEST_USD,
  };
}

export async function walletSummary(wallet: string): Promise<{
  balance: CreditBalance;
  purchases: Purchase[];
  usage: Awaited<ReturnType<typeof usageTotals>>;
  price: ModelPrice | null;
  remaining: ReturnType<typeof estimateRemaining>;
  /** Whether Open chat is unlocked: USDC in the Safe, a credited purchase, or Boost eligibility. */
  openChat: boolean;
  /** Yield AI Boost on Aptos: the owner it was checked for and the credits it earned. */
  boost: BoostCredits | null;
  /** The balance in AI credits: what people see here and on the yieldai.app dashboard. */
  credits: ReturnType<typeof creditsView>;
}> {
  // Billed costs first, so usage totals and the balance read the same numbers.
  await reconcileCosts().catch(() => 0);
  const safe = await safeOrNull(wallet, true);
  const [balance, purchases, usage, price, boost, perQuestion] = await Promise.all([
    balanceFrom(wallet, safe),
    listPurchases(wallet),
    usageTotals(wallet),
    advisorModelPrice(),
    boostCredits(wallet),
    questionUsd(),
  ]);
  const openChat =
    purchases.some((p) => p.credited) || safeDepositUsdc(safe) > 0 || Boolean(boost && (boost.eligible || boost.earnedCredits >= 1));
  return {
    balance,
    purchases,
    usage,
    price,
    remaining: estimateRemaining(balance.availableUsd, price),
    openChat,
    boost,
    credits: creditsView(balance, boost, perQuestion),
  };
}
