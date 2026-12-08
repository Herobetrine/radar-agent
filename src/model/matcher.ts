import type { MarketQuote } from "../types.ts";

/**
 * Cross-venue event matching — deterministic rules only, no model calls.
 *
 * Two quotes are the same event when they share an *anchor* (a recognised
 * entity like BTC/FED, or a numeric value like a strike) and do not
 * contradict each other. Every score is a weighted sum of explainable
 * components, and three hard vetoes keep near-duplicate templates apart:
 *
 *   1. Direction conflict — one title says "above/hike", the other
 *      "below/cut": different questions.
 *   2. Strike conflict — both titles carry numeric values (strikes, bps)
 *      but share none: same template, different event.
 *   3. Expiry conflict — close dates more than 3 days apart.
 */

export const MATCH_THRESHOLD = 0.45;

const STOPWORDS = new Set([
  "will", "the", "a", "an", "on", "by", "at", "of", "to", "in", "for",
  "and", "or", "is", "be", "price", "their", "its", "it", "this", "that",
  "with", "from", "after", "before", "est", "edt", "cst", "pst", "utc",
  "am", "pm", "market", "markets", "contract", "contracts",
]);

const MONTH_ALIASES: Record<string, string> = {
  jan: "january", feb: "february", mar: "march", apr: "april",
  jun: "june", jul: "july", aug: "august", sep: "september",
  sept: "september", oct: "october", nov: "november", dec: "december",
};

/** Canonical entity -> alias tokens that imply it. */
const ENTITY_ALIASES: Record<string, string[]> = {
  BTC: ["bitcoin", "btc"],
  ETH: ["ethereum", "eth"],
  SOL: ["solana", "sol"],
  XRP: ["xrp", "ripple"],
  DOGE: ["dogecoin", "doge"],
  FED: ["fed", "federal", "reserve"],
  NASDAQ100: ["nasdaq"],
  GOLD: ["gold"],
  SILVER: ["silver"],
  OIL: ["oil", "crude", "wti"],
};

const TOKEN_TO_ENTITY = new Map<string, string>();
for (const [entity, aliases] of Object.entries(ENTITY_ALIASES)) {
  for (const a of aliases) TOKEN_TO_ENTITY.set(a, entity);
}

/** Kalshi tickers start KX<ASSET>..., e.g. KXBTCD-26DEC02... -> BTC. */
const TICKER_PREFIX_ENTITIES = ["BTC", "ETH", "SOL", "XRP", "DOGE", "FED", "NASDAQ"];

const UP_WORDS = new Set([
  "above", "over", "higher", "increase", "increases", "hike", "hikes",
  "raise", "raises", "reach", "reaches", "exceed", "greater", "up",
]);
const DOWN_WORDS = new Set([
  "below", "under", "lower", "decrease", "decreases", "cut", "cuts",
  "dip", "fall", "falls", "drop", "drops", "less", "down",
]);

export interface QuoteFeatures {
  /** Content tokens (stopwords removed, months normalised). */
  tokens: Set<string>;
  entities: Set<string>;
  /** Non-year numeric values: strikes, bps, percentages (as bps too). */
  values: number[];
  /** Calendar years mentioned (kept apart from values on purpose). */
  years: number[];
  directions: Set<"up" | "down">;
  /** YYYY-MM-DD of the quote's close, when known. */
  endDay?: string;
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => MONTH_ALIASES[t] ?? t);
}

export function extractFeatures(q: MarketQuote): QuoteFeatures {
  const rawTokens = tokenize(q.question);
  const tokens = new Set(rawTokens.filter((t) => !STOPWORDS.has(t) && !/^\d+$/.test(t)));

  const entities = new Set<string>();
  for (const t of rawTokens) {
    const e = TOKEN_TO_ENTITY.get(t);
    if (e) entities.add(e);
  }
  if (q.venue === "kalshi") {
    const rest = q.marketId.replace(/^KX/, "");
    for (const p of TICKER_PREFIX_ENTITIES) {
      if (rest.startsWith(p)) {
        entities.add(p === "NASDAQ" ? "NASDAQ100" : p);
        break;
      }
    }
  }

  const values: number[] = [];
  const years: number[] = [];
  // The suffix must not be followed by another letter: without that guard
  // "December 2026 meeting" parses as 2026 * 1e6 (the "m" of "meeting") —
  // observed live, 2026-12-02, where it faked a shared value across titles.
  const numRe = /\$?\s*(\d[\d,]*(?:\.\d+)?)\s*(k|m|bps|%)?(?![a-z])/gi;
  for (const match of q.question.matchAll(numRe)) {
    let v = Number(match[1].replace(/,/g, ""));
    const suffix = (match[2] ?? "").toLowerCase();
    if (suffix === "k") v *= 1_000;
    if (suffix === "m") v *= 1_000_000;
    if (Number.isInteger(v) && v >= 1900 && v <= 2100 && !suffix) {
      years.push(v);
    } else if (v >= 10 || suffix === "%" || suffix === "bps") {
      values.push(v);
      if (suffix === "%") values.push(v * 100); // 0.25% == 25bps
    }
  }

  // "No change / maintains / unchanged" is the zero-move outcome: give it
  // the explicit value 0 so it can pair with Kalshi's "0bps" markets and
  // veto against nonzero-move markets.
  if (/\b(no change|maintains?|unchanged|holds? (rates|steady))\b/.test(q.question.toLowerCase())) {
    values.push(0);
  }

  const directions = new Set<"up" | "down">();
  for (const t of rawTokens) {
    if (UP_WORDS.has(t)) directions.add("up");
    if (DOWN_WORDS.has(t)) directions.add("down");
  }

  return {
    tokens,
    entities,
    values: [...new Set(values)],
    years: [...new Set(years)],
    directions,
    endDay: q.endDate?.slice(0, 10),
  };
}

/**
 * Two values are "the same number" within rounding (69,799.99 == 69,800).
 * Kept tight (0.1%): strikes $100 apart at $60k are different events, and
 * a loose tolerance pairs them (observed live, 2026-12-02).
 */
function numbersEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(1, 0.001 * Math.max(Math.abs(a), Math.abs(b)));
}

function sharedNumbers(a: number[], b: number[]): number[] {
  return a.filter((x) => b.some((y) => numbersEqual(x, y)));
}

function dayDiff(a: string, b: string): number {
  return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
}

export interface PairScore {
  score: number;
  sharedEntities: string[];
  sharedValues: number[];
  sharedTokens: string[];
  /** Why the pair was rejected, when score is 0 due to a veto. */
  veto?: string;
}

export function scorePair(a: QuoteFeatures, b: QuoteFeatures): PairScore {
  const sharedEntities = [...a.entities].filter((e) => b.entities.has(e));
  const sharedValues = sharedNumbers(a.values, b.values);
  const sharedTokens = [...a.tokens].filter((t) => b.tokens.has(t));
  const none: PairScore = { score: 0, sharedEntities, sharedValues, sharedTokens };

  // No anchor: nothing concrete ties these two questions together.
  if (sharedEntities.length === 0 && sharedValues.length === 0) return none;

  // Veto 1: direction conflict.
  if (
    a.directions.size > 0 &&
    b.directions.size > 0 &&
    ![...a.directions].some((d) => b.directions.has(d))
  ) {
    return { ...none, veto: "direction conflict" };
  }

  // Veto 2: both carry numeric values but share none -> different strikes.
  if (a.values.length > 0 && b.values.length > 0 && sharedValues.length === 0) {
    return { ...none, veto: "numeric values conflict (different strikes)" };
  }

  // Veto 3: expiries far apart.
  if (a.endDay && b.endDay && dayDiff(a.endDay, b.endDay) > 3) {
    return { ...none, veto: "expiry dates more than 3 days apart" };
  }

  // Veto 4: exactly one side carries numeric values and the titles are
  // otherwise dissimilar — e.g. Polymarket "Bitcoin Up or Down?" (a
  // direction market) vs a Kalshi strike market. A genuine pair where one
  // title omits the number still has near-identical wording.
  const unionEarly = new Set([...a.tokens, ...b.tokens]);
  const tokenScoreEarly = unionEarly.size === 0 ? 0 : sharedTokens.length / unionEarly.size;
  if ((a.values.length === 0) !== (b.values.length === 0) && tokenScoreEarly < 0.55) {
    return { ...none, veto: "one side has numeric values, titles too dissimilar" };
  }

  const entityScore =
    a.entities.size === 0 || b.entities.size === 0
      ? 0
      : sharedEntities.length / Math.min(a.entities.size, b.entities.size);
  const numberScore =
    a.values.length === 0 && b.values.length === 0
      ? 0.5
      : a.values.length === 0 || b.values.length === 0
        ? 0
        : sharedValues.length / Math.max(a.values.length, b.values.length);
  const union = new Set([...a.tokens, ...b.tokens]);
  const tokenScore = union.size === 0 ? 0 : sharedTokens.length / union.size;
  let dateScore = 0;
  if (a.endDay && b.endDay) {
    const d = dayDiff(a.endDay, b.endDay);
    dateScore = d === 0 ? 1 : d <= 3 ? 0.6 : 0;
  } else if (sharedTokens.some((t) => Object.values(MONTH_ALIASES).includes(t))) {
    dateScore = 0.4;
  }

  return {
    score: 0.35 * entityScore + 0.3 * numberScore + 0.25 * tokenScore + 0.1 * dateScore,
    sharedEntities,
    sharedValues,
    sharedTokens,
  };
}

export interface MatchedPair {
  a: MarketQuote;
  b: MarketQuote;
  score: number;
  sharedEntities: string[];
  sharedValues: number[];
  sharedTokens: string[];
  eventKey: string;
}

export interface MatchOutcome {
  /** All quotes; matched ones re-keyed to their shared event key. */
  quotes: MarketQuote[];
  pairs: MatchedPair[];
  unmatched: MarketQuote[];
  stats: {
    perVenue: Record<string, number>;
    candidatePairs: number;
    matchedPairs: number;
    unmatchedPerVenue: Record<string, number>;
  };
}

/**
 * Greedy one-to-one matching across venues: highest-scoring candidate
 * pairs claim their quotes first, so a quote joins at most one event.
 */
export function matchCrossVenue(quotes: MarketQuote[]): MatchOutcome {
  const features = new Map<MarketQuote, QuoteFeatures>();
  for (const q of quotes) features.set(q, extractFeatures(q));

  interface Candidate { a: MarketQuote; b: MarketQuote; s: PairScore }
  const candidates: Candidate[] = [];
  for (let i = 0; i < quotes.length; i++) {
    for (let j = i + 1; j < quotes.length; j++) {
      const a = quotes[i];
      const b = quotes[j];
      if (a.venue === b.venue) continue;
      const s = scorePair(features.get(a)!, features.get(b)!);
      if (s.score >= MATCH_THRESHOLD) candidates.push({ a, b, s });
    }
  }
  candidates.sort(
    (x, y) =>
      y.s.score - x.s.score ||
      x.a.marketId.localeCompare(y.a.marketId) ||
      x.b.marketId.localeCompare(y.b.marketId),
  );

  const claimed = new Set<MarketQuote>();
  const pairs: MatchedPair[] = [];
  const usedKeys = new Set<string>();
  const rekeyed = new Map<MarketQuote, MarketQuote>();
  for (const { a, b, s } of candidates) {
    if (claimed.has(a) || claimed.has(b)) continue;
    claimed.add(a);
    claimed.add(b);
    const base =
      `x-${s.sharedEntities.join("-").toLowerCase() || "evt"}` +
      (s.sharedValues.length ? `-${s.sharedValues[0]}` : "");
    let eventKey = base;
    for (let n = 2; usedKeys.has(eventKey); n++) eventKey = `${base}-${n}`;
    usedKeys.add(eventKey);
    pairs.push({
      a, b,
      score: s.score,
      sharedEntities: s.sharedEntities,
      sharedValues: s.sharedValues,
      sharedTokens: s.sharedTokens,
      eventKey,
    });
    rekeyed.set(a, { ...a, eventKey });
    rekeyed.set(b, { ...b, eventKey });
  }

  const perVenue: Record<string, number> = {};
  const unmatchedPerVenue: Record<string, number> = {};
  for (const q of quotes) perVenue[q.venue] = (perVenue[q.venue] ?? 0) + 1;
  const unmatched = quotes.filter((q) => !claimed.has(q));
  for (const q of unmatched) {
    unmatchedPerVenue[q.venue] = (unmatchedPerVenue[q.venue] ?? 0) + 1;
  }

  return {
    quotes: quotes.map((q) => rekeyed.get(q) ?? q),
    pairs,
    unmatched,
    stats: {
      perVenue,
      candidatePairs: candidates.length,
      matchedPairs: pairs.length,
      unmatchedPerVenue,
    },
  };
}

export interface AttachOutcome {
  /** Extra quotes re-keyed onto an existing pair's shared event key. */
  attached: MarketQuote[];
  /** Extra quotes that matched no existing pair (counted, never forced). */
  unattached: MarketQuote[];
}

/**
 * Expiry tolerance for attaching a third-source quote to a pair.
 * scorePair's date feature compares calendar days in the question
 * text, which cannot separate same-strike DAILY markets on adjacent
 * days — observed live on devnet (2026-12-03), where pm-AMM BTC
 * $60,000 markets settling Dec 3 and Dec 5 both scored >= threshold
 * against a Dec 2 Polymarket/Kalshi pair. Daily markets are 24h
 * apart, so a 12h window can never confuse neighbouring days, while
 * still absorbing cross-venue settlement-hour differences.
 */
export const ATTACH_EXPIRY_TOLERANCE_MS = 12 * 3_600_000;

function expiryCloseToPair(q: MarketQuote, pair: MatchedPair): boolean {
  const t = q.endDate ? Date.parse(q.endDate) : NaN;
  if (Number.isNaN(t)) return true; // no timestamp to check — score governs
  for (const member of [pair.a, pair.b]) {
    const m = member.endDate ? Date.parse(member.endDate) : NaN;
    if (!Number.isNaN(m) && Math.abs(t - m) > ATTACH_EXPIRY_TOLERANCE_MS) {
      return false;
    }
  }
  return true;
}

/**
 * Attach extra quotes (e.g. from a third venue that joined the scan
 * late) onto already-matched pairs. A quote attaches only if it agrees
 * with BOTH members of a pair at or above MATCH_THRESHOLD — agreement
 * with one member could be a same-template/different-strike trap, and
 * scorePair's vetoes (direction/strike/expiry conflicts) apply against
 * each member — AND its settlement time sits within
 * ATTACH_EXPIRY_TOLERANCE_MS of both members. Best-scoring pair wins;
 * no pair, no attachment.
 */
export function attachQuotesToPairs(
  extra: MarketQuote[],
  pairs: MatchedPair[],
): AttachOutcome {
  const pairFeatures = pairs.map((p) => ({
    pair: p,
    fa: extractFeatures(p.a),
    fb: extractFeatures(p.b),
  }));
  const attached: MarketQuote[] = [];
  const unattached: MarketQuote[] = [];
  for (const q of extra) {
    const fq = extractFeatures(q);
    let best: { eventKey: string; score: number } | undefined;
    for (const { pair, fa, fb } of pairFeatures) {
      const score = Math.min(scorePair(fq, fa).score, scorePair(fq, fb).score);
      if (
        score >= MATCH_THRESHOLD &&
        expiryCloseToPair(q, pair) &&
        (!best || score > best.score)
      ) {
        best = { eventKey: pair.eventKey, score };
      }
    }
    if (best) attached.push({ ...q, eventKey: best.eventKey });
    else unattached.push(q);
  }
  return { attached, unattached };
}
