import { SEND_MODES } from "./mesh-modes.mjs";
import { DatabaseSync } from "node:sqlite";
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

import {initJobs,pollJob,reserveJob,snapshot} from "./branch-jobs.mjs";
import {routeHeader} from "./addresses.mjs";
import { listTurnRows } from "./active-turns.mjs";
import { queuedSubmissionId } from "./adapters/codex-queue.mjs";

const finished = new Set(["completed", "aborted", "failed", "ambiguous"]);
const clock = () => new Date().toISOString();
const marker = id => "[codex-bridge:" + id + "]";

const isInjectedUserBlock = text => /^\s*(?:<(?:environment_context|permissions|collaboration_mode|turn_aborted|INSTRUCTIONS|system_instruction)\b|# AGENTS\.md\b)/i.test(text);

function observe(turn, entry) {
  const p = entry.payload || {};
  // A new native thread can receive another user turn before the pump reads
  // its history. Correlate the first reply by its acknowledged native ID.
  if (turn.mode === "create") {
    if (entry.type === "turn_context" || (entry.type === "event_msg" && p.type === "task_started"))
      turn.context_id = p.turn_id;
    if ((p.turn_id || turn.context_id) !== turn.native_turn_id) return;
    turn.matched = true;
  }
  if (entry.type === "turn_context" || (entry.type === "event_msg" && p.type === "task_started")) {
    if (p.turn_id) {
      turn.context_id = p.turn_id;
      if (turn.matched) turn.native_turn_id = p.turn_id;
    }
    return;
  }
  if (entry.type === "response_item" && p.type === "message" && p.role === "user") {
    const text = typeof p.content === "string" ? p.content : (p.content || []).map(x => x.text || "").join("\n");
    const trimmed = text.trim();
    if (!trimmed || isInjectedUserBlock(trimmed)) return;
    const expected = String(turn.wire_message || turn.message || "").trim();
    if (!turn.matched && (trimmed.endsWith(marker(turn.turn_id)) || trimmed === expected || trimmed === String(turn.message || "").trim())) {
      turn.matched = true;
      turn.native_turn_id = turn.context_id;
      turn.status = "running";
    }
    // Mid-turn user steering: stay running and wait for the final task_complete result.
    return;
  }
  if (!turn.matched || (turn.native_turn_id && p.turn_id && turn.native_turn_id !== p.turn_id)) return;
  if (entry.type === "response_item" && p.type === "message" && p.role === "assistant") {
    if (p.phase !== "commentary") turn.reply = (p.content || []).map(x => x.text || "").join("\n");
  }
  if (entry.type !== "event_msg") return;
  if (p.type === "task_complete") {
    turn.status = "completed";
    if (typeof p.last_agent_message === "string") turn.reply = p.last_agent_message;
  } else if (["task_aborted", "turn_aborted"].includes(p.type)) {
    turn.status = "aborted";
  } else if (["exec_approval_request", "apply_patch_approval_request"].includes(p.type)) {
    turn.status = "awaiting_approval";
    const cmd = Array.isArray(p.command) ? p.command.join(" ") : (p.command || p.cmd || p.reason || p.message || "");
    const summary = cmd
      ? String(cmd).slice(0, 240)
      : (p.type === "apply_patch_approval_request" ? "Codex 请求应用代码补丁审批" : "Codex 请求执行命令审批");
    turn.approval_event = { type: p.type, summary, ...(cmd && { command: String(cmd).slice(0, 240) }) };
  } else if (p.type === "request_user_input") {
    turn.status = "awaiting_input";
    const q = p.prompt || p.question || p.message || (Array.isArray(p.questions) ? p.questions.map(x => x.question || x.header).filter(Boolean).join(" / ") : "");
    turn.question = q || "Codex 发起了提问，等待你或 Antigravity 回复";
  } else if (["exec_command_begin", "exec_command_end", "patch_apply_end", "server_request_resolved"].includes(p.type)) {
    turn.status = "running";
    turn.approval_event = null;
    turn.question = null;
  }
}

// Only complete UTF-8 JSONL records advance the durable byte cursor.
function consume(turn, file) {
  const end = statSync(file).size;
  if (turn.cursor > end) {
    turn.status = "ambiguous";
    turn.error = "会话日志已被替换，无法确认原轮次";
    return;
  }
  if (turn.cursor === end) return;
  const fd = openSync(file, "r");
  const chunk = Buffer.allocUnsafe(128 * 1024);
  let pos = turn.cursor, parts = [];
  try {
    while (pos < end && !finished.has(turn.status)) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, end - pos), pos);
      if (!n) break;
      let start = 0;
      while (start < n) {
        const split = chunk.subarray(start, n).indexOf(10);
        if (split < 0) { parts.push(Buffer.from(chunk.subarray(start, n))); break; }
        const next = start + split + 1;
        parts.push(chunk.subarray(start, next - 1));
        const line = Buffer.concat(parts).toString("utf8");
        parts = [];
        turn.cursor = pos + next;
        if (line.trim()) {
          let entry;
          try { entry = JSON.parse(line); } catch { /* ignore malformed records */ }
          if (entry) observe(turn, entry);
        }
        if (finished.has(turn.status)) break;
        start = next;
      }
      pos += n;
    }
  } finally { closeSync(fd); }
}

export function createTurnStore({directory, resolveThread, findRolloutFile, readThread, queueRunner, wakeQueue, pollMs, stallMs, queuedTimeoutMs=180000, wakeGraceMs=1000, branchRunner}) {
  if (!Number.isSafeInteger(wakeGraceMs) || wakeGraceMs < 0 || wakeGraceMs > 2 ** 31 - 1) {
    throw new RangeError("wakeGraceMs must be a non-negative timer duration");
  }
  const ledger=path.join(directory,"turns.sqlite");
  let db, wakeTimer, wakeTimerAt, closed = false;
  const waking = new Set();
  function connect() {
    if (closed) throw Error("bridge closed");
    if (db) return db;
    mkdirSync(directory,{recursive:true,mode:0o700});
    db = new DatabaseSync(ledger);
    db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY, idem TEXT UNIQUE, data TEXT NOT NULL)");
    initJobs(db);
    return db;
  }
  function transaction(fn) {
    const connection = connect();
    connection.exec("BEGIN IMMEDIATE");
    try {
      const value = fn(connection);
      connection.exec("COMMIT");
      return value;
    } catch (err) { connection.exec("ROLLBACK"); throw err; }
  }
  function save(connection,t) {
    connection.prepare("UPDATE turns SET data=? WHERE id=?").run(JSON.stringify(t),t.turn_id);
  }
  function refresh(id, patch) {
    return transaction(connection => {
      const row = connection.prepare("SELECT data FROM turns WHERE id=?").get(id);
      if (!row) throw Error("Unknown turn_id: " + id);
      const t = JSON.parse(row.data);
      const previous = JSON.stringify(t);
      if (patch) patch(t);
      if(t.answered_by==="ephemeral_branch" && !finished.has(t.status)){
        Object.assign(t,pollJob(connection,ledger,id,branchRunner));
      }else if (!finished.has(t.status)) {
        if (wakeQueue && t.status === "queued" && !t.submission_id && t.queue_stdout) {
          t.submission_id = queuedSubmissionId(t.queue_stdout, t.thread_id);
        }
        const latest = findRolloutFile(t.thread_id);
        if (!t.file) {
          t.file = latest;
        } else if (!t.matched && latest && latest !== t.file) {
          t.file = latest;
          t.cursor = 0;
        }
        if (t.file && existsSync(t.file)) consume(t,t.file);
        const queuedSince = t.last_queue_wait ?? Date.parse(t.started_at || t.updated_at);
        if (t.status === "queued" && !t.matched && queuedTimeoutMs > 0 && Date.now() - queuedSince >= queuedTimeoutMs) {
          if (!t.submission_id || !wakeQueue) {
            t.status = "failed";
            t.error = `排队超时（${Math.round(queuedTimeoutMs / 1000)}s 内未被目标会话拉起执行）`;
          } else if (t.wake_state && !["busy","waiting_in_queue"].includes(t.wake_state)) {
            t.status = "delivery_uncertain";
            t.error = "原生队列已接收，尚未确认执行：" + (t.wake_error || t.wake_state);
          }
        }
      }
      if (JSON.stringify(t) !== previous) {
        t.updated_at = clock();
        if (finished.has(t.status)) { t.completed_at = t.updated_at; t.approval_event = null; }
        save(connection,t);
      }
      const {cursor,file,matched,context_id,wake_after,wake_lease,last_queue_wait,...publicTurn} = t;
      publicTurn.stall_warning = !finished.has(t.status) && Date.now()-Date.parse(t.updated_at)>=stallMs
        ? "暂未观察到新进展，可继续用同一 turn_id 查询" : null;
      return publicTurn;
    });
  }
  // A short lease serializes native resumes across HTTP and stdio clients.
  // Claim only accepted submissions. A retry may start that item, never re-enqueue it.
  async function wake(id) {
    if (!wakeQueue || closed || waking.has(id)) return;
    const turn = refresh(id);
    if (turn.status !== "queued" || !turn.submission_id) return;
    const lease = Date.now() + 90_000;
    const claimed = transaction(connection => {
      const other = connection.prepare("SELECT 1 FROM turns WHERE json_extract(data,'$.thread_id')=? AND json_extract(data,'$.wake_lease')>? LIMIT 1").get(turn.thread_id,Date.now());
      if (other) return false;
      return connection.prepare(`UPDATE turns SET data=json_set(data,'$.wake_lease',?) WHERE id=?
        AND json_extract(data,'$.status')='queued' AND coalesce(json_extract(data,'$.wake_after'),0)<=?`).run(lease,id,Date.now()).changes;
    });
    if (!claimed) return;
    waking.add(id);
    try {
      let state, warning;
      try { state = await wakeQueue({ threadId: turn.thread_id, submissionId: turn.submission_id }); }
      catch (error) { state = "retrying"; warning = error.message || String(error); }
      if (!closed) refresh(id,t => {
        if (t.wake_lease !== lease) return;
        delete t.wake_lease;
        t.wake_state = state;
        t.wake_error = warning ?? null;
        if (state === "busy" || state === "waiting_in_queue") t.last_queue_wait = Date.now();
        t.wake_after = Date.now() + 5000;
      });
    } finally { waking.delete(id); }
  }

  function pendingWakes() {
    if (!wakeQueue || closed || !existsSync(ledger)) return [];
    return connect().prepare(`SELECT id, max(coalesce(json_extract(data,'$.wake_after'),0),
      coalesce(json_extract(data,'$.wake_lease'),0)) AS due FROM turns WHERE json_extract(data,'$.status')='queued'
      AND (json_extract(data,'$.submission_id') IS NOT NULL OR json_extract(data,'$.queue_stdout') LIKE 'Queued message %')
      ORDER BY due, rowid`).all();
  }
  function scheduleWakes(retry = false) {
    const pending = pendingWakes();
    if (!pending.length) return;
    const now = Date.now();
    // A due row can be blocked by another submission's thread lease. Keep the
    // recovery poll bounded, but schedule a new receipt at its exact grace deadline.
    const at = pending.reduce((earliest, {due}) =>
      Math.min(earliest, due > now ? due : now + (retry ? 1500 : 0)), Infinity);
    if (wakeTimer && wakeTimerAt <= at) return;
    clearTimeout(wakeTimer);
    wakeTimerAt = at;
    wakeTimer = setTimeout(async () => {
      wakeTimer = undefined;
      try {
        for (const {id, due} of pendingWakes()) {
          if (due > Date.now()) break;
          await wake(id);
        }
      } catch (error) { if (!closed) console.error("[codex queue wake]", error.message); }
      finally { if (!closed) scheduleWakes(true); }
    }, at - now);
    wakeTimer.unref();
  }
  function getTurnStatus({turnId, idempotencyKey, activeOnly = false} = {}) {
    if (idempotencyKey) {
      const row = connect().prepare("SELECT id FROM turns WHERE idem=?").get(idempotencyKey);
      return row ? refresh(row.id) : null;
    }
    if (turnId) return refresh(turnId);
    const ids = listTurnRows(connect(), { activeOnly, codex: true });
    return {turns:ids.map(row=>refresh(row.id))};
  }
  async function send({thread,message,mode="task",handoffId=null,source=null,route=null,wait=false,suppressReturn=false, onSubmitted = null,timeoutSec=900,idempotencyKey=null,cwd=null}={}) {
    if (typeof message !== "string" || !message.trim()) throw Error("message 不能为空");
    if (typeof wait !== "boolean") throw Error("wait 必须是布尔值");
    if (!SEND_MODES.includes(mode)) throw Error("mode 必须是 task / chat / cowork / handoff");
    if (idempotencyKey !== null && (typeof idempotencyKey !== "string" || !idempotencyKey.trim())) throw Error("无效幂等键");
    const target = await resolveThread(thread);
    const clean = message.trim();
    const page=mode==="chat"?await readThread({thread:target.id,limit:8,trackActivity:true}):null;
    // Reconcile old queue receipts with the native log before counting outstanding work.
    if(page)for(const row of connect().prepare("SELECT id FROM turns WHERE json_extract(data,'$.thread_id')=? AND json_extract(data,'$.answered_by') IS NULL AND json_extract(data,'$.status') IN ('queued','running','dispatching')").all(target.id))refresh(row.id);
    const result = transaction(connection => {
      if (idempotencyKey) {
        const prior = connection.prepare("SELECT data FROM turns WHERE idem=?").get(idempotencyKey);
        if (prior) {
          const old = JSON.parse(prior.data);
          if (target.id !== old.thread_id || clean !== old.message || mode!==old.mode || JSON.stringify(old.source??null)!==JSON.stringify(source)) throw Error("幂等键已用于不同请求");
          if (suppressReturn && !old.return_turn_id && !old.return_status) {
            old.return_status = "blocked";
            save(connection, old);
          }
          return {id:old.turn_id,duplicate:true};
        }
      }
      const id = "codex_" + randomUUID().replace(/-/g, "").slice(0, 8);
      const file = findRolloutFile(target.id);
      const now = clock();
      const wireMessage = (route?routeHeader(route)+"\n\n":"")+clean;
      const t = {tagged:false,turn_id:id,thread_id:target.id,title:target.thread_name,needs_id:target.needs_id,route,mode,handoff_id:handoffId,source,message:clean,wire_message:wireMessage,file,cursor:file?statSync(file).size:0,
        return_status:suppressReturn ? "blocked" : null,matched:false,context_id:null,native_turn_id:null,status:"dispatching",reply:"",error:null,queue_stdout:"",
        approval_event:null,question:null,started_at:now,updated_at:now,completed_at:null};
      const busy=page && (page.activity==="running" || connection.prepare("SELECT 1 FROM turns WHERE json_extract(data,'$.thread_id')=? AND json_extract(data,'$.answered_by') IS NULL AND json_extract(data,'$.status') IN ('queued','running','dispatching') LIMIT 1").get(target.id));
      if(busy){
        reserveJob(connection,id,"codex",clean,snapshot(page),target.id);
        t.status="queued";t.answered_by="ephemeral_branch";
      }
      connection.prepare("INSERT INTO turns(id,idem,data) VALUES(?,?,?)").run(id,idempotencyKey,JSON.stringify(t));
      return {id,duplicate:false,branch:Boolean(busy),wireMessage};
    });
    if (!result.duplicate && !result.branch) {
      let res;
      try { res = await queueRunner({threadId:target.id,message:result.wireMessage,cwd}); }
      catch(err) { res = {exitCode:1,stderr:String(err.message || err)}; }
      refresh(result.id,t=>{
        t.queue_stdout = res.stdout || "";
        t.submission_id = queuedSubmissionId(t.queue_stdout, t.thread_id);
        if (res.stderr) t.queue_warning = res.stderr;
        if (t.status !== "dispatching") return;
        t.status = res.exitCode === 0 || t.submission_id ? "queued" : "delivery_uncertain";
        if (t.status === "queued" && t.submission_id) t.wake_after = Date.now() + wakeGraceMs;
        if (t.status === "delivery_uncertain") t.error = res.stderr || "投递未确认，请检查桌面队列";
      });
    }
    if (!result.branch && wakeQueue) {
      if (wakeGraceMs === 0) await wake(result.id);
      scheduleWakes();
    }
    const deadline = Date.now()+Math.max(1,Math.min(3600,Number(timeoutSec)||900))*1000;
    while (true) {
      const t = refresh(result.id);
      if (result.duplicate) t.deduplicated = true;
      if (onSubmitted) { onSubmitted(t); onSubmitted = null; }
      if (!wait || finished.has(t.status) || ["awaiting_input","awaiting_approval","delivery_uncertain"].includes(t.status)) return t;
      if (Date.now() >= deadline) return {...t,wait_timed_out:true};
      await new Promise(resolve=>setTimeout(resolve,pollMs));
    }
  }
  function pendingReturns(){
    scheduleWakes();
    const rows=connect().prepare("SELECT id FROM turns WHERE json_type(data,'$.source')='object' AND json_extract(data,'$.return_turn_id') IS NULL AND COALESCE(json_extract(data,'$.return_status'),'') != 'blocked'").all();
    return rows.map(({id})=>refresh(id)).filter(t=>finished.has(t.status));
  }
  function markReturn(id,turn){refresh(id,t=>{t.return_turn_id=turn.turn_id;t.return_status=turn.status;});}
  function trackCreation({threadId, nativeTurnId, title}, source, suppressReturn) {
    const id = "codex_" + randomUUID(), stamp = clock();
    const turn = {turn_id:id, thread_id:threadId, native_turn_id:nativeTurnId, title, needs_id:true,
      mode:"create", source, return_status:suppressReturn ? "blocked" : null, status:"running",
      cursor:0, matched:false, reply:"", started_at:stamp, updated_at:stamp};
    connect().prepare("INSERT INTO turns(id,data) VALUES(?,?)").run(id,JSON.stringify(turn));
    return {turn_id:id, return_status:turn.return_status};
  }
  return {send,getTurnStatus,pendingReturns,markReturn,trackCreation,close(){if (!closed) { closed=true; clearTimeout(wakeTimer); db?.close(); }}};
}
