import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseDshApprovalEvent } from "../src/core/adapters/deepseek-headless.mjs";
import { nativeReceipt } from "../src/core/adapters/deepseek-live.mjs";
import { createAntigravityAdapter } from "../src/core/adapters/antigravity.mjs";

test("DeepSeek approval parser detects approval requests, user input, and resolution", () => {
  const req = parseDshApprovalEvent({ type: "tool/approval_request", tool: "shell", command: "rm -rf build" });
  assert.equal(req.status, "awaiting_approval");
  assert.equal(req.approval_event.type, "tool/approval_request");
  assert.match(req.approval_event.summary, /rm -rf build/);

  const ask = parseDshApprovalEvent({ type: "request_user_input", question: "确认发布？" });
  assert.equal(ask.status, "awaiting_input");
  assert.equal(ask.approval_event.summary, "确认发布？");

  const resolved = parseDshApprovalEvent({ type: "approval_resolved" });
  assert.equal(resolved.status, "running");
  assert.equal(resolved.approval_event, null);
});

test("DeepSeek nativeReceipt surfaces pending approval and clears it upon assistant reply", () => {
  const baseLog = [
    { seq: 1, type: "turn/start", data: { turn: 1 } },
    { seq: 2, type: "user/message", data: { source: { kind: "user", rpcId: "dsh_12345678" } } },
    { seq: 3, type: "permission_request", data: { command: "npm publish" } },
  ];
  const waiting = nativeReceipt({ log: baseLog }, "dsh_12345678");
  assert.equal(waiting.accepted, true);
  assert.equal(waiting.pendingApproval.status, "awaiting_approval");
  assert.match(waiting.pendingApproval.approval_event.summary, /npm publish/);

  const done = nativeReceipt(
    {
      log: [
        ...baseLog,
        { seq: 4, type: "assistant/message", data: { message: { content: [{ type: "text", text: "已发布" }] } } },
        { seq: 5, type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
      ],
    },
    "dsh_12345678"
  );
  assert.equal(done.reply, "已发布");
  assert.equal(done.pendingApproval, undefined);
});

test("Antigravity adapter reports awaiting_approval on WAITING_FOR_USER and completes after resume", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-agy-approval-"));

  const brain = path.join(root, "brain");
  const stateDir = path.join(root, "state");
  const convId = "11111111-1111-4111-8111-111111111111";
  const logDir = path.join(brain, convId, ".system_generated", "logs");
  await fs.mkdir(logDir, { recursive: true });

  const dbPath = path.join(root, "conversation_summaries.db");
  const summaryDb = new DatabaseSync(dbPath);
  summaryDb.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, archived INTEGER, raw_summary BLOB, last_modified_time TEXT, status TEXT);
    CREATE TABLE conversations_fts (conversation_id TEXT, archived TEXT);
  `);
  summaryDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, 0, NULL, ?, ?)").run(
    convId,
    "审批测试会话",
    new Date().toISOString(),
    "CASCADE_RUN_STATUS_IDLE"
  );
  summaryDb.close();

  const adapter = createAntigravityAdapter({ brainDir: brain, stateDirectory: stateDir });
  t.after(async () => {
    adapter.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const sent = await adapter.send({
    thread: convId,
    message: "执行高危命令",
    mode: "task",
    source: { harness: "codex", thread: "src", label: "src" },
    route: {
      from: { harness: "codex", thread: "src", label: "src" },
      to: { harness: "antigravity", thread: convId, label: "审批测试会话" },
    },
    wait: false,
  });

  // Deliver via sidecar pump
  let deliveredBody = "";
  await adapter.pump(async (_thread, body) => {
    deliveredBody = body;
  });
  assert.equal(adapter.getTurnStatus({ turnId: sent.turn_id }).status, "running");

  // Simulate Antigravity entering WAITING_FOR_USER (approval dialog)
  const db2 = new DatabaseSync(dbPath);
  db2.prepare("UPDATE conversation_summaries SET status=? WHERE conversation_id=?").run("CASCADE_RUN_STATUS_WAITING_FOR_USER", convId);
  db2.close();

  await adapter.pump(async () => {});
  const waiting = adapter.getTurnStatus({ turnId: sent.turn_id });
  assert.equal(waiting.status, "awaiting_approval");
  assert.equal(waiting.approval_event.type, "CASCADE_RUN_STATUS_WAITING_FOR_USER");
  assert.ok(waiting.approval_event.summary.length > 0);

  // User approves -> conversation writes transcript & returns to IDLE
  await fs.writeFile(
    path.join(logDir, "transcript.jsonl"),
    [
      JSON.stringify({ role: "user", text: deliveredBody }),
      JSON.stringify({ role: "assistant", text: "命令已批准并执行完成", status: "COMPLETED" }),
    ].join("\n") + "\n",
    "utf8"
  );
  const db3 = new DatabaseSync(dbPath);
  db3.prepare("UPDATE conversation_summaries SET status=? WHERE conversation_id=?").run("CASCADE_RUN_STATUS_IDLE", convId);
  db3.close();

  await adapter.pump(async () => {});
  const finished = adapter.getTurnStatus({ turnId: sent.turn_id });
  assert.equal(finished.status, "completed");
  assert.equal(finished.reply, "命令已批准并执行完成");
  assert.equal(finished.approval_event, null);
});
