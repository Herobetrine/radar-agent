import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MispricingSignal } from "../src/types.ts";
import {
  computeMinOut,
  directionForSignal,
  formatTradeReceipt,
  selectTradeSignal,
  type TradeReceipt,
} from "../src/execute/trade.ts";
import { loadOrCreateDemoKeypair } from "../src/execute/wallet.ts";
import { parseFaucetResponse } from "../src/execute/fund.ts";

function fakeSignal(over: Partial<MispricingSignal>): MispricingSignal {
  return {
    eventKey: "x-test",
    question: "Will X happen?",
    venue: "pmamm",
    marketId: "11111111111111111111111111111111",
    venuePrice: 0.5,
    fairValue: 0.8,
    edge: 0.3,
    netEdge: 0.28,
    effectiveThreshold: 0.03,
    spread: 0,
    stale: false,
    direction: "BUY_YES",
    confidence: 0.9,
    rationale: "test",
    ...over,
  };
}

test("direction maps BUY_YES -> usdcToYes, BUY_NO -> usdcToNo", () => {
  assert.equal(directionForSignal(fakeSignal({ direction: "BUY_YES" })), "usdcToYes");
  assert.equal(directionForSignal(fakeSignal({ direction: "BUY_NO" })), "usdcToNo");
});

test("computeMinOut applies the slippage guard", () => {
  assert.equal(computeMinOut(1_000_000, 200), 980_000);
  assert.equal(computeMinOut(1_000_001, 0), 1_000_001);
  assert.throws(() => computeMinOut(0, 200), /non-positive/);
  assert.throws(() => computeMinOut(1_000_000, 10_000), /out of range/);
});

test("selectTradeSignal picks the biggest pm-AMM edge, skips the rest", () => {
  const signals = [
    fakeSignal({ venue: "polymarket", netEdge: 0.9, confidence: 0.95 }),
    fakeSignal({ venue: "pmamm", netEdge: 0.1, confidence: 0.9, direction: "BUY_NO" }),
    fakeSignal({ venue: "pmamm", netEdge: 0.2, confidence: 0.7 }),
    fakeSignal({ venue: "pmamm", netEdge: 0.3, confidence: 0.9, stale: true }),
    fakeSignal({ venue: "pmamm", netEdge: 0.25, confidence: 0.9, direction: "BUY_NO" }),
  ];
  const pick = selectTradeSignal(signals);
  assert.ok(pick);
  assert.equal(pick.signal.netEdge, 0.25);
  assert.equal(pick.signal.direction, "BUY_NO");
});

test("selectTradeSignal returns null when nothing clears the bar", () => {
  assert.equal(selectTradeSignal([]), null);
  assert.equal(selectTradeSignal([fakeSignal({ netEdge: 0.01 })]), null);
  assert.equal(selectTradeSignal([fakeSignal({ confidence: 0.5 })]), null);
  assert.equal(selectTradeSignal([fakeSignal({ stale: true })]), null);
});

test("demo keypair: create once (mode 0600), load twice, same pubkey", async () => {
  const dir = await mkdtemp(join(tmpdir(), "radar-wallet-"));
  const path = join(dir, "demo.json");
  const first = await loadOrCreateDemoKeypair(path);
  assert.equal(first.created, true);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const raw = JSON.parse(await readFile(path, "utf8")) as number[];
  assert.equal(raw.length, 64);
  const second = await loadOrCreateDemoKeypair(path);
  assert.equal(second.created, false);
  assert.equal(second.keypair.publicKey.toBase58(), first.keypair.publicKey.toBase58());
  // Corrupt file must fail loudly, never silently mint a new wallet.
  await chmod(path, 0o644);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, JSON.stringify([1, 2, 3]));
  await assert.rejects(() => loadOrCreateDemoKeypair(path), /64-byte/);
});

test("parseFaucetResponse accepts success, rejects refusal", () => {
  const ok = parseFaucetResponse({
    ok: true,
    signature: "abc",
    amount: 1000,
    sol: 0.2,
  });
  assert.equal(ok.amount, 1000);
  assert.equal(ok.sol, 0.2);
  assert.throws(
    () => parseFaucetResponse({ ok: false, message: "rate limited" }),
    /rate limited/,
  );
  assert.throws(() => parseFaucetResponse("nope"), /non-object/);
});

test("formatTradeReceipt carries signature, link, amounts", () => {
  const receipt: TradeReceipt = {
    marketPda: "Mkt111111111111111111111111111111111111111",
    question: "Will BTC close above $60,000?",
    direction: "usdcToNo",
    signalDirection: "BUY_NO",
    amountInUsdc: 10,
    amountInMicro: 10_000_000,
    expectedOutputMicro: 19_500_000,
    expectedOutputTokens: 19.5,
    minOutMicro: 19_110_000,
    priceBefore: 0.5,
    priceAfter: 0.48,
    fairValue: 0.175,
    netEdgePts: -30.5,
    signature: "sig111111111111111111111111111111111111111111111111111111111111",
    solscanUrl: "https://solscan.io/tx/sig111?cluster=devnet",
    positionAfter: { yesTokens: 0, noTokens: 19.5, usdc: 990 },
    executedAt: "2026-12-03T00:00:00.000Z",
  };
  const text = formatTradeReceipt(receipt);
  assert.ok(text.includes("sig111"));
  assert.ok(text.includes("solscan.io/tx/sig111"));
  assert.ok(text.includes("10 mUSDC"));
  assert.ok(text.includes("NO 19.5000"));
  assert.ok(text.includes("usdcToNo"));
});
