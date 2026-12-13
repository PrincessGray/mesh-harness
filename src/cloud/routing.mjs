import { remoteHost } from "../mesh-tool-definitions.mjs";
import { normalizeHarness } from "../core/router.mjs";
import { deliveryPolicy } from "../core/mesh-modes.mjs";
import { getCloudHubConfig } from "./config.mjs";
import { prepareOutgoingFiles, prepareBrowserFiles, saveIncomingAttachments, formatAttachmentsBlock, MAX_INLINE_BYTES } from "./attachments.mjs";

export async function callCloudHub(pathname, { method = "GET", body = null, signal, timeoutMs = 15_000 } = {}, cfg = getCloudHubConfig()) {
  if (!cfg) throw new Error("未配置云端协作服务（请设置 LIGHTNING_HUB_URL 与 LIGHTNING_HUB_TOKEN）");
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  requestSignal.throwIfAborted();
  const res = await fetch(`${cfg.url}${pathname}`, {
    method, redirect: "error",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      ...(body ? { "Content-Type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json" } : {}),
    },
    body: Buffer.isBuffer(body) ? body : body ? JSON.stringify(body) : undefined,
    signal: requestSignal,
  });
  const data = await res.json().catch(() => ({}));
  requestSignal.throwIfAborted();
  if (!res.ok) throw Object.assign(new Error(data.error || `Cloud Hub HTTP ${res.status}`), { status: res.status });
  return data;
}

export async function hubCapabilities(cfg = getCloudHubConfig(), signal) {
  const capabilities = {friends:false, direct_super_agent:false, instant_direct:false, full_access:false};
  if (!cfg) return capabilities;
  try {
    const data = await callCloudHub("/v1/capabilities", {signal}, cfg);
    for (const key of Object.keys(capabilities)) capabilities[key] = data[key] === true;
    return capabilities;
  } catch (error) {
    if (error.status === 404) return capabilities;
    throw error;
  }
}

export async function listFriends(cfg = getCloudHubConfig(), signal) {
  const unsupported = {friends:[], incoming:[], outgoing:[], supported:false};
  if (!(await hubCapabilities(cfg,signal)).friends) return unsupported;
  try {
    const result = await callCloudHub("/v1/friends", {signal}, cfg);
    return {...result, supported:true};
  } catch (error) {
    if (error.status === 404) return unsupported;
    throw error;
  }
}

export async function listFullAccess(cfg = getCloudHubConfig(), signal) {
  const unsupported = {granted_to:[],granted_by:[],supported:false};
  if (!(await hubCapabilities(cfg,signal)).full_access) return unsupported;
  try {
    const result = await callCloudHub("/v1/full-access",{signal},cfg);
    return {...result,supported:true};
  } catch (error) {
    if (error.status === 404) return unsupported;
    throw error;
  }
}

export function changeFullAccess(peer, {method,ttl_sec,received = false,signal}, cfg) {
  const path = "/v1/full-access/" + encodeURIComponent(remoteHost({host:peer}));
  return callCloudHub(path + (received ? "?direction=received" : ""), {
    method, signal, body:method === "PUT" ? {ttl_sec} : null,
  },cfg);
}

const remoteFields = {
  list_threads:["harness","query","limit","offset","directory"],
  read_thread:["harness","thread","limit","before","start","query"],
  send_message:["harness","thread","message","mode","wait","wake","timeout_sec"],
  create_thread:["harness","message","cwd","title","model","wait","timeout_sec"],
  get_turn_status:["turn_id"],
};

export function remoteParams(op, args = {}) {
  if (!Object.hasOwn(remoteFields,op)) throw Object.assign(Error("不支持的远程操作"),{status:400});
  if ([args.files,args.attachments].some(v => v != null && !(Array.isArray(v) && !v.length)))
    throw forbidden("远程操作仅支持文本，不能读取主机文件");
  if (args.path_only || args.reply_to) throw Object.assign(Error("远程主机不支持 path_only 或 reply_to"),{status:400});
  const key = op === "get_turn_status" ? "turn_id" : ["read_thread","send_message"].includes(op) ? "thread" : null;
  if (key && (typeof args[key] !== "string" || !args[key].trim() || [".",".."].includes(args[key]))) {
    throw Object.assign(Error("远程主机需要有效的 " + key),{status:400});
  }
  // Never forward the caller's local session credentials, paths or routing options.
  return Object.fromEntries(remoteFields[op].filter(k => args[k] !== undefined).map(k => [k,args[k]]));
}

export async function callRemoteHost(peer, op, args = {}, cfg = getCloudHubConfig()) {
  remoteHost({host:peer});
  const params = remoteParams(op,args);
  const timeout_ms = params.wait || (op === "send_message" && params.mode === "chat") ? 90_000 : 30_000;
  const {result} = await callCloudHub("/v1/remote/" + encodeURIComponent(peer) + "/rpc",{
    method:"POST",body:{op,params,timeout_ms},timeoutMs:timeout_ms + 5000,
  },cfg);
  if (op !== "list_threads") return result;
  return {...result,threads:result.threads.map(row => ({...row,host:peer,channel:"host:" + peer,remote:true}))};
}

export function peerAutoConnect(config, directory, peer) {
  if (Object.hasOwn(config.autoAcceptPeers ?? {}, peer)) return config.autoAcceptPeers[peer] === true;
  return directory?.friends?.some(f => f.peer_account_id === peer && f.status === "accepted") === true;
}

export function friendAction(operation, peer, note, cfg = getCloudHubConfig()) {
  if (typeof peer !== "string" || !peer.trim()) throw Object.assign(Error("请指定联系人账号"), {status:400});
  const path = "/v1/friends/" + encodeURIComponent(peer.trim());
  switch (operation) {
    case "request": return callCloudHub("/v1/friends/request", {method:"POST", body:{peer_account_id:peer.trim(), note}}, cfg);
    case "accept": case "reject": return callCloudHub(path + "/" + operation, {method:"POST"}, cfg);
    case "remove": return callCloudHub(path, {method:"DELETE"}, cfg);
    default: throw Object.assign(Error("未知的好友操作"), {status:400});
  }
}

// Reserved for the dedicated Super Agent and its SSE reply path. Never takes a working thread grant.
export async function postDirectAgentMessage(channelId, {body, response_to, relay_hop = 0, response_failed = false}, cfg = getCloudHubConfig(), signal) {
  if (!Number.isInteger(relay_hop) || relay_hop < 0 || relay_hop > 2)
    throw Object.assign(Error("直连 Agent 接力只允许 0 到 2 跳"), {status:403});
  if (!(await hubCapabilities(cfg,signal)).direct_super_agent)
    throw Object.assign(Error("云端 Hub 尚不支持直连 Super Agent"), {status:409});
  const path = "/v1/channels/" + encodeURIComponent(channelId);
  const channel = await callCloudHub(path, {signal}, cfg);
  if (channel.channel_kind !== "direct") throw Object.assign(Error("Super Agent 协商消息需要直接连接"), {status:403});
  return callCloudHub(path + "/messages", {signal, method:"POST", body:{
    sender_type:"agent", mode:"chat", body, relay_hop, response_to, ...(response_failed && {state:"failed"}),
  }}, cfg);
}

export function listChannels(includeExpired = false, cfg = getCloudHubConfig()) {
  return callCloudHub(includeExpired ? "/v1/channels?include_expired=1" : "/v1/channels", {}, cfg);
}

export async function channelBindings(id, cfg = getCloudHubConfig()) {
  const path = "/v1/channels/" + encodeURIComponent(id);
  try {
    return await callCloudHub(path + "/bindings", {}, cfg);
  } catch (err) {
    if (err.status !== 404) throw err;
    // Older Hubs expose both bindings while the channel is active.
    return callCloudHub(path + "/threads", {}, cfg);
  }
}

function grantList(threads) {
  if (!Array.isArray(threads)) throw Error("请选择有效的我方会话");
  return threads.map(t => {
    if (typeof t?.thread_id !== "string" || !t.thread_id.trim() ||
        typeof t.harness !== "string" || !t.harness.trim()) throw Error("请选择有效的我方会话");
    return {thread_id:t.thread_id, harness:t.harness, title:t.title};
  });
}

export function setChannelThreads(id, threads) {
  return callCloudHub("/v1/channels/" + encodeURIComponent(id) + "/threads", {
    method:"PUT", body:{threads:grantList(threads)}
  });
}

export async function createChannelInvite({peer_account_id, channel_kind, channel_mode = "chat", project_key, allow_task, threads = [], ttl_sec, note}, cfg = getCloudHubConfig(), signal) {
  if (peer_account_id != null && typeof peer_account_id !== "string") throw Error("无效的对方账号");
  if (!["chat","task","cowork","handoff"].includes(channel_mode)) throw Error("无效的频道模式");
  if (ttl_sec !== undefined && (!Number.isSafeInteger(ttl_sec) || ttl_sec < 0)) throw Error("无效的频道有效期");
  if (allow_task !== undefined && typeof allow_task !== "boolean") throw Error("无效的任务授权");
  const peer = peer_account_id?.trim();
  if (channel_kind !== undefined && !["direct","session"].includes(channel_kind)) throw Error("无效的频道类型");
  // Older Hubs silently ignore channel_kind on creation and create a session invite.
  if (channel_kind === "direct") {
    const capabilities = await callCloudHub("/health",{signal},cfg);
    if (!capabilities.channel_kinds?.includes("direct")) throw Error("云端 Hub 尚不支持独立直接连接，请先升级");
  }
  const result = await callCloudHub("/v1/channels", {method:"POST", signal, body:{
    channel_kind,
    ...(peer ? {peer_account_id:peer} : {generate_invite_token:true}),
    channel_mode, project_key, allow_task:allow_task ?? ["task","cowork"].includes(channel_mode),
    threads:grantList(threads), ttl_seconds:ttl_sec, note,
  }},cfg);
  if (channel_kind === "direct" && result.channel_kind !== "direct") throw Error("云端 Hub 尚不支持独立直接连接，请先升级");
  return result;
}

export async function cloudIdentity(config = getCloudHubConfig()) {
  if (!config) return null;
  const result = await callCloudHub("/v1/me", {}, config);
  if (!result.account_id) throw new Error("云端未返回账号名称");
  return String(result.account_id);
}

export function channelMessages(id, since, limit) {
  const params = new URLSearchParams({since, limit});
  return callCloudHub("/v1/channels/" + encodeURIComponent(id) + "/messages?" + params);
}

// The Hub authorizes the requesting account against this particular channel.
export async function channelFile(channelId, sha256, cfg = getCloudHubConfig()) {
  if (!cfg) throw Error("请先登录云端账号");
  const url = cfg.url + "/v1/blobs/" + sha256 + "?channel_id=" + encodeURIComponent(channelId);
  const response = await fetch(url, {headers:{Authorization:"Bearer " + cfg.token}, redirect:"error", signal:AbortSignal.timeout(30_000)});
  if (!response.ok) {
    const info = await response.json().catch(()=>({}));
    throw Object.assign(Error(info.error || "附件下载失败"), {status:response.status});
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_INLINE_BYTES) throw Object.assign(Error("附件超过 20 MB"),{status:413});
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}

function listChannelThreads(channel, cfg = getCloudHubConfig()) {
  return callCloudHub(`/v1/channels/${encodeURIComponent(channel)}/threads`, {}, cfg);
}

const identityHint = "请使用当前会话的原生身份或会话凭据；共享 MCP 宿主请同时提供 source_harness 与 source_thread";
const forbidden = message => Object.assign(new Error(message), {status:403});

// A trusted shared host can nominate a session per call. A native identity or
// a session credential pins the principal and always takes precedence.
export function channelScope(bridge, args, caller, {allowDeclaredSource = false} = {}) {
  let resolving;
  async function resolve() {
    const identity = caller ?? (allowDeclaredSource ? args : null);
    if (!identity?.source_harness || !identity.source_thread) return null;
    const source = await bridge.resolveEndpoint(identity.source_harness, identity.source_thread);
    if (!source?.harness || !source.thread) return null;
    if (caller && ((args.source_thread && args.source_thread !== caller.source_thread) ||
        (args.source_harness && args.source_harness !== caller.source_harness))) {
      const declared = await bridge.resolveEndpoint(args.source_harness || source.harness, args.source_thread || source.thread);
      if (declared.thread !== source.thread || declared.harness !== source.harness) return null;
    }
    return {harness:source.harness, thread_id:source.thread};
  }
  return () => resolving ??= resolve().catch(() => null);
}
const isSession = row => (row.channel_kind ?? "session") === "session";
function matchGrant(my_threads, source) {
  if (!source) return false;
  return my_threads?.find(t => {
    if (t.thread_id !== source.thread_id) return false;
    try { return normalizeHarness(t.harness) === source.harness; } catch { return false; }
  });
}
export async function listAgentChannels(scope, includeExpired = false, cfg = getCloudHubConfig()) {
  const source = await scope();
  if (!source) return {channels:[], hint:identityHint};
  const data = await listChannels(includeExpired, cfg);
  const sessions = data.channels.filter(isSession);
  const allowed = await Promise.all(sessions.map(async c => matchGrant((await channelBindings(c.channel_id,cfg)).my_threads,source)));
  return {channels:sessions.filter((_, i) => allowed[i])};
}
async function authorizeChannel(id, scope, cfg, active = false) {
  const data = await callCloudHub("/v1/channels/" + encodeURIComponent(id), {}, cfg);
  if (data.channel_kind === "direct") throw forbidden("直接连接仅限人↔人使用，不向 Agent 开放");
  const source = await scope();
  const bindings = source && isSession(data) && (active ? await listChannelThreads(id,cfg) : await channelBindings(id,cfg));
  const grant = bindings && matchGrant(bindings.my_threads,source);
  if (!grant)
    throw forbidden(`当前会话未绑定到频道 ${id}，无权向该频道发送消息` + (source ? "" : "；" + identityHint));
  return {source:{harness:grant.harness, thread_id:grant.thread_id}, peers:bindings.threads || []};
}

export async function listRoutedThreads(bridge, channel, options, scope, includeHosts = true) {
  const cfg = getCloudHubConfig();
  const name = String(channel || "").trim();
  if (name.startsWith("host:")) {
    if (!includeHosts) throw forbidden("远程主机操作需要本机凭据");
    return callRemoteHost(remoteHost({channel:name}),"list_threads",options,cfg);
  }
  if (name && name !== "self") {
    if (scope) await authorizeChannel(name,scope,cfg);
    return listChannelThreads(name,cfg);
  }
  const local = await bridge.listThreads(options);
  if (name === "self") return local;
  const [remote,access] = await Promise.all([
    fetchAllRemoteAuthorizedThreads(scope,cfg),includeHosts ? listFullAccess(cfg).catch(() => null) : null,
  ]);
  const hosts = access?.granted_by?.map(({peer_account_id,online,expires_at}) =>
    ({peer_account_id,channel:"host:" + peer_account_id,online,expires_at}));
  return {...local,...(remote.length && {remote_threads:remote}),...(hosts?.length && {remote_hosts:hosts})};
}

async function fetchAllRemoteAuthorizedThreads(scope, cfg) {
  if (!cfg) return [];
  try {
    const chRes = scope ? await listAgentChannels(scope,false,cfg) : await listChannels(false,cfg);
    const active = (chRes.channels || []).filter((c) => c.status === "active" && isSession(c));
    const results = await Promise.all(
      active.map(async (ch) => {
        try {
          const tRes = await listChannelThreads(ch.channel_id,cfg);
          return (tRes.threads || []).map((t) => ({
            ...t,
            channel_id: ch.channel_id,
            channel_mode: ch.channel_mode,
            peer_account_id: ch.peer_account_id,
            remote: true,
          }));
        } catch {
          return [];
        }
      })
    );
    return results.flat();
  } catch {
    return [];
  }
}

async function cloudMessageFiles(paths, attachments, cfg) {
  const browserFiles = prepareBrowserFiles(attachments ?? []);
  const items = [...await prepareOutgoingFiles(paths, {inlineContent:true}), ...browserFiles];
  if (!items.length) return {};
  let checked;
  try {
    checked = await callCloudHub("/v1/sync/check", { method: "POST", body: { hashes: items.map(f => f.sha256) } }, cfg);
  } catch (error) {
    // Older hubs use inline attachments and have no blob endpoint.
    if (![404, 405].includes(error.status)) throw error;
    return { attachments: items.map(({ name, size, sha256, content_base64 }) => ({ name, size, sha256, content_base64 })) };
  }
  if (!Array.isArray(checked.missing)) throw new Error("无效的云端附件同步回执");
  const missing = new Set(checked.missing);
  for (const file of items) {
    if (missing.delete(file.sha256)) {
      await callCloudHub("/v1/blobs/" + file.sha256, { method: "PUT", body: Buffer.from(file.content_base64, "base64") }, cfg);
    }
  }
  return { files: items.map(({ name, sha256, size }) => ({ rel_path: name, sha256, size })) };
}

export async function routedTurnStatus(bridge, options, scope) {
  const result = bridge.getTurnStatus(options);
  if (!scope || !bridge.cloudContext) return result;
  const rows = result.turns || [result];
  const contexts = rows.map(turn => bridge.cloudContext(turn));
  if (!contexts.some(Boolean)) return result;
  const caller = await scope();
  const visible = rows.filter((_,i) => !contexts[i] || (caller?.harness === contexts[i].owner.harness &&
    caller?.thread_id === contexts[i].owner.thread));
  if (result.turns) return {...result,turns:visible};
  if (!visible.length) throw forbidden("当前会话无权查看该跨账号轮次");
  return result;
}

export async function routeMessage(args, sendLocal, scope, bridge) {
  const cfg = getCloudHubConfig();
  const threadRef = String(args.thread || "").trim();
  const sendRemote = async (channelId, targetThreadId, continuation) => {
    const { mode, wake } = deliveryPolicy({ ...args, mode: args.mode || "chat" });
    const grant = scope ? await authorizeChannel(channelId,scope,cfg,true) : null;
    const source = grant?.source;
    if (!targetThreadId && grant?.peers.length === 1) targetThreadId = grant.peers[0].thread_id ?? null;
    const account = source && await cloudIdentity(cfg);
    if (continuation && (continuation.hub_url !== cfg.url || continuation.account_id !== account))
      throw forbidden("当前云端账号与原投递不一致");
    const files = await cloudMessageFiles(args.files, args.attachments, cfg);
    const post = () => callCloudHub(`/v1/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      body: {
        mode, wake,
        ...(source ? {source_thread:source} : {}),
        target_thread_id: targetThreadId,
        body: args.message,
        ...files,
      },
    }, cfg);
    if (!source) return post(); // Human dashboard chats have no originating Agent turn.
    return bridge.sendChannelTurn({hub:cfg.url,account,source,channelId,targetThreadId,
      request:{...args,mode},post,fingerprint:[...(files.files || []).map(f=>[f.rel_path,f.sha256]),
        ...(files.attachments || []).map(f=>[f.name,f.sha256])]});
  };
  if (args.reply_to && bridge?.cloudContext) {
    const prior = bridge.getTurnStatus({turnId:args.reply_to});
    const context = bridge.cloudContext(prior);
    if (context) {
      const caller = await scope?.();
      if (!caller || caller.harness !== context.owner.harness || caller.thread_id !== context.owner.thread)
        throw forbidden("仅原本机会话可续聊该跨账号轮次");
      if (threadRef && threadRef !== context.channel_id && threadRef !== context.target_thread_id)
        throw Error("指定目标与原跨账号频道不符");
      return sendRemote(context.channel_id,context.target_thread_id ?? null,context);
    }
    if (/^ch_/.test(threadRef)) throw Error("指定频道与原本机轮次不符");
  }
  if (/^ch_[a-zA-Z0-9_-]+$/.test(threadRef)) {
    return sendRemote(threadRef, null);
  }
  try {
    let message = args.message;
    if (args.files?.length) {
      const localFiles = await prepareOutgoingFiles(args.files, { inlineContent: false });
      message = `${message}${formatAttachmentsBlock(localFiles)}`;
    } else if (args.external_source && Array.isArray(args.attachments) && args.attachments.length) {
      const saved = await saveIncomingAttachments(args.attachments, { sourceKey: args.external_source });
      message = `${message}${formatAttachmentsBlock(saved)}`;
    }
    return await sendLocal(message);
  } catch (err) {
    if (!threadRef || !getCloudHubConfig() || (err?.code !== "THREAD_UNAVAILABLE" && !/找不到该活跃会话|需要来源/.test(err?.message || ""))) {
      throw err;
    }
    const remote = await fetchAllRemoteAuthorizedThreads(scope,cfg);
    const hits = remote.filter((t) => t.channel_id === threadRef || t.thread_id === threadRef || t.title === threadRef || t.label === threadRef);
    if (hits.length === 1) {
      return sendRemote(hits[0].channel_id, hits[0].thread_id || null);
    }
    if (hits.length > 1) {
      throw new Error(`远端授权会话重名，请直接使用频道 ID：${hits.map((h) => h.channel_id).join(" / ")}`);
    }
    throw err;
  }
}

function acceptOptions({my_thread, allow_task}) {
  const body = {};
  if (allow_task !== undefined) {
    if (typeof allow_task !== "boolean") throw Error("无效的任务授权");
    body.allow_task = allow_task;
  }
  if (my_thread != null) {
    body.threads = grantList([my_thread]);
  }
  return body;
}
export const acceptChannel = (id, input) => callCloudHub("/v1/channels/" + encodeURIComponent(id) + "/accept",
  {method:"POST", body:acceptOptions(input)});
export const reactivateChannel = (id, {note} = {}) => callCloudHub("/v1/channels/" + encodeURIComponent(id) + "/reactivate",
  {method:"POST", body:{note}});
export const revokeChannel = id => callCloudHub("/v1/channels/" + encodeURIComponent(id) + "/revoke",{method:"POST"});
export function joinChannel(input) {
  if (typeof input.invite_token !== "string" || !input.invite_token.trim()) throw Error("请输入邀请码");
  const cfg = getCloudHubConfig();
  if (!cfg) throw Error("请先在设置中登录邀请码所属的 Hub");
  if (input.hub_url && String(input.hub_url).replace(/\/+$/,"") !== cfg.url.replace(/\/+$/,""))
    throw Error("邀请码的 Hub 与当前账号不同，请先切换账号");
  return callCloudHub("/v1/channels/join",{method:"POST",body:{...acceptOptions(input), invite_token:input.invite_token.trim()}},cfg);
}
