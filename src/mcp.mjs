#!/usr/bin/env node
/**
 * Unified Mesh Harness MCP Server (Stdio JSON-RPC 2.0, Zero-Dependency Node 22.22+ ESM)
 * 严格纯净 stdout（所有日志仅走 stderr），提供统一的 Harness 工具：
 *  1. list_threads    - 列出指定或全部已检测到 Harness 的会话
 *  2. read_thread     - 只读拉取指定 Harness 会话的消息与对话过程
 *  3. send_message    - 统一发送（chat 阻塞等回复 / task 后台非阻塞 / handoff 交接同步）
 *  4. get_turn_status - 查询后台任务进度、审批提醒、AI 提问与最终回复
 *  5. create_handoff  - 生成文档索引 + 关键对话过程 Markdown 交接包并同步到目标端
 */

import fs from "node:fs";
import { deliveryPolicy } from "./core/mesh-modes.mjs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createAgentHub } from "./core/router.mjs";
import { routedTurnStatus, channelScope, remoteParams } from "./cloud/routing.mjs";

import {formatMcpResult,withRuntimeSource} from "./core/addresses.mjs";

const SERVER_INFO = { name: "agent-mesh-hub", title: "Mesh Harness", version: "0.4.0" };
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

import {TOOLS, remoteHost} from "./mesh-tool-definitions.mjs";

function loadLocalToken() {
  if (process.env.AGENT_MESH_TOKEN || process.env.CODEX_BRIDGE_TOKEN) {
    return process.env.AGENT_MESH_TOKEN || process.env.CODEX_BRIDGE_TOKEN;
  }
  for (const dir of [".agent-mesh", ".codex-bridge"]) {
    const tokenPath = path.join(os.homedir(), dir, "token");
    try {
      const val = fs.readFileSync(tokenPath, "utf8").trim();
      if (val) return val;
    } catch {}
  }
  return "";
}

import { meshUrl, readMeshRuntime, isMeshEndpoint } from "./runtime.mjs";
const offline = process.env.AGENT_MESH_NO_REMOTE === "1" || process.env.CODEX_BRIDGE_NO_REMOTE === "1";

async function tryRemoteCall(method, endpoint, body, caller) {
  if (offline) return null;
  let baseUrl = meshUrl().replace(/\/+$/, "");
  const record = readMeshRuntime();
  const shifted = record?.requested_port && ["http://127.0.0.1:", "http://localhost:"].some(local => baseUrl === local + record.requested_port);
  if (shifted || (!process.env.AGENT_MESH_URL && !process.env.CODEX_BRIDGE_URL)) {
    if (!await isMeshEndpoint(baseUrl)) {
      if (!shifted || !await isMeshEndpoint(record.url)) throw new Error("本机 Mesh Harness 尚未就绪");
      baseUrl = record.url;
    }
  }
  const token = loadLocalToken();
  let timeoutMs = 10_000;
  if (endpoint === "/api/threads" && method === "POST") timeoutMs = 90_000;
  // A scoped network operation may create a work session before asking the Hub to bind it.
  if (endpoint === "/api/mcp/manage-network") timeoutMs = 920_000;
  // A cold CLI directory request or transcript export can take up to 90s each.
  const uri = new URL(endpoint, "http://localhost");
  const harness = body?.harness || uri.searchParams.get("harness");
  if ((method === "GET" && (uri.pathname.startsWith("/api/threads") || uri.pathname === "/api/mcp/threads") && (!harness || harness === "doubao")) ||
      body?.harness === "doubao" || body?.source_harness === "doubao") timeoutMs = 200_000;
  if (body?.wait === true) {
    // Doubao creation verifies the directory before the response-wait clock
    // starts. A cold lookup can use two 90s read attempts.
    const overhead = harness !== "doubao" ? 15 : uri.pathname === "/api/threads" ? 200 : 105;
    timeoutMs = (Number(body.timeout_sec || 900) + overhead) * 1000;
  }
  // Hub RPCs may take up to 90 seconds, including a cold remote directory read.
  if (uri.pathname.startsWith("/api/remote/")) timeoutMs = 100_000;
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}${endpoint}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(caller?.source_thread ? {"x-mesh-native-source":Buffer.from(JSON.stringify(caller)).toString("base64url")} : {}),
        ...(process.env.AGENT_MESH_SESSION_TOKEN ? {"x-mesh-session-key":process.env.AGENT_MESH_SESSION_TOKEN} : {}),
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401) throw new Error("本地 Hub Token 校验失败");
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), {status:res.status});
    return data;
  } catch (err) {
    throw Object.assign(new Error("HTTP bridge: " + err.message), {status:err.status});
  }
}

const localHub = offline ? createAgentHub() : null;

// DSH owns the private stdio pipe. Its plugin obtains this ID from the native execution context.
function nativeCaller(meta) {
  if (process.env.MESH_DSH_NATIVE_TOOLS !== "1") return withRuntimeSource({}, "source_harness");
  const thread = meta?.dsh_session_id;
  return typeof thread === "string" && thread ? {source_harness:"deepseek", source_thread:thread} : null;
}

async function toolsForCaller(meta) {
  const caller = nativeCaller(meta);
  if (!offline && (caller?.source_thread || process.env.AGENT_MESH_SESSION_TOKEN)) {
    try {
      const result = await tryRemoteCall("GET", "/api/mcp/tools", undefined, caller);
      if (Array.isArray(result?.tools)) return result.tools;
    } catch { /* Existing hosts can still discover the ordinary tools while the Hub is offline. */ }
  }
  return TOOLS;
}

function callRemoteHost(name, host, args, caller) {
  if (offline) throw Object.assign(Error("远程主机需要本机 HTTP Hub 在线"), {status:503});
  const base = "/api/remote/" + encodeURIComponent(host);
  const params = remoteParams(name, args);
  if (name === "send_message" || name === "create_thread") {
    return tryRemoteCall("POST", base + (name === "send_message" ? "/send" : "/threads"), params, caller);
  }
  const {thread, turn_id, ...filters} = params;
  const path = name === "read_thread" ? "/threads/" + encodeURIComponent(thread) + "/messages"
    : name === "get_turn_status" ? "/turns/" + encodeURIComponent(turn_id) : "/threads";
  const query = new URLSearchParams(filters);
  return tryRemoteCall("GET", base + path + (query.size ? "?" + query : ""), undefined, caller);
}

async function dispatchTool(name, args = {}, meta) {
  // 兼容旧名（如历史配置仍调 codex_*），统一映射到新原语
  const alias = {
    codex_list_threads: "list_threads",
    codex_read_thread: "read_thread",
    codex_send: "send_message",
    codex_turn_status: "get_turn_status",
  }[name] || name;

  const caller = nativeCaller(meta);
  if (alias === "manage_network") {
    if (offline) throw Object.assign(Error("manage_network 需要本机 Hub 核实专属会话"), {status:403});
    return tryRemoteCall("POST", "/api/mcp/manage-network", args, caller);
  }
  const host = remoteHost(args);
  if (host) return callRemoteHost(alias, host, args, caller);
  if (alias === "list_channels") {
    const qs = new URLSearchParams();
    if (args.include_expired) qs.set("include_expired","1");
    for (const k of ["source_harness","source_thread"]) if (args[k]) qs.set(k,args[k]);
    const remote = await tryRemoteCall("GET", `/api/mcp/channels?${qs}`, undefined, caller);
    if (remote) return remote;
    throw new Error("list_channels 需要本地 HTTP Hub 与云端配置");
  }
  if (alias === "list_threads") {
    const qs = new URLSearchParams();
    for (const key of ["channel", "harness", "query", "limit", "offset", "include_internal","source_harness","source_thread"]) {
      if (args[key] !== undefined) qs.set(key, String(args[key]));
    }
    const remote = await tryRemoteCall("GET", `/api/mcp/threads?${qs.toString()}`, undefined, caller);
    return remote ?? localHub.listThreads(args);
  }
  if (alias === "create_thread") {
    args=withRuntimeSource(args,"source_harness");
    const remote = await tryRemoteCall("POST", "/api/threads", args, caller);
    return remote ?? localHub.createThread(args);
  }
  if (alias === "read_thread") {
    const qs = new URLSearchParams();
    for (const key of ["harness", "limit", "before", "start", "query", "path_only"]) {
      if (args[key] !== undefined) qs.set(key, String(args[key]));
    }
    const remote = await tryRemoteCall("GET", `/api/threads/${encodeURIComponent(String(args.thread || ""))}/messages?${qs.toString()}`, undefined, caller);
    return remote ?? localHub.readThread(args);
  }
  if (alias === "send_message") {
    args=withRuntimeSource(args,"source_harness");
    const policy = deliveryPolicy(args);
    const remote = await tryRemoteCall("POST", "/api/mcp/send", { ...args, ...policy, wake_on_return: args.wake_on_return }, caller);
    return (
      remote ??
      localHub.sendMessage({
        harness: args.harness,reply_to:args.reply_to,
        thread: args.thread,
        message: args.message,
        source_harness:args.source_harness,source_thread:args.source_thread,
        ...policy,
        timeoutSec: args.timeout_sec ?? 900,
        idempotencyKey: args.idempotency_key ?? null,
      })
    );
  }
  if (alias === "get_turn_status") {
    const qs = new URLSearchParams();
    for (const k of ["harness","source_harness","source_thread"]) if (args[k]) qs.set(k,args[k]);
    const path = args.turn_id ? "/api/mcp/turns/"+encodeURIComponent(String(args.turn_id)) : "/api/mcp/turns";
    const remote = await tryRemoteCall("GET",path+(qs.size ? "?"+qs : ""),undefined,caller);
    return remote ?? routedTurnStatus(localHub,{turnId:args.turn_id || null,harness:args.harness || null},channelScope(localHub,args,caller));
  }
  if (alias === "create_handoff") {
    args=withRuntimeSource(args,"from_harness");
    const remote = await tryRemoteCall("POST", "/api/handoffs", args, caller);
    return remote ?? localHub.createHandoff(args);
  }
  throw new Error(`未知工具: ${name}`);
}

function writeJsonRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req) {
  const { id, method, params } = req;
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "initialize") {
    const clientVersion = params?.protocolVersion || DEFAULT_PROTOCOL_VERSION;
    return writeJsonRpc({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: clientVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    });
  }
  if (method === "ping") return writeJsonRpc({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return writeJsonRpc({ jsonrpc: "2.0", id, result: { tools: await toolsForCaller(params?._meta) } });
  if (method === "tools/call") {
    try {
      const result = await dispatchTool(params?.name, params?.arguments || {}, params?._meta);
      return writeJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(params?.name === "manage_network" ? result : formatMcpResult(params?.name, result, params?.arguments), null, 2) }],
          isError: false,
        },
      });
    } catch (err) {
      return writeJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ error: err.message || String(err), status:err.status }) }],
          isError: true,
        },
      });
    }
  }
  if (id !== undefined) {
    return writeJsonRpc({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

// Stdio clients can use SQLite directly, without the HTTP server's return pump.
const localReturns = offline
  ? setInterval(()=>localHub.pumpReturns().catch(e=>console.error("[mesh return]",e.message)),1000).unref() : null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    console.error("[Mesh Harness MCP] invalid JSON:", err.message);
    return;
  }
  void handleRequest(parsed).catch((err) => {
    console.error("[Mesh Harness MCP] unhandled error:", err.message);
  });
});

rl.on("close", () => {
  clearInterval(localReturns);
  localHub?.close();
});
