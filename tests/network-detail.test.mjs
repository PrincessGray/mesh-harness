import assert from "node:assert/strict";
import test from "node:test";
import { contactDetailsMarkup, floatingSessions, managedSessions, pendingInvitations, pendingListHtml, sessionConnections } from "../src/ui/network-detail.mjs";
import { contactDirectory } from "../src/ui/connections.mjs";

const account = "alice";
const channel = (channel_id, status, extra = {}) => ({
  channel_id, status, initiator_id:account, peer_account_id:"bob", channel_kind:"session", ...extra,
});
const pair = () => ({mine:"Codex · 示例",theirs:"Antigravity · 讨论"});
const person = (...connections) => ({connections});

test("the sidebar contact profile includes the contact and its actions without a chat composer", () => {
  const markup = contactDetailsMarkup("peer <test>");
  assert.match(markup, /class="avatar-circle contact-avatar"[^>]*>P</);
  assert.match(markup, /id="connectionTitle"[^>]*>peer &lt;test&gt;</);
  for (const action of ["chat","permanent","new"]) assert.ok(markup.includes('data-peer-action="' + action + '"'));
  assert.doesNotMatch(markup, /id="connectionClose"/); // The tab strip owns the collapse control.
  assert.match(markup, /id="peerConnections"/);
  assert.doesNotMatch(markup, /<textarea|id="connectionLog"/);
});

test("direct chat only floats live session connections; one is explicit and multiple collapse",()=>{
  const ended=channel("old","closed"), human=channel("human","active",{channel_kind:"direct"});
  assert.equal(floatingSessions(person(ended,human),account,pair),"");
  const live=channel("live","active",{note:"同步 <计划>"});
  const single=floatingSessions(person(ended,live,human),account,pair);
  assert.match(single,/正在连接/);
  assert.match(single,/进入查看/);
  assert.match(single,/同步 &lt;计划&gt;/);
  assert.doesNotMatch(single,/<details|data-channel="(?:old|human)"/);
  const incoming=channel("new","pending",{initiator_id:"bob"}),out=channel("sent","pending");
  const several=floatingSessions(person(live,incoming,out),account,pair);
  assert.match(several,/<details class="net-float-disclosure"><summary>/);
  assert.match(several,/3 条连接（1 条待你接受）/);
  assert.match(several,/data-action="accept">接受/);
  assert.match(several,/data-action="revoke">拒绝/);
  assert.match(several,/data-action="revoke">撤销/);
  assert.deepEqual(sessionConnections(person(live,out,incoming),account).map(c=>c.channel_id),["new","live","sent"]);
});

test("the contact detail retains binding, ended connection reactivation and archive management",()=>{
  const one=channel("one","active",{my_threads_count:1}), two=channel("two","revoked");
  const hidden=channel("hidden","expired"), direct=channel("human","active",{channel_kind:"direct"});
  const contacts=contactDirectory([one,two,hidden,direct],[{channel_id:"hidden"}]);
  const html=managedSessions(contacts[0],account,pair);
  assert.match(html,/更换会话/);
  assert.match(html,/已结束/);
  assert.match(html,/重新激活/);
  assert.match(html,/归档/);
  assert.doesNotMatch(html,/data-channel="(?:hidden|human)"/);
});

test("the invitation inbox unifies incoming contact, session and cloud group invites only",()=>{
  const incoming={initiator_id:"bob",note:"<联调>"};
  const channels=[channel("direct","pending",{...incoming,channel_kind:"direct"}),channel("agent","pending",incoming),channel("out","pending"),channel("old","revoked",incoming)];
  const rooms=[{room_id:"g",scope:"cloud",my_status:"pending",title:"协作群",invite_note:"稍后开始",invited_by:"bob"},
    {room_id:"local",scope:"local",my_status:"pending"},{room_id:"joined",scope:"cloud",my_status:"active"}];
  assert.deepEqual(pendingInvitations(channels,rooms,undefined),[]);
  const items=pendingInvitations(channels,rooms,account);
  assert.deepEqual(items.map(i=>i.id),["direct","agent","g"]);
  const html=pendingListHtml(items);
  for(const label of ["联系人邀请","Agent 连接邀请","群聊邀请","稍后开始","&lt;联调&gt;","接受","拒绝","查看"]) assert.ok(html.includes(label));
});
