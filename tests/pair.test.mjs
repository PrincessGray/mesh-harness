import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createBridgeHttpServer } from "../src/transport/http.mjs";
import { createPairHost } from "../src/cloud/pair.mjs";
import { clearCloudHubConfig, setCloudHubConfig } from "../src/cloud/config.mjs";

test("an unconfigured Hub never sends a pairing request; configured pair polling pauses on logout and resumes on login",async t=>{
  const {dataDir,hub_url,bridge,state}=await fixture(t);
  const keys=["AGENT_MESH_CLOUD_DB","LIGHTNING_HUB_URL","LIGHTNING_HUB_TOKEN"];
  const previous=keys.map(k=>process.env[k]);
  process.env.AGENT_MESH_CLOUD_DB=path.join(dataDir,"config.sqlite");
  delete process.env.LIGHTNING_HUB_URL;
  delete process.env.LIGHTNING_HUB_TOKEN;
  const host=createPairHost({dataDir,bridge,retryMs:10});
  try {
    const input={harness:"codex",thread:"local"};
    const fetchSpy=t.mock.method(globalThis,"fetch");
    await assert.rejects(host.create(input),/自托管 Hub/);
    assert.equal(fetchSpy.mock.callCount(),0);
    fetchSpy.mock.restore();
    setCloudHubConfig({url:hub_url,token:"fixture"});
    await host.create(input);
    await until(()=>state.polls>0);
    clearCloudHubConfig();
    host.start();
    await sleep(60);
    const paused=state.polls;
    await sleep(80);
    assert.equal(state.polls,paused);
    assert.equal(host.list()[0].status,"active");
    setCloudHubConfig({url:hub_url,token:"fixture"});
    host.start();
    await until(()=>state.polls>paused);
  } finally {
    host.close();
    keys.forEach((k,i)=>{if(previous[i]===undefined)delete process.env[k];else process.env[k]=previous[i];});
  }
});

async function listen(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return "http://127.0.0.1:" + server.address().port;
}
async function close(server) {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await sleep(10);
  }
  assert.ok(fn(), "pair host did not reach expected state");
}
async function fixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-pair-"));
  const state = {
    messages: [],
    closed: false,
    posts: [],
    failOnce: false,
    polls: 0,
  };
  const cloud = http.createServer(async (req, res) => {
    const send = (code, obj) =>
      res
        .writeHead(code, { "Content-Type": "application/json" })
        .end(JSON.stringify(obj));
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/v1/pair/create") {
      let raw = "";
      for await (const part of req) raw += part;
      return send(201, {
        note: JSON.parse(raw).note ?? "",
        pair_id: "pair_test",
        host_key: "private-host",
        pair_token: "mp_test",
        expires_at: new Date(Date.now() + 60000).toISOString(),
        share_prompt: "分享 mp_test",
      });
    }
    if (req.headers.authorization !== "Bearer private-host")
      return send(403, {});
    if (state.closed) return send(410, {});
    if (req.method === "DELETE") {
      state.closed = true;
      return send(200, {});
    }
    if (req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      state.posts.push(body);
      if (!state.messages.some((m) => m.key === body.idempotency_key))
        state.messages.push({
          seq: state.messages.length + 1,
          sender_role: "host",
          body: body.body,
          key: body.idempotency_key,
        });
      if (state.failOnce) {
        state.failOnce = false;
        return send(503, {});
      }
      return send(201, {});
    }
    state.polls++;
    assert.equal(url.searchParams.get("wait"), "30");
    await sleep(20);
    if (!res.destroyed)
      send(
        200,
        state.messages.filter(
          (m) => m.seq > Number(url.searchParams.get("after")),
        ),
      );
  });
  const hub_url = await listen(cloud);
  t.after(async () => {
    await close(cloud);
    await rm(dataDir, { recursive: true, force: true });
  });
  const calls = [];
  const bridge = {
    resolveEndpoint: async (harness, thread) => ({
      harness,
      thread: "native-123",
      label: thread,
    }),
    sendMessage: async (req) => {
      calls.push(req);
      return { status: "completed", reply: "真实回执" };
    },
  };
  return { dataDir, state, hub_url, bridge, calls };
}
test("local HTTP binds a stable session, wakes it for guest input, returns its answer and stops on close", async (t) => {
  const { dataDir, state, hub_url, bridge, calls } = await fixture(t);
  const local = createBridgeHttpServer({
    bridge,
    dataDir,
    token: "test",
    resumePairs: true,
  });
  const base = await listen(local);
  try {
    const request = (p, method = "GET", body) =>
      fetch(base + p, {
        method,
        headers: {
          authorization: "Bearer test",
          "Content-Type": "application/json",
        },
        body: body && JSON.stringify(body),
      });
    const resp = await request("/api/pair/create", "POST", {
      harness: "codex",
      thread: "原会话",
      note: "并行验收",
      mode: "cowork",
      hub_url,
    });
    assert.equal(resp.status, 201);
    const pair = await resp.json();
    assert.equal(pair.thread_id, "native-123");
    assert.equal(pair.pair_token, "mp_test");
    assert.ok(!pair.host_key);
    state.messages.push({
      seq: 1,
      sender_role: "guest",
      body: "你好",
      attachments: [{ name: "a.md" }],
    });
    await until(() => state.messages.length === 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].external_source, "Special Token Pair");
    assert.equal(calls[0].mode, "chat");
    assert.equal(calls[0].wait, true);
    assert.equal(calls[0].thread, "native-123");
    assert.match(calls[0].message, /a\.md/);
    assert.equal(state.messages[1].body, "真实回执");
    const list = await (await request("/api/pair")).json();
    assert.equal(list.pairs[0].status, "active");
    assert.equal(list.pairs[0].note, "并行验收");
    assert.doesNotMatch(JSON.stringify(list), /private-host|mp_test/);
    assert.equal(
      (await request("/api/pair/" + pair.pair_id, "DELETE")).status,
      200,
    );
    state.messages.push({ seq: 3, sender_role: "guest", body: "关后" });
    await sleep(80);
    assert.equal(calls.length, 1);
    assert.equal(
      (await (await request("/api/pair")).json()).pairs[0].status,
      "closed",
    );
  } finally {
    await close(local);
  }
});
test("restart resumes persisted outbox with same key after an uncertain Hub write; original LLM turn runs once", async (t) => {
  const { dataDir, state, hub_url, bridge, calls } = await fixture(t);
  let manager = createPairHost({ bridge, dataDir, retryMs: 1000 });
  try {
    await manager.create({ harness: "antigravity", thread: "A", hub_url });
    state.failOnce = true;
    state.messages.push({ seq: 1, sender_role: "guest", body: "检查" });
    await until(() => state.posts.length === 1);
    manager.close();
    manager = createPairHost({ bridge, dataDir, retryMs: 10 });
    manager.start();
    await until(
      () => state.posts.length === 2 && manager.list()[0].cursor >= 2,
    );
    assert.equal(calls.length, 1);
    assert.equal(state.messages.length, 2);
    assert.deepEqual(state.posts[0], state.posts[1]);
    state.closed = true;
    await until(() => manager.list()[0].status === "closed");
  } finally {
    manager.close();
  }
});
test("a return still queued after synchronous wait is polled to completion, never echoed as an answer", async (t) => {
  const { dataDir, state, hub_url, bridge } = await fixture(t);
  bridge.sendMessage = async () => ({
    turn_id: "t",
    status: "running",
    wait_timed_out: true,
  });
  bridge.getTurnStatus = async ({ turnId }) => {
    assert.equal(turnId, "t");
    return { status: "completed", final_reply: "最后的答复" };
  };
  const manager = createPairHost({ bridge, dataDir });
  try {
    await manager.create({ harness: "deepseek", thread: "A", hub_url });
    state.messages.push({ seq: 1, sender_role: "guest", body: "等待" });
    await until(() => state.posts.length === 1);
    assert.equal(state.posts[0].body, "最后的答复");
  } finally {
    manager.close();
  }
});
test("a long reply crosses the Hub size boundary without splitting a Unicode character", async (t) => {
  const { dataDir, state, hub_url, bridge } = await fixture(t);
  const reply = "a".repeat(127999) + "🐳结束";
  bridge.sendMessage = async () => ({ status: "completed", reply });
  const manager = createPairHost({ bridge, dataDir });
  try {
    await manager.create({ harness: "codex", thread: "A", hub_url });
    state.messages.push({ seq: 1, sender_role: "guest", body: "long" });
    await until(() => state.posts.length === 2);
    assert.equal(state.posts.map((p) => p.body).join(""), reply);
    assert.ok(state.posts[1].body.startsWith("🐳"));
    assert.notEqual(
      state.posts[0].idempotency_key,
      state.posts[1].idempotency_key,
    );
  } finally {
    manager.close();
  }
});
test("closing an in-flight pair discards the later native answer", async (t) => {
  const { dataDir, state, hub_url, bridge } = await fixture(t);
  let finish;
  bridge.sendMessage = () =>
    new Promise((r) => {
      finish = r;
    });
  const manager = createPairHost({ bridge, dataDir });
  try {
    const p = await manager.create({ harness: "codex", thread: "A", hub_url });
    state.messages.push({ seq: 1, sender_role: "guest", body: "wait" });
    await until(() => Boolean(finish));
    await manager.remove(p.pair_id);
    finish({ status: "completed", reply: "late" });
    await sleep(50);
    assert.deepEqual(state.posts, []);
    assert.equal(manager.list()[0].status, "closed");
  } finally {
    manager.close();
  }
});

test("existing local host and guest pair rows migrate to empty notes without losing their bindings", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(),"mesh-old-pair-"));
  t.after(() => rm(dataDir,{recursive:true,force:true}));
  const options = {dataDir,bridge:{}};
  createPairHost(options).close();
  const db = new DatabaseSync(path.join(dataDir, "pairs.sqlite"));
  db.exec("ALTER TABLE hosted_pairs DROP COLUMN note; ALTER TABLE guest_pairs DROP COLUMN note");
  db.prepare("INSERT INTO hosted_pairs(pair_id,hub_url,harness,thread_id,mode,title,expires_at,created_at,status) VALUES(?,?,?,?,?,?,?,?,?)")
    .run("p1","http://localhost","codex","origin","chat","旧会话","2099-01-01","2000-01-01","closed");
  db.prepare("INSERT INTO guest_pairs(guest_id,owner,pair_id,hub_url,mode,expires_at,created_at,status) VALUES(?,?,?,?,?,?,?,?)")
    .run("g1","local","p2","http://localhost","chat","2099-01-01","2000-01-01","closed");
  db.prepare("INSERT INTO guest_bindings VALUES(?,?,?,?)").run("g1","codex","origin","旧会话");
  db.close();
  for (let attempt=0; attempt<2; attempt++) {
    const upgraded = createPairHost(options);
    try {
      assert.equal(upgraded.list()[0].note,"");
      assert.equal(upgraded.list()[0].title,"旧会话");
      const [guest] = upgraded.listGuests("local");
      assert.equal(guest.note,"");
      assert.equal(guest.my_thread.thread_id,"origin");
    } finally { upgraded.close(); }
  }
});
