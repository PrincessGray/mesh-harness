import assert from "node:assert/strict";
import test from "node:test";

import {autoConnectAllowed, createFriends, friendRelation} from "../src/ui/friends.mjs";
import {peerActionsMarkup, pendingInvitations, pendingListHtml} from "../src/ui/network-detail.mjs";
import {networkListHtml, networkRows} from "../src/ui/network-sidebar.mjs";
import {routeHeader} from "../src/ui/breadcrumbs.mjs";

const peer = (id, status, note = "") => ({peer_account_id:id,status,note});
const empty = {friends:[],incoming:[],outgoing:[],supported:true};

test("friend requests, accepted contacts and disconnects use Hub state even without any existing channel", async () => {
  let remote = structuredClone(empty);
  const sent = [];
  const friends = createFriends({scope:()=>"account-a",api:async (path,method,body) => {
    if (!method) return structuredClone(remote);
    sent.push({path,method,body});
    const user = peer("bob",method === "DELETE" ? "accepted" : "pending",body?.note);
    if (path.endsWith("/request")) remote.outgoing = [user];
    if (path.endsWith("/reject")) remote.outgoing = [];
    if (path.endsWith("/accept")) { user.status = "accepted"; remote.friends = [user]; remote.incoming = []; }
    if (method === "DELETE") remote.friends = [];
    return user;
  }});
  const legacy = new Set(["old local contact"]);
  await friends.refresh();
  assert.equal(friends.permanent(legacy).size,0);
  await friends.act("request"," bob ","联调");
  assert.deepEqual(sent.at(-1),{path:"/api/friends/request",method:"POST",body:{peer_account_id:"bob",note:"联调"}});
  assert.equal(friends.relation("bob"),"outgoing");
  await friends.act("reject","bob");
  assert.equal(friends.relation("bob"),"none");
  remote.incoming = [peer("bob","pending","你好")];
  await friends.refresh();
  assert.equal(friends.relation("bob"),"incoming");
  await friends.act("accept","bob");
  assert.equal(friends.relation("bob"),"friend");
  assert.deepEqual(friends.people([]),[{id:"bob",peerId:"bob",connections:[],selected:null}]);
  assert.equal(friends.people([{id:"bob"}]).length,1);
  assert.deepEqual([...friends.permanent(legacy)],["bob"]);
  await friends.act("remove","bob");
  assert.deepEqual(sent.at(-1),{path:"/api/friends/bob",method:"DELETE",body:undefined});
  assert.equal(friends.relation("bob"),"none");
  assert.deepEqual(friends.people([]),[]);
});

test("only an explicitly unsupported Hub enables legacy favorites; late results cannot cross accounts", async () => {
  const legacy = new Set(["legacy"]);
  let owner = "first", answer = Promise.resolve({...empty, friends:[peer("bob","accepted")]});
  const dir = createFriends({scope:()=>owner,api:()=>answer});
  assert.equal(dir.permanent(legacy).size,0);
  await dir.refresh();
  const {promise,resolve} = Promise.withResolvers();
  answer = promise;
  const stale = dir.refresh();
  owner = "next"; dir.reset();
  assert.equal(dir.relation("bob"),"none");
  answer = Promise.reject(Object.assign(Error(),{status:404}));
  await dir.refresh();
  assert.equal(dir.state.supported,false);
  assert.equal(dir.permanent(legacy),legacy);
  resolve({...empty, incoming:[peer("old","pending")]});
  await stale;
  assert.equal(dir.state.supported,false);
  assert.deepEqual(dir.people([]),[]);
  await assert.rejects(dir.act("request","bob"),/尚未启用/);
  answer = Promise.resolve({...empty, friends:[peer("alice","accepted")]}); await dir.refresh();
  answer = Promise.reject(Object.assign(Error("temporary"),{status:503}));
  await assert.rejects(dir.refresh(),/temporary/);
  assert.equal(dir.relation("alice"),"friend");
});

test("profile actions follow authoritative friend state and the per-contact automatic connection policy",()=>{
  const dir = {...empty,friends:[peer("bob","accepted")],incoming:[peer("carol","pending")],outgoing:[peer("dave","pending")]};
  const cfg = {enabled:true,autoAcceptPeers:{bob:false,dave:true}};
  assert.equal(friendRelation(dir,"none"),"none");
  assert.equal(autoConnectAllowed({},dir,"bob"),true);
  assert.equal(autoConnectAllowed(cfg,dir,"bob"),false);
  assert.equal(autoConnectAllowed(cfg,dir,"carol"),false);
  assert.equal(autoConnectAllowed(cfg,dir,"dave"),true);
  for (const [id, action, label] of [["bob","friend-remove","解除好友"],["carol","friend-accept","同意好友"],
    ["carol","friend-reject","拒绝"],["dave","friend-reject","已发申请（撤回）"],["any","friend-request","加好友"]]) {
    const html = peerActionsMarkup(id,dir,cfg);
    assert.ok(html.includes('data-peer-action="'+action+'"'));
    assert.ok(html.includes(label));
    assert.match(html,/role="switch".*允许自动建连/);
    assert.doesNotMatch(html,/设为长期|取消长期/);
  }
  assert.match(peerActionsMarkup("bob",dir,cfg),/aria-checked="false"/);
  assert.doesNotMatch(peerActionsMarkup("bob",dir,{enabled:false}),/允许自动建连/);
  assert.match(peerActionsMarkup("bob",{...empty,supported:false},null,true),/取消长期/);
  assert.match(routeHeader({kind:"direct",peer:"bob",permanent:true,friendsSupported:true}),/好友/);
});

test("the pinned local front desk and the unified invitation count track friend requests, sessions and groups",()=>{
  const directory={...empty,friends:[peer("bob","accepted")],incoming:[peer("carol","pending","<联调>")]};
  const channels = ["session","direct"].map(kind => ({channel_id:kind,channel_kind:kind,status:"pending",initiator_id:"carol",peer_account_id:"carol"}));
  const room={room_id:"group",title:"协作",scope:"cloud",my_status:"pending"};
  const state={account:{configured:true,account_id:"alice"},friends:directory,permanent:new Set(["bob"]),
    rooms:[room],people:[{id:"bob",peerId:"bob",connections:[]},{id:"carol",peerId:"carol",connections:channels}]};
  const invites=pendingInvitations(channels,[room],"alice",directory);
  assert.deepEqual(invites.map(item=>item.type).sort(),["channel","friend","group"]);
  const inbox=pendingListHtml(invites);
  assert.match(inbox,/好友申请/);
  assert.match(inbox,/&lt;联调&gt;/);
  assert.match(inbox,/data-action="accept">同意/);
  const rows=networkRows(state), address=networkListHtml(rows,{...state,subtab:"contacts"});
  assert.match(address,/3 条待处理邀请/);
  assert.match(address,/>好友<\/h3>.*data-net-id="bob"/);
  assert.doesNotMatch(address,/长期联系人|联系人邀请/);
  const chats=networkListHtml(rows,state);
  assert.ok(chats.indexOf('data-net-action="super-agent"') < chats.indexOf('data-net-action="group"'));
  assert.match(networkListHtml([],{account:{configured:false},selected:{kind:"super-agent"}}),/class="net-row net-super-agent"[^>]+aria-current="true"/);
});
