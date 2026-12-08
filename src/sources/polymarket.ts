import type { MarketQuote } from "../types.ts";
import { fetchJson } from "./http.ts";

/**
 * Polymarket Gamma API — public, no key required.
 * Verified reachable 2026-12-02: GET https://gamma-api.polymarket.com/markets
 * returns live markets with outcomePrices, liquidity, volume24hr, bestBid/Ask.
 */
const GAMMA_BASE = "https://gamma-api.polymarket.com";
const PAGE_SIZE = 100;

interface GammaMarket {
  id: string;
  question: string;
  slug: string;
  outcomePrices?: string; // JSON-encoded "[yes, no]"
  liquidityNum?: number;
  volume24hr?: number;
  bestBid?: number;
  bestAsk?: number;
  endDate?: string;
}

/** Fetch up to `limit` active markets, highest 24h volume first. */
export async function fetchPolymarketMarkets(limit = 300): Promise<MarketQuote[]> {
  const quotes: MarketQuote[] = [];
  for (let offset = 0; offset < limit; offset += PAGE_SIZE) {
    const pageLimit = Math.min(PAGE_SIZE, limit - offset);
    const url =
      `${GAMMA_BASE}/markets?limit=${pageLimit}&offset=${offset}` +
      `&active=true&closed=false&order=volume24hr&ascending=false`;
    const raw = await fetchJson<GammaMarket[]>(url, { label: "Polymarket Gamma API" });
    const fetchedAt = new Date().toISOString();
    for (const m of raw) {
      let yes: number | undefined;
      try {
        yes = Number(JSON.parse(m.outcomePrices ?? "[]")[0]);
      } catch {
        yes = undefined;
      }
      if (yes === undefined || Number.isNaN(yes)) continue;
      quotes.push({
        venue: "polymarket",
        marketId: m.id,
        // Provisional key; the cross-venue matcher re-keys matched quotes
        // (see src/model/matcher.ts). Unmatched quotes keep their slug.
        eventKey: m.slug,
        question: m.question,
        yesPrice: yes,
        bestBid: m.bestBid,
        bestAsk: m.bestAsk,
        liquidityUsd: m.liquidityNum,
        volume24hUsd: m.volume24hr,
        endDate: m.endDate,
        fetchedAt,
        url: `https://polymarket.com/market/${m.slug}`,
      });
    }
    if (raw.length < pageLimit) break; // last page
  }
  return quotes;
}
