import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,mkdir,writeFile,readFile,appendFile,rm} from "node:fs/promises";
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {EventEmitter} from "node:events";
import {PassThrough} from "node:stream";
import {setTimeout as delay} from "node:timers/promises";
import {zstdCompressSync} from "node:zlib";
import path from "node:path";
import os from "node:os";
import {createAgentHub} from "../src/core/router.mjs";
import {withRuntimeSource,forDisplay} from "../src/core/addresses.mjs";
import {runDeepSeek} from "../src/core/adapters/deepseek-headless.mjs";

const makeId=()=>"session-"+randomUUID();
async function fixture(t,run=async req=>req.prompt){
  const root=await mkdtemp(path.join(os.tmpdir(),"mesh-dsh-test-")),home=path.join(root,"dsh"),codexHome=path.join(root,"codex"),brainDir=path.join(root,"agy","brain");
  const ag=randomUUID(),cx=randomUUID(),a=makeId(),b=makeId();
  async function put(file,content){await mkdir(path.dirname(file),{recursive:true});await writeFile(file,content);}
  const ws=path.join(home,"storages","workspace.json");
  const archive=ids=>put(ws,JSON.stringify({global:{archivedSessionIds:ids},tables:{workspaces:{}}}));
  const event=(type,data)=>({type,time:"2026-11-26T00:00:00Z",data});
  async function session(id,title,internal=false){
    const file=path.join(home,"sessions","workspace",id,"session.v4.jsonl.zstd");
    const records=[{type:"session",id,cwd:root},event("user/message",{source:{kind:"user"},content:[{type:"text",text:"第一条"}]}),
      event("tool/result",{content:"private tool output"}),event("user/message",{source:{kind:"system"},content:"internal input"}),
      event("assistant/message",{message:{content:[{type:"reasoning",text:"private reasoning"},{type:"text",text:"第二条中文"}]}})];
    await put(file,Buffer.concat(records.map(x=>zstdCompressSync(JSON.stringify(x)+"\n"))));
    const record={identity:{cwd:root},rows:{title:{val:title},subagent:{val:internal?{identity:{}}:{}}}};
    await put(path.join(home,"storages","session_projcache","sessions",id+".json"),JSON.stringify({record}));
    return file;
  }
  await session(a,"DSH 工作");await session(b,"DSH 工作");await archive([b]);
  await put(path.join(codexHome,"session_index.jsonl"),JSON.stringify({id:cx,thread_name:"CX"})+"\n");
  await put(path.join(codexHome,"sessions",cx+".jsonl"),"");
  await put(path.join(brainDir,ag,".system_generated/logs/transcript.jsonl"),"");
  await put(path.join(path.dirname(brainDir),"annotations",ag+".pbtxt"),'title:"AG"');
  const deliveries=[],options={dshHome:home,codexHome,brainDir,pollMs:5,deepseekRunner:run,queueRunner:async r=>{deliveries.push(r);return {exitCode:0};}};
  const hubs=[];const hub=(extra={})=>{const h=createAgentHub({...options,workbuddyHome:root,doubaoUserData:"",workbuddyExecutable:"",doubaoCli:"",doubaoExecutable:"",...extra});hubs.push(h);return h;};
  t.after(async()=>{for(const h of hubs)h.close();await rm(root,{recursive:true,force:true,maxRetries:8});});
  return {root,home,a,b,ag,cx,archive,session,hub,deliveries,resources:hubs};
}

test("DSH directory, native IDs, compressed frames, pagination and archive filtering",async t=>{
  const f=await fixture(t),h=f.hub();const internal=makeId();await f.session(internal,"后台",true);
  assert.ok(h.listHarnesses().some(x=>x.harness==="deepseek"));
  assert.equal((await h.listThreads({})).total,3);
  assert.equal((await h.listThreads({harness:"deepseek",include_internal:true})).total,2);
  const listing=await h.listThreads({harness:"dsh"});assert.equal(listing.total,1);assert.equal(forDisplay(listing).threads[0].thread_id,undefined);
  for(const ref of ["DSH 工作",f.a,f.a.slice(8)]){
    const page=await h.readThread({harness:"deepseek",thread:ref,limit:1});
    assert.equal(page.total_messages,2);assert.equal(page.messages[0].text,"第二条中文");assert.equal(page.messages[0].source_line,5);
    assert.equal(page.next_before,2);
    assert.equal((await h.readThread({harness:"deepseek",thread:ref,before:2})).messages[0].text,"第一条");
  }
  assert.equal((await h.readThread({harness:"deepseek",thread:f.a,query:"private"})).matching_messages,0);
  await assert.rejects(h.readThread({harness:"deepseek",thread:f.b}),{code:"THREAD_UNAVAILABLE"});
  await f.archive([]);await assert.rejects(h.readThread({harness:"deepseek",thread:"DSH 工作"}),/重名/);
  assert.equal((await h.listThreads({harness:"deepseek"})).threads[0].needs_id,true);
});

test("Codex to DSH stays in the original workspace, deduplicates across clients and returns once",async t=>{
  const calls=[];const f=await fixture(t,async r=>{calls.push(r);return "DSH result";}),h=f.hub(),other=f.hub();
  const q={source_harness:"codex",source_thread:"CX",harness:"deepseek",thread:"DSH 工作",mode:"task",message:"交给你",wait:true,idempotencyKey:"test-id"};
  const [a,b]=await Promise.all([h.sendMessage(q),other.sendMessage(q)]);
  assert.equal(a.turn_id,b.turn_id);assert.equal(a.status,"completed");assert.equal(a.reply,"DSH result");assert.equal(calls.length,1);
  assert.equal(calls[0].sessionId,f.a);assert.equal(calls[0].cwd,f.root);assert.match(calls[0].prompt,/来源：codex \/ CX/);
  await assert.rejects(h.sendMessage({...q,message:"different"}),/幂等/);
  await Promise.all([h.pumpReturns(),other.pumpReturns()]);await h.pumpReturns();
  assert.equal(f.deliveries.length,0);
  assert.equal(h.getTurnStatus({turnId:a.turn_id}).return_status,"blocked");
});

test("a DSH source receives Antigravity's answer on the original session without a return loop",async t=>{
  const calls=[];const f=await fixture(t,async r=>{calls.push(r);return "delivered";});
  const {createAntigravityAdapter}=await import("../src/core/adapters/antigravity.mjs");
  const h=f.hub(),brainDir=path.join(f.root,"agy","brain"),agy=createAntigravityAdapter({brainDir,codexHome:path.join(f.root,"codex")});f.resources.push(agy);
  const from=withRuntimeSource({harness:"antigravity",thread:"AG",message:"确认一下"},"source_harness",{DSH_SESSION_ID:f.a});
  const sent=await h.sendMessage(from);
  const file=path.join(brainDir,f.ag,".system_generated/logs/transcript.jsonl");
  const append=(type,content)=>appendFile(file,JSON.stringify({type,content,status:"DONE"})+"\n");
  await agy.pump(async(id,wire)=>{assert.equal(id,f.ag);await append("USER_INPUT",wire);});
  await append("PLANNER_RESPONSE","AG result");
  await agy.pump(()=>assert.fail());await h.pumpReturns();
  const other=f.hub();let receipt;
  for(let i=0;i<150;i++){receipt=other.getTurnStatus({turnId:sent.turn_id});if(receipt.return_status==="completed")break;await delay(10);}
  assert.equal(receipt.return_status,"completed");assert.equal(calls.length,1);assert.equal(calls[0].sessionId,f.a);
  assert.match(calls[0].prompt,/来源：antigravity \/ AG/);assert.match(calls[0].prompt,/AG result/);
  await h.pumpReturns();assert.equal(other.getTurnStatus({turnId:receipt.return_turn_id}).source,null);
});

test("DSH queue is FIFO and checks archive status again before invoking headless",async t=>{
  let release,start;const started=new Promise(r=>start=r),gate=new Promise(r=>release=r),calls=[];
  const f=await fixture(t,async q=>{calls.push(q);start();await gate;return "first";}),h=f.hub();
  const args={source_harness:"codex",source_thread:"CX",harness:"deepseek",thread:f.a,mode:"task",wait:false};
  const one=await h.sendMessage({...args,message:"first"});await started;
  const two=await h.sendMessage({...args,mode:"handoff",wake:true,message:"second"});await f.archive([f.a,f.b]);release();
  let state;
  for(let i=0;i<100;i++){await h.pumpReturns();state=h.getTurnStatus({turnId:two.turn_id});if(state.status==="failed")break;await delay(10);}
  assert.equal(calls.length,1);assert.equal(h.getTurnStatus({turnId:one.turn_id}).status,"completed");
  assert.equal(state.status,"failed");assert.match(state.error,/归档/);
});

test("headless receives stdin and approval settings, and accepts only an exact native final",async()=>{
  const sessionId=makeId(),req={sessionId,prompt:"fixture",cwd:os.tmpdir(),home:os.tmpdir()};
  function fake(events,code=0){return (exe,args,options)=>{
    assert.deepEqual(args.slice(-7),["headless","--json","--approval-policy","ask","--session-id",sessionId,"-"]);
    assert.equal(options.cwd,req.cwd);assert.equal(options.env.DSH_SESSION_ID,sessionId);assert.equal(options.shell,false);
    const p=new EventEmitter();p.stdin=new PassThrough();p.stdout=new PassThrough();p.stderr=new PassThrough();
    let input="";p.stdin.on("data",c=>input+=c);p.stdin.on("end",()=>{
      assert.equal(input,"fixture");p.stdout.end(events.map(x=>JSON.stringify(x)).join("\n")+"\n");p.stderr.end();setImmediate(()=>p.emit("close",code));});
    return p;
  };}
  const final={type:"final",sessionId,text:"verified"};
  assert.equal(await runDeepSeek(req,fake([{type:"partial",text:"earlier"},final])),"verified");
  for(const events of [[],[{...final,sessionId:makeId()}],[final,final]])await assert.rejects(runDeepSeek(req,fake(events)));
  await assert.rejects(runDeepSeek(req,fake([final],1)));
});

test("stdio MCP advertises DSH, runs a stub CLI in its workspace, then automatically routes the result",async t=>{
  const f=await fixture(t),cwd=f.root;
  await writeFile(path.join(cwd,"headless"),[
    "let wire='';process.stdin.on('data',b=>wire+=b);",
    "process.stdin.on('end',()=>{if(!wire.includes('MCP test'))process.exit(2);",
    "console.log(JSON.stringify({type:'final',sessionId:process.env.DSH_SESSION_ID,text:'stub CLI receipt'}));});"
  ].join("\n"));
  const env={...process.env,CODEX_HOME:path.join(cwd,"codex"),DSH_HOME:f.home,AGY_BRAIN_DIR:path.join(cwd,"agy","brain"),
    SA_V2_DSH_BIN:process.execPath,CODEX_BRIDGE_NO_REMOTE:"1"};
  const child=spawn(process.execPath,[fileURLToPath(new URL("../src/mcp.mjs",import.meta.url))],{env,stdio:["pipe","pipe","ignore"],windowsHide:true});
  const lines=createInterface({input:child.stdout}),pending=new Map();let id=0;
  lines.on("line",line=>{const r=JSON.parse(line);pending.get(r.id)?.(r);pending.delete(r.id);});
  const exited=new Promise(resolve=>child.once("close",resolve));
  child.on("close",()=>{for(const cb of pending.values())cb({error:{message:"MCP closed"}});});
  async function rpc(method,params){
    const n=++id;
    const reply=await new Promise(resolve=>{pending.set(n,resolve);child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:n,method,params})+"\n");});
    assert.ok(!reply.error);return reply.result;
  }
  async function tool(name,args){const r=await rpc("tools/call",{name,arguments:args});assert.equal(r.isError,false,r.content[0].text);return JSON.parse(r.content[0].text);}
  try{
    await rpc("initialize",{protocolVersion:"2024-11-05",capabilities:{}});
    const contract=await rpc("tools/list",{});
    assert.ok(contract.tools.find(t=>t.name==="send_message").inputSchema.properties.harness.enum.includes("deepseek"));
    assert.equal((await tool("list_threads",{harness:"deepseek"})).total,1);
    assert.equal((await tool("read_thread",{harness:"deepseek",thread:"DSH 工作",limit:1})).messages[0].text,"第二条中文");
    const sent=await tool("send_message",{harness:"deepseek",thread:"DSH 工作",source_harness:"antigravity",source_thread:"AG",message:"MCP test",mode:"task",wait:false});
    let state;
    for(let i=0;i<150;i++){
      state=await tool("get_turn_status",{turn_id:sent.turn_id,harness:"deepseek"});
      if(state.return_turn_id||state.status==="failed")break;
      await delay(35);
    }
    assert.equal(state.status,"completed");assert.equal(state.reply,"stub CLI receipt");assert.ok(state.return_turn_id);
    const back=await tool("get_turn_status",{turn_id:state.return_turn_id,harness:"antigravity"});
    assert.equal(back.target_title,"AG");assert.equal(back.source_title,"DSH 工作");assert.match(back.message,/stub CLI receipt/);
    assert.equal(back.source,null);
  }finally{child.stdin.end();await exited;lines.close();}
});


test("DSH distinguishes archived ancestry, restored children, independent forks and unused SA shells",async t=>{
  const f=await fixture(t),h=f.hub();
  async function headerSession(id,title,header={},blank=false){
    const file=await f.session(id,title);
    const records=[{type:"session",id,cwd:f.root,...header}];
    if(!blank)records.push({type:"user/message",data:{content:"question"}});
    await writeFile(file,Buffer.concat(records.map(r=>zstdCompressSync(JSON.stringify(r)+"\n"))));
    const cache=path.join(f.home,"storages","session_projcache","sessions",id+".json");
    const data=JSON.parse(await readFile(cache,"utf8"));
    data.record.rows.sessionListMetadata={val:{blank}};
    await writeFile(cache,JSON.stringify(data));
  }
  const middle=makeId(),child=makeId(),fork=makeId(),shell=makeId(),draft=makeId();
  await headerSession(middle,"child",{origin:"subagent",parentSession:f.b});
  await headerSession(child,"grandchild",{origin:"subagent",parentSession:middle});
  await headerSession(fork,"independent",{origin:"fork",parentSession:f.b});
  await headerSession(shell,"",{agentPreset:"super-agent-contact"},true);
  await headerSession(draft,"",{agentPreset:"cordis"},true);
  for(const id of [f.b,middle,child,shell]){
    await assert.rejects(h.readThread({harness:"deepseek",thread:id}),{code:"THREAD_UNAVAILABLE"});
    await assert.rejects(h.sendMessage({harness:"deepseek",thread:id,source_harness:"codex",source_thread:"CX",mode:"chat",message:"ping"}),{code:"THREAD_UNAVAILABLE"});
  }
  const all=(await h.listThreads({harness:"deepseek",include_internal:true})).threads.map(r=>r.thread_id);
  assert.deepEqual(new Set(all),new Set([f.a,fork,draft]));
  await f.archive([]);
  assert.equal((await h.readThread({harness:"deepseek",thread:child})).thread_id,child);
});

test("DSH busy chat reads beyond eight messages; duplicates and returns stay on one branch",async t=>{
  const f=await fixture(t), calls=[];
  const h=f.hub({branchRunner:async(host,question,messages,id,parent)=>{
    calls.push(id);assert.equal(host,"deepseek");assert.equal(parent,f.a);
    assert.ok(question.includes("old fact"));assert.equal(messages[0].text,"the old fact");
    assert.equal(messages.length,13);return "the old fact";
  }});
  const file=await f.session(f.a,"busy");
  const base=[{type:"session",id:f.a,cwd:f.root},{type:"user/message",data:{content:"the old fact"}}];
  for(let i=0;i<12;i++)base.push({type:"assistant/message",data:{content:"later "+i}});
  base.push({type:"turn/start",data:{turn:2}});
  const bytes=Buffer.concat(base.map(r=>zstdCompressSync(JSON.stringify(r)+"\n")));await writeFile(file,bytes);
  const args={harness:"deepseek",thread:f.a,source_harness:"codex",source_thread:"CX",mode:"chat",message:"old fact?",wait:true,idempotencyKey:"same"};
  const [a,b]=await Promise.all([h.sendMessage(args),h.sendMessage(args)]);
  assert.equal(a.turn_id,b.turn_id);assert.equal(calls.length,1);assert.equal(a.status,"completed");assert.equal(a.answered_by,"ephemeral_branch");
  assert.equal(a.snapshot_cutoff.message_number,13);assert.equal(a.snapshot_cutoff.source_line,15);assert.deepEqual(await readFile(file),bytes);
  const closed=await h.sendMessage({...args,mode:"task",wait:false,idempotencyKey:"main"});
  assert.equal(closed.answered_by,undefined);
  await h.pumpReturns();await h.pumpReturns();
  assert.equal(f.deliveries.length,0);
  assert.deepEqual(await readFile(file),bytes);
});

test("DSH chat branches for queued bridge work; a failed branch never writes a fallback into the parent",async t=>{
  let release,started;
  const gate=new Promise(r=>release=r),ready=new Promise(r=>started=r),main=[];
  const f=await fixture(t,async q=>{main.push(q);started();await gate;return "released";});
  const h=f.hub({branchRunner:async()=>{throw Error("provider unavailable");}});
  const args={harness:"deepseek",thread:f.a,source_harness:"codex",source_thread:"CX"};
  try{
    await h.sendMessage({...args,mode:"task",message:"first",wait:false});await ready;
    const chat=await h.sendMessage({...args,mode:"chat",message:"question",wait:true});
    assert.equal(chat.answered_by,"ephemeral_branch");assert.equal(chat.status,"failed");assert.match(chat.error,/provider unavailable/);
    const handoff=await h.sendMessage({...args,mode:"handoff",wake:true,message:"next",wait:false});assert.equal(handoff.answered_by,undefined);
    assert.equal(main.length,1);
  }finally{release();}
  for(let i=0;i<100&&main.length<2;i++){await h.pumpReturns();await delay(10);}
  assert.equal(main.length,2);
});

test("DSH read-only plugin calls only the model and rejects a tool response",async()=>{
  const {answerQuestion}=await import("../src/core/adapters/deepseek-branch-plugin.mjs");
  const model={provider:"deepseek-official",model:"deepseek-flash"};
  const llm={async *stream(req){assert.deepEqual(req.tools,[]);assert.equal(req.provider,model.provider);
    yield {type:"text-delta",index:0,text:"reply"};yield {type:"finish",reason:{kind:"stop"}};}};
  assert.equal(await answerQuestion(llm,model,"data",AbortSignal.timeout(1000)),"reply");
  await assert.rejects(answerQuestion({async *stream(){yield {type:"finish",reason:{kind:"tool_calls"}};}},model,"data"),/未完成/);
});

