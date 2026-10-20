import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

export type NetworkConfig = { host: string; port: number; bearerToken: string };

// HTTP mode is meant for a dedicated container on a private Docker network:
// the Missive PAT stays in that container and agents get a separate MCP access key.
export async function loadTransportConfig(env: NodeJS.ProcessEnv = process.env): Promise<NetworkConfig | null> {
  const transport = env.MISSIVE_MCP_TRANSPORT ?? "stdio";
  if (transport === "stdio") return null;
  if (transport !== "http") throw new Error("MISSIVE_MCP_TRANSPORT must be stdio or http.");
  const host = env.MISSIVE_MCP_HOST ?? "127.0.0.1";
  const portText = env.MISSIVE_MCP_PORT ?? "8080";
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) throw new Error("MISSIVE_MCP_PORT must be an integer between 1 and 65535.");
  if (env.MISSIVE_MCP_BEARER_TOKEN !== undefined && env.MISSIVE_MCP_BEARER_TOKEN_FILE !== undefined) {
    throw new Error("Set only one of MISSIVE_MCP_BEARER_TOKEN and MISSIVE_MCP_BEARER_TOKEN_FILE.");
  }
  const bearerToken = env.MISSIVE_MCP_BEARER_TOKEN_FILE
    ? (await readFile(env.MISSIVE_MCP_BEARER_TOKEN_FILE, "utf8")).trim()
    : env.MISSIVE_MCP_BEARER_TOKEN ?? "";
  if (bearerToken.length < 32 || !/^[A-Za-z0-9._~+/-]+=*$/.test(bearerToken)) {
    throw new Error("HTTP requires a separate MCP bearer token of at least 32 characters (use openssl rand -hex 32).");
  }
  return { host, port, bearerToken };
}

function reply(res: ServerResponse, status: number, message: string): void {
  if (status === 413) res.setHeader("Connection", "close");
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: message }));
}

function readBody(req: IncomingMessage, res: ServerResponse): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_REQUEST_BYTES) {
        chunks.length = 0;
        if (!res.writableEnded) reply(res, 413, "Request body too large");
        resolve(null);
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(bytes > MAX_REQUEST_BYTES ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function createNetworkServer(config: NetworkConfig, createMcpServer: () => McpServer) {
  const expectedTokenHash = createHash("sha256").update(config.bearerToken).digest();

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Native MCP clients omit Origin; refuse browsers outright (DNS rebinding).
    if (req.headers.origin !== undefined) return reply(res, 403, "Origin not allowed");
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? "");
    const suppliedHash = createHash("sha256").update(match?.[1] ?? "").digest();
    if (!match || !timingSafeEqual(expectedTokenHash, suppliedHash)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="missive-mcp"');
      return reply(res, 401, "Unauthorized");
    }
    if (req.url !== "/mcp") return reply(res, 404, "Not found");
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return reply(res, 405, "This stateless MCP endpoint accepts POST requests");
    }
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return reply(res, 415, "Content-Type must be application/json");
    }
    if (Number(req.headers["content-length"]) > MAX_REQUEST_BYTES) {
      reply(res, 413, "Request body too large");
      req.resume();
      return;
    }
    const body = await readBody(req, res);
    if (body === null || res.destroyed) return;
    let message: unknown;
    try {
      message = JSON.parse(body.toString("utf8"));
    } catch {
      return reply(res, 400, "Invalid JSON");
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return reply(res, 400, "Expected a JSON-RPC message object");
    }

    // Each request owns its MCP server/transport; the Missive client is shared.
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => { void server.close().catch(() => undefined); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, message);
    } catch {
      await server.close().catch(() => undefined);
      if (!res.headersSent) reply(res, 500, "Internal server error");
      else res.end();
    }
  }

  const server = createHttpServer((req, res) => {
    void handle(req, res).catch(() => {
      // Never serialize upstream errors; they may carry the PAT.
      console.error("[missive-mcp] request failed");
      if (!res.headersSent) reply(res, 500, "Internal server error");
      else res.end();
    });
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  return server;
}
