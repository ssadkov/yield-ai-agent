/**
 * Yield AI Boost participants spend the AI credits they earned: from Season 3 (2026-11-17) one
 * credit per cent of Grain, each lapsing six months after the hour that earned it. yieldai.app's
 * Boost API counts them (`aiCredits`) and shows the same number on the dashboard; this ledger
 * subtracts what the wallet spent (see `computeBalance`). Decided 2026-12-03: one balance, in
 * credits, replacing the earlier "30 days of Grain a month" allowance.
 *
 * The owner is the Aptos account whose agents Boost counts: a native Aptos wallet signs in as
 * itself; a Solana wallet maps to its derived Aptos account on yieldai.app (the address Phantom
 * uses there). Eligibility comes from the main app's public Boost API, cached for ten minutes.
 */
import { derivedAptosAddress, PRODUCTION_HOST } from "../agent/aptosDerived.ts";
import { CREDIT_USD } from "./ledger.ts";
import { fetchAptosAgent, isAptosAddress, type AptosAgentState } from "../agent/aptosAgent.ts";
import { isSolanaAddress } from "./session.ts";

const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; state: AptosAgentState | null }>();

/** Share of the earned Boost credits this ledger honours: `ADVISOR_BOOST_GRAIN_SHARE`, default 1; 0 turns it off. */
export function boostGrainShare(): number {
  const value = Number(process.env.ADVISOR_BOOST_GRAIN_SHARE ?? "1");
  return Number.isFinite(value) && value >= 0 ? value : 1;
}

/** The Aptos owner Boost knows this signed-in wallet as. */
export function boostOwner(wallet: string): string | null {
  if (isAptosAddress(wallet)) return wallet.toLowerCase();
  if (isSolanaAddress(wallet)) return derivedAptosAddress(wallet, PRODUCTION_HOST);
  return null;
}

export async function boostState(wallet: string): Promise<AptosAgentState | null> {
  const owner = boostOwner(wallet);
  if (!owner) return null;
  const hit = cache.get(owner);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.state;
  const origin = process.env.YIELD_AI_API_ORIGIN?.trim() || `https://${PRODUCTION_HOST}`;
  try {
    const state = await fetchAptosAgent(owner, origin);
    cache.set(owner, { at: Date.now(), state });
    return state;
  } catch {
    // The main app is down: no allowance this time, but do not cache the failure.
    return null;
  }
}

export type BoostCredits = {
  owner: string;
  /** Earning Boost now (and so new credits). */
  eligible: boolean;
  /** Credits earned and still valid, before spending. */
  earnedCredits: number;
  earnedUsd: number;
  perDayCredits: number;
  nextExpiry: string | null;
};

/** Boost AI credits this wallet earned (ten-minute cache), or null when Boost cannot be read. */
export async function boostCredits(wallet: string): Promise<BoostCredits | null> {
  const state = await boostState(wallet);
  if (!state) return null;
  const share = boostGrainShare();
  const earnedCredits = state.boost.aiCredits * share;
  return {
    owner: state.owner,
    eligible: state.boost.eligible,
    earnedCredits,
    earnedUsd: earnedCredits * CREDIT_USD,
    perDayCredits: state.boost.aiCreditsPerDay * share,
    nextExpiry: state.boost.aiCreditsNextExpiry,
  };
}
