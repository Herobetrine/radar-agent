import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchJson } from "../src/sources/http.ts";

function fakeFetch(failures: number, status = 200) {
  let calls = 0;
  const impl = (async () => {
    calls++;
    if (calls <= failures) {
      return { ok: false, status: 429, statusText: "Too Many Requests", json: async () => ({}) };
    }
    return { ok: status === 200, status, statusText: "OK", json: async () => ({ hello: "world" }) };
  }) as unknown as typeof fetch;
  return { impl, calls: () => calls };
}

test("fetchJson retries transient failures and succeeds", async () => {
  const { impl, calls } = fakeFetch(2);
  const out = await fetchJson<{ hello: string }>("https://example.invalid/x", {
    label: "Test API",
    fetchImpl: impl,
    backoffMs: 1,
  });
  assert.equal(out.hello, "world");
  assert.equal(calls(), 3);
});

test("fetchJson gives up with a clear, labelled error", async () => {
  const { impl, calls } = fakeFetch(99);
  await assert.rejects(
    fetchJson("https://example.invalid/x", {
      label: "Kalshi API",
      retries: 2,
      fetchImpl: impl,
      backoffMs: 1,
    }),
    /Kalshi API: request failed after 2 attempt\(s\): HTTP 429/,
  );
  assert.equal(calls(), 2);
});
