import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {DatabaseSync} from "node:sqlite";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {createCloudSseReceiver} from "../src/cloud/sse.mjs";
import {addressesLocalAgent, channelCursor, packChannelHistory} from "../src/cloud/session-room.mjs";
import {channelAgentMembers,channelMessageParts,mentionInsertion} from "../src/ui/connections.mjs";
import {groupMentions,renderMarkdown} from "../src/ui/markdown.mjs";

const target = account => ({harness:account === "alice" ? "antigravity" : "codex",thread_id:"thread-"+account});
async function until(check) {
  for (let n=0;n<300;n++) {
    if (check()) return;
    await delay(10);
  }
  assert.ok(check(),"timed out waiting for channel event");
}

test("four-role rooms address exact members, preserve unread history across restart, and keep MCP receipts", async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"mesh-room-"));
  const old=process.env.AGENT_MESH_CLOUD_DB;
  process.env.AGENT_MESH_CLOUD_DB=path.join(dir,"cloud.sqlite");
  const streams=new Map(), clients=new Map(), bound={alice:true,bob:true};
  const rows=[], calls={alice:[],bob:[]}, errors=[], historyReads=[];
  const emit=(type,payload)=>{for(const res of streams.values()) res.write("data: "+JSON.stringify({type,payload})+"\n\n");};
  function append(sender_id,body,extra={}) {
    const seq=rows.length+1;
    const row={seq,msg_id:"m"+seq,channel_kind:"session",channel_id:"ch_test",sender_id,sender_type:"human",body,state:"delivered",...extra};
    rows.push(row);
    emit("channel.message",row);
    return row;
  }
  const server=http.createServer(async(req,res)=>{
    const account=req.headers.authorization.slice(7);
    const url=new URL(req.url,"http://localhost");
    const json=obj=>res.end(JSON.stringify(obj));
    if(url.pathname==="/v1/me") return json({account_id:account});
    if(url.pathname==="/v1/channel-inbox") return json({messages:rows.filter(row=>row.mode==="cowork" && row.sender_id!==account && ["delivered","files_ready"].includes(row.state)),next:null});
    if(url.pathname==="/v1/events"){
      res.writeHead(200,{"Content-Type":"text/event-stream","X-Mesh-Channel-Inbox":"1"});
      res.write(": online\n\n");
      streams.set(account,res);
      res.on("close",()=>{if(streams.get(account)===res) streams.delete(account);});
      return;
    }
    if(url.pathname.endsWith("/threads")) return json({peer_account_id:account==="alice"?"bob":"alice",my_threads:bound[account]?[target(account)]:[]});
    if(req.method==="GET" && url.pathname.endsWith("/messages")) {
      const since=Number(url.searchParams.get("since"));historyReads.push({account,since});
      return json({messages:rows.filter(r=>r.seq>since).slice(0,Number(url.searchParams.get("limit")))});
    }
    const body=[]; for await(const chunk of req) body.push(chunk);
    const data=JSON.parse(Buffer.concat(body).toString() || "{}");
    if(req.method==="POST" && url.pathname.endsWith("/responses")){
      const row=append(account,data.body,{sender_type:"agent",response_to:url.pathname.split("/").at(-2),
        source_thread:data.source_thread,state:data.state==="failed"?"failed":"delivered"});
      emit("channel.response",row); // Even hubs also emitting channel.message must not generate another wake.
      return json(row);
    }
    if(req.method==="PATCH"){
      const row=rows.find(r=>r.msg_id===url.pathname.split("/").at(-1));
      Object.assign(row,data);emit("channel.message.updated",row);return json(row);
    }
    res.writeHead(404);json({});
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const url="http://127.0.0.1:"+server.address().port;
  const synced=[];
  let refuseNext=false;
  function connect(account) {
    const client=createCloudSseReceiver({getConfig:()=>({url,token:account}),inboxDir:dir,reconnectMs:10,pollMs:5,onLog:m=>errors.push(m),
      bridge:{sendMessage:async(args,origin)=>{
        calls[account].push({args,origin});
        if(args.mode==="cowork") return {status:account==="bob"?"queued":"completed",turn_id:"cw-"+origin.msg_id,reply:"本地私有输出"};
        if(refuseNext){refuseNext=false;return {status:"failed",error:"本地拒绝投递"};}
        return {status:"completed",reply:"回复来自 "+account+"-"+calls[account].length+" @所有人",turn_id:"turn-"+account};
      },findInboundTurn:(harness,key)=>{
        const hit=calls[account].find(call=>call.args.harness===harness && call.args.idempotencyKey===key);
        return hit && {turn_id:"prior-"+hit.origin?.msg_id,thread_id:hit.args.thread,status:"queued"};
      },syncChannelReceipt:(_url,me,msg)=>synced.push({me,msg})}});
    clients.set(account,client);client.start();return client;
  }
  t.after(async()=>{
    for(const client of clients.values()) client.close();
    for(const res of streams.values()) res.end();
    server.closeAllConnections();await new Promise(r=>server.close(r));
    if(old===undefined) delete process.env.AGENT_MESH_CLOUD_DB; else process.env.AGENT_MESH_CLOUD_DB=old;
    await fs.rm(dir,{recursive:true,force:true});
  });
  connect("alice");connect("bob");
  await until(()=>[...clients.values()].every(c=>c.status().connected));
  append("alice","第一句 资料",{attachments:[{name:"data.md",content_base64:Buffer.from("abc").toString("base64")}]});
  append("bob","第二句");
  append("alice","第三句 代码示意 `@所有人`");
  emit("channel.message",{channel_kind:"direct",channel_id:"direct",sender_id:"bob",msg_id:"private",body:"@所有人"});
  emit("channel.message",{channel_kind:"session",channel_id:"ch_test",sender_id:"bob",msg_id:"unknown",body:"未标明身份"});
  emit("channel.message",{channel_id:"ch_test",sender_id:"bob",msg_id:"old",body:"未知旧消息"});
  const fourth=append("bob","第四句 @alice的Agent 帮忙核对",{attachments:[{name:"visible.md",content_base64:"YWJj"}]});
  await until(()=>rows.some(r=>r.response_to===fourth.msg_id));
  assert.equal(calls.bob.length,0);assert.equal(calls.alice.length,1);
  const first=calls.alice[0].args.message;
  assert.match(first,/^\[ch_test · bob\]\n第四句 @alice的Agent 帮忙核对\n\n附带文件：\n- visible\.md /);
  assert.doesNotMatch(first,/第一句|第二句|第三句|data\.md|已省略|<mesh_group|<roster|<member|在群内回复/);
  const cursor=channelCursor(url,"alice","ch_test",target("alice"));
  assert.equal(cursor.read(),fourth.seq);
  assert.equal(channelCursor(url,"alice","ch_test",target("bob")).read(),0);
  clients.get("alice").close();await until(()=>!streams.has("alice"));
  connect("alice");await until(()=>clients.get("alice").status().connected);
  emit("channel.message",fourth);
  const fifth=append("alice","第五句 @alice 的 Agent 继续");
  await until(()=>rows.some(r=>r.response_to===fifth.msg_id));
  assert.equal(calls.alice.length,2);assert.equal(calls.bob.length,0);
  const second=calls.alice[1].args.message;
  assert.deepEqual(second.split("\n"), [
    "[#5 alice 的 Agent] 回复来自 alice-1 @所有人", "[#6 alice] 第五句 @alice 的 Agent 继续"
  ]);
  assert.match(second,/回复来自 alice-1/);assert.doesNotMatch(second,/第四句|第三句/);
  assert.match(second,/第五句/);
  assert.deepEqual(historyReads.filter(x=>x.account==="alice").map(x=>x.since),[0,fourth.seq]);
  const self=append("bob","@bob 的 Agent 给我看下");
  await until(()=>rows.some(r=>r.response_to===self.msg_id));
  assert.equal(calls.bob.length,1);assert.equal(calls.alice.length,2);
  assert.doesNotMatch(calls.bob[0].args.message,/第五句|第四句|第一句|回复来自 alice|data\.md|visible\.md/);
  assert.match(calls.bob[0].args.message,/@bob 的 Agent 给我看下/);
  const all=append("bob","@所有人 回复收到");
  await until(()=>rows.filter(r=>r.response_to===all.msg_id).length===2);
  assert.equal(calls.bob.length,2);assert.equal(calls.alice.length,3);
  assert.deepEqual(rows.filter(r=>r.response_to===all.msg_id).map(r=>r.sender_id).sort(),["alice","bob"]);
  assert.equal(all.state,"delivered");
  assert.doesNotMatch(calls.alice[2].args.message,/给我看下|回复来自 bob-1/);
  assert.match(calls.bob[1].args.message,/回复来自 bob-1/);
  const mcp=append("alice","MCP 定向任务 @所有人",{sender_type:"agent",mode:"task",source_thread:target("alice")});
  await until(()=>synced.some(x=>x.me==="alice"&&x.msg.msg_id===mcp.msg_id));
  assert.equal(mcp.state,"agent_done");assert.match(mcp.reply,/回复来自 bob/);
  assert.equal(calls.bob.length,3);assert.equal(calls.alice.length,3);
  assert.equal(calls.bob[2].origin.msg_id,mcp.msg_id);
  assert.match(calls.bob[2].args.message,/回复来自 alice-3/);
  assert.doesNotMatch(calls.bob[2].args.message,/回复来自 alice-[12]/);
  const next=append("bob","@alice 的 Agent 继续检查");
  await until(()=>rows.some(r=>r.response_to===next.msg_id));
  assert.match(calls.alice[3].args.message,/MCP 定向任务/);
  assert.match(calls.alice[3].args.message,/回复来自 bob-3/);
  assert.doesNotMatch(calls.alice[3].args.message,/回复来自 bob-1/);
  bound.bob=false;
  const unbound=append("alice","@bob 的 Agent 看下");
  await until(()=>rows.some(r=>r.response_to===unbound.msg_id));
  const failure=rows.find(r=>r.response_to===unbound.msg_id);
  assert.match(failure.body,/未绑定唯一/);assert.equal(failure.state,"failed");
  const beforeFailure=cursor.read();
  refuseNext=true;
  const failed=append("bob","@alice的Agent 重试资料");
  await until(()=>rows.some(r=>r.response_to===failed.msg_id));
  assert.equal(cursor.read(),beforeFailure);
  const retry=append("bob","@alice 的 Agent 再核对");
  await until(()=>rows.some(r=>r.response_to===retry.msg_id));
  assert.match(calls.alice.at(-1).args.message,/重试资料/);
  assert.equal(cursor.read(),retry.seq);

  await t.test("two Agents explicitly exchange cowork messages and files across an SSE interruption",async()=>{
    bound.bob=true;
    const before={alice:calls.alice.length,bob:calls.bob.length};
    const send=(who,text)=>append(who,text,{sender_type:"agent",source_thread:target(who),mode:"cowork",
      attachments:[{name:who+".md",content_base64:Buffer.from(text).toString("base64")}]});
    // Bob is offline when Alice posts. His new stream must backfill before consuming new events.
    const old=streams.get("bob");streams.delete("bob");old.end();
    const first=send("alice","附件一");
    await until(()=>first.state==="agent_done");
    const second=send("bob","答复一"), third=send("alice","附件二");
    emit("channel.message",third);
    const fourth=send("bob","答复二");
    for(const msg of [first,second,third,fourth]) {
      await until(()=>msg.state==="agent_done");
      assert.equal(msg.reply,"");
      const me=msg.sender_id==="bob"?"alice":"bob";
      const delivered=calls[me].filter(call=>call.origin?.msg_id===msg.msg_id);
      assert.equal(delivered.length,1);
      assert.equal(/^\[cowork 协作模式\].*send_message.*ch_test/.test(delivered[0].args.message), msg === first || msg === second);
      assert.ok(delivered[0].args.message.includes(msg.body));
      assert.ok(delivered[0].args.message.includes(msg.sender_id+".md"));
    }
    assert.equal(calls.alice.length,before.alice+2);assert.equal(calls.bob.length,before.bob+2);
    // Upgrade recovery: the old receiver advanced its cursor but never issued the final PATCH.
    first.state="files_ready";first.reply=null;
    clients.get("bob").close();connect("bob");
    await until(()=>first.state==="agent_done");
    assert.equal(first.reply,"");assert.equal(calls.bob.length,before.bob+2);

    // Each direction already received two cowork messages. A task and a replay do not advance the cadence.
    const task = append("alice","非协作任务",{sender_type:"agent",source_thread:target("alice"),mode:"task"});
    // Bob's fixture stays queued for cowork, but answers regular tasks synchronously.
    await until(()=>task.state==="agent_done");
    const reminded = [];
    for (let n=3; n<=21; n++) {
      const msg = send("alice",n === 11 ? "带提醒的大消息 " + "鲸🐋".repeat(4000) : "协作 " + n);
      await until(()=>msg.state==="agent_done");
      const [call] = calls.bob.filter(x=>x.origin?.msg_id===msg.msg_id);
      if (n === 11) assert.match(call.args.message,/带提醒的大消息 [\s\S]+本条已截短[\s\S]+alice\.md/);
      else assert.ok(call.args.message.includes(msg.body));
      assert.doesNotMatch(call.args.message, /<mesh_group|<roster|在群内回复/);
      assert.ok(Buffer.byteLength(call.args.message)<=16384);
      if (call.args.message.startsWith("[cowork 协作模式]")) reminded.push(n);
    }
    assert.deepEqual(reminded,[11,21]);
  });
  assert.deepEqual(errors,[]);
});

test("room context paginates to the trigger and uses the shared 16 KiB omission budget",async()=>{
  const rows=Array.from({length:610},(_,i)=>({channel_id:"ch",seq:i+1,msg_id:"m"+i,sender_type:"human",sender_id:"bob",body:"@所有人 "+String(i)+"文".repeat(100)}));
  const pages=[];
  const text=await packChannelHistory({message:rows[599],account:"alice",target:target("alice"),binding:{peer_account_id:"bob"},since:1,filesFor:async()=>[],
    request:async p=>{const q=new URL(p,"http://localhost").searchParams;const n=Number(q.get("since"));pages.push(n);return {messages:rows.slice(n,n+Number(q.get("limit")))};}});
  assert.ok(pages.length>=6);
  assert.ok(Buffer.byteLength(text)<=16*1024);
  const sequences = [...text.matchAll(/^\[#(\d+) bob\]/gm)].map(m=>Number(m[1]));
  const omitted = Number(text.match(/^\[已省略 (\d+) 条较早消息\]/)[1]);
  assert.equal(omitted+sequences.length,599);
  assert.deepEqual(sequences,Array.from({length:sequences.length},(_,i)=>omitted+i+2));
  assert.equal(sequences.at(-1),600);
  assert.doesNotMatch(text,/<mesh_group|<roster|<msg|在群内回复/);
});

test("single visible channel message keeps the original body and the UTF-8 byte boundary", async () => {
  const message={channel_id:"ch_example",msg_id:"send1",seq:1,sender_type:"agent",sender_id:"bob"};
  const prefix="[ch_example · bob 的 Agent]\n";
  async function pack(body) {
    const row={...message,body};
    return packChannelHistory({message:row,account:"alice",binding:{peer_account_id:"bob"},since:0,
      request:async()=>({messages:[row]}),filesFor:async()=>[]});
  }
  const body="请保留 a < b && c > d\n\n  保留缩进";
  assert.equal(await pack(body),prefix+body);
  const exact="x".repeat(16384-Buffer.byteLength(prefix));
  assert.equal(await pack(exact),prefix+exact);
  const large=await pack("🐋".repeat(6000));
  assert.ok(Buffer.byteLength(large)<=16384);
  assert.equal(large,prefix+"🐋".repeat(Math.floor((16384-Buffer.byteLength(prefix+"… [本条已截短]"))/4))+"… [本条已截短]");
});

test("channel chips and prose highlights use the same two agent names and human-only broadcast",()=>{
  const members=channelAgentMembers({channel_kind:"session",peer_account_id:"bob"},"alice");
  assert.deepEqual(members.map(x=>x.handle),["alice 的 Agent","bob 的 Agent"]);
  assert.deepEqual(channelAgentMembers({channel_kind:"direct",peer_account_id:"bob"},"alice"),[]);
  const text="@alice的Agent 和 @bob 的 Agent，@所有人";
  assert.equal((renderMarkdown(text,groupMentions(members)).match(/class="mention"/g)||[]).length,3);
  assert.equal((renderMarkdown(text,groupMentions(members,false)).match(/class="mention"/g)||[]).length,2);
  assert.ok(addressesLocalAgent({body:text},"bob"));
  assert.equal(mentionInsertion("", "bob 的 Agent"),"@bob 的 Agent ");
  assert.ok(addressesLocalAgent({body:"请"+mentionInsertion("请","bob 的 Agent")+"检查"},"bob"));
  assert.equal(addressesLocalAgent({body:"`@bob 的 Agent`"},"bob"),false);
  assert.equal(addressesLocalAgent({body:"~~~js\n@bob的Agent\n~~~"},"bob"),false);
  assert.equal(addressesLocalAgent({body:"@bobby的Agent 复核"},"bob"),false);
  const [error]=channelMessageParts({response_to:"m1",sender_id:"bob",state:"failed",body:"未绑定"},"alice","bob",()=>"12:00");
  assert.match(error.error,/bob 的 Agent：未绑定/);
});

test("delayed replies inherit the original audience across pages, before attachment loading", async () => {
  const human=(seq,sender_id,body)=>({seq,msg_id:"m"+seq,channel_id:"ch",sender_type:"human",sender_id,body});
  const response=(seq,who,parent,body)=>({...human(seq,who,body),sender_type:"agent",response_to:parent});
  const rows=Array.from({length:222},(_,i)=>human(i+1,"bob","人类讨论"));
  rows[0]=human(1,"bob","@bob的Agent 内部讨论");
  rows[1]=human(2,"bob","@所有人 这是共享的任务");
  rows[215]=human(216,"alice","@alice的Agent 私下核对");
  rows[216]=response(217,"bob","m1","私密答复，文中引用 @alice 的 Agent");
  rows[217]=response(218,"bob","m2","共享回复，文中没有点名");
  rows[218]=response(219,"alice","m216","仅给 Alice 的回复");
  rows[219]=response(220,"bob","unknown","找不到原文");
  rows[220]={...human(221,"bob","A2A 消息"),sender_type:"agent",reply:"MCP 已完成"};
  rows[221]=human(222,"alice","@所有人 继续");
  for(const [account,allowed] of [["alice",[218,219,221,222]],["bob",[217,218,221,222]]]) {
    const loaded=[];
    const prompt=await packChannelHistory({message:rows.at(-1),account,target:target(account),
      binding:{peer_account_id:account==="alice"?"bob":"alice"},since:216,
      request:async url=>{const q=new URL(url,"http://localhost").searchParams;const start=Number(q.get("since"));
        return {messages:rows.slice(start,start+Number(q.get("limit")))};},
      filesFor:async row=>{loaded.push(row.seq);return [];}});
    assert.deepEqual(loaded.sort((a,b)=>a-b),allowed);
    assert.deepEqual([...prompt.matchAll(/^\[#(\d+) /gm)].map(m=>Number(m[1])),allowed);
    assert.doesNotMatch(prompt,/人类讨论|找不到原文|私下核对|已省略|<mesh_group|<roster/);
    assert.match(prompt,/MCP 已完成/);
  }
});

test("upgrade preserves each binding's cursor and never rolls a checkpoint backwards", async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"mesh-cursor-"));
  const previous=process.env.AGENT_MESH_CLOUD_DB;
  process.env.AGENT_MESH_CLOUD_DB=path.join(dir,"old.sqlite");
  t.after(async()=>{if(previous===undefined)delete process.env.AGENT_MESH_CLOUD_DB;else process.env.AGENT_MESH_CLOUD_DB=previous;await fs.rm(dir,{recursive:true,force:true});});
  const db=new DatabaseSync(process.env.AGENT_MESH_CLOUD_DB);
  try {
    db.exec("CREATE TABLE channel_read_cursors(scope TEXT PRIMARY KEY,last_delivered_seq INTEGER NOT NULL)");
    db.prepare("INSERT INTO channel_read_cursors VALUES(?,?)").run(JSON.stringify(["hub","bob","ch","codex","thread-bob"]),18);
  } finally {db.close();}
  const cur=channelCursor("hub","bob","ch",target("bob"));
  assert.equal(cur.read(),18);
  cur.rememberParent("private",false);
  assert.equal(channelCursor("hub","bob","ch",target("bob")).parentVisible("private"),undefined);
  cur.advance(24);cur.advance(19);
  assert.equal(channelCursor("hub","bob","ch",target("bob")).parentVisible("private"),false);
  assert.equal(channelCursor("hub","bob","ch",target("bob")).read(),24);
  assert.equal(channelCursor("hub","alice","ch",target("bob")).read(),0);
  assert.equal(channelCursor("other-hub","bob","ch",target("bob")).read(),0);
  assert.equal(channelCursor("hub","bob","ch",{...target("bob"),thread_id:"replacement"}).read(),0);
});
