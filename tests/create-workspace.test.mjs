import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {once} from "node:events";
import {createBridgeHttpServer} from "../src/transport/http.mjs";
import { createAgentHub } from "../src/core/router.mjs";
import { createWorkspace } from "../src/core/create-workspace.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mesh-create-workspace-"));
  const inherited = path.join(root, "发起方的项目");
  const explicit = path.join(root, "显式目录");
  const fallback = path.join(root, "route");
  await Promise.all([mkdir(inherited), mkdir(explicit)]);
  const known = {
    codex: {cwd: inherited}, antigravity: {cwd: inherited, project_id: "project-a"},
    deepseek: {cwd: inherited}, workbuddy: {cwd: inherited}, doubao: {},
  };
  function adapter(name) {
    return {
      workspaceReload: {codex:"immediate", antigravity:"restart_required", deepseek:"immediate"}[name],
      resolveThread: async (ref) => {
        if (ref !== "source-id") throw Error("来源会话不存在");
        return {thread_id: ref, label: "源会话", ...known[name]};
      },
      createThread: async (args) => args,
      close() {},
    };
  }
  const hub = createAgentHub({stateDirectory: root, defaultWorkspace: fallback,
    codexBridge: adapter("codex"), antigravityAdapter: adapter("antigravity"),
    deepseekAdapter: {...adapter("deepseek"), createEmptyThread: async (args) => ({...args, emptyPath: true})},
    workbuddyAdapter: adapter("workbuddy"), doubaoAdapter: adapter("doubao")});
  t.after(async () => { hub.close(); await rm(root, {force:true, recursive:true}); });
  const create = (harness, source, extra) => hub.createThread({harness, message:"第一行\n第二行",
    ...(source && {source_harness:source, source_thread:"source-id"}), ...extra});
  return {create, known, root, inherited, explicit, fallback};
}

test("explicit workspace wins, and workspace-aware targets inherit the native source directory", async t => {
  const f = await fixture(t);
  for (const target of ["codex", "antigravity", "deepseek"]) {
    for (const source of ["codex", "antigravity", "deepseek", "workbuddy"]) {
      const r = await f.create(target, source);
      assert.equal(r.cwd, f.inherited);
      assert.equal(r.project_id, target === "antigravity" && source === target ? "project-a" : undefined);
      assert.equal(r.message, "来源："+source+" / 源会话\n\n第一行\n第二行");
      assert.deepEqual(r.source, {harness:source, thread:"source-id", title:"源会话"});
    }
    const r = await f.create(target, "antigravity", {cwd:f.explicit});
    assert.equal(r.cwd, f.explicit);
    assert.equal(r.project_id, undefined);
  }
  await assert.rejects(stat(f.fallback), {code:"ENOENT"});
  await assert.rejects(f.create("codex", "codex", {cwd:"relative"}), /cwd/);
  await assert.rejects(f.create("codex","codex",{source_thread:"unknown"}), /来源会话不存在/);
});

test("orphan and stale sources share a private workspace; non-workspace targets still get a single source header", async t => {
  const f = await fixture(t);
  for (const host of ["doubao", "workbuddy"]) {
    const r = await f.create(host, "codex");
    assert.equal(r.cwd, undefined);
    assert.equal(r.message, "来源：codex / 源会话\n\n第一行\n第二行");
  }
  await assert.rejects(stat(f.fallback), {code:"ENOENT"});
  const preset = "来源：codex / 已注明\n\n保留正文";
  assert.equal((await f.create("antigravity", "codex", {message:preset})).message, preset);
  const anonymous = await f.create("codex", null);
  assert.equal(anonymous.message,"第一行\n第二行");
  assert.equal(anonymous.cwd, f.fallback);
  assert.equal((await f.create("deepseek", "doubao")).cwd, f.fallback);
  f.known.codex.cwd = path.join(f.root, "已移动");
  const empty = await f.create("deepseek", "codex", {empty:true, message:undefined});
  assert.equal(empty.emptyPath, true);
  assert.equal(empty.cwd, f.fallback);
  assert.equal(empty.message, undefined);
  assert.ok((await stat(f.fallback)).isDirectory());
});

test("workspace fallback can be configured and explicit invalid directories do not silently fall back", async t => {
  const f = await fixture(t);
  const original = process.env.AGENT_MESH_DEFAULT_WORKSPACE;
  t.after(() => {
    if (original === undefined) delete process.env.AGENT_MESH_DEFAULT_WORKSPACE;
    else process.env.AGENT_MESH_DEFAULT_WORKSPACE = original;
  });
  const override = path.join(f.root, "env", "workspace");
  process.env.AGENT_MESH_DEFAULT_WORKSPACE = override;
  const results = await Promise.all([createWorkspace(), createWorkspace()]);
  assert.deepEqual(results, [{cwd:override},{cwd:override}]);
  await assert.rejects(createWorkspace(path.join(f.root,"missing")), {code:"ENOENT"});
  await assert.rejects(createWorkspace(import.meta.filename), /cwd/);
});

test("default workspace is created under the native user's home", async t => {
  const f = await fixture(t);
  const env = {...process.env, HOME:f.root, USERPROFILE:f.root};
  delete env.AGENT_MESH_DEFAULT_WORKSPACE;
  const {stdout} = await promisify(execFile)(process.execPath, ["--input-type=module", "-e",
    'import {createWorkspace} from '+JSON.stringify(new URL("../src/core/create-workspace.mjs", import.meta.url).href)+'; console.log((await createWorkspace()).cwd)'],
    {env,windowsHide:true});
  const expected = path.join(f.root,".mesh-harness","workspace");
  assert.equal(stdout.trim(),expected);
  assert.ok((await stat(expected)).isDirectory());
});

test("HTTP MCP pins a native or signed session as the source of a new thread", async t => {
  const hub = {
    resolveEndpoint: async (harness,thread) => ({harness,thread}),
    createThread: async args => {
      assert.equal(args.source_harness,"deepseek");
      assert.equal(args.source_thread,"source-id");
      return {thread_id:"new",harness:args.harness};
    },
  };
  const admin = "fixture-admin";
  const server = createBridgeHttpServer({bridge:hub,token:admin});
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:"+server.address().port;
  const source = {source_harness:"deepseek",source_thread:"source-id"};
  async function post(path, auth, data, headers = {}) {
    const response = await fetch(url+path,{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+auth,...headers},body:JSON.stringify(data)});
    assert.ok(response.ok, String(response.status));
    return response.json();
  }
  const {session_token} = await post("/api/mcp/session",admin,source);
  const args = {harness:"codex",message:"接手项目"};
  const call = (args,token,headers) => post("/mcp",token,{id:1,jsonrpc:"2.0",method:"tools/call",params:{name:"create_thread",arguments:args}},headers);
  for (const [token, headers] of [[session_token, {}], [admin, {"x-mesh-native-source": Buffer.from(JSON.stringify(source)).toString("base64url")}]]) {
    const {result} = await call(args,token,headers);
    assert.equal(result.isError,false);
    const conflicting = await call({...args,source_harness:"codex",source_thread:"not-mine"},token,headers);
    assert.equal(conflicting.result.isError,true);
  }
});
