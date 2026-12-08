import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { bindMesh, clearRuntime, meshUrl, publishRuntime } from "../src/runtime.mjs";

test("foreign listener is skipped; a matching hub is reused; retry budget is bounded", async t => {
  const foreign = createServer((_req,res) => res.end("{}"));
  const hub = createServer((_req,res) => res.end(JSON.stringify({ service:"agent-mesh-hub" })));
  const candidate = createServer();
  for (const server of [foreign, hub, candidate]) t.after(() => { if (server.listening) server.close(); });
  const { port } = await bindMesh(foreign, 0);
  await assert.rejects(bindMesh(candidate, port, 1), { code: "EADDRINUSE" });
  const live = await bindMesh(hub, port);
  assert.equal(live.reused, false);
  assert.ok(live.port > port && live.port < port + 20);
  assert.deepEqual(await bindMesh(candidate, port), { ...live, reused: true });
  assert.equal(candidate.listening, false);
  await new Promise(done => foreign.close(done));
  const previous = { requested_port: port, port: live.port, url: "http://127.0.0.1:" + live.port };
  assert.deepEqual(await bindMesh(candidate, port, 20, previous), { ...live, reused: true });
  assert.equal(candidate.listening, false);
});

test("stdio MCP reads the actual port and delivers an authenticated tool call there", { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-mcp-discovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "runtime.json");
  let delivered = false;
  const server = createServer((req, res) => {
    if (req.url === "/health") return res.end(JSON.stringify({ service: "agent-mesh-hub" }));
    delivered = req.url === "/api/mcp/turns/demo" && req.headers.authorization === "Bearer fixture";
    res.end(JSON.stringify({ turn_id: "demo", status: "completed" }));
  });
  const { port } = await bindMesh(server, 0);
  t.after(() => server.close());
  publishRuntime(port, file);
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/mcp.mjs", import.meta.url))], {
    env: { ...process.env, AGENT_MESH_URL:"", CODEX_BRIDGE_URL:"", AGENT_MESH_NO_REMOTE:"0", CODEX_BRIDGE_NO_REMOTE:"0",
      AGENT_MESH_RUNTIME_FILE: file, CODEX_HOME: dir, AGENT_MESH_TOKEN: "fixture" },
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const lines = createInterface({ input: child.stdout });
  const reply = once(lines, "line");
  child.stdin.write(JSON.stringify({ jsonrpc:"2.0", id:1, method:"tools/call",
    params:{ name:"get_turn_status", arguments:{turn_id:"demo"} } }) + "\n");
  const [line] = await reply;
  assert.ok(delivered);
  assert.match(line, /completed/);
  child.stdin.end();
});

test("discovery honours overrides, rejects malformed/stale records and cleans only its own pid", t => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-discovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "runtime.json");
  const fallback = "http://127.0.0.1:4321";
  assert.equal(meshUrl(file, {}), fallback);
  const record = publishRuntime(9123, file, 9122);
  assert.equal(record.requested_port, 9122);
  assert.ok(Date.parse(record.started_at));
  assert.equal(meshUrl(file, {}), record.url);
  assert.equal(meshUrl(file, { AGENT_MESH_URL: "http://override" }), "http://override");
  for (const extra of [{ pid: 2147483647 }, { url: "https://wrong.example" }, { port: -1 }]) {
    writeFileSync(file, JSON.stringify({ ...record, ...extra }));
    assert.equal(meshUrl(file, {}), fallback);
  }
  writeFileSync(file, JSON.stringify({ ...record, pid: process.pid + 100 }));
  clearRuntime(file);
  assert.ok(existsSync(file));
  publishRuntime(9123, file);
  clearRuntime(file);
  assert.equal(existsSync(file), false);
});
