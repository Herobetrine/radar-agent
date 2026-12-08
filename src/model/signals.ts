import type { MarketQuote, MispricingSignal } from "../types.ts";
import { estimateFairValue, groupByEvent } from "./fairValue.ts";
import { quoteFreshness } from "./freshness.ts";

/** Minimum absolute edge before a deviation is worth flagging at all. */
export const MIN_EDGE = 0.03;

/**
 * Extra room a deviation must clear on top of the venue's own spread.
 *
 * Crossing the spread is not the whole cost of capturing a mispricing:
 * orders walk the book (thin order books, AMM curves), and some venues
 * charge for the trade itself — the pm-AMM takes a 2% fee on the USDC
 * leg of every swap. 1 point is a floor, not an estimate: it keeps the
 * radar from firing on deviations that are real but uncapturable, while
 * staying well below the 3-point minimum edge so liquid, tight-spread
 * markets are judged mostly on MIN_EDGE.
 */
export const SLIPPAGE_BUFFER = 0.01;

/** Bid/ask spread of a quote; 0 when the venue publishes no book (AMMs). */
export function quoteSpread(q: MarketQuote): number {
  if (q.bestBid === undefined || q.bestAsk === undefined) return 0;
  return Math.max(0, q.bestAsk - q.bestBid);
}

/**
 * The deviation a quote must exceed to become a signal:
 * max(MIN_EDGE, its own spread + SLIPPAGE_BUFFER). A deviation that fits
 * inside the spread you would pay to trade it is not an opportunity.
 */
export function effectiveThreshold(q: MarketQuote): number {
  return Math.max(MIN_EDGE, quoteSpread(q) + SLIPPAGE_BUFFER);
}

/**
 * Flag venue quotes that deviate from the cross-venue fair value by more
 * than their spread-aware effective threshold.
 *
 * Stale quotes (see freshness.ts) are excluded from both the consensus
 * and candidacy whenever their event group has at least one fresh quote;
 * a group that is entirely stale still gets evaluated — a radar that
 * goes blind when one feed stalls is worse than one that labels its
 * signals stale — but every resulting signal is flagged `stale: true`.
 */
export function detectMispricings(
  quotes: MarketQuote[],
  now: Date = new Date(),
): MispricingSignal[] {
  const signals: MispricingSignal[] = [];
  for (const [eventKey, group] of groupByEvent(quotes)) {
    const fresh = group.filter((q) => !quoteFreshness(q, now).stale);
    const pool = fresh.length > 0 ? fresh : group;
    if (pool.length < 2) continue; // need a consensus to deviate from
    const fair = estimateFairValue(eventKey, pool);
    for (const q of pool) {
      const edge = fair.probability - q.yesPrice;
      const spread = quoteSpread(q);
      const threshold = Math.max(MIN_EDGE, spread + SLIPPAGE_BUFFER);
      if (Math.abs(edge) < threshold) continue;
      const netEdge = edge - Math.sign(edge) * (spread + SLIPPAGE_BUFFER);
      const venuesAgreeing = pool.filter(
        (o) => Math.abs(o.yesPrice - fair.probability) <= 0.02,
      ).length;
      const confidence = Math.min(
        0.95,
        0.35 + 0.15 * venuesAgreeing + Math.min(0.3, Math.abs(netEdge) * 2),
      );
      const freshness = quoteFreshness(q, now);
      signals.push({
        eventKey,
        question: q.question,
        venue: q.venue,
        marketId: q.marketId,
        venuePrice: q.yesPrice,
        fairValue: fair.probability,
        edge,
        netEdge,
        effectiveThreshold: threshold,
        spread,
        quoteAgeSecs:
          freshness.ageMs !== null ? Math.round(freshness.ageMs / 1000) : undefined,
        stale: freshness.stale,
        direction: edge > 0 ? "BUY_YES" : "BUY_NO",
        confidence,
        rationale:
          `${q.venue} prices YES at ${q.yesPrice.toFixed(3)} vs fair ` +
          `${fair.probability.toFixed(3)} (${fair.method}); raw edge ` +
          `${edge >= 0 ? "+" : ""}${(edge * 100).toFixed(1)} pts vs threshold ` +
          `${(threshold * 100).toFixed(1)} pts (spread ${(spread * 100).toFixed(1)} + ` +
          `slippage buffer ${(SLIPPAGE_BUFFER * 100).toFixed(1)}); net edge after ` +
          `crossing costs ${netEdge >= 0 ? "+" : ""}${(netEdge * 100).toFixed(1)} pts` +
          (freshness.stale ? "; WARNING: quote is stale" : "") +
          `.`,
        url: q.url,
      });
    }
  }
  return signals.sort((a, b) => Math.abs(b.netEdge) - Math.abs(a.netEdge));
}
