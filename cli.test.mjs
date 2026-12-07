import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { access, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pkg from "./package.json" with { type: "json" };

const root = fileURLToPath(new URL(".", import.meta.url));
const entry = path.join(root, pkg.bin["mesh-harness"]);
const exec = promisify(execFile);

async function sandbox(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "mesh-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, CODEX_HOME: path.join(dir, ".codex"),
    DSH_HOME: path.join(dir, ".dsh"), AGY_BRAIN_DIR: path.join(dir, "brain"), AGENT_MESH_RUNTIME_FILE: path.join(dir, "runtime.json"),
    AGENT_MESH_URL: "", CODEX_BRIDGE_URL: "", AGENT_MESH_TOKEN: "", CODEX_BRIDGE_TOKEN: "",
    LIGHTNING_HUB_TOKEN: "", LIGHTNING_HUB_URL: "", AGENT_MESH_CLOUD_DB: path.join(dir, "config.sqlite"),
    CODEX_THREAD_ID: "", ANTIGRAVITY_CONVERSATION_ID: "", DSH_SESSION_ID: "", AGENT_MESH_WEB_PARENT: "" };
  const run = async (...args) => (await exec(process.execPath, [entry, ...args], { env, windowsHide: true, timeout: 15000 })).stdout.trim();
  return { dir, env, run };
}

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

test("CLI help, version and invalid flags exit without starting a service", async t => {
  const { run } = await sandbox(t);
  assert.match(await run("--help"), /install.*--dry-run/);
  assert.match(await run("-h"), /pair.*--ttl/);
  assert.equal(await run("--version"), pkg.version);
  assert.equal(await run("-v"), pkg.version);
  for (const args of [["start","--port","65536"], ["pair","--ttl","1x","--thread","T","--harness","codex"],
    ["pair","--thread","T","--harness","codex","--mode","task"], ["pair"], ["status","--typo"], ["unknown"]])
    await assert.rejects(run(...args), { code: 1 });
});

test("install dry-run does not write; npx install keeps host entrypoints after cache removal", async t => {
  const { dir, env, run } = await sandbox(t);
  await mkdir(env.CODEX_HOME);
  const config = path.join(env.CODEX_HOME, "config.toml");
  const preview = JSON.parse(await run("install", "--dry-run"));
  assert.equal(preview.dryRun, true);
  await assert.rejects(access(config), { code: "ENOENT" });
  const cached = path.join(dir, "_npx", "fixture", "node_modules", pkg.name);
  for (const file of ["package.json", ...pkg.files]) {
    await mkdir(path.dirname(path.join(cached, file)), { recursive: true });
    await cp(path.join(root, file), path.join(cached, file));
  }
  const installed = await exec(process.execPath, [path.join(cached, "cli.mjs"), "install", "--no-restart"], { env, windowsHide: true });
  assert.ok(JSON.parse(installed.stdout).restarts.some(r => r.harness === "codex" && r.reason === "no_restart"));
  await rename(cached, cached + "-evicted");
  const configText = await readFile(config, "utf8");
  assert.doesNotMatch(configText, /_npx/);
  const dest = path.join(dir, ".codex-bridge", "packages", pkg.name + "-" + pkg.version);
  assert.ok(configText.includes(path.join(dest, "mcp.mjs").replaceAll("\\", "/")));
  await access(path.join(dest, "core/adapters/deepseek-plugin.mjs"));
  assert.equal((await exec(process.execPath, [path.join(dest,"cli.mjs"), "-v"], { env })).stdout.trim(), pkg.version);
});

test("status follows runtime.json; pair uses the local credential and prints only the share prompt", async t => {
  const { dir, env, run } = await sandbox(t);
  const posts = [];
  let deny = false;
  const port = await listen(t, async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") return res.end(JSON.stringify({service:"agent-mesh-hub", harnesses:[
      {harness:"codex",online:true},{harness:"deepseek",online:true,transport_online:false}],
      cloud_sse:{connected:true,account_id:"test-account"}}));
    if (req.method !== "POST" || req.url !== "/api/pair/create") { res.writeHead(404); return res.end("{}"); }
    let data = ""; for await (const chunk of req) data += chunk;
    posts.push([req.headers.authorization, JSON.parse(data)]);
    if (deny) { res.writeHead(401); return res.end('{"error":"unauthorized"}'); }
    res.end(JSON.stringify({share_prompt:"share this fixture", host_key:"never-print-this"}));
  });
  await writeFile(env.AGENT_MESH_RUNTIME_FILE, JSON.stringify({url:"http://127.0.0.1:"+port, port, pid:process.pid}));
  await mkdir(path.join(dir,".codex-bridge"));
  await writeFile(path.join(dir,".codex-bridge","token"), "fixture-token\n");
  const status = await run("status");
  assert.ok(status.includes(String(port)) && status.includes("codex") && status.includes("test-account"));
  assert.doesNotMatch(status,/deepseek/);
  for (const [ttl, seconds] of [["2h",7200],["8h",28800],["24h",86400],["300",300]]) {
    assert.equal(await run("pair","--harness","codex","--thread","设计 讨论","--mode","cowork","--ttl",ttl),"share this fixture");
    assert.deepEqual(posts.at(-1), ["Bearer fixture-token",{harness:"codex",thread:"设计 讨论",mode:"cowork",ttl_sec:seconds}]);
  }
  env.DSH_SESSION_ID = "native-dsh";
  assert.equal(await run("pair"), "share this fixture");
  assert.deepEqual(posts.at(-1)[1], {harness:"deepseek",thread:"native-dsh",mode:"chat",ttl_sec:28800});
  deny = true;
  await assert.rejects(run("pair"), e => e.stderr.includes("401") && !e.stderr.includes("fixture-token"));
});

test("default start reuses a running hub; start --port serves health and cleans its descriptor", async t => {
  const { env, run } = await sandbox(t);
  const occupied = await listen(t, (_, res) => res.end('{"service":"agent-mesh-hub"}'));
  env.AGENT_MESH_PORT = String(occupied);
  await run();
  const probe = createServer();
  probe.listen(0, "127.0.0.1"); await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = fork(entry, ["start","--port",String(port)], { env, silent:true, windowsHide:true });
  const exited = once(child, "exit");
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let record;
  for (let n=0; n<150 && child.exitCode===null; n++) {
    try {record=JSON.parse(await readFile(env.AGENT_MESH_RUNTIME_FILE,"utf8"));break;}
    catch(e) {if(e.code!=="ENOENT")throw e;await delay(40);}
  }
  assert.equal(record?.pid, child.pid);
  assert.equal(record?.requested_port ?? record?.port, port);
  assert.equal((await (await fetch(record.url + "/health")).json()).service, "agent-mesh-hub");
  child.disconnect();
  const [code] = await exited;
  assert.equal(code, 0);
  await assert.rejects(access(env.AGENT_MESH_RUNTIME_FILE), {code:"ENOENT"});
});

test("marketplace resolves its plugin, both skills and the MCP server inside the npm allowlist", async () => {
  const json = async file => JSON.parse(await readFile(path.join(root,file),"utf8"));
  const market = await json(".claude-plugin/marketplace.json");
  const plugin = await json(".claude-plugin/plugin.json");
  assert.equal(market.plugins[0].source,"./");
  assert.ok(market.owner.name);
  assert.equal(market.plugins[0].name,plugin.name);
  assert.equal(plugin.version,pkg.version);
  assert.equal(plugin.license,pkg.license);
  assert.deepEqual(plugin.skills,["./skills/mesh-harness","./skills/mesh-link"]);
  const bundled = new Set(pkg.files);
  for(const folder of plugin.skills) {
    const file=folder.slice(2)+"/SKILL.md";
    assert.ok(bundled.has(file));
    const text=await readFile(path.join(root,file),"utf8");
    assert.ok(text.includes("name: "+path.basename(folder)));
    for(const ref of text.matchAll(/`(references\/[\w.-]+\.md)`/g)) assert.ok(bundled.has(path.posix.join(folder,ref[1])));
  }
  assert.ok(bundled.has("skills/agent-mesh/SKILL.md") && bundled.has(plugin.mcpServers.slice(2)));
  const mcp = (await json(plugin.mcpServers)).mcpServers["agent-mesh"];
  assert.equal(mcp.command,"node");
  assert.deepEqual(mcp.args,["${CLAUDE_PLUGIN_ROOT}/mcp.mjs"]);
  assert.ok(bundled.has("mcp.mjs"));
  assert.equal(bundled.size,pkg.files.length);
  for(const file of bundled) {
    if (![".mcp.json",".claude-plugin/plugin.json",".claude-plugin/marketplace.json",".claude-plugin/icon.png"].includes(file))
      assert.doesNotMatch(file, /(?:^|\/)(?:\.|.*\.test\.|credentials|token(?:\.|$))|\.(?:sqlite|pem|key|bak|tmp)(?:$|\.)/i);
    await access(path.join(root,file));
  }
});
