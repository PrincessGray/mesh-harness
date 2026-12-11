import { displayMessage } from "./markdown.mjs";

const names = {
  codex: "Codex", antigravity: "Antigravity", deepseek: "DSH", "deepseek-harness": "DSH",
  claude: "Claude", claude_code: "Claude", "claude-code": "Claude", workbuddy: "WorkBuddy", doubao: "豆包",
};

export function channelState(c, now = Date.now()) {
  if (c.status === "revoked" || c.status === "closed") return c.status;
  if (c.expires_at && Date.parse(c.expires_at) <= now) return "expired";
  return c.status;
}

export const isHistorical = c => ["expired", "revoked", "closed"].includes(channelState(c));

export function bindingPair(c, detail) {
  function side(refs, count, who) {
    if (refs?.length) return refs.map(t => [names[t.harness] || t.harness, t.title || "未命名会话"].filter(Boolean).join(" · ")).join("、");
    if (who === "对方" && detail?.peer_pending && count > 0) return "对方绑定待确认";
    if (who === "对方" && detail?.peer_history_unavailable && count > 0) return "对方历史绑定未确认";
    if (Array.isArray(refs) || count === 0) return who + "未绑定";
    return who + (detail?.error ? "绑定暂不可用" : "绑定读取中…");
  }
  return {
    mine: side(detail?.my_threads, c.my_threads_count, "我方"),
    theirs: side(detail?.threads, c.peer_threads_count, "对方"),
  };
}

export function contactInitial(peer) {
  return Array.from(peer || "")[0]?.toLocaleUpperCase() || "邀";
}

export function directRoutes(person, accountId, now = Date.now()) {
  const rows = person.connections.filter(c => c.channel_kind === "direct").sort((a,b) =>
    (Date.parse(b.updated_at || b.created_at) || 0) - (Date.parse(a.updated_at || a.created_at) || 0));
  const pending = rows.filter(c => channelState(c, now) === "pending");
  const chats = pending.filter(c => (c.channel_mode || "chat") === "chat");
  const active = rows.find(c => channelState(c, now) === "active");
  return {active, primary:active || pending[0] || rows[0],
    pending, invitation:chats.find(c => c.initiator_id === accountId) || chats[0]};
}

const endedStatus = {label:"已结束", tone:"neutral"};
const channelLabels = {
  active: {label:"正在连接", tone:"active"},
  incoming: {label:"待你接受", tone:"incoming"},
  outgoing: {label:"等待对方接受", tone:"outgoing"},
  pending: {label:"邀请待接受", tone:"neutral"},
  expired: endedStatus,
  revoked: endedStatus,
  closed: endedStatus,
};

// A retired direct channel remains readable after the permission to send ends.
export function directHistoryId(person, accountId, instant) {
  const routes = directRoutes(person, accountId);
  return (instant ? routes.primary : routes.active)?.channel_id;
}

export async function sendInstantDirect(person, accountId, payload, api, checkAccount) {
  checkAccount();
  let channel = directRoutes(person, accountId).active;
  if (!channel) {
    channel = await api("/api/channels", "POST", {
      peer_account_id:person.peerId, channel_kind:"direct", channel_mode:"chat",
    });
  }
  checkAccount();
  if (!channel?.channel_id || channel.channel_kind !== "direct" || channelState(channel) !== "active")
    throw Error("直接聊天尚未接通，请刷新联系人后重试");
  return api("/api/send", "POST", {...payload, thread:channel.channel_id});
}

export function directAgentMembers(account, peer, config) {
  if (!account || !peer || !config?.enabled || !config.capabilities?.direct_super_agent) return [];
  return [account, peer].map(id => ({handle:id + " 的 Agent", display_name:id + "的Agent"}));
}

function pendingDirection(channel, accountId) {
  if (!accountId || !channel.initiator_id) return "pending";
  return channel.initiator_id === accountId ? "outgoing" : "incoming";
}

export function channelStatus(channel, accountId, now = Date.now()) {
  const state = channelState(channel, now);
  const key = state === "pending" ? pendingDirection(channel, accountId) : state;
  return Object.hasOwn(channelLabels, key) ? channelLabels[key] : {label:"状态未知", tone:"neutral"};
}

export function directSubtitle(channel) {
  const note = channel?.note?.trim() || "";
  return {text:note ? "直接连接 · " + note : "直接连接", title:note};
}

export function directComposerState({permanent, connections = [], instant = false, draftState, posting = false}, now = Date.now()) {
  const locked = !permanent && !connections.some(channel => channelState(channel, now) === "active" &&
    (!instant || (channel.channel_kind ?? "session") === "session"));
  const readOnly = draftState === "creating" || draftState === "sending";
  return {
    locked, readOnly,
    sendDisabled: locked || readOnly || posting || draftState === "waiting",
    placeholder: locked ? (instant ? "连接已结束，加为好友后可随时联系" : "连接恢复后可直连（临时联系人）") : "发送消息…",
  };
}

export function channelPlaceholder(c, accountId) {
  if (channelState(c) === "active") return "发送消息…";
  if (channelState(c) === "pending") return c.initiator_id === accountId
    ? "对方接受邀请后即可发送消息" : "请先在上方接受邀请";
  return "连接已结束，可点击重建连接继续";
}

// A first message belongs to the invitation the user saw. Another active
// channel, a later login or a second directory refresh must never deliver it.
export function createDirectDrafts({invite, send, changed}) {
  const drafts = new Map();
  function current(peer, entry) { return drafts.get(peer) === entry; }
  async function queue(peer, text, invitation) {
    if (drafts.has(peer)) return;
    const entry = {text, state:"creating"};
    drafts.set(peer, entry);
    changed(peer);
    try {
      const channel = invitation || await invite(peer);
      if (!current(peer,entry)) return;
      if (!channel?.channel_id) throw new Error("未取得邀请编号");
      if (channel.channel_kind !== "direct") throw new Error("需要独立的直接连接，请检查云端 Hub 版本");
      entry.channelId = channel.channel_id;
      entry.state = "waiting";
      changed(peer);
    } catch (e) {
      if (current(peer,entry)) { entry.state="failed"; entry.error=e.message; changed(peer); }
    }
  }
  async function sync(channels) {
    await Promise.all([...drafts].map(async ([peer,entry]) => {
      if (entry.state !== "waiting") return;
      const channel = channels.find(c => c.channel_kind === "direct" && c.channel_id === entry.channelId && c.peer_account_id === peer);
      if (!channel) return;
      const state = channelState(channel);
      if (state === "pending") return;
      if (state !== "active") {
        entry.state="cancelled"; changed(peer); return;
      }
      entry.state="sending";
      changed(peer);
      try {
        await send(entry.channelId,entry.text);
        if (current(peer,entry)) {drafts.delete(peer); changed(peer,"sent",entry.text);}
      } catch (e) {
        if (current(peer,entry)) {entry.state="failed"; entry.error=e.message; changed(peer);}
      }
    }));
  }
  return {queue, sync, get:peer => drafts.get(peer), clear:() => drafts.clear(),
    hasWaiting:() => [...drafts.values()].some(d => d.state === "waiting"),
    cancel(peer) { if (drafts.get(peer)?.state !== "sending") { drafts.delete(peer); changed(peer); } }};
}

function scopedKey(name, account) {
  if (!account?.configured || typeof account.url !== "string" || !account.url ||
      typeof account.account_id !== "string" || !account.account_id) return null;
  return "mesh-harness." + name + ".v1:" + JSON.stringify([account.url.replace(/\/+$/, ""), account.account_id]);
}

export const archiveKey = account => scopedKey("archived-channels", account);

export const sidebarChannelsKey = account => scopedKey("sidebar-channels", account);

// Persist directory metadata only. Message bodies, invitation keys and live
// execution state belong to their respective endpoints.
const fields = (row, keys) => Object.fromEntries(keys.filter(k => k in row).map(k => [k, row[k]]));
const threadFields = ["harness", "thread_id", "title", "updated_at"];
const channelFields = ["channel_id", "channel_kind", "initiator_id", "peer_id", "peer_account_id", "channel_mode", "status", "expires_at",
  "created_at", "updated_at", "note", "my_threads_count", "peer_threads_count", "project_key", "allow_task"];
const memberFields = ["member_id", "thread_id", "harness", "owner_user_id", "display_name", "handle", "status"];
const prefix = "mesh-harness.sidebar.v1:";

export function createSidebarCache(storage) {
  function read(key) {
    try { return key ? JSON.parse(storage.getItem(key)) : null; }
    catch { return null; }
  }
  function write(key, value) {
    try { if (key) storage.setItem(key, JSON.stringify(value)); }
    catch { /* Storage may be full or disabled. The live UI still works. */ }
  }
  function list(key, valid) {
    const rows = read(key);
    return Array.isArray(rows) && rows.every(r => r && valid(r)) ? rows : null;
  }
  const navigationKey = prefix + "navigation";
  return {
    navigation() {
      const nav = read(navigationKey);
      return {
        tab: nav?.tab === "messages" ? "messages" : "external",
        filter: ["codex", "antigravity", "deepseek", "workbuddy", "doubao"].includes(nav?.filter) ? nav.filter : "all",
      };
    },
    saveNavigation(tab, filter) { write(navigationKey, {tab, filter}); },
    threads(filter) {
      return list(prefix + "threads:" + filter, r => typeof r.thread_id === "string" && typeof r.harness === "string");
    },
    saveThreads(filter, rows) { write(prefix + "threads:" + filter, rows.map(r => fields(r, threadFields))); },
    rooms() {
      return list(prefix + "rooms", r => typeof r.room_id === "string" && Array.isArray(r.users) && Array.isArray(r.members)
        && r.users.every(u => u && typeof u.user_id === "string") && r.members.every(m => m && typeof m.member_id === "string"));
    },
    saveRooms(rows) {
      write(prefix + "rooms", rows.map(r => ({
        room_id: r.room_id, title: r.title,
        users: r.users.map(u => fields(u, ["user_id", "display_name"])),
        members: r.members.map(m => fields(m, memberFields)),
      })));
    },
    channels(account) { return list(sidebarChannelsKey(account), r => typeof r.channel_id === "string"); },
    saveChannels(account, rows) {
      const key = sidebarChannelsKey(account);
      if (key) write(key, rows.map(r => fields(r, channelFields)));
    },
    changeAccount(previous, next) {
      const oldKey = sidebarChannelsKey(previous);
      if (oldKey && oldKey !== sidebarChannelsKey(next)) {
        try { storage.removeItem(oldKey); } catch {}
      }
    },
  };
}

export function readPermanentPeers(storage, account) {
  const key = scopedKey("permanent-peers", account);
  if (!key) return new Set();
  try {
    const items = JSON.parse(storage.getItem(key));
    return new Set(Array.isArray(items) ? items.filter(id => typeof id === "string" && id.trim()) : []);
  } catch { return new Set(); }
}

export function setPeerPermanent(storage, account, id, permanent) {
  const key = scopedKey("permanent-peers", account);
  if (!key || !id?.trim()) throw new Error("请先确认当前账号和联系人");
  const peers = readPermanentPeers(storage, account);
  if (permanent) peers.add(id);
  else peers.delete(id);
  storage.setItem(key, JSON.stringify([...peers]));
}

export function contactDirectory(channels, archived = [], now = Date.now()) {
  const hidden = new Set(archived.map(c => c.channel_id));
  const people = new Map();
  for (const channel of channels) {
    const peerId = channel.peer_account_id?.trim() || null;
    const state = channelState(channel, now);
    if (!peerId && state !== "pending" && state !== "active") continue;
    const id = peerId || channel.channel_id;
    if (!people.has(id)) people.set(id, {id, peerId, connections:[], selected:null});
    const person = people.get(id);
    if (hidden.has(channel.channel_id)) continue;
    person.connections.push(channel);
    const previous = person.selected && channelState(person.selected, now);
    const stamp = c => Date.parse(c.updated_at || c.created_at) || 0;
    if (!previous || (state === previous && stamp(channel) > stamp(person.selected)) || (state === "active" && previous !== "active") ||
        (state === "pending" && !["active","pending"].includes(previous))) person.selected = channel;
  }
  return [...people.values()];
}

export function readArchive(storage, account) {
  const key = archiveKey(account);
  if (!key) return [];
  try {
    const rows = JSON.parse(storage.getItem(key));
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}

function storeArchive(storage, account, rows) {
  const key = archiveKey(account);
  if (!key) throw new Error("请先确认当前云端账号");
  storage.setItem(key, JSON.stringify(rows));
}

export function archiveChannel(storage, account, row) {
  const rows = readArchive(storage, account).filter(c => c.channel_id !== row.channel_id);
  storeArchive(storage, account, [...rows, row]);
}

export function restoreChannels(storage, account, ids) {
  storeArchive(storage, account, readArchive(storage, account).filter(c => !ids.has(c.channel_id)));
}

export function requestReactivation(channel, api) {
  if (!channel.channel_id || !channel.peer_account_id || !isHistorical(channel))
    throw new Error("请选择与原联系人的历史连接");
  return api("/api/channels/" + encodeURIComponent(channel.channel_id) + "/reactivate", "POST", {});
}

const messageStates = {
  queued:"排队中", delivered:"已送达", files_ready:"附件已就绪", agent_done:"已回复", failed:"发送失败",
};

export function mentionInsertion(prefix, name) {
  const space = /[\p{L}\p{N}_@]$/u.test(prefix) ? " " : "";
  return space + "@" + name + " ";
}

export function channelAgentMembers(channel, account) {
  if (!account || !channel.peer_account_id || (channel.channel_kind ?? "session") !== "session") return [];
  return [account, channel.peer_account_id].map(owner => ({handle:owner+" 的 Agent", display_name:owner+"的Agent"}));
}

export function channelAttachments(message) {
  return message.files?.length ? message.files : message.attachments || [];
}

export function channelMessageParts(message, accountId, peerId, formatTime) {
  if (message.response_to && (message.state === "failed" || message.response_failed === true)) {
    return [{error:message.sender_id+" 的 Agent："+message.body, meta:formatTime(message.created_at)}];
  }
  const mine = message.sender_id === accountId;
  const queuedCowork = message.mode === "cowork" && message.sender_type === "agent" && message.state === "agent_done" && !message.reply;
  const stateLabel = queuedCowork ? "已送达" : (messageStates[message.state] || message.state);
  const sent = {
    mine, name:message.sender_type === "agent" ? message.sender_id + " 的 Agent" : message.sender_id,
      body:message.body, files:channelAttachments(message),
    meta:[stateLabel, formatTime(message.created_at)].filter(Boolean).join(" · "),
  };
  if (!message.reply) return [sent];
  const meta = formatTime(message.updated_at || message.created_at);
  if (message.state === "failed") return [sent, {error:message.reply, meta}];
  const owner = mine ? peerId : accountId;
  return [sent, {name:owner ? owner + " 的 Agent" : (mine ? "对方 Agent" : "我方 Agent"), reply:message.reply, meta}];
}

const historyKey = "mesh-harness.history.v1";
const historyFields = {
  thread: ["message_number", "timestamp", "role", "text"],
  group: ["seq", "message_id", "created_at", "sender_type", "sender_name", "sender_user_id", "owner_user_id", "harness", "content"],
};
const historyLimit = 256 * 1024; // UTF-16 code units, at most 512 KiB on disk before storage overhead.
export function createHistoryCache(storage) {
  function entries() {
    try {
      const rows = JSON.parse(storage.getItem(historyKey));
      return Array.isArray(rows) ? rows.filter(e => e && typeof e.key === "string" && Array.isArray(e.rows)) : [];
    } catch { return []; }
  }
  function store(entry, all) {
    const rest = all.filter(e => e.key !== entry.key).slice(0, 14);
    for (;;) {
      const json = JSON.stringify([entry, ...rest]);
      if (json.length <= historyLimit) {
        try { storage.setItem(historyKey, json); return; } catch { /* Try evicting the oldest entry. */ }
      }
      if (!rest.length) return;
      rest.pop();
    }
  }
  return {
    read(key) {
      const all = entries(), found = all.find(e => e.key === key);
      if (found && !found.rows.every(row => row && typeof row === "object" &&
          Number.isSafeInteger(row.message_number ?? row.seq))) return undefined;
      if (found && all[0] !== found) store(found, all);
      return found;
    },
    write(kind, key, rows, before) {
      if (!historyFields[kind]) return;
      let remaining = 32 * 1024;
      const tail = [];
      for (let i = rows.length - 1; i >= Math.max(0, rows.length - 30) && remaining > 0; i--) {
        const row = fields(rows[i], historyFields[kind]);
        const prop = kind === "thread" ? "text" : "content";
        const role = kind === "thread" ? row.role : row.sender_type === "human" ? "user" : "assistant";
        let body = displayMessage(rows[i][prop] ?? rows[i].content, role);
        if (body.length > remaining) body = body.slice(0, remaining) + "…";
        row[prop] = body;
        tail.unshift(row);
        remaining -= body.length;
      }
      store({key, rows:tail, before: kind === "thread" && tail.length < rows.length ? tail[0]?.message_number : before}, entries());
    },
  };
}

export const runningTurn = status => ["queued","dispatching","running","native_running","native_queued"].includes(status);
export const messageSeq = row => row?.message_number ?? row?.seq ?? 0;

function isOwnRow(kind, row, self) {
  if (kind === "thread" || kind === "guest") return row.role === "user";
  if (kind === "contact" || kind === "direct") return row.sender_id === self && row.sender_type !== "agent";
  return row.sender_type === "human" && (row.sender_user_id === self || row.sender_user_id === "local");
}

// Match only previously unseen rows in this conversation. Advancing the boundary
// for repeated text prevents a second send claiming an echo from the first poll.
export function reconcileOutgoing(pending, rows, kind, self) {
  for (const [i, item] of pending.entries()) {
    if (item.echo || item.error) continue;
    const echo = rows.find(row => {
      if (!isOwnRow(kind, row, self)) return false;
      if (item.after == null) {
        // On a cold cloud/room view the GET may see the write before the POST receipt arrives.
        if (kind === "thread" || !(Date.parse(row.created_at) >= item.sentAt)) return false;
      } else if (messageSeq(row) <= item.after) return false;
      if (item.receiptSeq) return messageSeq(row) === item.receiptSeq;
      return displayMessage(row.text ?? row.content ?? row.body, "user").trim() === item.text;
    });
    if (!echo) continue;
    item.echo = messageSeq(echo);
    for (const later of pending.slice(i + 1)) {
      if (later.text === item.text && later.after != null) later.after = Math.max(later.after, item.echo);
    }
  }
}

// A reply can be visible in native history one poll before the ledger catches up.
export function thinkingState(previous, turn, rows, local) {
  const lastReply = rows.findLast(m => m.role === "assistant" && displayMessage(m.text ?? m.content, m.role).trim());
  const reply = messageSeq(lastReply);
  const key = turn?.turn_id ?? turn?.started_at ?? "native";
  const active = runningTurn(turn?.status);
  const sameRun = previous?.key === key && previous.active;
  const freshReply = active && (sameRun ? reply > previous.reply || previous.answered :
    !!lastReply && Date.parse(lastReply.timestamp) >= Date.parse(turn?.started_at));
  const awaitingLocal = local.some(item => !item.error && !item.done && !(item.echo && reply > item.echo));
  const localAnswered = local.some(item => item.echo && reply > item.echo && (!item.turnId || item.turnId === key));
  const answered = !!(freshReply || localAnswered);
  return {key, active, reply, answered, visible: awaitingLocal || (active && !answered)};
}

export function invitationActions(channel, accountId, viewKind = "contact") {
  if (channelState(channel) !== "pending") return [];
  const direction = pendingDirection(channel, accountId);
  if (direction === "incoming") return ["accept","reject"];
  if (direction === "outgoing" && viewKind === "contact") return ["revoke"];
  return [];
}

export function parseJoinText(raw) {
  // Only the instruction above the optional purpose line contains pairing credentials.
  const text = raw.trim().split(/\r?\n备注：/, 1)[0], hubs = new Set();
  const rest = text.replace(/https?:\/\/[^\s<>"'，。；、（）()【】]+/giu, link => {
    const url = new URL(link);
    if (url.username || url.password || url.search || url.hash) throw Error("请输入不含凭据或查询参数的 Hub 地址");
    hubs.add(url.href.replace(/\/(?:pair-skill|skill)\/?$/,"").replace(/\/+$/,""));
    return " ";
  });
  const codes = new Set(rest.match(/(?<![\w-])(?:mp|inv)_[A-Za-z0-9_-]+/g) || []);
  if (!codes.size && /^[A-Za-z0-9_-]{1,256}$/.test(text) && !/^(mpg|mph|acc|dev|mp|inv)_/.test(text)) codes.add(text);
  if (codes.size !== 1 || hubs.size > 1) throw Error("请粘贴一份分享语，或单独输入口令或邀请码");
  const [code] = codes;
  return {kind:code.startsWith("mp_") ? "guest" : "channel", code, hub:[...hubs][0] || ""};
}
