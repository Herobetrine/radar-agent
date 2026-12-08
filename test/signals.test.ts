import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { MarketQuote } from "../src/types.ts";
import { detectMispricings } from "../src/model/signals.ts";
import { estimateFairValue } from "../src/model/fairValue.ts";
import { normalCdf, pmAmmFairPrice } from "../src/model/pricing.ts";

const here = dirname(fileURLToPath(import.meta.url));

test("sample data yields exactly one signal: cheap YES on pmamm BTC market", async () => {
  const raw = await readFile(join(here, "..", "data", "sample-markets.json"), "utf8");
  const quotes = JSON.parse(raw) as MarketQuote[];
  const signals = detectMispricings(quotes);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].venue, "pmamm");
  assert.equal(signals[0].direction, "BUY_YES");
  assert.ok(signals[0].edge > 0.09);
});

test("fair value shrinks toward the liquid venues", async () => {
  const raw = await readFile(join(here, "..", "data", "sample-markets.json"), "utf8");
  const quotes = (JSON.parse(raw) as MarketQuote[]).filter(
    (q) => q.eventKey === "btc-above-100k-2026-12-31",
  );
  const fair = estimateFairValue("btc-above-100k-2026-12-31", quotes);
  assert.equal(fair.probability, 0.62);
});

test("pm-AMM Gaussian pricing sanity", () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6);
  // Score at the strike with 30 days left -> coin flip.
  assert.ok(Math.abs(pmAmmFairPrice(0, 2000, 30) - 0.5) < 1e-9);
  // Score one daily-sigma above the strike, 1 day left -> ~84%.
  assert.ok(Math.abs(pmAmmFairPrice(2000, 2000, 1) - 0.8413) < 1e-3);
});
