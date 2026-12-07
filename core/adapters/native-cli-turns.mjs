import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { ledgerPath, openLedger } from "./deepseek-ledger.mjs";
import { deliverCli, invokeCli, isSessionId } from "./doubao-cli.mjs";
import { deliverWorkBuddy, workBuddyCli, workBuddyId } from "./workbuddy-cli.mjs";
import { routeHeader } from "../addresses.mjs";
import { SEND_MODES } from "../mesh-modes.mjs";

const now = () => new Date().toISOString();
const worker = fileURLToPath(import.meta.url);
const active = ["queued", "running"];

function transaction(db, write) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

async function execute(file, root, id, deliver) {
  const db = openLedger(file);
  try {
    const row = db.prepare(`UPDATE turns SET status='running',pid=?,updated=?
      WHERE id=? AND status='queued' AND NOT EXISTS (
        SELECT 1 FROM turns p WHERE p.thread<>'' AND p.thread=turns.thread AND p.rowid<turns.rowid AND p.status IN ('queued','running'))
      RETURNING *`).get(process.pid, now(), id);
    if (!row) return;
    let createdThread;
    try {
      if (row.mode === "create") {
        const { model } = db.prepare("SELECT model FROM native_creates WHERE turn_id=?").get(id);
        const result = await deliver(root, null, row.body, model);
        createdThread = result.thread_id;
        transaction(db, () => {
          db.prepare("UPDATE native_creates SET native_turn_id=? WHERE turn_id=?").run(result.native_turn_id ?? null, id);
          db.prepare("UPDATE turns SET status='completed',thread=?,reply=?,updated=? WHERE id=?")
            .run(result.thread_id, result.reply, now(), id);
        });
      } else {
        const prompt = routeHeader(JSON.parse(row.route)) + "\n\n" + row.body;
        const result = await deliver(root, row.thread, prompt);
        db.prepare("UPDATE turns SET status='completed',reply=?,updated=? WHERE id=?").run(result.reply, now(), id);
      }
    } catch (error) {
      const status = error.code === "DELIVERY_UNCERTAIN" || createdThread ? "delivery_uncertain" : "failed";
      const thread = row.thread || createdThread || error.thread_id || "";
      db.prepare("UPDATE turns SET status=?,thread=?,error=?,updated=? WHERE id=?").run(status, thread, error.message, now(), id);
    }
  } finally { db.close(); }
}

function receipt(row, harness, db) {
  if (!row) return null;
  const route = JSON.parse(row.route);
  const approvalEvent = row.status === "failed" && /\/login|auth|permission|approval|登录|权限不足/i.test(row.error || "")
    ? { type: "cli_auth_or_permission", summary: String(row.error).slice(0, 240) }
    : null;
  const turn = { harness, transport: harness + "_cli", thread_id: row.thread || null, title: route?.to?.label,
    turn_id: row.id, mode: row.mode, status: row.status, approval_event: approvalEvent,
    reply: row.reply, error: row.error, route,
    source: JSON.parse(row.origin), handoff_id: row.handoff, started_at: row.created, updated_at: row.updated,
    return_turn_id: row.return_turn, return_status: row.return_status };
  if (row.mode === "create") {
    const meta = db.prepare("SELECT desktop_opened,native_turn_id FROM native_creates WHERE turn_id=?").get(row.id);
    turn.desktop = { opened: Boolean(meta.desktop_opened) };
    if (row.thread) turn.needs_id = true;
    if (meta.native_turn_id != null) turn.native_turn_id = meta.native_turn_id;
  }
  return turn;
}

export function nativeCliTurns(options, harness, exe, profile) {
  const file = path.join(path.dirname(ledgerPath(options)), harness + ".sqlite");
  const root = profile ?? path.join(path.dirname(file), harness + "-workspaces");
  const runner = harness === "workbuddy" ? options.workbuddyRunner : options.doubaoRunner;
  const deliver = harness === "workbuddy" ? deliverWorkBuddy : deliverCli;
  const validId = harness === "workbuddy" ? workBuddyId : isSessionId;
  let connection;
  const db = () => connection ??= openLedger(file);
  function pump() {
    if (!existsSync(file)) return;
    const conn = db();
    for (const row of conn.prepare("SELECT id,pid FROM turns WHERE status='running'").all()) {
      try { process.kill(row.pid, 0); }
      catch (e) {
        if (e.code === "ESRCH") conn.prepare("UPDATE turns SET status='delivery_uncertain',error=?,updated=? WHERE id=? AND status='running'")
          .run("Worker exited before recording the result. Check the thread history.", now(), row.id);
      }
    }
    const stale = Date.now() - 10000;
    const ready = conn.prepare(`SELECT q.id FROM turns q WHERE status='queued' AND launched<? AND NOT EXISTS
      (SELECT 1 FROM turns p WHERE p.thread<>'' AND p.thread=q.thread AND p.rowid<q.rowid AND p.status IN ('queued','running'))`).all(stale);
    for (const { id } of ready) {
      if (!conn.prepare("UPDATE turns SET launched=? WHERE id=? AND status='queued' AND launched<?").run(Date.now(), id, stale).changes) continue;
      if (runner) {
        setImmediate(() => execute(file, root, id, (...args) => deliver(runner, ...args)).catch(e => console.error("[mesh worker]", e.code ?? e.name)));
      } else {
        const child = spawn(process.execPath, [worker, harness, file, root, id, exe], { detached: true, windowsHide: true, stdio: "ignore" });
        child.on("error", () => {
          const ledger = openLedger(file);
          try { ledger.prepare("UPDATE turns SET status='failed',error=?,updated=? WHERE id=? AND status='queued'")
            .run("Could not start " + harness + " worker.", now(), id); } finally { ledger.close(); }
        });
        child.unref();
      }
    }
  }
  function getTurnStatus({ turnId } = {}) {
    pump();
    if (!existsSync(file)) return turnId ? null : { turns: [] };
    return turnId ? receipt(db().prepare("SELECT * FROM turns WHERE id=?").get(turnId), harness, db())
      : { turns: db().prepare("SELECT * FROM turns ORDER BY rowid DESC LIMIT 30").all().map(row => receipt(row, harness, db())) };
  }
  async function create({message, model, open_desktop, wait, timeoutSec, source, suppressReturn}) {
    const conn = db(), id = harness + "_" + randomUUID(), stamp = now();
    // An empty thread means the CLI has not issued an ID yet. Each create
    // has its own workspace and can run alongside every other turn.
    conn.exec(`CREATE TABLE IF NOT EXISTS native_creates(
      turn_id TEXT PRIMARY KEY, model TEXT, desktop_opened INTEGER NOT NULL, native_turn_id TEXT)`);
    const row = transaction(conn, () => {
      conn.prepare("INSERT INTO native_creates(turn_id,model,desktop_opened) VALUES(?,?,?)")
        .run(id, model ?? null, Number(open_desktop));
      return conn.prepare(`INSERT INTO turns(id,thread,body,mode,route,status,created,updated,origin,return_status)
        VALUES(?,'',?,'create','null','queued',?,?,?,?) RETURNING *`).get(id, message, stamp, stamp,
          source ? JSON.stringify(source) : null, !source || wait || suppressReturn ? "blocked" : null);
    });
    if (!wait) {
      pump();
      return receipt(row, harness, conn);
    }
    const turn = await pollTurn(id, {wait, timeoutSec});
    return turn.status === "completed" ? { ...turn, status: "created", delivered: true } : turn;
  }
  async function send({ thread, message, route, source = null, mode = "task", wait = false, suppressReturn = false, onSubmitted = null, timeoutSec = 900,
    idempotencyKey = null, handoffId = null }) {
    if (!validId(thread) || route?.to?.thread !== thread || !route.from?.thread || !SEND_MODES.includes(mode) ||
        typeof message !== "string" || !message.trim()) throw Error("Invalid " + harness + " message or route.");
    if (idempotencyKey !== null && (typeof idempotencyKey !== "string" || !idempotencyKey.trim())) throw Error("Invalid idempotency key.");
    const id = harness + "_" + randomUUID(), stamp = now(), conn = db();
    const origin = source ? JSON.stringify(source) : null;
    conn.prepare(`INSERT INTO turns(id,idem,thread,body,mode,route,origin,handoff,status,created,updated,return_status)
      VALUES(?,?,?,?,?,?,?,?,'queued',?,?,?) ON CONFLICT(idem) DO NOTHING`).run(id, idempotencyKey, thread, message,
      mode, JSON.stringify(route), origin, handoffId, stamp, stamp, suppressReturn ? "blocked" : null);
    const row = idempotencyKey ? conn.prepare("SELECT * FROM turns WHERE idem=?").get(idempotencyKey)
      : conn.prepare("SELECT * FROM turns WHERE id=?").get(id);
    const prior = JSON.parse(row.route).from;
    if (row.thread !== thread || row.body !== message || row.mode !== mode || prior.thread !== route.from.thread ||
        prior.harness !== route.from.harness || origin !== row.origin || row.handoff !== handoffId)
      throw Error("Idempotency key already used for a different request.");
    if (suppressReturn && !row.return_turn && !row.return_status) {
      conn.prepare("UPDATE turns SET return_status='blocked' WHERE id=? AND return_turn IS NULL AND return_status IS NULL").run(row.id);
    }
    return pollTurn(row.id, {wait, timeoutSec, onSubmitted});
  }
  async function pollTurn(id, {wait, timeoutSec, onSubmitted}) {
    const deadline = Date.now() + Math.min(3600, Math.max(1, Number(timeoutSec) || 900)) * 1000;
    for (;;) {
      const turn = getTurnStatus({ turnId: id });
      if (onSubmitted) { onSubmitted(turn); onSubmitted = null; }
      if (!wait || !active.includes(turn.status)) return turn;
      if (Date.now() >= deadline) return { ...turn, wait_timed_out: true };
      await delay(options.pollMs ?? 250);
    }
  }
  return { root, create, send, getTurnStatus,
    pendingReturns() {
      pump();
      return existsSync(file) ? db().prepare(`SELECT * FROM turns WHERE origin IS NOT NULL
        AND (status IN ('completed','failed') OR (mode='create' AND status='delivery_uncertain'))
        AND return_turn IS NULL AND COALESCE(return_status,'')!='blocked'`).all().map(row => receipt(row, harness, db())) : [];
    },
    markReturn(id, turn) {
      db().prepare("UPDATE turns SET return_turn=?,return_status=?,updated=? WHERE id=?").run(turn.turn_id, turn.status, now(), id);
    },
    close() { connection?.close(); connection = null; }
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [harness, file, root, id, exe] = process.argv.slice(2);
  const deliver = harness === "workbuddy"
    ? (...args) => deliverWorkBuddy((request) => workBuddyCli(exe, request), ...args)
    : (...args) => deliverCli((flags, input) => invokeCli(exe, flags, input), ...args);
  await execute(file, root, id, deliver);
}
