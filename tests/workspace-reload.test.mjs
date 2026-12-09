import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp, mkdir, rm} from "node:fs/promises";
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
