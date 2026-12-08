import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, writeFile, appendFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createCodexBridge } from "../src/core/core.mjs";
import { createBridgeHttpServer } from "../src/server.mjs";

async function setup(t) {
  const home = await mkdtemp(path.join(os.tmpdir(),"codex-history-"));
  const bridge = createCodexBridge({codexHome:home});
  t.after(async () => { bridge.close(); await rm(home,{recursive:true,force:true}); });
  const id = "00000000-0000-4000-8000-000000000001";
  const db = new DatabaseSync(path.join(home,"state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT, title TEXT, thread_source TEXT, archived INTEGER)");
  const insert = db.prepare("INSERT INTO threads VALUES(?,?,?,?)");
  insert.run(id,"原题","user",0);
  insert.run("00000000-0000-4000-8000-000000000004","会话甲","user",1);
  insert.run("00000000-0000-4000-8000-000000000002","审批","guardian_review",0);
  insert.run("00000000-0000-4000-8000-000000000003","无标题索引","user",0);
  db.close();
  await writeFile(path.join(home,"session_index.jsonl"),JSON.stringify({id,thread_name:"会话甲"}));
  const folder = path.join(home,"sessions");
  await mkdir(folder);
  const file = path.join(folder,"rollout-"+id+".jsonl");
  const message = text => JSON.stringify({type:"response_item",payload:{type:"message",role:"user",content:[{text}]}})+"\n";
  await writeFile(file,"null\n{}\n"+Array.from({length:14},(_,i)=>message((i%2?"b":"A")+(i+1))).join(""));
  return {bridge,id,file,message};
}

test("catalog merges indexes and supports complete and paged lists",async t=>{
  const {bridge,id}=await setup(t);
  const all = await bridge.listThreads();
  assert.equal(all.total,2);
  assert.equal(all.threads.length,2);
  assert.equal(all.threads.find(x=>x.thread_id===id).title,"会话甲");
  assert.equal((await bridge.listThreads({include_internal:true})).total,3);
  const first = await bridge.listThreads({limit:1});
  const second = await bridge.listThreads({limit:1,offset:first.next_offset});
  assert.deepEqual([...first.threads,...second.threads],all.threads);
  assert.equal(second.next_offset,null);
});

test("stable message cursors, active path, keyword matches and raw line references",async t=>{
  const {bridge,id,file,message}=await setup(t);
  const read = args=>bridge.readThread({thread:id,...args});
  const meta=await read({path_only:true});
  assert.equal(meta.rollout_path,file);
  assert.equal(meta.total_messages,undefined);
  const recent = await read({});
  assert.deepEqual(recent.messages.map(x=>x.message_number),[7,8,9,10,11,12,13,14]);
  assert.equal(recent.total_messages,14);
  await appendFile(file,message("A15"));
  const previous = await read({limit:8,before:recent.next_before});
  assert.equal(previous.messages.at(-1).message_number,6);
  const first = await read({query:"a",start:1,limit:2});
  assert.equal(first.matching_messages,8);
  assert.deepEqual(first.messages.map(x=>x.source_line),[3,5]);
  assert.deepEqual((await read({query:"a",start:first.next_start,limit:2})).messages.map(x=>x.text),["A5","A7"]);
  assert.deepEqual((await read({query:"a",before:5})).messages.map(x=>x.text),["A1","A3"]);
  await assert.rejects(read({start:1,before:2}),/只能传一个/);
});

test("HTTP forwards list and history options",async t=>{
  const {bridge,id,file}=await setup(t);
  const server=createBridgeHttpServer({bridge,token:"test"});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    const get=async route=>(await fetch("http://127.0.0.1:"+server.address().port+route,{headers:{Authorization:"Bearer test"}})).json();
    assert.equal((await get("/api/threads?include_internal=true&limit=1&offset=1")).next_offset,2);
    assert.equal((await get("/api/threads/"+id+"/messages?path_only=true")).rollout_path,file);
    assert.equal((await get("/api/threads/"+id+"/messages?query=a&start=3&limit=1")).messages[0].text,"A3");
  } finally { await new Promise(resolve=>server.close(resolve)); }
});

