import { test } from "node:test";
import assert from "node:assert/strict";
import { agentHiddenEmpty, agentToggleLabel, createAgentVisibility, filterAgentMessages } from "../src/ui/agent-visibility.mjs";
import { channelMessageParts } from "../src/ui/connections.mjs";

test("the human-only timeline hides Agent bodies, attachments and legacy replies without changing the source", () => {
  const rows = Object.freeze([
    Object.freeze({ sender_type: "human", body: "hi", reply: "agent reply" }),
    Object.freeze({ sender_type: "agent", body: "agent question", reply: "another agent", attachments: ["file"] }),
    Object.freeze({ sender_type: "agent", body: "independent reply", response_to: "m1" }),
    Object.freeze({ body: "legacy human" }),
  ]);
  for (const kind of ["direct", "contact"]) {
    const visible = filterAgentMessages(kind, rows, true);
    assert.equal(visible.hiddenCount, 4);
    assert.deepEqual(visible.rows.map(row => row.body), ["hi", "legacy human"]);
    assert.equal(visible.rows[0].reply, "");
    assert.equal(rows[0].reply, "agent reply");
    assert.strictEqual(filterAgentMessages(kind, rows, false).rows, rows);
  }
});

test("delivery errors and system notices survive filtering; new messages use the same projection", () => {
  const failures = [
    { sender_type: "human", state: "failed", body: "hello", reply: "delivery error" },
    { sender_type: "agent", state: "failed", body: "hidden", files: ["hidden file"], reply: "dispatch error" },
    { sender_type: "agent", state: "failed", response_to: "m2", sender_id: "peer", body: "reply error" },
  ];
  const projection = filterAgentMessages("contact", failures, true);
  assert.equal(projection.hiddenCount, 1);
  const parts = projection.rows.flatMap(row => channelMessageParts(row, "local", "peer", () => ""));
  assert.deepEqual(parts.filter(part => part.error).map(part => part.error), ["delivery error", "dispatch error", "peer 的 Agent：reply error"]);
  assert.ok(parts.every(part => !part.body?.includes("hidden") && !part.files?.length));
  const group = [{ sender_type: "human" }, { sender_type: "system" }];
  const next = [...group, { sender_type: "agent", content: "new" }];
  assert.deepEqual(filterAgentMessages("group", next, true), { rows: group, hiddenCount: 1 });
  assert.deepEqual(filterAgentMessages("group", [next.at(-1)], true), { rows: [], hiddenCount: 1 });
});

test("view choices are independent per account, conversation and kind", () => {
  const visibility = createAgentVisibility();
  assert.equal(visibility.get("origin-a", "direct", "peer"), false);
  assert.equal(visibility.toggle("origin-a", "direct", "peer"), true);
  assert.equal(visibility.get("origin-a", "direct", "peer"), true);
  assert.equal(visibility.get("origin-b", "direct", "peer"), false);
  assert.equal(visibility.get("origin-a", "contact", "peer"), false);
  assert.equal(visibility.get("origin-a", "direct", "other"), false);
  assert.equal(visibility.toggle("origin-a", "direct", "peer"), false);
  assert.equal(agentToggleLabel(false, 4), "隐藏 Agent");
  assert.equal(agentToggleLabel(true, 0), "已隐藏 Agent");
  assert.equal(agentToggleLabel(true, 4), "已隐藏 Agent (4)");
  assert.match(agentHiddenEmpty(4), /已隐藏 4 条 Agent 发言/);
});
