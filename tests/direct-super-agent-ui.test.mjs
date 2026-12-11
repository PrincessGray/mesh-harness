import assert from "node:assert/strict";
import { test } from "node:test";
import {
  channelMessageParts, directAgentMembers, directComposerState, directHistoryId, sendInstantDirect,
} from "../src/ui/connections.mjs";
import { filterAgentMessages } from "../src/ui/agent-visibility.mjs";

const channel = (id, kind, status, extra = {}) => ({
  channel_id: id, channel_kind: kind, status, peer_account_id: "bob", ...extra,
});
const person = (...connections) => ({ peerId: "bob", connections });
const currentAccount = () => {};

test("首发直接聊天先取得已接通的 direct 频道再投递，保留附件并复用现有直连", async () => {
  const work = channel("ch_work", "session", "active");
  const direct = channel("ch_direct", "direct", "active");
  const payload = { message: "收到了吗？", mode: "chat", attachments: [{ name: "笔记.txt" }] };
  const calls = [];
  const api = async (path, method, body) => {
    calls.push({ path, method, body });
    return path === "/api/channels" ? direct : { seq: 7 };
  };
  assert.deepEqual(await sendInstantDirect(person(work), "alice", payload, api, currentAccount), { seq: 7 });
  assert.deepEqual(calls, [
    { path: "/api/channels", method: "POST", body: { peer_account_id: "bob", channel_kind: "direct", channel_mode: "chat" } },
    { path: "/api/send", method: "POST", body: { ...payload, thread: "ch_direct" } },
  ]);
  calls.length = 0;
  await sendInstantDirect(person(work, direct), "alice", payload, api, currentAccount);
  assert.deepEqual(calls, [{ path: "/api/send", method: "POST", body: { ...payload, thread: "ch_direct" } }]);
});

test("即连拒绝意外的会话连接或待接受回执，也绝不会切号后发送第一条消息", async () => {
  for (const result of [channel("ch_work", "session", "active"), channel("ch_wait", "direct", "pending"), {}]) {
    const calls = [];
    await assert.rejects(sendInstantDirect(person(), "alice", {}, async path => {
      calls.push(path);
      return result;
    }, currentAccount), /尚未接通/);
    assert.deepEqual(calls, ["/api/channels"]);
  }

  let account = "alice";
  const assertCurrent = () => { if (account !== "alice") throw Error("账号已切换"); };
  const calls = [];
  let acknowledgeCreation;
  const api = path => {
    calls.push(path);
    return new Promise(resolve => { acknowledgeCreation = resolve; });
  };
  const sending = sendInstantDirect(person(), "alice", { message: "仅给原联系人" }, api, assertCurrent);
  assert.deepEqual(calls, ["/api/channels"]);
  account = "charlie";
  acknowledgeCreation(channel("ch_direct", "direct", "active"));
  await assert.rejects(sending, /账号已切换/);
  await assert.rejects(sendInstantDirect(person(), "alice", {}, api, assertCurrent), /账号已切换/);
  assert.deepEqual(calls, ["/api/channels"]);
});

test("免接受直连分别判定发言和回看历史权限，旧 Hub 沿用原解锁逻辑", () => {
  const history = channel("ch_old", "direct", "closed");
  const activeDirect = channel("ch_direct", "direct", "active");
  const work = channel("ch_work", "session", "active");
  const now = Date.parse("2025-01-02T00:00:00Z");
  const state = (permanent, connections, instant = true) => directComposerState({ permanent, connections, instant }, now);
  assert.equal(directHistoryId(person(work), "alice", true), undefined);
  assert.equal(directHistoryId(person(work, history), "alice", true), "ch_old");
  assert.equal(directHistoryId(person(history), "alice", false), undefined);
  assert.equal(directHistoryId(person(history, activeDirect, work), "alice", true), "ch_direct");
  assert.equal(state(true, []).sendDisabled, false);
  assert.equal(state(false, [work]).sendDisabled, false);
  assert.equal(state(false, [activeDirect], false).sendDisabled, false);
  for (const connections of [[], [history], [activeDirect], [{ ...work, status: "pending" }], [
    activeDirect, { ...work, expires_at: "2025-01-01T00:00:00Z" },
  ]]) {
    const composer = state(false, connections);
    assert.equal(composer.locked, true);
    assert.equal(composer.sendDisabled, true);
    assert.equal(composer.placeholder, "连接已结束，加为好友后可随时联系");
  }
});

test("直连只有启用 Super Agent 且 Hub 支持时显示本账号与对方的精确提及", () => {
  const config = { enabled: true, capabilities: { direct_super_agent: true } };
  assert.deepEqual(directAgentMembers("alice", "bob", config), [
    { handle: "alice 的 Agent", display_name: "alice的Agent" },
    { handle: "bob 的 Agent", display_name: "bob的Agent" },
  ]);
  for (const configuration of [null, { ...config, enabled: false }, { enabled: true, capabilities: {} }])
    assert.deepEqual(directAgentMembers("alice", "bob", configuration), []);
  assert.deepEqual(directAgentMembers(null, "bob", config), []);
  assert.deepEqual(directAgentMembers("alice", null, config), []);
});

test("隐藏 Agent 同时隐藏双方直连发言和失败回执，保留人类消息与真实发送错误", () => {
  const human = { sender_id: "alice", sender_type: "human", body: "人类讨论" };
  const humanFailed = { ...human, sender_id: "bob", body: "未送达的消息", state: "failed", reply: "连接已结束" };
  const agents = ["alice", "bob"].flatMap(sender_id => [
    { sender_id, sender_type: "agent", body: "处理进度", state: "delivered" },
    { sender_id, sender_type: "agent", response_to: "m1", state: "failed", body: "Agent 执行失败" },
  ]);
  const rows = [human, ...agents, humanFailed];
  const project = hide => filterAgentMessages("direct", rows, hide);
  const parts = visible => visible.flatMap(row => channelMessageParts(row, "alice", "bob", () => ""));
  assert.deepEqual(parts(project(false).rows).filter(p => p.name?.endsWith("的 Agent")).map(p => [p.name, p.mine]),
    [["alice 的 Agent", true], ["bob 的 Agent", false]]);
  assert.deepEqual(parts(project(false).rows).filter(p => p.error).map(p => p.error),
    ["alice 的 Agent：Agent 执行失败", "bob 的 Agent：Agent 执行失败", "连接已结束"]);
  assert.deepEqual(project(true), { rows: [human, humanFailed], hiddenCount: 4 });
  assert.deepEqual(parts(project(true).rows).filter(p => p.error).map(p => p.error), ["连接已结束"]);
});
