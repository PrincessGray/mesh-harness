import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,appendFile,readFile,rm} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import path from "node:path";
import os from "node:os";
import {createAgentHub} from "../src/core/router.mjs";
import {ledgerPath,openLedger} from "../src/core/adapters/deepseek-ledger.mjs";
import {setTimeout as delay} from "node:timers/promises";
import {createLivePump,nativeReceipt} from "../src/core/adapters/deepseek-live.mjs";
import {connectMesh} from "../src/core/adapters/deepseek-mcp-client.mjs";
import {nativeTools} from "../src/core/adapters/deepseek-plugin.mjs";
import {TOOLS} from "../src/mesh-tool-definitions.mjs";

const input=id=>({type:"user/message",data:{source:{kind:"user",rpcId:id}}});
const begin=turn=>({type:"turn/start",data:{turn}});
const end=(turn,kind="completed")=>({type:"turn/end",data:{turn,reason:{kind}}});
const output=text=>({type:"assistant/message",data:{message:{content:[{type:"text",text}]}}});
async function fixture(t, overrides = {}){
  const root=await mkdtemp(path.join(os.tmpdir(),"mesh-live-preset-"));
  const dshHome=path.join(root,"dsh"),codexHome=path.join(root,"codex"),brainDir=path.join(root,"agy","brain");
  const id="session-"+randomUUID(),cx=randomUUID();
  async function put(file,data){await mkdir(path.dirname(file),{recursive:true});await writeFile(file,data);}
  const file=path.join(dshHome,"sessions","work",id,"session.v4.jsonl");
  const header={type:"session",id,cwd:root,agentPreset:"cordis"};
  await put(file,JSON.stringify(header)+"\n");
  await put(path.join(dshHome,"storages","session_projcache","sessions",id+".json"),JSON.stringify({record:{rows:{title:{val:"团队讨论"}}}}));
  await put(path.join(codexHome,"session_index.jsonl"),JSON.stringify({id:cx,thread_name:"source"})+"\n");
  await put(path.join(codexHome,"sessions",cx+".jsonl"),"");
  const log=[],prompts=[],returns=[];let busy=false;
  const ctx={workspaceRegistry:{archivedSessionIds:[]},sessionQuery:{async inspectSession(target,select){assert.equal(target,id);return select({log});}},
    sessionController:{async state(){return {running:busy,pendingInput:[]};},async prompt(req){
      assert.equal(req.sessionId,id);assert.equal(req.mode,"queue");prompts.push(req);log.push(begin(1),input(req.requestId));return {accepted:true};}}};
  const opts={codexHome,dshHome,brainDir,pollMs:5,deepseekRunner:async()=>{throw Error("headless must never adopt this preset");},
    queueRunner:async req=>{returns.push(req);return {exitCode:0};},branchRunner:async()=>"side answer",...overrides};
  const hub=createAgentHub(opts),pumps=new Set();
  function plugin(){const pump=createLivePump(ctx,opts);pumps.add(pump);return pump;}
  async function unmount(p){pumps.delete(p);await p.close();}
  t.after(async()=>{for(const p of pumps)await p.close();hub.close();await rm(root,{recursive:true,force:true,maxRetries:8});});
  const args={source_harness:"codex",source_thread:cx,harness:"deepseek",thread:id,message:"preset job",mode:"task"};
  return {root,dshHome,codexHome,brainDir,id,file,log,prompts,returns,ctx,hub,opts,plugin,unmount,args,setBusy:v=>{busy=v;}};
}

function doubaoFixture() {
  const history = new Map();
  const reply = "研究结果\n第二段\n".repeat(1024);
  return {reply, run:async (args,input) => {
    if(args[0]==="--list") return {is_error:false,result:{has_more:false,sessions:[...history.keys()].map(session_id=>({session_id}))}};
    if(args[0]==="--export") return history.get(args[1]);
    const id = String(1000+history.size);
    history.set(id,[{query:input,response:reply}]);
    return {is_error:false,session_id:id,message_id:"native-"+id};
  }};
}

test("a DSH preset delegates creation and receives the full answer with the new ID exactly once after reopening the ledger",async t=>{
  const cli=doubaoFixture(), f=await fixture(t,{doubaoRunner:cli.run,doubaoCli:""});
  const tool=nativeTools((name,args)=>{assert.equal(name,"create_thread");return f.hub.createThread(args);})
    .find(x=>x.name==="create_thread");
  assert.equal(tool.parameters.properties.source_harness,undefined);
  assert.equal(tool.parameters.properties.source_thread,undefined);
  const start=await tool.execute({harness:"doubao",message:"调研",source_thread:"untrusted",source_harness:"codex"},
    {agent:{session:{id:f.id}}});
  assert.equal(start.return_status,null);
  assert.equal(start.source.harness,"deepseek");
  assert.equal(start.source.thread,f.id);
  const reopened=createAgentHub(f.opts);
  try{
    const plugin=f.plugin();
    for(let i=0;i<200&&!f.prompts.length;i++){
      await reopened.pumpReturns(); await plugin.tick(); if(!f.prompts.length)await delay(10);
    }
    assert.equal(f.prompts.length,1);
    const done=reopened.getTurnStatus({harness:"doubao",turnId:start.turn_id});
    assert.equal(done.status,"completed");
    assert.ok(done.return_turn_id);
    const msg=f.prompts[0];
    assert.equal(msg.sessionId,f.id);
    assert.equal(msg.requestId,done.return_turn_id);
    assert.ok(msg.content[0].text.endsWith("【跨端回复 "+start.turn_id+"】\n新会话 thread_id："+done.thread_id+"\n"+cli.reply));
    await Promise.all([f.hub.pumpReturns(),reopened.pumpReturns()]);
    await plugin.tick();
    assert.equal(f.prompts.length,1);
    assert.equal(reopened.getTurnStatus({harness:"deepseek",turnId:done.return_turn_id}).return_status,"blocked");
  }finally{reopened.close();}
});

test("opt-out, synchronous and anonymous creations remain quiet and a partial source is rejected",async t=>{
  const cli=doubaoFixture(), f=await fixture(t,{doubaoRunner:cli.run,doubaoCli:""});
  const base={harness:"doubao",message:"test"}, source={source_harness:"deepseek",source_thread:f.id};
  await assert.rejects(f.hub.createThread({...base,source_thread:f.id}),/来源/);
  await assert.rejects(f.hub.createThread({...base,wake_on_return:"false"}),/布尔值/);
  for(const args of [base,{...base,...source,wake_on_return:false},{...base,...source,wait:true,wake_on_return:true}]){
    const turn=await f.hub.createThread(args);
    assert.equal(turn.return_status,"blocked");
    for(let i=0;i<100 && f.hub.getTurnStatus({harness:"doubao",turnId:turn.turn_id}).status!=="completed";i++)await delay(10);
    const done=f.hub.getTurnStatus({harness:"doubao",turnId:turn.turn_id});
    assert.equal(done.status,"completed");
    assert.equal(done.source?.thread,args.source_thread);
  }
  await f.hub.pumpReturns();await f.plugin().tick();
  assert.equal(f.prompts.length,0);
});

test("cordis uses its original session, persists across re-mount, and returns exactly once to the source",async t=>{
  const f=await fixture(t);
  const a=await f.hub.sendMessage({...f.args,idempotencyKey:"test"});
  assert.equal(a.waiting_for,"dsh_plugin");assert.equal(a.transport,"dsh_plugin");
  let p=f.plugin();f.setBusy(true);await p.tick();assert.equal(f.prompts.length,0);
  f.setBusy(false);await p.tick();assert.equal(f.prompts[0].requestId,a.turn_id);
  const dup=await f.hub.sendMessage({...f.args,idempotencyKey:"test"});assert.equal(dup.turn_id,a.turn_id);
  const b=await f.hub.sendMessage({...f.args,mode:"handoff",wake:true,message:"second"});await p.tick();
  assert.equal(f.prompts.length,1);assert.equal(f.hub.getTurnStatus({turnId:b.turn_id}).status,"queued");
  await f.unmount(p);p=f.plugin();
  f.log.push(output("working"),{type:"tool/result",data:{}},output("only this receipt"),end(1),begin(2),input("other"),output("unrelated"),end(2));
  await p.tick();const r=f.hub.getTurnStatus({turnId:a.turn_id});
  assert.equal(r.reply,"only this receipt");assert.equal(r.status,"completed");assert.equal(f.prompts.length,1);
  await f.hub.pumpReturns();await f.hub.pumpReturns();assert.equal(f.returns.length,1);assert.match(f.returns[0].message,/only this receipt/);
  assert(!f.returns[0].message.includes("unrelated"));
});

test("archive between enqueue and admission prevents delivery; busy chat still uses the isolated branch",async t=>{
  const f=await fixture(t),p=f.plugin();
  const busy=JSON.stringify(begin(3))+"\n";await appendFile(f.file,busy);
  const chat=await f.hub.sendMessage({...f.args,mode:"chat",wait:true});
  assert.equal(chat.answered_by,"ephemeral_branch");assert.equal(chat.reply,"side answer");
  const task=await f.hub.sendMessage(f.args);f.ctx.workspaceRegistry.archivedSessionIds.push(f.id);
  await p.tick();assert.equal(f.prompts.length,0);assert.equal(f.hub.getTurnStatus({turnId:task.turn_id}).status,"failed");
});

test("native receipt fails closed for combined input, errors, and inherited request IDs",()=>{
  for(const users of [[input("id"),input("other")],[input("other"),input("id")]]){
    assert.match(nativeReceipt({log:[begin(3),...users,output("both"),end(3)]},"id").error,/合并/);
  }
  assert.match(nativeReceipt({log:[begin(1),input("id"),output("partial"),end(1,"aborted")]},"id").error,/aborted/);
  const log=[begin(1),input("id"),output("copied"),end(1)].map((e,seq)=>({...e,seq}));
  assert.deepEqual(nativeReceipt({log,inheritedEventCount:4},"id"),{accepted:false});
});

test("DSH exposes the shared MCP tools, binds the caller, and uses the real stdio server in an isolated home",async t=>{
  const f=await fixture(t);
  const env={...process.env,CODEX_HOME:f.codexHome,DSH_HOME:f.dshHome,AGY_BRAIN_DIR:f.brainDir,CODEX_BRIDGE_NO_REMOTE:"1",AGENT_MESH_NO_REMOTE:"1"};
  const client=connectMesh({env});try{
  const tools=nativeTools(client.call);
  const captured = [];
  const directoryTools = nativeTools((name,args)=>{captured.push(args);return {};});
  for (const name of ["list_channels","list_threads"]) {
    const tool = directoryTools.find(item=>item.name === name);
    assert.equal(tool.parameters.properties.source_thread,undefined);
    await tool.execute({source_harness:"codex",source_thread:"another"},{agent:{session:{id:f.id}}});
    assert.deepEqual(captured.at(-1),{source_harness:"deepseek",source_thread:f.id});
  }
  const nativeNames=tools.map(tool=>tool.name);
  assert.ok(!nativeNames.includes("send_message"),"leave the built-in DSH subagent tool name available");
  assert.deepEqual(nativeNames,TOOLS.map(tool=>tool.name==="send_message"?"mesh_send_message":tool.name));
  const call=(name,args)=>tools.find(t=>t.name===name).execute(args,{agent:{session:{id:f.id}}});
  assert.equal((await call("list_threads",{harness:"deepseek"})).total,1);
  assert.equal((await call("read_thread",{harness:"deepseek",thread:f.id})).title,"团队讨论");
  const ag=randomUUID(),dir=path.join(f.brainDir,ag,".system_generated","logs");
  await mkdir(dir,{recursive:true});await writeFile(path.join(dir,"transcript.jsonl"),"");
  const annotations=path.join(path.dirname(f.brainDir),"annotations");await mkdir(annotations,{recursive:true});
  await writeFile(path.join(annotations,ag+".pbtxt"),'title:"other side"');
  const target={harness:"antigravity",thread:"other side",message:"from this preset",mode:"task",wait:false,
    source_harness:"codex",source_thread:"untrusted"};
  const turn=await call("mesh_send_message",target);
  const status=await call("get_turn_status",{turn_id:turn.turn_id});
  assert.equal(status.source_title,"团队讨论");assert.equal(status.target_title,"other side");
  const packet=await call("create_handoff",{title:"handoff",to_harness:"antigravity",target_thread:"other side",dispatch:false});
  assert.ok(packet.handoff_id);assert.match(await readFile(packet.file_path,"utf8"),/deepseek.*团队讨论/);
  }finally{await client.close();}
});

test("a preset task queued by an earlier bridge is adopted without running headless",async t=>{
  const f=await fixture(t),task=await f.hub.sendMessage(f.args);
  const db=openLedger(ledgerPath({codexHome:f.codexHome}));
  try{
    db.prepare("DELETE FROM live_deliveries WHERE id=?").run(task.turn_id);
    db.prepare("UPDATE turns SET status='queued' WHERE id=?").run(task.turn_id);
  }finally{db.close();}
  await f.hub.pumpReturns();
  for(let i=0;i<100 && !f.hub.getTurnStatus({turnId:task.turn_id}).transport;i++)await delay(10);
  assert.equal(f.hub.getTurnStatus({turnId:task.turn_id}).transport,"dsh_plugin");
  const p=f.plugin();await p.tick();assert.equal(f.prompts[0].requestId,task.turn_id);
});
