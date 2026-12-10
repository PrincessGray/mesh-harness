import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { createCodexBridge } from "../src/core/core.mjs";
import { createAgentHub } from "../src/core/router.mjs";
import { createBridgeHttpServer } from "../src/transport/http.mjs";
import { formatMcpResult } from "../src/core/addresses.mjs";

const threadId = "11111111-1111-4111-8111-111111111111";
const nativeProjectId = "22222222-2222-4222-8222-222222222222";
const desktopProjectId = "33333333-3333-4333-8333-333333333333";
const threadUrl = "codex://threads/" + threadId;
const message = "First message";

async function fixture(t, {registered = false, onWorkspaceOpen, routed = false} = {}) {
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
  const hub = routed ? createAgentHub({codexBridge:bridge, codexHome:home, stateDirectory:path.join(root,"mesh")}) : null;
  t.after(async () => { (hub || bridge).close(); await rm(root, {recursive: true, force: true}); });
  return {hub, cwd, root, calls, startedProjectIds, create: options => bridge.createThread({cwd, title: "Test chat", message, ...options})};
}

test("Desktop registers the workspace before thread/start and opens the accepted thread last", async t => {
  const {create, calls, startedProjectIds} = await fixture(t, {onWorkspaceOpen: register => register()});
  const receipt = await create();
  assert.deepEqual(startedProjectIds, [nativeProjectId]);
  assert.equal(receipt.thread_id, threadId);
  assert.equal(receipt.native_turn_id, "native-turn");
  assert.equal(receipt.desktop.workspace.status, "registered");
  assert.equal(Object.hasOwn(receipt,"workspace_registration"),false);
  assert.equal(receipt.desktop.status, "requested");
  assert.deepEqual(calls, ["workspace", "thread/start", "thread/name/set", "turn/start", "open-thread"]);
});

test("pending folder confirmation leaves the native dialog in front and returns the accepted thread link", async t => {
  const {create, calls} = await fixture(t);
  const receipt = await create();
  assert.equal(receipt.desktop.status, "awaiting_workspace");
  assert.equal(receipt.desktop.workspace.status, "requested");
  assert.equal(receipt.workspace_registration.loaded,false);
  assert.equal(receipt.desktop.url, threadUrl);
  assert.equal(receipt.native_turn_id, "native-turn");
  assert.deepEqual(calls, ["workspace", "thread/start", "thread/name/set", "turn/start"]);
});

test("an existing Desktop workspace opens only the accepted thread", async t => {
  const {create, calls, startedProjectIds} = await fixture(t, {registered: true});
  const receipt = await create();
  assert.equal(receipt.desktop.status, "requested");
  assert.equal(receipt.desktop.workspace.status, "registered");
  assert.equal(Object.hasOwn(receipt,"workspace_registration"),false);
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
  assert.equal(receipt.workspace_registration.created,true);
  assert.equal(receipt.native_turn_id, "native-turn");
  assert.equal(receipt.desktop.url, threadUrl);
  assert.equal(calls.filter(method => method === "turn/start").length, 1);
});


test("registered and empty Codex chats produce no dashboard restart recommendation", async t => {
  for (const registered of [true,false]) {
    const {hub,cwd} = await fixture(t,{registered,routed:true});
    const receipt = await hub.createThread({harness:"codex", cwd, message, empty:!registered, open_desktop:false});
    assert.equal(receipt.thread_id,threadId);
    assert.equal(Object.hasOwn(receipt,"restart_recommended"),false);
    assert.deepEqual(hub.listHostRestarts(),[]);
  }
});

for (const action of ["dismiss","restart"]) {
  test("Codex MCP recommendation reaches the common dashboard and supports " + action, async t => {
    const {hub,cwd,root,calls} = await fixture(t,{routed:true});
    const launches = [];
    const server = createBridgeHttpServer({bridge:hub, token:"test", dataDir:root, restartHost(harness,options) {
      launches.push(harness);
      assert.equal(options.waitForExit,true);
      return {status:"restarted",harness};
    }});
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    t.after(async () => {
      const closed = once(server,"close");
      server.close();
      server.closeAllConnections();
      await closed;
    });
    const api = async (route,body) => {
      const response = await fetch("http://127.0.0.1:" + server.address().port + route,{
        method:body ? "POST" : "GET", headers:{authorization:"Bearer test","content-type":"application/json"}, body:JSON.stringify(body),
      });
      assert.equal(response.status,200);
      return response.json();
    };
    const create = () => hub.createThread({harness:"codex",cwd,message,open_desktop:false});
    const expected = {harness:"codex", workspace_name:path.basename(cwd), reason:"新工作区会话已就绪，重启 Codex 桌面端后即可在侧栏显示"};
    const receipt = await create();
    assert.deepEqual(formatMcpResult("create_thread",receipt).restart_recommended,expected);
    assert.equal(receipt.native_turn_id,"native-turn");
    assert.equal(Object.hasOwn(receipt,"workspace_registration"),false);
    const {pending:[notice]} = await api("/api/host-restarts");
    assert.deepEqual(notice,{...expected,harness_label:"Codex",cwd,created_at:notice.created_at});
    await create();
    assert.deepEqual((await api("/api/host-restarts")).pending,[notice]);
    assert.deepEqual((await api("/api/host-restarts/codex/"+action,{created_at:notice.created_at})).pending,[]);
    assert.deepEqual(launches,action==="restart" ? ["codex"] : []);
    await create();
    assert.equal((await api("/api/host-restarts")).pending.length, action==="restart" ? 1 : 0);
    assert.ok(!calls.includes("workspace") && !calls.includes("open-thread"));
  });
}
