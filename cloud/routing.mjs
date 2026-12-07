import { deliveryPolicy } from "../core/mesh-modes.mjs";
import { getCloudHubConfig } from "./config.mjs";
import { prepareOutgoingFiles, saveIncomingAttachments, formatAttachmentsBlock } from "./attachments.mjs";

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

export function createChannelInvite({peer_account_id, channel_mode, project_key, allow_task, threads}) {
  if (typeof peer_account_id !== "string" || !peer_account_id.trim() ||
      !["chat", "task", "cowork", "handoff"].includes(channel_mode) ||
      !Array.isArray(threads) || threads.some(t => !t?.thread_id || !t.harness)) {
    throw Object.assign(new Error("重新邀请需要原联系人、模式和有效的我方绑定会话"), {status:400});
  }
  return callCloudHub("/v1/channels", {method:"POST", body:{
    peer_account_id:peer_account_id.trim(), channel_mode, project_key, allow_task:allow_task === true,
    threads:threads.map(({thread_id, harness, title}) => ({thread_id, harness, title})),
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

async function cloudMessageFiles(paths, cfg) {
  if (!paths?.length) return {};
  const items = await prepareOutgoingFiles(paths, { inlineContent: true });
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
    const files = await cloudMessageFiles(args.files, cfg);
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
