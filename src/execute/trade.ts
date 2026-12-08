import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient, solscanTxUrl, type SwapDirection } from "@pm-amm/sdk";
import { estimateSwapOutput } from "@pm-amm/sdk/math";
import type { Keypair } from "@solana/web3.js";
import type { MispricingSignal } from "../types.ts";
import {
  PMAMM_DEVNET_USDC_MINT,
  PMAMM_PROGRAM_ID,
  effectiveLiquidity,
  fixedToNum,
  spotPrice,
  toNum,
} from "../sources/pmamm.ts";
import { buildDemoProvider } from "./wallet.ts";

/**
 * One-tap follow-through: turn a radar signal into a real swap on the
 * pm-AMM program (devnet only). Amounts are small demo sizes; every
 * step is logged and the receipt carries the on-chain proof.
 */

export const MICRO = 1_000_000;
/** Default trade size: 10 mUSDC — enough to move a thin devnet pool. */
export const DEFAULT_TRADE_USDC = 10;
/** Max slippage the demo accepts on the swap (2% = 200 bps). */
export const DEFAULT_SLIPPAGE_BPS = 200;
/** A signal only counts as tradable while its market has this much life. */
export const MIN_REMAINING_SECS = 3600;

/** BUY_YES -> usdcToYes, BUY_NO -> usdcToNo (pure). */
export function directionForSignal(signal: MispricingSignal): SwapDirection {
  return signal.direction === "BUY_YES" ? "usdcToYes" : "usdcToNo";
}

/** Floor of the expected output after allowing `slippageBps` (pure). */
export function computeMinOut(expectedOutputMicro: number, slippageBps: number): number {
  if (!Number.isFinite(expectedOutputMicro) || expectedOutputMicro <= 0) {
    throw new Error(`cannot compute minOut for non-positive output ${expectedOutputMicro}`);
  }
  if (slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error(`slippage ${slippageBps} bps out of range`);
  }
  return Math.floor((expectedOutputMicro * (10_000 - slippageBps)) / 10_000);
}

export interface TradeCandidate {
  signal: MispricingSignal;
  reason: string;
}

/**
 * Pick the best pm-AMM signal to trade: venue must be pmamm, quote fresh,
 * confidence high, edge material. Returns the winner + why the rest lost,
 * or null when nothing is tradable right now (not an error — the radar
 * may simply find no opportunity).
 */
export function selectTradeSignal(
  signals: MispricingSignal[],
  opts: { minConfidence?: number; minNetEdge?: number } = {},
): TradeCandidate | null {
  const minConfidence = opts.minConfidence ?? 0.8;
  const minNetEdge = opts.minNetEdge ?? 0.05;
  const ranked = signals
    .filter((s) => s.venue === "pmamm")
    .filter((s) => !s.stale)
    .filter((s) => s.confidence >= minConfidence)
    .filter((s) => Math.abs(s.netEdge) >= minNetEdge)
    .sort((a, b) => Math.abs(b.netEdge) - Math.abs(a.netEdge));
  if (ranked.length === 0) return null;
  const signal = ranked[0];
  return {
    signal,
    reason:
      `top pm-AMM signal by |netEdge| (${(signal.netEdge * 100).toFixed(1)} pts, ` +
      `confidence ${(signal.confidence * 100).toFixed(0)}%, ${ranked.length} candidate(s))`,
  };
}

export function buildSigningClient(
  connection: Connection,
  keypair: Keypair,
): { client: PmAmmClient; provider: AnchorProvider } {
  const provider = buildDemoProvider(connection, keypair);
  const client = PmAmmClient.fromProvider(
    provider,
    new PublicKey(PMAMM_PROGRAM_ID),
    new PublicKey(PMAMM_DEVNET_USDC_MINT),
  );
  return { client, provider };
}

export interface TradeReceipt {
  marketPda: string;
  question: string;
  direction: SwapDirection;
  signalDirection: MispricingSignal["direction"];
  amountInUsdc: number;
  amountInMicro: number;
  expectedOutputMicro: number;
  expectedOutputTokens: number;
  minOutMicro: number;
  priceBefore: number;
  priceAfter: number;
  fairValue: number;
  netEdgePts: number;
  signature: string;
  solscanUrl: string;
  positionAfter: { yesTokens: number; noTokens: number; usdc: number };
  executedAt: string;
}

async function tokenBalance(
  connection: Connection,
  mint: PublicKey,
  owner: PublicKey,
): Promise<number> {
  const ata = await getAssociatedTokenAddress(mint, owner);
  try {
    const bal = await connection.getTokenAccountBalance(ata, "confirmed");
    return Number(bal.value.amount) / MICRO;
  } catch {
    return 0;
  }
}

/**
 * Execute one demo swap for a signal. Verifies the market is still live
 * and prices the swap off-chain first; aborts (no transaction) when the
 * expected output is implausible or the market is resolved/near expiry.
 */
export async function executeSignalTrade(
  client: PmAmmClient,
  connection: Connection,
  owner: PublicKey,
  signal: MispricingSignal,
  amountUsdc: number,
  slippageBps: number = DEFAULT_SLIPPAGE_BPS,
): Promise<TradeReceipt> {
  const marketPda = new PublicKey(signal.marketId);
  const account = await client.fetchMarket(marketPda);
  if (!account) throw new Error(`market ${signal.marketId} not found on devnet`);
  if (account.resolved) {
    throw new Error(`market ${signal.marketId} is already resolved — not tradable`);
  }
  const nowSecs = Math.floor(Date.now() / 1000);
  const endTs = toNum(account.endTs);
  if (endTs - nowSecs < MIN_REMAINING_SECS) {
    throw new Error(
      `market ${signal.marketId} expires in ${Math.round((endTs - nowSecs) / 60)} min — too close to trade`,
    );
  }

  const priceBefore = spotPrice(account as never);
  if (priceBefore === undefined) {
    throw new Error(`market ${signal.marketId} has no computable spot price`);
  }
  // Reserves pair with L_eff at the last accrual (see sources/pmamm.ts).
  const anchor = Math.max(toNum(account.lastAccrualTs), toNum(account.startTs));
  const lEff = effectiveLiquidity(fixedToNum(account.lZero), endTs - anchor);
  const reserveYes = fixedToNum(account.reserveYes);
  const reserveNo = fixedToNum(account.reserveNo);
  const direction = directionForSignal(signal);
  const side = direction === "usdcToYes" ? "yes" : "no";
  const amountInMicro = Math.round(amountUsdc * MICRO);
  const estimate = estimateSwapOutput(reserveYes, reserveNo, lEff, amountInMicro, side);
  const expectedOutputMicro = estimate.output;
  // Sanity: a swap must return tokens in a plausible band — between 10%
  // and 10x the input's naive value at the quoted price, else the math
  // inputs are wrong and we must not transact.
  const naive =
    side === "yes" ? amountInMicro / Math.max(priceBefore, 1e-6) : amountInMicro / Math.max(1 - priceBefore, 1e-6);
  if (
    !Number.isFinite(expectedOutputMicro) ||
    expectedOutputMicro <= 0 ||
    expectedOutputMicro < naive * 0.1 ||
    expectedOutputMicro > naive * 10
  ) {
    throw new Error(
      `implausible swap estimate: expected ${expectedOutputMicro} micro-tokens vs naive ${Math.round(naive)} — refusing to trade`,
    );
  }
  const minOutMicro = computeMinOut(expectedOutputMicro, slippageBps);

  const signature = await client.send.swap(marketPda, direction, amountInMicro, minOutMicro);
  const confirmation = await connection.confirmTransaction(signature, "confirmed");
  if (confirmation.value.err) {
    throw new Error(`swap transaction failed on-chain: ${JSON.stringify(confirmation.value.err)}`);
  }

  const afterAccount = await client.fetchMarket(marketPda);
  const priceAfter = afterAccount ? spotPrice(afterAccount as never) : undefined;
  const yesMint = client.yesMint(marketPda);
  const noMint = client.noMint(marketPda);
  const [yesTokens, noTokens, usdc] = await Promise.all([
    tokenBalance(connection, yesMint, owner),
    tokenBalance(connection, noMint, owner),
    tokenBalance(connection, new PublicKey(PMAMM_DEVNET_USDC_MINT), owner),
  ]);

  return {
    marketPda: marketPda.toBase58(),
    question: signal.question,
    direction,
    signalDirection: signal.direction,
    amountInUsdc,
    amountInMicro,
    expectedOutputMicro: Math.round(expectedOutputMicro),
    expectedOutputTokens: expectedOutputMicro / MICRO,
    minOutMicro,
    priceBefore,
    priceAfter: priceAfter ?? priceBefore,
    fairValue: signal.fairValue,
    netEdgePts: signal.netEdge * 100,
    signature,
    solscanUrl: solscanTxUrl(signature, "devnet"),
    positionAfter: { yesTokens, noTokens, usdc },
    executedAt: new Date().toISOString(),
  };
}

/** Human-readable one-page receipt for the report / demo script. */
export function formatTradeReceipt(r: TradeReceipt): string {
  const lines = [
    `TRADE EXECUTED — ${r.question}`,
    `  market: ${r.marketPda}`,
    `  direction: ${r.signalDirection} (${r.direction}), spent ${r.amountInUsdc} mUSDC (${r.amountInMicro} micro)`,
    `  expected output: ${r.expectedOutputTokens.toFixed(4)} tokens (min ${r.minOutMicro / MICRO} after ${DEFAULT_SLIPPAGE_BPS / 100}% slippage guard)`,
    `  price: ${r.priceBefore.toFixed(3)} -> ${r.priceAfter.toFixed(3)} (fair ${r.fairValue.toFixed(3)}, net edge ${r.netEdgePts.toFixed(1)} pts)`,
    `  signature: ${r.signature}`,
    `  solscan: ${r.solscanUrl}`,
    `  position after: YES ${r.positionAfter.yesTokens.toFixed(4)} / NO ${r.positionAfter.noTokens.toFixed(4)} / mUSDC ${r.positionAfter.usdc.toFixed(2)}`,
    `  executed at: ${r.executedAt}`,
  ];
  return lines.join("\n");
}
