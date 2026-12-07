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
const channelFields = ["channel_id", "peer_account_id", "channel_mode", "status", "expires_at",
  "created_at", "updated_at", "my_threads_count", "peer_threads_count", "project_key", "allow_task"];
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

export function contactDirectory(channels, archived, now = Date.now()) {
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
    if (!previous || (state === "active" && previous !== "active") ||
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

export function invitationFor(c, detail) {
  if (!c.peer_account_id || !isHistorical(c)) throw new Error("请选择需要重新邀请的历史联系人");
  if (!Array.isArray(detail?.my_threads) && c.my_threads_count !== 0) throw new Error("暂时无法核对我方绑定，请刷新后重试");
  const threads = detail?.my_threads ?? [];
  if (threads.some(t => !t.thread_id || !t.harness)) throw new Error("我方绑定信息不完整，请刷新后重试");
  return {
    peer_account_id: c.peer_account_id, channel_mode: c.channel_mode || "chat", project_key: c.project_key,
    allow_task: c.allow_task === true, threads: threads.map(({thread_id, harness, title}) => ({thread_id, harness, title})),
  };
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
  if (kind === "thread") return row.role === "user";
  if (kind === "contact") return row.sender_id === self;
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
