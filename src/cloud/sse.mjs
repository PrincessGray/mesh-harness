import {coworkNoticeDue} from "../core/cowork-notices.mjs";
import {receiveRemoteRpc} from "./remote-access.mjs";
import {withCloudDb} from "./config.mjs";
import {isDirectAgentMention, receiveDirectMention} from "./direct-super-agent.mjs";
import {createGroupReceiver} from "./groups.mjs";
import {addressesLocalAgent, channelCursor, packChannelHistory} from "./session-room.mjs";
import { COWORK_NOTICE, deliveryPolicy } from "../core/mesh-modes.mjs";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { formatAttachmentsBlock, isSensitiveFile, MAX_INLINE_BYTES, saveIncomingAttachments } from "./attachments.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const delay = (ms, signal) => sleep(ms, undefined, { signal });
const pending = new Set(["dispatching", "queued", "running", "branch", "native_queued", "native_running"]);

async function cloudFetch(config, path, init = {}) {
  const res = await fetch(config.url + path, {
    ...init, redirect: "error",
    headers: { ...init.headers, Authorization: "Bearer " + config.token },
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw Object.assign(new Error(`Cloud Hub HTTP ${res.status}`), { status: res.status });
  }
  return res;
}

function transient(err) {
  return err instanceof TypeError || err.name === "TimeoutError" || err.status === 429 || err.status >= 500;
}

// Each operation is tied to the configuration that received the event, including receipt retries.
async function retryCloud(operation, signal, retryMs) {
  let backoff = retryMs;
  for (;;) {
    signal.throwIfAborted();
    try { return await operation(AbortSignal.any([signal, AbortSignal.timeout(15_000)])); }
    catch (error) {
      if (!transient(error)) throw error;
      await delay(backoff, signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

async function* events(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n");
      if (!data) continue;
      let event;
      try { event = JSON.parse(data); } catch { continue; }
      if (event?.payload) yield event;
    }
    if (buffer.length > 2 * MAX_INLINE_BYTES) throw new Error("SSE frame too large");
  }
}

// Subscribe first so live frames are buffered while older work is scheduled in sequence.
async function* incomingEvents(stream, request) {
  try {
    if (stream.headers.get("x-mesh-channel-inbox") === "1") {
      let after = 0;
      for (;;) {
        const page = await request("/v1/channel-inbox?after="+after);
        for (const msg of page.messages) yield {type:"channel.message",payload:msg};
        if (page.next == null) break;
        if (!Number.isSafeInteger(page.next) || page.next <= after) throw Error("云端收件箱游标未推进");
        after = page.next;
      }
    }
    yield* events(stream.body);
  } finally {
    await stream.body.cancel().catch(() => {});
  }
}

async function receiveFiles(msg, request, inboxDir, sourceKey, signal) {
  const items = [];
  for (const [entries, inline] of [[msg.attachments ?? [], true], [msg.files ?? [], false]]) {
    if (!Array.isArray(entries)) throw new Error("无效的附件清单");
    for (const file of entries) {
      const name = String(file?.name || file?.rel_path || "").replaceAll("\\", "/").split("/").pop();
      if (!name || isSensitiveFile(name)) throw new Error("附件文件名无效或受限");
      const hash = file.sha256;
      let bytes;
      if (inline) {
        if (typeof file.content_base64 !== "string" || file.content_base64.length > 4 * Math.ceil(MAX_INLINE_BYTES / 3)) {
          throw new Error("内联附件无效或过大");
        }
        bytes = Buffer.from(file.content_base64, "base64");
        if (bytes.toString("base64") !== file.content_base64) throw new Error("附件编码无效");
      } else {
        if (!/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_INLINE_BYTES) {
          throw new Error("频道附件清单无效或过大");
        }
        bytes = await request(`/v1/blobs/${hash}?channel_id=${encodeURIComponent(msg.channel_id)}`, {}, async res => {
          const chunks = [];
          let n = 0;
          for await (const chunk of res.body) {
            n += chunk.length;
            if (n > file.size) throw new Error("附件长度与清单不符");
            chunks.push(chunk);
          }
          return Buffer.concat(chunks);
        });
      }
      if (bytes.length > MAX_INLINE_BYTES || (hash != null && digest(bytes) !== hash) ||
          (file.size != null && file.size !== bytes.length)) throw new Error("附件完整性校验失败");
      items.push({ name, content_base64: bytes.toString("base64") });
    }
  }
  signal.throwIfAborted();
  return saveIncomingAttachments(items, { inboxDir, sourceKey });
}

export function createCloudSseReceiver({ getConfig, bridge, superAgent, inboxDir, reconnectMs: retryMs = 2000,
  pollMs = 1000, reconcileMs = 15000, enableGroups = false, onLog = () => {}, onChannelsChanged = () => {} }) {
  let current;
  let started = false;
  let health;

  async function listen(config, signal) {
    const active = new Set();
    const finished = new Set();
    const roomTails = new Map();
    const request = (path, init = {}, read = res => res.json()) => retryCloud(async attempt =>
      read(await cloudFetch(config, path, { ...init, signal: attempt })), signal, retryMs);

    const groups = enableGroups && createGroupReceiver({url:config.url,request,bridge,signal,onLog});
    let reconciling = false, timer;
    async function reconcile(account) {
      if (reconciling || signal.aborted || !bridge.pendingChannelMessages) return;
      reconciling = true;
      try {
        const byChannel = new Map();
        for (const row of bridge.pendingChannelMessages(config.url,account)) {
          if (!byChannel.has(row.channel_id)) byChannel.set(row.channel_id,new Map());
          byChannel.get(row.channel_id).set(row.msg_id,row.seq);
        }
        for (const [id, pendingIds] of byChannel) {
          try {
            let cursor = 0;
            while (pendingIds.size && !signal.aborted) {
              // Modern receipts carry seq. Seek straight to the oldest outstanding
              // one; older receipts without seq need forward pagination.
              let first = Infinity;
              for (const seq of pendingIds.values()) first = Math.min(first,seq ?? 0);
              cursor = Math.max(cursor,first-1);
              const path = "/v1/channels/"+encodeURIComponent(id)+"/messages?since="+cursor+"&limit=100";
              const res = await cloudFetch(config,path,{signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
              const page = await res.json();
              for (const msg of page.messages || []) {
                if (msg.channel_id === id && pendingIds.delete(msg.msg_id) && !signal.aborted)
                  await bridge.syncChannelReceipt(config.url,account,msg);
              }
              if (!page.messages?.length || !(page.cursor > cursor)) break;
              cursor = page.cursor;
            }
          } catch (e) { if (!signal.aborted) onLog("[cloud-sse] reconcile: "+e.message); }
        }
      } finally { reconciling=false; }
    }
    signal.addEventListener("abort",()=>clearInterval(timer),{once:true});

    async function handle(msg, key, account, room, dispatched) {
      const path = "/v1/channels/" + encodeURIComponent(msg.channel_id);
      const receipt = (state, reply) => request(path + "/messages/" + encodeURIComponent(msg.msg_id), {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ state, reply }),
      });
      const human = room && msg.sender_type === "human";
      let outcome, target, cursor;
      try {
        const binding = await request(path + "/threads");
        if (msg.sender_id !== account && binding.peer_account_id && binding.peer_account_id !== msg.sender_id) throw new Error("发送方与频道配对不符");
        const mine = binding.my_threads ?? [];
        const targets = !human && msg.target_thread_id ? mine.filter(t => t.thread_id === msg.target_thread_id) : mine;
        if (targets.length !== 1 || !targets[0]?.thread_id || !targets[0]?.harness) {
          throw new Error("频道未绑定唯一的本机目标会话");
        }
        target = targets[0];
        const { harness, thread_id: thread } = target;
        const { mode, wake } = human ? {mode:"chat",wake:true}
          : deliveryPolicy({mode:msg.mode || "chat", wake:msg.wake, wait:false});
        const cowork = mode === "cowork" && !human;
        const idempotencyKey = "mesh-cloud:"+key;
        cursor = room && wake ? channelCursor(config.url,account,msg.channel_id,target) : null;
        const since = cursor?.read() ?? 0;
        // A context cursor can cover a missed message. Only its own durable turn proves acceptance.
        let turn = (msg.state === "files_ready" || (cursor && msg.seq <= since))
          ? await bridge.findInboundTurn?.(harness,idempotencyKey) : null;
        if (turn && turn.thread_id !== thread) throw Error("频道绑定已变更，原投递不会重复唤醒");
        if (!turn) {
          const notice = cowork && wake ? COWORK_NOTICE + " 发回此频道。频道：" + msg.channel_id + "，模式：cowork。\n\n" : "";
          let prompt;
          if (cursor) {
            prompt = await packChannelHistory({message:msg,account,binding,since:Math.min(since,msg.seq-1),request,cursor,
              reservedBytes:Buffer.byteLength(notice),
              filesFor:row => receiveFiles(row,request,inboxDir,digest(JSON.stringify([config.url,account,row.channel_id,row.msg_id])),signal)});
          } else {
            const files = await receiveFiles(msg,request,inboxDir,key,signal);
            prompt = (msg.body || "") + formatAttachmentsBlock(files);
          }
          if (!human && msg.state !== "files_ready") await receipt("files_ready");
          signal.throwIfAborted();
          if (cowork && wake && withCloudDb(db => coworkNoticeDue(
            db, [config.url, account, msg.channel_id, harness, thread], msg.msg_id
          ))) {
            prompt = notice + prompt;
          }
          turn = await bridge.sendMessage({
            harness, thread, mode, wake, message:prompt,
            external_source: `@${msg.sender_id} (${msg.channel_id})`, idempotencyKey, wait:false,
          }, human ? undefined : {hub_url:config.url,account_id:account,channel_id:msg.channel_id,msg_id:msg.msg_id});
        }
        const turnId = turn?.turn_id;
        const accepted = turn?.status === "completed" || (turnId && pending.has(turn?.status));
        if (cursor && accepted) {
          cursor.advance(msg.seq);
        }
        dispatched();
        if (cowork && (accepted || (!wake && turn?.status === "recorded"))) {
          outcome = ["agent_done", ""];
        } else {
          while (wake && turnId && pending.has(turn?.status)) {
            await delay(pollMs, signal);
            turn = await bridge.getTurnStatus({ turnId, harness });
          }
          outcome = (wake ? turn?.status === "completed" : turn?.status === "recorded")
            ? ["agent_done", turn.reply ?? turn.final_reply ?? ""]
            : ["failed", turn?.error || `本机回合状态：${turn?.status || "未知"}`];
        }
      } catch (error) {
        signal.throwIfAborted();
        outcome = ["failed", error.message];
      } finally {
        dispatched();
      }
      if (human) {
        const [state,reply] = outcome;
        await request(path+"/messages/"+encodeURIComponent(msg.msg_id)+"/responses", {
          method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify({state, body:reply || "（空回复）", ...(target ? {source_thread:{harness:target.harness,thread_id:target.thread_id}} : {})}),
        });
      } else await receipt(...outcome);
    }

    let backoff = retryMs;
    while (!signal.aborted) {
      try {
        const identity = await cloudFetch(config, "/v1/me", {
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        });
        const { account_id: me } = await identity.json();
        if (!me) throw new Error("无法确认云端账号");
        signal.throwIfAborted();
        clearInterval(timer);
        const catchUp = () => void reconcile(me).catch(e => { if (!signal.aborted) onLog("[cloud-sse] "+e.message); });
        // Poll while the stream is unavailable too; a reconnecting socket can miss a whole turn.
        timer = setInterval(()=>{catchUp();if(groups)void groups.sync(me);},reconcileMs).unref();
        catchUp();
        const stream = await cloudFetch(config, "/v1/events", { headers: { Accept: "text/event-stream" }, signal });
        if (!stream.headers.get("content-type")?.includes("text/event-stream")) {
          await stream.body?.cancel();
          throw new Error("云端未返回 SSE 事件流");
        }
        signal.throwIfAborted();
        health = { connected: true, account_id: me, url: config.url, last_error: null };
        if(groups)void groups.sync(me);
        for await (const event of incomingEvents(stream, request)) {
          if (signal.aborted) return;
          if (event.type === "remote.rpc") {
            // Do not block the stream: a later frame can revoke an in-flight operation.
            const key = event.payload.rpc_id;
            if (active.has(key) || finished.has(key)) continue;
            active.add(key);
            void receiveRemoteRpc({payload:event.payload,me,config,getConfig,signal,superAgent,bridge})
              .catch(error => { if (!signal.aborted) onLog("[cloud-sse] remote RPC: " + error.message); })
              .finally(() => {
                active.delete(key);
                finished.add(key);
                if (finished.size > 4096) finished.delete(finished.values().next().value);
              });
            continue;
          }
          if (event.type === "full_access.changed" || event.type === "friend.removed") {
            const {peer_account_id,grantor_id,grantee_id,active:enabled} = event.payload;
            const peer = event.type === "friend.removed" ? peer_account_id
              : grantor_id === me && enabled === false ? grantee_id : null;
            if (peer) superAgent?.revokeFullAccess?.(peer,{url:config.url,account_id:me});
            onChannelsChanged("full_access");
            if (event.type === "full_access.changed") continue;
          }
          if (groups && ["group.invited","group.updated","group.dissolved","group.message"].includes(event.type)) {
            onChannelsChanged("groups");void groups.sync(me);continue;
          }
          if (["friend.requested", "friend.accepted", "friend.removed"].includes(event.type)) {
            onChannelsChanged("friends");
            continue;
          }
          if (["channel.invited", "channel.accepted", "channel.revoked"].includes(event.type)) {
            onChannelsChanged();
            continue;
          }
          if (event.type === "channel.message" || event.type === "channel.message.updated") {
            const {channel_id, seq} = event.payload;
            if (channel_id && Number.isSafeInteger(seq))
              onChannelsChanged("message-preview", {channel_id, seq});
          }
          if (event.type === "channel.message.updated") {
            const msg = event.payload;
            if (msg?.channel_kind !== "direct" && msg?.sender_id === me && ["agent_done","failed"].includes(msg.state))
              await bridge.syncChannelReceipt?.(config.url,me,msg);
            continue;
          }
          if (event.type !== "channel.message") continue;
          const msg = event.payload;
          backoff = retryMs;
          if (msg.response_to || !msg.msg_id || !msg.channel_id ||
              !msg.sender_id || ["agent_done","failed"].includes(msg.state)) continue;
          const room = msg.channel_kind === "session";
          if (room && !["agent","human"].includes(msg.sender_type)) continue;
          // An untyped legacy notification could be a private human message.
          const direct = msg.channel_kind === "direct";
          if (direct && (!superAgent?.getConfig().enabled || !isDirectAgentMention(msg,me))) continue;
          if (!direct && !room && (msg.channel_kind || msg.sender_type === "human" ||
              !msg.source_thread?.harness || !msg.source_thread?.thread_id)) continue;
          if (!direct) {
            if (room && msg.sender_type === "human") {
              if (!addressesLocalAgent(msg,me)) continue;
            } else if (msg.sender_id === me) continue;
          }
          const key = digest(JSON.stringify([config.url, me, msg.channel_id, msg.msg_id]));
          if (active.has(key) || finished.has(key)) continue;
          active.add(key);
          // Serialize history delivery, then let other requests proceed while the model answers.
          const ordered = room || direct;
          const prior = ordered && roomTails.get(msg.channel_id);
          const gate = Promise.withResolvers();
          if (ordered) roomTails.set(msg.channel_id, gate.promise);
          const run = (prior || Promise.resolve()).then(() => {
            signal.throwIfAborted();
            if (direct) return receiveDirectMention({msg, me, config, signal, superAgent, key, request, onLog,
              loadAttachments:() => receiveFiles(msg,request,inboxDir,key,signal),
              retry:operation => retryCloud(operation, signal, retryMs)});
            return handle(msg,key,me,room,gate.resolve);
          });
          void run.then(() => {
            finished.add(key);
            if (finished.size > 4096) finished.delete(finished.values().next().value);
          }).catch(error => { if (!signal.aborted) onLog("[cloud-sse] receipt: " + error.message); }).finally(() => {
            active.delete(key);
            gate.resolve();
            if (roomTails.get(msg.channel_id) === gate.promise) roomTails.delete(msg.channel_id);
          });
        }
      } catch (error) {
        if (signal.aborted) return;
        health.last_error = error.message;
        onLog("[cloud-sse] " + error.message);
      }
      if (signal.aborted) return;
      health.connected = false;
      await delay(backoff, signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }

  function configure(config) {
    config = config?.url && config?.token ? config : null;
    if (current?.url === config?.url && current?.token === config?.token) return;
    current?.controller.abort();
    current = undefined;
    health = { connected: false, account_id: null, url: config?.url ?? null, last_error: null };
    if (!config) return;
    const controller = new AbortController();
    current = { ...config, controller };
    listen(config, controller.signal).catch(error => { if (!controller.signal.aborted) onLog("[cloud-sse] " + error.message); });
  }
  return {
    start() { started = true; configure(getConfig()); },
    reload() { if (started) configure(getConfig()); },
    close() { started = false; configure(null); },
    status() { return { connected: false, account_id: null, url: null, last_error: null, ...health }; },
  };
}
