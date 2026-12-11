import {escapeHtml as esc} from "./markdown.mjs";
import {contactInitial} from "./connections.mjs";

const channelModes = {chat:"问答", task:"任务", cowork:"协作", handoff:"交接"};
const connectionStates = {active:"正在连接", incoming:"待你接受", outgoing:"等待对方接受", neutral:"已结束"};

function channelDot(channel) {
  const tone = Object.hasOwn(connectionStates, channel.tone) ? channel.tone : "neutral";
  const label = channel.statusLabel || (channel.tone ? connectionStates[tone] : "连接");
  return '<span class="state-dot ' + tone + '" role="img" aria-label="' + esc(label) + '"></span>';
}

function step(level, text, {current = false, icon = ""} = {}) {
  const tag = current ? "span" : "button";
  const action = current ? ' aria-current="page"' : ' type="button" data-route-to="' + level + '"';
  return '<li><' + tag + ' class="route-step route-' + level + '"' + action + '>' + icon +
    '<span class="route-label">' + esc(text) + '</span></' + tag + '></li>';
}

function countMembers(collection) {
  return Array.isArray(collection) ? collection.filter(row => row?.status !== "removed").length :
    Number.isSafeInteger(collection) && collection >= 0 ? collection : 0;
}

function pill(text) {
  return '<span class="route-pill">' + esc(text) + '</span>';
}

/** Render the path and its contextual metadata. Actions stay with the host view. */
export function routeHeader({kind, peer, permanent, friendsSupported, activeCount, note, group, channel, title}) {
  const levels = [step("network", "组网")];
  const meta = [];
  if (peer) levels.push(step("peer", peer, {current:kind === "direct",
    icon:'<span class="route-initial" aria-hidden="true">' + esc(contactInitial(peer)) + '</span>'}));
  if (group) levels.push(step("group", group.title || "群聊", {current:kind === "group",
    icon:'<span class="route-initial" aria-hidden="true">#</span>'}));
  if (channel) levels.push(step("channel", channel.title || "会话连接", {current:kind === "full", icon:channelDot(channel)}));
  if (kind === "setup") levels.push(step("page", title, {current:true}));
  if (kind === "direct") {
    meta.push(pill(permanent ? (friendsSupported ? "好友" : "长期联系人") : "临时联系人"));
    if (Number.isSafeInteger(activeCount) && activeCount > 0) {
      meta.push('<button type="button" class="route-pill route-activity" data-route-to="connections">' +
        '<span class="state-dot active" aria-hidden="true"></span>' + activeCount + ' 条进行中</button>');
    }
    if (note?.trim()) meta.push('<span class="route-note">' + esc(note.trim()) + '</span>');
  }
  if (kind === "group" && group) {
    meta.push(pill(group.scope === "cloud" ? "跨端云群" : "本机群"));
    meta.push('<span class="route-info chat-head-sub">' + countMembers(group.users) + ' 人 · ' + countMembers(group.members) + ' 位 Agent</span>');
  }
  if (kind === "full" && channel) {
    if (channel.mode) meta.push(pill(Object.hasOwn(channelModes, channel.mode) ? channelModes[channel.mode] : channel.mode));
    if (channel.bindings) meta.push('<span class="route-info">' + esc(channel.bindings) + '</span>');
  }
  return '<div class="route-header"><nav class="mesh-route" aria-label="当前位置"><ol>' +
    levels.join("") + '</ol></nav>' + (meta.length ? '<div class="route-meta">' + meta.join("") + '</div>' : '') + '</div>';
}

/** Delegation keeps path-level actions working when SSE updates the header. */
export function bindRouteNavigation(container, onNavigate) {
  const click = event => {
    const control = event.target.closest?.("button[data-route-to]");
    if (control && container.contains(control)) onNavigate(control.dataset.routeTo);
  };
  container.addEventListener("click", click);
  return () => container.removeEventListener("click", click);
}

export function splitToggle({expanded = false, full = false} = {}) {
  const label = full ? "分屏查看" : "切换辅助栏";
  const id = full ? "connectionSplit" : "toggleAux";
  const state = full ? "" : ' aria-controls="connectionSidebar" aria-expanded="' + Boolean(expanded) + '"';
  return '<button type="button" class="route-split" id="' + id + '"' + state + ' aria-label="' + label +
    '" title="' + label + '"><svg aria-hidden="true" viewBox="0 0 20 18" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2.5" width="16" height="13" rx="2"></rect><path d="M11.5 3v12"></path></svg>' +
    (full ? '<span>分屏查看</span>' : "") + '</button>';
}