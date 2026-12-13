import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {createAgentHub} from "../src/core/router.mjs";
import {executePublicOperation,receiveRemoteRpc} from "../src/cloud/remote-access.mjs";

function fixture() {
  const hidden = new Set(["private","front","former"]);
  const calls = [];
  const controller = new AbortController();
  const superAgent = {
    isPublic:(h,id) => h === "codex" && !!id && !hidden.has(id),
    assertPublicThread(h,id) {
      if (!this.isPublic(h,id)) throw Object.assign(Error("private"),{status:403});
    },
    hasFullAccess:() => !controller.signal.aborted,
    fullAccessSignal:() => controller.signal,
  };
  const bridge = {
    resolveEndpoint:async (harness,ref) => {
      if (ref === "ambiguous") throw Error("private, front");
      return {harness,thread:ref.replace(/^alias:/,"")};
    },
    readThread:async args => {
      calls.push(args);
      return {thread_id:args.thread,rollout_path:"internal",messages:[{content:"public"}]};
    },
    sendMessage:async args => {
      calls.push(args);
      return {thread_id:args.thread,turn_id:"turn",status:args.wake ? "running" : "recorded"};
    },
    createThread:async args => {
      calls.push(args);
      return {thread_id:"new",title:"new",status:"created"};
    },
    getTurnStatus:({turnId}) => ({turn_id:turnId,thread_id:turnId,harness:"codex",reply:"secret"}),
  };
  const run = (op,params) => executePublicOperation({bridge,superAgent,op,params});
  return {bridge,superAgent,calls,hidden,controller,run};
}

test("remote operations resolve aliases, mask ambiguous matches and reject private turns and sources",async () => {
  const {run,bridge,calls,hidden} = fixture();
  for (const id of hidden) {
    for (const op of ["read_thread","send_message"]) {
      await assert.rejects(run(op,{thread:"alias:"+id,message:"test"}),{status:403});
    }
    await assert.rejects(run("get_turn_status",{turn_id:id}),{status:403});
  }
  await assert.rejects(run("read_thread",{thread:"ambiguous"}),e => e.status === 403 && !e.message.includes("front"));
  bridge.getTurnStatus = () => ({turn_id:"a",harness:"codex",thread_id:"public",source:{harness:"codex",thread:"former"}});
  await assert.rejects(run("get_turn_status",{turn_id:"a"}),{status:403});
  await assert.rejects(run("get_turn_status",{}),{status:400});
  assert.deepEqual(calls,[]);
});

test("remote operations never dereference host paths or forward caller identity and respect delivery modes",async () => {
  const {run,calls} = fixture();
  const base = {harness:"codex",thread:"public",message:"hello",source_harness:"codex",source_thread:"private",
    open_desktop:true,wake_on_return:true,idempotency_key:"secret"};
  for (const file of [".env.dev","id_rsa.pub","credentials.json","test.key","cert.pem","ordinary.txt"]) {
    for (const op of ["create_thread","send_message"]) {
      await assert.rejects(run(op,{...base,files:[file]}),{status:403});
      await assert.rejects(run(op,{...base,attachments:[{path:file}]}),{status:403});
    }
  }
  await assert.rejects(run("create_thread",{...base,cwd:"//remote/share"}),{status:403});
  await assert.rejects(run("create_thread",{...base,cwd:"dir/.env.local"}),{status:403});
  await assert.rejects(run("send_message",{...base,reply_to:"private"}),{status:400});
  assert.equal(calls.length,0);
  for (const mode of ["task","chat","cowork","handoff"]) {
    await run("send_message",{...base,mode});
    const sent = calls.at(-1);
    assert.equal(sent.mode,mode);
    assert.equal(sent.wake,mode !== "handoff");
    assert.equal(sent.wait,mode === "chat");
  }
  await run("create_thread",base);
  assert.equal(calls.at(-1).open_desktop,false);
  for (const sent of calls) {
    assert.equal(sent.source_thread,undefined);
    assert.equal(sent.idempotency_key,undefined);
    assert.equal(sent.wake_on_return,false);
  }
});


test("a delayed native endpoint lookup cannot dispatch to a changed or newly private target",async t => {
  const dir = await mkdtemp(path.join(tmpdir(),"mesh-remote-dispatch-"));
  const {superAgent,hidden} = fixture();
  let resolutions = 0, sent = false;
  const bridge = createAgentHub({
    stateDirectory:dir, codexHome:dir, defaultWorkspace:dir, brainDir:dir, dshHome:dir,
    codexBridge:{
      close() {},
      resolveThread:async () => {
        if (++resolutions === 2) hidden.add("work");
        return {thread_id:"work",title:"work"};
      },
      send:async () => { sent = true; },
    },
    workbuddyAdapter:{},doubaoAdapter:{},deepseekAdapter:{},antigravityAdapter:{},
  });
  t.after(async () => { bridge.close(); await rm(dir,{recursive:true,force:true}); });
  await assert.rejects(executePublicOperation({bridge,superAgent,op:"send_message",
    params:{harness:"codex",thread:"work",message:"test"}}),{status:403});
  assert.equal(resolutions,2);
  assert.equal(sent,false);
});

test("privacy is checked again after an asynchronous native read",async () => {
  const {bridge,run,hidden} = fixture();
  const allowed = await run("read_thread",{thread:"work"});
  assert.equal(allowed.rollout_path,undefined);
  bridge.readThread = async () => {
    hidden.add("work");
    return {thread_id:"work",messages:[{content:"sensitive"}]};
  };
  await assert.rejects(run("read_thread",{thread:"work"}),{status:403});
});

test("remote RPC stops on local revocation without waiting for native resolution or a Hub cancel",async t => {
  const {bridge,superAgent,controller,calls} = fixture();
  const cfg = {url:"https://hub.example.test",token:"test"};
  const signal = new AbortController().signal;
  const responses = [];
  const alice = {peer_account_id:"alice",status:"accepted"};
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.mock.method(globalThis,"fetch",async (url,init) => {
    switch (new URL(url).pathname) {
      case "/v1/capabilities": return Response.json({friends:true,full_access:true});
      case "/v1/friends": return Response.json({friends:[alice]});
      case "/v1/full-access": return Response.json({granted_to:[alice]});
      case "/v1/remote/rpc/rpc_abc/respond":
        responses.push(JSON.parse(init.body));
        return Response.json({ok:true});
      default: throw Error("unexpected Hub operation");
    }
  });
  bridge.resolveEndpoint = async () => {
    started.resolve();
    await release.promise;
    return {harness:"codex",thread:"work"};
  };
  const payload = {rpc_id:"rpc_abc",op:"send_message",from_account_id:"alice",params:{thread:"work",message:"test"}};
  const running = receiveRemoteRpc({payload,me:"bob",config:cfg,getConfig:()=>cfg,signal,superAgent,bridge});
  await started.promise;
  controller.abort();
  await running;
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(responses.length,1);
  assert.equal(responses[0].status,403);
  assert.equal(responses[0].result,undefined);
  assert.deepEqual(calls,[]);
});
