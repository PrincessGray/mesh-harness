import {test} from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {createAgentHub} from "../src/core/router.mjs";
import {createCloudSseReceiver} from "../src/cloud/sse.mjs";
import {routeMessage,routedTurnStatus} from "../src/cloud/routing.mjs";

async function eventually(read) {
  const deadline=Date.now()+4000;
  while (Date.now()<deadline) { const value=await read(); if(value)return value; await delay(10); }
  assert.fail("timed out waiting for the fixture");
}

async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"mesh-remote-turn-"));
  const messages=[], streams=new Set(), wakes=[], localTurns=new Map();
  const alice={harness:"antigravity",thread_id:"alice-session"};
  const emit=(type,payload)=>{for(const res of streams)res.write("data: "+JSON.stringify({type,payload})+"\n\n");};
  const finish=(m,state,reply,notify=true)=>{
    Object.assign(m,{state,reply});
    if(notify)emit("channel.message.updated",m);
  };
  let early=false;
  const srv=http.createServer(async (req,res)=>{
    const url=new URL(req.url,"http://localhost");
    const json=(data,status=200)=>{res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(data));};
    if(url.pathname==="/v1/me")return json({account_id:"alice"});
    if(url.pathname==="/v1/events"){
      res.writeHead(200,{"Content-Type":"text/event-stream"});res.write(": ready\n\n");streams.add(res);
      res.on("close",()=>streams.delete(res));return;
    }
    if(url.pathname==="/v1/channels/ch_direct")return json({channel_id:"ch_direct",channel_kind:"direct"});
    if(url.pathname==="/v1/channels/ch_pair")return json({channel_id:"ch_pair",channel_kind:"session"});
    if(url.pathname==="/v1/channels/ch_pair/threads")return json({my_threads:[alice],threads:[{harness:"codex",thread_id:"bob-codex"}]});
    if(url.pathname==="/v1/channels/ch_pair/bindings")return json({my_threads:[alice]});
    if(url.pathname==="/v1/channels/ch_pair/messages"){
      if(req.method==="GET"){
        const rows=messages.filter(m=>m.seq>Number(url.searchParams.get("since"))).slice(0,100);
        return json({messages:rows,cursor:rows.at(-1)?.seq ?? 0});
      }
      const chunks=[];for await(const c of req)chunks.push(c);
      const body=JSON.parse(Buffer.concat(chunks));
      assert.equal(body.source_thread.thread_id,alice.thread_id);
      const seq=messages.length+1;
      const m={channel_kind:"session",channel_id:"ch_pair",msg_id:"m_"+seq,seq,sender_id:"alice",state:"delivered",...body};
      messages.push(m);const ack={...m};
      if(early){ finish(m,"agent_done","早到的回执"); await delay(40); }
      return json(ack,201);
    }
    return json({error:"not found"},404);
  });
  await new Promise(r=>srv.listen(0,"127.0.0.1",r));
  const url="http://127.0.0.1:"+srv.address().port, config={url,token:"fixture"};
  for(const [key,value] of Object.entries({AGENT_MESH_CLOUD_DB:path.join(dir,"cloud.sqlite"),LIGHTNING_HUB_URL:url,LIGHTNING_HUB_TOKEN:config.token})){
    const old=process.env[key];process.env[key]=value;t.after(()=>{if(old==null)delete process.env[key];else process.env[key]=old;});
  }
  const stub=name=>({
    name,isAvailable:()=>true,listThreads:async()=>({threads:[]}),resolveThread:async id=>({thread_id:id,label:id}),
    send:async args=>{
      const old=wakes.find(w=>w.args.idempotencyKey===args.idempotencyKey && args.idempotencyKey);
      if(old)return old.turn;
      const turn={turn_id:name+"_"+(wakes.length+1),thread_id:args.thread,harness:name,status:"queued",route:args.route,message:args.message};
      wakes.push({turn,args});localTurns.set(turn.turn_id,turn);return turn;
    },
    getTurnStatus:({turnId})=>turnId ? localTurns.get(turnId) : {turns:[...localTurns.values()]},
    pendingReturns:()=>[],markReturn(){},close(){}
  });
  let hub,sse;
  function start(){
    hub=createAgentHub({stateDirectory:dir,codexBridge:stub("codex"),antigravityAdapter:stub("antigravity"),
      deepseekAdapter:stub("deepseek"),doubaoAdapter:stub("doubao"),workbuddyAdapter:stub("workbuddy"),pollMs:5});
    sse=createCloudSseReceiver({getConfig:()=>config,bridge:hub,reconnectMs:10,reconcileMs:5000});
    sse.start();
  }
  const stop=()=>{sse.close();hub.close();};
  start();await eventually(()=>sse.status().connected);
  t.after(async()=>{stop();srv.closeAllConnections();await new Promise(r=>srv.close(r));await fs.rm(dir,{recursive:true,force:true});});
  return {messages,wakes,emit,finish,alice,url,setEarly:()=>{early=true;},
    restart:async during=>{stop();during();start();await eventually(()=>sse.status().connected);},
    send:(args,source=alice)=>routeMessage({thread:"ch_pair",message:"请复核",mode:"task",...args},
      message=>hub.sendMessage({...args,message}),async()=>source,hub),
    status:id=>hub.getTurnStatus({turnId:id}),recent:()=>hub.getTurnStatus({}),
    scoped:(id,owner)=>routedTurnStatus(hub,{turnId:id},async()=>owner),pump:()=>hub.pumpReturns(),
    update:(owner,msg)=>hub.syncChannelReceipt(url,owner,msg)};
}

test("a remote async turn wakes only its originating session once, and reply_to reuses the channel",async t=>{
  const f=await fixture(t);
  const sent=await f.send({wait:false,idempotency_key:"one"});
  assert.equal(sent.status,"running");assert.equal(sent.msg_id,"m_1");assert.equal(sent.source_harness,"antigravity");
  const duplicate=await f.send({wait:false,idempotency_key:"one"});
  assert.equal(duplicate.turn_id,sent.turn_id);assert.equal(f.messages.length,1);
  const m=f.messages[0];const done={...m,state:"agent_done",reply:"审核完成"};
  await f.update("bob",done);await f.update("alice",{...done,channel_id:"ch_other"});await f.update("alice",{...done,channel_kind:"direct"});
  assert.equal(f.status(sent.turn_id).status,"running");
  f.finish(m,"agent_done","审核完成");
  await eventually(()=>f.status(sent.turn_id).return_turn_id);
  f.emit("channel.message.updated",m);await f.pump();
  assert.equal(f.wakes.length,1);assert.equal(f.wakes[0].args.thread,f.alice.thread_id);
  assert.equal(f.wakes[0].args.route.return_of,sent.turn_id);assert.match(f.wakes[0].args.message,/审核完成/);
  assert.equal((await f.scoped(sent.turn_id,f.alice)).reply,"审核完成");
  await assert.rejects(f.scoped(sent.turn_id,{harness:"codex",thread_id:"other"}),/无权/);
  assert.ok(f.recent().turns.some(turn=>turn.turn_id===sent.turn_id));
  const next=await f.send({thread:undefined,reply_to:sent.turn_id,message:"再看一次",wake_on_return:false});
  const byReceipt=await f.send({thread:undefined,reply_to:f.wakes[0].turn.turn_id,message:"最后确认",wake_on_return:false});
  assert.equal(next.channel_id,"ch_pair");assert.equal(byReceipt.channel_id,"ch_pair");
  await assert.rejects(f.send({reply_to:sent.turn_id},{harness:"codex",thread_id:"other"}),/原本机会话/);
  assert.equal(f.messages.length,3);
  assert.ok(f.messages.every(m=>m.target_thread_id==="bob-codex"));
});

test("wait=true receives the reply even when SSE precedes POST acknowledgement, without an async echo",async t=>{
  const f=await fixture(t);f.setEarly();
  const result=await f.send({mode:"chat",wait:true,timeout_sec:2});
  assert.equal(result.status,"completed");assert.equal(result.reply,"早到的回执");
  await f.pump();assert.equal(f.wakes.length,0);
  const asyncAck=await f.send({mode:"chat",wait:false});
  assert.equal(asyncAck.status,"running");
  await eventually(()=>f.status(asyncAck.turn_id).return_turn_id);
  assert.equal(f.status(asyncAck.turn_id).reply,"早到的回执");
  assert.equal(f.wakes.length,1);
});

test("a remote failure is persisted and returned once after the local process misses the event",async t=>{
  const f=await fixture(t);
  const sent=await f.send({mode:"task",wait:false});
  await f.restart(()=>f.finish(f.messages[0],"failed","工作区权限不足",false));
  await eventually(()=>f.status(sent.turn_id).return_turn_id);
  assert.equal(f.status(sent.turn_id).status,"failed");assert.equal(f.status(sent.turn_id).error,"工作区权限不足");
  assert.match(f.wakes[0].args.message,/工作区权限不足/);
  await f.restart(()=>{});await f.pump();assert.equal(f.wakes.length,1);
});

test("wait timeout hands off once; silent handoffs, explicit suppression and direct messages stay quiet",async t=>{
  const f=await fixture(t);
  const timeout=await f.send({mode:"chat",wait:true,timeout_sec:1});
  assert.equal(timeout.wait_timed_out,true);assert.equal(timeout.status,"running");
  f.finish(f.messages[0],"agent_done","稍晚完成");await eventually(()=>f.status(timeout.turn_id).return_turn_id);
  for (const args of [{mode:"handoff"},{mode:"task",wake_on_return:false}]) {
    const sent=await f.send(args);
    assert.equal(sent.return_status,"blocked");
    f.finish(f.messages.at(-1),"agent_done","已处理");await eventually(()=>f.status(sent.turn_id).status==="completed");
  }
  await assert.rejects(f.send({thread:"ch_direct"}),/仅限人/);
  f.emit("channel.message",{channel_kind:"direct",sender_id:"bob",channel_id:"ch_direct",msg_id:"dm",body:"你好"});
  await f.pump();assert.equal(f.wakes.length,1);
  assert.equal(f.recent().turns.filter(t=>t.transport==="cloud_channel").length,3);
});

test("a synchronous waiter ignores files_ready and returns the actual terminal error", async t=>{
  const f=await fixture(t);
  let settled=false;
  const waiting=f.send({mode:"task",wait:true,timeout_sec:2}).then(r=>{settled=true;return r;});
  await eventually(()=>f.messages.length===1);
  f.finish(f.messages[0],"files_ready",null);
  await delay(30);
  assert.equal(settled,false);assert.equal(f.wakes.length,0);
  f.finish(f.messages[0],"failed","依赖缺失");
  const result=await waiting;
  assert.equal(result.status,"failed");assert.equal(result.error,"依赖缺失");
  assert.equal(result.return_status,"blocked");await f.pump();assert.equal(f.wakes.length,0);
});

test("remote cowork completes on Hub acceptance; wait:true waits only for the receiving queue", async t=>{
  const f=await fixture(t);
  const sent=await f.send({mode:"cowork",idempotency_key:"explicit"});
  assert.equal(sent.status,"completed");
  assert.equal(sent.return_status,"blocked");
  assert.equal(sent.wake_on_return,false);
  assert.equal((await f.send({mode:"cowork",idempotency_key:"explicit"})).turn_id,sent.turn_id);
  assert.equal(f.messages.length,1);
  f.finish(f.messages[0],"agent_done","old Hub output");
  const wait=f.send({mode:"cowork",wait:true,timeout_sec:2});
  await eventually(()=>f.messages.length===2);
  f.finish(f.messages[1],"agent_done","old Hub output");
  const ack=await wait;
  assert.equal(ack.status,"completed");assert.equal(ack.reply,"");
  const timeout=await f.send({mode:"cowork",wait:true,timeout_sec:1});
  assert.equal(timeout.wait_timed_out,true);assert.equal(timeout.return_status,"blocked");
  f.finish(f.messages[2],"agent_done","");
  await eventually(()=>f.status(timeout.turn_id).status==="completed");
  await f.pump();assert.equal(f.wakes.length,0);
});
