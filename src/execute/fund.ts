import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import { PMAMM_DEVNET_USDC_MINT } from "../sources/pmamm.ts";

/**
 * Funding for the devnet demo wallet — testnet assets only, no real value.
 *
 *  - devnet SOL: public airdrop (1 SOL) via the devnet RPC.
 *  - mock USDC (mUSDC): the pm-AMM project's own faucet, POST
 *    https://pm-amm-devnet.vercel.app/api/faucet {wallet} — documented
 *    headless usage in the project's DEVNET.md (1,000 mUSDC per claim,
 *    1/wallet/hour, 5/IP/day; it may also drip a little SOL).
 */

export const PMAMM_FAUCET_URL =
  process.env.PMAMM_FAUCET_URL ?? "https://pm-amm-devnet.vercel.app/api/faucet";
export const DEVNET_SOL_AIRDROP_LAMPORTS = LAMPORTS_PER_SOL; // 1 SOL
export const MIN_SOL_LAMPORTS = 0.05 * LAMPORTS_PER_SOL; // fees + rent headroom

export interface SolFunding {
  beforeLamports: number;
  afterLamports: number;
  airdropSignature: string | null;
}

export async function getSolBalance(
  connection: Connection,
  owner: PublicKey,
): Promise<number> {
  return connection.getBalance(owner, "confirmed");
}

/** Top the wallet up to at least `minLamports` devnet SOL via airdrop. */
export async function ensureDevnetSol(
  connection: Connection,
  owner: PublicKey,
  minLamports: number = MIN_SOL_LAMPORTS,
): Promise<SolFunding> {
  const before = await getSolBalance(connection, owner);
  if (before >= minLamports) {
    return { beforeLamports: before, afterLamports: before, airdropSignature: null };
  }
  let signature: string | null = null;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      signature = await connection.requestAirdrop(owner, DEVNET_SOL_AIRDROP_LAMPORTS);
      await connection.confirmTransaction(signature, "confirmed");
      break;
    } catch (err) {
      lastErr = err;
      signature = null;
    }
  }
  if (!signature) {
    throw new Error(
      `devnet SOL airdrop failed after 2 attempts: ${lastErr instanceof Error ? lastErr.message : lastErr}`,
    );
  }
  const after = await getSolBalance(connection, owner);
  return { beforeLamports: before, afterLamports: after, airdropSignature: signature };
}

export interface FaucetResponse {
  ok: boolean;
  signature?: string;
  amount?: number;
  sol?: number;
  solSkipped?: string;
  message?: string;
}

/** Parse a faucet reply (pure — unit-testable without a network call). */
export function parseFaucetResponse(json: unknown): FaucetResponse {
  if (json === null || typeof json !== "object") {
    throw new Error("faucet returned a non-object response");
  }
  const r = json as Record<string, unknown>;
  if (r.ok !== true) {
    throw new Error(
      `faucet refused: ${typeof r.message === "string" ? r.message : JSON.stringify(json)}`,
    );
  }
  return {
    ok: true,
    signature: typeof r.signature === "string" ? r.signature : undefined,
    amount: typeof r.amount === "number" ? r.amount : undefined,
    sol: typeof r.sol === "number" ? r.sol : undefined,
    solSkipped: typeof r.solSkipped === "string" ? r.solSkipped : undefined,
  };
}

/** Claim 1,000 mUSDC from the pm-AMM devnet faucet for `owner`. */
export async function claimMusdc(
  owner: PublicKey,
  faucetUrl: string = PMAMM_FAUCET_URL,
): Promise<FaucetResponse> {
  const res = await fetch(faucetUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: owner.toBase58() }),
  });
  const text = await res.text();
  if (res.status === 429) {
    throw new Error(`faucet rate-limited (429): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`faucet HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`faucet returned non-JSON: ${text.slice(0, 200)}`);
  }
  return parseFaucetResponse(json);
}

/** mUSDC balance of `owner` in micro units (0 when no token account). */
export async function getMusdcBalanceMicro(
  connection: Connection,
  owner: PublicKey,
): Promise<number> {
  const ata = await getAssociatedTokenAddress(
    new PublicKey(PMAMM_DEVNET_USDC_MINT),
    owner,
  );
  try {
    const bal = await connection.getTokenAccountBalance(ata, "confirmed");
    return Number(bal.value.amount);
  } catch {
    return 0; // no associated token account yet
  }
}

export interface FundingReport {
  sol: SolFunding;
  musdcBeforeMicro: number;
  musdcAfterMicro: number;
  faucetClaim: FaucetResponse | null;
}

/** Fund the demo wallet for a trade: SOL for fees, mUSDC for the swap. */
export async function ensureFunded(
  connection: Connection,
  owner: PublicKey,
  needMusdcMicro: number,
): Promise<FundingReport> {
  const sol = await ensureDevnetSol(connection, owner);
  const musdcBeforeMicro = await getMusdcBalanceMicro(connection, owner);
  let faucetClaim: FaucetResponse | null = null;
  let musdcAfterMicro = musdcBeforeMicro;
  if (musdcBeforeMicro < needMusdcMicro) {
    faucetClaim = await claimMusdc(owner);
    musdcAfterMicro = await getMusdcBalanceMicro(connection, owner);
    if (musdcAfterMicro < needMusdcMicro) {
      throw new Error(
        `faucet claimed ${faucetClaim.amount ?? "?"} mUSDC but balance is only ` +
          `${musdcAfterMicro / 1e6} mUSDC, need ${needMusdcMicro / 1e6}`,
      );
    }
  }
  return { sol, musdcBeforeMicro, musdcAfterMicro, faucetClaim };
}
