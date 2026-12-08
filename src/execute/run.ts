import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { loadOrCreateDemoKeypair } from "./wallet.ts";
import { ensureFunded, getMusdcBalanceMicro } from "./fund.ts";
import {
  DEFAULT_SLIPPAGE_BPS,
  DEFAULT_TRADE_USDC,
  MICRO,
  buildSigningClient,
  executeSignalTrade,
  formatTradeReceipt,
  selectTradeSignal,
  type TradeReceipt,
} from "./trade.ts";
import { fetchPolymarketMarkets } from "../sources/polymarket.ts";
import { fetchKalshiAllSeries } from "../sources/kalshi.ts";
import { DEFAULT_PMAMM_RPC_URL, fetchPmAmmQuotes } from "../sources/pmamm.ts";
import { attachQuotesToPairs, matchCrossVenue } from "../model/matcher.ts";
import { detectMispricings } from "../model/signals.ts";
import { saveScanSnapshot, summarizePair } from "../snapshot.ts";
import type { MispricingSignal } from "../types.ts";

/**
 * `trade` mode: scan live -> pick the best pm-AMM signal -> fund the demo
 * wallet (devnet SOL airdrop + mUSDC faucet) -> execute one small swap ->
 * verify on-chain -> save the receipt.
 *
 * Devnet only. No real money, no mainnet, no user wallets. The demo
 * keypair is fresh and lives outside the repo (see execute/wallet.ts).
 */

const here = dirname(fileURLToPath(import.meta.url));

export function defaultTradeDir(): string {
  return (
    process.env.RADAR_TRADE_DIR ??
    join(here, "..", "..", "..", "data", "trades")
  );
}

export interface TradeFlowResult {
  walletPubkey: string;
  walletCreated: boolean;
  funded: { solBefore: number; solAfter: number; musdcBefore: number; musdcAfter: number };
  signalsFound: number;
  receipt: TradeReceipt | null;
  receiptPath: string | null;
  note: string;
}

async function liveScan(): Promise<{
  signals: MispricingSignal[];
  scannedAt: string;
  stats: Record<string, unknown>;
}> {
  const scannedAt = new Date();
  const [poly, kalshi, pmamm] = await Promise.all([
    fetchPolymarketMarkets(300).catch((e: unknown) => {
      throw new Error(`Polymarket fetch failed: ${e instanceof Error ? e.message : e}`);
    }),
    fetchKalshiAllSeries().catch((e: unknown) => {
      throw new Error(`Kalshi fetch failed: ${e instanceof Error ? e.message : e}`);
    }),
    fetchPmAmmQuotes().catch((e: unknown) => {
      console.error(`WARNING: pm-AMM fetch failed — ${e instanceof Error ? e.message : e}`);
      return { quotes: [], skipped: [], totalMarkets: 0 };
    }),
  ]);
  console.log(
    `fetched ${poly.length} Polymarket + ${kalshi.length} Kalshi + ${pmamm.quotes.length} pm-AMM quotes`,
  );
  const outcome = matchCrossVenue([...poly, ...kalshi]);
  const attach = attachQuotesToPairs(pmamm.quotes, outcome.pairs);
  const allQuotes = [...outcome.quotes, ...attach.attached, ...attach.unattached];
  const matchedQuotes = allQuotes.filter((q) => q.eventKey.startsWith("x-"));
  const signals = detectMispricings(matchedQuotes, scannedAt);
  const stats = {
    fetchedPerVenue: { polymarket: poly.length, kalshi: kalshi.length, pmamm: pmamm.quotes.length },
    pmammTotalMarkets: pmamm.totalMarkets,
    matchedPairs: outcome.pairs.length,
    pmammAttached: attach.attached.length,
    pmammUnattached: attach.unattached.length,
    signals: signals.length,
  };
  try {
    const path = await saveScanSnapshot({
      scannedAt: scannedAt.toISOString(),
      quotes: allQuotes,
      pairs: outcome.pairs.map(summarizePair),
      signals,
      stats: {
        ...stats,
        pmammSkipped: pmamm.skipped.reduce<Record<string, number>>((acc, s) => {
          acc[s.reason] = (acc[s.reason] ?? 0) + 1;
          return acc;
        }, {}),
        candidatePairs: outcome.stats.candidatePairs,
        unmatchedPerVenue: outcome.stats.unmatchedPerVenue,
        staleQuotes: 0,
      },
    });
    console.log(`snapshot saved: ${path}`);
  } catch (err) {
    console.error(`WARNING: snapshot save failed — ${err instanceof Error ? err.message : err}`);
  }
  return { signals, scannedAt: scannedAt.toISOString(), stats };
}

export async function runTradeFlow(opts: {
  amountUsdc?: number;
  slippageBps?: number;
  rpcUrl?: string;
} = {}): Promise<TradeFlowResult> {
  const amountUsdc = opts.amountUsdc ?? DEFAULT_TRADE_USDC;
  const slippageBps = opts.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const rpcUrl = opts.rpcUrl ?? process.env.PMAMM_RPC_URL ?? DEFAULT_PMAMM_RPC_URL;
  const connection = new Connection(rpcUrl, "confirmed");

  // 1. Demo wallet (fresh keypair, devnet only).
  const { keypair, created, path } = await loadOrCreateDemoKeypair();
  const owner = keypair.publicKey;
  console.log(`demo wallet: ${owner.toBase58()} (${created ? "created" : "loaded"} from ${path})`);

  // 2. Fund it: devnet SOL for fees + mUSDC for the swap.
  const needMusdcMicro = Math.round(amountUsdc * MICRO);
  const funded = await ensureFunded(connection, owner, needMusdcMicro);
  const musdcAfter = await getMusdcBalanceMicro(connection, owner);
  console.log(
    `funded: SOL ${(funded.sol.beforeLamports / LAMPORTS_PER_SOL).toFixed(4)} -> ` +
      `${(funded.sol.afterLamports / LAMPORTS_PER_SOL).toFixed(4)}` +
      (funded.sol.airdropSignature ? ` (airdrop ${funded.sol.airdropSignature.slice(0, 12)}…)` : "") +
      `; mUSDC ${funded.musdcBeforeMicro / MICRO} -> ${musdcAfter / MICRO}` +
      (funded.faucetClaim ? ` (faucet ${funded.faucetClaim.signature?.slice(0, 12) ?? "?"}…)` : ""),
  );

  // 3. Live scan -> best tradable pm-AMM signal.
  const { signals } = await liveScan();
  console.log(`signals: ${signals.length}`);
  for (const s of signals.slice(0, 5)) {
    console.log(
      `  [${s.direction}] ${s.venue} ${s.question} — net ${(s.netEdge * 100).toFixed(1)} pts, conf ${(s.confidence * 100).toFixed(0)}%`,
    );
  }
  const pick = selectTradeSignal(signals);
  if (!pick) {
    const note =
      "no tradable pm-AMM signal right now (no pm-AMM quote clears the confidence/edge bar) — no trade placed";
    console.log(note);
    return {
      walletPubkey: owner.toBase58(),
      walletCreated: created,
      funded: {
        solBefore: funded.sol.beforeLamports,
        solAfter: funded.sol.afterLamports,
        musdcBefore: funded.musdcBeforeMicro,
        musdcAfter: musdcAfter,
      },
      signalsFound: signals.length,
      receipt: null,
      receiptPath: null,
      note,
    };
  }
  console.log(`selected: ${pick.reason}\n  ${pick.signal.rationale}`);

  // 4. Execute one small swap on devnet.
  const { client } = buildSigningClient(connection, keypair);
  const receipt = await executeSignalTrade(
    client,
    connection,
    owner,
    pick.signal,
    amountUsdc,
    slippageBps,
  );
  console.log(`\n${formatTradeReceipt(receipt)}`);

  // 5. Save the receipt outside the repo.
  const dir = defaultTradeDir();
  await mkdir(dir, { recursive: true });
  const receiptPath = join(dir, `trade-${receipt.executedAt.replace(/[:.]/g, "-")}.json`);
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2));
  console.log(`receipt saved: ${receiptPath}`);

  return {
    walletPubkey: owner.toBase58(),
    walletCreated: created,
    funded: {
      solBefore: funded.sol.beforeLamports,
      solAfter: funded.sol.afterLamports,
      musdcBefore: funded.musdcBeforeMicro,
      musdcAfter: musdcAfter,
    },
    signalsFound: signals.length,
    receipt,
    receiptPath,
    note: `executed ${receipt.direction} on ${receipt.marketPda}, sig ${receipt.signature}`,
  };
}
