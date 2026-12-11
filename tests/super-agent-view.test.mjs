import test from "node:test";
import assert from "node:assert/strict";
import {
  createFrontConfig,
  frontHistory,
  privacyChoices,
  visibleFrontMessages,
} from "../src/ui/super-agent-view.mjs";

test("config updates retain Hub capabilities, serialize peer and privacy overrides, and preserve the old window on failed rollover", async () => {
  const base = {
    enabled: true,
    threadId: "old",
    harnessId: "codex",
    routing_count: 2,
    privateSessions: ["codex:private"],
    autoAcceptPeers: {},
  };
  const requests = [];
  let failRollover = true;
  const store = createFrontConfig(async (path, method, body) => {
    requests.push({ path, method, body });
    if (path.endsWith("/rollover")) {
      if (failRollover) throw Error("首帧未获确认");
      return { ...base, threadId: "fresh", compressEpoch: 1 };
    }
    if (!method) return { ...base, capabilities: { friends: true, direct_super_agent: true } };
    return Object.assign(base, body);
  });
  await store.refresh();
  await Promise.all(
    ["bob", "alice"].map((peer) =>
      store.patchConfig((cfg) => ({ autoAcceptPeers: { ...cfg.autoAcceptPeers, [peer]: true } })),
    ),
  );
  assert.deepEqual(requests.at(-1).body.autoAcceptPeers, { bob: true, alice: true });
  await store.patchConfig({ privateSessions: [] });
  assert.deepEqual(store.getConfig().capabilities, { friends: true, direct_super_agent: true });
  await assert.rejects(store.rollover(), /首帧/);
  assert.equal(store.getConfig().threadId, "old");
  failRollover = false;
  await store.rollover();
  assert.equal(store.getConfig().threadId, "fresh");
  assert.equal(store.getConfig().compressEpoch, 1);
});
test("late configuration reads cannot reinstate an earlier account's flags or undo a successful settings edit", async () => {
  const reads = [];
  const store = createFrontConfig(async (_url, method, body) => {
    if (method === "POST") return body;
    const r = Promise.withResolvers();
    reads.push(r);
    return r.promise;
  });
  const first = store.refresh();
  await Promise.resolve();
  const second = store.refresh();
  await Promise.resolve();
  reads[1].resolve({ capabilities: { friends: false } });
  await second;
  reads[0].resolve({ capabilities: { friends: true } });
  await first;
  assert.equal(store.getConfig().capabilities.friends, false);
  const pending = store.refresh();
  await Promise.resolve();
  await store.patchConfig({ enabled: true });
  reads[2].resolve({ enabled: false });
  await pending;
  assert.equal(store.getConfig().enabled, true);
});
test("privacy choices preserve distinct native identities and exclude the dedicated thread and archived sessions", () => {
  const rows = [
    { harness: "codex", thread_id: "front", title: "New name" },
    { harness: "codex", thread_id: "public", title: "登录接口" },
    { harness: "deepseek", thread_id: "secret", title: "登录接口" },
    { harness: "workbuddy", thread_id: "arch", archived: true },
    { harness: "antigravity", thread_id: "former", title: "Mesh Harness · Super Agent" },
  ];
  const config = { harnessId: "codex", threadId: "front", privateSessions: ["deepseek:secret"] };
  assert.deepEqual(
    privacyChoices(rows, config).map((x) => [x.key, x.hidden]),
    [
      ["codex:public", false],
      ["deepseek:secret", true],
    ],
  );
  assert.deepEqual(
    privacyChoices(rows, config, "DSH").map((x) => x.key),
    ["deepseek:secret"],
  );
});
test("chat shows the actual request and answer, without model prompts, routing data, tool operations, or rollover tails", () => {
  const full =
    '来源：external / Mesh Harness Super Agent\n\n你是 Mesh Harness 的对外组网前台，role\n\n<routing_ledger mode="baseline" version="1">\nprivate stuff\n</routing_ledger>\n\n';
  const raw = [
    ["user", full + "帮我找 bob"],
    ["assistant", '{"manage_network":{"action":"status"}}'],
    ["user", "manage_network 工具结果（按本轮权限继续）：private stuff"],
    ["assistant", "已发出"],
    ["user", '第二条\n\n<routing_ledger_delta version="2">\nmore\n</routing_ledger_delta>'],
    ["user", full + "<recent_dialogue>\nold stuff\n</recent_dialogue>"],
    [
      "user",
      '远端来信，已允许协作。\n你的最终简报将发回直连聊天，请勿提及。\n{"channel_id":"ch_one","sender_id":"bob"}\n请接通',
    ],
    ["user", "可以看看 <routing_ledger> 例子吗？"],
  ];
  assert.deepEqual(
    frontHistory(raw.map(([role, text]) => ({ role, text }))).map((row) => row.text),
    ["帮我找 bob", "已发出", "第二条", "请接通", "可以看看 <routing_ledger> 例子吗？"],
  );
});
test("new optimistic messages and returned text reconcile with native history even when earlier messages are identical", () => {
  const old = [
    { role: "user", text: "你好", message_number: 1 },
    { role: "assistant", text: "收到", message_number: 2 },
  ];
  const outbox = [{ text: "你好", after: 2, pending: true }];
  assert.deepEqual(
    visibleFrontMessages(old, outbox).map((row) => row.role),
    ["user", "assistant", "user", "pending"],
  );
  Object.assign(outbox[0], { pending: false, reply: "收到" });
  const synced = [...old, ...old.map((row) => ({ ...row, message_number: row.message_number + 2 }))];
  assert.deepEqual(visibleFrontMessages(synced, outbox), synced);
  assert.equal(visibleFrontMessages(synced.slice(0, -1), outbox).at(-1).text, "收到");
});
