import { escapeHtml as esc } from "./markdown.mjs";
import { channelState, channelStatus, contactInitial } from "./connections.mjs";

const statusPriority = { incoming: 0, active: 1, outgoing: 2, neutral: 3 };
const modes = { chat: "问答", task: "任务", cowork: "协作", handoff: "交接" };
const stamp = c => Date.parse(c.updated_at || c.created_at) || 0;

export function sessionConnections(person, accountId, now = Date.now()) {
  return (person?.connections || []).filter(c => (c.channel_kind ?? "session") === "session").sort((a,b) =>
    statusPriority[channelStatus(a,accountId,now).tone] - statusPriority[channelStatus(b,accountId,now).tone] || stamp(b) - stamp(a));
}

function action(name, label, primary = false) {
  return '<button type="button" class="btn' + (primary ? ' btn-primary' : '') + '" data-action="' + name + '">' + label + '</button>';
}

export function bindingRows({mine, theirs}) {
  return '<span class="net-binding-mine">' + esc(mine) + '</span>' +
    '<span class="net-binding-theirs"><span aria-hidden="true">⇄</span> <span>' + esc(theirs) + '</span></span>';
}

function channelLine(channel, accountId, getPair, layout) {
  const status = channelStatus(channel, accountId);
  const pair = getPair(channel);
  const note = channel.note?.trim();
  const management = layout === "managed";
  const mode = modes[channel.channel_mode] || "问答";
  const controls = [];
  if (status.tone === "incoming") controls.push(action("accept","接受",true), action("revoke","拒绝"));
  if (management || status.tone !== "incoming") controls.push(action("view",status.tone === "active" ? "进入查看" : "查看"));
  if (status.tone === "outgoing") controls.push(action("revoke","撤销"));
  if (management && ["active","pending"].includes(channelState(channel))) controls.push(action("bind",channel.my_threads_count ? "更换会话" : "绑定会话"));
  if (management && status.tone === "neutral" && ["expired","closed","revoked"].includes(channelState(channel))) {
    controls.push(action("reactivate","重新激活"),action("archive","归档"));
  }
  const shownPair = layout === "compact" && note
    ? {mine:pair.mine.split(" · ")[0], theirs:pair.theirs.split(" · ")[0]} : pair;
  const rows = bindingRows(shownPair);
  const tooltip = layout === "compact" ? ' title="' + esc(pair.mine + " ⇄ " + pair.theirs) + '"' : '';
  const bindings = note
    ? '<span class="net-binding-pair"' + tooltip + '>' + rows + '</span>'
    : '<button type="button" class="net-binding-pair net-binding-open" data-action="open"' + tooltip + '>' + rows + '</button>';
  const heading = note
    ? '<button type="button" class="net-channel-title" data-action="open">' + esc(note) + '</button>' : '';
  return '<article class="net-connection" data-channel="'+esc(channel.channel_id)+'"><div class="net-connection-copy">' +
    '<span class="net-connection-title"><span class="net-connection-meta"><i aria-hidden="true" class="state-dot '+esc(status.tone)+'"></i>' +
    '<span class="channel-status '+esc(status.tone)+'">'+esc(status.label)+'</span> · '+esc(mode)+'</span>'+heading+'</span>' +
    bindings+'</div><div class="net-actions">'+controls.join("")+'</div></article>';
}

export function floatingSessions(person, accountId, getPair) {
  const list = sessionConnections(person,accountId).filter(c => ["active","pending"].includes(channelState(c)));
  if (!list.length) return "";
  if (list.length === 1) return channelLine(list[0],accountId,getPair,"compact");
  const rows = list.map(c => channelLine(c,accountId,getPair,"expanded")).join("");
  const incoming = list.filter(c => channelStatus(c,accountId).tone === "incoming").length;
  return '<details class="net-float-disclosure"><summary><i aria-hidden="true" class="state-dot '+(incoming ? "incoming" : channelStatus(list[0],accountId).tone)+'"></i>' +
    list.length+' 条连接'+(incoming ? '（'+incoming+' 条待你接受）' : '')+'<span class="net-caret" aria-hidden="true">⌄</span></summary><div class="net-float-panel">' +
    rows+'</div></details>';
}

export function managedSessions(person, accountId, getPair) {
  const list = sessionConnections(person,accountId);
  return list.length ? list.map(c=>channelLine(c,accountId,getPair,"managed")).join("") : '<p class="empty-note">暂无会话连接</p>';
}

export function contactDetailsMarkup(peerId) {
  return '<header class="conn-head conn-profile-head"><div class="conn-heading">' +
    '<span class="avatar-circle contact-avatar" aria-hidden="true">' + esc(contactInitial(peerId)) + '</span>' +
    '<h2 id="connectionTitle" dir="auto">' + esc(peerId) + '</h2></div></header>' +
    '<div class="conn-profile-body"><div class="net-actions conn-profile-actions">' +
    '<button type="button" id="contactChat" class="btn btn-primary" data-peer-action="chat">发消息</button>' +
    '<button type="button" id="peerType" class="btn" data-peer-action="permanent" aria-pressed="false">设为长期</button></div>' +
    '<div class="net-section-heading"><h3>Agent 会话连接</h3>' +
    '<button type="button" id="detailNewChannel" class="btn" data-peer-action="new">＋ 新建 Agent 连接</button></div>' +
    '<div id="peerConnections"></div><div class="conn-error" role="status"></div></div>';
}

export function pendingInvitations(channels, rooms, accountId) {
  if (!accountId) return [];
  return [
    ...channels.filter(c=>channelStatus(c,accountId).tone === "incoming").map(c=>({
      type:"channel", id:c.channel_id, title:c.initiator_id, note:c.note, kind:c.channel_kind === "direct" ? "联系人邀请" : "Agent 连接邀请", time:stamp(c),
    })),
    ...rooms.filter(r=>r.scope === "cloud" && r.my_status === "pending").map(r=>({
      type:"group", id:r.room_id, title:r.title, note:r.invite_note, kind:(r.invited_by ? r.invited_by + " 的" : "") + "群聊邀请", time:stamp(r),
    })),
  ].sort((a,b)=>b.time-a.time);
}

export function pendingListHtml(items) {
  if (!items.length) return '<p class="empty-note">暂无待处理邀请</p>';
  return items.map(item=>'<article class="net-connection" data-invite-type="'+item.type+'" data-invite-id="'+esc(item.id)+'">' +
    '<div class="net-connection-copy"><strong>'+esc(item.title)+'</strong><small>'+esc(item.kind)+'</small>'+(item.note ? '<span>'+esc(item.note)+'</span>' : '')+
    '</div><div class="net-actions">'+action("accept","接受",true)+action("revoke","拒绝")+action("view","查看")+'</div></article>').join("");
}
