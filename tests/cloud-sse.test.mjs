import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {receiveDirectMention} from "../src/cloud/direct-super-agent.mjs";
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

  let directoryUpdates = 0, friendUpdates = 0, accessUpdates = 0;
  const revoked = [];
  const previewSignals = [];
  const receiver = createCloudSseReceiver({
    superAgent:{getConfig:()=>({enabled:false}),revokeFullAccess:(peer,scope)=>revoked.push([peer,scope])},
    onChannelsChanged(kind, update) {
      if (kind === "message-preview") previewSignals.push(update);
      else if (kind === "friends") friendUpdates++;
      else if (kind === "full_access") accessUpdates++;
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
  for (const type of ["friend.requested", "friend.accepted", "friend.removed"])
    sseRes.write("data: "+JSON.stringify({type,payload:{peer_account_id:"kevin"}})+"\n\n");
  for (const payload of [
    {grantor_id:"alice",grantee_id:"bob",active:true},
    {grantor_id:"bob",grantee_id:"alice",active:false},
    {grantor_id:"alice",grantee_id:"bob",active:false},
  ]) sseRes.write("data: "+JSON.stringify({type:"full_access.changed",payload})+"\n\n");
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
  assert.equal(friendUpdates, 3);
  assert.equal(accessUpdates, 4);
  assert.deepEqual(revoked,["kevin","bob"].map(peer => [peer,{url:baseUrl,account_id:"alice"}]));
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

// Model and Hub writes have separate lifetimes: if the reply upload is interrupted,
// reconnect only retransmits the saved reply. It must not rerun connection management.
test("direct reply outbox survives an account disconnect during publication", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-direct-outbox-"));
  const previous = process.env.AGENT_MESH_CLOUD_DB;
  process.env.AGENT_MESH_CLOUD_DB = path.join(home, "cloud.sqlite");
  const channel = {channel_id:"ch_direct", channel_kind:"direct", status:"active", initiator_id:"alice", peer_id:"bob"};
  const posting = Promise.withResolvers();
  const release = Promise.withResolvers();
  let requestCount = 0;
  let inferCount = 0;
  let pause = true;
  const published = [];
  const hub = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/capabilities") return res.end(JSON.stringify({direct_super_agent:true}));
    if (req.url === "/v1/channels/ch_direct") {
      if (pause) {
        posting.resolve();
        await release.promise;
      }
      return res.end(JSON.stringify(channel));
    }
    if (req.url === "/v1/channels/ch_direct/messages") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      published.push(JSON.parse(Buffer.concat(chunks).toString()));
      return res.end("{}");
    }
    res.writeHead(404).end("{}");
  });
  await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    release.resolve();
    hub.closeAllConnections();
    await new Promise(resolve => hub.close(resolve));
    if (previous === undefined) delete process.env.AGENT_MESH_CLOUD_DB;
    else process.env.AGENT_MESH_CLOUD_DB = previous;
    await fs.rm(home,{recursive:true,force:true});
  });
  const config = {url:"http://127.0.0.1:" + hub.address().port, token:"test-account"};
  const msg = {channel_kind:"direct", channel_id:"ch_direct", msg_id:"m_one", mode:"chat",
    sender_type:"human",sender_id:"alice",body:"@alice 的 Agent 请联调",state:"delivered"};
  function deliver(signal) {
    return receiveDirectMention({
      msg, me:"alice", key:"scoped-direct-message", config, signal, onLog() {},
      request:async () => { requestCount++; return channel; },
      retry:operation => {signal.throwIfAborted(); return operation(signal);},
      loadAttachments:async () => [],
      superAgent:{getConfig:() => ({enabled:true}),send:async () => {
        inferCount++;
        return {status:"completed", reply:"接通成功"};
      }},
    });
  }
  const first = new AbortController();
  const interrupted = deliver(first.signal);
  await posting.promise;
  first.abort();
  release.resolve();
  await assert.rejects(interrupted, {name:"AbortError"});
  assert.equal(published.length,0);
  pause = false;
  const live = new AbortController();
  await deliver(live.signal);
  await deliver(live.signal);
  assert.equal(requestCount,3);
  assert.equal(inferCount,1);
  assert.equal(published.length,1);
  assert.deepEqual([published[0].response_to,published[0].relay_hop,published[0].body],["m_one",1,"接通成功"]);
});
