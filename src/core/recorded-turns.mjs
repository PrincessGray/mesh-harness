import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { coworkNoticeDue } from "./cowork-notices.mjs";

// Shared by all transports. These rows never enter a native runner's work queue.
export function createRecordedTurns(options) {
  const home = options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const dir = options.stateDirectory || path.join(home, "codex-bridge");
  const file = path.join(dir, "recorded-turns.sqlite");
  let db;
  function open(write = false) {
    if (db) return db;
    if (!write && !existsSync(file)) return null;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS recorded (
        id TEXT PRIMARY KEY, harness TEXT NOT NULL, idem TEXT, data TEXT NOT NULL, UNIQUE(harness, idem)
      );`);
    return db;
  }
  function record(route, { mode, message, handoffId = null, idempotencyKey = null }) {
    if (typeof message !== "string" || !message.trim()) throw Error("message 不能为空");
    if (idempotencyKey !== null && (typeof idempotencyKey !== "string" || !idempotencyKey.trim())) throw Error("无效幂等键");
    const now = new Date().toISOString();
    const turn = {
      turn_id: "recorded_" + randomUUID(), harness: route.to.harness, thread_id: route.to.thread,
      title: route.to.label, mode, message: message.trim(), route,
      source: { harness: route.from.harness, thread: route.from.thread }, handoff_id: handoffId,
      status: "recorded", woken: false, return_status: "blocked", started_at: now, updated_at: now,
    };
    const conn = open(true);
    const inserted = conn.prepare("INSERT INTO recorded VALUES (?, ?, ?, ?) ON CONFLICT(harness, idem) DO NOTHING")
      .run(turn.turn_id, turn.harness, idempotencyKey, JSON.stringify(turn));
    if (inserted.changes) return turn;
    const old = JSON.parse(conn.prepare("SELECT data FROM recorded WHERE harness=? AND idem=?").get(turn.harness, idempotencyKey).data);
    if (old.thread_id !== turn.thread_id || old.mode !== mode || old.message !== turn.message ||
        old.handoff_id !== handoffId || old.source.harness !== turn.source.harness ||
        old.source.thread !== turn.source.thread || old.route.reply_to !== route.reply_to) throw Error("幂等键已用于不同请求");
    return { ...old, deduplicated: true };
  }
  function get(id) {
    const row = open()?.prepare("SELECT data FROM recorded WHERE id=?").get(id);
    return row ? JSON.parse(row.data) : null;
  }
  function recent(harness) {
    const conn = open();
    if (!conn) return [];
    const rows = harness
      ? conn.prepare("SELECT data FROM recorded WHERE harness=? ORDER BY rowid DESC LIMIT 30").all(harness)
      : conn.prepare("SELECT data FROM recorded ORDER BY rowid DESC LIMIT 30").all();
    return rows.map(row => JSON.parse(row.data));
  }
  function related() {
    return open()?.prepare(`SELECT DISTINCT json_extract(data, '$.route.from') AS endpoint FROM recorded
      UNION SELECT DISTINCT json_extract(data, '$.route.to') FROM recorded`).all().map(row => JSON.parse(row.endpoint)) ?? [];
  }
  function localCoworkNotice(target, deliveryKey) {
    return coworkNoticeDue(open(true), [target.harness, target.thread], deliveryKey);
  }
  return { record, get, recent, related, localCoworkNotice, close() { db?.close(); db = null; } };
}
