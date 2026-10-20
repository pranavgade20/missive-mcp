// Live read-only integration check. Prints counts and capabilities, never mail content.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const client = new Client({ name: "missive-smoke", version: "1" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../dist/src/index.js", import.meta.url))],
  env: Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)),
  stderr: "pipe",
});
transport.stderr?.resume();
async function read(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name}: ${result.content.filter((c) => c.type === "text").map((c) => c.text).join(" ")}`);
  const data = JSON.parse(result.content.find((c) => c.type === "text").text);
  console.log(`${name}: OK`);
  return data;
}
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.some((t) => t.name === "send_email"), process.env.MISSIVE_ENABLE_SEND === "true");
  console.log(`MCP handshake: OK (${tools.length} tools)`);
  for (const name of ["list_organizations", "list_users", "list_teams", "list_shared_labels", "list_tasks"]) await read(name, { limit: 2 });
  const { conversations } = await read("list_conversations", { limit: 2 });
  if (conversations.length) {
    const conversation_id = conversations[0].id;
    await read("get_conversation", { conversation_id });
    const { messages } = await read("list_conversation_messages", { conversation_id, limit: 2 });
    if (messages.length) {
      const full = await read("get_messages", { message_ids: messages.map((m) => m.id).slice(0, 10) });
      const entries = Array.isArray(full.messages) ? full.messages : [full.messages];
      assert.ok(entries.some((m) => typeof m.body === "string"), "Expected full message body");
      if (entries[0].email_message_id) await read("find_messages_by_email_message_id", { email_message_id: entries[0].email_message_id });
    }
    for (const kind of ["comments", "posts", "drafts"]) await read(`list_conversation_${kind}`, { conversation_id, limit: 2 });
  }
  const { contact_books } = await read("list_contact_books", { limit: 2 });
  if (contact_books.length) {
    const { contacts } = await read("list_contacts", { contact_book: contact_books[0].id, limit: 2 });
    if (contacts.length) await read("get_contact", { contact_id: contacts[0].id });
  }
  console.log("Read-only smoke test passed. No messages or drafts were created, changed, or sent.");
} finally { await client.close(); }
