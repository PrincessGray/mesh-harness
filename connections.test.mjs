import test from "node:test";
import assert from "node:assert/strict";
import {contactDirectory,readPermanentPeers,setPeerPermanent,archiveChannel,readArchive,restoreChannels,archiveKey,bindingPair,channelState,invitationFor} from "./ui/connections.mjs";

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

test("reinviting expires pending deadlines, copies only my grants, and refuses unknown originals", () => {
  const c={status:"pending",expires_at:"2020-01-01",peer_account_id:"bob",channel_mode:"cowork",allow_task:true,my_threads_count:1};
  assert.equal(channelState(c),"expired");
  assert.equal(channelState({...c,status:"revoked"}),"revoked");
  const mine={thread_id:"ours",harness:"codex",title:"工作"};
  assert.deepEqual(invitationFor(c,{my_threads:[mine],threads:[{thread_id:"peer"}]}).threads,[mine]);
  assert.throws(()=>invitationFor(c,{error:"offline"}),/核对/);
  assert.deepEqual(invitationFor({...c,my_threads_count:0},{error:"offline"}).threads,[]);
  assert.throws(()=>invitationFor({...c,status:"active",expires_at:null},{}),/历史/);
});
