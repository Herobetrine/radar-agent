import { test } from "node:test";
import assert from "node:assert/strict";
import type { MarketQuote } from "../src/types.ts";
import {
  extractFeatures,
  matchCrossVenue,
  scorePair,
} from "../src/model/matcher.ts";

function quote(partial: Partial<MarketQuote>): MarketQuote {
  return {
    venue: "polymarket",
    marketId: "m1",
    eventKey: "k",
    question: "",
    yesPrice: 0.5,
    fetchedAt: "2026-12-02T00:00:00Z",
    ...partial,
  };
}

test("same BTC threshold event on both venues matches", () => {
  const poly = quote({
    venue: "polymarket",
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
  const out = matchCrossVenue([poly, kalshi]);
  assert.equal(out.pairs.length, 1);
  assert.equal(out.unmatched.length, 0);
  assert.equal(out.quotes[0].eventKey, out.quotes[1].eventKey);
  assert.ok(out.pairs[0].sharedEntities.includes("BTC"));
  assert.ok(out.pairs[0].sharedValues.some((v) => Math.abs(v - 69800) < 1));
});

test("same template, different strike does NOT match (veto)", () => {
  const a = quote({
    question: "Will Bitcoin be above $69,800 on December 2?",
    endDate: "2026-12-02T16:00:00Z",
  });
  const b = quote({
    venue: "kalshi",
    marketId: "KXBTCD-x",
    question: "Bitcoin price on Dec 2, 2026? — $95,500 or above",
    endDate: "2026-12-02T16:00:00Z",
  });
  const s = scorePair(extractFeatures(a), extractFeatures(b));
  assert.equal(s.score, 0);
  assert.match(s.veto ?? "", /strike/);
});

test("direction conflict does NOT match (veto)", () => {
  const a = quote({
    question: "Will the Fed increase interest rates by 25 bps after the December 2026 meeting?",
    endDate: "2026-12-09T19:00:00Z",
  });
  const b = quote({
    venue: "kalshi",
    marketId: "KXFEDDECISION-x",
    question:
      "Will the Federal Reserve Cut rates by 25bps at their December 2026 meeting? — Cut 25bps",
    endDate: "2026-12-09T19:00:00Z",
  });
  const s = scorePair(extractFeatures(a), extractFeatures(b));
  assert.equal(s.score, 0);
  assert.match(s.veto ?? "", /direction/);
});

test("Fed cut pair across venues matches; different meeting month does not", () => {
  const poly = quote({
    question: "Will the Fed decrease interest rates by 25 bps after the December 2026 meeting?",
    endDate: "2026-12-09T19:00:00Z",
  });
  const kalshiDec = quote({
    venue: "kalshi",
    marketId: "KXFEDDECISION-26DEC",
    question:
      "Will the Federal Reserve Cut rates by 25bps at their December 2026 meeting? — Cut 25bps",
    endDate: "2026-12-09T19:00:00Z",
  });
  const kalshiJan28 = quote({
    venue: "kalshi",
    marketId: "KXFEDDECISION-28JAN",
    question:
      "Will the Federal Reserve Cut rates by 25bps at their January 2028 meeting? — Cut 25bps",
    endDate: "2028-01-26T18:59:00Z",
  });
  const out = matchCrossVenue([poly, kalshiDec, kalshiJan28]);
  assert.equal(out.pairs.length, 1);
  assert.equal(out.pairs[0].b.marketId, "KXFEDDECISION-26DEC");
  assert.equal(out.unmatched.length, 1);
  assert.equal(out.unmatched[0].marketId, "KXFEDDECISION-28JAN");
});

test("'2026 meeting' does not become a 2.026e9 value (suffix guard)", () => {
  const f = extractFeatures(
    quote({ question: "Will the Fed cut rates after the December 2026 meeting?" }),
  );
  assert.deepEqual(f.years, [2026]);
  assert.ok(f.values.every((v) => v < 1e6));
});

test("'no change' pairs with Kalshi '0bps / maintains', not with a 25bps hike", () => {
  const poly = quote({
    question: "Will there be no change in Fed interest rates after the December 2026 meeting?",
    endDate: "2026-12-09T19:00:00Z",
  });
  const kalshiHold = quote({
    venue: "kalshi",
    marketId: "KXFEDDECISION-H0",
    question:
      "Will the Federal Reserve Hike rates by 0bps at their December 2026 meeting? — Fed maintains rate",
    endDate: "2026-12-09T19:00:00Z",
  });
  const kalshiHike = quote({
    venue: "kalshi",
    marketId: "KXFEDDECISION-H25",
    question:
      "Will the Federal Reserve Hike rates by 25bps at their December 2026 meeting? — Hike 25bps",
    endDate: "2026-12-09T19:00:00Z",
  });
  const out = matchCrossVenue([poly, kalshiHold, kalshiHike]);
  assert.equal(out.pairs.length, 1);
  assert.equal(out.pairs[0].b.marketId, "KXFEDDECISION-H0");
});

test("'Up or Down' direction market does not pair with a strike market", () => {
  const poly = quote({
    question: "Bitcoin Up or Down on December 2?",
    endDate: "2026-12-02T17:00:00Z",
  });
  const kalshi = quote({
    venue: "kalshi",
    marketId: "KXBTCD-y",
    question: "Bitcoin price on Dec 2, 2026? — $59,900 or above",
    endDate: "2026-12-02T16:00:00Z",
  });
  const out = matchCrossVenue([poly, kalshi]);
  assert.equal(out.pairs.length, 0);
});

test("unrelated events stay unmatched and are listed separately", () => {
  const poly = quote({
    question: "Will the Fed decrease interest rates by 25 bps after the December 2026 meeting?",
  });
  const kalshi = quote({
    venue: "kalshi",
    marketId: "KXELONMARS-99",
    question: "Will Elon Musk visit Mars before Aug 1, 2099?",
  });
  const out = matchCrossVenue([poly, kalshi]);
  assert.equal(out.pairs.length, 0);
  assert.equal(out.unmatched.length, 2);
  assert.equal(out.stats.matchedPairs, 0);
});

test("greedy matching: a quote joins at most one pair", () => {
  const poly = quote({
    marketId: "p1",
    question: "Will Bitcoin be above $69,800 on December 2?",
    endDate: "2026-12-02T16:00:00Z",
  });
  const k1 = quote({
    venue: "kalshi",
    marketId: "k1",
    question: "Bitcoin price on Dec 2, 2026? — $69,800 or above",
    endDate: "2026-12-02T16:00:00Z",
  });
  const k2 = quote({
    venue: "kalshi",
    marketId: "k2",
    question: "Bitcoin price on Dec 2, 2026? — $69,800 or above",
    endDate: "2026-12-02T16:00:00Z",
  });
  const out = matchCrossVenue([poly, k1, k2]);
  assert.equal(out.pairs.length, 1);
  assert.equal(out.unmatched.length, 1);
});
