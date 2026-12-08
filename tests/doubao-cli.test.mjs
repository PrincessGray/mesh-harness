import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createAgentHub } from "../src/core/router.mjs";
import { formatMcpResult } from "../src/core/addresses.mjs";
import { createBridgeHttpServer } from "../src/transport/http.mjs";
import { createDoubaoAdapter } from "../src/core/adapters/doubao.mjs";
import { cliDirectory, deliverCli, historyPage, invokeCli } from "../src/core/adapters/doubao-cli.mjs";

const target = "38457929961262850", other = "38457929961262851";
const clone = value => structuredClone(value);
test("local dashboard discovery reads the desktop cache without launching Doubao's network CLI",async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),"mesh-offline-directory-"));
  let calls=0;
  const adapter=createDoubaoAdapter({stateDirectory:dir,doubaoUserData:dir,doubaoCli:"",
    doubaoRunner:async()=>{calls++;throw Error("unexpected CLI request");}});
  try {
    const page=await adapter.listThreads({localDirectoryOnly:true});
    assert.equal(page.source,"local_directory_snapshot");
    assert.deepEqual(page.threads,[]);
    assert.equal(calls,0);
  } finally {adapter.close();await rm(dir,{recursive:true,force:true});}
});
async function fixture(t, fault) {
  const dir = await mkdtemp(path.join(tmpdir(), "mesh-doubao-test-"));
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const history = new Map([[target, [{ query: "原问题", response: "原回答" }]], [other, []]]);
  const writes = [];
  async function run(args, input) {
    if (args[0] === "--list") return { is_error: false, result: { has_more: false,
      sessions: [...history.keys()].map(session_id => ({ session_id, title: "同名任务", updated_at: null })) } };
    if (args[0] === "--export") return clone(history.get(args[1]));
    assert.deepEqual(args.slice(-6), ["--permission-mode", "ask_always", "-p", "-", "--output-format", "json"]);
    const resume = args.indexOf("--resume"), id = resume < 0 ? "98765432109876543" : args[resume+1];
    if (!history.has(id)) history.set(id, []);
    const row = { query: input, response: "MESH-OK" };
    writes.push({ id, input });
    history.get(id).push(row);
    if (fault === "duplicate") history.get(id).push(row);
    if (fault === "timeout") throw Error("Timed out");
    return { is_error: false, session_id: fault === "wrong-id" ? other : id, message_id: "native-id" };
  }
  const options = { stateDirectory: dir, doubaoCli: "", doubaoUserData: "", doubaoRunner: run, pollMs: 5 };
  return { dir, history, options, writes, run, clients };
}

test("Doubao router resumes the exact string ID once and persists its verified reply", async t => {
  const { options, writes, history, clients } = await fixture(t);
  const hub = createAgentHub({ ...options, codexBridge: { resolveThread: async ref => ({ thread_id: ref, label: "source" }), close() {} } });
  clients.push(hub);
  const args = { harness: "doubao", source_harness: "codex", source_thread: "source-id",
    message: "你好\n第二行", mode: "chat", idempotencyKey: "once" };
  await assert.rejects(hub.sendMessage({ ...args, thread: "同名任务" }), /重名/);
  const [first, second] = await Promise.all([1,2].map(() => hub.sendMessage({ ...args, thread: target })));
  assert.equal(first.status, "completed");
  assert.equal(first.reply, "MESH-OK");
  assert.equal(first.turn_id, second.turn_id);
  assert.deepEqual(writes, [{ id: target, input: "来源：codex / source\n\n你好\n第二行" }]);
  assert.deepEqual(history.get(other), []);
  const reopened = createDoubaoAdapter(options);
  try { assert.equal(reopened.getTurnStatus({ turnId: first.turn_id }).reply, first.reply); }
  finally { reopened.close(); }
  const page = await hub.readThread({ harness: "doubao", thread: target, limit: 1 });
  assert.equal(page.next_before, 4);
  assert.equal(page.total_messages, 4);
  assert.equal(page.messages[0].text, first.reply);
  await assert.rejects(hub.sendMessage({ ...args, thread: target, message: "changed" }), /Idempotency/);
});

for (const fault of ["timeout","wrong-id","duplicate"]) {
  test("Doubao records uncertain delivery without replay after " + fault, async t => {
    const { options, writes, clients } = await fixture(t, fault);
    const adapter = createDoubaoAdapter(options);
    clients.push(adapter);
    const args = { thread: target, route: { from: { harness: "codex", thread: "a", label: "A" },
      to: { harness: "doubao", thread: target, label: "B" } }, message: "one", idempotencyKey: "only", wait: true };
    const one = await adapter.send(args);
    assert.equal(one.status, "delivery_uncertain");
    assert.equal((await adapter.send(args)).turn_id, one.turn_id);
    assert.equal(writes.length, 1);
    assert.deepEqual(adapter.pendingReturns(), []);
  });
}

test("Doubao new conversation preserves the ID, first prompt and native reply", async t => {
  const { options, writes, clients } = await fixture(t);
  const adapter = createDoubaoAdapter(options);
  clients.push(adapter);
  await adapter.listThreads();
  const result = await adapter.createThread({ message: "start", wait: true });
  assert.equal((await adapter.resolveThread(result.thread_id)).thread_id, result.thread_id);
  assert.equal(result.status, "created");
  assert.ok(result.turn_id);
  assert.equal(result.reply, "MESH-OK");
  assert.equal(adapter.getTurnStatus({turnId:result.turn_id}).status, "completed");
  assert.equal(result.native_turn_id, "native-id");
  assert.deepEqual(writes, [{ id: result.thread_id, input: "start" }]);
});

async function untilFinished(client, turnId) {
  for (let i = 0; i < 400; i++) {
    const turn = client.getTurnStatus({turnId, harness:"doubao"});
    if (!["queued", "running"].includes(turn.status)) return turn;
    await delay(10);
  }
  throw Error("Test worker did not finish");
}

test("create_thread returns before the first answer; get_turn_status returns the full verified result after restart", {timeout:6000}, async t => {
  const { options, run, writes, clients } = await fixture(t);
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  t.after(() => gate.resolve());
  const longReply = "完整结果\n".repeat(3000);
  const settings = {...options, doubaoRunner: async (args, input) => {
    if (input !== undefined) {
      started.resolve(args);
      await gate.promise;
    }
    const result = await run(args, input);
    if (args[0] === "--export") result.at(-1).response = longReply;
    return result;
  }};
  const hub = createAgentHub({...settings, codexBridge:{close(){}}});
  clients.push(hub);
  const server = createBridgeHttpServer({bridge:hub, token:"fixture", dataDir:options.stateDirectory});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function call(name, args) {
    const res = await fetch("http://127.0.0.1:"+server.address().port+"/mcp", {
      method:"POST", headers:{"Content-Type":"application/json",Authorization:"Bearer fixture"},
      body:JSON.stringify({jsonrpc:"2.0", id:1, method:"tools/call", params:{name,arguments:args}}),
    });
    const {result} = await res.json();
    assert.equal(result.isError,false);
    return JSON.parse(result.content[0].text);
  }
  const queued = await call("create_thread",{harness:"doubao", message:"开始调研", model:"Research Model"});
  assert.equal(queued.status, "queued");
  assert.equal(queued.transport, "doubao_cli");
  assert.deepEqual(queued.desktop, {opened:false});
  assert.ok(queued.turn_id);
  assert.equal(queued.thread_id, null);
  const args = await started.promise;
  assert.equal(args[args.indexOf("--model")+1], "Research Model");
  assert.equal((await call("get_turn_status",{turn_id:queued.turn_id})).status, "running");
  gate.resolve();
  const done = await untilFinished(hub, queued.turn_id);
  const reopened = createDoubaoAdapter(settings);
  clients.push(reopened);
  const visible = formatMcpResult("get_turn_status", reopened.getTurnStatus({turnId:queued.turn_id}));
  assert.equal(done.status, "completed");
  const remote = await call("get_turn_status",{turn_id:queued.turn_id});
  assert.equal(remote.thread_id, visible.thread_id);
  assert.equal(remote.reply, longReply);
  assert.equal(visible.thread_id, writes[0].id);
  assert.equal(visible.reply, longReply);
  assert.equal(visible.native_turn_id, "native-id");
  assert.deepEqual(writes.map(w=>w.input), ["开始调研"]);
});

test("a blocked new session does not serialize another create or an existing session", {timeout:6500}, async t => {
  const {options, run, clients} = await fixture(t);
  const first = Promise.withResolvers(), gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const adapter = createDoubaoAdapter({...options, doubaoRunner:async (args, input) => {
    if (input === "slow") {
      first.resolve();
      await gate.promise;
      throw Error("Network interrupted");
    }
    return run(args, input);
  }});
  clients.push(adapter);
  const pending = await adapter.createThread({message:"slow", wait:false});
  await first.promise;
  const [second, existing] = await Promise.all([
    adapter.createThread({message:"fast", wait:true}),
    adapter.send({thread:target, message:"existing", wait:true, route:{from:{harness:"codex",thread:"s",label:"S"},to:{harness:"doubao",thread:target,label:"T"}}}),
  ]);
  assert.equal(second.status, "created");
  assert.equal(existing.status, "completed");
  assert.equal(adapter.getTurnStatus({turnId:pending.turn_id}).status, "running");
  gate.resolve();
  assert.equal((await untilFinished(adapter,pending.turn_id)).status, "delivery_uncertain");
});

test("a synchronous wait timeout leaves the original create active and pollable", async t => {
  const {options, run, writes, clients} = await fixture(t);
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const adapter = createDoubaoAdapter({...options, doubaoRunner:async (args,input) => {
    if (input !== undefined) await gate.promise;
    return run(args,input);
  }});
  clients.push(adapter);
  const pending = await adapter.createThread({message:"slow",wait:true,timeout_sec:1});
  assert.equal(pending.wait_timed_out,true);
  assert.equal(pending.status,"running");
  gate.resolve();
  assert.equal((await untilFinished(adapter,pending.turn_id)).reply,"MESH-OK");
  assert.equal(writes.length,1);
});

test("ambiguous create keeps any acknowledged native ID; reopening and polling never resubmit", async t => {
  const {options, writes, clients} = await fixture(t,"duplicate");
  const adapter = createDoubaoAdapter(options);
  clients.push(adapter);
  const pending = await adapter.createThread({message:"once"});
  const ambiguous = await untilFinished(adapter,pending.turn_id);
  assert.equal(ambiguous.status, "delivery_uncertain");
  assert.equal(ambiguous.thread_id, writes[0].id);
  const reopened = createDoubaoAdapter(options);
  clients.push(reopened);
  assert.equal(reopened.getTurnStatus({turnId:pending.turn_id}).status, "delivery_uncertain");
  assert.deepEqual(reopened.pendingReturns(), []);
  assert.equal(writes.length,1);
});

test("a create claimed by a dead worker becomes uncertain without a second CLI write", async t => {
  const {dir, options, clients, writes} = await fixture(t);
  const adapter = createDoubaoAdapter(options);
  clients.push(adapter);
  const queued = await adapter.createThread({message:"once"});
  // Simulate a detached worker that claimed the job and died after submission
  // but before it could record the native ID. No event-loop yield before claim.
  const exited = spawnSync(process.execPath, ["-e",""], {windowsHide:true});
  assert.equal(exited.status,0);
  const db = new DatabaseSync(path.join(dir,"doubao.sqlite"));
  try {
    assert.equal(db.prepare("UPDATE turns SET status='running',pid=? WHERE id=? AND status='queued'").run(exited.pid, queued.turn_id).changes,1);
  } finally { db.close(); }
  const reopened = createDoubaoAdapter(options);
  clients.push(reopened);
  assert.equal(reopened.getTurnStatus({turnId:queued.turn_id}).status,"delivery_uncertain");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.getTurnStatus({turnId:queued.turn_id}).status,"delivery_uncertain");
  assert.equal(writes.length,0);
});

test("Doubao rejects a previously listed ID after archive even if export still works and another title matches the ID", async t => {
  const { options, run, clients, writes } = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let archived = false;
  const adapter = createDoubaoAdapter({ ...options, doubaoRunner: async (args, input) => {
    const value = await run(args, input);
    if (args[0] === "--list" && archived)
      value.result.sessions = [{ session_id: other, title: target, updated_at: null }];
    return value;
  } });
  clients.push(adapter);
  assert.equal((await adapter.listThreads()).total, 2);
  archived = true;
  assert.equal((await adapter.listThreads()).total, 2); // Within TTL, the lookup snapshot can still contain the target.
  const turn = await adapter.send({ thread: target, message: "queued earlier", wait: true,
    route: { from: { harness: "codex", thread: "source", label: "A" }, to: { harness: "doubao", thread: target, label: "B" } } });
  assert.equal(turn.status, "failed");
  assert.equal(writes.length, 0);
  t.mock.timers.tick(15_000);
  assert.deepEqual((await adapter.listThreads()).threads.map(row => row.thread_id), [other]);
  await assert.rejects(adapter.readThread({ thread: target }), { code: "THREAD_UNAVAILABLE" });
});

test("Doubao rejects incomplete directories, numeric IDs and unrecognized exports before writing", async t => {
  const { dir } = await fixture(t);
  for (const result of [{ has_more: true, sessions: [] }, { has_more: false, sessions: [{ session_id: 123 }] }])
    await assert.rejects(cliDirectory(async () => ({ is_error: false, result })));
  let exports = 0;
  await assert.rejects(deliverCli(async args => { assert.equal(args[0], "--export"); exports++; return [{}]; }, dir, target, "message"), /会话记录格式/);
  assert.equal(exports, 1);
  assert.throws(() => historyPage([], { before: 1, start: 1 }));
});

test("only a complete successful directory is cached, for 15 seconds from completion", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  let reads = 0, release;
  const gate = new Promise(done => { release = done; });
  const run = async () => {
    reads++;
    await gate;
    return { is_error: false, result: { has_more: false, sessions: [{ session_id: target }] } };
  };
  const a = cliDirectory(run), b = cliDirectory(run);
  t.mock.timers.tick(20_000);
  release();
  await Promise.all([a, b]);
  t.mock.timers.tick(14_999);
  await cliDirectory(run);
  assert.equal(reads, 1);
  t.mock.timers.tick(1);
  await cliDirectory(run);
  assert.equal(reads, 2);
});

for (const code of ["ETIMEDOUT", "ECONNRESET", 17]) {
  test("Doubao retries the directory once on " + code, async () => {
    let calls = 0;
    const run = async args => {
      assert.deepEqual(args, ["--list", "--all", "--json"]);
      if (++calls === 1) throw Object.assign(Error("暂时失败"), { code });
      return { is_error: false, result: { has_more: false, sessions: [] } };
    };
    assert.deepEqual(await cliDirectory(run), []);
    await cliDirectory(run);
    assert.equal(calls, 2);
  });
}

test("Doubao resolution reports the final CLI error and immediately retries a later lookup", async t => {
  const { options, clients } = await fixture(t);
  let calls = 0;
  const adapter = createDoubaoAdapter({ ...options, doubaoRunner: async () => {
    if (++calls <= 2) throw Object.assign(Error("网络连接中断，退出码 " + calls), { code: calls });
    return { is_error: false, result: { has_more: false, sessions: [{ session_id: target }] } };
  } });
  clients.push(adapter);
  await assert.rejects(adapter.resolveThread(target), {
    code: "THREAD_UNAVAILABLE", message: "豆包官方 CLI 校验会话目录失败：网络连接中断，退出码 2",
  });
  assert.equal((await adapter.resolveThread(target)).thread_id, target);
  assert.equal(calls, 3);
});

test("invalid or incomplete directory responses are neither retried nor cached", async () => {
  let calls = 0;
  const run = async () => ({ is_error: false, result: { has_more: ++calls === 1, sessions: [] } });
  await assert.rejects(cliDirectory(run), /完整的活跃会话目录/);
  assert.equal(calls, 1);
  assert.deepEqual(await cliDirectory(run), []);
  assert.equal(calls, 2);
});

test("Doubao CLI diagnostics retain the exit code without exposing headers; auth failures are not retried", async () => {
  for (const [diagnostic, expected] of [
    ["not logged in", /登录.*退出码 7/], ["permission denied", /权限.*退出码 7/],
    ["request timed out", /超时.*退出码 7/], ["ENOTFOUND", /网络连接失败.*ENOTFOUND.*退出码 7/],
    ["socket disappeared", /退出码 7/],
  ]) {
    let attempts = 0;
    const run = () => {
      attempts++;
      const script = "console.error(" + JSON.stringify(diagnostic + "\\nAuthorization: private-test-header") + ");process.exitCode=7";
      return invokeCli(process.execPath, ["-e", script]);
    };
    await assert.rejects(cliDirectory(run), error => expected.test(error.message) && !error.message.includes("private-test-header"));
    assert.equal(attempts, /logged in|permission/.test(diagnostic) ? 1 : 2);
  }
});

test("an unauthenticated Doubao CLI falls back before submitting the first prompt", async t => {
  const { options, clients } = await fixture(t);
  const adapter = createDoubaoAdapter({ ...options, doubaoRunner: async args => {
    assert.equal(args[0], "--list");
    throw Error("Log in first.");
  } });
  clients.push(adapter);
  const result = await adapter.createThread({ message: "hello" });
  assert.equal(result.status, "manual_required");
  assert.equal(result.delivered, false);
  assert.equal(result.reason, "Log in first.");
});
