import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MarketQuote, MispricingSignal, VenueId } from "./types.ts";
import type { MatchedPair } from "./model/matcher.ts";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Where scan snapshots live by default: `work/data/scan-snapshots/`,
 * OUTSIDE the radar-agent repo. Snapshots are raw operational data —
 * they accumulate for replay and for the demo ("here is what the radar
 * actually saw on Dec 5"), they are not source, and they must never
 * bloat or leak into the public repository. Override with
 * RADAR_SNAPSHOT_DIR.
 */
export function defaultSnapshotDir(): string {
  return (
    process.env.RADAR_SNAPSHOT_DIR ??
    join(here, "..", "..", "data", "scan-snapshots")
  );
}

export interface PairSummary {
  eventKey: string;
  score: number;
  sharedEntities: string[];
  sharedValues: number[];
  quotes: { venue: VenueId; marketId: string; yesPrice: number }[];
}

export interface ScanSnapshot {
  scannedAt: string;
  /** Every quote fetched, raw, exactly as the sources produced them. */
  quotes: MarketQuote[];
  pairs: PairSummary[];
  signals: MispricingSignal[];
  stats: Record<string, unknown>;
}

export function summarizePair(p: MatchedPair): PairSummary {
  return {
    eventKey: p.eventKey,
    score: p.score,
    sharedEntities: p.sharedEntities,
    sharedValues: p.sharedValues,
    quotes: [p.a, p.b].map((q) => ({
      venue: q.venue,
      marketId: q.marketId,
      yesPrice: q.yesPrice,
    })),
  };
}

/** Write the snapshot as `scan-<timestamp>.json`; returns the file path. */
export async function saveScanSnapshot(
  snapshot: ScanSnapshot,
  dir: string = defaultSnapshotDir(),
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const stamp = snapshot.scannedAt.replace(/[:.]/g, "-");
  const path = join(dir, `scan-${stamp}.json`);
  await writeFile(path, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
  return path;
}
