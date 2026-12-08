import { test } from "node:test";
import assert from "node:assert/strict";
import type { MarketQuote } from "../src/types.ts";
import {
  detectMispricings,
  effectiveThreshold,
  quoteSpread,
  SLIPPAGE_BUFFER,
  MIN_EDGE,
} from "../src/model/signals.ts";
import {
  quoteFreshness,
  findStaleQuotes,
  MAX_QUOTE_AGE_MS,
} from "../src/model/freshness.ts";
import { attachQuotesToPairs, matchCrossVenue } from "../src/model/matcher.ts";

const NOW = new Date("2026-12-03T00:00:00Z");
const fresh = new Date(NOW.getTime() - 60_000).toISOString();
const stale = new Date(NOW.getTime() - 30 * 60_000).toISOString();

function quote(partial: Partial<MarketQuote>): MarketQuote {
  return {
    venue: "polymarket",
    marketId: "m1",
    eventKey: "evt",
    question: "Q?",
    yesPrice: 0.5,
    fetchedAt: fresh,
    ...partial,
  };
}

test("freshness: >10 min is stale, fresh and untimed are not", () => {
  assert.equal(quoteFreshness(quote({ fetchedAt: stale }), NOW).stale, true);
  assert.equal(quoteFreshness(quote({ fetchedAt: fresh }), NOW).stale, false);
  assert.equal(
    quoteFreshness(quote({ fetchedAt: undefined as unknown as string }), NOW).stale,
    false,
  );
  const boundary = new Date(NOW.getTime() - MAX_QUOTE_AGE_MS).toISOString();
  assert.equal(quoteFreshness(quote({ fetchedAt: boundary }), NOW).stale, false);
  assert.equal(findStaleQuotes([quote({ fetchedAt: stale })], NOW).length, 1);
});

test("threshold is spread-aware: max(MIN_EDGE, spread + buffer)", () => {
  assert.ok(Math.abs(quoteSpread(quote({ bestBid: 0.4, bestAsk: 0.46 })) - 0.06) < 1e-12);
  assert.equal(quoteSpread(quote({})), 0);
  assert.ok(
    Math.abs(effectiveThreshold(quote({ bestBid: 0.4, bestAsk: 0.46 })) - 0.07) < 1e-12,
  );
  assert.equal(effectiveThreshold(quote({})), Math.max(MIN_EDGE, SLIPPAGE_BUFFER));
});

test("deviation inside the spread does NOT signal; outside it does, with net edge", () => {
  const poly = quote({ yesPrice: 0.6, liquidityUsd: 1_000_000 });
  const wide = quote({
    venue: "kalshi",
    marketId: "k-wide",
    yesPrice: 0.64,
    liquidityUsd: 1_000,
    bestBid: 0.615,
    bestAsk: 0.665, // 5pt spread -> threshold 6pt > 4pt deviation
  });
  assert.equal(detectMispricings([poly, wide], NOW).length, 0);

  const tight = quote({
    venue: "kalshi",
    marketId: "k-tight",
    yesPrice: 0.64,
    liquidityUsd: 1_000,
    bestBid: 0.635,
    bestAsk: 0.645, // 1pt spread -> threshold 3pt < 4pt deviation
  });
  const signals = detectMispricings([poly, tight], NOW);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].venue, "kalshi");
  assert.equal(signals[0].direction, "BUY_NO");
  assert.ok(Math.abs(signals[0].effectiveThreshold - 0.03) < 1e-12);
  // net = raw -4pt + (1pt spread + 1pt buffer) = -2pt
  assert.ok(Math.abs(signals[0].netEdge - -0.02) < 1e-9);
  assert.equal(signals[0].stale, false);
});

test("stale quote is excluded from consensus when a fresh alternative exists", () => {
  const poly = quote({ yesPrice: 0.6, liquidityUsd: 1_000_000 });
  const kalshi = quote({
    venue: "kalshi",
    marketId: "k1",
    yesPrice: 0.62,
    liquidityUsd: 1_000_000,
  });
  const pmammStale = quote({
    venue: "pmamm",
    marketId: "pm1",
    yesPrice: 0.3,
    liquidityUsd: 100,
    fetchedAt: stale,
  });
  // Excluded: consensus of the two fresh quotes -> no signal.
  assert.equal(detectMispricings([poly, kalshi, pmammStale], NOW).length, 0);
  // Control: the same quote while fresh DOES deviate and signal.
  const pmammFresh = { ...pmammStale, fetchedAt: fresh };
  const signals = detectMispricings([poly, kalshi, pmammFresh], NOW);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].venue, "pmamm");
});

test("all-stale group still signals, but flagged stale", () => {
  const a = quote({ yesPrice: 0.5, liquidityUsd: 100_000, fetchedAt: stale });
  const b = quote({
    venue: "kalshi",
    marketId: "k1",
    yesPrice: 0.7,
    liquidityUsd: 100_000,
    fetchedAt: stale,
  });
  const signals = detectMispricings([a, b], NOW);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].stale, true);
  assert.equal(signals[0].direction, "BUY_NO");
  assert.ok(signals[0].quoteAgeSecs !== undefined && signals[0].quoteAgeSecs >= 1800);
});

test("attachQuotesToPairs: same event attaches, unrelated does not", () => {
  const poly = quote({
    marketId: "p1",
    question: "Will Bitcoin be above $69,800 on December 2?",
    endDate: "2026-12-02T16:00:00Z",
  });
  const kalshi = quote({
    venue: "kalshi",
    marketId: "KXBTCD-26DEC0211-T69799.99",
    question: "Bitcoin price on Dec 2, 2026? — $69,800 or above",
    endDate: "2026-12-02T16:00:00Z",
  });
  const { pairs } = matchCrossVenue([poly, kalshi]);
  assert.equal(pairs.length, 1);

  const pmSame = quote({
    venue: "pmamm",
    marketId: "pm-same",
    question: "Will Bitcoin be above $69,800 on December 2?",
    endDate: "2026-12-02T16:00:00Z",
  });
  const pmOther = quote({
    venue: "pmamm",
    marketId: "pm-other",
    question: "Will it rain in Tokyo tomorrow?",
    endDate: "2026-12-04T00:00:00Z",
  });
  const out = attachQuotesToPairs([pmSame, pmOther], pairs);
  assert.equal(out.attached.length, 1);
  assert.equal(out.attached[0].eventKey, pairs[0].eventKey);
  assert.equal(out.unattached.length, 1);
  assert.equal(out.unattached[0].marketId, "pm-other");
});

test("attachQuotesToPairs: same strike on a different day does NOT attach", () => {
  const poly = quote({
    marketId: "p1",
    question: "Will Bitcoin be above $69,800 on December 2?",
    endDate: "2026-12-02T16:00:00Z",
  });
  const kalshi = quote({
    venue: "kalshi",
    marketId: "KXBTCD-26DEC0211-T69799.99",
    question: "Bitcoin price on Dec 2, 2026? — $69,800 or above",
    endDate: "2026-12-02T16:00:00Z",
  });
  const { pairs } = matchCrossVenue([poly, kalshi]);
  assert.equal(pairs.length, 1);

  // Identical wording pattern, but settles a day later: a different
  // event (the live devnet false-attachment case from 2026-12-03).
  const pmNextDay = quote({
    venue: "pmamm",
    marketId: "pm-next-day",
    question: "BTC closes above $69,800 on 2026-12-03?",
    endDate: "2026-12-03T16:00:00Z",
  });
  const out = attachQuotesToPairs([pmNextDay], pairs);
  assert.equal(out.attached.length, 0);
  assert.equal(out.unattached.length, 1);
});
