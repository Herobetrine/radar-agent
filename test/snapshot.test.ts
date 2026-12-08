import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveScanSnapshot, type ScanSnapshot } from "../src/snapshot.ts";

test("saveScanSnapshot writes a timestamped JSON archive outside the repo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "radar-snapshots-"));
  const snapshot: ScanSnapshot = {
    scannedAt: "2026-12-03T01:02:03.456Z",
    quotes: [
      {
        venue: "polymarket",
        marketId: "p1",
        eventKey: "k",
        question: "Q?",
        yesPrice: 0.5,
        fetchedAt: "2026-12-03T01:02:03Z",
      },
    ],
    pairs: [],
    signals: [],
    stats: { matchedPairs: 0 },
  };
  const path = await saveScanSnapshot(snapshot, dir);
  assert.match(path, /scan-2026-12-03T01-02-03-456Z\.json$/);
  const parsed = JSON.parse(await readFile(path, "utf8")) as ScanSnapshot;
  assert.equal(parsed.scannedAt, snapshot.scannedAt);
  assert.equal(parsed.quotes.length, 1);
  assert.equal(parsed.quotes[0].venue, "polymarket");
  assert.deepEqual(parsed.stats, { matchedPairs: 0 });
});
