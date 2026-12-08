import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeMarketName,
  effectiveLiquidity,
  fixedToNum,
  mapMarketAccounts,
  spotPrice,
  toNum,
  type PmAmmMarketLike,
} from "../src/sources/pmamm.ts";

/** BN-shaped stand-in: Anchor returns BN, whose toString is decimal. */
const bn = (n: number) => ({ toString: () => String(n) });
/** I80F48 fixed-point field: the account stores value * 2^48 as bits. */
const fx = (n: number) => ({ toString: () => String(Math.round(n * 2 ** 48)) });

const DAY = 86_400;
const START = 1_800_000_000; // fixed epoch anchor for fixtures

function market(partial: Partial<PmAmmMarketLike>): PmAmmMarketLike {
  return {
    name: "Will BTC top $200k in 2026?",
    reserveYes: fx(100_000_000),
    reserveNo: fx(100_000_000),
    lZero: fx(1_000_000),
    startTs: bn(START),
    endTs: bn(START + 10 * DAY),
    lastAccrualTs: bn(START),
    resolved: false,
    ...partial,
  };
}

test("toNum handles numbers, bigints and BN-likes", () => {
  assert.equal(toNum(42), 42);
  assert.equal(toNum(42n), 42);
  assert.equal(toNum(bn(7)), 7);
});

test("fixedToNum decodes I80F48 bits, including >53-bit raw values", () => {
  assert.equal(fixedToNum(fx(1.5)), 1.5);
  // Shape of a real devnet l_zero: ~1.9e21 raw bits for a value ~6.9e6.
  const raw = { toString: () => "1941971087581932377603" };
  const v = fixedToNum(raw);
  assert.ok(v > 6_000_000 && v < 8_000_000, `decoded ${v}`);
});

test("decodeMarketName handles strings and null-padded byte arrays", () => {
  assert.equal(decodeMarketName("Hello?"), "Hello?");
  const bytes = [...new TextEncoder().encode("Will BTC win?")];
  while (bytes.length < 64) bytes.push(0);
  assert.equal(decodeMarketName(bytes), "Will BTC win?");
});

test("effectiveLiquidity follows the program formula L0 * sqrt(remaining secs)", () => {
  assert.equal(effectiveLiquidity(2, 9), 6);
  assert.equal(effectiveLiquidity(2, 0), 0);
  assert.equal(effectiveLiquidity(2, -5), 0);
});

test("spotPrice: reserves pair with L_eff at last accrual, P = Phi((y-x)/L_eff)", () => {
  // anchor = start (no accrual yet) -> remaining = full 10 days.
  const lEff = 1_000_000 * Math.sqrt(10 * DAY);
  const acct = market({ reserveNo: fx(100_000_000 + lEff) });
  const p = spotPrice(acct);
  assert.ok(p !== undefined && Math.abs(p - 0.8413) < 1e-3, `price ${p}`);

  // Half the market's life accrued: reserves re-scaled to L_eff at the
  // accrual point. Same price must come out when (y-x) shrinks with it.
  const lEffHalf = 1_000_000 * Math.sqrt(5 * DAY);
  const acct2 = market({
    lastAccrualTs: bn(START + 5 * DAY),
    reserveYes: fx(50_000_000),
    reserveNo: fx(50_000_000 + lEffHalf),
  });
  const p2 = spotPrice(acct2);
  assert.ok(p2 !== undefined && Math.abs(p2 - 0.8413) < 1e-3, `price ${p2}`);

  // No liquidity -> no price.
  assert.equal(spotPrice(market({ lZero: fx(0) })), undefined);
});

test("mapMarketAccounts maps live markets and skips resolved/expired/empty", () => {
  const now = new Date((START + 5 * DAY) * 1000);
  const live = market({});
  const liveBytes = market({
    name: [...new TextEncoder().encode("Rain in Tokyo?")],
  });
  const entries = [
    { publicKey: "PDA_LIVE", account: live },
    { publicKey: "PDA_BYTES", account: liveBytes },
    { publicKey: "PDA_RESOLVED", account: market({ resolved: true }) },
    {
      publicKey: "PDA_EXPIRED",
      account: market({ endTs: bn(START + DAY), lastAccrualTs: bn(START) }),
    },
    { publicKey: "PDA_EMPTY", account: market({ lZero: fx(0) }) },
  ];
  const { quotes, skipped } = mapMarketAccounts(entries, now);
  assert.equal(quotes.length, 2);
  assert.equal(quotes[0].venue, "pmamm");
  assert.equal(quotes[0].marketId, "PDA_LIVE");
  assert.equal(quotes[0].question, "Will BTC top $200k in 2026?");
  assert.equal(quotes[1].question, "Rain in Tokyo?");
  assert.ok(Math.abs(quotes[0].yesPrice - 0.5) < 1e-9); // x == y -> 50%
  assert.ok((quotes[0].liquidityUsd ?? 0) > 0);
  assert.equal(quotes[0].fetchedAt, now.toISOString());
  assert.match(quotes[0].url ?? "", /solscan\.io\/account\/PDA_LIVE\?cluster=devnet/);
  assert.deepEqual(
    skipped.map((s) => s.marketId).sort(),
    ["PDA_EMPTY", "PDA_EXPIRED", "PDA_RESOLVED"],
  );
});
