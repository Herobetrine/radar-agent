/**
 * JSON fetch with retries, per-attempt timeout, and errors that say which
 * venue failed and why. Public APIs rate-limit and hiccup; a radar that
 * dies on the first 429 is not a radar.
 */

export interface FetchJsonOptions {
  /** Human-readable source name used in error messages. */
  label: string;
  /** Total attempts including the first. Default 3. */
  retries?: number;
  /** Per-attempt timeout in ms. Default 10_000. */
  timeoutMs?: number;
  /** Injectable for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Base backoff in ms; attempt n waits base * 2^(n-1) + jitter. */
  backoffMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fetchJson<T>(url: string, opts: FetchJsonOptions): Promise<T> {
  const retries = opts.retries ?? 3;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const doFetch = opts.fetchImpl ?? fetch;
  let lastError: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await doFetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
      }
      return (await res.json()) as T;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        const backoff = (opts.backoffMs ?? 500) * 2 ** (attempt - 1);
        await sleep(backoff + Math.random() * 250);
      }
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`${opts.label}: request failed after ${retries} attempt(s): ${detail} [${url}]`);
}
