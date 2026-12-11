import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSuperAgent } from "../src/core/super-agent.mjs";

async function fixture(t, overrides = {}, runNetworkAction) {
  const dir = await mkdtemp(path.join(os.tmpdir(),"mesh-super-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const configPath = path.join(dir,"super-agent.json");
  const threads = [], turns = [], sends = [], creates = [], receipts = new Map(), history = [];
  const bridge = {
    listThreads:async () => ({threads}),
    getTurnStatus:() => ({turns}),
    findInboundTurn:(_host,key) => receipts.get(key),
    resolveEndpoint:async (host,id) => ({harness:host,thread:id}),
    readThread:async () => ({messages:history}),
    createThread:async args => {
      creates.push(args);
      const id = "super-" + creates.length;
      threads.push({harness:args.harness,thread_id:id,title:args.title});
      return {thread_id:id,status:"created",...(!args.empty && {native_turn_id:"native-"+id})};
    },
    sendMessage:async req => {
      sends.push(req);
      const receipt = {thread_id:req.thread,status:"completed",reply:"ok"};
      receipts.set(req.idempotencyKey,receipt);
      return receipt;
    },
    ...overrides,
  };
  const agent = createSuperAgent({bridge,configPath,runNetworkAction});
  return {agent,bridge,configPath,threads,turns,sends,creates,receipts,history};
}

test("five-host ledger excludes private and brain sessions, bounds each row and injects only changes across restart",async t => {
  const f = await fixture(t);
  const hosts = ["codex","antigravity","deepseek","doubao","workbuddy"];
  f.threads.push(...hosts.map(host => ({harness:host,thread_id:"work",title:"项目接口 "+host+" "+"标题".repeat(70)})),
    {harness:"codex",thread_id:"secret",title:"private-title"}, {harness:"deepseek",thread_id:"old",title:"archived-name",archived:true});
  f.turns.push({harness:"codex",thread_id:"work",status:"delivery_uncertain",approval_event:{}},
    {harness:"antigravity",thread_id:"work",status:"awaiting_approval",completed_at:"2025-01-01"},
    {harness:"deepseek",thread_id:"work",status:"awaiting_approval"});
  assert.equal(f.agent.getConfig().enabled,false);
  await assert.rejects(f.agent.send("hello"),/启用/);
  const cfg = await f.agent.configure({enabled:true,privateSessions:["codex:secret"]});
  assert.equal(cfg.threadId,"super-1");
  assert.equal(f.creates[0].title,"Mesh Harness · Super Agent");
  assert.equal((await f.agent.describe()).routing_count,5);
  await f.agent.send("start");
  const baseline = f.sends[0].message;
  assert.match(baseline,/<routing_ledger mode="baseline"/);
  assert.doesNotMatch(baseline,/private-title|codex:secret|archived-name|super-1/);
  const rows = baseline.split(/<routing_ledger[^>]*>\n/)[1].split("\n</routing_ledger>")[0].split("\n");
  assert.equal(rows.length,5);
  for (const row of rows) assert.ok(Buffer.byteLength(row)<=100);
  assert.deepEqual(rows.filter(line=>line.includes("awaiting_approval")).map(line=>line.includes("deepseek:work")),[true]);
  f.threads.reverse();
  const reopened = createSuperAgent({bridge:f.bridge,configPath:f.configPath});
  await reopened.send("unchanged");
  assert.equal(f.sends.at(-1).message,"unchanged");
  f.threads.push({harness:"codex",thread_id:"next",title:"later"});
  await reopened.send("changed");
  assert.match(f.sends.at(-1).message,/^changed\n\n<routing_ledger_delta[^>]*>[\s\S]*codex:next/);
  assert.doesNotMatch(f.sends.at(-1).message,/workbuddy:work/);
  await reopened.configure({privateSessions:["codex:secret","codex:next"]});
  await reopened.send("removed");
  assert.match(f.sends.at(-1).message,/<routing_ledger_delta[^>]*>\n- [0-9a-f]+\n/);
  assert.doesNotMatch(f.sends.at(-1).message,/later|codex:next/);
  assert.throws(()=>reopened.assertPublicThread("codex","next"),{status:403});
  assert.throws(()=>reopened.assertPublicThread("codex",cfg.threadId),{status:403});
});

test("rollover commits only an acknowledged first frame, bounded tail and frozen baseline; failure preserves original binding",async t => {
  const f = await fixture(t);
  await f.agent.configure({enabled:true});
  await f.agent.send("hello");
  const original = f.agent.getConfig();
  const create = f.bridge.createThread;
  f.bridge.createThread = async () => ({status:"delivery_uncertain",thread_id:"orphan",native_turn_id:"native-x"});
  await assert.rejects(f.agent.rollover(),/首帧/);
  assert.deepEqual(f.agent.getConfig(),original);
  assert.throws(()=>f.agent.assertPublicThread("codex","orphan"),{status:403});
  f.bridge.createThread = async () => ({status:"created",thread_id:"empty"});
  await assert.rejects(f.agent.rollover(),/首帧/);
  f.bridge.createThread = create;
  f.history.push({role:"user", text:"<routing_ledger mode=\"baseline\">DO_NOT_COPY</routing_ledger>"},
    {role:"assistant", text:"长".repeat(10000)+"LAST_ANSWER"});
  const next = await f.agent.rollover();
  assert.notEqual(next.threadId,original.threadId);
  assert.equal(next.compressEpoch,original.compressEpoch+1);
  assert.ok(next.lastInjectedLedgerVersion>0);
  const first = f.creates.at(-1).message;
  assert.match(first,/<routing_ledger mode="baseline"/);
  assert.match(first,/LAST_ANSWER/);
  assert.doesNotMatch(first,/DO_NOT_COPY/);
  assert.ok(first.split("<recent_dialogue>\n")[1].split("\n</recent_dialogue>")[0].length<=8000);
  assert.throws(()=>f.agent.assertPublicThread("codex",original.threadId),{status:403});
  await f.agent.send("continue");
  assert.equal(f.sends.at(-1).message,"continue");
  await f.agent.configure({harnessId:"deepseek"});
  assert.equal(f.agent.getConfig().threadId,null);
  assert.equal(f.agent.getConfig().lastInjectedLedgerVersion,0);
  await f.agent.send("dsh");
  assert.equal(f.sends.at(-1).harness,"deepseek");
  assert.match(f.sends.at(-1).message,/<routing_ledger mode="baseline"/);
  assert.equal((await f.agent.configure({threadId:null})).lastInjectedLedgerVersion,0);
});

test("a late remote turn cannot borrow authority from the next owner send or after restart",async t => {
  const f = await fixture(t);
  const cfg = await f.agent.configure({enabled:true});
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  f.bridge.sendMessage = async req => {
    started.resolve();
    assert.equal(req.mode,"task");
    return held.promise;
  };
  const abort = new AbortController();
  const pending = f.agent.send("remote", {origin:"remote", auto_connect:false, signal:abort.signal, idempotencyKey:"incoming-1"});
  await started.promise;
  assert.ok(f.agent.matches({harness:"codex",thread_id:cfg.threadId}));
  assert.equal(f.agent.matches({harness:"codex",thread_id:"other"}),false);
  assert.equal(f.agent.activeContext().auto_connect,false);
  assert.equal(f.agent.activeContext(),f.agent.activeContext());
  abort.abort();
  assert.equal(f.agent.activeContext(),null);
  held.resolve({status:"delivery_uncertain",thread_id:cfg.threadId});
  await assert.rejects(pending,/delivery_uncertain/);
  assert.equal(f.agent.getConfig().lastInjectedLedgerVersion,0);
  const reopened = createSuperAgent({bridge:f.bridge,configPath:f.configPath});
  await assert.rejects(reopened.send("owner"),/尚未确认/);
  assert.equal(reopened.activeContext(),null);
  f.receipts.set("incoming-1",{status:"aborted",thread_id:cfg.threadId});
  f.bridge.sendMessage = async () => {
    assert.equal(reopened.activeContext().origin,"owner");
    return {status:"completed",reply:"ready"};
  };
  assert.equal((await reopened.send("owner")).reply,"ready");
});

test("Antigravity shared-process actions are interpreted only in complete dedicated replies and use the live restricted scope",async t => {
  const calls = [];
  let agent;
  const run = async (scope,args) => {
    calls.push({scope,args,context:agent.activeContext()});
    throw Object.assign(Error("自动建连已关闭"),{status:403});
  };
  const f = await fixture(t,{},run);
  agent = f.agent;
  await agent.configure({enabled:true,harnessId:"antigravity",threadId:"dedicated"});
  const body = JSON.stringify({manage_network:{action:"respond_connection",source_thread:"other"}});
  const answers = [body,"请主人确认", "这里有示例 "+body];
  f.bridge.sendMessage = async req => {
    f.sends.push(req);
    const result = {status:"completed",thread_id:req.thread,reply:answers.shift()};
    f.receipts.set(req.idempotencyKey,result);
    return result;
  };
  const ctx = {origin:"remote",auto_connect:false,channel_id:"ch_test",idempotencyKey:"attempt"};
  assert.equal((await agent.send(body,ctx)).reply,"请主人确认");
  assert.deepEqual(calls[0].scope,{harness:"antigravity",thread_id:"dedicated"});
  assert.equal(calls[0].context.auto_connect,false);
  assert.ok(f.sends.every(x=>x.thread==="dedicated"));
  assert.match(f.sends[1].message,/403/);
  assert.equal(agent.activeContext(),null);
  assert.equal((await agent.send(body,ctx)).reply,"请主人确认");
  assert.equal(f.sends.length,2);
  await agent.send("normal reply");
  assert.equal(calls.length,1);
  assert.deepEqual(JSON.parse(await readFile(f.configPath,"utf8"))._inFlight,null);
});
test("disabling or revoking privacy during inference immediately invalidates the active tool scope",async t => {
  const f = await fixture(t);
  await f.agent.configure({enabled:true,threadId:"dedicated"});
  const started = Promise.withResolvers(), held = Promise.withResolvers();
  f.bridge.sendMessage = async () => {started.resolve(); return held.promise;};
  const running = f.agent.send("remote",{origin:"remote",auto_connect:true});
  await started.promise;
  assert.ok(f.agent.activeContext());
  await f.agent.configure({privateSessions:["codex:work"],enabled:false});
  assert.equal(f.agent.activeContext(),null);
  assert.equal(f.agent.matches({harness:"codex",thread_id:"dedicated"}),false);
  assert.throws(()=>f.agent.assertPublicThread("codex","work"),{status:403});
  held.resolve({status:"completed",reply:"ok"});
  await assert.rejects(running,{status:403});
  assert.equal(f.agent.getConfig().enabled,false);
});

test("all directory pages are read; withdrawn routes disappear from the new window's recent dialogue",async t => {
  const f = await fixture(t);
  const pages = [[{harness:"codex",thread_id:"private-id",title:"Former Public Name"}],
    [{harness:"antigravity",thread_id:"public-id",title:"New Public Name"},
      {harness:"codex",thread_id:"internal",title:"Internal Helper",internal:true},
      {harness:"codex",thread_id:"brain",title:"Front Desk"},
      {harness:"codex",thread_id:"archive",title:"Archived Work",archived:true},
      {harness:"antigravity",thread_id:"other-brain",title:"Mesh Harness · Super Agent"}]];
  f.bridge.listThreads = async ({offset}) => ({threads:pages[offset],next_offset:offset === 0 ? 1 : null});
  await f.agent.configure({enabled:true,threadId:"brain",privateSessions:["codex:private-id"]});
  assert.deepEqual(await f.agent.listPublicThreads(),[pages[1][0]]);
  assert.equal((await f.agent.describe()).routing_count,1);
  f.history.push({role:"user",text:"where should I route my request?"},
    {role:"assistant",text:"Try Former Public Name"},
    {role:"assistant",text:"The ID is private-id"},
    {role:"user",text:'manage_network 工具结果（按本轮权限继续，完成后用普通文字答复）：{"public_threads":["older title"]}'});
  await f.agent.rollover();
  const prompt = f.creates.at(-1).message;
  assert.match(prompt,/New Public Name/);
  assert.match(prompt,/where should I route/);
  assert.doesNotMatch(prompt,/Former Public Name|private-id|older title/);
});

test("first-send rejection preserves the existing binding, epoch and empty watermark",async t => {
  const f = await fixture(t,{sendMessage:async () => ({status:"failed",error:"native reject"})});
  const before = await f.agent.configure({enabled:true,threadId:"existing"});
  await assert.rejects(f.agent.send("first"),/native reject/);
  assert.deepEqual(f.agent.getConfig(),before);
  f.bridge.sendMessage = async req => {
    assert.match(req.message,/<routing_ledger mode="baseline"/);
    return {status:"completed",reply:"ok"};
  };
  assert.equal((await f.agent.send("second")).reply,"ok");
});
