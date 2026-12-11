import {parseMentions} from "../core/group-mentions.mjs";
import {formatAttachmentsBlock} from "./attachments.mjs";
import {withCloudDb} from "./config.mjs";

const contextBudget = 16 * 1024;

export function addressesLocalAgent(message, account) {
  const agent = {member_id:account, handle:account+"的Agent", display_name:account+" 的 Agent", status:"active"};
  return parseMentions(message.body || "", [agent], message.sender_type || "human").targets.length > 0;
}

function ensureCursorTable(db) {
  const schema = db.prepare(`SELECT count(*) AS tables FROM sqlite_master WHERE type='table'
    AND name IN ('channel_agent_cursors','channel_parent_audiences')`).get();
  if (schema.tables === 2) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS channel_agent_cursors (
      hub_url TEXT NOT NULL, account_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      harness TEXT NOT NULL, thread_id TEXT NOT NULL, last_seq INTEGER NOT NULL,
      PRIMARY KEY(hub_url, account_id, channel_id, harness, thread_id)
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS channel_parent_audiences (
      hub_url TEXT NOT NULL, account_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      msg_id TEXT NOT NULL, visible INTEGER NOT NULL, PRIMARY KEY(hub_url,account_id,channel_id,msg_id)
    )`);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_read_cursors'").get()) {
      db.exec(`INSERT OR IGNORE INTO channel_agent_cursors
        SELECT json_extract(scope,'$[0]'), json_extract(scope,'$[1]'), json_extract(scope,'$[2]'),
          json_extract(scope,'$[3]'), json_extract(scope,'$[4]'), last_delivered_seq
        FROM channel_read_cursors WHERE json_valid(scope)`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function channelCursor(hub, account, channel, target) {
  const scope = [hub, account, channel];
  const key = [...scope, target.harness, target.thread_id];
  const learned = new Map();
  function access(fn) {
    return withCloudDb(db => {
      ensureCursorTable(db);
      return fn(db);
    });
  }
  return {
    read: () => access(db => db.prepare(`SELECT last_seq FROM channel_agent_cursors
      WHERE hub_url=? AND account_id=? AND channel_id=? AND harness=? AND thread_id=?`).get(...key)?.last_seq ?? 0),
    rememberParent: (id, visible) => learned.set(id, visible),
    parentVisible: id => access(db => {
      const row = db.prepare(`SELECT visible FROM channel_parent_audiences
        WHERE hub_url=? AND account_id=? AND channel_id=? AND msg_id=?`).get(...scope,id);
      return row && Boolean(row.visible);
    }),
    advance: seq => access(db => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const insert = db.prepare("INSERT OR IGNORE INTO channel_parent_audiences (hub_url,account_id,channel_id,msg_id,visible) VALUES (?,?,?,?,?)");
        for (const [id, visible] of learned) insert.run(...scope, id, Number(visible));
        db.prepare(`INSERT INTO channel_agent_cursors
          (hub_url,account_id,channel_id,harness,thread_id,last_seq) VALUES (?,?,?,?,?,?)
          ON CONFLICT(hub_url,account_id,channel_id,harness,thread_id)
          DO UPDATE SET last_seq=max(last_seq,excluded.last_seq)`).run(...key,seq);
        db.exec("COMMIT");
        learned.clear();
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }),
  };
}

// A standalone answer inherits its parent's audience, even when it arrives after
// the cursor has passed the question. Older Hub versions expose only response_to.
function channelAudience(account, peer, since, fetchPage, cursor) {
  const parents = new Map();
  let before = since;
  function remember(row) {
    if (row.response_to || row.sender_type !== "human" ||
        (row.sender_id !== account && row.sender_id !== peer)) return false;
    const addressed = addressesLocalAgent(row, account);
    parents.set(row.msg_id, addressed);
    cursor?.rememberParent(row.msg_id, addressed);
    return addressed;
  }
  return async row => {
    if (row.sender_id !== account && row.sender_id !== peer) return false;
    if (row.sender_type === "human") return remember(row);
    if (row.sender_type !== "agent") return false;
    if (!row.response_to) return true; // MCP A2A
    if (parents.has(row.response_to)) return parents.get(row.response_to);
    const stored = cursor?.parentVisible(row.response_to);
    if (stored !== undefined) return stored;
    // A pre-upgrade cursor has no audience index. Inspect older parents only on
    // that cache miss. Never put those older bodies in the prompt or the database.
    while (!parents.has(row.response_to) && before > 0) {
      const start = Math.max(0, before - 100);
      for (const older of await fetchPage(start, before - start)) remember(older);
      before = start;
    }
    return parents.get(row.response_to) === true;
  };
}

const omission = n => n ? `[已省略 ${n} 条较早消息]\n` : "";
const truncated = "… [本条已截短]";

function clipBody(text, byteLimit) {
  let remaining = byteLimit - Buffer.byteLength(truncated);
  if (remaining < 0) throw Error("频道消息头超过上下文预算");
  let excerpt = "";
  for (const point of text) {
    remaining -= Buffer.byteLength(point);
    if (remaining < 0) break;
    excerpt += point;
  }
  return excerpt + truncated;
}

export async function packChannelHistory({message, account, binding, since, request, filesFor, cursor, reservedBytes = 0}) {
  const peer = binding.peer_account_id;
  if (!peer || !Number.isSafeInteger(message.seq)) throw Error("频道消息缺少成员或序号");
  const budget = contextBudget - reservedBytes;
  const path = "/v1/channels/"+encodeURIComponent(message.channel_id)+"/messages";
  async function fetchPage(after, limit) {
    const page = await request(path+"?since="+after+"&limit="+limit);
    if (!Array.isArray(page.messages) || page.messages.some(row => row.channel_id !== message.channel_id)) {
      throw Error("频道历史记录不匹配");
    }
    return page.messages;
  }
  const visible = channelAudience(account, peer, since, fetchPage, cursor);
  const tail = [];
  let count = 0, position = since;
  // Keep only rows that might fit the packer. Count older rows for its omission notice.
  const minimumSize = row => 1 + Buffer.byteLength(row.body || "") + Buffer.byteLength(row.reply || "");
  let retainedBytes = 0;
  while (position < message.seq) {
    const before = position;
    const limit = Math.min(100,message.seq-position);
    for (const row of await fetchPage(position, limit)) {
      if (row.seq > message.seq) break;
      if (row.seq !== position+1 || row.channel_id !== message.channel_id ||
          (row.seq === message.seq && row.msg_id !== message.msg_id)) throw Error("频道未读序号不匹配");
      position = row.seq;
      if (!await visible(row)) {
        if (position === message.seq) throw Error("当前消息不在本机会话的可见范围内");
        continue;
      }
      count++;
      retainedBytes += minimumSize(row);
      tail.push(row);
      while (tail.length > 1 && retainedBytes - minimumSize(tail[0]) >= budget) {
        retainedBytes -= minimumSize(tail.shift());
      }
    }
    if (position === before) throw Error("频道未读记录不完整");
  }
  const newestFirst = [];
  let used = 0;
  for (const row of tail.reverse()) {
    const sender = row.response_to && row.state === "failed" ? "系统"
      : row.sender_type === "agent" ? row.sender_id + " 的 Agent" : row.sender_id;
    const header = count === 1 ? `[${message.channel_id} · ${sender}]\n` : `[#${row.seq} ${sender}] `;
    const separator = newestFirst.length ? 1 : 0;
    const omitted = count - newestFirst.length - 1;
    const roomLeft = budget - used - separator - Buffer.byteLength(header + omission(omitted));
    const body = row.body || "";
    if (newestFirst.length && Buffer.byteLength(body) > roomLeft) break;
    const owner = row.sender_id === account ? peer : account;
    const reply = row.reply ? "\n" + (row.state === "failed" ? "投递失败" : owner + " 的 Agent 回复") + "：" + row.reply : "";
    const suffix = formatAttachmentsBlock(await filesFor(row)) + reply;
    let content = body + suffix;
    if (Buffer.byteLength(content) > roomLeft) {
      if (newestFirst.length) break;
      // Keep the current attachment paths when an oversized body has to be clipped.
      const bodyLimit = roomLeft - Buffer.byteLength(suffix);
      content = bodyLimit >= Buffer.byteLength(truncated)
        ? clipBody(body, bodyLimit) + suffix : clipBody(content, roomLeft);
    }
    const block = header + content;
    newestFirst.push(block);
    used += separator + Buffer.byteLength(block);
  }
  return omission(count - newestFirst.length) + newestFirst.reverse().join("\n");
}
