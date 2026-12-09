import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {DatabaseSync} from "node:sqlite";
import {forDisplay} from "../src/core/addresses.mjs";
import {createAgentHub} from "../src/core/router.mjs";
import {createAntigravityAdapter} from "../src/core/adapters/antigravity.mjs";
const a="11111111-1111-4111-8111-111111111111", c="22222222-2222-4222-8222-222222222222";
async function setup(t, branchRunner=async()=>"只读回复") {
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"mesh-route-test-")),brainDir=path.join(root,"brain"),codexHome=path.join(root,"codex");
 const file=path.join(brainDir,a,".system_generated","logs","transcript.jsonl");
 await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,"");
 await fs.mkdir(path.join(codexHome,"sessions"),{recursive:true});await fs.writeFile(path.join(codexHome,"session_index.jsonl"),JSON.stringify({id:c,thread_name:"fixture"})+"\n");
 const rollout=path.join(codexHome,"sessions",c+".jsonl");await fs.writeFile(rollout,"");
 const annotations=path.join(root,"annotations");
 await fs.mkdir(annotations);await fs.writeFile(path.join(annotations,a+".pbtxt"),'title:"平台设计"');
 const wires=[];
 const options={defaultWorkspace:path.join(root,"fallback"),codexHome,brainDir,dshHome:path.join(root,"dsh"),branchRunner,pollMs:10,queueRunner:async req=>{wires.push(req);return {exitCode:0};}};
 const set=new Set();
 function hub(overrides = {}){const h=createAgentHub({...options,...overrides, workbuddyHome:root, doubaoUserData:"", workbuddyExecutable:"", doubaoCli:"",doubaoExecutable:""});set.add(h);return h;}
 function worker(){const p=createAntigravityAdapter(options);set.add(p);return p;}
 async function emit(type,content,extra={}){await fs.appendFile(file,JSON.stringify({type,content,status:"DONE",...extra})+"\n");}
 const inbox=(thread,wire)=>emit("SYSTEM_MESSAGE","<SYSTEM_MESSAGE>\n[Message] timestamp=now sender=system priority=HIGH content="+wire+"\n</SYSTEM_MESSAGE>");
 t.after(async()=>{for(const s of set)s.close();await fs.rm(root,{force:true,recursive:true});});
 return {hub,worker,wires,emit,inbox,rollout,root,annotations,brainDir,codexHome};
}
test("antigravity createThread queues through desktop sidecar and returns the new thread_id",async t=>{
  const f=await setup(t),h=f.hub(),p=f.worker();
  const createdId="99999999-9999-4999-8999-999999999999";
  let seen=null;
  await p.pump(f.inbox); // heartbeat online
  const pending=h.createThread({harness:"antigravity",cwd:f.root,title:"新调研",model:"flash",message:"开始排查"});
  await new Promise(r=>setTimeout(r,30));
  await p.pump(f.inbox,async req=>{seen=req;return createdId;});
  const res=await pending;
  assert.equal(res.harness,"antigravity");
  assert.equal(res.thread_id,createdId);
  assert.equal(res.title,"新调研");
  assert.deepEqual(seen,{cwd:f.root,title:"新调研",model:"flash",prompt:"开始排查"});
});
test("a tracked Antigravity creation returns its first native response without sending its prompt twice",async t=>{
  const f=await setup(t), h=f.hub(), p=f.worker();
  const id="99999999-9999-4999-8999-999999999999", title="新建", message="原始提问";
  await p.pump(f.inbox);
  const pending=h.createThread({harness:"antigravity",source_harness:"codex",source_thread:c,title,message});
  const dir=path.join(f.brainDir,id,".system_generated","logs");
  await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(f.annotations,id+".pbtxt"),'title:"新建"');
  let prompts=0;
  const create=async req=>{
    assert.equal(req.prompt,"来源：codex / fixture\n\n"+message);prompts++;
    await fs.writeFile(path.join(dir,"transcript.jsonl"),[
      JSON.stringify({type:"USER_INPUT",content:req.prompt}),JSON.stringify({type:"PLANNER_RESPONSE",content:"最终回复",status:"DONE"})
    ].join("\n")+"\n");
    return id;
  };
  for(let i=0;i<100 && !prompts;i++){await p.pump(()=>assert.fail("first prompt sent twice"),create);if(!prompts)await new Promise(r=>setTimeout(r,5));}
  const turn=await pending;
  assert.equal(turn.return_status,null);
  await h.pumpReturns();await h.pumpReturns();
  assert.equal(prompts,1);assert.equal(f.wires.length,1);
  assert.ok(f.wires[0].message.includes("【跨端回复 "+turn.turn_id+"】\n新会话 thread_id："+id+"\n最终回复"));
});
test("external chat waits for Antigravity's final reply after delivery", async t => {
  const f = await setup(t), hub = f.hub(), worker = f.worker();
  await worker.pump(f.inbox); // Online sidecar before the blocking request.
  const waiting = hub.sendMessage({
    harness: "antigravity", thread: a, external_source: "codex-host/group/test",
    mode: "chat", wait: true, message: "@所有人 回复收到", timeoutSec: 5,
  });
  // Advance the sidecar independently of the waiting caller.
  let delivered = false;
  const deadline = Date.now() + 3000;
  while (!delivered && Date.now() < deadline) {
    await worker.pump(async (thread, wire) => {
      await f.inbox(thread, wire);
      delivered = true;
    });
    if (!delivered) await new Promise(resolve => setTimeout(resolve, 10));
  }
  const [afterDelivery] = worker.getTurnStatus({}).turns;
  await f.emit("PLANNER_RESPONSE", "处理中", {status:"RUNNING"});
  await worker.pump(f.inbox);
  const [afterProgress] = worker.getTurnStatus({}).turns;
  await f.emit("PLANNER_RESPONSE", "收到");
  await worker.pump(f.inbox);
  const result = await waiting;
  assert.ok(delivered);
  assert.equal(result.reply, "收到");
  assert.equal(result.status, "completed");
  assert.equal(result.turn_id, afterDelivery.turn_id);
  assert.equal(afterDelivery.status, "running");
  assert.equal(afterProgress.status, "running");
  assert.equal(afterDelivery.reply, "");
  assert.equal(result.return_status, "blocked");
});

test("native receipt survives restart, returns once to the exact source, and excludes unrelated planner steps",async t=>{

 const f=await setup(t);let h=f.hub();const args={harness:"antigravity",thread:a,message:"fixture?",source_harness:"codex",source_thread:c,mode:"chat",wait:false,idempotencyKey:"probe"};
 const first=await h.sendMessage(args);assert.equal(first.status,"queued");h.close();
 h=f.hub();assert.equal((await h.sendMessage(args)).turn_id,first.turn_id);
 await assert.rejects(h.sendMessage({...args,message:"different"}),/幂等/);
 const p=f.worker();await p.pump(f.inbox);await f.emit("PLANNER_RESPONSE","中间进度",{status:"RUNNING"});
 await p.pump(f.inbox);await h.pumpReturns();assert.equal(f.wires.length,0);
 await f.emit("PLANNER_RESPONSE","native answer");
 await p.pump(f.inbox);await Promise.all([h.pumpReturns(),f.hub().pumpReturns()]);
 assert.equal(f.wires.length,1);assert.equal(f.wires[0].threadId,c);assert.match(f.wires[0].message,/native answer/);
 const result=h.getTurnStatus({turnId:first.turn_id});assert.equal(result.reply,"native answer");assert.ok(result.return_turn_id);
 for(const event of [{type:"response_item",payload:{type:"message",role:"user",content:[{text:f.wires[0].message}]}},{type:"event_msg",payload:{type:"task_complete",last_agent_message:"received"}}])await fs.appendFile(f.rollout,JSON.stringify(event)+"\n");
 assert.equal(h.getTurnStatus({turnId:first.turn_id}).return_status,"completed");
 const list=await h.listThreads({limit:1,offset:1});assert.equal(list.total,2);assert.equal(list.threads.length,1);
 assert.equal((await h.readThread({harness:"antigravity",thread:a,query:"native answer"})).messages.length,1);
});
test("Codex final routes to Antigravity and an interrupted exchange never borrows the next answer",async t=>{
 const f=await setup(t),h=f.hub(),p=f.worker();
 const turn=await h.sendMessage({harness:"codex",thread:c,message:"test",source_harness:"antigravity",source_thread:a});
 for(const row of [{type:"response_item",payload:{type:"message",role:"user",content:[{text:f.wires[0].message}]}},{type:"event_msg",payload:{type:"task_complete",last_agent_message:"answer"}}]){
   await fs.appendFile(f.rollout,JSON.stringify(row)+"\n");
 }
 await h.pumpReturns();
 const id=h.getTurnStatus({turnId:turn.turn_id}).return_turn_id;assert.ok(id);
 await p.pump(f.inbox);
 const receipt=p.getTurnStatus({turnId:id});
 assert.equal(receipt.route.return_of,turn.turn_id);assert.equal(receipt.status,"completed");assert.equal(receipt.reply,"已送达");
 const req=await h.sendMessage({harness:"antigravity",thread:a,message:"need reply",source_harness:"codex",source_thread:c});
 await p.pump(f.inbox);await f.emit("USER_INPUT","插话");await f.emit("PLANNER_RESPONSE","wrong");
 await p.pump(f.inbox);assert.equal(p.getTurnStatus({turnId:req.turn_id}).status,"ambiguous");assert.equal(f.wires.length,1);
});

test("catalog uses native titles and filters all archive signals before matching or paging",async t=>{
 const f=await setup(t),h=f.hub();
 const ids=Array.from({length:8},(_,i)=>"00000000-0000-4000-8000-00000000000"+i);
 const db=new DatabaseSync(path.join(f.root,"conversation_summaries.db"));
 db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,raw_summary BLOB);CREATE TABLE conversations_fts(conversation_id TEXT,archived TEXT)");
 const insert=db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?)");
 for(const [i,title] of ["平台设计","平台设计","平台设计","同名","同名","","原生标题"].entries())insert.run(ids[i],title,i===1?Buffer.from([122,2,32,1]):null);
 db.prepare("INSERT INTO conversations_fts VALUES(?,?)").run(ids[0],"1");db.close();
 await fs.writeFile(path.join(f.annotations,ids[2]+".pbtxt"),'title:"平台设计" archived:true');
 const results=await h.listThreads({harness:"antigravity",query:"平台设计",include_internal:true});
 assert.deepEqual(results.threads.map(x=>x.thread_id),[a]);
 assert(!JSON.stringify(forDisplay(results)).includes(a));
 const p=f.worker();
 for(const id of ids.slice(0,3))await assert.rejects(p.resolveThread(id),{code:"THREAD_UNAVAILABLE"});
 assert.equal((await p.resolveThread("平台设计")).thread_id,a);
 assert.equal((await p.resolveThread("原生标题")).thread_id,ids[6]);
 await assert.rejects(p.resolveThread("平台"),{code:"THREAD_UNAVAILABLE"});
 const dup=await p.listThreads({query:"同名",limit:1});
 assert.equal(forDisplay(dup).threads[0].needs_id,true);
 assert.ok(forDisplay(dup).threads[0].thread_id);
 await assert.rejects(p.resolveThread("同名"),e=>e.message.includes(ids[3])&&e.message.includes(ids[4]));
 assert.equal((await p.resolveThread(ids[5])).label,"未命名会话 · "+ids[5]);
 const archived=path.join(f.codexHome,"archived_sessions");await fs.mkdir(archived);
 await fs.writeFile(path.join(archived,ids[7]+".jsonl"),"");
 await fs.appendFile(path.join(f.codexHome,"session_index.jsonl"),JSON.stringify({id:ids[7],thread_name:"fixture"})+"\n");
 assert.equal((await h.listThreads({harness:"codex",query:"fixture",include_internal:true})).total,1);
 await assert.rejects(h.readThread({harness:"codex",thread:ids[7]}),{code:"THREAD_UNAVAILABLE"});
 await assert.rejects(h.readThread({harness:"codex",thread:ids[6]}),{code:"THREAD_UNAVAILABLE"});
});

test("all delivery modes and the persisted Markdown header use verified native titles",async t=>{
 const f=await setup(t),h=f.hub(),p=f.worker();
 const target={harness:"antigravity",thread:"平台设计"},source={source_harness:"codex",source_thread:"fixture"};
 await assert.rejects(h.sendMessage({...target,message:"skip"}),/来源/);
 const args={from_harness:"codex",to_harness:"antigravity",source_thread:"fixture",target_thread:"平台设计",title:"验收"};
 await assert.rejects(h.createHandoff({...args,source_thread:"",dispatch:false}),/来源/);
 assert.equal((await h.listHandoffs()).total,0);
 const sent=await h.createHandoff({...args,wake:true});
 const head="来源：codex / fixture";
 assert.ok((await fs.readFile(sent.handoff.file_path,"utf8")).includes(head));
 assert.ok(!sent.handoff.markdown.includes(a)&&!sent.handoff.markdown.includes(c));
 let wire;await p.pump(async(id,msg)=>{assert.equal(id,a);wire=msg;await f.inbox(id,msg);});
 assert.ok(wire.startsWith(head+"\n\n"));
 await f.emit("PLANNER_RESPONSE","确认");await p.pump(f.inbox);
 await fs.appendFile(path.join(f.codexHome,"session_index.jsonl"),JSON.stringify({id:c,thread_name:"新标题"})+"\n");
 await h.pumpReturns();
 assert.equal(f.wires.length,0);
 const follow=await h.sendMessage({reply_to:sent.turn.turn_id,message:"回问",mode:"task",wait:false});
 assert.equal(follow.thread_id,c);assert.equal(follow.route.to.label,"新标题");
 assert.equal(f.wires.length,1);assert.ok(f.wires[0].message.startsWith("来源：antigravity / 平台设计\n"));
 await assert.rejects(h.sendMessage({reply_to:sent.turn.turn_id,harness:"antigravity",message:"x"}),/不符/);
 for(const mode of ["chat","task","cowork"]) {
   const r=await h.sendMessage({...target,...source,source_thread:"新标题",mode,wait:false,message:"m"});
   assert.equal(forDisplay(r).source_title,"新标题");assert.equal(forDisplay(r).target_title,"平台设计");
 }
});

test("archiving before delivery or return never redirects to a same-title replacement",async t=>{
 const f=await setup(t),h=f.hub(),p=f.worker();
 const req={harness:"antigravity",thread:"平台设计",source_harness:"codex",source_thread:"fixture",message:"运行"};
 const r=await h.sendMessage(req);
 const second=await h.sendMessage({...req,message:"排队"});
 await p.pump(f.inbox);await f.emit("PLANNER_RESPONSE","完成");
 const archived=path.join(f.codexHome,"archived_sessions");await fs.mkdir(archived);
 await fs.rename(f.rollout,path.join(archived,c+".jsonl"));
 await fs.appendFile(path.join(f.codexHome,"session_index.jsonl"),JSON.stringify({id:"33333333-3333-4333-8333-333333333333",thread_name:"fixture"})+"\n");
 await fs.writeFile(path.join(f.annotations,a+".pbtxt"),'title:"平台设计" archived:true');
 let sends=0;const deliver=async()=>{sends++;};
 await p.pump(deliver);await p.pump(deliver);
 assert.equal(sends,0);assert.equal(p.getTurnStatus({turnId:second.turn_id}).status,"failed");
 await h.pumpReturns();await h.pumpReturns();assert.equal(f.wires.length,0);
 assert.equal(h.getTurnStatus({turnId:r.turn_id}).return_status,"blocked");
 await assert.rejects(h.sendMessage({reply_to:r.turn_id,message:"?"}),{code:"THREAD_UNAVAILABLE"});
});

for(const host of ["codex","antigravity"]){
 test(host+" busy chat uses one private history branch; tasks and handoffs stay on the original thread",async t=>{
   const calls=[];
   const nativeCutoff={kind:"antigravity_trajectory",step_count:18,last_step_index:17,captured_at:new Date().toISOString()};
   const f=await setup(t,async(host,q,msgs,jobId,parentThreadId,conversationsDir)=>{
     calls.push({host,q,msgs,parentThreadId,conversationsDir});
     return host==="antigravity"?{reply:"answer from snapshot",cutoff:nativeCutoff}:"answer from snapshot";
   });
   const h=f.hub(),p=f.worker(),isCodex=host==="codex";
   const req=isCodex?{harness:host,thread:c,source_harness:"antigravity",source_thread:a}:{harness:host,thread:a,source_harness:"codex",source_thread:c};
   const transcript=isCodex?f.rollout:path.join(f.brainDir,a,".system_generated","logs","transcript.jsonl");
   for(let i=0;i<10;i++){
     if(isCodex)await fs.appendFile(transcript,JSON.stringify({type:"response_item",payload:{type:"message",role:"user",content:[{text:"msg"+i+"x".repeat(2300)}]}})+"\n");
     else await f.emit("USER_INPUT","msg"+i+"x".repeat(2300));
   }
   if(isCodex)await fs.appendFile(transcript,JSON.stringify({type:"event_msg",payload:{type:"task_started",turn_id:"native"}})+"\n");
   else{
     const db=new DatabaseSync(path.join(f.root,"conversation_summaries.db"));
     db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,status TEXT)");
     db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?)").run(a,"平台设计","CASCADE_RUN_STATUS_RUNNING");db.close();
   }
   const before=await fs.readFile(transcript,"utf8");
   const chat={...req,mode:"chat",message:"question",wait:true,idempotencyKey:"same"};
   const [r,again]=await Promise.all([h.sendMessage(chat),f.hub().sendMessage(chat)]);
   assert.equal(r.turn_id,again.turn_id);assert.equal(r.answered_by,"ephemeral_branch");assert.equal(r.status,"completed");
   assert.equal(calls.length,1);assert.equal(calls[0].parentThreadId,isCodex?c:a);
   if(isCodex){
     assert.equal(calls[0].msgs.length,8);assert.ok(calls[0].msgs.every(m=>m.text.length<=2000));
     assert.equal(r.snapshot_cutoff.message_number,10);assert.equal(r.snapshot_cutoff.source_line,10);
   }else{
     assert.deepEqual(calls[0].msgs,[]);assert.equal(calls[0].conversationsDir,path.join(f.root,"conversations"));
     assert.deepEqual(r.snapshot_cutoff,nativeCutoff);
   }
   assert.equal(await fs.readFile(transcript,"utf8"),before);
   assert.equal(f.wires.length,0);await p.pump(async()=>assert.fail("branch hit native inbox"));
   assert.equal(f.hub().getTurnStatus({turnId:r.turn_id}).reply,"answer from snapshot");
   await h.pumpReturns();
   assert.equal(f.wires.length,0);
   await p.pump(async()=>assert.fail("inline wait=true reply should not trigger duplicate async return"));
   for(const mode of ["task","handoff"]){
     const main=await h.sendMessage({...req,message:"change",mode,wake:true});assert.equal(main.answered_by,undefined);assert.equal(main.status,"queued");
   }
   assert.equal(calls.length,1);
 });
 test(host+" failed branch never falls back to main or retries the model with the same key",async t=>{
   let count=0;const f=await setup(t,async()=>{count++;throw Error("provider unavailable");}),h=f.hub();
   const req=host==="codex"?{harness:host,thread:c,source_harness:"antigravity",source_thread:a}:{harness:host,thread:a,source_harness:"codex",source_thread:c};
   await h.sendMessage({...req,message:"main task",mode:"task"});
   const cargs={...req,message:"async question",mode:"chat",wait:false,idempotencyKey:"once"};
   const queued=await h.sendMessage(cargs);assert.equal(queued.answered_by,"ephemeral_branch");
   const failed=await f.hub().sendMessage({...cargs,wait:true});
   assert.equal(failed.status,"failed");assert.match(failed.error,/provider unavailable/);assert.equal(count,1);
   assert.equal(f.wires.length,host==="codex"?1:0);
 });
}

test("legacy archive flags and explicit restored statuses resolve consistently by ID and by title",async t=>{
  const f=await setup(t),h=f.hub();
  const archived="12345678-1234-4123-8123-123456789abc",restored="22345678-1234-4123-8123-123456789abc";
  const codex=new DatabaseSync(path.join(f.codexHome,"state_5.sqlite"));
  codex.exec("CREATE TABLE threads(id TEXT,title TEXT,archived TEXT,archived_at INTEGER)");
  const add=codex.prepare("INSERT INTO threads VALUES(?,?,?,?)");
  add.run(archived,"duplicate","0",17);add.run(restored,"duplicate","false",null);codex.close();
  const ag=new DatabaseSync(path.join(f.root,"conversation_summaries.db"));
  ag.exec("CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,archived TEXT,status TEXT); CREATE TABLE conversations_fts(conversation_id TEXT,archived TEXT)");
  const insert=ag.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?)");
  insert.run(archived,"duplicate","false","IDLE");insert.run(restored,"duplicate","false","UNARCHIVED");
  ag.prepare("INSERT INTO conversations_fts VALUES(?,?)").run(archived,"true");ag.close();
  for(const harness of ["codex","antigravity"]){
    const matches=await h.listThreads({harness,query:"duplicate",include_internal:true});
    assert.deepEqual(matches.threads.map(x=>x.thread_id),[restored]);
    assert.equal((await h.readThread({harness,thread:"duplicate",path_only:true})).thread_id,restored);
    await assert.rejects(h.readThread({harness,thread:archived,path_only:true}),{code:"THREAD_UNAVAILABLE"});
  }
});

async function completeCodexDelivery(f, wire, answer) {
  const events = [
    {type:"response_item", payload:{type:"message", role:"user", content:[{text:wire}]}},
    {type:"event_msg", payload:{type:"task_complete", last_agent_message:answer}},
  ];
  await fs.appendFile(f.rollout, events.map(event => JSON.stringify(event)).join("\n") + "\n");
}

test("wait=true blocks another Hub's pump before the synchronous send returns", async t => {
  const f = await setup(t);
  let start, release;
  const enqueued = new Promise(resolve => { start = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const sender = f.hub({queueRunner:async req => {
    start(req.message);
    await gate;
    return {exitCode:0};
  }});
  const observer = f.hub();
  const work = sender.sendMessage({harness:"codex", thread:c, source_harness:"antigravity",
    source_thread:a, message:"inline only", wait:true});
  try {
    await completeCodexDelivery(f, await enqueued, "exactly one inline result");
    await observer.pumpReturns();
    assert.equal(observer.getTurnStatus({harness:"antigravity"}).turns.length, 0);
  } finally {
    release();
    const result = await work;
    assert.equal(result.reply, "exactly one inline result");
  }
});

test("after a synchronous timeout the caller polls the result; a restarted pump never posts it", async t => {
  const f = await setup(t), sender = f.hub();
  const result = await sender.sendMessage({harness:"codex", thread:c, source_harness:"antigravity",
    source_thread:a, message:"timeout", wait:true, timeoutSec:1});
  assert.equal(result.wait_timed_out, true);
  await completeCodexDelivery(f, f.wires[0].message, "late result");
  const observer = f.hub();
  await observer.pumpReturns();
  const turn = observer.getTurnStatus({turnId:result.turn_id});
  assert.equal(turn.reply, "late result");
  assert.equal(turn.return_status, "blocked");
  assert.equal(observer.getTurnStatus({harness:"antigravity"}).turns.length, 0);
});

test("reply_to links the accepted reply immediately; a rejected reply leaves the original eligible", async t => {
  const f = await setup(t), h = f.hub(), observer = f.hub(), worker = f.worker();
  const req = {harness:"antigravity", thread:a, source_harness:"codex", source_thread:c};
  const original = await h.sendMessage({...req, message:"first"});
  await assert.rejects(h.sendMessage({reply_to:original.turn_id, message:""}), /消息|message/);
  assert.equal(observer.getTurnStatus({turnId:original.turn_id}).return_status, null);
  const reply = await h.sendMessage({reply_to:original.turn_id, message:"explicit answer", wait:false});
  const parent = observer.getTurnStatus({turnId:original.turn_id});
  assert.equal(parent.return_turn_id, reply.turn_id);
  assert.equal(parent.return_status, "blocked");
  await worker.pump(f.inbox);
  await f.emit("PLANNER_RESPONSE", "explicit answer");
  await worker.pump(f.inbox);
  await observer.pumpReturns();
  assert.equal(f.wires.length, 1);
  assert.equal(observer.getTurnStatus({turnId:original.turn_id}).return_turn_id, reply.turn_id);
});

test("a newer direct turn with only route.from suppresses the default return", async t => {
  const f = await setup(t), h = f.hub(), worker = f.worker();
  const original = await h.sendMessage({harness:"codex", thread:c, source_harness:"antigravity",
    source_thread:a, message:"first"});
  const {from, to} = original.route;
  const direct = await worker.send({thread:a, route:{from:to, to:from}, source:null, message:"direct answer"});
  assert.equal(direct.source, null);
  await worker.pump(f.inbox);
  assert.equal(worker.getTurnStatus({turnId:direct.turn_id}).status, "running");
  await f.emit("PLANNER_RESPONSE", "native reply");
  await worker.pump(f.inbox);
  assert.equal(worker.getTurnStatus({turnId:direct.turn_id}).reply, "native reply");
  await completeCodexDelivery(f, f.wires[0].message, "default answer");
  await h.pumpReturns();
  assert.equal(h.getTurnStatus({turnId:original.turn_id}).return_status, "blocked");
  assert.equal(h.getTurnStatus({harness:"antigravity"}).turns.length, 1);
});

test("automatic receipts from one peer do not swallow a second independent result", async t => {
  const f = await setup(t), h = f.hub();
  const req = {harness:"codex", thread:c, source_harness:"antigravity", source_thread:a};
  const first = await h.sendMessage({...req, message:"first"});
  const second = await h.sendMessage({...req, message:"second"});
  await completeCodexDelivery(f, f.wires[0].message, "first result");
  await completeCodexDelivery(f, f.wires[1].message, "second result");
  await h.pumpReturns();
  await h.pumpReturns();
  const receipts = h.getTurnStatus({harness:"antigravity"}).turns;
  assert.deepEqual(receipts.map(item => item.route.return_of).sort(), [first.turn_id, second.turn_id].sort());
});

test("an accepted reply_to suppresses its parent while the reply itself is still waiting", async t => {
  const f = await setup(t), h = f.hub(), observer = f.hub(), worker = f.worker();
  await worker.pump(f.inbox);
  const original = await h.sendMessage({harness:"codex", thread:c, source_harness:"antigravity",
    source_thread:a, message:"ask"});
  const waiting = h.sendMessage({reply_to:original.turn_id, mode:"task", message:"explicit reply", wait:true, timeoutSec:2});
  let linked;
  for (let i = 0; i < 100; i++) {
    linked = observer.getTurnStatus({turnId:original.turn_id}).return_turn_id;
    if (linked) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  try {
    assert.ok(linked, "link must exist before the synchronous reply completes");
    assert.equal(worker.getTurnStatus({turnId:linked}).status, "queued");
    await completeCodexDelivery(f, f.wires[0].message, "same final answer");
    await observer.pumpReturns();
    assert.equal(worker.getTurnStatus({}).turns.length, 1);
  } finally {
    await worker.pump(f.inbox);
    await f.emit("PLANNER_RESPONSE", "received");
    await worker.pump(f.inbox);
    assert.equal((await waiting).reply, "received");
  }
});

test("silent delivery bypasses all five runners and survives restart and idempotent retries", async t => {
  const f = await setup(t);
  function adapter(name) {
    return { name, isAvailable: () => true, resolveThread: async ref => ({thread_id:ref, label:name}),
      listThreads: async () => ({threads:[]}), getTurnStatus: () => ({turns:[]}), pendingReturns: () => [],
      send: () => assert.fail("silent delivery entered " + name), close() {} };
  }
  const options = {deepseekAdapter:adapter("deepseek"), doubaoAdapter:adapter("doubao"), workbuddyAdapter:adapter("workbuddy")};
  const h = f.hub(options), observer = f.hub(options);
  for (const [host, target] of [["codex",c],["antigravity",a],["deepseek","DS"],["workbuddy","WB"],["doubao","DB"]]) {
    const fromCodex = host !== "codex";
    const req = {harness:host, thread:target, source_harness:fromCodex?"codex":"antigravity",
      source_thread:fromCodex?c:a, mode:"chat", wake:false, message:"FYI", idempotencyKey:"FYI-1"};
    const [first, second] = await Promise.all([h.sendMessage(req), observer.sendMessage(req)]);
    assert.equal(first.turn_id, second.turn_id);
    const saved = observer.getTurnStatus({turnId:first.turn_id, harness:host});
    assert.equal(saved.status,"recorded"); assert.equal(saved.woken,false); assert.equal(saved.return_status,"blocked");
    assert.equal(saved.message,"FYI"); assert.equal(saved.mode,"chat"); assert.equal(saved.thread_id,target);
    assert.equal(saved.source.thread,req.source_thread); assert.equal(saved.route.to.thread,target);
    assert.ok(saved.title && saved.started_at && saved.updated_at);
    assert.equal(observer.getTurnStatus({harness:host}).turns.filter(t=>t.turn_id===first.turn_id).length,1);
    await assert.rejects(h.sendMessage({...req, message:"another notification"}),/幂等/);
  }
  h.close(); observer.close();
  const restarted = f.hub(options);
  assert.equal(restarted.getTurnStatus({}).turns.filter(t=>t.status==="recorded").length,5);
  for (const host of ["codex","antigravity"])
    assert.equal((await restarted.listThreads({harness:host})).threads[0].related,true);
  await restarted.pumpReturns();
  assert.equal(f.wires.length,0);
  await f.worker().pump(()=>assert.fail("native inbox woken"));
});

test("wait implies a live handoff unless silence was explicit; invalid requests create no packet", async t => {
  const f = await setup(t);
  const h = f.hub({queueRunner: async req => {
    f.wires.push(req); await completeCodexDelivery(f, req.message, "handoff reviewed"); return {exitCode:0};
  }});
  const args = {from_harness:"antigravity", source_thread:a, to_harness:"codex", target_thread:c, title:"snapshot"};
  await assert.rejects(h.createHandoff({...args,wake:false,wait:true}),/wait=true.*wake=false/);
  assert.equal((await h.listHandoffs()).total,0);
  const silent = await h.createHandoff(args);
  assert.equal(silent.turn.handoff_id,silent.handoff.id);
  assert.equal(silent.turn.status,"recorded"); assert.equal(f.wires.length,0);
  assert.ok((await fs.readFile(silent.handoff.file_path,"utf8")).includes("snapshot"));
  const live = await h.createHandoff({...args,wait:true});
  assert.equal(live.turn.reply,"handoff reviewed"); assert.equal(live.turn.return_status,"blocked");
  assert.equal(f.wires.length,1);
});

test("local cowork notices follow each target's dispatches across retries and restarts", async t => {
  const f = await setup(t);
  let hub = f.hub();
  const args = {harness:"codex", thread:c, source_harness:"antigravity", source_thread:a, mode:"cowork"};
  const numbered = n => ({...args, idempotencyKey:"cadence-" + n, message:"本地协作 " + n});
  const notices = [];
  let first;
  for (let n = 1; n <= 21; n++) {
    if (n === 5) {
      await hub.sendMessage({...args, mode:"task", message:"其他任务"});
      await hub.sendMessage({...args, wake:false, message:"静默"});
      hub.close();
      hub = f.hub();
      assert.equal((await hub.sendMessage(numbered(1))).turn_id, first.turn_id);
      await assert.rejects(hub.sendMessage({...numbered(1), message:"不同的内容"}), /幂等/);
      const other = await hub.sendMessage({harness:"antigravity", thread:a, source_harness:"codex",
        source_thread:c, mode:"cowork", message:"另一个目标的首条"});
      assert.match(other.message, /\[cowork 协作模式\]/);
    }
    const turn = await hub.sendMessage(numbered(n));
    if (n === 1) first = turn;
    const wire = f.wires.at(-1).message;
    assert.ok(wire.endsWith(numbered(n).message));
    if (wire.includes("[cowork 协作模式]")) notices.push(n);
  }
  assert.deepEqual(notices, [1,11,21]);
});

test("async return policy is persisted before completion, including explicit handoff opt-in", async t => {
  const f = await setup(t), h=f.hub(), worker=f.worker();
  const req={harness:"codex",thread:c,source_harness:"antigravity",source_thread:a,wait:false};
  for (const [mode, settings, expectReturn] of [
    ["task",{wake_on_return:false},false], ["cowork",{},false], ["cowork",{wake_on_return:true},true],
    ["handoff",{wake:true},false], ["handoff",{wake:true,wake_on_return:true},true],
  ]) {
    const idempotencyKey=mode+String(expectReturn);
    const sent=await h.sendMessage({...req,mode,...settings,idempotencyKey,message:idempotencyKey});
    assert.equal(h.findInboundTurn("codex",idempotencyKey).turn_id,sent.turn_id);
    assert.equal(sent.return_status==="blocked",!expectReturn);
    if (mode === "cowork") assert.equal(f.wires.at(-1).message.includes("[cowork 协作模式]"), !expectReturn);
    await completeCodexDelivery(f,f.wires.at(-1).message,"done");
    const observer=f.hub(); await observer.pumpReturns();
    const done=observer.getTurnStatus({turnId:sent.turn_id});
    assert.equal(done.reply,"done"); assert.equal(Boolean(done.return_turn_id),expectReturn);
    await worker.pump(f.inbox);
  }
});
