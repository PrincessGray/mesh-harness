import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp, mkdir, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {pathToFileURL} from "node:url";
import {createCodexBridge} from "../src/core/core.mjs";
import {antigravityDirectory} from "../src/core/adapters/antigravity-directory.mjs";
import {createDeepSeekAdapter} from "../src/core/adapters/deepseek.mjs";
import {createLivePump} from "../src/core/adapters/deepseek-live.mjs";
import {dshDirectory} from "../src/core/adapters/deepseek-directory.mjs";
import {ledgerPath} from "../src/core/adapters/deepseek-ledger.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),"mesh-workspaces-"));
  t.after(() => rm(root,{recursive:true,force:true,maxRetries:5}));
  return root;
}

test("Codex sources prefer the catalogued workspace and fall back to their own rollout metadata", async t=>{
  const root = await fixture(t), dbId = randomUUID(), rolloutId = randomUUID();
  const db = new DatabaseSync(path.join(root,"state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT,cwd TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,?)").run(dbId,"数据库工作区",root);
  db.close();
  await mkdir(path.join(root,"sessions"));
  const cwd = path.join(root,"已经有 空格");
  await writeFile(path.join(root,"sessions",rolloutId+".jsonl"), JSON.stringify({type:"session_meta",payload:{id:rolloutId,cwd}})+"\n");
  await writeFile(path.join(root,"session_index.jsonl"), JSON.stringify({id:rolloutId,thread_name:"旧索引"})+"\n");
  const bridge = createCodexBridge({codexHome:root});
  try {
    assert.equal((await bridge.resolveThread("数据库工作区",{workspace:true})).cwd,root);
    assert.equal((await bridge.resolveThread("旧索引",{workspace:true})).cwd,cwd);
    assert.equal((await bridge.resolveThread("旧索引")).cwd,undefined);
  } finally { bridge.close(); }
});

test("Antigravity sources expose the native file URI or the registered project folder", async t=>{
  const root = await fixture(t), agy = path.join(root,"antigravity");
  const projects = path.join(root,"config","projects");
  await mkdir(agy); await mkdir(projects,{recursive:true});
  const a = randomUUID(), b = randomUUID(), pid = randomUUID();
  const explicit = path.join(root,"明确 文件夹"), registered = path.join(root,"项目目录");
  const db = new DatabaseSync(path.join(agy,"conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, project_id TEXT)");
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?)");
  insert.run(a,"有 URI",JSON.stringify([pathToFileURL(explicit).href]),pid);
  insert.run(b,"只有项目","[]",pid);
  db.close();
  await writeFile(path.join(projects,"project.json"), JSON.stringify({id:pid,projectResources:{resources:[{folderUri:pathToFileURL(registered).href}]}}));
  const rows = await antigravityDirectory(path.join(agy,"brain"),id=>path.join(agy,id),{workspace:true});
  assert.equal(rows.find(r=>r.thread_id===a).cwd,explicit);
  assert.equal(rows.find(r=>r.thread_id===b).cwd,registered);
  assert.ok(rows.every(r=>r.project_id===pid));
});

test("DSH resolves the active source workspace from a native session header alone",async t=>{
  const root = await fixture(t), id = "session-"+randomUUID();
  const folder = path.join(root,"sessions","local",id), cwd = path.join(root,"项目资料");
  await mkdir(folder,{recursive:true});
  await writeFile(path.join(folder,"session.v4.jsonl"),JSON.stringify({type:"session",id,cwd})+"\n");
  assert.equal((await dshDirectory(root).resolveThread(id)).cwd,cwd);
});

test("DSH atomically creates a bound native session and delivers its first prompt once", async t=>{
  const root = await fixture(t), options = {dshHome:path.join(root,"dsh"),stateDirectory:root,pollMs:4};
  const old = new DatabaseSync(ledgerPath(options));
  old.exec("CREATE TABLE empty_sessions(home TEXT NOT NULL, request_id TEXT NOT NULL, session_id TEXT NOT NULL,title TEXT NOT NULL,state TEXT NOT NULL,error TEXT,PRIMARY KEY(home,request_id))");
  old.close();
  const existing = path.join(root,"workspace"), fresh = path.join(root,"new");
  const workspaces=[{id:"ws1",path:existing}], created=[], prompted=[], registered=[], names=[];
  const ctx={
    workspaceRegistry:{archivedSessionIds:[],list:()=>workspaces,create:async dir=>{
      registered.push(dir); const row={id:"ws2",path:dir}; workspaces.push(row); return row;
    }},
    sessionController:{
      create:async request=>{created.push(request);return request;},
      rename:async item=>names.push(item.title),
      state:async()=>({running:false,pendingInput:[]}),
      prompt:async request=>{prompted.push(request);return {accepted:true};}
    },
    sessionQuery:{inspectSession:async (id,select)=>select({log:[
      {type:"turn/start",data:{turn:1}},
      {type:"user/message",data:{source:{kind:"user",rpcId:prompted[0].requestId}}},
      {type:"assistant/message",data:{message:{content:[{type:"text",text:"办好了"}]}}},
      {type:"turn/end",data:{turn:1,reason:{kind:"completed"}}}
    ]})}
  };
  const adapter=createDeepSeekAdapter(options), pump=createLivePump(ctx,options);
  try {
    await pump.tick();
    const args={cwd:existing,message:"来源：codex / 发起会话\n\n第一条消息",request_id:randomUUID(),
      source:{harness:"codex",thread:randomUUID(),title:"发起会话"},suppressReturn:false};
    const first=adapter.createThread(args);
    await pump.tick(); const turn=await first;
    assert.equal(turn.thread_id,created[0].sessionId);
    assert.equal(created[0].workspaceId,"ws1");
    assert.deepEqual(registered,[]);
    assert.deepEqual(names,["第一条消息"]);
    assert.equal(prompted[0].requestId,turn.turn_id);
    assert.deepEqual(prompted[0].content,[{type:"text",text:args.message}]);
    await pump.tick();
    const completed=adapter.getTurnStatus({turnId:turn.turn_id});
    assert.equal(completed.reply,"办好了");
    assert.equal(completed.needs_id,true);
    assert.equal(completed.thread_id,created[0].sessionId);
    assert.equal(adapter.pendingReturns()[0].source.thread,args.source.thread);
    const duplicate = await adapter.createThread(args);
    assert.equal(duplicate.turn_id,turn.turn_id);
    await pump.tick();
    assert.equal(prompted.length,1);
    const blank=adapter.createEmptyThread({cwd:fresh,title:"空白",request_id:randomUUID()});
    await pump.tick(); const result=await blank;
    assert.equal(result.thread_id,created[1].sessionId);
    assert.equal(created[1].workspaceId,"ws2");
    assert.deepEqual(registered,[fresh]);
    assert.equal(prompted.length,1);
  } finally { await pump.close(); adapter.close(); }
});
