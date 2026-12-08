/** Shared types for Radar Agent. Prices are probabilities in [0, 1]. */

export type VenueId = "polymarket" | "kalshi" | "pmamm";

/** One venue's quote for one binary (YES/NO) prediction market. */
export interface MarketQuote {
  venue: VenueId;
  /** Venue-native market id (condition id, ticker, or market PDA). */
  marketId: string;
  /** Cross-venue event key used to group quotes about the same event. */
  eventKey: string;
  question: string;
  /** Implied probability of YES (mid or last price, venue-dependent). */
  yesPrice: number;
  bestBid?: number;
  bestAsk?: number;
  liquidityUsd?: number;
  volume24hUsd?: number;
  /** ISO timestamp of expiry / close. */
  endDate?: string;
  /** ISO timestamp of when this quote was fetched from the venue. */
  fetchedAt: string;
  url?: string;
}

export interface FairValueEstimate {
  eventKey: string;
  /** Estimated fair probability of YES. */
  probability: number;
  /** How the estimate was produced, for display in the UI / video. */
  method: string;
  /** Number of venue quotes that went into the estimate. */
  venuesUsed: number;
}

export type SignalDirection = "BUY_YES" | "BUY_NO";

export interface MispricingSignal {
  eventKey: string;
  question: string;
  venue: VenueId;
  marketId: string;
  /** The venue's current YES price. */
  venuePrice: number;
  fairValue: number;
  /** fairValue - venuePrice; positive means YES looks cheap on this venue. */
  edge: number;
  /**
   * What is left of the edge after paying to capture it: |edge| reduced
   * by the venue's spread plus the slippage buffer, sign preserved.
   * This is the number a trader actually keeps, so it is the headline.
   */
  netEdge: number;
  /** The bar this quote had to clear: max(MIN_EDGE, spread + SLIPPAGE_BUFFER). */
  effectiveThreshold: number;
  /** The venue's bid/ask spread at scan time (0 when it quotes no book). */
  spread: number;
  /** Age of the flagged quote in seconds at detection time, when timestamped. */
  quoteAgeSecs?: number;
  /**
   * True when the flagged quote was itself past the freshness limit.
   * Only possible when its whole event group was stale (no fresh
   * consensus existed to exclude it against).
   */
  stale: boolean;
  direction: SignalDirection;
  /** 0..1 heuristic: venues agreeing, liquidity depth, edge size. */
  confidence: number;
  rationale: string;
  url?: string;
}
