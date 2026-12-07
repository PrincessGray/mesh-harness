#!/usr/bin/env node
import http from "node:http";
import { bindMesh, readMeshRuntime, publishRuntime, clearRuntime } from "./runtime.mjs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createAgentHub } from "./core/router.mjs";
import { createBridgeHttpServer } from "./transport/http.mjs";

export { createBridgeHttpServer };
export { setCloudHubConfig, clearCloudHubConfig } from "./cloud/config.mjs";

export async function ensureBridgeToken(tokenDir) {
  if (process.env.AGENT_MESH_TOKEN || process.env.CODEX_BRIDGE_TOKEN) {
    return process.env.AGENT_MESH_TOKEN || process.env.CODEX_BRIDGE_TOKEN;
  }
  const dir = tokenDir || path.join(os.homedir(), ".codex-bridge");
  const tokenPath = path.join(dir, "token");
  try {
    const existing = (await fs.readFile(tokenPath, "utf8")).trim();
    if (existing.length >= 16) return existing;
  } catch {
    // create new token
  }
  await fs.mkdir(dir, { recursive: true });
  const token = `cbg_${crypto.randomBytes(24).toString("hex")}`;
  await fs.writeFile(tokenPath, token, { encoding: "utf8", mode: 0o600 });
  return token;
}

export async function startMeshServer(preferred = Number(process.env.AGENT_MESH_PORT || process.env.CODEX_BRIDGE_PORT || 4321)) {
  const starting = (req, res) => req.url === "/health"
    ? res.writeHead(200).end(JSON.stringify({ service: "agent-mesh-hub", product: "Mesh Harness", starting: true }))
    : res.writeHead(503).end();
  const server = http.createServer(starting);
  const { port, reused } = await bindMesh(server, preferred, 20, readMeshRuntime());
  if (reused) {
    console.error(`[Mesh Harness] already running on http://127.0.0.1:${port}`);
    process.disconnect?.();
  } else {
    const token = await ensureBridgeToken();
    const bridge = createAgentHub();
    server.off("request", starting);
    createBridgeHttpServer({ server, bridge, token, enableCloudSse: true, resumePairs: true });
    const record = publishRuntime(port, undefined, preferred);
    const timer = setInterval(() => bridge.pumpReturns().catch(e => console.error("[mesh]", e.message)), 1000);
    process.once("exit", () => clearRuntime());
    let closing = false;
    function close() {
      if (closing) return;
      closing = true;
      clearInterval(timer);
      clearRuntime();
      server.close(() => { bridge.close(); process.exit(0); });
      server.closeAllConnections();
    }
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
    if (process.send) process.once("disconnect", close);
    if (process.env.AGENT_MESH_WEB_PARENT && !process.connected) close();
    console.error("[Mesh Harness] listening on " + record.url);
  }
}

if (import.meta.main) await startMeshServer();
