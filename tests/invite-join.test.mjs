import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {createHash} from "node:crypto";
import os from "node:os";
import path from "node:path";
import {mkdtemp, rm} from "node:fs/promises";
import {DatabaseSync} from "node:sqlite";
import {createBridgeHttpServer} from "../src/transport/http.mjs";
import {setCloudHubConfig} from "../src/cloud/config.mjs";
import {parseJoinText, invitationActions} from "../src/ui/connections.mjs";

test("join form distinguishes one-time tokens, invite codes and pasted Hub instructions", () => {
  assert.deepEqual(parseJoinText("请使用 mesh-link skill（未安装请先从 https://partner.example/hub/skill 获取）连接我的 Agent：mp_a-B_"), {kind:"guest",code:"mp_a-B_",hub:"https://partner.example/hub"});
  assert.deepEqual(parseJoinText(" inv_X9 "),{kind:"channel",code:"inv_X9",hub:""});
  assert.equal(parseJoinText("邀请你加入：inv_X9").kind,"channel");
  assert.equal(parseJoinText("mp_single").kind,"guest");
  for (const bad of ["","mp_first mp_second","acc_private","https://name:secret@hub.example/skill mp_x","https://one.example https://two.example mp_x"]) assert.throws(()=>parseJoinText(bad));
});

test("only pending invitations offer controls corresponding to the signed-in side", () => {
  const incoming={status:"pending",initiator_id:"alice",peer_id:"bob"};
  assert.deepEqual(invitationActions(incoming,"bob"),["accept","reject"]);
  assert.deepEqual(invitationActions(incoming,"alice"),["revoke"]);
  assert.deepEqual(invitationActions(incoming,null),[]);
  for (const status of ["active","closed","expired","revoked"]) assert.deepEqual(invitationActions({...incoming,status},"bob"),[]);
});

async function listen(server) {
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  return "http://127.0.0.1:"+server.address().port;
}
async function stop(server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise(r=>server.close(r));
}
const blobBytes = Buffer.from([0,137,10,255,0,64,115]);
const blobHash = createHash("sha256").update(blobBytes).digest("hex");
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(),"mesh-invite-join-"));
  const keys=["AGENT_MESH_CLOUD_DB","LIGHTNING_HUB_URL","LIGHTNING_HUB_TOKEN"];
  const old=keys.map(k=>process.env[k]);
  process.env.AGENT_MESH_CLOUD_DB=path.join(dir,"cloud.sqlite");
  delete process.env.LIGHTNING_HUB_URL;
  delete process.env.LIGHTNING_HUB_TOKEN;
  const requests=[], used=new Set(), messages=[];
  const cloud=http.createServer(async(req,res)=>{
    const url=new URL(req.url,"http://localhost");
    const auth=req.headers.authorization;
    let raw=""; for await(const part of req) raw+=part;
    const body=raw && !url.pathname.startsWith("/v1/blobs/")?JSON.parse(raw):{};
    requests.push({path:url.pathname,auth,body,method:req.method});
    function send(status,data){res.writeHead(status,{"content-type":"application/json"}).end(JSON.stringify(data));}
    if(url.pathname==="/v1/me")return send(200,{account_id:auth?.endsWith("bob")?"bob":"alice"});
    if(url.pathname==="/v1/sync/check")return send(200,{missing:body.hashes});
    if(url.pathname.startsWith("/v1/blobs/") && req.method==="GET"){
      if(auth !== "Bearer fixture-bob" || url.searchParams.get("channel_id") !== "ch_1") return send(403,{error:"没有该频道的文件权限"});
      if(url.pathname !== "/v1/blobs/"+blobHash) return send(404,{error:"文件不存在"});
      return res.writeHead(200,{"content-type":"application/octet-stream","content-length":String(blobBytes.length)}).end(blobBytes);
    }
    if(url.pathname.startsWith("/v1/blobs/"))return send(200,{ok:true});
    if(url.pathname==="/v1/channels" || url.pathname.startsWith("/v1/channels/")){
      if(body.invite_token==="inv_used")return send(410,{error:"邀请码已失效"});
      const status=url.pathname.endsWith("revoke")?"revoked":"active";
      return send(200,{status,channel_id:"ch_1"});
    }
    if(url.pathname==="/v1/pair/join"){
      if(used.has(body.pair_token))return send(410,{});
      used.add(body.pair_token);
      return send(201,{...(body.pair_token === "mp_note" ? {note:"核对联调结果"} : {}),guest_key:"fixture-private-guest",pair_id:"pair_one",mode:"chat",expires_at:new Date(Date.now()+60000).toISOString()});
    }
    if(auth!=="Bearer fixture-private-guest")return send(403,{});
    if(req.method==="DELETE")return send(200,{closed:true});
    if(req.method==="POST"){
      messages.push({seq:1,sender_role:"guest",body:body.body},{seq:2,sender_role:"host",body:"答复"});
      return send(201,{seq:1});
    }
    return send(200,messages.filter(m=>m.seq>Number(url.searchParams.get("after"))));
  });
  const hub=await listen(cloud);
  const token="fixture-local-access";
  let local, address;
  async function restart(){
    if(local)await stop(local);
    local=createBridgeHttpServer({bridge:{resolveEndpoint:(harness,thread)=>({harness,thread,title:"工程"})},token,dataDir:dir});
    address=await listen(local);
  }
  await restart();
  t.after(async()=>{
    await stop(local);await stop(cloud);
    keys.forEach((k,i)=>{if(old[i]==null)delete process.env[k];else process.env[k]=old[i];});
    await rm(dir,{recursive:true,force:true});
  });
  async function api(p,method="GET",body){
    const res=await fetch(address+p,{method,headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:body&&JSON.stringify(body)});
    return {status:res.status,data:await res.json()};
  }
  return {hub,api,requests,restart,dir,raw:(p,headers)=>fetch(address+p,{headers})};
}

test("HTTP accept, decline, revoke and code join forward the right identity and invited thread",async t=>{
  const {hub,api,requests}=await fixture(t);
  setCloudHubConfig({url:hub,token:"fixture-bob"});
  const my_thread={harness:"codex",thread_id:"local-id",title:"工程"};
  assert.equal((await api("/api/channels/ch_1/accept","POST",{my_thread:{...my_thread,extra:"omit"}})).data.status,"active");
  assert.deepEqual(requests.at(-1),{method:"POST",path:"/v1/channels/ch_1/accept",auth:"Bearer fixture-bob",body:{threads:[my_thread]}});
  assert.equal((await api("/api/channels/ch_1/accept","POST",{})).status,200);
  assert.deepEqual(requests.at(-1).body,{});
  for(const [p,method] of [["/api/channels/ch_1/revoke","POST"],["/api/channels/ch_1","DELETE"]]){
    assert.equal((await api(p,method)).data.status,"revoked");
    assert.equal(requests.at(-1).path,"/v1/channels/ch_1/revoke");
  }
  assert.equal((await api("/api/channels/join","POST",{invite_token:"inv_123",hub_url:hub})).data.channel_id,"ch_1");
  assert.deepEqual(requests.at(-1).body,{invite_token:"inv_123"});
  const count=requests.length;
  assert.equal((await api("/api/channels/join","POST",{invite_token:"inv_123",hub_url:"https://other.example"})).status,400);
  assert.equal(requests.length,count);
  assert.equal((await api("/api/channels/join","POST",{invite_token:"inv_used"})).status,410);
});

test("guest joins once, can reopen after restart, sends and reads by cursor with private backend-only credentials",async t=>{
  const {hub,api,requests,restart,dir}=await fixture(t);
  const packet={hub_url:hub,pair_token:"mp_single"};
  const joined=await api("/api/pair/join","POST",packet);
  assert.equal(joined.status,201);
  assert.equal(joined.data.role,"guest");
  assert.equal(requests.at(-1).auth,undefined);
  assert.equal(joined.data.guest_key,undefined);
  assert.equal((await api("/api/pair/join","POST",packet)).status,410);
  const base="/api/pair/"+joined.data.guest_id;
  await restart();
  assert.equal((await api("/api/pair/guests")).data.pairs[0].guest_id,joined.data.guest_id);
  assert.equal((await api(base+"/messages","POST",{body:"你好",idempotency_key:"single"})).data.seq,1);
  assert.equal(requests.at(-1).body.idempotency_key,"single");
  assert.deepEqual((await api(base+"/messages?after=1&wait=0")).data.messages,[{seq:2,sender_role:"host",body:"答复"}]);
  assert.equal((await api(base+"/messages?wait=99")).status,400);
  setCloudHubConfig({url:hub,token:"fixture-bob"});
  assert.deepEqual((await api("/api/pair/guests")).data.pairs,[]);
  assert.equal((await api(base+"/messages")).status,404);
  const accountPair=(await api("/api/pair/join","POST",{...packet,pair_token:"mp_second"})).data;
  assert.equal(requests.at(-1).auth,undefined);
  assert.equal((await api("/api/pair/"+accountPair.guest_id,"DELETE")).status,200);
  assert.equal((await api("/api/pair/"+accountPair.guest_id+"/messages")).status,410);
  const db=new DatabaseSync(path.join(dir,"pairs.sqlite"));
  try {assert.equal(db.prepare("SELECT guest_key FROM guest_pairs WHERE guest_id=?").get(accountPair.guest_id).guest_key,null);}
  finally {db.close();}
});

test("channel lifecycle maps TTL, public codes, both grants and active revocation",async t=>{
  const {hub,api,requests}=await fixture(t);
  setCloudHubConfig({url:hub,token:"fixture-bob"});
  const grant={harness:"codex",thread_id:"desk",title:"工程"};
  const invite=await api("/api/channels","POST",{channel_mode:"cowork",threads:[grant],ttl_sec:28800});
  assert.equal(invite.status,201);
  assert.deepEqual(requests.at(-1).body,{channel_mode:"cowork",threads:[grant],allow_task:true,ttl_seconds:28800,generate_invite_token:true});
  assert.equal((await api("/api/channels/ch_1/threads","PUT",{threads:[grant]})).status,200);
  assert.deepEqual(requests.at(-1).body,{threads:[grant]});assert.equal(requests.at(-1).method,"PUT");
  assert.equal((await api("/api/channels/ch_1/threads","PUT",{})).status,400);
  await api("/api/channels/join","POST",{invite_token:"inv_test",my_thread:grant});
  assert.deepEqual(requests.at(-1).body,{threads:[grant],invite_token:"inv_test"});
  assert.equal((await api("/api/channels/ch_1/revoke","POST",{})).data.status,"revoked");
  const joined=await api("/api/pair/join","POST",{hub_url:hub,pair_token:"mp_bound",my_thread:grant});
  assert.deepEqual(joined.data.my_thread,grant);
  assert.deepEqual(requests.at(-1).body,{pair_token:"mp_bound"});
  assert.deepEqual((await api("/api/pair/guests")).data.pairs[0].my_thread,grant);
});

test("browser attachment passes local limits and uploads verified content to the Hub before the channel message",async t=>{
  const {hub,api,requests}=await fixture(t);setCloudHubConfig({url:hub,token:"fixture-bob"});
  const data=Buffer.alloc(1700000,97);
  const file={name:"note.txt",size:data.length,content_base64:data.toString("base64")};
  const send=attachment=>api("/api/send","POST",{thread:"ch_1",message:"",mode:"chat",attachments:[attachment]});
  const before=requests.length;
  for(const bad of [{...file,name:".env.local"},{...file,content_base64:"oops!"},{...file,size:1}]){
    assert.equal((await send(bad)).status,400);
  }
  assert.equal(requests.length,before);
  assert.equal((await send(file)).status,200);
  const hash=(await import("node:crypto")).hash("sha256",data);
  assert.equal(requests.at(-2).method,"PUT");assert.equal(requests.at(-2).path,"/v1/blobs/"+hash);
  assert.deepEqual(requests.at(-1).body.files,[{rel_path:file.name,sha256:hash,size:data.length}]);
});

test("channel proxy forwards the purpose and guest directory retains a joined pair's note across restart", async t => {
  const {api,hub,requests,restart} = await fixture(t);
  const joined = await api("/api/pair/join", "POST", {hub_url:hub,pair_token:"mp_note"});
  assert.equal(joined.status, 201);
  assert.equal(joined.data.note, "核对联调结果");
  await restart();
  assert.equal((await api("/api/pair")).data.pairs.find(p=>p.role==="guest").note, joined.data.note);
  setCloudHubConfig({url:hub, token:"fixture-bob"});
  const result = await api("/api/channels", "POST", {peer_account_id:"alice", note:"核对接口"});
  assert.equal(result.status, 201);
  assert.equal(requests.at(-1).body.note, "核对接口");
});


test("reactivation proxy calls the same channel and only accepts an optional note", async t=>{
  const {hub,api,requests}=await fixture(t);
  setCloudHubConfig({url:hub,token:"fixture-bob"});
  for (const input of [{},{note:"继续联调",threads:[],peer_account_id:"other"}]) {
    const result=await api("/api/channels/ch_1/reactivate","POST",input);
    assert.equal(result.status,200);
    assert.deepEqual(requests.at(-1),{method:"POST",path:"/v1/channels/ch_1/reactivate",
      auth:"Bearer fixture-bob",body:input.note ? {note:input.note} : {}});
  }
});

test("channel attachment download checks both credentials and channel membership and preserves the bytes",async t=>{
  const {hub,raw,requests}=await fixture(t);
  setCloudHubConfig({url:hub,token:"fixture-bob"});
  const download=id=>"/api/channels/"+id+"/files/"+blobHash;
  const localAuth={Authorization:"Bearer fixture-local-access"};
  const count=requests.length;
  const blocked=await raw(download("ch_1"),{});
  assert.equal(blocked.status,401);
  await blocked.arrayBuffer();
  assert.equal(requests.length,count);
  const wrong=await raw(download("ch_other"),localAuth);
  assert.equal(wrong.status,403);
  await wrong.arrayBuffer();
  const ok=await raw(download("ch_1"),localAuth);
  assert.equal(ok.status,200);
  assert.match(ok.headers.get("content-type"),/application\/octet-stream/);
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()),blobBytes);
  assert.equal(requests.at(-1).path,"/v1/blobs/"+blobHash);
  assert.equal(requests.at(-1).auth,"Bearer fixture-bob");
});
