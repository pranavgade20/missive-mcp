# Missive MCP

A local TypeScript/stdin-stdout MCP wrapper around `https://public.missiveapp.com/v1`, following the `gsuite-mcp` pattern. Uses a personal access token and the public REST API, independently of Missive's hosted MCP/OAuth service.

## Install

Requires Node.js 20 or newer.

```sh
npm ci
npm run build
```

Store a Missive PAT in a file outside this repository with permissions `600`, then set `MISSIVE_TOKEN_FILE` to its absolute path. Alternatively pass `MISSIVE_API_TOKEN` through the process environment. Do not put a real PAT in source control or command-line arguments. Without either variable the server reads `~/.config/missive-mcp/token`.

## Codex configuration

Replace the existing hosted `[mcp_servers.missive]` entry in `~/.codex/config.toml` with:

```toml
[mcp_servers.missive]
command = "node"
args = ["/workspace/missive-mcp/dist/src/index.js"]
startup_timeout_sec = 15
tool_timeout_sec = 60

[mcp_servers.missive.env]
MISSIVE_TOKEN_FILE = "/home/codex/.codex/missive-mcp/token"
MISSIVE_ENABLE_DRAFTS = "true"
MISSIVE_ENABLE_LABELS = "false"
MISSIVE_ENABLE_SEND = "false"
# MISSIVE_DRAFT_ORGANIZATION = "<organization id>"
# MISSIVE_DRAFT_TEAM = "<team id>"
```

Adjust the paths for another machine. Reconnect the MCP server or start a new Codex session after changing configuration. No web server or OAuth login is required. Other MCP clients can use the same `command`, `args`, and `env` values in their stdio server configuration.

## Docker (credential-isolated HTTP)

Set `MISSIVE_MCP_TRANSPORT=http` to serve stateless Streamable HTTP at `/mcp`. Every request needs `Authorization: Bearer <key>`. The key comes from `MISSIVE_MCP_BEARER_TOKEN_FILE` or `MISSIVE_MCP_BEARER_TOKEN`, must be at least 32 characters, and is separate from the PAT. Requests with an `Origin` header are refused. `MISSIVE_MCP_HOST` defaults to `127.0.0.1` and `MISSIVE_MCP_PORT` to `8080`.

The `missive-mcp` service in `../browser-sandbox/docker-compose.yml` runs the `Dockerfile` on the external `mcp` network. It reads the PAT from `~/.config/missive-mcp/token` and the access key from `~/.config/mcp-access-keys/missive`, both as Docker secrets. Agents use `http://missive-mcp:8080/mcp`; the host uses `http://127.0.0.1:8933/mcp`. Restart the service after replacing the PAT.

## Tools

| Tools | Purpose |
| --- | --- |
| `list_organizations`, `list_users`, `list_teams`, `list_shared_labels` | Discover accessible resources and IDs |
| `list_conversations`, `get_conversation` | Browse conversations and filter by mailbox, email, domain, contact organization, shared label, or team |
| `list_conversation_messages`, `list_conversation_drafts` | Read message/draft metadata and previews |
| `list_conversation_comments`, `list_conversation_posts` | Read internal discussion and integration posts |
| `get_messages` | Read complete bodies, headers, and attachment URLs in batches of up to 10 |
| `find_messages_by_email_message_id` | Locate a message using its RFC Message-ID header |
| `list_contact_books`, `list_contacts`, `get_contact` | Read and search contacts |
| `list_tasks`, `get_task` | Read tasks |
| `create_draft`, `delete_draft` | Available only with `MISSIVE_ENABLE_DRAFTS=true` |
| `add_conversation_labels` | Available only with `MISSIVE_ENABLE_LABELS=true`; adds shared labels (per conversation) to up to 500 conversations per call, silently, as bulk `PATCH /conversations` requests of 50; never removes them |
| `send_email` | Available only with `MISSIVE_ENABLE_SEND=true`; creates and sends a new email/reply |

The server defaults to read-only. Draft creation always sends `send: false`; its strict schema rejects `send`, `send_at`, and other unrecognized fields. Sending is a separate opt-in capability and still requires user authorization for each intended send. The installed configuration enables drafts and disables sending.

## Workflow and limits

- Start with `list_conversations`. It defaults to the All mailbox unless a label or team mailbox is selected. `email`, `domain`, and `contact_organization` are mutually exclusive.
- Conversation pages use the oldest `last_activity_at` as `until`. Message/draft pages use `delivered_at`; comment/post pages use `created_at`. Stop when fewer than `limit` results return or all timestamps in a page are equal. Pages can exceed the requested size when timestamps tie. Offset-based lists expose `offset`. The wrapper does not automatically crawl your mailbox.
- Live API testing established that conversation `limit` must be at least 2. Conversation pages allow up to 50; message/draft/comment/post pages up to 10.
- Message list entries contain previews. Call `get_messages` for the complete body and attachment URLs; attachments are not downloaded automatically.
- The documented REST API has no full-text conversation search. Search email using `gsuite-mcp`, fetch the result's RFC `Message-ID` header, then call `find_messages_by_email_message_id`. Gmail's internal message/thread IDs are different from RFC Message-IDs and Missive IDs.
- Drafts made through the API belong to the PAT owner, and without an organization they land in that person's private mailbox where nobody else can see them. Set `MISSIVE_DRAFT_ORGANIZATION` (and optionally `MISSIVE_DRAFT_TEAM`, both Missive IDs from `list_organizations` / `list_teams`) to link every new draft's conversation to that organization and put it in the team's inbox (`add_to_team_inbox`). A call can pass its own `organization`/`team`; a different organization drops the default team. `team` is ignored by Missive when the conversation already has one. `add_users`, `add_assignees` and `add_shared_labels` are passed through; the first two need an organization. Teammates still won't see these drafts in their own Drafts folder (it lists only drafts they wrote).
- `create_draft` requires explicit sender and recipients. For replies, read the thread and provide its Missive conversation ID. Quoting the previous message and adding a default signature are optional, off by default.
- The documented REST API has draft creation/deletion but no existing-draft edit endpoint. Review/edit/send drafts in Missive. This wrapper covers the tools above, not the entire REST API or all features of Missive's hosted MCP.
- Requests are serialized and spaced at least one second apart per server process. GETs retry one short `429` response using `Retry-After`; longer waits surface as errors. Writes are never retried automatically. Other clients sharing the token may still consume its rate limit. If a write times out, inspect Missive before repeating it.
- The API origin is fixed, redirects are refused, and errors redact PATs. stdout is reserved for MCP traffic; startup diagnostics go to stderr.

## Plan access

Missive documents a Productive-plan requirement for generating REST API tokens. A wrapper does not remove API plan restrictions. On September 10, 2026, the supplied account's PAT successfully read organizations and conversations even though its hosted MCP reported a plan restriction. This verifies access for that token at that time, not a promise for every plan or endpoint.

## Verify

```sh
npm run typecheck
npm test
npm run build
MISSIVE_TOKEN_FILE=/absolute/private/token MISSIVE_ENABLE_DRAFTS=true npm run smoke
```

Unit/protocol tests use fake credentials and mocked HTTP. The separate smoke test starts the compiled stdio server and makes live read-only API calls; it prints success markers without email content. It never creates, deletes, or sends drafts or messages. Draft/send writes are tested only against mocked HTTP.

## References

- [Missive REST authentication and plan requirements](https://missiveapp.com/docs/developers/rest-api)
- [Missive REST endpoints](https://missiveapp.com/docs/developers/rest-api/endpoints.md)
- [Missive rate limits](https://missiveapp.com/docs/developers/rest-api/rate-limits.md)
- [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
