#!/usr/bin/env node
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };
import { meshUrl } from "../src/runtime.mjs";
import { withRuntimeSource } from "../src/core/addresses.mjs";

const help = `Mesh Harness ${pkg.version}
用法：
  mesh-harness install [--dry-run] [--no-restart]
  mesh-harness start [--port <n>]          默认命令
  mesh-harness pair [--harness <h>] [--thread <t>] [--mode chat|cowork] [--ttl <秒|2h|8h|24h>]
  mesh-harness status
  mesh-harness --help | -h | --version | -v

pair 默认绑定可识别的当前会话，授权模式为 chat，有效期为 8 小时。`;

function integer(value, max, label) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max)
    throw Error(`${label} 必须是 1 到 ${max} 之间的整数`);
  return number;
}

function options(args, strings = [], flags = []) {
  const spec = Object.fromEntries([
    ...strings.map(key => [key, { type: "string" }]),
    ...flags.map(key => [key, { type: "boolean" }]),
  ]);
  return parseArgs({ args, options: spec, allowPositionals: false }).values;
}

// setup registers absolute paths in native host configs. npm may evict an npx cache entry.
async function installRoot(dryRun) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  if (!root.split(path.sep).includes("_npx")) return root;
  const parent = path.join(homedir(), ".codex-bridge", "packages", pkg.name);
  const dest = path.join(parent, pkg.version);
  if (dryRun) return dest;
  if ((await stat(dest).catch(e => { if (e.code !== "ENOENT") throw e; }))?.isDirectory()) return dest;
  await mkdir(parent, { recursive: true });
  const temp = await mkdtemp(path.join(parent, ".install-"));
  try {
    for (const file of ["package.json", ...pkg.files]) {
      const target = path.join(temp, file);
      await mkdir(path.dirname(target), { recursive: true });
      await cp(path.join(root, file), target, { recursive: true });
    }
    try { await rename(temp, dest); }
    catch (e) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(e.code) || !(await stat(dest)).isDirectory()) throw e;
    }
  } finally { await rm(temp, { recursive: true, force: true }); }
  return dest;
}

function localBase() {
  const url = new URL(meshUrl());
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw Error("请将 AGENT_MESH_URL 指向本机 Mesh Harness 的回环地址");
  return url;
}

async function request(url, resource, init) {
  let res;
  try {
    res = await fetch(new URL(resource, url), {
      ...init, redirect: "error", signal: AbortSignal.timeout(init ? 30000 : 5000),
    });
  } catch (e) {
    throw Error(`无法访问 ${url.origin}，请运行 mesh-harness status 核对服务，或用 mesh-harness start 启动（${e.cause?.code ?? e.message}）`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Error(`Mesh Harness HTTP ${res.status}：${body.error || res.statusText}`);
  return body;
}

async function health(url) {
  const result = await request(url, "/health");
  if (result.service !== "agent-mesh-hub") throw Error(`${url.origin} 不是 Mesh Harness 服务`);
  return result;
}

async function pair(args) {
  const flags = options(args, ["harness", "thread", "mode", "ttl"]);
  const current = withRuntimeSource({}, "harness");
  const harness = flags.harness ?? current.harness;
  const thread = flags.thread ?? (harness === current.harness ? current.source_thread : undefined);
  if (!harness?.trim() || !thread?.trim()) throw Error("请用 --harness 和 --thread 指定要绑定的本机会话");
  const mode = flags.mode ?? "chat";
  if (!["chat", "cowork"].includes(mode)) throw Error("--mode 仅支持 chat 或 cowork");
  const presets = { "2h": 7200, "8h": 28800, "24h": 86400 };
  const ttl = flags.ttl ?? "8h";
  const ttl_sec = Object.hasOwn(presets, ttl) ? presets[ttl] : integer(ttl, 30 * 86400, "--ttl（秒）");
  const url = localBase();
  if ((await health(url)).starting) throw Error("Mesh Harness 正在启动，请稍后重试");
  const token = process.env.AGENT_MESH_TOKEN || process.env.CODEX_BRIDGE_TOKEN ||
    (await readFile(path.join(homedir(), ".codex-bridge", "token"), "utf8").catch(e => {
      if (e.code === "ENOENT") throw Error("缺少本机 Mesh Harness 令牌，请核对运行服务的用户或设置 AGENT_MESH_TOKEN");
      throw e;
    })).trim();
  const result = await request(url, "/api/pair/create", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ harness, thread, mode, ttl_sec }),
  });
  if (!result.share_prompt) throw Error("配对服务未返回 share_prompt");
  console.log(result.share_prompt);
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return console.log(help);
  if (argv.length === 1 && ["--version", "-v"].includes(argv[0])) return console.log(pkg.version);
  const cmd = argv[0] && !argv[0].startsWith("-") ? argv.shift() : "start";
  switch (cmd) {
    case "install": {
      const flags = options(argv, [], ["dry-run", "no-restart"]);
      const dryRun = Boolean(flags["dry-run"]);
      const { runSetup } = await import("../src/setup.mjs");
      const report = runSetup({ repoDir: await installRoot(dryRun), dryRun, restart: !dryRun && !flags["no-restart"] });
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case "start": {
      const { port } = options(argv, ["port"]);
      const preferred = port === undefined ? undefined : integer(port, 65535, "--port");
      const { startMeshServer } = await import("../src/server.mjs");
      return startMeshServer(preferred);
    }
    case "pair": return pair(argv);
    case "status": {
      options(argv);
      const url = localBase(), info = await health(url);
      console.log(`Mesh Harness ${url.origin}（端口 ${url.port || 80}）`);
      if (info.starting) return console.log("服务正在启动");
      const online = (info.harnesses ?? []).filter(h => h.online && h.transport_online !== false);
      console.log("在线端：" + (online.map(h => h.harness).join("、") || "无"));
      const sse = info.cloud_sse;
      console.log("Cloud SSE：" + (sse?.connected ? "已连接" : sse?.url ? "未连接" : "未配置") +
        (sse?.account_id ? " · " + sse.account_id : ""));
      return;
    }
    default: throw Error("未知命令 " + cmd + "，使用 mesh-harness --help 查看用法");
  }
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
