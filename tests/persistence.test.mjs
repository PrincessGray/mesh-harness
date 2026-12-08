import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,appendFile,mkdir,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createCodexBridge} from "../src/core/core.mjs";

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(),"bridge-ledger-"));
  const thread = "00000000-2222-4444-8888-000000000001";
  await mkdir(path.join(dir,"sessions"));
  const file = path.join(dir,"sessions","rollout-"+thread+".jsonl");
  await writeFile(file,"");
  const wire = [];
  const instances = new Set();
  function start(options = {}) {
    const bridge = createCodexBridge({codexHome:dir,pollMs:10,queueRunner:async({message})=>{
      wire.push(message); return {exitCode:0};
    }, ...options});
    instances.add(bridge);
    return bridge;
  }
  t.after(async()=>{
    for(const bridge of instances) bridge.close();
    await rm(dir,{recursive:true,force:true});
  });
  async function emit(payload,type="event_msg") {
    await appendFile(file,JSON.stringify({type,payload})+"\n","utf8");
  }
  const user = message => emit({type:"message",role:"user",content:[{text:message}]},"response_item");
  const send = (bridge,message,key) => bridge.send({thread,message,idempotencyKey:key,wait:false});
  return {start,send,user,emit,wire,file};
}

test("two clients reserve the key before dispatch and reject conflicting reuse",async t=>{
  const f=await fixture(t),a=f.start(),b=f.start();
  const results=await Promise.all([f.send(a,"任务","same"),f.send(b,"任务","same")]);
  assert.equal(f.wire.length,1);
  assert.equal(results[0].turn_id,results[1].turn_id);
  await assert.rejects(f.send(b,"另一个任务","same"),/幂等键/);
});

test("concurrent clients share one accepted submission and expose a failed wake without resending", async t => {
  const f = await fixture(t);
  const submissionId = "00000000-2222-4444-8888-000000000002";
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  let enqueues = 0, wakes = 0;
  const options = {
    wakeGraceMs: 0,
    async queueRunner({ threadId }) {
      enqueues++;
      return { exitCode: 0, stdout: `Queued message ${submissionId} for thread ${threadId}.`, stderr: "daemon unavailable" };
    },
    async wakeQueue(args) {
      assert.equal(args.submissionId, submissionId);
      wakes++; started.resolve();
      await finish.promise;
      throw Error("native server unavailable");
    },
  };
  const a = f.start(options), b = f.start(options);
  const first = f.send(a, "one task", "same-key");
  await started.promise;
  try {
    const second = await f.send(b, "one task", "same-key");
    assert.equal(second.status, "queued");
    assert.equal(second.deduplicated, true);
  } finally { finish.resolve(); }
  const receipt = await first;
  assert.equal(receipt.queue_warning, "daemon unavailable");
  assert.equal(receipt.wake_error, "native server unavailable");
  assert.equal(receipt.status, "queued");
  assert.equal(enqueues, 1);
  assert.equal(wakes, 1);
});

for (const desktopConsumes of [true, false]) {
  test(`one-second Codex grace: desktop consumes = ${desktopConsumes}`, async t => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const submissionId = "00000000-2222-4444-8888-000000000002";
    const wakes = [];
    const options = {
      queueRunner: async ({ threadId }) => ({ exitCode: 0, stdout: `Queued message ${submissionId} for thread ${threadId}.` }),
      wakeQueue: async ({ submissionId }) => { wakes.push(submissionId); return "start_requested"; },
    };
    const sender = f.start(options);
    const receipt = await f.send(sender, "queued work", "grace");
    assert.equal(receipt.status, "queued");
    // A different process inherits the original submission deadline after restart.
    sender.close();
    const recovered = f.start({ ...options, wakeGraceMs: 0 });
    t.mock.timers.tick(999);
    await f.send(recovered, "queued work", "grace");
    recovered.pendingReturns();
    assert.deepEqual(wakes, []);
    if (desktopConsumes) {
      await f.emit({ type: "task_started", turn_id: "desktop-turn" });
      await f.user("queued work");
    }
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    const turn = recovered.getTurnStatus({ turnId: receipt.turn_id });
    if (desktopConsumes) {
      assert.equal(turn.status, "running");
      assert.deepEqual(wakes, []);
    } else {
      assert.equal(turn.wake_state, "start_requested");
      assert.deepEqual(wakes, [submissionId]);
    }
  });
}

test("similar tasks return separate replies across restarts, including a split UTF-8 record",async t=>{
  const f=await fixture(t),a=f.start(),prefix="相同的开头".repeat(12);
  const first=await f.send(a,prefix+"甲","a"),second=await f.send(a,prefix+"乙","b");
  await f.emit({type:"task_started",turn_id:"native-a"});
  await f.user(f.wire[0]);
  await f.emit({type:"task_complete",turn_id:"native-a",last_agent_message:"甲的回复"});
  assert.equal(a.getTurnStatus({turnId:first.turn_id}).reply,"甲的回复");
  assert.equal(a.getTurnStatus({turnId:second.turn_id}).status,"queued");
  a.close();
  const b=f.start();
  const get=()=>b.getTurnStatus({turnId:second.turn_id});
  await f.emit({type:"task_started",turn_id:"native-b"});
  await f.user(f.wire[1]);
  await f.emit({type:"exec_approval_request"});
  assert.equal(get().status,"awaiting_approval");
  await f.emit({type:"exec_command_begin"});
  assert.equal(get().status,"running");
  const completion=Buffer.from(JSON.stringify({type:"event_msg",payload:{type:"task_complete",turn_id:"native-b",last_agent_message:"乙的回复"}})+"\n");
  const cut=completion.indexOf(Buffer.from("乙"))+1;
  await appendFile(f.file,completion.subarray(0,cut));
  assert.equal(get().status,"running");
  await appendFile(f.file,completion.subarray(cut));
  assert.equal(get().reply,"乙的回复");
  assert.equal(get().status,"completed");
  assert.equal(get().native_turn_id,"native-b");
  assert.equal((await f.send(b,prefix+"甲","a")).deduplicated,true);
  assert.equal(f.wire.length,2);
});

test("queued turn auto-fails after queuedTimeoutMs when never picked up", async (t) => {
  const f = await fixture(t);
  const bridge = createCodexBridge({
    codexHome: path.dirname(path.dirname(f.file)),
    pollMs: 10,
    queuedTimeoutMs: 40,
    queueRunner: async () => ({ exitCode: 0 }),
  });
  t.after(() => bridge.close());
  const r = await bridge.send({ thread: "00000000-2222-4444-8888-000000000001", message: "卡队测试", wait: false });
  assert.equal(r.status, "queued");
  await new Promise((ok) => setTimeout(ok, 60));
  const after = bridge.getTurnStatus({ turnId: r.turn_id });
  bridge.close();
  assert.equal(after.status, "failed");
  assert.match(after.error, /排队超时/);
});
test("desktop steering or injected context waits for the final task_complete result",async t=>{

  const f=await fixture(t),bridge=f.start(),r=await f.send(bridge,"原任务","1");
  await f.user(f.wire[0]);
  await f.user("<environment_context><cwd>C:/tmp</cwd></environment_context>");
  await f.user("用户中途补充指令");
  await f.emit({type:"task_complete",last_agent_message:"补充后的最终回复"});
  const result=bridge.getTurnStatus({turnId:r.turn_id});
  assert.equal(result.status,"completed");
  assert.equal(result.reply,"补充后的最终回复");
});

