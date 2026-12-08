import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createCodexBridge } from "../src/core/core.mjs";
import { createBridgeHttpServer } from "../src/transport/http.mjs";

const THREAD_ID = "01a21154-57cd-7c02-96ec-bff72b7d393f";

test("Mesh Harness publishes its launcher and preserves HTTP and MCP service identifiers", async (t) => {
  const pkg = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.bin["mesh-harness"], "./bin/mesh-harness.mjs");
  const entry = await fs.readFile(new URL(pkg.bin["mesh-harness"], new URL("../", import.meta.url)), "utf8");
  assert.ok(entry.startsWith("#!/usr/bin/env node"));
  const server = createBridgeHttpServer({ bridge: {} });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const health = await (await fetch(base + "/health")).json();
  assert.equal(health.product, "Mesh Harness");
  assert.equal(health.service, "agent-mesh-hub");
  const handshake = await (await fetch(base + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  })).json();
  assert.equal(handshake.result.serverInfo.name, "agent-mesh-hub");
  assert.equal(handshake.result.serverInfo.title, "Mesh Harness");
});

async function setupFakeCodexHome() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-bridge-test-"));
  const sessionsDir = path.join(dir, "sessions", "2026", "11", "25");
  await fs.mkdir(sessionsDir, { recursive: true });

  await fs.writeFile(
    path.join(dir, "session_index.jsonl"),
    [
      JSON.stringify({ id: THREAD_ID, thread_name: "Antigravity 交付", updated_at: "2026-11-25T07:00:00Z" }),
      JSON.stringify({ id: "01a20b74-7da7-74a1-b596-769479ea32d9", thread_name: "论文阅读", updated_at: "2026-11-24T02:00:00Z" }),
    ].join("\n") + "\n",
    "utf8"
  );

  const rolloutPath = path.join(sessionsDir, `rollout-2026-11-25T14-11-10-${THREAD_ID}.jsonl`);
  await fs.writeFile(
    rolloutPath,
    [
      JSON.stringify({ type: "response_item", timestamp: "2026-11-25T06:00:00Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "你好" }] } }),
      JSON.stringify({ type: "response_item", timestamp: "2026-11-25T06:00:05Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "你好，有什么需要？" }] } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
    ].join("\n") + "\n",
    "utf8"
  );

  return { dir, rolloutPath };
}

test("1. listThreads & readThread resolve by Chinese title and return recent messages", async () => {
  const { dir } = await setupFakeCodexHome();
  const bridge = createCodexBridge({ codexHome: dir });
  try {
    const listed = await bridge.listThreads({ query: "Antigravity" });
    assert.equal(listed.total, 1);
    assert.equal(listed.threads[0].thread_id, THREAD_ID);

    const history = await bridge.readThread({ thread: "Antigravity 交付", limit: 5 });
    assert.equal(history.rollout_found, true);
    assert.equal(history.messages.length, 2);
    assert.equal(history.messages[1].text, "你好，有什么需要？");
  } finally {
    bridge.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("2. send(wait=true) delivers via queue, captures reply on task_complete, and deduplicates idempotencyKey", async () => {
  const { dir, rolloutPath } = await setupFakeCodexHome();
  let queueCalls = 0;

  const bridge = createCodexBridge({
    codexHome: dir,
    pollMs: 40,
    queueRunner: async ({ threadId, message }) => {
      queueCalls += 1;
      setTimeout(async () => {
        const lines = [
          JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: message }] } }),
          JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "已完成第一步方案评估。" }] } }),
          JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
        ];
        await fs.appendFile(rolloutPath, lines.join("\n") + "\n", "utf8");
      }, 60);
      return { exitCode: 0, stdout: `Queued for ${threadId}`, stderr: "" };
    },
  });

  try {
    const res1 = await bridge.send({
      thread: "Antigravity 交付",
      message: "请先看下代码结构并给出方案",
      wait: true,
      timeoutSec: 10,
      idempotencyKey: "req-001",
    });
    assert.equal(res1.status, "completed");
    assert.equal(res1.reply, "已完成第一步方案评估。");
    assert.equal(queueCalls, 1);

    const res2 = await bridge.send({
      thread: "Antigravity 交付",
      message: "请先看下代码结构并给出方案",
      wait: true,
      idempotencyKey: "req-001",
    });
    assert.equal(res2.deduplicated, true);
    assert.equal(res2.turn_id, res1.turn_id);
    assert.equal(queueCalls, 1);
  } finally {
    bridge.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("3. send(wait=false) + getTurnStatus surfaces awaiting_approval then transitions to completed", async () => {
  const { dir, rolloutPath } = await setupFakeCodexHome();

  const bridge = createCodexBridge({
    codexHome: dir,
    pollMs: 40,
    queueRunner: async ({ threadId, message }) => {
      setTimeout(async () => {
        await fs.appendFile(
          rolloutPath,
          [
            JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: message }] } }),
            JSON.stringify({ type: "event_msg", payload: { type: "exec_approval_request", command: "pnpm test" } }),
          ].join("\n") + "\n",
          "utf8"
        );
      }, 40);
      setTimeout(async () => {
        await fs.appendFile(
          rolloutPath,
          [
            JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "审批后单测全部通过。" }] } }),
            JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
          ].join("\n") + "\n",
          "utf8"
        );
      }, 180);
      return { exitCode: 0, stdout: `Queued for ${threadId}`, stderr: "" };
    },
  });

  try {
    const sent = await bridge.send({ thread: THREAD_ID, message: "跑一下测试", wait: false, timeoutSec: 10 });
    assert.equal(sent.status, "queued");

    await new Promise((r) => setTimeout(r, 110));
    const mid = bridge.getTurnStatus({ turnId: sent.turn_id });
    assert.equal(mid.status, "awaiting_approval");
    assert.equal(mid.approval_event.type, "exec_approval_request");

    await new Promise((r) => setTimeout(r, 160));
    const done = bridge.getTurnStatus({ turnId: sent.turn_id });
    assert.equal(done.status, "completed");
    assert.equal(done.reply, "审批后单测全部通过。");
  } finally {
    bridge.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("4. MCP stdio server exposes the unified harness-agnostic tools and responds with clean JSON-RPC frames", async () => {
  const { dir } = await setupFakeCodexHome();
  const mcpPath = fileURLToPath(new URL("../src/mcp.mjs",import.meta.url));

  try {
    const child = spawn(process.execPath, [mcpPath], {
      env: { ...process.env, CODEX_HOME: dir, CODEX_BRIDGE_NO_REMOTE: "1",
        CODEX_THREAD_ID: THREAD_ID, ANTIGRAVITY_CONVERSATION_ID: "", DSH_SESSION_ID: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = [];
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const l of lines) {
        if (l.trim()) responses.push(JSON.parse(l));
      }
    });

    const sendRpc = (obj) => child.stdin.write(JSON.stringify(obj) + "\n", "utf8");
    sendRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0.1" } } });
    sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    sendRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_threads", arguments: { harness: "codex", query: "Antigravity" } } });
    sendRpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_thread", arguments: { harness: "codex", thread: "Antigravity 交付" } } });
    sendRpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "create_thread", arguments: { harness: "codex", cwd: "relative", message: "hi" } } });

    await new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const check = () => {
        if (responses.length >= 5) return resolve();
        if (Date.now() > deadline) return reject(new Error(`Timeout waiting for MCP responses, got ${responses.length}`));
        setTimeout(check, 30);
      };
      check();
    });

    child.stdin.end();
    await new Promise((r) => child.on("close", r));

    const toolNames = responses.find((r) => r.id === 2).result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ["list_threads", "list_channels", "read_thread", "send_message", "get_turn_status", "create_handoff", "create_thread"]);

    const listPayload = JSON.parse(responses.find((r) => r.id === 3).result.content[0].text);
    assert.equal(listPayload.threads[0].title,"Antigravity 交付");
    assert.ok(!JSON.stringify(listPayload).includes(THREAD_ID));

    const readPayload = JSON.parse(responses.find((r) => r.id === 4).result.content[0].text);
    assert.equal(readPayload.messages.length, 2);
    const rejected = responses.find(r => r.id === 5).result;
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /cwd/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("5. createHandoff writes Markdown index with docs + dialogue and lists/reads it back", async () => {
  const { dir } = await setupFakeCodexHome();
  const bridge = createCodexBridge({ codexHome: dir });
  try {
    const created = await bridge.createHandoff({
      title: "交接 codex-bridge 最小闭环",
      summary: "已完成 3 模式拆分，待 Codex 复核。",
      docs: ["codex-bridge/server.mjs:62", "codex-bridge/turns.mjs:23"],
      dialogue: [
        { role: "user", message_number: 1, text: "需要区分交接、任务、对话三种模式" },
        { role: "assistant", message_number: 2, text: "已按文档索引+对话摘录设计交接包" },
      ],
      route:{from:{harness:"antigravity",thread:"fixture-source",label:"平台设计"},to:{harness:"codex",thread:THREAD_ID,label:"Antigravity 交付"}},
    });
    assert.ok(created.id.startsWith("HO-"));
    assert.ok(created.markdown.includes("codex-bridge/server.mjs:62"));
    assert.ok(created.markdown.includes("需要区分交接、任务、对话三种模式"));

    const listed = await bridge.listHandoffs();
    assert.equal(listed.total, 1);
    assert.equal(listed.handoffs[0].id, created.id);

    const loaded = await bridge.getHandoff(created.id);
    assert.equal(loaded.docs_count, 2);
    assert.equal(loaded.dialogue_count, 2);
  } finally {
    bridge.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("6. findRolloutFile prefers newest rolled-over segment file (<threadId>_<segment>.jsonl)", async () => {
  const { dir } = await setupFakeCodexHome();
  const newerDir = path.join(dir, "sessions", "2026", "11", "26");
  await fs.mkdir(newerDir, { recursive: true });
  const segmentPath = path.join(newerDir, `rollout-2026-11-26T10-00-00-${THREAD_ID}_01a1f6de-eeef-7d73-9fb4-ea4012ecef93.jsonl`);
  await fs.writeFile(
    segmentPath,
    JSON.stringify({ type: "response_item", timestamp: "2026-11-26T06:00:00Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "最新分片日志里的回复" }] } }) + "\n",
    "utf8"
  );
  const now = new Date(Date.now() + 5000);
  await fs.utimes(segmentPath, now, now);

  const bridge = createCodexBridge({ codexHome: dir });
  try {
    const history = await bridge.readThread({ thread: THREAD_ID, limit: 5 });
    assert.equal(history.rollout_path, segmentPath);
    assert.equal(history.messages[0].text, "最新分片日志里的回复");
  } finally {
    bridge.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
