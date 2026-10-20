import assert from "node:assert/strict";
import test from "node:test";
import { MissiveClient } from "../src/client.js";

const token = "missive_pat-test-only";
const json = (data: unknown, init?: ResponseInit) => new Response(JSON.stringify(data), init);

test("only sends the bearer token to fixed Missive origin and refuses redirects", async () => {
  let calls = 0;
  const api = new MissiveClient(token, { minIntervalMs: 0, fetch: async (input, init) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.origin, "https://public.missiveapp.com");
    assert.equal(url.pathname, "/v1/conversations");
    assert.equal(url.searchParams.get("email"), "a+b@example.com");
    assert.equal(url.searchParams.get("unused"), null);
    assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${token}`);
    assert.equal(init?.redirect, "error");
    return json({ conversations: [] });
  } });
  await api.request("GET", "/conversations", { email: "a+b@example.com", unused: undefined });
  for (const path of ["https://example.com", "//example.com", "/../secret", "/messages/x?send=true", "/messages/%2e%2e"]) {
    await assert.rejects(api.request("GET", path), /Invalid/);
  }
  assert.equal(calls, 1);
});

test("returns actionable auth errors without echoing tokens", async () => {
  const api = new MissiveClient(token, { fetch: async () => json({ error: { message: `Denied ${token}` } }, { status: 403 }) });
  await assert.rejects(api.request("GET", "/organizations"), (error: Error) => {
    assert.match(error.message, /403.*REST API plan/);
    assert.ok(!error.message.includes(token));
    return true;
  });
});

test("retries a short GET rate limit once, respecting Retry-After", async () => {
  let calls = 0;
  const waits: number[] = [];
  const api = new MissiveClient(token, { minIntervalMs: 0, sleep: async (ms) => { waits.push(ms); }, fetch: async () => {
    calls++;
    return calls === 1 ? json({}, { status: 429, headers: { "Retry-After": "2" } }) : json({ organizations: [] });
  } });
  await api.request("GET", "/organizations");
  assert.equal(calls, 2);
  assert.ok(waits.some((ms) => ms > 1900 && ms <= 2000));
});

test("surfaces long rate limits promptly and does not retry POST failures", async () => {
  for (const method of ["GET", "POST"] as const) {
    let calls = 0;
    const api = new MissiveClient(token, { fetch: async () => {
      calls++;
      return json({}, { status: 429, headers: { "Retry-After": method === "GET" ? "900" : "1" } });
    } });
    await assert.rejects(api.request(method, "/drafts"), /429.*retry after/);
    assert.equal(calls, 1);
    if (method === "GET") {
      await assert.rejects(api.request("GET", "/users"), /429.*retry after/);
      assert.equal(calls, 1, "Calls during a long cooldown should fail promptly without more HTTP requests");
    }
  }
});

test("serializes parallel requests and recovers the queue after errors", async () => {
  let active = 0;
  let maximum = 0;
  let count = 0;
  const api = new MissiveClient(token, { minIntervalMs: 0, fetch: async () => {
    active++; maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--; count++;
    return count === 1 ? json({}, { status: 500 }) : json({ ok: true });
  } });
  const results = await Promise.allSettled([api.request("GET", "/users"), api.request("GET", "/teams"), api.request("GET", "/organizations")]);
  assert.equal(maximum, 1);
  assert.deepEqual(results.map((r) => r.status), ["rejected", "fulfilled", "fulfilled"]);
});

test("accepts successful empty write responses", async () => {
  for (const status of [201, 204]) {
    const api = new MissiveClient(token, { fetch: async () => new Response(null, { status }) });
    assert.deepEqual(await api.request("POST", "/drafts", {}, { drafts: { send: false } }), { success: true, status });
  }
});

test("network errors and timeouts never leak details or retry writes", async () => {
  for (const name of ["TimeoutError", "TypeError"]) {
    let count = 0;
    const api = new MissiveClient(token, { fetch: async () => {
      count++;
      throw Object.assign(new Error(token), { name });
    } });
    await assert.rejects(api.request("POST", "/drafts"), (error: Error) => {
      assert.ok(!error.message.includes(token));
      assert.match(error.message, /Writes are not retried/);
      return true;
    });
    assert.equal(count, 1);
  }
});
