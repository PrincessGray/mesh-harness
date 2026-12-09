import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createGroups } from "../src/core/groups.mjs";
import { createBridgeHttpServer } from "../src/transport/http.mjs";

const members = ["codex", "antigravity", "deepseek", "workbuddy", "doubao"].map(
  (h, i) => ({
    member_id: "m" + i,
    harness: h,
    thread_id: "thread-" + i,
    handle: ["a", "anna", "d", "w", "b"][i],
    display_name: ["小甲", "Anna Smith", "研究员", "小吴", "豆包"][i],
  }),
);
const done = (reply) => ({ status: "completed", reply });
const tick = () => sleep(10);
async function eventually(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await tick();
  }
  assert.ok(check(), "expected asynchronous group replies");
}
async function fixture(t, sendMessage) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-groups-"));
  const bridge = { sendMessage };
  const groups = createGroups({ bridge, dataDir });
  t.after(async () => {
    groups.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { groups, dataDir, bridge };
}
test("all five members run concurrently; response order follows completion and survives reload", async (t) => {
  const pending = new Map();
  const { groups, dataDir, bridge } = await fixture(
    t,
    (req) =>
      new Promise((resolve) => pending.set(req.harness, { req, resolve })),
  );
  const { room_id } = groups.create({ title: "群聊", members });
  groups.post(room_id, { content: "未点名" });
  await tick();
  assert.equal(pending.size, 0);
  groups.post(room_id, { content: "@所有人 报到" });
  await eventually(() => pending.size === 5);
  const order = [...members].reverse();
  for (const [i, m] of order.entries()) {
    const { req, resolve } = pending.get(m.harness);
    assert.equal(req.external_source, "Mesh Harness Group");
    assert.equal(req.mode, "chat");
    assert.equal(req.wait, true);
    assert.equal(req.thread, m.thread_id);
    resolve(done(m.display_name + "到了"));
    await eventually(() => groups.messages(room_id).length === 3 + i);
  }
  const other = createGroups({ bridge, dataDir });
  try {
    assert.deepEqual(
      other.messages(room_id, 2).map((x) => x.sender_member_id),
      order.map((x) => x.member_id),
    );
    assert.equal(other.list()[0].last_seq, 7);
  } finally {
    other.close();
  }
});
test("matched handle or display name only, and replies stop at max_agent_hops", async (t) => {
  const calls = [];
  const { groups } = await fixture(t, async (r) => {
    calls.push(r.thread);
    return done(r.thread === "thread-1" ? "@小甲 做一下" : "@anna 再检查");
  });
  const { room_id } = groups.create({
    title: "群聊",
    members,
    max_agent_hops: 2,
  });
  groups.post(room_id, { body: "mail@anna.com 与 @annabelle" });
  await tick();
  assert.deepEqual(calls, []);
  groups.post(room_id, { content: "@Anna Smith @anna 开始" });
  await eventually(() => groups.messages(room_id).length === 5);
  assert.deepEqual(calls, ["thread-1", "thread-0"]);
  assert.deepEqual(
    groups.messages(room_id).map((x) => x.hop_count),
    [0, 0, 1, 2, 2],
  );
  assert.deepEqual(groups.messages(room_id)[1].mentioned, ["m1"]);
  assert.equal(groups.messages(room_id).at(-1).sender_type, "system");
  assert.equal(groups.detail(room_id).relay_paused, true);
  groups.patch(room_id, { title: "新群名", max_agent_hops: 1 });
  groups.post(room_id, { content: "@anna 另开一轮" });
  await eventually(() => groups.messages(room_id).length === 8);
  assert.deepEqual(calls, ["thread-1", "thread-0", "thread-1"]);
});
test("human_epoch preserves an in-flight answer but prevents stale follow-ups; deletions cancel pending writes", async (t) => {
  const pending = [];
  const { groups } = await fixture(
    t,
    (r) => new Promise((resolve) => pending.push({ r, resolve })),
  );
  const { room_id } = groups.create({ title: "群聊", members });
  groups.post(room_id, { content: "@anna 先做这个" });
  await eventually(() => pending.length === 1);
  groups.post(room_id, { content: "暂停" });
  pending[0].resolve(done("@所有人 继续"));
  await eventually(() => groups.messages(room_id).length === 3);
  assert.equal(groups.list()[0].human_epoch, 2);
  assert.equal(groups.messages(room_id)[2].human_epoch, 1);
  assert.equal(pending.length, 1);
  groups.post(room_id, { content: "@小甲 后续" });
  await eventually(() => pending.length === 2);
  groups.remove(room_id);
  pending[1].resolve(done("@所有人"));
  await tick();
  assert.deepEqual(groups.list(), []);
  assert.throws(() => groups.messages(room_id), /群聊不存在/);
});
test("local HTTP exposes group operations, stable thread IDs and the public favicon", async (t) => {
  const { bridge, dataDir } = await fixture(t, async () => done("ok"));
  const server = createBridgeHttpServer({ bridge, dataDir, token: "test" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    const req = (p, method = "GET", data) =>
      fetch(url + p, {
        method,
        headers: {
          authorization: "Bearer test",
          "Content-Type": "application/json",
        },
        body: data && JSON.stringify(data),
      });
    const icon = await fetch(url + "/favicon.svg");
    assert.match(icon.headers.get("content-type"), /image\/svg\+xml/);
    assert.match(await icon.text(), /data-mesh-agent-mark/);
    assert.equal((await fetch(url + "/api/groups")).status, 401);
    const created = await req("/api/groups", "POST", {
      title: "本地",
      members,
    });
    assert.equal(created.status, 201);
    const { room_id } = await created.json(),
      p = "/api/groups/" + room_id;
    assert.equal(
      (await (await req("/api/groups")).json()).rooms[0].members[0].thread_id,
      members[0].thread_id,
    );
    assert.equal(
      (await req(p, "PATCH", { members: [members[0], members[0]] })).status,
      400,
    );
    assert.equal(
      (await (await req(p, "PATCH", { title: "新标题" })).json()).title,
      "新标题",
    );
    assert.equal(
      (
        await (
          await req(p + "/messages", "POST", {
            body: "一条消息",
            sender_type: "agent",
          })
        ).json()
      ).sender_type,
      "human",
    );
    assert.equal(
      (await (await req(p + "/messages")).json()).messages[0].seq,
      1,
    );
    assert.equal((await req(p, "DELETE")).status, 200);
    assert.equal((await req(p + "/messages")).status, 404);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("group owners and limits survive edits, enforce per-person and room quotas, and attribute replies", async (t) => {
  const { groups, dataDir, bridge } = await fixture(t, async () =>
    done("到了"),
  );
  const single = groups.create({ title: "本地", members });
  assert.equal(single.users[0].user_id, "local");
  assert.equal(single.max_agents_per_user, 5);
  const users = [
    { user_id: "alice", display_name: "小艾" },
    { user_id: "bob", display_name: "小波" },
  ];
  const assigned = members
    .slice(0, 3)
    .map((m, i) => ({ ...m, owner_user_id: users[i % 2].user_id }));
  const r = groups.create({ title: "研究组", members: assigned, users });
  assert.deepEqual(
    [r.max_agents_per_user, r.max_total_agents, r.max_agent_hops],
    [2, 6, 2],
  );
  assert.throws(
    () =>
      groups.patch(r.room_id, {
        members: assigned.map((m) => ({ ...m, owner_user_id: "alice" })),
      }),
    /每人上限/,
  );
  assert.throws(
    () => groups.patch(r.room_id, { max_total_agents: 2 }),
    /全群.*超过/,
  );
  assert.throws(
    () => groups.patch(r.room_id, { max_agents_per_user: 6 }),
    /1 至 5/,
  );
  assert.throws(
    () => groups.patch(r.room_id, { max_total_agents: 1 }),
    /2 至 12/,
  );
  assert.throws(
    () => groups.patch(r.room_id, { users: [users[1]] }),
    /不在群内/,
  );
  assert.throws(
    () => groups.post(r.room_id, { body: "hi", sender_user_id: "other" }),
    /不在群内/,
  );
  groups.post(r.room_id, { body: "@anna hi", sender_user_id: "alice" });
  await eventually(() => groups.messages(r.room_id).length === 2);
  const other = createGroups({ bridge, dataDir, currentUser: () => "bob" });
  try {
    assert.deepEqual(
      other.list().find((x) => x.room_id === r.room_id).members,
      assigned.map((m) => ({ ...m, status: "active", note: "" })),
    );
    assert.deepEqual(
      other.messages(r.room_id).map((m) => [m.sender_user_id, m.owner_user_id]),
      [
        ["alice", null],
        [null, "bob"],
      ],
    );
    assert.equal(
      other.create({ title: "个人", members: [members[0]] }).members[0]
        .owner_user_id,
      "bob",
    );
  } finally {
    other.close();
  }
});

test("phase one room and messages migrate without changing history or reassigning local ownership", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-old-room-"));
  const db = new DatabaseSync(path.join(dataDir, "groups.sqlite"));
  db.exec(`CREATE TABLE rooms(room_id TEXT PRIMARY KEY,title TEXT,members_json TEXT,max_agent_hops INTEGER,human_epoch INTEGER,last_seq INTEGER,updated_at TEXT);
    CREATE TABLE messages(room_id TEXT,seq INTEGER,message_id TEXT,sender_type TEXT,sender_member_id TEXT,sender_name TEXT,harness TEXT,content TEXT,mentioned_json TEXT,hop_count INTEGER,human_epoch INTEGER,created_at TEXT,PRIMARY KEY(room_id,seq));`);
  db.prepare("INSERT INTO rooms VALUES(?,?,?,?,?,?,?)").run(
    "old",
    "本地群",
    JSON.stringify(members),
    2,
    1,
    2,
    "2026-01-01",
  );
  db.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(
    "old",
    1,
    "one",
    "human",
    null,
    "你",
    null,
    "你好",
    "[]",
    0,
    1,
    "2026-01-01",
  );
  db.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(
    "old",
    2,
    "two",
    "agent",
    "m0",
    "小甲",
    "codex",
    "你好",
    "[]",
    1,
    1,
    "2026-01-01",
  );
  db.close();
  const g = createGroups({ bridge: {}, dataDir, currentUser: () => "alice" });
  t.after(async () => {
    g.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  assert.deepEqual(
    g.messages("old").map((m) => [m.seq, m.sender_user_id, m.owner_user_id]),
    [
      [1, "local", null],
      [2, null, "local"],
    ],
  );
  assert.equal(g.list()[0].members[0].owner_user_id, "local");
  assert.equal(g.post("old", { content: "未点名" }).seq, 3);
  const bob = g.create({
    title: "仅小波",
    users: [{ user_id: "bob" }],
    members: [members[0]],
  });
  assert.throws(
    () => g.post(bob.room_id, { content: "未授权身份" }),
    /发送用户不在群内/,
  );
});
test("group mentions omit fenced, quoted and inline code; agent broadcasts never wake a room", async (t) => {
  const { parseMentions } = await import("../src/core/group-mentions.mjs");
  const team = members.map((m) => ({ ...m, status: "active" }));
  const text = [
    "`@a` 参考",
    "``@anna",
    "@d``",
    "~~~js",
    "@all",
    "~~~",
    "> ```",
    " > @所有人",
    "> ```",
    "@小吴 完成",
  ].join("\n");
  assert.deepEqual(
    parseMentions(text, team, "human").targets.map((m) => m.handle),
    ["w"],
  );
  assert.deepEqual(
    parseMentions("@所有人 @all @anna", team, "agent").targets.map(
      (m) => m.handle,
    ),
    ["anna"],
  );
  assert.equal(parseMentions("@ALL", team, "human").targets.length, 5);
  const calls = [];
  const { groups } = await fixture(t, async (r) => {
    calls.push(r);
    return done("@所有人 @all");
  });
  const r = groups.create({
    title: "限制",
    members,
    unmentioned_policy: "all",
  });
  groups.post(r.room_id, { body: "@小甲" });
  await eventually(() => groups.messages(r.room_id).length === 2);
  await tick();
  assert.equal(calls.length, 1);
  for (const name of ["所有人", "ALL", "Everyone", "anna"])
    assert.throws(
      () => groups.updateMember(r.room_id, "m0", { display_name: name }),
      /保留|重名/,
    );
});

test("incremental UTF-8 context stays under 16 KiB; successful delivery checkpoints the roster and message sequence", async (t) => {
  const calls = [];
  const { groups } = await fixture(t, async (r) => {
    calls.push(r.message);
    return done("已核对");
  });
  const id = groups.create({ title: "上下文", members }).room_id;
  groups.post(id, { body: "<历史> & 一" });
  groups.post(id, { body: "@a 首轮" });
  await eventually(() => groups.messages(id).length === 3);
  assert.match(calls[0], /<roster/);
  assert.match(calls[0], /&lt;历史&gt; &amp;/);
  groups.patch(id, {title:"改名后",members:[...groups.detail(id).members].reverse()});
  groups.post(id, { body: "@a 第二轮" });
  await eventually(() => groups.messages(id).length === 5);
  assert.doesNotMatch(calls[1], /<roster|在群内回复|首轮|已核对/);
  assert.match(calls[1], /title="改名后"/);
  assert.match(calls[1], /第二轮/);
  groups.updateMember(id, "m0", { note: "把关中文与字节边界" });
  groups.post(id, { body: "待省略的旧消息" });
  groups.post(id, { body: "@a " + "汉🐋<&".repeat(6500) });
  await eventually(() => calls.length === 3);
  assert.ok(Buffer.byteLength(calls[2]) <= 16384);
  assert.match(calls[2], /<roster[\s\S]*把关中文/);
  assert.match(calls[2], /<omitted count="1"/);
  assert.match(calls[2], /本条已截短/);
  assert.ok(calls[2].endsWith("</mesh_group>"));
  groups.post(id, { body: "@a 继续" });
  await eventually(() => calls.length === 4);
  assert.doesNotMatch(calls[3], /<roster|把关中文/);
});

test("one native endpoint across rooms runs once at a time; repeated human wakes coalesce and are visible", async (t) => {
  const pending = [];
  const { groups } = await fixture(
    t,
    (r) => new Promise((resolve) => pending.push({ r, resolve })),
  );
  const a = groups.create({ title: "甲", members: [members[0]] }).room_id;
  const b = groups.create({ title: "乙", members: [members[0]] }).room_id;
  groups.post(a, { content: "@a first" });
  await eventually(() => pending.length === 1);
  groups.post(b, { content: "@a second" });
  groups.post(b, { content: "@a third" });
  groups.post(a, { content: "@a fourth" });
  const state = groups.detail(a);
  assert.equal(state.running_members[0].member_id, "m0");
  assert.ok(state.running_members[0].started_at);
  assert.equal(state.queued_members.length, 1);
  assert.equal(groups.detail(b).queued_members.length, 1);
  await tick();
  assert.equal(pending.length, 1);
  pending[0].resolve(done("甲回执"));
  await eventually(() => pending.length === 2);
  assert.match(pending[1].r.message, /second[\s\S]*third/);
  assert.doesNotMatch(pending[1].r.message, /first|fourth/);
  pending[1].resolve(done("乙回执"));
  await eventually(() => pending.length === 3);
  assert.match(pending[2].r.message, /fourth/);
  assert.doesNotMatch(pending[2].r.message, /second|third/);
  pending[2].resolve(done("最后回执"));
  await eventually(() => !groups.detail(a).running_members.length);
  assert.equal(pending.length, 3);
});

test("failures remain visible, failed context is retriable, policy applies only to available members", async (t) => {
  const calls = [];
  const { groups } = await fixture(t, async (r) => {
    calls.push(r);
    if (calls.length === 1) throw Error("模拟下线");
    return done("收到");
  });
  const id = groups.create({
    title: "测试",
    members: members.slice(0, 2),
    unmentioned_policy: "last_speaker",
  }).room_id;
  groups.post(id, { content: "@a 一次失败" });
  await eventually(() => groups.messages(id).length === 2);
  assert.match(groups.messages(id)[1].content, /小甲.*模拟下线/);
  assert.equal(groups.messages(id)[1].sender_type, "system");
  groups.post(id, { content: "@a 再试" });
  await eventually(() => groups.messages(id).length === 4);
  assert.match(calls[1].message, /一次失败/);
  groups.post(id, { content: "上一个继续" });
  await eventually(() => groups.messages(id).length === 6);
  assert.equal(calls[2].thread, "thread-0");
  groups.updateMember(id, "m0", { status: "muted" });
  groups.patch(id, { unmentioned_policy: "all" });
  groups.post(id, { content: "@a 静音" });
  await tick();
  assert.equal(calls.length, 3);
  groups.post(id, { content: "未点名" });
  await eventually(() => groups.messages(id).length === 9);
  assert.equal(calls.at(-1).thread, "thread-1");
  groups.updateMember(id, "m0", { status: "active", note: "复核" });
  groups.updateMember(id, "m1", { status: "removed" });
  groups.post(id, { content: "@all" });
  await eventually(() => calls.length === 5);
  assert.equal(calls.at(-1).thread, "thread-0");
});

test("HTTP member management, empty native creation, status fields and dissolution", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-native-members-"));
  const bridge = { sendMessage: async () => done("收到") };
  const created = [];
  bridge.createThread = async (req) => {
    created.push(req);
    return { thread_id: "native-" + created.length, status: "created" };
  };
  const server = createBridgeHttpServer({ bridge, dataDir, token: "unit" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const call = async (p, method = "GET", body) => {
    const res = await fetch(
      "http://127.0.0.1:" + server.address().port + "/api/groups" + p,
      {
        method,
        headers: {
          authorization: "Bearer unit",
          "content-type": "application/json",
        },
        body: body && JSON.stringify(body),
      },
    );
    return { status: res.status, data: await res.json() };
  };
  const blank = {
    kind: "new",
    harness: "codex",
    display_name: "开发",
    handle: "dev",
  };
  for (const harness of ["codex", "deepseek"]) {
    const invalid = await call("", "POST", {
      title: "新群", members: [{ ...blank, harness, cwd: "relative/path" }],
    });
    assert.equal(invalid.status, 400);
    assert.match(invalid.data.error, /绝对路径/);
  }
  assert.equal(created.length, 0);
  const r = await call("", "POST", {
    title: "新群",
    members: [blank],
  });
  assert.equal(r.status, 201);
  assert.equal(created.length, 1);
  assert.equal(Object.hasOwn(created[0], "cwd"), false);
  assert.equal(created[0].empty, true);
  assert.equal(created[0].message, undefined);
  const p = "/" + r.data.room_id;
  for (const [handle, cwd] of [["dsh-default", ""], ["dsh-project", os.tmpdir()]]) {
    const result = await call(p + "/members", "POST", {
      kind: "new", harness: "deepseek", display_name: handle, handle, cwd,
    });
    assert.equal(result.status, 201);
    assert.equal(created.at(-1).harness, "deepseek");
    if (cwd) assert.equal(created.at(-1).cwd, cwd);
    else assert.equal(Object.hasOwn(created.at(-1), "cwd"), false);
  }
  const added = await call(p + "/members", "POST", {
    ...members[1],
    kind: "existing",
  });
  assert.equal(added.status, 201);
  for (const [method, body, status] of [
    [
      "PATCH",
      { note: "复核", display_name: "小乙", handle: "review", status: "muted" },
      "muted",
    ],
    ["PATCH", { status: "active" }, "active"],
    ["DELETE", undefined, "removed"],
  ]) {
    const result = await call(p + "/members/m1", method, body);
    assert.equal(result.status, 200);
    assert.equal(
      result.data.members.find((m) => m.member_id === "m1").status,
      status,
    );
  }
  assert.equal(
    (await call(p, "PATCH", { unmentioned_policy: "all", title: "齐备" })).data
      .title,
    "齐备",
  );
  for (const doc of [
    (await call("")).data.rooms[0],
    (await call(p)).data,
    (await call(p + "/messages")).data,
  ]) {
    assert.deepEqual(doc.running_members, []);
    assert.deepEqual(doc.queued_members, []);
  }
  assert.equal((await call(p, "DELETE")).status, 200);
  assert.equal((await call(p)).status, 404);
});

test("new Codex group member starts a named native thread without starting a model turn", async () => {
  const { createCodexThread } =
    await import("../src/core/adapters/codex-create.mjs");
  const calls = [];
  const id = "12345678-aaaa-4242-bbbb-123456789012";
  const result = await createCodexThread(
    { cwd: os.tmpdir(), empty: true, title: "审阅", open_desktop: false },
    () => ({
      initialize() {},
      release() {},
      async request(method) {
        calls.push(method);
        return { thread: { id } };
      },
    }),
  );
  assert.equal(result.thread_id, id);
  assert.deepEqual(calls, ["thread/start", "thread/name/set"]);
});

test("the DSH bridge creates a blank session through its live controller, without a prompt", async (t) => {
  const { createDeepSeekAdapter } =
    await import("../src/core/adapters/deepseek.mjs");
  const { createLivePump } = await import("../src/core/adapters/deepseek-live.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "mesh-blank-dsh-"));
  const options = { stateDirectory: dir, dshHome: dir, pollMs: 5 };
  const adapter = createDeepSeekAdapter(options),
    calls = [];
  const pump = createLivePump(
    {
      sessionController: {
        async create(req) {
          calls.push(req);
          return req;
        },
        async rename(req) {
          calls.push(req);
        },
        async prompt() {
          assert.fail("blank must not send a message");
        },
      },
    },
    options,
  );
  t.after(async () => {
    await pump.close();
    adapter.close();
    await rm(dir, { recursive: true, force: true });
  });
  await pump.tick();
  const request = { title: "研究员", request_id: "group-blank" };
  const result = adapter.createEmptyThread(request);
  await pump.tick();
  const session = await result;
  assert.match(session.thread_id, /^session-/);
  assert.deepEqual(calls, [
    { sessionId: session.thread_id },
    { sessionId: session.thread_id, title: "研究员" },
  ]);
  assert.equal(
    (await adapter.createEmptyThread(request)).thread_id,
    session.thread_id,
  );
  assert.equal(calls.length, 2);
});
test("restart reports an interrupted send, restores a queued wake, and prevents duplicate delivery", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mesh-group-restart-"));
  let release;
  const original = createGroups({
    dataDir: dir,
    bridge: {
      sendMessage: () =>
        new Promise((r) => {
          release = r;
        }),
    },
  });
  const id = original.create({ title: "恢复", members: [members[0]] }).room_id;
  original.post(id, { body: "@a 第一轮" });
  await eventually(() => Boolean(release));
  original.post(id, { body: "@a 第二轮" });
  original.close();
  const calls = [];
  const restored = createGroups({
    dataDir: dir,
    resume: true,
    bridge: {
      sendMessage: async (r) => {
        calls.push(r);
        return done("恢复成功");
      },
    },
  });
  t.after(async () => {
    restored.close();
    await rm(dir, { recursive: true, force: true });
  });
  release(done("旧进程迟到"));
  await eventually(() =>
    restored.messages(id).some((m) => m.content === "恢复成功"),
  );
  assert.equal(calls.length, 1);
  assert.ok(
    restored
      .messages(id)
      .some(
        (m) => m.sender_type === "system" && m.content.includes("结果待确认"),
      ),
  );
  assert.ok(!restored.messages(id).some((m) => m.content === "旧进程迟到"));
});
test("a native approval wait retains the endpoint flight until a verified terminal reply", async (t) => {
  const { groups, bridge } = await fixture(t, async () => ({
    turn_id: "approval",
    status: "awaiting_approval",
  }));
  bridge.getTurnStatus = async () => done("批准后完成");
  const id = groups.create({ title: "审批", members: [members[0]] }).room_id;
  groups.post(id, { body: "@a 处理" });
  await tick();
  assert.equal(groups.detail(id).running_members.length, 1);
  groups.post(id, { body: "@a 后续" });
  assert.equal(groups.detail(id).queued_members.length, 1);
  await eventually(() =>
    groups.messages(id).some((m) => m.content === "批准后完成"),
  );
});
