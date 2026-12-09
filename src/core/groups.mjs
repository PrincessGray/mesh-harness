import { randomUUID } from "node:crypto";
import path from "node:path";
import { normalizeHarness } from "./router.mjs";
import { openChatDb, requiredText, awaitChatReply } from "./local-chat.mjs";
import { parseMentions, reservedAliases } from "./group-mentions.mjs";
import { needsRoster, packContext, rosterSignature, validateRosterBudget } from "./group-context.mjs";

function limit(n, min, max, label) {
  if (!Number.isInteger(n) || n < min || n > max)
    throw Error(label + "应为 " + min + " 至 " + max + " 的整数");
  return n;
}
function policy(value) {
  if (!["none", "last_speaker", "all"].includes(value))
    throw Error("无效的未点名策略");
  return value;
}
function roster(input, defaultUser, allowEmpty = false) {
  const users = (input.users ?? [{ user_id: defaultUser }]).map((u) => ({
    user_id: requiredText(u.user_id, "用户 ID", 128),
    display_name: requiredText(u.display_name ?? u.user_id, "用户名称", 128),
  }));
  const counts = new Map(users.map((u) => [u.user_id, 0]));
  if (!users.length || counts.size !== users.length)
    throw Error("请检查群内用户，账号必须唯一");
  const per = limit(
    input.max_agents_per_user ?? (users.length === 1 ? 5 : 2),
    1,
    5,
    "每人 Agent 上限",
  );
  const total = limit(input.max_total_agents ?? 6, 2, 12, "全群 Agent 上限");
  const aliases = new Map(),
    endpoints = new Set(),
    identities = new Set();
  let live = 0;
  if (!Array.isArray(input.members)) throw Error("请选择群成员");
  const members = input.members.map((row) => {
    const m = {
      member_id: requiredText(row.member_id ?? randomUUID(), "member_id"),
      owner_user_id: requiredText(
        row.owner_user_id ?? (users.length === 1 ? users[0].user_id : ""),
        "成员所属用户",
      ),
      harness: normalizeHarness(requiredText(row.harness, "harness")),
      thread_id: requiredText(row.thread_id, "thread_id", 512),
      display_name: requiredText(row.display_name, "显示名", 100),
      handle: requiredText(row.handle, "handle", 100).replace(/^@/, ""),
      status: row.status ?? "active",
      note: row.note ?? "",
    };
    if (identities.has(m.member_id)) throw Error("成员 ID 重复");
    identities.add(m.member_id);
    if (!["active", "muted", "removed"].includes(m.status))
      throw Error("无效的成员状态");
    if (typeof m.note !== "string" || m.note.length > 500)
      throw Error("成员备注最多 500 字符");
    if (m.status === "removed") return m;
    if (!counts.has(m.owner_user_id)) throw Error("成员所属用户不在群内");
    if (!m.handle || /[\s@]/u.test(m.handle) || /[@\r\n]/.test(m.display_name))
      throw Error("无效的成员称呼");
    const endpoint = JSON.stringify([m.harness, m.thread_id]);
    if (endpoints.has(endpoint)) throw Error("该会话已在群内");
    endpoints.add(endpoint);
    for (const alias of [m.display_name, m.handle]) {
      const key = alias.toLowerCase();
      if (reservedAliases.has(key))
        throw Error("群成员不能使用保留称呼：" + alias);
      if (aliases.has(key) && aliases.get(key) !== m.member_id)
        throw Error("群成员称呼重名：" + alias);
      aliases.set(key, m.member_id);
    }
    counts.set(m.owner_user_id, counts.get(m.owner_user_id) + 1);
    if (counts.get(m.owner_user_id) > per)
      throw Error(
        "用户 " + m.owner_user_id + " 的 Agent 数量超过每人上限 " + per,
      );
    if (++live > total) throw Error("全群 Agent 数量超过上限 " + total);
    return m;
  });
  if (!allowEmpty && !live) throw Error("群聊至少需要一个成员");
  return { users, members, max_agents_per_user: per, max_total_agents: total };
}

export function createGroups({
  bridge,
  dataDir,
  currentUser = () => "local",
  resume = false,
}) {
  const db = openChatDb("groups.sqlite", dataDir),
    shutdown = new AbortController();
  const flights = new Set(),
    management = new Map();
  const now = () => new Date().toISOString();
  const sql = (s) => db.prepare(s);
  // DatabaseSync mutations contain no await: claim, message, epoch and next wakes commit together.
  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  // Only native session provisioning crosses an await. Serialize room management across that gap.
  function lock(id, fn) {
    const done = (management.get(id) ?? Promise.resolve()).then(fn);
    const tail = done.catch(() => {});
    management.set(id, tail);
    tail.then(() => {
      if (management.get(id) === tail) management.delete(id);
    });
    return done;
  }
  db.exec(`CREATE TABLE IF NOT EXISTS rooms(room_id TEXT PRIMARY KEY,title TEXT NOT NULL,members_json TEXT NOT NULL,
    max_agent_hops INTEGER NOT NULL,human_epoch INTEGER NOT NULL DEFAULT 0,last_seq INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS messages(room_id TEXT REFERENCES rooms(room_id) ON DELETE CASCADE,seq INTEGER NOT NULL,
    message_id TEXT NOT NULL,sender_type TEXT NOT NULL,sender_member_id TEXT,sender_name TEXT NOT NULL,harness TEXT,
    content TEXT NOT NULL,mentioned_json TEXT NOT NULL,hop_count INTEGER NOT NULL,human_epoch INTEGER NOT NULL,created_at TEXT NOT NULL,
    PRIMARY KEY(room_id,seq));
    CREATE TABLE IF NOT EXISTS group_delivery(room_id TEXT REFERENCES rooms ON DELETE CASCADE,member_id TEXT,
      last_delivered_seq INTEGER NOT NULL,last_roster_version INTEGER NOT NULL,PRIMARY KEY(room_id,member_id));
    CREATE TABLE IF NOT EXISTS group_provisions(request_id TEXT PRIMARY KEY,harness TEXT NOT NULL,cwd TEXT NOT NULL,thread_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS group_jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT REFERENCES rooms ON DELETE CASCADE,
      member_id TEXT NOT NULL,harness TEXT NOT NULL,thread_id TEXT NOT NULL,hop INTEGER NOT NULL,epoch INTEGER NOT NULL,
      through_seq INTEGER NOT NULL,state TEXT NOT NULL,started_at TEXT NOT NULL,UNIQUE(room_id,member_id,state));`);
  function migrate(table, columns) {
    const exists = new Set(
      sql("PRAGMA table_info(" + table + ")")
        .all()
        .map((c) => c.name),
    );
    for (const [key, type] of Object.entries(columns))
      if (!exists.has(key))
        db.exec("ALTER TABLE " + table + " ADD COLUMN " + key + " " + type);
  }
  migrate("rooms", {
    users_json: "TEXT",
    max_agents_per_user: "INTEGER DEFAULT 5",
    max_total_agents: "INTEGER DEFAULT 6",
    roster_version: "INTEGER NOT NULL DEFAULT 1",
    unmentioned_policy: "TEXT NOT NULL DEFAULT 'none'",
    relay_paused: "INTEGER NOT NULL DEFAULT 0",
  });
  migrate("group_delivery", { last_roster_signature: "TEXT" });
  migrate("messages", { sender_user_id: "TEXT", owner_user_id: "TEXT" });
  function unpack(row) {
    if (!row) throw Object.assign(Error("群聊不存在"), { status: 404 });
    const { members_json, users_json, ...rest } = row;
    return {
      ...rest,
      relay_paused: Boolean(rest.relay_paused),
      users: JSON.parse(
        users_json ?? '[{"user_id":"local","display_name":"local"}]',
      ),
      members: JSON.parse(members_json).map((m) => ({
        owner_user_id: "local",
        status: "active",
        note: "",
        ...m,
      })),
    };
  }
  const get = (id) =>
    unpack(sql("SELECT * FROM rooms WHERE room_id=?").get(id));
  function runtime(room) {
    const state = { running_members: [], queued_members: [] };
    for (const j of sql(
      "SELECT * FROM group_jobs WHERE room_id=? ORDER BY id",
    ).all(room.room_id)) {
      const m = room.members.find((m) => m.member_id === j.member_id);
      if (m)
        state[
          j.state === "running" ? "running_members" : "queued_members"
        ].push({
          member_id: m.member_id,
          display_name: m.display_name,
          harness: m.harness,
          started_at: j.started_at,
        });
    }
    return state;
  }
  const detail = (id) => {
    const r = get(id);
    return { ...r, ...runtime(r) };
  };
  function planned(input, allowEmpty) {
    const r = {
      ...roster(input, currentUser() || "local", allowEmpty),
      title: requiredText(input.title, "群名"),
      max_agent_hops: limit(input.max_agent_hops ?? 2, 0, 8, "接力上限"),
      unmentioned_policy: policy(input.unmentioned_policy ?? "none"),
    };
    validateRosterBudget({ ...r, roster_version: 9999999999 });
    return r;
  }
  function create(input) {
    const r = planned(input, false),
      id = "room_" + randomUUID();
    sql(`INSERT INTO rooms(room_id,title,members_json,users_json,max_agents_per_user,max_total_agents,max_agent_hops,unmentioned_policy,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(
      id,
      r.title,
      JSON.stringify(r.members),
      JSON.stringify(r.users),
      r.max_agents_per_user,
      r.max_total_agents,
      r.max_agent_hops,
      r.unmentioned_policy,
      now(),
    );
    return detail(id);
  }
  function patch(id, changes) {
    return transaction(() => {
      const prior = get(id),
        r = planned({ ...prior, ...changes }, true);
      const changed =
        r.title !== prior.title ||
        r.members.length !== prior.members.length ||
        r.members.some((m, i) =>
          Object.keys(m).some((k) => m[k] !== prior.members[i]?.[k]),
        ) ||
        JSON.stringify(r.users) !== JSON.stringify(prior.users);
      if (
        "relay_paused" in changes &&
        typeof changes.relay_paused !== "boolean"
      )
        throw Error("无效的接力状态");
      sql(`UPDATE rooms SET title=?,members_json=?,users_json=?,max_agents_per_user=?,max_total_agents=?,max_agent_hops=?,unmentioned_policy=?,relay_paused=?,
        roster_version=roster_version+?,updated_at=? WHERE room_id=?`).run(
        r.title,
        JSON.stringify(r.members),
        JSON.stringify(r.users),
        r.max_agents_per_user,
        r.max_total_agents,
        r.max_agent_hops,
        r.unmentioned_policy,
        Number(changes.relay_paused ?? prior.relay_paused),
        Number(changed),
        now(),
        id,
      );
      for (const old of prior.members) {
        const m = r.members.find((m) => m.member_id === old.member_id);
        const replaced =
          !m ||
          m.harness !== old.harness ||
          m.thread_id !== old.thread_id ||
          m.owner_user_id !== old.owner_user_id;
        if (replaced || m.status !== "active")
          sql("DELETE FROM group_jobs WHERE room_id=? AND member_id=?").run(
            id,
            old.member_id,
          );
        if (replaced || m.status === "removed")
          sql("DELETE FROM group_delivery WHERE room_id=? AND member_id=?").run(
            id,
            old.member_id,
          );
      }
      if (changes.relay_paused)
        sql(
          "DELETE FROM group_jobs WHERE room_id=? AND hop>0 AND state='queued'",
        ).run(id);
      return detail(id);
    });
  }
  function updateMember(id, mid, changes) {
    const r = get(id);
    if (!r.members.some((m) => m.member_id === mid && m.status !== "removed"))
      throw Object.assign(Error("群成员不存在"), { status: 404 });
    const fields = Object.fromEntries(
      Object.entries(changes).filter(([k]) =>
        ["display_name", "handle", "note", "status"].includes(k),
      ),
    );
    return patch(id, {
      members: r.members.map((m) =>
        m.member_id === mid ? { ...m, ...fields } : m,
      ),
    });
  }
  function message(row) {
    const { mentioned_json, ...rest } = row;
    return {
      ...rest,
      mentioned: JSON.parse(mentioned_json),
      sender_user_id:
        row.sender_type === "human" ? (row.sender_user_id ?? "local") : null,
      owner_user_id:
        row.sender_type === "agent"
          ? (row.owner_user_id ?? "local")
          : (row.owner_user_id ?? null),
    };
  }
  function messages(id, after = 0, count = 100) {
    get(id);
    limit(after, 0, Number.MAX_SAFE_INTEGER, "起始位置");
    limit(count, 1, 500, "每页条数");
    return sql(
      "SELECT * FROM messages WHERE room_id=? AND seq>? ORDER BY seq LIMIT ?",
    )
      .all(id, after, count)
      .map(message);
  }
  function insert(
    r,
    type,
    name,
    content,
    m,
    epoch,
    hop,
    ids = [],
    human = null,
  ) {
    const date = now();
    const { last_seq } = sql(
      "UPDATE rooms SET last_seq=last_seq+1,updated_at=? WHERE room_id=? RETURNING last_seq",
    ).get(date, r.room_id);
    return message(
      sql(`INSERT INTO messages(room_id,seq,message_id,sender_type,sender_member_id,sender_name,harness,content,mentioned_json,
      hop_count,human_epoch,created_at,sender_user_id,owner_user_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).get(
        r.room_id,
        last_seq,
        randomUUID(),
        type,
        m?.member_id ?? null,
        name,
        m?.harness ?? null,
        content,
        JSON.stringify(ids),
        hop,
        epoch,
        date,
        human,
        m?.owner_user_id ?? null,
      ),
    );
  }
  function append(r, content, member, epoch, hop, human) {
    const type = member ? "agent" : "human";
    const { addressed, targets: explicit } = parseMentions(
      content,
      r.members,
      type,
    );
    let targets = explicit.filter((m) => m.member_id !== member?.member_id);
    if (!member && !addressed) {
      const active = r.members.filter((m) => m.status === "active");
      if (r.unmentioned_policy === "all") targets = active;
      if (r.unmentioned_policy === "last_speaker") {
        const last = sql(
          "SELECT sender_member_id FROM messages WHERE room_id=? AND sender_type='agent' ORDER BY seq DESC LIMIT 1",
        ).get(r.room_id);
        targets = active.filter((m) => m.member_id === last?.sender_member_id);
      }
    }
    const row = insert(
      r,
      type,
      member?.display_name ?? human?.display_name,
      content,
      member,
      epoch,
      hop,
      explicit.map((m) => m.member_id),
      human?.user_id,
    );
    if (member && (epoch !== r.human_epoch || r.relay_paused)) return row;
    if (member && targets.length && hop >= r.max_agent_hops) {
      sql("UPDATE rooms SET relay_paused=1 WHERE room_id=?").run(r.room_id);
      clearRelays(r.room_id);
      insert(
        r,
        "system",
        "系统",
        "自动接力达到 " +
          r.max_agent_hops +
          " 跳上限，已暂停。发送一条新消息即可继续。",
        null,
        epoch,
        hop,
      );
      return row;
    }
    for (const m of targets) {
      sql(`INSERT INTO group_jobs(room_id,member_id,harness,thread_id,hop,epoch,through_seq,state,started_at)
        VALUES(?,?,?,?,?,?,?,'queued',?) ON CONFLICT(room_id,member_id,state) DO UPDATE SET
        hop=CASE WHEN excluded.epoch=epoch THEN min(hop,excluded.hop) ELSE excluded.hop END,epoch=excluded.epoch,through_seq=excluded.through_seq`).run(
        r.room_id,
        m.member_id,
        m.harness,
        m.thread_id,
        hop,
        epoch,
        row.seq,
        now(),
      );
    }
    return row;
  }
  function clearRelays(id) {
    sql(
      "DELETE FROM group_jobs WHERE room_id=? AND hop>0 AND state='queued'",
    ).run(id);
  }
  function post(id, { content, body, sender_user_id }) {
    const row = transaction(() => {
      const r = get(id),
        userId = sender_user_id ?? currentUser();
      const human =
        r.users.find((u) => u.user_id === userId) ??
        (!sender_user_id && r.users.find((u) => u.user_id === "local"));
      if (!human) throw Error("发送用户不在群内");
      sql(
        "UPDATE rooms SET human_epoch=human_epoch+1,relay_paused=0 WHERE room_id=?",
      ).run(id);
      clearRelays(id);
      return append(
        r,
        requiredText(content ?? body, "content", 128000),
        null,
        r.human_epoch + 1,
        0,
        human,
      );
    });
    schedule();
    return row;
  }
  let scheduled = false;
  function schedule() {
    if (scheduled || shutdown.signal.aborted) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (shutdown.signal.aborted) return;
      for (const j of sql(
        "SELECT * FROM group_jobs WHERE state='queued' ORDER BY id",
      ).all()) {
        const key = JSON.stringify([j.harness, j.thread_id]);
        if (flights.has(key)) continue;
        flights.add(key);
        run(j)
          .catch((e) => console.error("[mesh group]", e.message))
          .finally(() => {
            flights.delete(key);
            schedule();
          });
      }
    });
  }
  async function run(j) {
    let version, signature;
    try {
      const prompt = transaction(() => {
        if (
          !sql(
            "UPDATE group_jobs SET state='running',started_at=? WHERE id=? AND state='queued' RETURNING id",
          ).get(now(), j.id)
        )
          return null;
        const r = get(j.room_id),
          m = r.members.find((m) => m.member_id === j.member_id);
        if (
          j.hop > 0 &&
          (r.relay_paused ||
            j.hop >= r.max_agent_hops ||
            j.epoch !== r.human_epoch)
        ) {
          sql("DELETE FROM group_jobs WHERE id=?").run(j.id);
          return null;
        }
        version = r.roster_version;
        signature = rosterSignature(r);
        const cursor = sql(
          "SELECT * FROM group_delivery WHERE room_id=? AND member_id=?",
        ).get(j.room_id, j.member_id) ?? {
          last_delivered_seq: 0,
          last_roster_version: 0,
        };
        const filter =
          " FROM messages WHERE room_id=? AND seq>? AND seq<=? AND sender_type!='system' AND (sender_member_id IS NULL OR sender_member_id!=?)";
        const params = [
          j.room_id,
          cursor.last_delivered_seq,
          j.through_seq,
          j.member_id,
        ];
        const { n } = sql("SELECT count(*) AS n" + filter).get(...params);
        return packContext(
          r,
          m,
          needsRoster(r, cursor, signature),
          sql("SELECT *" + filter + " ORDER BY seq DESC").iterate(...params),
          n,
        );
      });
      if (prompt === null) return;
      const reply = await awaitChatReply(
        bridge,
        {
          harness: j.harness,
          thread: j.thread_id,
          message: prompt,
          external_source: "Mesh Harness Group",
          idempotencyKey:
            "group:" + j.room_id + ":" + j.member_id + ":" + j.through_seq,
        },
        shutdown.signal,
        { holdForApproval: true },
      );
      if (shutdown.signal.aborted) return;
      transaction(() => {
        if (!sql("DELETE FROM group_jobs WHERE id=? RETURNING id").get(j.id))
          return;
        const r = get(j.room_id),
          m = r.members.find((m) => m.member_id === j.member_id);
        sql(`INSERT OR REPLACE INTO group_delivery
          (room_id,member_id,last_delivered_seq,last_roster_version,last_roster_signature) VALUES(?,?,?,?,?)`).run(
          j.room_id,
          j.member_id,
          j.through_seq,
          version,
          signature,
        );
        append(r, reply, m, j.epoch, j.hop + 1);
      });
    } catch (e) {
      if (shutdown.signal.aborted) return;
      transaction(() => {
        if (!sql("DELETE FROM group_jobs WHERE id=? RETURNING id").get(j.id))
          return;
        const r = get(j.room_id),
          m = r.members.find((m) => m.member_id === j.member_id);
        insert(
          r,
          "system",
          "系统",
          m.display_name + " 未能回复：" + e.message,
          m,
          j.epoch,
          j.hop,
        );
      });
    }
  }
  if (resume) {
    // An interrupted native turn may already have executed. Keep its cursor and report uncertainty instead of resending.
    transaction(() => {
      for (const j of sql(
        "SELECT * FROM group_jobs WHERE state='running'",
      ).all()) {
        const r = get(j.room_id),
          m = r.members.find((m) => m.member_id === j.member_id);
        insert(
          r,
          "system",
          "系统",
          m.display_name + " 的运行在服务重启时中断，结果待确认。",
          m,
          j.epoch,
          j.hop,
        );
      }
      sql("DELETE FROM group_jobs WHERE state='running'").run();
    });
    schedule();
  }
  async function provision(input, existing = [], allowEmpty = false) {
    if (!Array.isArray(input.members)) throw Error("请选择群成员");
    const requests = input.members.map((row) => {
      const kind = row.kind ?? "existing";
      if (!["existing", "new"].includes(kind)) throw Error("无效的成员来源");
      const host = normalizeHarness(row.harness);
      if (kind === "new" && !["codex", "deepseek"].includes(host))
        throw Error("此宿主暂不支持新建空白会话，请选择已有会话");
      if (
        kind === "new" &&
        row.cwd != null && row.cwd !== "" &&
        (typeof row.cwd !== "string" || !path.isAbsolute(row.cwd))
      )
        throw Error("工作目录应为绝对路径");
      return {
        ...row,
        kind,
        member_id: row.member_id ?? randomUUID(),
        thread_id: kind === "new" ? "new:" + randomUUID() : row.thread_id,
      };
    });
    planned({ ...input, members: [...existing, ...requests] }, allowEmpty);
    const created = [];
    try {
      for (const m of requests.filter((m) => m.kind === "new")) {
        await lock("new-thread:" + m.member_id, async () => {
          const cached = sql(
            "SELECT * FROM group_provisions WHERE request_id=?",
          ).get(m.member_id);
          if (cached) {
            if (cached.harness !== m.harness || cached.cwd !== (m.cwd || ""))
              throw Error("此成员草稿已在其他工作目录创建会话");
            m.thread_id = cached.thread_id;
            return;
          }
          const result = await bridge.createThread({
            harness: m.harness,
            ...(m.cwd ? { cwd: m.cwd } : {}),
            title: m.display_name,
            request_id: m.member_id,
            open_desktop: false,
            empty: true,
          });
          if (!result?.thread_id || result.status === "delivery_uncertain")
            throw Error(
              result?.error ||
                result?.reason ||
                "宿主未确认新会话，可在宿主中检查后选择已有会话",
            );
          m.thread_id = result.thread_id;
          sql("INSERT INTO group_provisions VALUES(?,?,?,?)").run(
            m.member_id,
            m.harness,
            m.cwd || "",
            m.thread_id,
          );
        });
        created.push(m.harness + " / " + m.thread_id);
      }
    } catch (e) {
      if (created.length)
        throw Error(
          e.message + "。已创建的会话可从已有会话中选取：" + created.join("、"),
        );
      throw e;
    }
    return requests;
  }
  return {
    create,
    patch,
    detail,
    messages,
    post,
    updateMember,
    lock,
    async createWithThreads(input) {
      return create({ ...input, members: await provision(input) });
    },
    async addMember(id, input) {
      const r = get(id),
        [member] = await provision({ ...r, members: [input] }, r.members, true);
      return patch(id, { members: [...get(id).members, member] });
    },
    list: () =>
      sql("SELECT * FROM rooms ORDER BY updated_at DESC,room_id")
        .all()
        .map((row) => {
          const r = unpack(row);
          return { ...r, ...runtime(r) };
        }),
    remove(id) {
      get(id);
      transaction(() => {
        sql("DELETE FROM messages WHERE room_id=?").run(id);
        sql("DELETE FROM rooms WHERE room_id=?").run(id);
      });
      return { closed: true };
    },
    close() {
      shutdown.abort();
      db.close();
    },
  };
}
