#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { MissiveClient } from "./client.js";
import { createNetworkServer, loadTransportConfig } from "./network.js";
import { createServer } from "./server.js";

async function main() {
  const network = await loadTransportConfig();
  const config = await loadConfig();
  const client = new MissiveClient(config.token);

  if (!network) {
    await createServer(client, config).connect(new StdioServerTransport());
    console.error(`[missive-mcp] REST API ready; drafts=${config.enableDrafts}, send=${config.enableSend}, labels=${config.enableLabels}, labelCreation=${config.enableLabelCreation}`);
    return;
  }

  const server = createNetworkServer(network, () => createServer(client, config));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(network.port, network.host, () => { server.off("error", reject); resolve(); });
  });
  const hostname = network.host.includes(":") ? `[${network.host}]` : network.host;
  console.error(`[missive-mcp] listening on http://${hostname}:${network.port}/mcp; drafts=${config.enableDrafts}, send=${config.enableSend}, labels=${config.enableLabels}, labelCreation=${config.enableLabelCreation}`);
  const shutdown = () => {
    const deadline = setTimeout(() => { server.closeAllConnections(); }, 10_000);
    deadline.unref();
    server.close(() => { clearTimeout(deadline); });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error("[missive-mcp]", error instanceof Error ? error.message : "Startup failed.");
  process.exitCode = 1;
});
