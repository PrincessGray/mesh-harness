import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const runtimeFile = () => process.env.AGENT_MESH_RUNTIME_FILE || join(homedir(), ".codex-bridge", "runtime.json");

export function readMeshRuntime(file = runtimeFile()) {
  try {
    const record = JSON.parse(readFileSync(file, "utf8"));
    const { pid, port, url } = record;
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isInteger(port) && port > 0 && port <= 65535 &&
        url === "http://127.0.0.1:" + port) {
      process.kill(pid, 0);
      return record;
    }
  } catch { /* Missing, malformed or stale descriptor. */ }
}

export function meshUrl(file = runtimeFile(), env = process.env) {
  return env.AGENT_MESH_URL || readMeshRuntime(file)?.url || env.CODEX_BRIDGE_URL || "http://127.0.0.1:4321";
}

export function publishRuntime(port, file = runtimeFile(), requestedPort = port) {
  const record = { url: "http://127.0.0.1:" + port, port, ...(requestedPort !== port && { requested_port: requestedPort }), pid: process.pid, started_at: new Date().toISOString() };
  mkdirSync(dirname(file), { recursive: true });
  const temp = file + "." + process.pid;
  writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
  renameSync(temp, file);
  return record;
}

export function clearRuntime(file = runtimeFile()) {
  try {
    if (JSON.parse(readFileSync(file, "utf8")).pid === process.pid) unlinkSync(file);
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
}

export async function isMeshEndpoint(url) {
  try {
    const res = await fetch(url + "/health", { signal: AbortSignal.timeout(450), redirect: "error" });
    return res.ok && (await res.json()).service === "agent-mesh-hub";
  } catch { return false; }
}

export async function bindMesh(server, first, attempts = 20, existing) {
  if (first > 0 && existing?.requested_port === first && await isMeshEndpoint(existing.url))
    return { port: existing.port, reused: true };
  for (let i = 0; i < attempts && first + i <= 65535; i++) {
    const port = first + i;
    try {
      await new Promise((resolve, reject) => {
        const ready = () => { server.off("error", failed); resolve(); };
        const failed = error => { server.off("listening", ready); reject(error); };
        server.once("listening", ready).once("error", failed).listen(port, "127.0.0.1");
      });
      return { port: server.address().port, reused: false };
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      if (await isMeshEndpoint("http://127.0.0.1:" + port)) return { port, reused: true };
      if (i + 1 === attempts || port === 65535) throw error;
    }
  }
  throw new Error("Invalid Mesh port: " + first);
}
