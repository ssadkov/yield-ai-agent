/**
 * Advisor credit ledger in Neon Postgres (`DATABASE_URL`, set by the Neon integration on Vercel).
 * Without `DATABASE_URL` credits are off: the proxy keeps working without a wallet session and
 * only the key's `spend_limit` caps spending.
 *
 * Holds no prompts or answers: wallets, NEAR AI inference ids with their cost, and 1-Click purchases.
 */
import { neon } from "@neondatabase/serverless";
import { monthKey, type DaySpend } from "./ledger.ts";

type Sql = ReturnType<typeof neon>;

let sqlClient: Sql | null = null;
let schemaReady: Promise<void> | null = null;

export function creditsEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

function sql(): Sql {
  if (!sqlClient) {
    const url = process.env.DATABASE_URL?.trim();
    if (!url) throw new Error("DATABASE_URL is not configured");
    sqlClient = neon(url);
  }
  return sqlClient;
}

async function ready(): Promise<Sql> {
  const db = sql();
  schemaReady ??= (async () => {
    await db`create table if not exists advisor_usage (
      inference_id text primary key,
      wallet text not null,
      estimated_usd numeric not null,
      cost_usd numeric,
      created_at timestamptz not null default now()
    )`;
    await db`create index if not exists advisor_usage_wallet on advisor_usage (wallet, created_at)`;
    await db`alter table advisor_usage
             add column if not exists model text,
             add column if not exists prompt_tokens integer,
             add column if not exists completion_tokens integer,
             add column if not exists reasoning_tokens integer`;
    await db`create table if not exists advisor_purchases (
      deposit_address text primary key,
      wallet text not null,
      amount_usd numeric not null,
      origin_asset text not null,
      amount_in text not null,
      deadline timestamptz,
      status text not null default 'PENDING_DEPOSIT',
      credited boolean not null default false,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`;
    await db`create index if not exists advisor_purchases_wallet on advisor_purchases (wallet)`;
    await db`create table if not exists safe_fee_scan (
      safe text primary key,
      realized_raw numeric not null default 0,
      cursor text,
      updated_at timestamptz not null default now()
    )`;
  })().catch((error) => {
    schemaReady = null;
    throw error;
  });
  await schemaReady;
  return db;
}

type Row = Record<string, unknown>;
const rows = (result: unknown) => result as Row[];

export async function recordUsage(
  wallet: string,
  inferenceId: string,
  estimatedUsd: number,
  model: string | null = null
): Promise<void> {
  const db = await ready();
  await db`insert into advisor_usage (inference_id, wallet, estimated_usd, model)
           values (${inferenceId}, ${wallet}, ${estimatedUsd}, ${model})
           on conflict (inference_id) do nothing`;
}

/** Token counts read by the proxy from the completion's final stream chunk. */
export async function setUsageTokens(
  inferenceId: string,
  tokens: { promptTokens: number; completionTokens: number; reasoningTokens: number }
): Promise<void> {
  const db = await ready();
  await db`update advisor_usage
           set prompt_tokens = ${tokens.promptTokens},
               completion_tokens = ${tokens.completionTokens},
               reasoning_tokens = ${tokens.reasoningTokens}
           where inference_id = ${inferenceId}`;
}

export type TokenTotals = {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  usd: number;
};

/** This UTC month's and all-time requests, tokens and dollars for one wallet. */
export async function usageTotals(wallet: string): Promise<{ month: TokenTotals; total: TokenTotals }> {
  const db = await ready();
  const result = rows(
    await db`select
        (created_at at time zone 'UTC') >= date_trunc('month', now() at time zone 'UTC') as this_month,
        count(*) as requests,
        coalesce(sum(prompt_tokens), 0) as prompt_tokens,
        coalesce(sum(completion_tokens), 0) as completion_tokens,
        coalesce(sum(reasoning_tokens), 0) as reasoning_tokens,
        coalesce(sum(coalesce(cost_usd, estimated_usd)), 0) as usd
      from advisor_usage where wallet = ${wallet} group by 1`
  );
  const empty = (): TokenTotals => ({ requests: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, usd: 0 });
  const month = empty();
  const total = empty();
  for (const r of result) {
    const row: TokenTotals = {
      requests: Number(r.requests),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      reasoningTokens: Number(r.reasoning_tokens),
      usd: Number(r.usd),
    };
    for (const key of Object.keys(total) as (keyof TokenTotals)[]) total[key] += row[key];
    if (r.this_month) for (const key of Object.keys(month) as (keyof TokenTotals)[]) month[key] += row[key];
  }
  return { month, total };
}

/** Today's (UTC) requests by one trial visitor, and dollars spent by all trial visitors. */
export async function trialUsageToday(guest: string): Promise<{ guestRequests: number; allGuestsUsd: number }> {
  const db = await ready();
  const [row] = rows(
    await db`select count(*) filter (where wallet = ${guest}) as mine,
                    coalesce(sum(coalesce(cost_usd, estimated_usd)), 0) as usd
             from advisor_usage
             where wallet like 'guest:%'
               and created_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'`
  );
  return { guestRequests: Number(row?.mine ?? 0), allGuestsUsd: Number(row?.usd ?? 0) };
}

/** The wallet's spend per UTC day (the ledger groups days into months where the monthly allowance applies). */
export async function spendByDay(wallet: string): Promise<DaySpend[]> {
  const db = await ready();
  const result = rows(
    await db`select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
                    sum(coalesce(cost_usd, estimated_usd)) as usd
             from advisor_usage where wallet = ${wallet} group by 1`
  );
  return result.map((r) => ({ day: String(r.day), usd: Number(r.usd) }));
}

export async function purchasedUsd(wallet: string): Promise<number> {
  const db = await ready();
  const [row] = rows(
    await db`select coalesce(sum(amount_usd), 0) as usd from advisor_purchases where wallet = ${wallet} and credited`
  );
  return Number(row?.usd ?? 0);
}

/** Usage rows still priced by estimate, oldest first, at least 20 s old so billing has them. */
export async function unpricedUsage(limit = 50): Promise<string[]> {
  const db = await ready();
  const result = rows(
    await db`select inference_id from advisor_usage
             where cost_usd is null and inference_id not like 'img:%' and created_at < now() - interval '20 seconds'
             order by created_at limit ${limit}`
  );
  return result.map((r) => String(r.inference_id));
}

export async function setUsageCost(inferenceId: string, costUsd: number): Promise<void> {
  const db = await ready();
  await db`update advisor_usage set cost_usd = ${costUsd} where inference_id = ${inferenceId}`;
}

export type Purchase = {
  depositAddress: string;
  wallet: string;
  amountUsd: number;
  originAsset: string;
  amountIn: string;
  deadline: string | null;
  status: string;
  credited: boolean;
  createdAt: string;
};

function toPurchase(r: Row): Purchase {
  return {
    depositAddress: String(r.deposit_address),
    wallet: String(r.wallet),
    amountUsd: Number(r.amount_usd),
    originAsset: String(r.origin_asset),
    amountIn: String(r.amount_in),
    deadline: r.deadline ? new Date(String(r.deadline)).toISOString() : null,
    status: String(r.status),
    credited: Boolean(r.credited),
    createdAt: new Date(String(r.created_at)).toISOString(),
  };
}

export async function insertPurchase(p: Omit<Purchase, "status" | "credited" | "createdAt">): Promise<void> {
  const db = await ready();
  await db`insert into advisor_purchases (deposit_address, wallet, amount_usd, origin_asset, amount_in, deadline)
           values (${p.depositAddress}, ${p.wallet}, ${p.amountUsd}, ${p.originAsset}, ${p.amountIn}, ${p.deadline})`;
}

export async function getPurchase(depositAddress: string): Promise<Purchase | null> {
  const db = await ready();
  const [row] = rows(await db`select * from advisor_purchases where deposit_address = ${depositAddress}`);
  return row ? toPurchase(row) : null;
}

export async function listPurchases(wallet: string): Promise<Purchase[]> {
  const db = await ready();
  return rows(
    await db`select * from advisor_purchases where wallet = ${wallet} order by created_at desc limit 20`
  ).map(toPurchase);
}

/** Record a 1-Click status; credit the purchase exactly once when it reaches SUCCESS. */
export async function updatePurchaseStatus(depositAddress: string, status: string): Promise<Purchase | null> {
  const db = await ready();
  const [row] = rows(
    await db`update advisor_purchases
             set status = ${status}, updated_at = now(), credited = credited or ${status === "SUCCESS"}
             where deposit_address = ${depositAddress}
             returning *`
  );
  return row ? toPurchase(row) : null;
}

export { monthKey };

/** Fees a Safe has paid to the treasury so far (USDC base units) and the last transaction scanned. */
export async function getFeeScan(safe: string): Promise<{ realizedRaw: bigint; cursor: string | null; updatedAt: number } | null> {
  const db = await ready();
  const [row] = rows(await db`select realized_raw, cursor, updated_at from safe_fee_scan where safe = ${safe}`);
  if (!row) return null;
  return {
    realizedRaw: BigInt(String(row.realized_raw).split(".")[0]),
    cursor: row.cursor ? String(row.cursor) : null,
    updatedAt: new Date(String(row.updated_at)).getTime(),
  };
}

/**
 * Add fees found after `fromCursor`, up to `toCursor`. Only applies when nobody advanced the cursor
 * in the meantime, so two concurrent scans never count the same transaction twice.
 */
export async function advanceFeeScan(safe: string, fromCursor: string | null, toCursor: string | null, addRaw: bigint): Promise<boolean> {
  const db = await ready();
  if (fromCursor === null) {
    const inserted = rows(
      await db`insert into safe_fee_scan (safe, realized_raw, cursor) values (${safe}, ${addRaw.toString()}, ${toCursor})
               on conflict (safe) do nothing returning safe`
    );
    if (inserted.length > 0) return true;
  }
  const updated = rows(
    await db`update safe_fee_scan
             set realized_raw = realized_raw + ${addRaw.toString()}, cursor = ${toCursor}, updated_at = now()
             where safe = ${safe} and cursor is not distinct from ${fromCursor}
             returning safe`
  );
  return updated.length > 0;
}

/**
 * Average cost of one question over the last 30 days, all wallets: one question is a burst of
 * requests (a tool call adds one) from the same wallet, split where the gap exceeds 20 seconds.
 * Null without enough data.
 */
export async function averageQuestionUsd(): Promise<{ usd: number; questions: number } | null> {
  const db = await ready();
  const [row] = rows(
    await db`with r as (
               select created_at, coalesce(cost_usd, estimated_usd) as usd,
                      lag(created_at) over (partition by wallet order by created_at) as prev
               from advisor_usage
               where created_at > now() - interval '30 days'
             )
             select coalesce(sum(usd), 0) as usd,
                    count(*) filter (where prev is null or created_at - prev > interval '20 seconds') as questions
             from r`
  );
  const questions = Number(row?.questions ?? 0);
  const usd = Number(row?.usd ?? 0);
  return questions >= 20 && usd > 0 ? { usd: usd / questions, questions } : null;
}
