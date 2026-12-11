import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { mountNetworkTool } from "../src/core/adapters/deepseek-plugin.mjs";
import { createBridgeHttpServer } from "../src/transport/http.mjs";

test("DSH admits the network manager before resolving the first step and rechecks native identity on every step", async () => {
  let config = {enabled:true,harnessId:"deepseek",threadId:"front"};
  const registrations = new Map(), disposers = [], calls = [];
  const ctx = {
    effect:mount => disposers.push(mount()),
    tools:{register(tool, options) {
      registrations.set(tool.name,{tool,when:options.when});
      return () => registrations.delete(tool.name);
    }},
  };
  mountNetworkTool(ctx, (...args) => calls.push(args), () => config);
  const {tool,when} = registrations.get("manage_network");
  const front = {session:{id:"front"}}, work = {session:{id:"work"}};
  assert.equal(when({agent:front}),true);
  assert.equal(when({agent:work}),false);
  await tool.execute({action:"status"},{agent:front});
  assert.equal(calls[0][3],"front");
  config = {...config,threadId:"work"};
  assert.equal(when({agent:front}),false);
  assert.equal(when({agent:work}),true);
  config.enabled = false;
  assert.equal(when({agent:work}),false);
  disposers.forEach(dispose => dispose());
  assert.equal(registrations.size,0);
});

test("stdio discovery and calls are pinned to native identity across a shared process", {timeout:20000}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(),"mesh-stdio-network-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  for (const [name,value] of Object.entries({AGENT_MESH_CLOUD_DB:path.join(dir,"cloud.sqlite"), LIGHTNING_HUB_URL:"", LIGHTNING_HUB_TOKEN:""})) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original; });
  }
  const bridge = {
    resolveEndpoint:async (harness,thread) => ({harness,thread}),
    listThreads:async () => ({threads:[]}), getTurnStatus:() => ({turns:[]}),
    readThread() { assert.fail("dedicated identity reached ordinary history tools"); },
  };
  const token = "test-local-admin";
  const server = createBridgeHttpServer({bridge,token,dataDir:dir,superAgentConfigPath:path.join(dir,"front.json")});
  await new Promise((resolve,reject) => server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(() => new Promise(resolve => {server.close(resolve); server.closeAllConnections();}));
  const url = "http://127.0.0.1:" + server.address().port;
  const headers = {Authorization:"Bearer " + token,"Content-Type":"application/json"};
  const configure = await fetch(url + "/api/super-agent/config", {method:"POST",headers,
    body:JSON.stringify({enabled:true,harnessId:"deepseek",threadId:"front"})});
  assert.equal(configure.status,200,await configure.text());
  const config = await (await fetch(url + "/api/super-agent/config",{headers})).json();
  assert.equal(config.bound,true);
  assert.equal(config.capabilities.direct_super_agent,false);
  assert.deepEqual(await (await fetch(url + "/api/friends",{headers})).json(),
    {friends:[], incoming:[], outgoing:[], supported:false});
  const child = spawn(process.execPath,[fileURLToPath(new URL("../src/mcp.mjs",import.meta.url))],{
    windowsHide:true,stdio:["pipe","pipe","ignore"],env:{...process.env,
      CODEX_HOME:dir,AGENT_MESH_URL:url,AGENT_MESH_TOKEN:token,MESH_DSH_NATIVE_TOOLS:"1",
      AGENT_MESH_SESSION_TOKEN:"",AGENT_MESH_NO_REMOTE:"0",CODEX_BRIDGE_NO_REMOTE:"0"},
  });
  t.after(() => { child.kill(); });
  const lines = createInterface({input:child.stdout});
  let id = 0;
  async function request(method, thread, params = {}) {
    const response = once(lines,"line",{signal:AbortSignal.timeout(5000)});
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:++id,method,params:{...params,...(thread && {_meta:{dsh_session_id:thread}})}}) + "\n");
    const [line] = await response;
    return JSON.parse(line).result;
  }
  const names = async thread => (await request("tools/list",thread)).tools.map(tool => tool.name);
  assert.deepEqual(await names("front"),["manage_network"]);
  assert.ok(!(await names("work")).includes("manage_network"));
  assert.ok(!(await names(null)).includes("manage_network"));
  for (const thread of ["work",null]) {
    const result = await request("tools/call",thread,{name:"manage_network",arguments:{action:"status",source_harness:"deepseek",source_thread:"front"}});
    assert.ok(result.isError);
    assert.equal(JSON.parse(result.content[0].text).status,403);
  }
  const blocked = await request("tools/call","front",{name:"read_thread",arguments:{harness:"codex",thread:"hidden"}});
  assert.ok(blocked.isError);
  assert.equal(JSON.parse(blocked.content[0].text).status,403);
});
