import type { MarketQuote } from "../types.ts";
import { normalCdf, impliedScore } from "../model/pricing.ts";

/**
 * Predict pm-AMM (Solana) market source — READ-ONLY, wired to the
 * official `@pm-amm/sdk` against devnet.
 *
 * Facts pinned from the official docs/repo (sparkfun-labs/pm-amm,
 * read 2026-12-03 — packages/sdk/README.md, doc/api-reference.md, and
 * the program's own Rust in anchor/programs/pm_amm/src/):
 *
 *  - One program id runs on devnet + mainnet; devnet collateral is a
 *    mock USDC mint with a faucet.
 *  - `PmAmmClient.readOnly(connection, programId, usdcMint)` needs no
 *    wallet; `fetchAllMarkets()` returns decoded Market accounts.
 *  - Spot price: P = Φ((y − x) / L_eff) over the virtual reserves
 *    x = reserve_yes, y = reserve_no (pm_math::price_from_reserves).
 *  - L_eff is NOT l_zero: the dynamic pm-AMM decays liquidity as
 *    L_eff = l_zero · sqrt(time_remaining_secs) with the remainder in
 *    raw seconds (pm_math::l_effective). The stored reserves were last
 *    scaled by the accrual mechanism at `last_accrual_ts` (accrual
 *    preserves price), so the reserves in a raw account read pair with
 *    L_eff evaluated at end_ts − last_accrual_ts — not at "now". Using
 *    l_zero, or L_eff at now, would misprice every market.
 *  - On-chain amounts are 6-dp micro units; x, y and l_zero share one
 *    scale, so the price ratio is unit-free and only the pool value
 *    needs the /1e6 conversion.
 *  - ENCODING (verified against live devnet accounts 2026-12-03):
 *    l_zero / reserves / cum_*_per_share are stored as I80F48
 *    fixed-point BITS in u128 fields — the numeric value is
 *    bits / 2^48, denominated in micro-USDC. Timestamps are plain
 *    unix seconds. (A BN#toNumber() on the raw bits throws ">53
 *    bits", which is how the first live probe found this.)
 *
 * The SDK is imported dynamically so the radar core (demo, tests,
 * Polymarket/Kalshi scan) stays dependency-free; only a live pm-AMM
 * fetch loads it.
 */

export const PMAMM_PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
export const PMAMM_DEVNET_USDC_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
export const DEFAULT_PMAMM_RPC_URL = "https://api.devnet.solana.com";
const MICRO = 1_000_000;

/** Structural view of a decoded Market account (SDK returns BN/PublicKey). */
export interface PmAmmMarketLike {
  name: string | number[] | Uint8Array;
  marketId?: unknown;
  reserveYes: unknown;
  reserveNo: unknown;
  lZero: unknown;
  startTs: unknown;
  endTs: unknown;
  lastAccrualTs: unknown;
  resolved: boolean;
}

export interface PmAmmMarketEntry {
  publicKey: string;
  account: PmAmmMarketLike;
}

/** BN / bigint / number -> number (BN#toString is decimal). */
export function toNum(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (v !== null && typeof v === "object") {
    const o = v as { toNumber?: () => number; toString?: () => string };
    if (typeof o.toNumber === "function") {
      try {
        return o.toNumber();
      } catch {
        // BN throws above 53 bits — fall through to the string path.
      }
    }
    if (typeof o.toString === "function") return Number(o.toString());
  }
  return Number(v);
}

/** 2^48 — the I80F48 fractional scale used by the program's amounts. */
export const FIXED_SCALE = 2 ** 48;

/** Decode an I80F48 fixed-point field (raw u128 bits) to its value. */
export function fixedToNum(v: unknown): number {
  return toNum(v) / FIXED_SCALE;
}

/** Decode the fixed 64-byte on-chain name (SDK also exports decodeName). */
export function decodeMarketName(name: string | number[] | Uint8Array): string {
  if (typeof name === "string") return name.replace(/\0+$/g, "").trim();
  const bytes = name instanceof Uint8Array ? name : Uint8Array.from(name);
  return new TextDecoder().decode(bytes).replace(/\0+$/g, "").trim();
}

/** L_eff = l_zero · sqrt(seconds remaining), the program's own formula. */
export function effectiveLiquidity(lZero: number, timeRemainingSecs: number): number {
  if (timeRemainingSecs <= 0) return 0;
  return lZero * Math.sqrt(timeRemainingSecs);
}

/** Spot YES price from a decoded market account, per the program's math. */
export function spotPrice(account: PmAmmMarketLike): number | undefined {
  const lZero = fixedToNum(account.lZero);
  if (!(lZero > 0)) return undefined;
  const endTs = toNum(account.endTs);
  const startTs = toNum(account.startTs);
  // Reserves pair with L_eff at the last accrual; before the first
  // accrual that is the market start. Anchor at the later of the two.
  const anchor = Math.max(toNum(account.lastAccrualTs), startTs);
  const lEff = effectiveLiquidity(lZero, endTs - anchor);
  if (!(lEff > 0)) return undefined;
  const x = fixedToNum(account.reserveYes);
  const y = fixedToNum(account.reserveNo);
  return normalCdf((y - x) / lEff);
}

/** Pool value V(P) = L_eff · phi(Phi^-1(P)), in whole USDC. */
export function poolValueUsd(account: PmAmmMarketLike, price: number): number {
  const lZero = fixedToNum(account.lZero);
  const endTs = toNum(account.endTs);
  const startTs = toNum(account.startTs);
  const anchor = Math.max(toNum(account.lastAccrualTs), startTs);
  const lEff = effectiveLiquidity(lZero, endTs - anchor);
  if (!(lEff > 0)) return 0;
  const u = impliedScore(price, 1, 1); // Phi^-1(price) via the shared inverse CDF
  const phi = Math.exp(-0.5 * u * u) / Math.sqrt(2 * Math.PI);
  return (lEff * phi) / MICRO;
}

export interface MapResult {
  quotes: MarketQuote[];
  /** Markets skipped (resolved / expired / no liquidity), with reason. */
  skipped: { marketId: string; reason: string }[];
}

/**
 * Map decoded devnet market accounts to unified quotes. Pure and
 * injectable so the mapping is unit-testable without a chain.
 */
export function mapMarketAccounts(
  entries: PmAmmMarketEntry[],
  now: Date,
): MapResult {
  const quotes: MarketQuote[] = [];
  const skipped: MapResult["skipped"] = [];
  const nowSecs = Math.floor(now.getTime() / 1000);
  for (const { publicKey, account } of entries) {
    if (account.resolved) {
      skipped.push({ marketId: publicKey, reason: "resolved" });
      continue;
    }
    const endTs = toNum(account.endTs);
    if (endTs <= nowSecs) {
      skipped.push({ marketId: publicKey, reason: "expired" });
      continue;
    }
    const price = spotPrice(account);
    if (price === undefined) {
      skipped.push({ marketId: publicKey, reason: "no liquidity (l_zero = 0 or past end)" });
      continue;
    }
    const question = decodeMarketName(account.name) || `pm-AMM market ${publicKey}`;
    quotes.push({
      venue: "pmamm",
      marketId: publicKey,
      // Provisional key; the cross-venue matcher may re-key on a match.
      eventKey: `pmamm-${publicKey}`,
      question,
      yesPrice: price,
      liquidityUsd: poolValueUsd(account, price),
      endDate: new Date(endTs * 1000).toISOString(),
      fetchedAt: now.toISOString(),
      url: `https://solscan.io/account/${publicKey}?cluster=devnet`,
    });
  }
  return { quotes, skipped };
}

export interface PmAmmSource {
  listQuotes(): Promise<MarketQuote[]>;
}

export interface PmAmmFetchResult extends MapResult {
  totalMarkets: number;
}

/** Live read-only fetch of all devnet pm-AMM markets via the SDK. */
export async function fetchPmAmmQuotes(
  rpcUrl: string = process.env.PMAMM_RPC_URL ?? DEFAULT_PMAMM_RPC_URL,
): Promise<PmAmmFetchResult> {
  const [{ Connection, PublicKey }, { PmAmmClient }] = await Promise.all([
    import("@solana/web3.js"),
    import("@pm-amm/sdk"),
  ]);
  const client = PmAmmClient.readOnly(
    new Connection(rpcUrl, "confirmed"),
    new PublicKey(PMAMM_PROGRAM_ID),
    new PublicKey(PMAMM_DEVNET_USDC_MINT),
  );
  const markets = await client.fetchAllMarkets();
  const entries: PmAmmMarketEntry[] = markets.map((m) => ({
    publicKey: m.publicKey.toBase58(),
    account: m.account as unknown as PmAmmMarketLike,
  }));
  const mapped = mapMarketAccounts(entries, new Date());
  return { ...mapped, totalMarkets: entries.length };
}

export class DevnetPmAmmSource implements PmAmmSource {
  private readonly rpcUrl?: string;
  constructor(rpcUrl?: string) {
    this.rpcUrl = rpcUrl;
  }
  async listQuotes(): Promise<MarketQuote[]> {
    return (await fetchPmAmmQuotes(this.rpcUrl)).quotes;
  }
}
