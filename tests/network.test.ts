import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MissiveClient } from "../src/client.js";
import { createNetworkServer, loadTransportConfig } from "../src/network.js";
import { createServer } from "../src/server.js";

const key = "k".repeat(64);
const pat = "missive-pat-never-return-to-clients";

test("transport defaults to stdio and HTTP requires a separate access key", async () => {
  assert.equal(await loadTransportConfig({}), null);
  await assert.rejects(loadTransportConfig({ MISSIVE_MCP_TRANSPORT: "sse" }), /stdio or http/);
  await assert.rejects(loadTransportConfig({ MISSIVE_MCP_TRANSPORT: "http" }), /bearer token/);
  await assert.rejects(loadTransportConfig({ MISSIVE_MCP_TRANSPORT: "http", MISSIVE_MCP_BEARER_TOKEN: "short" }), /bearer token/);
  for (const port of ["0", "65536", "8.5", "abc"]) {
    await assert.rejects(loadTransportConfig({ MISSIVE_MCP_TRANSPORT: "http", MISSIVE_MCP_BEARER_TOKEN: key, MISSIVE_MCP_PORT: port }), /MISSIVE_MCP_PORT/);
  }
  assert.deepEqual(await loadTransportConfig({ MISSIVE_MCP_TRANSPORT: "http", MISSIVE_MCP_BEARER_TOKEN: key }),
    { host: "127.0.0.1", port: 8080, bearerToken: key });
});

test("HTTP MCP authenticates every request and never exposes the PAT", async (t) => {
  const api = new MissiveClient(pat, { fetch: async () => Response.json({ organizations: [{ id: "org" }] }), minIntervalMs: 0 });
  const server = createNetworkServer({ host: "127.0.0.1", port: 0, bearerToken: key }, () => createServer(api));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const post = (headers: Record<string, string>, target = url) =>
    fetch(target, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: init });

  assert.equal((await post({})).status, 401);
  assert.equal((await post({ authorization: `Bearer ${"x".repeat(64)}` })).status, 401);
  assert.equal((await post({ authorization: `Bearer ${pat}` })).status, 401);
  assert.equal((await post({ authorization: `Bearer ${key}`, origin: "https://evil.example" })).status, 403);
  assert.equal((await post({ authorization: `Bearer ${key}` }, url + "?x=1")).status, 404);
  assert.equal((await fetch(url, { headers: { authorization: `Bearer ${key}` } })).status, 405);

  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
  try {
    const result = await client.callTool({ name: "list_organizations", arguments: {} });
    const text = JSON.stringify(result);
    assert.match(text, /org/);
    assert.ok(!text.includes(pat));
  } finally { await client.close(); }
});
