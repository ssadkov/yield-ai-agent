/**
 * Yield AI Boost season badges (soulbound NFTs on Aptos) for a signed-in wallet, read from the main
 * app's public `/api/badges?owner=`. Holders get a daily free allowance instead of the monthly one
 * (decided 2026-12-04, see `badgeFreeDailyUsd`).
 *
 * Badges are soulbound and rarely change, so a "holds one" answer is cached for a day and a "holds
 * none" for ten minutes (each miss is one indexer read on yieldai.app). A failed read is not cached
 * and counts as no badge, so the wallet falls back to the monthly allowance for that request.
 */
import { PRODUCTION_HOST } from "../agent/aptosDerived.ts";
import { boostOwner } from "./boostAllowance.server.ts";

const HOLDER_CACHE_MS = 24 * 60 * 60_000;
const NONE_CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; holds: boolean }>();

/** Whether this wallet's Aptos owner holds at least one Yield AI badge; null when it cannot be read. */
export async function holdsBadge(wallet: string): Promise<boolean | null> {
  const owner = boostOwner(wallet);
  if (!owner) return false;
  const hit = cache.get(owner);
  if (hit && Date.now() - hit.at < (hit.holds ? HOLDER_CACHE_MS : NONE_CACHE_MS)) return hit.holds;
  const origin = process.env.YIELD_AI_API_ORIGIN?.trim() || `https://${PRODUCTION_HOST}`;
  try {
    const response = await fetch(`${origin}/api/badges?owner=${encodeURIComponent(owner)}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const json = (await response.json()) as { badges?: unknown };
    const holds = Array.isArray(json.badges) && json.badges.length > 0;
    cache.set(owner, { at: Date.now(), holds });
    return holds;
  } catch {
    return null;
  }
}
