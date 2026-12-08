import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { MarketQuote } from "./types.ts";
import { estimateFairValue, groupByEvent } from "./model/fairValue.ts";
import { detectMispricings } from "./model/signals.ts";
import { attachQuotesToPairs, matchCrossVenue } from "./model/matcher.ts";
import { findStaleQuotes } from "./model/freshness.ts";
import { saveScanSnapshot, summarizePair } from "./snapshot.ts";
import { fetchPolymarketMarkets } from "./sources/polymarket.ts";
import { fetchKalshiAllSeries } from "./sources/kalshi.ts";
import { fetchPmAmmQuotes, type PmAmmFetchResult } from "./sources/pmamm.ts";

const here = dirname(fileURLToPath(import.meta.url));

function printReport(quotes: MarketQuote[]): void {
  for (const [eventKey, group] of groupByEvent(quotes)) {
    const fair = estimateFairValue(eventKey, group);
    console.log(`\n${group[0].question}`);
    for (const q of group) {
      console.log(
        `  ${q.venue.padEnd(10)} YES ${q.yesPrice.toFixed(3)}  (liq $${(q.liquidityUsd ?? 0).toLocaleString()})`,
      );
    }
    console.log(`  fair value ${fair.probability.toFixed(3)} — ${fair.method}`);
  }
  const signals = detectMispricings(quotes);
  console.log(`\n=== ${signals.length} mispricing signal(s) ===`);
  for (const s of signals) {
    console.log(
      `[${s.direction}] ${s.venue} :: ${s.question}\n  ${s.rationale}\n  confidence ${(s.confidence * 100).toFixed(0)}%`,
    );
  }
}

async function demo(): Promise<void> {
  const path = join(here, "..", "data", "sample-markets.json");
  const quotes = JSON.parse(await readFile(path, "utf8")) as MarketQuote[];
  console.log("Radar Agent — offline demo on bundled sample data");
  printReport(quotes);
}

/** Fetch one venue, reporting failure clearly instead of dying silently. */
async function tryFetch(
  name: string,
  fn: () => Promise<MarketQuote[]>,
): Promise<MarketQuote[]> {
  try {
    const quotes = await fn();
    console.log(`fetched ${quotes.length} ${name} quotes`);
    return quotes;
  } catch (err) {
    console.error(`ERROR: ${name} fetch failed — ${err instanceof Error ? err.message : err}`);
    return [];
  }
}

async function scan(): Promise<void> {
  const scannedAt = new Date();
  console.log("Radar Agent — live scan (Polymarket + Kalshi + pm-AMM devnet)");
  // pm-AMM is best-effort: it is a young devnet source, and its failure
  // must not blind the two established feeds.
  let pmamm: PmAmmFetchResult = { quotes: [], skipped: [], totalMarkets: 0 };
  let pmammError: string | undefined;
  const [poly, kalshi] = await Promise.all([
    tryFetch("Polymarket", () => fetchPolymarketMarkets(300)),
    tryFetch("Kalshi", () => fetchKalshiAllSeries()),
    fetchPmAmmQuotes()
      .then((r) => {
        pmamm = r;
        console.log(
          `fetched ${r.quotes.length} pm-AMM quotes (${r.totalMarkets} markets on devnet, ${r.skipped.length} skipped)`,
        );
      })
      .catch((err) => {
        pmammError = err instanceof Error ? err.message : String(err);
        console.error(`WARNING: pm-AMM fetch failed — ${pmammError} (continuing with two venues)`);
      }),
  ]);
  if (poly.length === 0 || kalshi.length === 0) {
    console.error("scan aborted: need live quotes from both venues to match events");
    process.exitCode = 1;
    return;
  }

  const outcome = matchCrossVenue([...poly, ...kalshi]);
  const { stats } = outcome;
  console.log(
    `\n=== matching: ${stats.candidatePairs} candidate pair(s) -> ` +
      `${stats.matchedPairs} matched, ` +
      `${stats.unmatchedPerVenue["polymarket"] ?? 0} Polymarket + ` +
      `${stats.unmatchedPerVenue["kalshi"] ?? 0} Kalshi unmatched ===`,
  );
  for (const p of outcome.pairs) {
    console.log(
      `\n[${p.eventKey}] score ${p.score.toFixed(2)} ` +
        `(shared: ${[...p.sharedEntities, ...p.sharedValues.map(String)].join(", ") || "-"})`,
    );
    console.log(`  polymarket YES ${p.a.venue === "polymarket" ? p.a.yesPrice.toFixed(3) : p.b.yesPrice.toFixed(3)}  ${p.a.question}`);
    console.log(`  kalshi     YES ${p.a.venue === "kalshi" ? p.a.yesPrice.toFixed(3) : p.b.yesPrice.toFixed(3)}  ${p.b.question}`);
  }

  // Third source: try to attach each pm-AMM quote onto a matched pair.
  // No overlap is the expected outcome today (devnet markets are
  // test/demo topics), so unattached quotes are counted, never forced.
  const attach = attachQuotesToPairs(pmamm.quotes, outcome.pairs);
  console.log(
    `\n=== pm-AMM: ${pmamm.quotes.length} quote(s) -> ${attach.attached.length} attached to a matched event, ` +
      `${attach.unattached.length} unmatched (counted separately) ===`,
  );
  for (const q of attach.attached) {
    console.log(`  attached [${q.eventKey}] pmamm YES ${q.yesPrice.toFixed(3)}  ${q.question}`);
  }
  for (const q of attach.unattached.slice(0, 10)) {
    console.log(`  unmatched pmamm YES ${q.yesPrice.toFixed(3)}  ${q.question}`);
  }
  if (attach.unattached.length > 10) {
    console.log(`  … and ${attach.unattached.length - 10} more unmatched pm-AMM quote(s)`);
  }

  const allQuotes = [...outcome.quotes, ...attach.attached, ...attach.unattached];

  // Freshness: stale quotes are excluded from consensus inside signal
  // detection; here they are surfaced so a stalled feed is visible.
  const stale = findStaleQuotes(allQuotes, scannedAt);
  console.log(`\n=== freshness: ${stale.length} stale quote(s) (>10 min old) ===`);
  for (const s of stale.slice(0, 10)) {
    console.log(
      `  stale ${s.quote.venue} (${Math.round(s.ageMs / 60_000)} min old)  ${s.quote.question}`,
    );
  }

  // Fair values + signals over the matched groups (singletons cannot signal).
  const groups = groupByEvent(allQuotes);
  const matchedQuotes = allQuotes.filter((q) => q.eventKey.startsWith("x-"));
  console.log(`\n=== fair values for ${outcome.pairs.length} matched event(s) ===`);
  for (const p of outcome.pairs) {
    const group = groups.get(p.eventKey) ?? [];
    const fair = estimateFairValue(p.eventKey, group);
    const prices = group
      .map((q) => `${q.venue} ${q.yesPrice.toFixed(3)}`)
      .join("  vs  ");
    console.log(`  ${prices}  ->  fair ${fair.probability.toFixed(3)} (${fair.method})`);
  }

  const signals = detectMispricings(matchedQuotes, scannedAt);
  console.log(`\n=== ${signals.length} mispricing signal(s) ===`);
  for (const s of signals) {
    const group = groups.get(s.eventKey) ?? [];
    const other = group.find((q) => q.venue !== s.venue);
    console.log(
      `[${s.direction}] ${s.question}\n` +
        `  ${s.venue} ${s.venuePrice.toFixed(3)} vs ${other?.venue ?? "?"} ${other?.yesPrice.toFixed(3) ?? "?"}; ` +
        `fair ${s.fairValue.toFixed(3)}; raw deviation ${(s.edge * 100).toFixed(1)} pts; ` +
        `net after spread+slippage ${(s.netEdge * 100).toFixed(1)} pts ` +
        `(threshold ${(s.effectiveThreshold * 100).toFixed(1)} pts); ` +
        `confidence ${(s.confidence * 100).toFixed(0)}%` +
        (s.stale ? "; STALE QUOTE" : "") +
        (s.quoteAgeSecs !== undefined ? `; quote age ${s.quoteAgeSecs}s` : ""),
    );
  }

  // Archive the raw scan (quotes, pairs, signals) outside the repo for
  // replay and demo material.
  try {
    const path = await saveScanSnapshot({
      scannedAt: scannedAt.toISOString(),
      quotes: allQuotes,
      pairs: outcome.pairs.map(summarizePair),
      signals,
      stats: {
        fetchedPerVenue: {
          polymarket: poly.length,
          kalshi: kalshi.length,
          pmamm: pmamm.quotes.length,
        },
        pmammTotalMarkets: pmamm.totalMarkets,
        // Counts by reason only — the full skipped list (thousands of
        // resolved devnet markets) would bloat every snapshot.
        pmammSkipped: pmamm.skipped.reduce<Record<string, number>>((acc, s) => {
          acc[s.reason] = (acc[s.reason] ?? 0) + 1;
          return acc;
        }, {}),
        pmammError: pmammError ?? null,
        candidatePairs: stats.candidatePairs,
        matchedPairs: stats.matchedPairs,
        unmatchedPerVenue: stats.unmatchedPerVenue,
        pmammAttached: attach.attached.length,
        pmammUnattached: attach.unattached.length,
        staleQuotes: stale.length,
        signals: signals.length,
      },
    });
    console.log(`\nsnapshot saved: ${path}`);
  } catch (err) {
    console.error(
      `WARNING: snapshot save failed — ${err instanceof Error ? err.message : err}`,
    );
  }
}

const mode = process.argv[2] ?? "demo";
if (mode === "scan") {
  await scan();
} else if (mode === "trade") {
  // One-tap follow-through on devnet: scan -> fund demo wallet -> swap.
  const { runTradeFlow } = await import("./execute/run.ts");
  const amountUsdc = Number(process.argv[3] ?? "") || undefined;
  await runTradeFlow(amountUsdc ? { amountUsdc } : {});
} else {
  await demo();
}
