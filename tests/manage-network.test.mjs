import test from "node:test";
import assert from "node:assert/strict";
import {createNetworkManager} from "../src/cloud/manage-network.mjs";
import {listFriends, peerAutoConnect, postDirectAgentMessage} from "../src/cloud/routing.mjs";

function fixture(t) {
  const cfg = {url:"http://test.invalid", token:"test-only"};
  const source = {harness:"codex", thread_id:"super"};
  const alice = {peer_account_id:"alice",status:"accepted"};
  const settings = {autoAcceptPeers:{}};
  const channels = [
    {channel_id:"ch_in",channel_kind:"session",channel_mode:"cowork",initiator_id:"alice",peer_id:"bob",peer_account_id:"alice",status:"pending"},
    {channel_id:"ch_other",channel_kind:"session",channel_mode:"chat",initiator_id:"eve",peer_id:"bob",peer_account_id:"eve",status:"active"},
    {channel_id:"ch_dm",channel_kind:"direct",initiator_id:"bob",peer_id:"alice",peer_account_id:"alice",status:"active"},
  ];
  const rows = ["public","private","super"].map(thread_id => ({harness:"codex",thread_id,title:thread_id+" title"}));
  const state = {
    ctx:{origin:"owner"}, requests:[], fresh:[], pairs:[], friends:[alice], incoming:[], grants:[],
    capabilities:{friends:true,direct_super_agent:true,instant_direct:true}, friendStatus:200,
  };
  const bridge = {
    listThreads:async()=>({threads:rows}),
    resolveEndpoint:async(h,ref)=>{
      const row=rows.find(x=>x.thread_id===ref || x.title===ref);
      if (!row) throw Error("unavailable");
      return {harness:h,thread:row.thread_id,label:row.title};
    },
    createThread:async a=>{state.fresh.push(a);return {harness:a.harness,thread_id:"new",title:a.title,status:"running"};},
  };
  const superAgent = {
    listPublicThreads:async()=>rows.filter(row=>row.thread_id==="public"),
    getConfig:()=>settings,
    activeContext:()=>state.ctx,
    hasFullAccess:peer=>peer==="alice" && !state.ctx?.signal?.aborted,
    fullAccessSignal:()=>state.ctx.signal,
    matches:s=>s?.harness==="codex" && s.thread_id==="super",
    assertPublicThread:(_,id)=>{if (id==="super" || id==="private") throw Object.assign(Error("非公开会话"),{status:403});},
  };
  t.mock.method(globalThis,"fetch",async(url,opts={})=>{
    const path = new URL(url).pathname, method = opts.method || "GET";
    const data = opts.body ? JSON.parse(opts.body) : null;
    state.requests.push({path,method,data});
    function json(value,status=200){return Response.json(value,{status});}
    if (path === "/v1/me") return json({account_id:"bob"});
    if (path === "/v1/capabilities") return state.capabilities ? json(state.capabilities) : json({},404);
    if (path === "/health") return json({channel_kinds:["session","direct"]});
    if (path === "/v1/full-access") return json({granted_to:[{peer_account_id:"alice"}]});
    if (path === "/v1/friends") return json({friends:state.friends,incoming:state.incoming,outgoing:[]},state.friendStatus);
    if (path.startsWith("/v1/friends/")) return json({status:"pending"});
    if (path === "/v1/channels" && method==="GET") return json({channels});
    if (path === "/v1/channels" && method==="POST") return json(data.channel_kind==="direct" ? channels[2] : {...channels[0],...data},201);
    if (path === "/v1/groups" && method==="GET") return json({rooms:[{room_id:"cgrp_1",my_status:"pending",members:[rows[1]]}]});
    if (path === "/v1/groups" || path.startsWith("/v1/groups/")) return json({room_id:"cgrp_1",members:[rows[1]]});
    if (path.endsWith("/bindings")) return json({my_threads:state.grants});
    if (path.endsWith("/messages")) return json({...data,msg_id:"msg_1"},201);
    if (path.startsWith("/v1/channels/")) return json(channels.find(c=>path.includes(c.channel_id)) || {});
    throw Error("unexpected request: "+path);
  });
  const manage = createNetworkManager({bridge,superAgent,getConfig:()=>cfg,
    guestOwner:async()=>"test-bob",pairHost:()=>({
      create:async args=>{state.pairs.push(args);return {pair_token:"mp_test"};},
      join:async(args,owner)=>{state.pairs.push({args,owner});return {guest_id:"guest_test"};},
    }),
  });
  const run=(args,caller=source)=>manage(caller,args);
  const postRequests=()=>state.requests.filter(r=>r.method!=="GET");
  return {cfg,state,settings,run,postRequests};
}


test("full access permits delegated networking but cannot change the security policy or outlive the current grant",async t=>{
  const {cfg,run,state,postRequests} = fixture(t);
  state.capabilities.full_access = true;
  const controller = new AbortController();
  state.ctx = {origin:"remote",full_access:true,peer_account_id:"alice",account_id:"bob",hub_url:cfg.url,
    channel_id:"ch_dm",relay_hop:1,signal:controller.signal};
  const threads = [{harness:"codex",thread_id:"public"}];
  const status = await run({action:"status"});
  assert.ok(status.connections.some(row=>row.channel_id==="ch_other"));
  assert.equal(status.group_invitations.length,1);
  await run({action:"create_connection",peer_account_id:"eve",threads});
  await run({action:"respond_connection",channel_id:"ch_other",operation:"revoke"});
  await run({action:"respond_connection",channel_id:"ch_other",operation:"reactivate"});
  await run({action:"respond_connection",channel_id:"ch_other",operation:"bind",threads});
  await run({action:"pair_code",operation:"create",threads});
  await run({action:"manage_group",operation:"create",title:"协作",threads});
  await run({action:"direct_message",peer_account_id:"alice",message:"完成"});
  assert.equal(postRequests().at(-1).data.relay_hop,2);
  const count = postRequests().length;
  state.ctx.relay_hop = 2;
  for (const args of [
    {action:"direct_message",peer_account_id:"alice",message:"禁止继续接力"},
    {action:"friend",operation:"remove",peer_account_id:"alice"},
    {action:"status",privateSessions:[]},
    {action:"configure",fullAccessPeers:{}},
    {action:"pair_code",operation:"create",threads:[{harness:"codex",thread_id:"private title"}]},
    {action:"create_connection",peer_account_id:"eve",threads:[{harness:"codex",thread_id:"super"}]},
    {action:"manage_group",operation:"create",threads:[{harness:"codex",thread_id:"private"}]},
  ]) await assert.rejects(run(args),{status:403});
  state.friends = [];
  await assert.rejects(run({action:"respond_connection",operation:"revoke",channel_id:"ch_other"}),{status:403});
  state.friends = [{peer_account_id:"alice",status:"accepted"}];
  controller.abort();
  await assert.rejects(run({action:"status"}),{status:403});
  assert.equal(postRequests().length,count);
});

test("friends discovery safely downgrades a missing capability or missing endpoint",async t=>{
  const {cfg,state} = fixture(t);
  const empty={friends:[], incoming:[], outgoing:[], supported:false};
  assert.deepEqual(await listFriends(null),empty);
  state.capabilities = null;
  assert.deepEqual(await listFriends(cfg),empty);
  assert.ok(!state.requests.some(r=>r.path==="/v1/friends"));
  state.capabilities = {friends:true};state.friendStatus=404;
  assert.deepEqual(await listFriends(cfg),empty);
  state.friendStatus=503;
  await assert.rejects(listFriends(cfg),{status:503});
  assert.equal(peerAutoConnect({autoAcceptPeers:{alice:false}}, {friends:state.friends}, "alice"),false);
  assert.equal(peerAutoConnect({autoAcceptPeers:{guest:true}}, empty, "guest"),true);
});

test("only the bound Super Agent acting in a live authorized turn can operate",async t=>{
  const {state,run,postRequests} = fixture(t);
  await assert.rejects(run({action:"status"},{harness:"codex",thread_id:"ordinary"}),{status:403});
  state.ctx=null;
  await assert.rejects(run({action:"status",source_thread:"super"}),{status:403});
  state.ctx={origin:"remote",peer_account_id:"alice",auto_connect:false};
  for(const [action,operation] of [["respond_connection","accept"],["create_connection"],["respond_connection","bind"],
    ["friend","accept"],["pair_code","join"],["manage_group","accept"],["direct_message"]]) {
    await assert.rejects(run({action,operation,auto_connect:true}),{status:403});
  }
  assert.deepEqual(postRequests(),[]);
});

test("status, session, group, and pair actions cannot list or bind private and dedicated sessions by alias",async t=>{
  const {run,state,postRequests} = fixture(t);
  state.incoming=[{peer_account_id:"carol",status:"pending"}];
  const status=await run({action:"status"});
  assert.equal(status.incoming[0].auto_connect,false);
  assert.deepEqual(status.public_threads.map(t=>t.thread_id),["public"]);
  assert.ok(!JSON.stringify(status).includes("private title"));
  assert.deepEqual(status.contacts.map(c=>[c.peer_account_id,c.auto_connect]),[["alice",true],["carol",false],["eve",false]]);
  for(const id of ["private","super"]) {
    const threads=[{harness:"codex",thread_id:id+" title"}];
    for(const args of [
      {action:"create_connection",peer_account_id:"alice"},
      {action:"respond_connection",channel_id:"ch_in",operation:"accept"},
      {action:"manage_group",operation:"create",title:"联调"},
      {action:"pair_code",operation:"create"},
    ]) await assert.rejects(run({...args,threads}),{status:403});
  }
  state.grants=[{harness:"codex",thread_id:"private"}];
  await assert.rejects(run({action:"respond_connection",channel_id:"ch_in",operation:"accept"}),{status:403});
  assert.deepEqual(postRequests(),[]);
});

test("remote grants are scoped to the same peer, live friendship policy, and permitted session operations",async t=>{
  const {run,settings,state,postRequests}=fixture(t);
  state.ctx={origin:"remote",auto_connect:true,peer_account_id:"alice",account_id:"bob"};
  const threads=[{harness:"codex",thread_id:"public title"}];
  await assert.rejects(run({action:"create_connection",peer_account_id:"eve",threads}),{status:403});
  await assert.rejects(run({action:"respond_connection",operation:"bind",channel_id:"ch_other",threads}),{status:403});
  await assert.rejects(run({action:"direct_message",peer_account_id:"alice",message:"@alice 回信"}),{status:403});
  settings.autoAcceptPeers.alice=false;
  await assert.rejects(run({action:"respond_connection",operation:"accept",channel_id:"ch_in",threads}),{status:403});
  delete settings.autoAcceptPeers.alice;
  await run({action:"respond_connection",operation:"accept",channel_id:"ch_in",threads,initial_message:"开始协作"});
  assert.deepEqual(postRequests().map(r=>r.path),["/v1/channels/ch_in/accept","/v1/channels/ch_in/messages"]);
  assert.deepEqual(postRequests()[1].data.source_thread,{harness:"codex",thread_id:"public"});
});

test("the owner can create public work, message a direct peer, join pairs and manage groups and friends",async t=>{
  const {run,state,postRequests,cfg}=fixture(t);
  const threads=[{harness:"codex",thread_id:"public title",handle:"helper"}];
  await run({action:"create_connection",peer_account_id:"alice",threads:[{kind:"new",harness:"codex",title:"联调",message:"ignored"}]});
  assert.ok(!state.fresh[0].message.includes("ignored"));
  assert.equal(postRequests().at(-1).data.channel_mode,"cowork");
  assert.equal(postRequests().at(-1).data.threads[0].thread_id,"new");
  state.ctx={origin:"owner",relay_hop:0,channel_id:"ch_dm"};
  await run({action:"direct_message",peer_account_id:"alice",message:"@alice 的 Agent 联调"});
  assert.deepEqual(postRequests().at(-1).data,{sender_type:"agent",mode:"chat",body:"@alice 的 Agent 联调",relay_hop:1});
  await postDirectAgentMessage("ch_dm",{body:"等待重试",response_to:"msg_1",relay_hop:2,response_failed:true},cfg);
  assert.equal(postRequests().at(-1).data.state,"failed");
  await assert.rejects(postDirectAgentMessage("ch_in",{body:"x"},cfg),{status:403});
  await assert.rejects(postDirectAgentMessage("ch_dm",{body:"x",relay_hop:3},cfg),{status:403});
  await run({action:"pair_code",operation:"create",threads});
  await run({action:"pair_code",operation:"join",token:"mp_example",threads});
  assert.equal(state.pairs[0].thread,"public");assert.equal(state.pairs[1].args.my_thread.thread_id,"public");
  await run({action:"pair_code",operation:"join",token:"inv_example",threads});
  assert.equal(postRequests().at(-1).data.threads[0].thread_id,"public");
  const room=await run({action:"manage_group",operation:"create",title:"测试",invite_accounts:["alice"],threads});
  assert.equal(room.room_id,"cgrp_1");assert.ok(!("members" in room));
  assert.equal(postRequests().at(-1).data.agents[0].handle,"helper");
  await run({action:"manage_group",operation:"accept",room_id:"cgrp_1",threads});
  assert.equal(postRequests().at(-1).path,"/v1/groups/cgrp_1/accept");
  for(const operation of ["request","accept","reject"]) await run({action:"friend",operation,peer_account_id:"alice"});
  assert.deepEqual(postRequests().slice(-3).map(r=>r.path),["/v1/friends/request","/v1/friends/alice/accept","/v1/friends/alice/reject"]);
});

test("switching Hub accounts during direct-channel verification cancels the old receipt before POST",async t=>{
  const controller = new AbortController();
  const paths = [];
  t.mock.method(globalThis,"fetch",async (url,{signal})=>{
    assert.ok(signal instanceof AbortSignal);
    paths.push(new URL(url).pathname);
    if (url.endsWith("/capabilities")) return Response.json({direct_super_agent:true});
    controller.abort();
    assert.equal(signal.aborted,true);
    return Response.json({channel_kind:"direct"});
  });
  const receipt = {body:"done",response_to:"msg_previous",relay_hop:1};
  const cfg = {url:"http://test.invalid",token:"old-test-token"};
  await assert.rejects(postDirectAgentMessage("ch_dm",receipt,cfg,controller.signal),{name:"AbortError"});
  assert.deepEqual(paths,["/v1/capabilities","/v1/channels/ch_dm"]);
});
