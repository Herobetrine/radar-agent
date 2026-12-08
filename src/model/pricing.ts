/**
 * Pricing math.
 *
 * The pm-AMM (Moallemi & Robinson, Paradigm 2024) models an event as a
 * Gaussian score S (point difference, vote margin, price minus strike…)
 * and prices the YES token at P(S_T > 0) = Φ( μ / (σ·√τ) ), where μ is the
 * current expected score, σ the per-unit-time volatility of the score and
 * τ the time left to expiry. We reuse that formula to cross-check market
 * prices for score-like markets (e.g. "BTC above $100k on Dec 31").
 */

/** Standard normal CDF (Abramowitz–Stegun 7.1.26, |ε| < 1.5e-7). */
export function normalCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly =
    t *
    (0.319381530 +
      t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const pdf = Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
  const cdf = 1 - pdf * poly;
  return x >= 0 ? cdf : 1 - cdf;
}

/**
 * Fair YES probability for a score-threshold market under the Gaussian
 * score model: fair = Φ( expectedScore / (sigmaPerDay · √daysToExpiry) ).
 * `expectedScore` is in the same units as `sigmaPerDay` (e.g. USD of
 * price-minus-strike for a BTC threshold market).
 */
export function pmAmmFairPrice(
  expectedScore: number,
  sigmaPerDay: number,
  daysToExpiry: number,
): number {
  if (daysToExpiry <= 0) return expectedScore > 0 ? 1 : 0;
  if (sigmaPerDay <= 0) throw new Error("sigmaPerDay must be > 0");
  return normalCdf(expectedScore / (sigmaPerDay * Math.sqrt(daysToExpiry)));
}

/** Inverse: the expected score implied by an observed market price. */
export function impliedScore(
  price: number,
  sigmaPerDay: number,
  daysToExpiry: number,
): number {
  // Rational approximation of the inverse normal CDF (Acklam's method).
  const p = Math.min(Math.max(price, 1e-9), 1 - 1e-9);
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  let q: number, r: number;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= 1 - plow) {
    q = p - 0.5;
    r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}
