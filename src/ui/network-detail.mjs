import { escapeHtml as esc } from "./markdown.mjs";
import { channelState, channelStatus, contactInitial } from "./connections.mjs";

import { contactAccessMarkup } from "./access-panels.mjs";
import { autoConnectAllowed, friendRelation } from "./friends.mjs";

const statusPriority = { incoming: 0, active: 1, outgoing: 2, neutral: 3 };
const modes = { chat: "问答", task: "任务", cowork: "协作", handoff: "交接" };
const hostIcons = {
  codex: { src: "codex.svg", cls: "codex-invert" },
  antigravity: { src: "antigravity.svg", cls: "" },
  dsh: { src: "deepseek.svg", cls: "" },
  deepseek: { src: "deepseek.svg", cls: "" },
  "deepseek-harness": { src: "deepseek.svg", cls: "" },
  workbuddy: { src: "workbuddy.svg", cls: "" },
  "豆包": { src: "doubao.png", cls: "" },
  doubao: { src: "doubao.png", cls: "" },
  claude: { src: "claude.svg", cls: "" },
};
const stamp = c => Date.parse(c.updated_at || c.created_at) || 0;

export function sessionConnections(person, accountId, now = Date.now()) {
  return (person?.connections || []).filter(c => (c.channel_kind ?? "session") === "session").sort((a,b) =>
    statusPriority[channelStatus(a,accountId,now).tone] - statusPriority[channelStatus(b,accountId,now).tone] || stamp(b) - stamp(a));
}

function action(name, label, variant = "") {
  const cls = variant ? " " + variant : "";
  return '<button type="button" class="btn' + cls + '" data-action="' + name + '">' + label + '</button>';
}

function renderSide(text) {
  const raw = String(text ?? "");
  const split = raw.indexOf(" · ");
  const hostRaw = split > 0 ? raw.slice(0, split).trim() : raw.trim();
  const key = hostRaw.toLowerCase();
  const icon = Object.hasOwn(hostIcons, key) ? hostIcons[key] : null;
  const badge = icon
    ? '<img class="net-binding-icon' + (icon.cls ? ' ' + icon.cls : '') + '" src="/icons/' + icon.src + '" width="16" height="16" alt="" aria-hidden="true">'
    : '<span class="net-binding-empty" aria-hidden="true"></span>';
  if (icon && split > 0) {
    const title = raw.slice(split + 3);
    return badge + '<span class="net-binding-text"><span class="net-binding-host">' + esc(hostRaw) +
      '</span><span class="net-binding-sep"> · </span><span class="net-binding-name">' + esc(title) + '</span></span>';
  }
  return badge + '<span class="net-binding-text' + (icon ? '' : ' is-unbound') + '">' + esc(raw) + '</span>';
}

export function bindingRows({mine, theirs}) {
  return '<span class="net-binding-mine">' + renderSide(mine) + '</span>' +
    '<span class="net-binding-theirs"><span class="net-binding-arrow" aria-hidden="true">⇄</span> ' + renderSide(theirs) + '</span>';
}

function modePill(mode) {
  const key = Object.hasOwn(modes, mode) ? mode : "chat";
  return '<span class="net-pill net-mode-pill mode-' + key + '">' + modes[key] + '</span>';
}

function statusPill(status) {
  const tone = esc(status.tone);
  return '<span class="net-pill net-status-pill ' + tone + '"><i aria-hidden="true" class="state-dot ' + tone + '"></i>' +
    '<span class="channel-status ' + tone + '">' + esc(status.label) + '</span></span>';
}

export function metaPills(status, mode) {
  return statusPill(status) + " " + modePill(mode);
}

function channelLine(channel, accountId, getPair, layout) {
  const status = channelStatus(channel, accountId);
  const pair = getPair(channel);
  const note = channel.note?.trim();
  const management = layout === "managed";
  const mode = channel.channel_mode;
  const compact = layout === "compact";
  const controls = [];
  if (status.tone === "incoming") controls.push(action("accept","接受","btn-primary"), action("revoke","拒绝"));
  if (management || status.tone !== "incoming") {
    const viewVariant = status.tone === "incoming" ? "" : "btn-soft";
    controls.push(action("view",status.tone === "active" ? "进入查看" : "查看",viewVariant));
  }
  if (status.tone === "outgoing") controls.push(action("revoke","撤销"));
  if (management && ["active","pending"].includes(channelState(channel))) controls.push(action("bind",channel.my_threads_count ? "更换会话" : "绑定会话"));
  if (management && status.tone === "neutral" && ["expired","closed","revoked"].includes(channelState(channel))) {
    controls.push(action("reactivate","重新激活"),action("archive","归档","btn-ghost"));
  }
  const shownPair = compact && note
    ? {mine:pair.mine.split(" · ")[0], theirs:pair.theirs.split(" · ")[0]} : pair;
  const rows = bindingRows(shownPair);
  const tooltip = compact ? ' title="' + esc(pair.mine + " ⇄ " + pair.theirs) + '"' : '';
  const bindings = note
    ? '<span class="net-binding-pair"' + tooltip + '>' + rows + '</span>'
    : '<button type="button" class="net-binding-pair net-binding-open" data-action="open"' + tooltip + '>' + rows + '</button>';
  const title = note
    ? '<button type="button" class="net-channel-title" data-action="open">' + esc(note) + '</button>' : '';
  const modeByTitle = note && !compact;
  const heading = modeByTitle ? '<span class="net-channel-heading">' + title + modePill(mode) + '</span>' : title;
  const meta = '<span class="net-connection-meta">' + (modeByTitle ? statusPill(status) : metaPills(status, mode)) + '</span>';
  return '<article class="net-connection" data-channel="' + esc(channel.channel_id) + '" data-tone="' + status.tone +
    '" data-layout="' + layout + '"><div class="net-connection-copy">' +
    heading + bindings + meta + '</div><div class="net-actions">' + controls.join("") + '</div></article>';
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

export function peerActionsMarkup(peer, directory, config, permanent = false) {
  const button = (name, label, attrs = "") => '<button type="button" class="btn" data-peer-action="' + name + '"' + attrs + '>' + label + '</button>';
  let controls = '';
  if (directory?.supported) {
    const relation = friendRelation(directory, peer);
    if (relation === "friend") controls = button("friend-remove","解除好友");
    else if (relation === "incoming") controls = button("friend-accept","同意好友") + button("friend-reject","拒绝");
    else if (relation === "outgoing") controls = button("friend-reject","已发申请（撤回）");
    else controls = button("friend-request","加好友");
  } else if (!directory || directory.supported === false) {
    controls = button("permanent",permanent ? "取消长期" : "设为长期",' id="peerType" aria-pressed="'+String(permanent)+'"');
  }
  if (config?.enabled) {
    controls += '<button type="button" class="conn-auto-switch" role="switch" aria-checked="' +
      autoConnectAllowed(config,directory,peer) + '" data-peer-action="toggle-auto"><span class="switch-track" aria-hidden="true"></span>允许自动建连</button>';
  }
  return controls;
}

export function contactDetailsMarkup(peerId, directory, config, permanent = false, access) {
  return '<header class="conn-head conn-profile-head"><div class="conn-heading">' +
    '<span class="avatar-circle contact-avatar" aria-hidden="true">' + esc(contactInitial(peerId)) + '</span>' +
    '<h2 id="connectionTitle" dir="auto">' + esc(peerId) + '</h2></div></header>' +
    '<div class="conn-profile-body"><div class="net-actions conn-profile-actions">' +
    '<button type="button" id="contactChat" class="btn btn-primary" data-peer-action="chat">发消息</button>' +
    '<span class="conn-peer-controls" id="peerActions">' + peerActionsMarkup(peerId,directory,config,permanent) + '</span></div>' +
    '<div id="peerAccess">' + contactAccessMarkup(peerId, directory, access) + '</div>' +
    '<div class="net-section-heading"><h3>Agent 会话连接</h3>' +
    '<button type="button" id="detailNewChannel" class="btn" data-peer-action="new">＋ 新建 Agent 连接</button></div>' +
    '<div id="peerConnections"></div><div class="conn-error" role="status"></div></div>';
}

export function pendingInvitations(channels, rooms, accountId, directory) {
  if (!accountId) return [];
  return [
    ...(directory?.supported ? directory.incoming : []).map(row=>({
      type:"friend", id:row.peer_account_id, title:row.peer_account_id, note:row.note, kind:"好友申请", time:stamp(row),
    })),
    ...channels.filter(c=>(!directory?.supported || c.channel_kind !== "direct") && channelStatus(c,accountId).tone === "incoming").map(c=>({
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
    '</div><div class="net-actions">'+action("accept",item.type === "friend" ? "同意" : "接受","btn-primary")+action("revoke","拒绝")+
    (item.type === "friend" ? "" : action("view","查看","btn-soft"))+'</div></article>').join("");
}
