import { deliveryPolicy } from "../core/mesh-modes.mjs";
import { getCloudHubConfig } from "./config.mjs";
import { prepareOutgoingFiles, prepareBrowserFiles, saveIncomingAttachments, formatAttachmentsBlock } from "./attachments.mjs";

async function callCloudHub(pathname, { method = "GET", body = null } = {}, cfg = getCloudHubConfig()) {
  if (!cfg) throw new Error("未配置云端协作服务（请设置 LIGHTNING_HUB_URL 与 LIGHTNING_HUB_TOKEN）");
  const res = await fetch(`${cfg.url}${pathname}`, {
    method, redirect: "error",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      ...(body ? { "Content-Type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json" } : {}),
    },
    body: Buffer.isBuffer(body) ? body : body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Cloud Hub HTTP ${res.status}`), { status: res.status });
  return data;
}

export function listChannels(includeExpired = false) {
  return callCloudHub(includeExpired ? "/v1/channels?include_expired=1" : "/v1/channels");
}

export async function channelBindings(id) {
  const path = "/v1/channels/" + encodeURIComponent(id);
  try {
    return await callCloudHub(path + "/bindings");
  } catch (err) {
    if (err.status !== 404) throw err;
    // Older Hubs expose both bindings while the channel is active.
    return callCloudHub(path + "/threads");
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

export function createChannelInvite({peer_account_id, channel_mode = "chat", project_key, allow_task, threads = [], ttl_sec, note}) {
  if (peer_account_id != null && typeof peer_account_id !== "string") throw Error("无效的对方账号");
  if (!["chat","task","cowork","handoff"].includes(channel_mode)) throw Error("无效的频道模式");
  if (ttl_sec !== undefined && (!Number.isSafeInteger(ttl_sec) || ttl_sec < 0)) throw Error("无效的频道有效期");
  if (allow_task !== undefined && typeof allow_task !== "boolean") throw Error("无效的任务授权");
  const peer = peer_account_id?.trim();
  return callCloudHub("/v1/channels", {method:"POST", body:{
    ...(peer ? {peer_account_id:peer} : {generate_invite_token:true}),
    channel_mode, project_key, allow_task:allow_task ?? ["task","cowork"].includes(channel_mode),
    threads:grantList(threads), ttl_seconds:ttl_sec, note,
  }});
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

function listChannelThreads(channel) {
  return callCloudHub(`/v1/channels/${encodeURIComponent(channel)}/threads`);
}

export async function listRoutedThreads(bridge, channel, options) {
  const name = String(channel || "").trim();
  if (name && name !== "self") return listChannelThreads(name);
  const local = await bridge.listThreads(options);
  if (name === "self") return local;
  const remote = await fetchAllRemoteAuthorizedThreads();
  return remote.length ? { ...local, remote_threads: remote } : local;
}

async function fetchAllRemoteAuthorizedThreads() {
  if (!getCloudHubConfig()) return [];
  try {
    const chRes = await listChannels();
    const active = (chRes.channels || []).filter((c) => c.status === "active");
    const results = await Promise.all(
      active.map(async (ch) => {
        try {
          const tRes = await listChannelThreads(ch.channel_id);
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

export async function routeMessage(args, sendLocal) {
  const threadRef = String(args.thread || "").trim();
  const sendRemote = async (channelId, targetThreadId) => {
    const { mode, wake } = deliveryPolicy({ ...args, mode: args.mode || "chat" });
    const cfg = getCloudHubConfig();
    const files = await cloudMessageFiles(args.files, args.attachments, cfg);
    return callCloudHub(`/v1/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      body: {
        mode, wake,
        target_thread_id: targetThreadId,
        body: args.message,
        ...files,
      },
    }, cfg);
  };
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
    const remote = await fetchAllRemoteAuthorizedThreads();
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
