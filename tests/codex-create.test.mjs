import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { createAgentHub } from "../src/core/router.mjs";
import { createBridgeHttpServer } from "../src/server.mjs";
import { createCodexThread, openCodexServer } from "../src/core/adapters/codex-create.mjs";
import { resolveCodexInvocation } from "../src/core/core.mjs";

const exec = promisify(execFile);
const id = "12345678-aaaa-4242-bbbb-123456789012";
const input = { cwd: os.tmpdir(), title: "历史", message: "第 1 行\n第 2 行" };

test("create_thread validates the destination and input before launching Codex", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "mesh-create-unit-"));
  const hub = createAgentHub({ codexHome: home, stateDirectory: home, connectCodexServer() { assert.fail("unexpected launch"); } });
  t.after(async () => { hub.close(); await rm(home, { recursive: true, force: true }); });
  await assert.rejects(hub.createThread(input), /仅支持 harness=codex/);
  for (const patch of [{ cwd: "." }, { message: " " }, { title: "" }, { cwd: import.meta.filename }, { open_desktop: "false" }])
    await assert.rejects(hub.createThread({ harness: "codex", ...input, ...patch }), /cwd|消息|标题|open_desktop/);
});

test("a partially created thread reports its recoverable ID and never resubmits the first message", async () => {
  const calls = [];
  let released = false;
  const connect = () => ({
    initialize() {}, release() { released = true; },
    async request(method, params) {
      calls.push(method);
      if (method === "thread/start") { assert.equal(params.ephemeral, false); return { thread: { id } }; }
      if (method === "turn/start") { assert.equal(params.input[0].text, input.message); throw Error("first turn refused"); }
      return {};
    },
  });
  await assert.rejects(createCodexThread(input, connect), e => e.message.includes(id) && e.message.includes("first turn refused"));
  assert.deepEqual(calls, ["thread/start", "thread/name/set", "turn/start"]);
  assert.ok(released);
});

async function until(check) {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  assert.fail("Timed out waiting for native Codex history");
}

test("native creation opens the accepted thread even when history has not indexed it; a launch failure preserves its IDs", async () => {
  for (const broken of [false, true]) {
    const calls = [];
    const client = {
      initialize() {}, release(options) {
        assert.equal(options.resumedThread, id);
        calls.push("release");
      },
      async request(method) {
        calls.push(method);
        if (method === "thread/start") return { thread: { id } };
        if (method === "turn/start") return { turn: { id: "first" } };
        if (method === "thread/list") return { data: [] };
        return {};
      },
    };
    const url = "codex://threads/" + id;
    const result = await createCodexThread(input, () => client, async target => {
      assert.equal(target, url);
      calls.push("open");
      if (broken) throw Error("no desktop");
    });
    assert.deepEqual(calls, ["thread/start", "thread/name/set", "turn/start", "open", "release"]);
    assert.equal(result.native_turn_id, "first");
    assert.equal(result.status, "created");
    assert.equal(result.thread_id, id);
    assert.equal(result.desktop.url, url);
    assert.equal(result.desktop.status, broken ? "failed" : "requested");
    if (broken) assert.equal(result.desktop.error, "no desktop");
  }
});

test("HTTP MCP wakes a queued task in the original native Codex thread without opening Desktop", { timeout: 60000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mesh-create-native-"));
  const home = path.join(root, "home"), cwd = path.join(root, "workspace with spaces");
  const opened = [];
  let hub, http, provider;
  t.after(async () => {
    for (const client of opened) client.release();
    if (http) await new Promise(resolve => http.close(resolve));
    if (provider) await new Promise(resolve => provider.close(resolve));
    hub?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });
  await Promise.all([mkdir(home), mkdir(cwd)]);
  // Some Windows installations have a system HTTP proxy. Keep the synthetic
  // provider and all sandbox data on loopback, including inside the native CLI.
  const previousBypass = process.env.NO_PROXY;
  process.env.NO_PROXY = [previousBypass, "127.0.0.1", "localhost"].filter(Boolean).join(",");
  t.after(() => {
    if (previousBypass === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = previousBypass;
  });
  const env = { ...process.env, CODEX_HOME: home };
  const cli = async args => {
    const { cmd, spawnArgs } = resolveCodexInvocation(args);
    return exec(cmd, spawnArgs, { env, cwd, windowsHide: true, timeout: 10000 });
  };
  try { await cli(["--version"]); } catch (err) { if (err.code === "ENOENT") return t.skip("Codex CLI is not installed"); throw err; }

  let replies = 0;
  let finishFollowup;
  const holdFollowup = new Promise(resolve => { finishFollowup = resolve; });
  provider = createServer(async (req, res) => {
    for await (const _ of req) {}
    if (!req.url.endsWith("/responses")) { res.writeHead(404); res.end(); return; }
    const n = ++replies, text = "offline answer " + n;
    if (n === 2) await holdFollowup;
    const item = { id: "msg_" + n, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    const response = { id: "resp_" + n, object: "response", model: "fixture", status: "completed", output: [item] };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const frame of [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ]) res.write("event: " + frame.type + "\ndata: " + JSON.stringify(frame) + "\n\n");
    res.end();
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  await writeFile(path.join(home, "config.toml"), [
    'model_provider = "fixture"', 'model = "fixture"', 'web_search = "disabled"', '[features]', 'plugins = false', 'hooks = false',
    '[model_providers.fixture]', 'name = "fixture"', 'wire_api = "responses"', 'base_url = "http://127.0.0.1:' + provider.address().port + '/v1"',
  ].join("\n"));
  const returns = [];
  const receiver = {name:"antigravity", isAvailable:()=>true, pendingReturns:()=>[],
    resolveThread:async ref=>({thread_id:ref,label:"requester",cwd}), getTurnStatus:()=>({turns:[]}),
    send:async req=>{returns.push(req);return {turn_id:"return-to-source",status:"queued"};}};
  hub = createAgentHub({ codexHome: home, stateDirectory: root, antigravityAdapter:receiver, dshHome:path.join(root,"dsh"),doubaoCli:"",workbuddyExecutable:"" });
  http = createBridgeHttpServer({ bridge: hub }).listen(0, "127.0.0.1");
  await once(http, "listening");
  const rpc = async (name, args) => {
    const r = await fetch("http://127.0.0.1:" + http.address().port + "/mcp", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const { result } = await r.json();
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const title = "Mesh 持久会话";
  const created = await rpc("create_thread", { harness: "codex", title, message: input.message, open_desktop: false, source_harness:"antigravity",source_thread:"original" });
  assert.deepEqual(created.desktop, { url: "codex://threads/" + created.thread_id, status: "skipped" });
  assert.match(created.thread_id, /^[a-f0-9-]{36}$/);
  assert.ok(created.native_turn_id);
  assert.equal(created.cwd, cwd);
  const listed = await until(async () => {
    const page = await rpc("list_threads", { harness: "codex", query: title });
    return page.threads.some(t => t.title === title) && page;
  });
  assert.deepEqual(listed.threads.map(t => t.title), [title]);
  const read = () => hub.readThread({ harness: "codex", thread: created.thread_id });
  await until(async () => (await read()).messages.some(m => m.role === "assistant" && m.text === "offline answer 1"));
  await until(async()=>{await hub.pumpReturns();return returns.length;});
  await hub.pumpReturns();
  assert.equal(returns.length,1);
  assert.equal(returns[0].thread,"original");
  assert.equal(returns[0].message,"【跨端回复 "+created.turn_id+"】\n新会话 thread_id："+created.thread_id+"\noffline answer 1");

  // A fresh desktop-protocol client uses the normal interactive list, without a source override.
  const client = openCodexServer({ invocation: resolveCodexInvocation(["app-server", "--stdio"]), codexHome: home, cwd });
  opened.push(client);
  await client.initialize();
  const desktop = await client.request("thread/list", {});
  const thread = desktop.data.find(row => row.id === created.thread_id);
  assert.equal(thread?.name, title);
  assert.equal(thread.ephemeral, false);
  assert.equal(path.normalize(thread.cwd).replace(/^\\\\\?\\/, ""), cwd);
  client.release();

  const followup = "同一会话里的第二条消息";
  const sent = await rpc("send_message", { harness: "codex", thread: title, external_source: "offline-test",
    message: followup, mode: "task", wait: false, idempotency_key: "offline-followup" });
  const status = () => hub.getTurnStatus({ turnId: sent.turn_id, harness: "codex" });
  try {
    await until(() => status().status === "running");
    assert.ok(status().native_turn_id);
  } catch (error) {
    throw new Error("native wake: " + JSON.stringify(status()), { cause: error });
  } finally { finishFollowup(); }
  const messages = await until(async () => {
    const page = await read();
    return page.messages.some(m => m.role === "assistant" && m.text === "offline answer 2") && page.messages;
  });
  assert.equal(messages.filter(m => m.role === "user" && m.text === "来源：antigravity / requester\n\n" + input.message).length, 1);
  assert.equal(messages.filter(m => m.role === "user" && m.text.includes(followup)).length, 1);
  await until(() => status().status === "completed");
  assert.equal(status().reply, "offline answer 2");
  assert.equal(replies, 2);
  assert.equal((await rpc("list_threads", { harness: "codex" })).total, 1);
});
