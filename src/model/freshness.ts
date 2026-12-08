import type { MarketQuote } from "../types.ts";

/**
 * Maximum age a quote may reach before it is treated as stale.
 *
 * Why 10 minutes: a full scan (paginated fetches of ~600 quotes plus
 * matching) completes in well under a minute, and the liquid venues
 * reprice on news within seconds-to-minutes. 10 minutes is roughly an
 * order of magnitude above a healthy fetch lag — loose enough that a
 * slow-but-live source is never dropped — yet tight enough that a
 * stalled feed (dead API, frozen cache, hung cron) is caught before its
 * frozen price fabricates a phantom deviation against the fresh quotes
 * it is grouped with. Configurable here in one place on purpose.
 */
export const MAX_QUOTE_AGE_MS = 10 * 60_000;

export interface QuoteFreshness {
  /** Age in ms at `now`; null when the quote carries no usable timestamp. */
  ageMs: number | null;
  stale: boolean;
}

/**
 * Freshness of one quote. Quotes without a timestamp (offline sample
 * data, hand-built fixtures) are treated as *unknown age*, never stale:
 * staleness is a live-feed failure mode, and silently dropping untimed
 * data would break the offline demo and unit fixtures.
 */
export function quoteFreshness(q: MarketQuote, now: Date): QuoteFreshness {
  if (!q.fetchedAt) return { ageMs: null, stale: false };
  const t = Date.parse(q.fetchedAt);
  if (Number.isNaN(t)) return { ageMs: null, stale: false };
  // Clamp at 0: a quote stamped during this scan can sit a few ms in
  // the "future" relative to a scan-start timestamp.
  const ageMs = Math.max(0, now.getTime() - t);
  return { ageMs, stale: ageMs > MAX_QUOTE_AGE_MS };
}

export interface StaleQuote {
  quote: MarketQuote;
  ageMs: number;
}

/** All quotes past the staleness limit, oldest first, for scan reporting. */
export function findStaleQuotes(quotes: MarketQuote[], now: Date): StaleQuote[] {
  const stale: StaleQuote[] = [];
  for (const q of quotes) {
    const f = quoteFreshness(q, now);
    if (f.stale && f.ageMs !== null) stale.push({ quote: q, ageMs: f.ageMs });
  }
  return stale.sort((a, b) => b.ageMs - a.ageMs);
}
