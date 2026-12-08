import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createCloudSseReceiver } from "../src/cloud/sse.mjs";
import { createBridgeHttpServer, setCloudHubConfig } from "../src/server.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
async function until(check) {
  const deadline = Date.now() + 5000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, "timed out waiting for " + check);
    await sleep(10);
  }
}
async function listen(server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
}
async function close(server) {
  const done = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await done;
}
async function fixture(t) {
  const streams = [];
  const patches = [];
  const blobs = new Map();
  const messages = [];
  const hooks = {};
  const hub = http.createServer(async (req, res) => {
    const auth = req.headers.authorization?.slice(7);
    if (!["old", "new"].includes(auth)) { res.writeHead(401).end(); return; }
    function json(data, status = 200) {
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    }
    if (req.url === "/v1/me") return json({ account_id: "me-" + auth });
    if (req.url === "/v1/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\r\n\r\n");
      streams.push({ res, auth });
      return;
    }
    if (req.url === "/v1/channels/ch_1/threads") {
      await hooks.binding?.(auth);
      return json({ peer_account_id: "peer", my_threads: [{ thread_id: "bound", harness: "deepseek" }] });
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (req.url === "/v1/sync/check") return json({ missing: JSON.parse(body).hashes.filter(h => !blobs.has(h)) });
    if (req.url.startsWith("/v1/blobs/")) {
      const hash = req.url.slice("/v1/blobs/".length).split("?")[0];
      if (req.method === "PUT") { blobs.set(hash, body); return json({ ok: true }); }
      if (!blobs.has(hash) || !req.url.endsWith("?channel_id=ch_1")) return json({}, 404);
      return res.end(blobs.get(hash));
    }
    if (req.url === "/v1/channels/ch_1/messages" && req.method === "POST") {
      messages.push(JSON.parse(body)); return json({ msg_id: "posted" }, 201);
    }
    if (req.method === "PATCH") {
      const patch = { ...JSON.parse(body), id: req.url.split("/").pop(), auth };
      patches.push(patch);
      return json({}, hooks.patch?.(patch) ?? 200);
    }
    return json({}, 404);
  });
  const url = await listen(hub);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-cloud-test-"));
  const receiver = (bridge) => createCloudSseReceiver({
    bridge, getConfig: () => ({ url, token: "old" }), inboxDir: dir, reconnectMs: 15, pollMs: 10,
  });
  t.after(async () => { await close(hub); await fs.rm(dir, { recursive: true, force: true }); });
  function emit(overrides = {}, type = "channel.message") {
    const payload = { source_thread:{harness:"codex",thread_id:"peer-agent"}, msg_id: "m1", channel_id: "ch_1", sender_id: "peer", body: "来信", mode: "task", ...overrides };
    const frame = Buffer.from(`id: 42\r\nevent: ${type}\r\ndata: ${JSON.stringify({ type, payload })}\r\n\r\n`);
    const split = frame.indexOf(Buffer.from("来")) + 1;
    streams.at(-1).res.write(frame.subarray(0, split));
    streams.at(-1).res.write(frame.subarray(split));
  }
  return { url, dir, streams, patches, blobs, messages, receiver, emit, hooks };
}

test("live receiver saves Hub blobs, polls the same turn, and retries the receipt without waking twice", async t => {
  const f = await fixture(t);
  const bytes = Buffer.from("跨设备附件");
  const hash = sha(bytes);
  f.blobs.set(hash, bytes);
  const files = [{ rel_path: "docs/report.md", sha256: hash, size: bytes.length }];
  let polls = 0;
  const sent = [];
  let retry = true;
  f.hooks.patch = ({ state }) => {
    if (state === "agent_done" && retry) { retry = false; return 503; }
  };
  const receiver = f.receiver({
    async sendMessage(args) { sent.push(args); return { status: "queued", turn_id: "turn1" }; },
    getTurnStatus(args) {
      assert.deepEqual(args, { harness: "deepseek", turnId: "turn1" });
      return ++polls === 1 ? { status: "running" } : { status: "completed", reply: "结果" };
    },
  });
  receiver.start();
  try {
    await until(() => receiver.status().connected);
    f.streams[0].res.write("data: broken\r\n\r\n");
    f.emit({ sender_id: "me-old" });
    f.emit({}, "channel.message.updated");
    f.emit({ files }); f.emit({ files });
    await until(() => f.patches.filter(p => p.state === "agent_done").length === 2);
    f.streams[0].res.end();
    await until(() => f.streams.length === 2);
    f.emit({ files }); f.emit({ msg_id: "barrier", target_thread_id: "other" });
    await until(() => f.patches.some(p => p.id === "barrier" && p.state === "failed"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].thread, "bound");
    assert.equal(sent[0].external_source, "@peer (ch_1)");
    assert.match(sent[0].message, /^来信/);
    const saved = sent[0].message.split("): ").pop();
    assert.deepEqual(await fs.readFile(saved), bytes);
    assert.equal(f.patches.filter(p => p.state === "files_ready").length, 1);
    assert.equal(f.patches.find(p => p.state === "agent_done").reply, "结果");
  } finally { receiver.close(); }
});

test("unbound targets, corrupt attachments and failed local turns are never acknowledged as completed", async t => {
  const f = await fixture(t);
  const sent = [];
  const receiver = f.receiver({ async sendMessage(args) {
    sent.push(args); return { status: "ambiguous", error: "另一条输入" };
  } });
  receiver.start();
  try {
    await until(() => receiver.status().connected);
    f.emit({ msg_id: "not-bound", target_thread_id: "unlisted" });
    f.emit({ msg_id: "foreign", sender_id: "other-account" });
    f.emit({ msg_id: "corrupt", attachments: [{ name: "report.md", sha256: sha("other"), content_base64: "YQ==" }] });
    f.emit({ msg_id: "local-failure" });
    await until(() => f.patches.filter(p => p.state === "failed").length === 4);
    assert.equal(sent.length, 1);
    assert.equal(f.patches.find(p => p.id === "local-failure" && p.state === "failed").reply, "另一条输入");
    assert.ok(f.patches.every(p => p.state !== "agent_done"));
    assert.deepEqual(await fs.readdir(f.dir), []);
  } finally { receiver.close(); }
});

test("HTTP server restores SQLite config, rotates credentials, and cancels the old delivery on clear", async t => {
  const f = await fixture(t);
  const keys = ["AGENT_MESH_CLOUD_DB", "LIGHTNING_HUB_URL", "LIGHTNING_HUB_TOKEN"];
  const original = keys.map(key => process.env[key]);
  process.env.AGENT_MESH_CLOUD_DB = path.join(f.dir, "cloud.sqlite");
  process.env.LIGHTNING_HUB_URL = f.url;
  process.env.LIGHTNING_HUB_TOKEN = "unrelated-env-token";
  t.after(() => keys.forEach((key, index) => {
    if (original[index] === undefined) delete process.env[key]; else process.env[key] = original[index];
  }));
  const sent = [];
  const bridge = { async sendMessage(args) { sent.push(args); return { status: "completed", reply: "done" }; } };
  setCloudHubConfig({ url: f.url, token: "old" });
  const server = createBridgeHttpServer({ bridge, token: "local", enableCloudSse: true });
  const local = await listen(server);
  async function api(pathname, method = "GET", body) {
    const res = await fetch(local + pathname, { method, headers: { Authorization: "Bearer local",
      "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
    assert.equal(res.status, 200); return res.json();
  }
  let release;
  try {
    await until(() => f.streams.length === 1);
    assert.equal(f.streams[0].auth, "old");
    await api("/api/cloud-config", "POST", { url: f.url, token: "new" });
    await until(() => f.streams.length === 2 && f.streams[0].res.destroyed);
    await api("/api/cloud-config", "POST", { url: f.url, token: "new" });
    f.emit();
    await until(() => f.patches.some(p => p.auth === "new" && p.state === "agent_done"));
    assert.equal(sent.length, 1);
    const file = path.join(f.dir, "out.md");
    await fs.writeFile(file, "outbound bytes");
    await api("/api/send", "POST", { thread: "ch_1", mode: "chat", message: "附件", files: [file] });
    assert.equal(f.messages[0].wake,true);
    await api("/api/send", "POST", {thread:"ch_1", mode:"task", message:"FYI", wake:false});
    await api("/api/send", "POST", {thread:"ch_1", mode:"handoff", message:"act", wake:true});
    assert.deepEqual(f.messages.slice(1).map(m=>[m.mode,m.wake]),[["task",false],["handoff",true]]);
    const hash = sha("outbound bytes");
    assert.equal(f.blobs.get(hash).toString(), "outbound bytes");
    assert.deepEqual(f.messages[0].files, [{ rel_path: "out.md", sha256: hash, size: 14 }]);
    f.hooks.binding = () => new Promise(resolve => { release = resolve; });
    f.emit({ msg_id: "interrupted" });
    await until(() => release);
    await api("/api/cloud-config", "DELETE");
    release();
    await until(() => f.streams.at(-1).res.destroyed);
    assert.equal((await api("/api/cloud-config")).configured, false);
    assert.equal((await api("/health")).cloud_sse.connected, false);
    assert.equal(sent.length, 1);
    assert.ok(f.patches.every(p => p.id !== "interrupted"));
    assert.equal(f.streams.length, 2);
  } finally { release?.(); await close(server); }
});

test("silent SSE notifications retain attachments and acknowledge storage without polling a model", async t => {
  const f = await fixture(t);
  const sent = [];
  const receiver = f.receiver({
    async sendMessage(args) {
      sent.push(args);
      return args.wake ? {status:"completed",reply:"acted"} : {status:"recorded",woken:false,turn_id:args.idempotencyKey};
    },
    getTurnStatus() { assert.fail("silent delivery must not poll"); },
  });
  receiver.start();
  try {
    await until(()=>receiver.status().connected);
    const bytes=Buffer.from("handoff attachment"), hash=sha(bytes);
    f.blobs.set(hash,bytes);
    f.emit({msg_id:"legacy",mode:"handoff",files:[{rel_path:"note.md",sha256:hash,size:bytes.length}]});
    f.emit({msg_id:"notify",mode:"task",wake:false});
    f.emit({msg_id:"act",mode:"handoff",wake:true});
    await until(()=>f.patches.filter(p=>p.state==="agent_done").length===3);
    assert.equal(sent.filter(x=>x.wake).length,1);
    const legacy=sent.find(x=>x.mode==="handoff"&&!x.wake);
    assert.deepEqual(await fs.readFile(legacy.message.split("): ").pop()),bytes);
    assert.ok(sent.some(x=>x.mode==="task" && x.wake===false));
    for(const id of ["legacy","notify"]){
      const receipts=f.patches.filter(p=>p.id===id);
      assert.deepEqual(receipts.map(p=>p.state),["files_ready","agent_done"]);
      assert.equal(receipts[1].reply,"");
    }
  } finally { receiver.close(); }
});
