# Radar Agent

A cross-venue radar for prediction markets. The same event is often priced
differently on Polymarket, Kalshi, and Solana's pm-AMM — Radar Agent finds
which venue is wrong, estimates the fair price from a liquidity-weighted
cross-venue consensus, and (on devnet) follows the signal with a one-tap
trade on pm-AMM.

## What it does

- **Fetch** live prices from Polymarket (Gamma API), Kalshi (Trade API v2),
  and pm-AMM on Solana devnet (official `@pm-amm/sdk`, read-only).
- **Match** the same event across venues (rule-based, explainable, no model calls).
- **Price** a fair probability as the liquidity-weighted median consensus.
- **Signal** when a venue deviates by more than `max(3 pts, that venue's spread)`,
  with net edge after spread + slippage, confidence, and quote freshness.
- **Execute** (devnet): one command funds the demo wallet from faucets,
  re-scans live, and swaps on the best pm-AMM signal — receipt with a
  Solscan devnet link.
- **Show** a static dashboard with live signals and archived examples.

## Real example (2026-12-03)

pm-AMM devnet market "BTC closes above $60,000 — Dec 2" sat at its seed price
0.500 while Polymarket + Kalshi agreed on ~0.18. Radar flagged BUY_NO:
raw edge −31.5 pts, net −30.5 pts, confidence 0.95.

## Real example (2026-12-05, even bigger)

pm-AMM devnet market "BTC closes above $52,000" at 0.476 while Polymarket
was already at 0.004. Radar flagged BUY_NO: net edge −46.2 pts,
confidence 0.95. Both are cases of pm-AMM seed prices not keeping up —
the radar spotted them first.

## Executed demo trade (2026-12-07)

The radar caught pm-AMM pricing "BTC above $48,000" (D1208) at 0.639 vs a
cross-venue fair value of 0.325 — BUY_NO, net edge −30.4 pts, confidence
0.80 — and the one-tap follow-through executed on devnet:

- Paid 10 mUSDC, received 22.84397 NO tokens (fee 0.000005 SOL)
- Tx: https://solscan.io/tx/4iRyyc2shuQEPZMjs9MJeRYVdPd9NUJ7TPb5qH4vJBTCFAV7FVwdkjBgKajchh3BBUXohqW1cfYdE2VQjYZtPM94?cluster=devnet

## Run it

npm install
npm run demo    # offline sample: two events, one deliberate mispricing
npm run scan    # live three-venue scan
npm run dashboard  # rebuild the static dashboard
node src/index.ts trade   # devnet: fund, scan, trade best pm-AMM signal

## How the fair price works

Liquidity-weighted median across venues (log-damped weights so no single
venue dominates), with spread-aware thresholds and a 10-minute quote
freshness rule. pm-AMM prices use the program's own math:
P = Φ((reserve_no − reserve_yes) / L_eff), with L_eff evaluated at
last_accrual_ts — see `src/sources/pmamm.ts` for the fixed-point details.

## Built during the Solana Perps & Prediction Markets Hackathon (Dec 1–8, 2026)
