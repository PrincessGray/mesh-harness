import { channelState, channelStatus, contactInitial } from "./connections.mjs";
import { escapeHtml as esc } from "./markdown.mjs";
import { friendRelation } from "./friends.mjs";

const modes = { chat: "问答", task: "任务", cowork: "协作", handoff: "交接" };
const time = (value) => (typeof value === "number" ? value : Date.parse(value || "") || 0);
const stamp = (row) => time(row.updated_at || row.created_at);
function attachmentText(m) {
  const files = m.files?.length ? m.files : m.attachments;
  return files?.length ? "[附件]" + (files[0]?.name ? " " + files[0].name : "") : "";
}
function preview(row, id, previews) {
  return [previews?.get(id), row.last_message]
    .filter(Boolean)
    .map((m) => ({
      text: String(m.text || m.body || m.content || attachmentText(m))
        .trim()
        .replace(/\s+/g, " "),
      at: time(m.at || m.updated_at || m.created_at),
    }))
    .filter((m) => m.text)
    .sort((a, b) => b.at - a.at)[0];
}
function statusFallback(c, account, now) {
  const at = stamp(c), status = channelStatus(c, account.account_id, now);
  if (c.channel_kind === "direct" && status.tone === "active") {
    return { at, tone: "", text: c.note || "暂无聊天记录" };
  }
  return {
    at,
    tone: status.tone,
    text:
      "[" +
      status.label +
      "] " +
      (c.note || (c.channel_kind === "direct" ? "直接连接" : modes[c.channel_mode] || "会话连接")),
  };
}
function latestContactActivity(p, account, friends, previews, now) {
  const items = p.connections || [];
  const relationship = friendRelation(friends, p.peerId);
  const request = relationship === "incoming" || relationship === "outgoing"
    ? friends[relationship].find((row) => row.peer_account_id === p.peerId) : null;
  const messages = items.map((c) => preview(c, c.channel_id, previews)).filter(Boolean);
  const latestMessage = messages.sort((a, b) => b.at - a.at)[0];
  const incoming = [];
  for (const c of items) {
    if (friends?.supported && c.channel_kind === "direct") continue;
    if (channelStatus(c, account.account_id, now).tone === "incoming") {
      incoming.push(statusFallback(c, account, now));
    }
  }
  if (request && relationship === "incoming") {
    incoming.push({ at: stamp(request), tone: "incoming", text: "[好友申请] " + (request.note || p.peerId) });
  }
  const latestIncoming = incoming.sort((a, b) => b.at - a.at)[0];
  if (latestIncoming && (!latestMessage || latestIncoming.at > latestMessage.at)) {
    return { relationship, last: latestIncoming };
  }
  if (latestMessage) return { relationship, last: latestMessage };
  const fallbacks = items.map((c) => statusFallback(c, account, now));
  if (request && relationship === "outgoing") {
    fallbacks.push({ at: stamp(request), tone: "outgoing", text: "[已发申请] " + (request.note || p.peerId) });
  }
  return { relationship, last: fallbacks.sort((a, b) => b.at - a.at)[0] };
}
export function networkRows({
  account = {},
  rooms = [],
  friends,
  people = [],
  pairs = [],
  unread = new Set(),
  previews,
  now = Date.now(),
}) {
  const rows = rooms
    .filter((r) => account.configured || r.scope !== "cloud")
    .map((r) => {
      const incoming = r.my_status === "pending";
      const m = preview(r, r.room_id, previews);
      const summary =
        (r.users?.length || 1) +
        " 人 · " +
        (r.members || r.agents || []).filter((a) => a.status !== "removed").length +
        " 位 Agent";
      return {
        id: r.room_id,
        action: "group",
        avatar: "group",
        title: r.title,
        pinned: incoming,
        pending: incoming ? 1 : 0,
        tone: incoming ? "incoming" : "",
        unread: unread.has(r.room_id),
        at: Math.max(stamp(r), m?.at || 0),
        text: incoming ? "[待你接受] " + (r.invite_note || "群聊邀请") : m?.text || summary,
      };
    });
  if (account.configured) {
    for (const p of people) {
      const items = p.connections || [];
      if (!p.peerId && !items.length) continue;
      const { relationship, last } = latestContactActivity(p, account, friends, previews, now);
      rows.push({
        id: p.id,
        action: p.peerId ? "chat" : "channel",
        title: p.peerId || "待领取邀请",
        avatar: p.peerId ? "person" : "invite",
        initial: contactInitial(p.peerId),
        at: last?.at || 0,
        text: last?.text || (relationship === "friend" ? "暂无聊天记录" : "暂无活跃连接"),
        tone: last?.tone,
        unread: items.some((c) => unread.has(c.channel_id)),
        pending: Number(relationship === "incoming") + items.filter(c =>
          (!friends?.supported || c.channel_kind !== "direct") && channelStatus(c, account.account_id, now).tone === "incoming").length,
      });
    }
    for (const p of pairs) {
      if (!p.guest_id || channelState(p, now) !== "active") continue;
      const m = preview(p, p.guest_id, previews);
      rows.push({
        id: p.guest_id,
        action: "guest",
        avatar: "guest",
        title: p.note || p.title || "一次性配对",
        at: Math.max(stamp(p), m?.at || 0),
        text: m?.text || "口令直连 · " + (modes[p.mode] || "问答"),
        unread: unread.has(p.guest_id),
        pending: 0,
      });
    }
  }
  return rows.sort(
    (a, b) =>
      Number(!!b.pinned) - Number(!!a.pinned) ||
      b.at - a.at ||
      a.title.localeCompare(b.title, "zh-CN") ||
      a.id.localeCompare(b.id),
  );
}
const paths = {
  group:
    '<circle cx="9" cy="8" r="3"/><path d="M3 19v-2a6 6 0 0 1 12 0v2M16 5a3 3 0 0 1 0 6m2 2a5 5 0 0 1 3 4v2"/>',
  guest: '<path d="M10 13a4 4 0 0 0 6 .5l3-3a4 4 0 0 0-6-6l-2 2m3 5a4 4 0 0 0-6-.5l-3 3a4 4 0 0 0 6 6l2-2"/>',
  invite: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/>',
};
const day = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" });
const hour = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
function badge(n) {
  return n > 0
    ? '<span class="net-badge" aria-label="' + n + ' 条待处理邀请">' + (n > 99 ? "99+" : n) + "</span>"
    : "";
}
function button(action, label, extra = "") {
  return (
    '<button type="button" class="net-shortcut" data-net-action="' +
    action +
    '" ' +
    extra +
    ">" +
    label +
    "</button>"
  );
}
const graphemes = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
function previewText(row) {
  if (row.tone) return row.text;
  let summary = "",
    count = 0;
  for (const { segment } of graphemes.segment(row.text)) {
    if (count === 120) return summary + "…";
    summary += segment;
    count++;
  }
  return summary;
}
function rowHtml(r, state, address = false) {
  const action = address && r.action === "chat" ? "person" : r.action,
    selected = state.selected || {};
  const active =
    (r.action === "chat" &&
      (selected.peerId === r.id ||
        (["direct", "person", "peerDetail"].includes(selected.kind) && selected.id === r.id))) ||
    (selected.id === r.id &&
      { group: "group", guest: "guest", channel: "contact" }[r.action] === selected.kind);
  const icon =
    r.avatar === "person"
      ? esc(r.initial)
      : '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        paths[r.avatar] +
        "</svg>";
  const date =
    r.at && !address
      ? (new Date(r.at).toDateString() === new Date(state.now ?? Date.now()).toDateString()
          ? hour
          : day
        ).format(r.at)
      : "";
  return (
    '<button type="button" class="net-row" data-net-action="' +
    action +
    '" data-net-id="' +
    esc(r.id) +
    '"' +
    (active ? ' aria-current="true"' : "") +
    ">" +
    '<span class="net-avatar net-avatar-' +
    r.avatar +
    '">' +
    icon +
    '</span><span class="net-copy"><strong>' +
    esc(r.title) +
    "</strong>" +
    (address
      ? ""
      : '<span class="net-preview' +
        (r.tone ? " tone-" + r.tone : "") +
        '" title="' +
        esc(r.text) +
        '">' +
        esc(previewText(r)) +
        "</span>") +
    "</span>" +
    '<span class="net-trail">' +
    (date ? '<time datetime="' + new Date(r.at).toISOString() + '">' + esc(date) + "</time>" : "") +
    (badge(r.pending) ||
      (r.unread ? '<span class="net-unread" role="img" aria-label="未读消息"></span>' : "")) +
    "</span></button>"
  );
}
export function networkListHtml(rows, state) {
  const query = (state.query || "").trim().toLocaleLowerCase();
  const visible = rows.filter((r) => !query || (r.title + " " + r.text).toLocaleLowerCase().includes(query));
  if (state.subtab !== "contacts") {
    const selected = ["superAgent","super-agent"].includes(state.selected?.kind);
    const pinned = '<button type="button" class="net-row net-super-agent" data-net-action="super-agent"' +
      (selected ? ' aria-current="true"' : '') + '><span class="net-avatar"><img src="/icons/mesh.svg" width="24" height="24" alt=""></span>' +
      '<span class="net-copy"><strong>Super Agent</strong></span></button>';
    return pinned + (
      visible.map((r) => rowHtml(r, state)).join("") ||
      '<div class="net-empty">' +
        (query ? "没有匹配的聊天" : state.account?.configured ? "暂无消息" : "暂无本机群聊") +
        "</div>"
    );
  }
  let html = state.account?.configured
    ? '<div class="net-address-actions">' +
      button("pending", "<span>待处理邀请</span>" + badge(rows.reduce((n, r) => n + r.pending, 0))) +
      '<div class="net-links">' +
      button("invite", state.friends?.supported ? "添加好友" : "添加联系人") +
      button("pair", "生成口令") +
      button("join", "加入连接") +
      "</div></div>"
    : "";
  for (const [permanent, label] of [
    [true, state.friends?.supported ? "好友" : "长期联系人"],
    [false, "临时联系人"],
  ]) {
    const members = visible
      .filter((r) => r.action === "chat" && !!state.permanent?.has(r.id) === permanent)
      .sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
    if (members.length)
      html +=
        '<section class="net-section"><h3>' +
        label +
        "</h3>" +
        members.map((r) => rowHtml(r, state, true)).join("") +
        "</section>";
  }
  const groups = visible.filter((r) => r.action === "group"),
    open = !state.groupsCollapsed || !!query;
  return (
    html +
    '<section class="net-section">' +
    button(
      "toggle-groups",
      "<span>我的群聊 <small>" +
        groups.length +
        '</small></span><span aria-hidden="true">' +
        (open ? "▾" : "▸") +
        "</span>",
      'aria-controls="netRoomIndex" aria-expanded="' + open + '"',
    ) +
    '<div id="netRoomIndex"' +
    (open ? "" : " hidden") +
    ">" +
    (groups.map((r) => rowHtml(r, state, true)).join("") || '<div class="net-empty">暂无群聊</div>') +
    "</div></section>"
  );
}
export function mountNetworkSidebar({ onAction }) {
  const byId = (id) => document.getElementById(id),
    side = document.querySelector(".sidebar");
  const menu = byId("networkMenu"),
    add = byId("networkAdd"),
    nav = byId("networkNav"),
    list = byId("networkList");
  let lastHtml = "";
  function showMenu(open, restore = false) {
    menu.hidden = !open;
    add.setAttribute("aria-expanded", String(open));
    if (open) menu.querySelector("button:not([hidden])")?.focus();
    else if (restore) add.focus();
  }
  add.addEventListener("click", () => showMenu(menu.hidden));
  for (const type of ["click", "focusin"])
    document.addEventListener(type, (e) => {
      if (!menu.hidden && !e.target.closest(".net-menu-wrap")) showMenu(false);
    });
  side.addEventListener("keydown", (e) => {
    if (e.target === add && e.key === "ArrowDown") {
      e.preventDefault();
      showMenu(true);
    } else if (e.key === "Escape" && !menu.hidden) {
      e.preventDefault();
      showMenu(false, true);
    } else if (menu.contains(e.target) && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      const items = [...menu.querySelectorAll("button:not([hidden])")],
        i = items.indexOf(e.target);
      const next =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? items.length - 1
            : (i + items.length + (e.key === "ArrowDown" ? 1 : -1)) % items.length;
      items[next]?.focus();
    }
  });
  side.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-net-action]");
    if (!btn) return;
    if (menu.contains(btn)) showMenu(false, true);
    onAction(btn.dataset.netAction, btn.dataset.netId || "");
  });
  return {
    render(state) {
      const shown = state.tab === "messages";
      nav.hidden = !shown;
      add.hidden = !shown;
      add.parentElement.hidden = !shown;
      byId("externalSort").hidden = shown;
      if (!shown) {
        if (!menu.hidden) showMenu(false);
        return;
      }
      for (const b of menu.querySelectorAll("[data-cloud-only]")) b.hidden = !state.account?.configured;
      menu.querySelector('[data-net-action="invite"]').textContent = state.friends?.supported ? "添加好友" : "添加联系人 / 邀请";
      for (const b of nav.querySelectorAll("button"))
        b.setAttribute("aria-pressed", String(b.dataset.netId === (state.subtab || "messages")));
      const rows = networkRows(state);
      byId("networkPendingCount").innerHTML = badge(rows.reduce((n, r) => n + r.pending, 0));
      const html = networkListHtml(rows, state);
      if (html === lastHtml) return;
      const focus = list.contains(document.activeElement) && document.activeElement.dataset;
      list.innerHTML = html;
      lastHtml = html;
      if (focus?.netAction)
        [...list.querySelectorAll("[data-net-action]")]
          .find((b) => b.dataset.netAction === focus.netAction && b.dataset.netId === focus.netId)
          ?.focus({ preventScroll: true });
    },
  };
}
