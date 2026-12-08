import type { MarketQuote } from "../types.ts";
import { fetchJson } from "./http.ts";

/**
 * Kalshi Trade API v2 — market reads are public, no key required.
 * Verified reachable 2026-12-02: GET https://api.elections.kalshi.com/trade-api/v2/markets
 * Prices are dollar strings in [0, 1] (yes_bid_dollars / yes_ask_dollars).
 * The strike and direction live in the subtitle ("$69,800 or above",
 * "Hike 25bps"), so the quote's question carries title + subtitle — the
 * cross-venue matcher needs both to recognise the same event.
 */
const KALSHI_BASE = "https://api.elections.kalshi.com/trade-api/v2";

/**
 * Series fetched by default: crypto threshold markets and Fed decisions —
 * the categories where Polymarket lists the same events. KXBTC (range
 * markets) is deliberately excluded: "price in range" is a different
 * question from "above $X" and would only confuse the matcher.
 */
export const DEFAULT_SERIES = ["KXBTCD", "KXETH", "KXFEDDECISION", "KXNASDAQ100"];

interface KalshiMarket {
  ticker: string;
  event_ticker: string;
  title: string;
  subtitle?: string;
  yes_sub_title?: string;
  yes_bid_dollars?: string;
  yes_ask_dollars?: string;
  last_price_dollars?: string;
  volume_24h_fp?: string;
  open_interest_fp?: string;
  close_time?: string;
  status: string;
}

function toQuote(m: KalshiMarket, fetchedAt: string): MarketQuote | undefined {
  const bid = Number(m.yes_bid_dollars ?? NaN);
  const ask = Number(m.yes_ask_dollars ?? NaN);
  const last = Number(m.last_price_dollars ?? NaN);
  const mid = !Number.isNaN(bid) && !Number.isNaN(ask) && ask > 0 ? (bid + ask) / 2 : last;
  if (Number.isNaN(mid) || mid <= 0 || mid >= 1) return undefined;
  const sub = m.yes_sub_title ?? m.subtitle;
  // Kalshi contracts are $1 notional, so open interest in contracts is a
  // usable dollar-depth proxy for the fair-value weighting.
  const openInterest = Number(m.open_interest_fp ?? NaN);
  return {
    venue: "kalshi",
    marketId: m.ticker,
    // Provisional key; the matcher re-keys matched quotes.
    eventKey: m.event_ticker,
    question: sub && !m.title.includes(sub) ? `${m.title} — ${sub}` : m.title,
    yesPrice: mid,
    bestBid: Number.isNaN(bid) ? undefined : bid,
    bestAsk: Number.isNaN(ask) ? undefined : ask,
    liquidityUsd: Number.isNaN(openInterest) ? undefined : openInterest,
    volume24hUsd: Number(m.volume_24h_fp ?? NaN) || undefined,
    endDate: m.close_time,
    fetchedAt,
    url: `https://kalshi.com/markets/${m.event_ticker}`,
  };
}

/** Fetch open markets for one series, e.g. "KXBTCD" (BTC threshold markets). */
export async function fetchKalshiMarkets(seriesTicker: string, limit = 100): Promise<MarketQuote[]> {
  const url = `${KALSHI_BASE}/markets?series_ticker=${encodeURIComponent(seriesTicker)}&status=open&limit=${limit}`;
  const body = await fetchJson<{ markets?: KalshiMarket[] }>(url, { label: "Kalshi API" });
  const fetchedAt = new Date().toISOString();
  const quotes: MarketQuote[] = [];
  for (const m of body.markets ?? []) {
    const q = toQuote(m, fetchedAt);
    if (q) quotes.push(q);
  }
  return quotes;
}

/** Fetch the default series set, de-duplicated by ticker. */
export async function fetchKalshiAllSeries(
  series: string[] = DEFAULT_SERIES,
  perSeriesLimit = 100,
): Promise<MarketQuote[]> {
  const byTicker = new Map<string, MarketQuote>();
  for (const s of series) {
    for (const q of await fetchKalshiMarkets(s, perSeriesLimit)) {
      byTicker.set(q.marketId, q);
    }
  }
  return [...byTicker.values()];
}
