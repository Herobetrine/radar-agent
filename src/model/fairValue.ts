import type { FairValueEstimate, MarketQuote } from "../types.ts";

/** Group quotes by their cross-venue event key. */
export function groupByEvent(quotes: MarketQuote[]): Map<string, MarketQuote[]> {
  const groups = new Map<string, MarketQuote[]>();
  for (const q of quotes) {
    const arr = groups.get(q.eventKey) ?? [];
    arr.push(q);
    groups.set(q.eventKey, arr);
  }
  return groups;
}

/** Liquidity weight, damped so one huge venue cannot dominate the consensus. */
function weight(q: MarketQuote): number {
  return Math.log10(1 + (q.liquidityUsd ?? 0)) + 1;
}

/**
 * Fair value = liquidity-weighted median of the venues' YES prices.
 *
 * This is the prediction-market analogue of token-radar-01's peer-implied
 * valuation: instead of trusting any single venue, shrink toward what the
 * deep, liquid venues agree on. With a single quote, that quote is the
 * estimate (no cross-venue signal is possible downstream).
 */
export function estimateFairValue(eventKey: string, quotes: MarketQuote[]): FairValueEstimate {
  if (quotes.length === 0) throw new Error(`no quotes for event ${eventKey}`);
  const sorted = [...quotes].sort((a, b) => a.yesPrice - b.yesPrice);
  const total = sorted.reduce((s, q) => s + weight(q), 0);
  let acc = 0;
  let median = sorted[sorted.length - 1].yesPrice;
  for (const q of sorted) {
    acc += weight(q);
    if (acc >= total / 2) {
      median = q.yesPrice;
      break;
    }
  }
  return {
    eventKey,
    probability: median,
    method:
      quotes.length > 1
        ? `liquidity-weighted median of ${quotes.length} venues`
        : "single venue (no consensus available)",
    venuesUsed: quotes.length,
  };
}
