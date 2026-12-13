import { remoteHost } from "../mesh-tool-definitions.mjs";

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const MAX_TITLE_LENGTH = 80;
const titleKey = value => String(value ?? "").replace(/\s+/g, " ").trim();
const clipTitle = value => {
  const chars = Array.from(value);
  return chars.length > MAX_TITLE_LENGTH ? chars.slice(0, MAX_TITLE_LENGTH).join("").trimEnd() + "…" : value;
};

// Count before search or pagination so a duplicate on another page still needs disambiguation.
export function activeDirectory(rows) {
  const active = rows.filter(row => !row.archived);
  const counts = new Map();
  for (const row of active) {
    const title = clipTitle(titleKey(row.title));
    counts.set(title, (counts.get(title) || 0) + 1);
  }
  return active.map(row => {
    const rawTitle = titleKey(row.title);
    const title = clipTitle(rawTitle);
    const truncated = title !== rawTitle;
    const needsId = !title || truncated || uuid.test(title) || counts.get(title) > 1;
    return {...row, title, raw_title: rawTitle, needs_id:needsId,
      label:needsId ? (title ? title+" · "+row.thread_id : "未命名会话 · "+row.thread_id) : title};
  });
}

export function resolveActive(rows, reference) {
  const value = titleKey(reference);
  if (!value) throw Error("请填写会话标题");
  if (uuid.test(value)) {
    const found = rows.find(row => row.thread_id.toLowerCase() === value.toLowerCase());
    if (found) return found;
  } else {
    const exact = rows.filter(row => row.title === value || row.raw_title === value);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) throw Error("活跃会话重名，请选择 UUID："+exact.map(row=>row.label).join("；"));
  }
  const error = Error("找不到该活跃会话。请刷新目录核对完整标题，或使用已知的活跃会话 UUID。");
  error.code = "THREAD_UNAVAILABLE";
  throw error;
}

export function routeHeader({from}) {
  return "来源："+from.harness+" / "+from.label;
}

export function forDisplay(value,{pathOnly=false}={}) {
  if (Array.isArray(value)) return value.map(item=>forDisplay(item,{pathOnly}));
  if (!value || typeof value !== "object") return value;
  const out = {...value};
  if (out.thread_id && !out.remote && !out.needs_id && !(out.status === "created" && out.native_turn_id)) delete out.thread_id;
  if (out.source?.thread) {
    out.source = {harness:out.source.harness,title:out.route?.from?.label || out.source.title || "历史来源"};
  }
  if (out.route) {
    out.source_title=out.route.from.label;
    out.target_title=out.route.to.label;
    delete out.route;
  }
  delete out.raw_title;
  delete out.source_thread;
  delete out.target_thread;
  delete out.queue_stdout;
  if(!pathOnly)delete out.rollout_path;
  // Native file paths include the session UUID. read_thread(path_only=true) explicitly requests them.
  for (const k of ["threads","turns","handoffs","handoff","turn"]) if(out[k]) out[k]=forDisplay(out[k]);
  return out;
}


export function formatMcpResult(name, value, args = {}) {
  const host = remoteHost(args);
  const marker = host ? {host, channel:"host:" + host, remote:true} : {};
  if (host && value && typeof value === "object") {
    value = {...value, ...marker};
    if (Array.isArray(value.threads)) value.threads = value.threads.map(row => ({...row, ...marker}));
  }
  const d = forDisplay(value, { pathOnly: !host && args?.path_only === true });
  if (name === "send_message" && d && typeof d === "object") {
    const failed = ["failed", "aborted", "delivery_uncertain"].includes(d.status);
    if (d.channel_id) {
      const out = { ok: d.ok !== false && !failed, channel_id: d.channel_id, status: d.status || "queued", target: `channel / ${d.channel_id}` };
      if (d.message_id) out.message_id = d.message_id;
      if (d.turn_id) out.turn_id = d.turn_id;
      if (d.msg_id) out.msg_id = d.msg_id;
      if (d.reply != null) out.reply = d.reply;
      if (d.wait_timed_out) out.wait_timed_out = true;
      if (d.error) out.error = d.error;
      return out;
    }
    const out = {
      ...marker,
      ok: d.ok !== false && !failed,
      turn_id: d.turn_id,
      status: d.status,
      target: `${d.harness || args?.harness || "codex"} / ${d.target_title || d.title || args?.thread || ""}`.trim(),
    };
    if (d.woken !== undefined) out.woken = d.woken;
    if (d.reply) out.reply = d.reply;
    if (d.error) out.error = d.error;
    if (d.question) out.question = d.question;
    if (d.answered_by) out.answered_by = d.answered_by;
    if (d.wait_timed_out) out.wait_timed_out = true;
    if (d.transport_online === false) out.transport_online = false;
    if (d.status === "queued" && d.wake_error) out.wake_error = d.wake_error;
    return out;
  }
  if (name === "create_handoff" && d && typeof d === "object") {
    const out = {
      ok: !["failed", "aborted", "delivery_uncertain"].includes(d.turn?.status),
      handoff_id: d.handoff?.id,
      file_path: d.handoff?.file_path,
    };
    if (d.turn) {
      out.turn_id = d.turn.turn_id;
      out.status = d.turn.status;
      if (d.turn.woken !== undefined) out.woken = d.turn.woken;
      if (d.turn.error) out.error = d.turn.error;
    }
    return out;
  }
  return d;
}

export function withRuntimeSource(args,sourceKey,env=process.env) {
  if(args[sourceKey] || args.source_thread)return args;
  const known=[["codex",env.CODEX_THREAD_ID],["antigravity",env.ANTIGRAVITY_CONVERSATION_ID],["deepseek",env.DSH_SESSION_ID]].filter(([,id])=>id);
  if(known.length!==1)return args;
  return {...args,[sourceKey]:known[0][0],source_thread:known[0][1]};
}
