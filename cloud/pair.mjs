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
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("PRAGMA table_info(hosted_pairs)").all().some(c => c.name === "explicit_hub"))
      db.exec("ALTER TABLE hosted_pairs ADD COLUMN explicit_hub INTEGER NOT NULL DEFAULT 0");
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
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
    hub_url,
  }) {
    if (!["chat", "cowork"].includes(mode)) throw new Error("无效的配对模式");
    const configured = configuredHub();
    const address = hub_url ?? configured ?? process.env.LIGHTNING_HUB_URL;
    if (!address) throw Object.assign(new Error("请先在设置中配置自托管 Hub，再生成连接口令"), {status:400});
    const url = hubUrl(address);
    const target = await bridge.resolveEndpoint(
      requiredText(harness, "harness"),
      requiredText(thread, "thread", 512),
    );
    const issued = await call(url, "/v1/pair/create", {
      method: "POST",
      body: { mode, ttl_sec, title },
      signal: lifetime.signal,
    });
    try {
      lifetime.signal.throwIfAborted();
      db.prepare(
        `INSERT INTO hosted_pairs(pair_id,hub_url,host_key,harness,thread_id,mode,title,expires_at,created_at,status,explicit_hub)
       VALUES(?,?,?,?,?,?,?,?,?,'active',?)`,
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
    create,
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
