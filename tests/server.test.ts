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

test("adding labels sends silent bulk PATCHes of 50 that only add labels", async () => {
  const calls: { url: URL; init: RequestInit }[] = [];
  let fail = false;
  const client = await connect({ enableLabels: true }, async (input, init) => {
    calls.push({ url: new URL(String(input)), init: init! });
    return fail ? new Response('{"error":"nope"}', { status: 400 }) : new Response('{"conversations":[]}');
  });
  const other = "22222222-2222-4222-8222-222222222222";
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  try {
    for (const bad of [
      { items: [{ conversation_id: id, label_ids: [id] }] },
      { items: [], organization: id },
      { items: [{ conversation_id: id, label_ids: [id] }, { conversation_id: id, label_ids: [other] }], organization: id },
      { items: [{ conversation_id: id, label_ids: [id], remove_shared_labels: [id] }], organization: id },
      { items: [{ conversation_id: id, label_ids: [id] }], organization: id, close: true },
      { items: [{ conversation_id: "../drafts", label_ids: [id] }], organization: id },
      { items: Array.from({ length: 501 }, (_, n) => ({ conversation_id: uuid(n), label_ids: [id] })), organization: id },
    ]) assert.equal((await client.callTool({ name: "add_conversation_labels", arguments: bad })).isError, true);
    assert.equal(calls.length, 0);

    const result = await client.callTool({ name: "add_conversation_labels", arguments: {
      items: [{ conversation_id: id, label_ids: [other] }, { conversation_id: other, label_ids: [id, other] }], organization: id } });
    assert.ok(!result.isError);
    assert.equal(calls[0].init.method, "PATCH");
    assert.equal(calls[0].url.pathname, `/v1/conversations/${id},${other}`);
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { conversations: [
      { id, add_shared_labels: [other], organization: id },
      { id: other, add_shared_labels: [id, other], organization: id },
    ] });

    calls.length = 0;
    const items = Array.from({ length: 120 }, (_, n) => ({ conversation_id: uuid(n), label_ids: [id] }));
    const big = await client.callTool({ name: "add_conversation_labels", arguments: { items, organization: id } });
    assert.deepEqual(calls.map((call) => call.url.pathname.split(",").length), [50, 50, 20]);
    assert.deepEqual(JSON.parse((big.content as { text: string }[])[0].text), { labelled: 120, failed: [] });

    calls.length = 0; fail = true;
    const failed = JSON.parse(((await client.callTool({ name: "add_conversation_labels", arguments: { items: items.slice(0, 60), organization: id } })).content as { text: string }[])[0].text);
    assert.equal(calls.length, 2);
    assert.equal(failed.labelled, 0);
    assert.deepEqual(failed.failed.map((f: { conversation_ids: string[] }) => f.conversation_ids.length), [50, 10]);
  } finally { await client.close(); }
});

test("drafts default to the configured organization and team inbox", async () => {
  const org = "11111111-1111-4111-8111-111111111111";
  const team = "22222222-2222-4222-8222-222222222222";
  const other = "33333333-3333-4333-8333-333333333333";
  const calls: RequestInit[] = [];
  const client = await connect({ enableDrafts: true, draftOrganization: org, draftTeam: team }, async (_, init) => {
    calls.push(init!); return new Response('{"drafts":{"id":"test"}}');
  });
  try {
    assert.ok(!(await client.callTool({ name: "create_draft", arguments: email })).isError);
    let body = JSON.parse(String(calls[0].body)).drafts;
    assert.equal(body.organization, org);
    assert.equal(body.team, team);
    assert.equal(body.add_to_team_inbox, true);
    assert.equal(body.send, false);

    assert.ok(!(await client.callTool({ name: "create_draft", arguments: { ...email, team: other, add_assignees: [other] } })).isError);
    body = JSON.parse(String(calls[1].body)).drafts;
    assert.equal(body.team, other);
    assert.deepEqual(body.add_assignees, [other]);

    assert.ok(!(await client.callTool({ name: "create_draft", arguments: { ...email, organization: other } })).isError);
    body = JSON.parse(String(calls[2].body)).drafts;
    assert.equal(body.organization, other);
    assert.equal(body.team, undefined);
    assert.equal(body.add_to_team_inbox, undefined);
  } finally { await client.close(); }
});

test("drafts without a configured organization stay as before and reject team options", async () => {
  const calls: RequestInit[] = [];
  const client = await connect({ enableDrafts: true }, async (_, init) => {
    calls.push(init!); return new Response('{"drafts":{"id":"test"}}');
  });
  try {
    assert.ok(!(await client.callTool({ name: "create_draft", arguments: email })).isError);
    const body = JSON.parse(String(calls[0].body)).drafts;
    assert.equal(body.organization, undefined);
    assert.equal(body.team, undefined);
    const result = await client.callTool({ name: "create_draft", arguments: { ...email, team: id } });
    assert.equal(result.isError, true);
    assert.equal(calls.length, 1);
  } finally { await client.close(); }
});
