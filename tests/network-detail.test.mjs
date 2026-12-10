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

function visibleText(markup) {
  return markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

const bindingCases = [
  {id:"blank", note:"  ", mode:"task", modeLabel:"任务", mine:"Antigravity · AI Native Work Reporting Platform Design", theirs:"对方未绑定"},
  {id:"named", note:"  校对发布清单  ", mode:"cowork", modeLabel:"协作", mine:"DeepSeek · 设计稿", theirs:"Codex · 查找 A2A 测试对话"},
];
const bindingChannels = bindingCases.map(c => channel(c.id, "active", {note:c.note, channel_mode:c.mode}));
const getBinding = c => bindingCases.find(row => row.id === c.channel_id);

function assertExpandedBinding(card, {mine, theirs, note, modeLabel}) {
  const text = visibleText(card);
  for (const value of [mine, theirs, modeLabel, note.trim()].filter(Boolean)) {
    assert.equal(text.split(value).length - 1, 1, "expected one visible " + value);
  }
  const mineRow = card.search(/<[^>]+class="[^"]*\bnet-binding-mine\b[^"]*"/);
  const peerRow = card.search(/<[^>]+class="[^"]*\bnet-binding-theirs\b[^"]*"/);
  const metaRow = card.search(/<[^>]+class="[^"]*\bnet-connection-meta\b[^"]*"/);
  assert.ok(mineRow >= 0 && peerRow > mineRow && metaRow > peerRow, "local, peer and status metadata appear in top-to-bottom order");
  if (note.trim()) {
    const titleRow = card.search(/<[^>]+class="[^"]*\bnet-channel-title\b[^"]*"/);
    assert.ok(titleRow >= 0 && titleRow < mineRow, "note title sits on the first row above bindings");
  }
  assert.equal(visibleText(card.slice(mineRow, peerRow)), mine);
  assert.equal(visibleText(card.slice(peerRow, metaRow)), "⇄ " + theirs);
  assert.match(visibleText(card.slice(metaRow)), new RegExp("^正在连接 · " + modeLabel));
  const open = card.match(/<button\b[^>]*data-action="open"[^>]*>([\s\S]*?)<\/button>/);
  assert.ok(open, "the title or binding pair is a keyboard-accessible open button");
  assert.equal(visibleText(open[1]), note.trim() || mine + " ⇄ " + theirs);
}

test("managed cards show each binding once and open via the note or the two-row binding pair", () => {
  for (const c of bindingChannels) {
    assertExpandedBinding(managedSessions(person(c), account, getBinding), getBinding(c));
  }
});

test("a single floating connection stays compact and expanded floating cards show separate bindings", () => {
  for (const c of bindingChannels) {
    const row = getBinding(c);
    const single = floatingSessions(person(c), account, getBinding);
    assert.doesNotMatch(single, /<details\b/);
    const text = visibleText(single);
    for (const label of row.note.trim() ? [row.note.trim()] : [row.mine, row.theirs]) {
      assert.equal(text.split(label).length - 1, 1);
    }
  }
  const expanded = floatingSessions(person(...bindingChannels), account, getBinding);
  assert.match(expanded, /class="net-float-panel"/);
  const cards = [...expanded.matchAll(/<article\b[^>]*data-channel="([^"]+)"[^>]*>[\s\S]*?<\/article>/g)];
  assert.equal(cards.length, bindingCases.length);
  for (const [card, id] of cards) {
    assertExpandedBinding(card, getBinding({channel_id:id}));
  }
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
