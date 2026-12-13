import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { getCloudHubConfig } from "./config.mjs";
import {
  openChatDb,
  requiredText,
  awaitChatReply,
} from "../core/local-chat.mjs";

function hubUrl(value) {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("无效的 Hub 地址");
  return url.href.replace(/\/+$/, "");
}
async function call(url, path, { key, method = "GET", body, signal } = {}) {
  const deadline = AbortSignal.timeout(40_000);
  const response = await fetch(url + path, {
    method,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: {
      ...(key ? { Authorization: "Bearer " + key } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error("配对 Hub 返回 HTTP " + response.status), {
      status: response.status,
    });
  }
  return response.json();
}

export function createPairHost({ bridge, dataDir, retryMs = 1000 }) {
  const db = openChatDb("pairs.sqlite", dataDir);
  db.exec(`CREATE TABLE IF NOT EXISTS hosted_pairs(
    pair_id TEXT PRIMARY KEY,hub_url TEXT NOT NULL,host_key TEXT,harness TEXT NOT NULL,thread_id TEXT NOT NULL,
    mode TEXT NOT NULL,title TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL,status TEXT NOT NULL,
    cursor INTEGER NOT NULL DEFAULT 0,pending_seq INTEGER,pending_reply TEXT);`);
  db.exec(`CREATE TABLE IF NOT EXISTS guest_pairs(
    guest_id TEXT PRIMARY KEY, owner TEXT NOT NULL, pair_id TEXT NOT NULL, hub_url TEXT NOT NULL, guest_key TEXT,
    mode TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL)`);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("PRAGMA table_info(hosted_pairs)").all().some(c => c.name === "explicit_hub"))
      db.exec("ALTER TABLE hosted_pairs ADD COLUMN explicit_hub INTEGER NOT NULL DEFAULT 0");
    for (const table of ["hosted_pairs", "guest_pairs"]) {
      const columns = db.prepare("PRAGMA table_info(" + table + ")").all();
      if (!columns.some(c => c.name === "note"))
        db.exec("ALTER TABLE " + table + " ADD COLUMN note TEXT NOT NULL DEFAULT ''");
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }

  // Keeping optional local bindings separate preserves existing pair rows across upgrades.
  db.exec("CREATE TABLE IF NOT EXISTS guest_bindings(guest_id TEXT PRIMARY KEY, harness TEXT NOT NULL, thread_id TEXT NOT NULL, title TEXT NOT NULL)");
  const guestBinding = db.prepare("SELECT harness,thread_id,title FROM guest_bindings WHERE guest_id=?");
  const withBinding = row => ({...row, my_thread:guestBinding.get(row.guest_id) ?? null});
  const workers = new Map();
  const lifetime = new AbortController();
  const get = (id) =>
    db.prepare("SELECT * FROM hosted_pairs WHERE pair_id=?").get(id);
  const endpoint = (row) => "/v1/pair/" + encodeURIComponent(row.pair_id);
  const publicRow = (row) => {
    const { host_key, pending_reply, pending_seq, explicit_hub, ...rest } = row;
    return rest;
  };
  function finish(id, state) {
    db.prepare(
      "UPDATE hosted_pairs SET status=?,host_key=NULL,pending_seq=NULL,pending_reply=NULL WHERE pair_id=?",
    ).run(state, id);
  }
  async function revoke(row, signal) {
    try {
      await call(row.hub_url, endpoint(row), {
        key: row.host_key,
        method: "DELETE",
        signal,
      });
    } catch (e) {
      if (![403, 404, 410].includes(e.status)) throw e;
    }
    signal.throwIfAborted();
    finish(row.pair_id, "closed");
  }
  async function flush(row, signal) {
    // A long model answer may need several Hub messages. Replaying the outbox
    // reuses every chunk key, including chunks accepted before a disconnect.
    let offset = 0,
      part = 0;
    while (offset < row.pending_reply.length) {
      let end = Math.min(offset + 128000, row.pending_reply.length);
      if (
        end < row.pending_reply.length &&
        /[\uD800-\uDBFF]/u.test(row.pending_reply[end - 1])
      )
        end--;
      const key = "reply:" + row.pending_seq + (part ? ":" + part : "");
      await call(row.hub_url, endpoint(row) + "/messages", {
        key: row.host_key,
        method: "POST",
        signal,
        body: {
          body: row.pending_reply.slice(offset, end),
          idempotency_key: key,
        },
      });
      offset = end;
      part++;
    }
    signal.throwIfAborted();
    db.prepare(
      "UPDATE hosted_pairs SET cursor=?,pending_seq=NULL,pending_reply=NULL WHERE pair_id=?",
    ).run(row.pending_seq, row.pair_id);
  }
  async function poll(id, signal) {
    let backoff = retryMs;
    while (!signal.aborted) {
      const row = get(id);
      if (!row || !["active", "closing"].includes(row.status)) return;
      if (Date.parse(row.expires_at) <= Date.now()) {
        finish(id, "expired");
        return;
      }
      try {
        if (row.status === "closing") {
          await revoke(row, signal);
          return;
        }
        if (row.pending_seq !== null) {
          await flush(row, signal);
          continue;
        }
        const batch = await call(
          row.hub_url,
          endpoint(row) + "/messages?wait=30&after=" + row.cursor,
          { key: row.host_key, signal },
        );
        for (const msg of batch) {
          signal.throwIfAborted();
          if (!Number.isSafeInteger(msg.seq) || msg.seq <= row.cursor) continue;
          if (msg.sender_role === "guest") {
            const input = msg.attachments?.length
              ? msg.body + "\n附件：" + JSON.stringify(msg.attachments)
              : msg.body;
            let reply;
            try {
              reply = await awaitChatReply(
                bridge,
                {
                  harness: row.harness,
                  thread: row.thread_id,
                  message: input,
                  external_source: "Special Token Pair",
                  idempotencyKey: "pair:" + id + ":" + msg.seq,
                },
                signal,
              );
            } catch {
              signal.throwIfAborted();
              reply = "本次会话未能生成回复，请稍后再试。";
            }
            signal.throwIfAborted();
            // Persist the outbox before posting; a lost HTTP response reuses the same Hub key.
            db.prepare(
              "UPDATE hosted_pairs SET pending_seq=?,pending_reply=? WHERE pair_id=?",
            ).run(msg.seq, reply, id);
            await flush(get(id), signal);
          } else {
            db.prepare("UPDATE hosted_pairs SET cursor=? WHERE pair_id=?").run(
              msg.seq,
              id,
            );
          }
          row.cursor = msg.seq;
        }
        backoff = retryMs;
      } catch (err) {
        if (signal.aborted) return;
        if ([401, 403, 404, 410].includes(err.status)) {
          finish(
            id,
            Date.parse(row.expires_at) <= Date.now() ? "expired" : "closed",
          );
          return;
        }
        await sleep(backoff, undefined, { signal });
        backoff = Math.min(30000, backoff * 2);
      }
    }
  }
  function launch(id) {
    if (workers.has(id) || lifetime.signal.aborted) return;
    const pair = get(id);
    if (!pair.explicit_hub && pair.hub_url !== configuredHub()) return;
    const controller = new AbortController();
    workers.set(id, controller);
    void poll(id, controller.signal)
      .catch((e) => {
        if (!controller.signal.aborted) console.error("[mesh pair]", e.message);
      })
      .finally(() => {
        if (workers.get(id) === controller) workers.delete(id);
      });
  }
  function stop(id) {
    workers.get(id)?.abort();
    workers.delete(id);
  }
  function configuredHub() {
    const url = getCloudHubConfig()?.url;
    if (!url) return null;
    try { return hubUrl(url); } catch { return null; }
  }
  async function create({
    harness,
    thread,
    mode = "chat",
    ttl_sec = 28800,
    title = "",
    note,
    hub_url,
  }, checkBinding) {
    if (!["chat", "cowork"].includes(mode)) throw new Error("无效的配对模式");
    const configured = configuredHub();
    const address = hub_url ?? configured ?? process.env.LIGHTNING_HUB_URL;
    if (!address) throw Object.assign(new Error("请先在设置中配置自托管 Hub，再生成连接口令"), {status:400});
    const url = hubUrl(address);
    const target = await bridge.resolveEndpoint(
      requiredText(harness, "harness"),
      requiredText(thread, "thread", 512),
    );
    checkBinding?.(target);
    const issued = await call(url, "/v1/pair/create", {
      method: "POST",
      body: { mode, ttl_sec, title, note },
      signal: lifetime.signal,
    });
    try {
      lifetime.signal.throwIfAborted();
      checkBinding?.(target);
      db.prepare(
        `INSERT INTO hosted_pairs(pair_id,hub_url,host_key,harness,thread_id,mode,title,expires_at,created_at,status,explicit_hub,note)
       VALUES(?,?,?,?,?,?,?,?,?,'active',?,?)`,
      ).run(
        issued.pair_id,
        url,
        issued.host_key,
        target.harness,
        target.thread,
        mode,
        title,
        issued.expires_at,
        new Date().toISOString(),
        hub_url != null || !configured ? 1 : 0,
        issued.note ?? "",
      );
    } catch (err) {
      await call(url, endpoint(issued), {
        method: "DELETE",
        key: issued.host_key,
      }).catch(() => {});
      throw err;
    }
    launch(issued.pair_id);
    return {
      ...publicRow(get(issued.pair_id)),
      pair_token: issued.pair_token,
      share_prompt: issued.share_prompt,
    };
  }
  const guestFields = "guest_id,pair_id,hub_url,mode,expires_at,created_at,status,note,'guest' AS role";
  function expireGuests() {
    db.prepare("UPDATE guest_pairs SET status='expired', guest_key=NULL WHERE status='active' AND expires_at<=?").run(new Date().toISOString());
  }
  function listGuests(owner) {
    expireGuests();
    return db.prepare("SELECT " + guestFields + " FROM guest_pairs WHERE owner=? ORDER BY created_at DESC").all(owner).map(withBinding);
  }
  async function join({pair_token, hub_url, my_thread}, owner, checkBinding) {
    if (typeof pair_token !== "string" || !/^mp_[A-Za-z0-9_-]{1,256}$/.test(pair_token)) throw Error("请输入有效的一次性配对口令");
    const address = hub_url || configuredHub();
    if (!address) throw Error("请填写分享方的 Hub 地址");
    const url = hubUrl(address);
    let local;
    if (my_thread != null) {
      const target = await bridge.resolveEndpoint(requiredText(my_thread.harness,"harness"),requiredText(my_thread.thread_id,"thread_id",512));
      local = [target.harness,target.thread,target.title || my_thread.title || target.thread];
    }
    const check = () => checkBinding?.(local && {harness:local[0],thread:local[1]});
    check();
    const remote = await call(url, "/v1/pair/join", {method:"POST", body:{pair_token}, signal:lifetime.signal});
    if (!/^pair_[\w-]+$/.test(remote.pair_id) || !remote.guest_key ||
        !Number.isFinite(Date.parse(remote.expires_at)) || !["chat","cowork"].includes(remote.mode))
      throw Error("Hub 未返回有效的配对凭据");
    const id = "guest_" + randomUUID();
    try {
      check();
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO guest_pairs(guest_id,owner,pair_id,hub_url,guest_key,mode,expires_at,created_at,status,note) VALUES(?,?,?,?,?,?,?,?,'active',?)").run(
        id, owner, remote.pair_id, url, remote.guest_key, remote.mode, new Date(remote.expires_at).toISOString(), new Date().toISOString(), remote.note ?? "");
      if (local) db.prepare("INSERT INTO guest_bindings VALUES(?,?,?,?)").run(id,...local);
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      await call(url, endpoint(remote), {method:"DELETE", key:remote.guest_key}).catch(()=>{});
      throw error;
    }
    return withBinding(db.prepare("SELECT " + guestFields + " FROM guest_pairs WHERE guest_id=?").get(id));
  }
  async function guestRequest(id, owner, suffix, options = {}) {
    expireGuests();
    const row = db.prepare("SELECT * FROM guest_pairs WHERE guest_id=? AND owner=?").get(id, owner);
    if (!row) throw Object.assign(Error("找不到这个访客配对"), {status:404});
    if (row.status !== "active") throw Object.assign(Error("配对已关闭或到期"), {status:410});
    try {
      const signal = options.signal ? AbortSignal.any([options.signal,lifetime.signal]) : lifetime.signal;
      const result = await call(row.hub_url, endpoint(row) + suffix, {...options, key:row.guest_key, signal});
      if (options.method === "DELETE") closeGuest();
      return result;
    } catch (error) {
      if (!lifetime.signal.aborted && [401,403,404,410].includes(error.status)) {
        closeGuest();
        if (options.method === "DELETE") return {closed:true};
        throw Object.assign(Error("配对已关闭或到期"),{status:410});
      }
      throw error;
    }
    function closeGuest() {
      db.prepare("UPDATE guest_pairs SET status='closed',guest_key=NULL WHERE guest_id=?").run(id);
    }
  }
  async function remove(id) {
    const row = get(id);
    if (!row) throw Object.assign(new Error("找不到配对"), { status: 404 });
    if (!row.host_key) return publicRow(row);
    stop(id);
    db.prepare("UPDATE hosted_pairs SET status='closing' WHERE pair_id=?").run(
      id,
    );
    try {
      await revoke(row, lifetime.signal);
    } catch (err) {
      launch(id);
      throw err;
    }
    return publicRow(get(id));
  }
  return {
    create, join, listGuests,
    guestMessages: (id,owner,after,wait,signal) => {
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(wait) || wait < 0 || wait > 30) throw Error("无效的消息游标或等待时间");
      return guestRequest(id,owner,"/messages?after="+after+"&wait="+wait,{signal});
    },
    postGuest: (id,owner,{body,idempotency_key}) => guestRequest(id,owner,"/messages",{method:"POST",body:{body,idempotency_key}}),
    removeGuest: (id,owner) => guestRequest(id,owner,"",{method:"DELETE"}),
    remove,
    list: () =>
      db
        .prepare("SELECT * FROM hosted_pairs ORDER BY created_at DESC")
        .all()
        .map(publicRow),
    start() {
      const configured = configuredHub();
      for (const id of workers.keys()) {
        const row = get(id);
        if (!row.explicit_hub && row.hub_url !== configured) stop(id);
      }
      for (const { pair_id } of db
        .prepare(
          "SELECT pair_id FROM hosted_pairs WHERE status IN ('active','closing')",
        )
        .all())
        launch(pair_id);
    },
    close() {
      lifetime.abort();
      for (const id of workers.keys()) stop(id);
      db.close();
    },
  };
}
