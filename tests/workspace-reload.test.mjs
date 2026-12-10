import assert from "node:assert/strict";
import test from "node:test";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {createServer} from "node:http";
import {createBridgeHttpServer} from "../src/transport/http.mjs";
import {createDesktopConversation} from "../src/core/adapters/desktop-sidecar.mjs";
import {ensureAntigravityProject} from "../src/core/adapters/antigravity-projects.mjs";
import {mkdtemp, mkdir, readFile, readdir, rm} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {setTimeout as delay} from "node:timers/promises";
import {createAntigravityAdapter} from "../src/core/adapters/antigravity.mjs";
import {createAgentHub} from "../src/core/router.mjs";
import {formatMcpResult} from "../src/core/addresses.mjs";

test("only a newly registered, unloaded workspace in a restart-required adapter recommends a restart", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),"mesh-reload-"));
  const fallback = path.join(root,"route");
  const inherited = path.join(root,"inherited");
  await mkdir(inherited);
  const instances = [];
  t.after(async () => {
    for (const instance of instances) instance.close();
    await rm(root,{force:true,recursive:true});
  });

  let signal = {created:true, loaded:false};
  let workspaceName = "新项目";
  const reason = "桌面尚未加载项目";
  const createThread = async ({cwd}) => ({
    status:"created", thread_id:"new-thread", cwd,
    ...(signal && {workspace_registration:{...signal,workspace_name:workspaceName,cwd,reason}}),
  });
  const make = () => {
    const hub = createAgentHub({stateDirectory:root, defaultWorkspace:fallback,
      codexBridge:{createThread, close() {}},
      adapters:{
        studio:{workspaceReload:"restart_required",harnessLabel:"Studio",createThread},
        live:{workspaceReload:"immediate",createThread,
          resolveThread:async () => ({thread_id:"source",label:"发起会话",cwd:inherited})},
      }});
    instances.push(hub);
    return hub;
  };
  const writer = make(), reader = make();
  const create = (harness, extra={}) => writer.createThread({harness,message:"继续工作",...extra});

  for (const host of ["codex","live"]) {
    const receipt = await create(host);
    assert.equal(receipt.cwd,fallback);
    assert.ok(!("restart_recommended" in receipt));
    assert.ok(!("workspace_registration" in receipt));
  }
  for (signal of [null,{created:false,loaded:false},{created:true,loaded:true}]) {
    assert.ok(!("restart_recommended" in await create("studio")));
    assert.deepEqual(reader.listHostRestarts(),[]);
  }

  signal = {created:true,loaded:false};
  const receipt = await create("studio",{source_harness:"live",source_thread:"source"});
  assert.equal(receipt.thread_id,"new-thread");
  assert.equal(receipt.cwd,inherited);
  assert.ok(!("workspace_registration" in receipt));
  const recommendation = {harness:"studio",workspace_name:workspaceName,reason};
  assert.deepEqual(formatMcpResult("create_thread",receipt).restart_recommended,recommendation);
  const [original] = reader.listHostRestarts();
  assert.ok(Number.isFinite(Date.parse(original.created_at)));
  assert.deepEqual(original,{...recommendation,harness_label:"Studio",cwd:inherited,created_at:original.created_at});

  workspaceName = "第二个项目";
  await create("studio",{cwd:root});
  const latest = make().listHostRestarts(); // A fresh hub reads the same pending notice.
  assert.equal(latest.length,1);
  assert.equal(latest[0].workspace_name,workspaceName);
  assert.ok(latest[0].created_at > original.created_at);
  assert.deepEqual(reader.dismissHostRestart("studio",original.created_at),latest);
  assert.deepEqual(reader.dismissHostRestart("studio",latest[0].created_at),[]);
  assert.deepEqual(writer.listHostRestarts(),[]);
  await create("studio");
  assert.equal(reader.listHostRestarts().length,1);
});

test("the desktop publishes while fallback is running; its late receipt cannot revive a dismissed notice", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mesh-sidecar-notice-"));
  const opts = {codexHome:root,stateDirectory:root,brainDir:path.join(root,"brain"),pollMs:5};
  const worker = createAntigravityAdapter(opts), hub = createAgentHub(opts);
  t.after(async () => { worker.close(); hub.close(); await rm(root,{recursive:true,force:true}); });
  await worker.pump(()=>{});
  const knownId = "11de8880-025b-47c3-944d-666666666666";
  const creation = hub.createThread({harness:"antigravity",cwd:root,message:"准备好工作区"});
  let pending;
  const fallback = async (input, {onWorkspaceRegistration}) => {
    onWorkspaceRegistration({created:true, loaded:false, workspace_name:"项目", cwd:input.cwd, reason:"等待桌面加载"});
    pending = hub.listHostRestarts();
    if (pending[0]) hub.dismissHostRestart("antigravity", pending[0].created_at);
    return knownId;
  };
  const deadline = Date.now() + 4000;
  while (!pending && Date.now() < deadline) {
    await worker.pump(()=>{},fallback);
    if (!pending) await delay(5);
  }
  const result = await creation;
  assert.equal(pending.length,1);
  assert.equal(pending[0].harness_label,"Antigravity");
  assert.deepEqual(result.restart_recommended,{harness:"antigravity",workspace_name:"项目",reason:"等待桌面加载"});
  assert.equal(result.thread_id,knownId);
  assert.deepEqual(hub.listHostRestarts(),[]);
});

for (const [status, scenario] of [
  [200, "hot-loaded workspace needs no restart"],
  [400, "cold workspace falls back to Route and suggests restarting once"],
  [404, "cold workspace falls back through Route to CLI and suggests restarting once"],
]) {
  test("with Route installed, " + scenario + " via MCP and HTTP", t => checkRegistration(t, status));
}

async function checkRegistration(t, initialStatus) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mesh-project-accepted-"));
  const projectsDir = path.join(root, "projects"), cwd = path.join(root, "workspace");
  await mkdir(cwd);
  const routeDirectory = path.join(root, "route");
  const route = ensureAntigravityProject({projectsDir, cwd:routeDirectory, name:"AgentMesh Route"});
  const installedProject = await readFile(route.path, "utf8");
  const opts = {codexHome:root, stateDirectory:root, brainDir:path.join(root, "brain"), pollMs:5};
  const hub = createAgentHub(opts), worker = createAntigravityAdapter(opts);
  const calls = [];
  const rpc = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({url:req.url, body:JSON.parse(Buffer.concat(chunks))});
    const status = calls.length === 1 || (calls.length === 2 && initialStatus === 404) ? initialStatus : 200;
    res.writeHead(status, {"Content-Type":"application/json"});
    res.end(status === 200 ? JSON.stringify({conversation:{id:randomUUID()}}) : "{}");
  });
  const token = "local-test";
  const mesh = createBridgeHttpServer({bridge:hub, token, dataDir:root});
  t.after(async () => {
    for (const server of [rpc, mesh]) {
      if (server.listening) await new Promise(done => { server.close(done); server.closeAllConnections(); });
    }
    worker.close();
    hub.close();
    await rm(root, {recursive:true, force:true});
  });

  const listen = async server => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + server.address().port;
  };
  const env = {ANTIGRAVITY_LS_ADDRESS:await listen(rpc), ANTIGRAVITY_CSRF_TOKEN:"test-only",
    AGENT_MESH_DEFAULT_WORKSPACE:routeDirectory};
  const url = await listen(mesh);
  const api = async (pathname, body) => {
    const response = await fetch(url + pathname, {method:body ? "POST" : "GET",
      headers:{authorization:"Bearer " + token, "content-type":"application/json"},
      body:JSON.stringify(body), signal:AbortSignal.timeout(10000)});
    assert.equal(response.status, 200);
    return response.json();
  };
  let cliCalls = 0;
  const creation = (input, hooks) => createDesktopConversation(input, {...hooks, env, projectsDir,
    runCli:() => { cliCalls++; return {stdout:randomUUID()}; }});
  const create = async message => {
    const {result} = await api("/mcp", {jsonrpc:"2.0", id:1, method:"tools/call", params:{
      name:"create_thread", arguments:{harness:"antigravity", cwd, message}}});
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  await worker.pump(() => {});
  let running = true;
  const sidecar = (async () => {
    while (running) {
      await worker.pump(() => {}, creation);
      await delay(5);
    }
  })();
  try {
    const notice = {harness:"antigravity", workspace_name:path.basename(cwd),
      reason:"新工作区配置已保存，重启桌面端后显示在项目列表"};
    const first = await create("first");
    const {pending} = await api("/api/host-restarts");
    if (initialStatus === 200) {
      assert.ok(!("restart_recommended" in first));
      assert.deepEqual(pending, []);
    } else {
      assert.deepEqual(first.restart_recommended, notice);
      assert.equal(pending.length, 1);
      assert.deepEqual(pending[0], {...notice, harness_label:"Antigravity", cwd, created_at:pending[0].created_at});
      const dismissed = await api("/api/host-restarts/antigravity/dismiss", {created_at:pending[0].created_at});
      assert.deepEqual(dismissed, {applied:true, ok:true, pending:[]});
    }
    assert.ok(!("restart_recommended" in await create("second")));
    assert.deepEqual((await api("/api/host-restarts")).pending, []);
    const projectId = calls[0].body.projectId;
    const expectedIds = initialStatus === 200 ? [projectId, projectId] : [projectId, route.id, projectId];
    assert.deepEqual(calls.map(call => call.body.projectId), expectedIds);
    for (const [index, {url, body}] of calls.entries()) {
      assert.equal(url, "/product.v1.ConversationService/CreateConversation");
      assert.deepEqual(body.prompt, [{text:index === calls.length - 1 ? "second" : "first"}]);
    }
    assert.notEqual(projectId, route.id);
    assert.deepEqual((await readdir(projectsDir)).sort(), [projectId + ".json", route.id + ".json"].sort());
    assert.equal(await readFile(route.path, "utf8"), installedProject);
    const project = JSON.parse(await readFile(path.join(projectsDir, projectId + ".json"), "utf8"));
    assert.equal(project.id, projectId);
    assert.equal(project.name, notice.workspace_name);
    assert.equal(path.relative(cwd, fileURLToPath(project.projectResources.resources[0].folderUri)), "");
    assert.equal(cliCalls, initialStatus === 404 ? 1 : 0);
  } finally {
    running = false;
    await sidecar;
  }
}
