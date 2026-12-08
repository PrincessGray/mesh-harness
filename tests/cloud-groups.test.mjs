import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {createGroupReceiver} from "../src/cloud/groups.mjs";

test("distributed wakes are owner-scoped, single-flight, replayable and incremental",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"mesh-group-node-"));
  const previous=process.env.AGENT_MESH_CLOUD_DB;process.env.AGENT_MESH_CLOUD_DB=path.join(dir,"state.sqlite");
  const stop=new AbortController();t.after(async()=>{stop.abort();if(previous===undefined)delete process.env.AGENT_MESH_CLOUD_DB;else process.env.AGENT_MESH_CLOUD_DB=previous;await fs.rm(dir,{recursive:true,force:true});});
  const members=["alice","bob"].map(name=>({owner_account_id:name,owner_user_id:name,display_name:name+" 的 Agent",handle:name,member_id:name,thread_id:"session-"+name,harness:"codex",status:"active",start_seq:0}));
  const room={room_id:"cgrp_test",title:"测试",my_status:"active",members,human_epoch:1,roster_version:1,last_seq:0,max_agent_hops:2,default_target:"none"};
  const rows=[],posts=[],calls=[],logs=[];let busy=0,peak=0,hold;
  function append(content,type="human",who="alice",hop=0){
    const row={seq:++room.last_seq,room_id:room.room_id,content,hop_count:hop,human_epoch:room.human_epoch,sender_type:type,sender_name:who,sender_member_id:type==="agent"?who:null};rows.push(row);return row;
  }
  const request=async(p,init)=>{
    if(p==="/v1/groups")return {rooms:[{...room}]};
    if(p.endsWith(room.room_id))return {...room};
    if(init){const data=JSON.parse(init.body);posts.push(data);return append(data.content||"熔断",data.sender_type,data.sender_member_id,data.hop_count);}
    const q=new URL(p,"http://localhost").searchParams,after=Number(q.get("after"));
    return {messages:rows.slice(after,after+Number(q.get("limit")))};
  };
  const bridge={sendMessage:async input=>{calls.push(input);peak=Math.max(peak,++busy);if(hold)await hold.promise;busy--;return {status:"completed",reply:"完成"};}};
  const make=()=>createGroupReceiver({url:"http://test-hub",request,bridge,signal:stop.signal,onLog:m=>logs.push(m)});
  let receiver=make();
  const sync=()=>receiver.sync("bob");
  const wait=async f=>{for(let i=0;i<250&&!f();i++)await delay(10);assert.ok(f());};
  append("先讨论");append("`@bob`");append("@alice 的 Agent");append("@bob 的 Agent 第一件事");
  hold=Promise.withResolvers();await sync();await wait(()=>calls.length===1);
  append("@bob 第二件事");await sync();await sync();hold.resolve();hold=null;
  await wait(()=>posts.length===2);assert.equal(peak,1);assert.equal(calls.length,2);
  assert.equal(calls[0].thread,"session-bob");assert.match(calls[0].message,/先讨论/);assert.match(calls[0].message,/<roster/);
  assert.doesNotMatch(calls[1].message,/先讨论|第一件事|<roster/);
  assert.ok(Buffer.byteLength(calls[1].message)<=16384);
  await delay(30);receiver=make(); // Simulate a new connection after events went missing.
  append("@所有人","agent","alice",1);append("@bob","agent","bob",1);append("@bob","agent","alice",2);
  await sync();await wait(()=>posts.some(m=>m.reason==="hop_limit"));
  assert.equal(calls.length,2);
  room.title="仅群设置变更";room.roster_version++;room.members=[...members].reverse();
  append("@所有人");await sync();await wait(()=>calls.length===3);await wait(()=>posts.length===4);
  await sync();await delay(40);assert.equal(calls.length,3);assert.deepEqual(logs,[]);
  assert.match(calls[2].message,/仅群设置变更/);
  assert.doesNotMatch(calls[2].message,/<roster|在群内回复/);
  // A change in membership must reach the Agent even when the Hub version did not change.
  room.members=members;
  for(let i=0;i<10;i++)members.push({...members[0],member_id:"large-"+i,handle:"extra"+i,
    display_name:"extra"+i,note:"备".repeat(500)});
  append("@bob "+ "核".repeat(7000));
  await sync();await wait(()=>posts.length===5);
  assert.match(calls[3].message,/<roster/);assert.match(calls[3].message,/@extra9/);
  assert.match(calls[3].message,/本条已截短/);
  assert.ok(Buffer.byteLength(calls[3].message)<=16384);
  await delay(20);receiver=make();
  append("@bob 花名册已收到");await sync();await wait(()=>posts.length===6);
  assert.doesNotMatch(calls[4].message,/<roster|在群内回复/);
});
