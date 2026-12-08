import test from "node:test";
import assert from "node:assert/strict";
import { queuedSubmissionId, wakeCodexQueue } from "../src/core/adapters/codex-queue.mjs";

const threadId = "aaaaaaaa-1111-4444-8888-aaaaaaaaaaaa";
const submissionId = "bbbbbbbb-2222-4444-8888-bbbbbbbbbbbb";

test("native enqueue receipt must identify the requested thread", () => {
  const stdout = `Queued message ${submissionId} for thread ${threadId}.`;
  assert.equal(queuedSubmissionId(stdout, threadId), submissionId);
  assert.equal(queuedSubmissionId(stdout, submissionId), null);
  assert.equal(queuedSubmissionId("resume failed", threadId), null);
});

test("wake claims only the current queue head and never adds another native message", async () => {
  for (const [activity, heads, status, expected] of [
    ["running", [], "idle", "busy"],
    ["idle", ["another"], "idle", "waiting_in_queue"],
    ["idle", [null], "idle", "no_longer_pending"],
    ["idle", [submissionId], "active", "busy"],
    ["idle", [submissionId, null], "idle", "no_longer_pending"],
    ["idle", [submissionId, submissionId], "idle", "start_requested"],
  ]) {
    const calls = [];
    let connected = false, released = false;
    const result = await wakeCodexQueue({ threadId, submissionId }, () => {
      connected = true;
      return {
        initialize() {}, release() { released = true; },
        async request(method, params) {
          assert.equal(params.threadId, threadId);
          calls.push(method);
          if (method === "thread/resume") return { thread: { id: threadId, status: { type: status } } };
          if (method === "thread/queue/list") {
            assert.ok(heads.length, "unexpected queue read");
            const id = heads.shift();
            return { data: id ? [{ id }] : [] };
          }
          assert.equal(method, "thread/queue/start");
          assert.equal(params.queuedSubmissionId, submissionId);
          return { turn: { id: "native-turn" } };
        },
      };
    }, async () => activity);
    assert.equal(result, expected);
    assert.equal(connected, activity !== "running");
    assert.equal(released, connected);
    assert.equal(calls.includes("thread/queue/start"), expected === "start_requested");
    if (expected === "waiting_in_queue") assert.ok(!calls.includes("thread/resume"));
  }
});
