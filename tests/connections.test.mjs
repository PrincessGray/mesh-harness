import test from "node:test";
import assert from "node:assert/strict";
import {noteHtml} from "../src/ui/channel-tools.mjs";
import {directSubtitle,directComposerState,channelStatus,invitationActions,createDirectDrafts,directRoutes,contactInitial,channelPlaceholder,parseJoinText,contactDirectory,readPermanentPeers,setPeerPermanent,archiveChannel,readArchive,restoreChannels,archiveKey,createSidebarCache,isHistorical,bindingPair,channelState,requestReactivation,channelMessageParts} from "../src/ui/connections.mjs";

test("archive namespaces include the Hub and account; signed-out identities cannot share an archive", () => {
  const acct={url:"https://hub.test",configured:true,account_id:"alice"};
  assert.equal(archiveKey(acct),archiveKey({...acct,url:acct.url+"/"}));
  assert.notEqual(archiveKey(acct),archiveKey({...acct,account_id:"bob"}));
  assert.notEqual(archiveKey(acct),archiveKey({...acct,url:"https://other.test"}));
  assert.equal(archiveKey({...acct,configured:false}),null);
});

test("archive persists by identity, deduplicates entries and restores one or all without affecting other users", () => {
  const data = new Map();
  const storage = {getItem:k => data.get(k) ?? null, setItem:(k,v) => data.set(k,v)};
  const alice = {configured:true,url:"https://hub.test",account_id:"alice"};
  const bob = {...alice,account_id:"bob"};
  const one = {channel_id:"ch_1",mine:"Codex · 我的世界",theirs:"Claude · backend"};
  const two = {...one,channel_id:"ch_2"};
  for (const row of [one,two,one]) archiveChannel(storage,alice,row);
  assert.deepEqual(readArchive(storage,{...alice}),[two,one]);
  assert.deepEqual(readArchive(storage,bob),[]);
  archiveChannel(storage,bob,one);
  restoreChannels(storage,alice,new Set(["ch_2"]));
  assert.deepEqual(readArchive(storage,alice),[one]);
  restoreChannels(storage,alice,new Set(["ch_1","ch_2"]));
  assert.deepEqual(readArchive(storage,alice),[]);
  assert.deepEqual(readArchive(storage,bob),[one]);
});

test("contacts survive archiving every connection; only usable anonymous invitations appear", () => {
  const rows = [
    {channel_id:"one",peer_account_id:"bob",status:"revoked"},
    {channel_id:"two",peer_account_id:"bob",status:"expired"},
    {channel_id:"anon",status:"pending"},
    {channel_id:"stale",status:"pending",expires_at:"2000-01-01"},
    {channel_id:"discard",status:"revoked"},
  ];
  const people = contactDirectory(rows, rows.slice(0,2));
  assert.deepEqual(people.map(p => p.id), ["bob","anon"]);
  assert.equal(people[0].selected,null);
  assert.deepEqual(people[0].connections,[]);
  assert.equal(people[1].selected,rows[2]);
  const mixed=contactDirectory([...rows,{channel_id:"three",status:"active",peer_account_id:"bob"}],[rows[0]]);
  assert.deepEqual(mixed[0].connections.map(c=>c.channel_id),["two","three"]);
  assert.equal(mixed[0].selected.channel_id,"three");
});

test("cached channels honor a previous version's archive and reappear on restore", () => {
  const account = {configured:true,url:"https://hub.test",account_id:"alice"};
  const legacyKey = 'mesh-harness.archived-channels.v1:["https://hub.test","alice"]';
  const row = {channel_id:"ch_old",peer_account_id:"bob",status:"revoked"};
  const data = new Map([[legacyKey,JSON.stringify([{channel_id:"ch_old",peer:"bob"}])]]);
  const storage = {getItem:key => data.get(key),setItem:(key,value) => data.set(key,value)};
  const cache = createSidebarCache(storage);
  cache.saveChannels(account,[row]);
  const contacts = () => contactDirectory(cache.channels(account),readArchive(storage,account));
  assert.equal(contacts()[0].id,"bob");
  assert.deepEqual(contacts()[0].connections,[]);
  restoreChannels(storage,account,new Set([row.channel_id]));
  assert.deepEqual(contacts()[0].connections,[row]);
  assert.deepEqual(channelStatus(contacts()[0].selected,"alice"),{label:"已结束",tone:"neutral"});
});

test("permanent contacts persist by account and Hub, independently of archived channels", () => {
  const data=new Map();
  const storage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)};
  const alice={configured:true,url:"https://hub.test",account_id:"alice"};
  setPeerPermanent(storage,alice,"bob",true);
  setPeerPermanent(storage,alice,"bob",true);
  assert.deepEqual([...readPermanentPeers(storage,{...alice,url:alice.url+"/"})],["bob"]);
  assert.equal(readPermanentPeers(storage,{...alice,account_id:"carol"}).size,0);
  assert.equal(readPermanentPeers(storage,{...alice,url:"https://other.test"}).size,0);
  assert.throws(()=>setPeerPermanent(storage,alice,"",true));
  assert.throws(()=>setPeerPermanent(storage,{...alice,configured:false},"bob",true));
  archiveChannel(storage,alice,{channel_id:"old",peer:"bob"});
  setPeerPermanent(storage,alice,"bob",false);
  assert.equal(readPermanentPeers(storage,alice).size,0);
  assert.equal(readArchive(storage,alice).length,1);
});

test("binding labels distinguish both sides, unbound sessions, and unreadable grants", () => {
  assert.deepEqual(bindingPair({}, {my_threads:[{harness:"codex",title:"我的世界"}],threads:[{harness:"claude_code",title:"backend"}]}),
    {mine:"Codex · 我的世界",theirs:"Claude · backend"});
  assert.deepEqual(bindingPair({my_threads_count:0,peer_threads_count:0}),{mine:"我方未绑定",theirs:"对方未绑定"});
  assert.equal(bindingPair({peer_threads_count:1},{error:"offline"}).theirs,"对方绑定暂不可用");
  assert.equal(bindingPair({peer_threads_count:1},{threads:[],peer_history_unavailable:true}).theirs,"对方历史绑定未确认");
});

test("both reactivation entry points use the historical channel ID without allocating a new card", async () => {
  const channel={channel_id:"ch_old",status:"pending",expires_at:"2020-01-01",peer_account_id:"bob"};
  assert.equal(channelState(channel),"expired");
  const calls=[];
  const updated=await requestReactivation(channel, (...args)=>{calls.push(args);return {channel_id:"ch_old",status:"pending"};});
  assert.deepEqual(calls,[["/api/channels/ch_old/reactivate","POST",{}]]);
  assert.equal(updated.channel_id,channel.channel_id);
  assert.throws(()=>requestReactivation({...channel,status:"active",expires_at:null},()=>assert.fail()),/历史/);
});

test("notes are literal, optional, and excluded from join code parsing", () => {
  const note = "核对 <b>接口</b> 和 https://other.example/skill mp_other";
  assert.equal(noteHtml(""), "");
  assert.equal(noteHtml(undefined), "");
  assert.match(noteHtml(note), /&lt;b&gt;接口&lt;\/b&gt;/);
  assert.deepEqual(parseJoinText("从 https://hub.example/skill 获取，加入 mp_first\n备注：" + note),
    {hub:"https://hub.example",code:"mp_first",kind:"guest"});
});

test("channel timeline uses sender status and send time, the receiving Agent and the receipt time", () => {
  const message={sender_id:"alice",body:"核对",state:"agent_done",reply:"好了",created_at:"09:01",updated_at:"09:05"};
  for (const [account,peer,mine] of [["alice","bob",true],["bob","alice",false]]) {
    const [sent,reply]=channelMessageParts(message,account,peer,t=>t);
    assert.equal(sent.mine,mine);assert.equal(sent.meta,"已回复 · 09:01");assert.equal(sent.name,"alice");
    assert.deepEqual(reply,{name:"bob 的 Agent",reply:"好了",meta:"09:05"});
    const failed=channelMessageParts({...message,state:"failed",reply:"未绑定目标"},account,peer,t=>t);
    assert.equal(failed[0].meta,"发送失败 · 09:01");assert.deepEqual(failed[1],{error:"未绑定目标",meta:"09:05"});
    assert.equal(channelMessageParts({...message,updated_at:null},account,peer,t=>t)[1].meta,"09:01");
    const [delivered]=channelMessageParts({...message,state:"delivered",reply:null},account,peer,t=>t);
    assert.equal(delivered.meta,"已送达 · 09:01");
  }
  assert.equal(channelMessageParts({...message,sender_id:"bob"},"alice","bob",t=>t)[1].name,"alice 的 Agent");
});

test("a cowork queue acknowledgement is delivered without an Agent reply bubble",()=>{
  const row={sender_id:"bob",sender_type:"agent",mode:"cowork",state:"agent_done",reply:"",body:"一起复核",created_at:"09:01"};
  const parts=channelMessageParts(row,"alice","bob",t=>t);
  assert.equal(parts.length,1);assert.equal(parts[0].meta,"已送达 · 09:01");
});

test("direct routing considers both invitation directions; new messages prefer a live channel, then an existing chat invitation", () => {
  const c=(channel_id,status,initiator_id,channel_mode="chat",updated_at="2026-01-01")=>({channel_kind:"direct",channel_id,status,initiator_id,channel_mode,updated_at});
  const rows=[c("old","active","bob"),c("live","active","alice","task","2026-02-01"),c("in","pending","bob"),
    c("out","pending","alice"),c("task","pending","alice","task"),c("gone","expired","bob")];
  rows.push({channel_id:"legacy",status:"active",updated_at:"2030-02-01"},
    {channel_kind:"session",status:"pending",initiator_id:"bob",note:"Agent 专用"});
  const routes=directRoutes({connections:rows},"alice");
  assert.equal(routes.active.channel_id,"live");
  assert.deepEqual(routes.pending.map(c=>c.channel_id),["in","out","task"]);
  assert.equal(routes.invitation.channel_id,"out");
  assert.equal(directRoutes({connections:[rows[2]]},"alice").invitation.channel_id,"in");
  assert.equal(directRoutes({connections:rows.slice(4)},"alice").invitation,undefined);
});

test("a first message waits for its own invitation and sends once across concurrent directory refreshes", async()=>{
  const posts=[], target={channel_kind:"direct",channel_id:"wanted",peer_account_id:"bob",status:"pending"};
  let invites=0, finish;
  const drafts=createDirectDrafts({invite:async()=>{invites++;return target;},changed:()=>{},
    send:async(id,text)=>{posts.push([id,text]);await new Promise(r=>finish=r);}});
  await Promise.all([drafts.queue("bob","你好"),drafts.queue("bob","repeat")]);
  assert.equal(invites,1);
  await drafts.sync([target,{...target,channel_id:"unrelated",status:"active"}]);
  assert.equal(posts.length,0);
  const active=[{...target,status:"active"}];
  const first=drafts.sync(active);await drafts.sync(active);
  assert.deepEqual(posts,[["wanted","你好"]]);
  finish();await first;await drafts.sync(active);
  assert.equal(drafts.get("bob"),undefined);
});

test("existing incoming invitations are reused; rejection, send failure and account changes cannot resend a draft", async()=>{
  const target={channel_kind:"direct",channel_id:"x",peer_account_id:"bob"};
  let calls=0;
  const drafts=createDirectDrafts({invite:()=>assert.fail("duplicate invite"),changed:()=>{},send:async()=>{calls++;throw Error("连接已断开");}});
  await drafts.queue("bob","first",target);
  await drafts.sync([{...target,status:"revoked"}]);
  assert.equal(drafts.get("bob").state,"cancelled");
  const active=[{...target,status:"active"}];
  await drafts.sync(active);assert.equal(calls,0);
  drafts.cancel("bob");await drafts.queue("bob","second",target);
  await drafts.sync(active);await drafts.sync(active);
  assert.equal(drafts.get("bob").error,"连接已断开");assert.equal(calls,1);
  drafts.clear();await drafts.queue("bob","third",target);drafts.clear();
  await drafts.sync(active);assert.equal(calls,1);
});

test("contact initials and unavailable composers reflect invitation direction and lifecycle",()=>{
  assert.deepEqual(["bob","kevin",null].map(contactInitial),["B","K","邀"]);
  for (const status of ["revoked","closed","expired"]) assert.match(channelPlaceholder({status},"alice"),/重建/);
  assert.match(channelPlaceholder({status:"pending",initiator_id:"alice"},"alice"),/对方接受/);
  assert.match(channelPlaceholder({status:"pending",initiator_id:"bob"},"alice"),/上方接受/);
});

test("direct invitation bar only offers actions on incoming pending invites; specific cards still manage outgoing invites", () => {
  const invitation = {status:"pending", initiator_id:"bob"};
  for (const kind of ["direct","contact"]) {
    assert.deepEqual(invitationActions(invitation,"alice",kind),["accept","reject"]);
    assert.deepEqual(invitationActions({...invitation,status:"active"},"alice",kind),[]);
    assert.deepEqual(invitationActions({...invitation,expires_at:"2000-01-01"},"alice",kind),[]);
    assert.deepEqual(invitationActions(invitation,null,kind),[]);
    assert.deepEqual(invitationActions({status:"pending"},"alice",kind),[]);
  }
  assert.deepEqual(invitationActions(invitation,"bob","direct"),[]);
  assert.deepEqual(invitationActions(invitation,"bob","contact"),["revoke"]);
});

test("sidebar statuses share direction-aware labels and tones across themes", () => {
  const channel = {status:"pending",initiator_id:"alice"};
  assert.deepEqual(channelStatus(channel,"alice"),{label:"等待对方接受",tone:"outgoing"});
  assert.deepEqual(channelStatus(channel,"bob"),{label:"待你接受",tone:"incoming"});
  assert.deepEqual(channelStatus(channel,null),{label:"邀请待接受",tone:"neutral"});
  assert.deepEqual(channelStatus({...channel,status:"active"},"alice"),{label:"正在连接",tone:"active"});
  assert.deepEqual(channelStatus({...channel,expires_at:"2000-01-01"},"bob"),{label:"已结束",tone:"neutral"});
  for (const status of ["revoked","closed","expired"]) {
    assert.deepEqual(channelStatus({status},"alice"),{label:"已结束",tone:"neutral"});
    assert.equal(isHistorical({status}),true);
  }
});

test("temporary contacts can compose while any connection is active, permanent contacts can always compose", () => {
  const now = Date.parse("2026-12-01");
  const connections = ["pending","revoked","closed","expired"].map(status => ({status}));
  connections.push({status:"active", expires_at:"2026-11-30"});
  const state = permanent => directComposerState({permanent, connections}, now);
  assert.deepEqual(state(false), {locked:true, sendDisabled:true, readOnly:false, placeholder:"连接恢复后可直连（临时联系人）"});
  assert.deepEqual(state(true), {locked:false, sendDisabled:false, readOnly:false, placeholder:"发送消息…"});
  for (const kind of ["session","direct"]) {
    connections.push({channel_kind:kind, status:"active"});
    assert.deepEqual(state(false), state(true));
    connections.pop();
    assert.equal(state(false).locked, true);
  }
});

test("Bob's two active session channels unlock a first message but only his accepted direct invite receives it", async () => {
  const connections = ["s1","s2"].map(channel_id => ({channel_id, channel_kind:"session", status:"active", peer_account_id:"bob"}));
  const pending = {channel_id:"d1", channel_kind:"direct", status:"pending", peer_account_id:"bob"};
  const invites = [], sends = [];
  const drafts = createDirectDrafts({
    invite: async peer => { invites.push(peer); return pending; },
    send: async (id, text) => { sends.push([id, text]); },
    changed() {},
  });
  assert.equal(directComposerState({permanent:false, connections}).sendDisabled, false);
  const routes = directRoutes({connections}, "alice");
  assert.equal(routes.active, undefined);
  await drafts.queue("bob", "你好", routes.invitation);
  await drafts.sync([...connections, pending]);
  assert.deepEqual(invites, ["bob"]);
  assert.deepEqual(sends, []);
  const accepted = [...connections, {...pending, status:"active"}];
  await drafts.sync(accepted);
  await drafts.sync(accepted);
  assert.deepEqual(sends, [["d1", "你好"]]);
});

test("unlocking direct chat preserves the existing in-flight and pending-invitation send guards",()=>{
  for (const access of [{permanent:true},{connections:[{channel_kind:"session",status:"active"}]}]) {
    assert.equal(directComposerState({...access,posting:true}).sendDisabled,true);
    for (const draftState of ["waiting","creating","sending"]) {
      const state=directComposerState({...access,draftState});
      assert.equal(state.locked,false);
      assert.equal(state.sendDisabled,true);
      assert.equal(state.readOnly,draftState !== "waiting");
    }
    assert.equal(directComposerState({...access,draftState:"failed"}).sendDisabled,false);
  }
});

test("direct header uses the primary channel note verbatim and leaves unnamed connections clean", () => {
  const note = '联调 <登录> "接口" & 校验权限。'.repeat(12);
  assert.deepEqual(directSubtitle({note:"  "+note+"  "}),{text:"直接连接 · "+note,title:note});
  for (const channel of [null, {}, {note:""}, {note:"  \n "}])
    assert.deepEqual(directSubtitle(channel),{text:"直接连接",title:""});
});

test("both viewers see the sending and replying Agents by owner; human and legacy messages keep their account name", () => {
  const message = {sender_id:"bob",state:"agent_done",body:"核对",reply:"完成"};
  for (const [viewer,peer,mine] of [["alice","bob",false], ["bob","alice",true]]) {
    for (const [sender_type,name] of [["agent","bob 的 Agent"],["human","bob"],[undefined,"bob"]]) {
      const [sent, reply] = channelMessageParts({...message,sender_type},viewer,peer,()=> "");
      assert.equal(sent.mine,mine);
      assert.equal(sent.name,name);
      assert.equal(reply.name,"alice 的 Agent");
    }
  }
});
