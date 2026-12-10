import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCodexBridge } from "../src/core/core.mjs";

const threadId = "11111111-1111-4111-8111-111111111111";
const nativeProjectId = "22222222-2222-4222-8222-222222222222";
const desktopProjectId = "33333333-3333-4333-8333-333333333333";
const threadUrl = "codex://threads/" + threadId;
const message = "First message";

async function fixture(t, {registered = false, onWorkspaceOpen} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mesh-desktop-opening-"));
  const home = path.join(root, "home");
  const cwd = path.join(root, "work & notes #1");
  await Promise.all([mkdir(home), mkdir(cwd)]);
  const calls = [];
  const startedProjectIds = [];
  async function register() {
    await writeFile(path.join(home, ".codex-global-state.json"), JSON.stringify({
      "local-projects": {[desktopProjectId]: {id: desktopProjectId, rootPaths: [cwd]}},
      "app-server-project-id-by-legacy-project-id-by-host": {["local:" + home]: {[desktopProjectId]: nativeProjectId}},
    }));
  }
  if (registered) await register();

  const bridge = createCodexBridge({
    codexHome: home, stateDirectory: path.join(root, "mesh"), codexWorkspaceWaitMs: 0,
    async openCodexDesktop(target) {
      const url = new URL(target);
      if (url.hostname === "new") {
        assert.equal(url.searchParams.get("path"), cwd);
        assert.deepEqual([...url.searchParams.keys()], ["path"]);
        calls.push("workspace");
        await onWorkspaceOpen?.(register);
      } else {
        assert.equal(target, threadUrl);
        calls.push("open-thread");
      }
    },
    connectCodexServer() {
      return {
        async initialize() {}, release() {},
        async request(method, params) {
          calls.push(method);
          if (method === "thread/start") {
            assert.equal(params.cwd, cwd);
            assert.equal(params.ephemeral, false);
            startedProjectIds.push(params.projectId ?? null);
            return {thread: {id: threadId, projectId: params.projectId ?? null}};
          }
          if (method === "thread/name/set") return {};
          if (method === "turn/start") {
            assert.equal(params.threadId, threadId);
            assert.equal(params.input[0].text, message);
            return {turn: {id: "native-turn"}};
          }
          throw Error("Unexpected RPC: " + method);
        },
      };
    },
  });
  t.after(async () => { bridge.close(); await rm(root, {recursive: true, force: true}); });
  return {calls, startedProjectIds, create: options => bridge.createThread({cwd, title: "Test chat", message, ...options})};
}

test("Desktop registers the workspace before thread/start and opens the accepted thread last", async t => {
  const {create, calls, startedProjectIds} = await fixture(t, {onWorkspaceOpen: register => register()});
  const receipt = await create();
  assert.deepEqual(startedProjectIds, [nativeProjectId]);
  assert.equal(receipt.thread_id, threadId);
  assert.equal(receipt.native_turn_id, "native-turn");
  assert.equal(receipt.desktop.workspace.status, "registered");
  assert.equal(receipt.desktop.status, "requested");
  assert.deepEqual(calls, ["workspace", "thread/start", "thread/name/set", "turn/start", "open-thread"]);
});

test("pending folder confirmation leaves the native dialog in front and returns the accepted thread link", async t => {
  const {create, calls} = await fixture(t);
  const receipt = await create();
  assert.equal(receipt.desktop.status, "awaiting_workspace");
  assert.equal(receipt.desktop.workspace.status, "requested");
  assert.equal(receipt.desktop.url, threadUrl);
  assert.equal(receipt.native_turn_id, "native-turn");
  assert.deepEqual(calls, ["workspace", "thread/start", "thread/name/set", "turn/start"]);
});

test("an existing Desktop workspace opens only the accepted thread", async t => {
  const {create, calls, startedProjectIds} = await fixture(t, {registered: true});
  const receipt = await create();
  assert.equal(receipt.desktop.status, "requested");
  assert.equal(receipt.desktop.workspace.status, "registered");
  assert.deepEqual(startedProjectIds, [nativeProjectId]);
  assert.deepEqual(calls, ["thread/start", "thread/name/set", "turn/start", "open-thread"]);
});

test("a background creation does not open Desktop even for an unregistered directory", async t => {
  const {create, calls} = await fixture(t);
  const receipt = await create({open_desktop: false});
  assert.equal(receipt.desktop.status, "skipped");
  assert.deepEqual(calls, ["thread/start", "thread/name/set", "turn/start"]);
});

test("a failed folder launch preserves the native turn and its link", async t => {
  const {create, calls} = await fixture(t, {onWorkspaceOpen: () => { throw Error("No protocol handler"); }});
  const receipt = await create();
  assert.equal(receipt.desktop.workspace.status, "failed");
  assert.equal(receipt.native_turn_id, "native-turn");
  assert.equal(receipt.desktop.url, threadUrl);
  assert.equal(calls.filter(method => method === "turn/start").length, 1);
});
