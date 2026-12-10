import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCloudSseReceiver } from "../src/cloud/sse.mjs";

test("cloud-sse subscribes to /v1/events, ignores self echo, saves attachments, wakes local thread, and patches agent_done", async (t) => {
  const inboxDir = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-sse-inbox-"));
  const prevInbox = process.env.AGENT_MESH_INBOX_DIR;
  process.env.AGENT_MESH_INBOX_DIR = inboxDir;

  const patches = [];
  let sseRes = null;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : null;

    if (req.method === "GET" && req.url === "/v1/me") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ account_id: "alice" }));
    }
    if (req.method === "GET" && req.url === "/v1/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(": connected\n\n");
      sseRes = res;
      return;
    }
    if (req.method === "GET" && req.url === "/v1/channels/ch_1/threads") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ my_threads: [{ harness: "antigravity", thread_id: "agy-1", title: "主控会话" }] }));
    }
    if (req.method === "PATCH" && req.url.startsWith("/v1/channels/ch_1/messages/")) {
      patches.push({ url: req.url, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(404);
    res.end("{}");
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const woken = [];
  const fakeBridge = {
    async sendMessage(args) {
      woken.push(args);
      return { status: "completed", turn_id: "agy_12345678", reply: "Alice 收到" };
    },
  };

  let directoryUpdates = 0;
  const previewSignals = [];
  const receiver = createCloudSseReceiver({
    onChannelsChanged(kind, update) {
      if (kind === "message-preview") previewSignals.push(update);
      else directoryUpdates++;
    },
    getConfig: () => ({ url: baseUrl, token: "tok_alice" }),
    bridge: fakeBridge,
    reconnectMs: 100,
  });

  t.after(async () => {
    receiver.close();
    sseRes?.end();
    await new Promise((r) => server.close(r));
    if (prevInbox === undefined) delete process.env.AGENT_MESH_INBOX_DIR;
    else process.env.AGENT_MESH_INBOX_DIR = prevInbox;
    await fs.rm(inboxDir, { recursive: true, force: true });
  });

  receiver.start();
  for (let i = 0; i < 50 && !receiver.status().connected; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(receiver.status().connected, true);
  assert.equal(receiver.status().account_id, "alice");

  for (const type of ["channel.invited","channel.accepted","channel.revoked"])
    sseRes.write("data: "+JSON.stringify({type,payload:{channel_id:"ch_1"}})+"\n\n");
  // 1. Self echo event should be ignored
  sseRes.write(`data: ${JSON.stringify({ type: "channel.message", payload: { msg_id: "m_self", channel_id: "ch_1", sender_id: "alice", body: "my own msg" } })}\n\n`);
  sseRes.write("data: "+JSON.stringify({type:"channel.message",payload:{channel_kind:"direct",msg_id:"direct",seq:12,channel_id:"ch_1",sender_id:"kevin",body:"私人消息"}})+"\n\n");
  sseRes.write("data: "+JSON.stringify({type:"channel.message.updated",payload:{channel_id:"ch_1",seq:11,reply:"only in authenticated history"}})+"\n\n");
  // 2. Peer event with attachment should save file, wake local thread, and patch files_ready + agent_done
  sseRes.write(
    `data: ${JSON.stringify({
      type: "channel.message",
      payload: {
        msg_id: "m_peer",
        source_thread: {harness:"codex",thread_id:"kevin-agent"},
        channel_id: "ch_1",
        sender_id: "kevin",
        mode: "chat",
        body: "你好 Alice",
        attachments: [{ name: "note.md", content_base64: Buffer.from("hello from kevin").toString("base64") }],
      },
    })}\n\n`
  );

  for (let i = 0; i < 60 && patches.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }

  assert.equal(directoryUpdates, 3);
  assert.deepEqual(previewSignals, [{channel_id:"ch_1",seq:12},{channel_id:"ch_1",seq:11}]);
  assert.equal(woken.length, 1);
  assert.equal(woken[0].harness, "antigravity");
  assert.equal(woken[0].thread, "agy-1");
  assert.equal(woken[0].external_source, "@kevin (ch_1)");
  assert.match(woken[0].message, /你好 Alice/);
  assert.match(woken[0].message, /附带文件：\n- note\.md/);
  assert.equal(patches[0].body.state, "files_ready");
  assert.equal(patches[1].body.state, "agent_done");
  assert.equal(patches[1].body.reply, "Alice 收到");
});
