import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MissiveClient } from "../src/client.js";
import { createServer } from "../src/server.js";

const id = "11111111-1111-4111-8111-111111111111";
const email = { from_field: { address: "sender@example.com" }, to_fields: [{ address: "recipient@example.com" }], body: "Test" };

async function connect(flags = {}, fetcher: typeof fetch = async () => new Response("{}")) {
  const server = createServer(new MissiveClient("test-token", { fetch: fetcher, minIntervalMs: 0 }), flags);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return client;
}

test("tool permissions are reflected in discovery and annotations", async () => {
  for (const flags of [{}, { enableDrafts: true }, { enableSend: true }, { enableLabels: true }]) {
    const client = await connect(flags);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      assert.ok(names.includes("get_messages"));
      assert.equal(names.includes("create_draft"), "enableDrafts" in flags);
      assert.equal(names.includes("send_email"), "enableSend" in flags);
      assert.equal(names.includes("add_conversation_labels"), "enableLabels" in flags);
      for (const tool of tools) {
        const mutation = ["create_draft", "delete_draft", "send_email", "add_conversation_labels"].includes(tool.name);
        assert.equal(tool.annotations?.readOnlyHint, !mutation);
        assert.equal(tool.inputSchema.additionalProperties, false);
      }
      if (!("enableSend" in flags)) assert.equal((await client.callTool({ name: "send_email", arguments: email })).isError, true);
    } finally { await client.close(); }
  }
});

test("draft creation rejects sending, scheduling, and unexpected fields before reaching API", async () => {
  const calls: RequestInit[] = [];
  const client = await connect({ enableDrafts: true }, async (_, init) => {
    calls.push(init!); return new Response('{"drafts":{"id":"test"}}');
  });
  try {
    for (const extra of [{ send: true }, { send_at: 2000000000 }, { auto_followup: true }, { close: true }]) {
      const result = await client.callTool({ name: "create_draft", arguments: { ...email, ...extra } });
      assert.equal(result.isError, true);
    }
    assert.equal(calls.length, 0);
    const result = await client.callTool({ name: "create_draft", arguments: { ...email, conversation: id } });
    assert.ok(!result.isError);
    const body = JSON.parse(String(calls[0].body));
    assert.equal(body.drafts.send, false);
    assert.equal(body.drafts.conversation, id);
    assert.equal(body.drafts.quote_previous_message, false);
    assert.equal(body.drafts.send_at, undefined);
  } finally { await client.close(); }
});

test("mailbox defaults, team filters, pagination, and exclusive contact filters", async () => {
  const urls: URL[] = [];
  const client = await connect({}, async (input) => { urls.push(new URL(String(input))); return new Response('{"conversations":[]}'); });
  try {
    await client.callTool({ name: "list_conversations", arguments: {} });
    assert.equal(urls[0].searchParams.get("all"), "true");
    await client.callTool({ name: "list_conversations", arguments: { team_inbox: id, until: 1234.5, limit: 2 } });
    assert.equal(urls[1].searchParams.get("all"), null);
    assert.equal(urls[1].searchParams.get("team_inbox"), id);
    assert.equal(urls[1].searchParams.get("until"), "1234.5");
    assert.equal((await client.callTool({ name: "list_conversations", arguments: { email: "a@example.com", domain: "example.com" } })).isError, true);
    assert.equal((await client.callTool({ name: "list_conversations", arguments: { limit: 1 } })).isError, true);
    assert.equal(urls.length, 2);
  } finally { await client.close(); }
});

test("fetches complete messages in a batch and encodes RFC message ID lookups", async () => {
  const urls: URL[] = [];
  const client = await connect({}, async (input) => { urls.push(new URL(String(input))); return new Response('{"messages":[]}'); });
  try {
    await client.callTool({ name: "get_messages", arguments: { message_ids: [id, id] } });
    assert.equal(urls[0].pathname, `/v1/messages/${id},${id}`);
    await client.callTool({ name: "find_messages_by_email_message_id", arguments: { email_message_id: "<test+id@example.com>" } });
    assert.equal(urls[1].searchParams.get("email_message_id"), "<test+id@example.com>");
    assert.equal((await client.callTool({ name: "get_messages", arguments: { message_ids: ["../../other"] } })).isError, true);
    assert.equal(urls.length, 2);
  } finally { await client.close(); }
});

test("adding labels sends one silent PATCH that only adds labels", async () => {
  const calls: { url: URL; init: RequestInit }[] = [];
  const client = await connect({ enableLabels: true }, async (input, init) => {
    calls.push({ url: new URL(String(input)), init: init! }); return new Response('{"conversations":[]}');
  });
  const other = "22222222-2222-4222-8222-222222222222";
  try {
    for (const bad of [
      { conversation_ids: [id], label_ids: [id] },
      { conversation_ids: [], label_ids: [id], organization: id },
      { conversation_ids: [id], label_ids: [id], organization: id, remove_shared_labels: [id] },
      { conversation_ids: [id], label_ids: [id], organization: id, close: true },
      { conversation_ids: ["../drafts"], label_ids: [id], organization: id },
    ]) assert.equal((await client.callTool({ name: "add_conversation_labels", arguments: bad })).isError, true);
    assert.equal(calls.length, 0);
    const result = await client.callTool({ name: "add_conversation_labels", arguments: { conversation_ids: [id, other], label_ids: [other], organization: id } });
    assert.ok(!result.isError);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, "PATCH");
    assert.equal(calls[0].url.pathname, `/v1/conversations/${id},${other}`);
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { conversations: [
      { id, add_shared_labels: [other], organization: id },
      { id: other, add_shared_labels: [other], organization: id },
    ] });
  } finally { await client.close(); }
});
