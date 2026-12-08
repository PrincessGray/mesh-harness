import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {randomUUID} from "node:crypto";
import {mkdir, mkdtemp, rm, readFile, stat} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {cloneConversation} from "../src/core/antigravity-history.mjs";
import {runAntigravityBranch, cleanupSnapshot} from "../src/core/branch-runner.mjs";

async function fixture(t) {
  const root=await mkdtemp(path.join(os.tmpdir(),"mesh-ag-history-test-"));
  const originals=path.join(root,"conversations"), copy=path.join(root,"copy"), id=randomUUID();
  await mkdir(originals);await mkdir(copy);
  const db=new DatabaseSync(path.join(originals,id+".db"));
  t.after(async()=>{db.close();await rm(root,{recursive:true,force:true,maxRetries:6});});
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE trajectory_meta(trajectory_id TEXT,cascade_id TEXT); CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_payload TEXT)");
  db.prepare("INSERT INTO trajectory_meta VALUES(?,?)").run(randomUUID(),id);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  for(let i=0;i<16;i++)db.prepare("INSERT INTO steps VALUES(?,?)").run(i,i===0?"early-test-seal":"note-"+i);
  return {id,root,originals,copy,db};
}

test("a private native trajectory includes early history and committed WAL, excludes later edits", async t=>{
  const f=await fixture(t);
  f.db.exec("BEGIN; INSERT INTO steps VALUES(16,'uncommitted')");
  const {cutoff,sessionId}=await cloneConversation(f.id,f.originals,f.copy);
  assert.notEqual(sessionId,f.id);assert.equal(cutoff.step_count,16);assert.equal(cutoff.last_step_index,15);
  f.db.exec("COMMIT");
  const fork=new DatabaseSync(path.join(f.copy,"conversations",sessionId+".db"));
  try {
    assert.equal(fork.prepare("SELECT step_payload FROM steps WHERE idx=0").get().step_payload,"early-test-seal");
    assert.equal(fork.prepare("SELECT count(*) AS n FROM steps").get().n,16);
    assert.equal(fork.prepare("SELECT cascade_id FROM trajectory_meta").get().cascade_id,sessionId);
    fork.exec("INSERT INTO steps VALUES(99,'private answer')");
  } finally {fork.close();}
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM steps").get().n,17);
  assert.equal(f.db.prepare("SELECT cascade_id FROM trajectory_meta").get().cascade_id,f.id);
});

test("missing or misaddressed native history fails before prompting ACP",async t=>{
  const f=await fixture(t);
  await assert.rejects(cloneConversation("../x",f.originals,f.copy),/编号/);
  await assert.rejects(cloneConversation(randomUUID(),f.originals,f.copy),/不存在/);
  f.db.prepare("UPDATE trajectory_meta SET cascade_id=?").run(randomUUID());
  await assert.rejects(cloneConversation(f.id,f.originals,f.copy),/标识/);
});

test("ACP loads only the private ID, excludes replay from the answer and closes before cleanup",async t=>{
  const f=await fixture(t),job="agy_"+randomUUID();
  const data=path.join(os.homedir(),".gemini","mesh-readonly-"+job);
  t.after(()=>cleanupSnapshot("antigravity",job));
  async function transport(exe,args,cwd,receive,start,timeout,countOutput){
    assert.ok(args.includes("--sandbox"));assert.equal(cwd,f.root);assert.ok(args.includes(path.basename(data)));
    const config=JSON.parse(await readFile(path.join(data,"cli","settings.json")));
    assert.equal(config.toolPermission,"strict");assert.ok(config.permissions.deny.includes("write_file(*)"));
    let last,answer,ended=false;
    const client={send:m=>{last=m;},answer:s=>{answer=s;},end:()=>{ended=true;}};
    start(null,client);assert.equal(last.params.clientCapabilities.terminal,false);
    receive({id:1,result:{agentCapabilities:{loadSession:true,sessionCapabilities:{close:{}}}}},client);
    assert.equal(last.method,"session/load");const sid=last.params.sessionId;assert.notEqual(sid,f.id);
    assert.equal(countOutput(),false);assert.deepEqual(last.params.mcpServers,[]);
    const archive=new DatabaseSync(path.join(data,"conversations",sid+".db"),{readOnly:true});
    const fact=archive.prepare("SELECT step_payload FROM steps WHERE idx=0").get().step_payload;archive.close();
    const event=text=>({method:"session/update",params:{sessionId:sid,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
    receive(event("prior answer"),client);
    receive({id:2,result:{sessionId:sid,configOptions:[{id:"mode",currentValue:"default"}]}},client);
    assert.equal(last.method,"session/prompt");assert.equal(last.params.sessionId,sid);
    assert.equal(countOutput(),true);assert.equal(last.params.prompt[0].text,"question only");
    receive({id:123,method:"session/request_permission",params:{}},client);
    assert.equal(last.result.outcome.outcome,"cancelled");
    receive(event(fact),client);receive({id:4,result:{stopReason:"end_turn"}},client);
    assert.equal(last.method,"session/close");assert.equal(last.params.sessionId,sid);
    receive({id:5,result:{}},client);assert.equal(ended,true);return answer;
  }
  const result=await runAntigravityBranch("question only",f.root,job,f.id,f.originals,transport);
  assert.equal(result.reply,"early-test-seal");assert.equal(result.cutoff.step_count,16);
  await cleanupSnapshot("antigravity",job);assert.equal(await stat(data).catch(()=>null),null);
});

test("an empty replay or unverified inherited edit mode never receives a question",async t=>{
  const f=await fixture(t);
  for(const replay of [false,true]){
    const job="agy_"+randomUUID(),sent=[];
    try{
      await assert.rejects(runAntigravityBranch("question",f.root,job,f.id,f.originals,async(exe,args,cwd,receive)=>{
        const c={send:r=>sent.push(r)};
        receive({id:1,result:{agentCapabilities:{loadSession:true}}},c);
        const sid=sent[0].params.sessionId;
        if(replay)receive({method:"session/update",params:{sessionId:sid,update:{sessionUpdate:"user_message_chunk"}}},c);
        const unsafe={id:"mode",currentValue:"accept-edits",options:[{value:"plan"}]};
        receive({id:2,result:{sessionId:sid,configOptions:[unsafe]}},c);
        assert.equal(sent.at(-1).params.value,"plan");
        receive({id:6,result:{configOptions:[unsafe]}},c);
      }),replay?/只读规划/:/历史回放/);
      assert.ok(!sent.some(r=>r.method==="session/prompt"));
    }finally{await cleanupSnapshot("antigravity",job);}
  }
});
