import {existsSync, mkdirSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";

export function workspaceReloadNotice(adapter, event, cwd) {
  if (adapter.workspaceReload !== "restart_required" || event?.created !== true || event.loaded !== false) return null;
  return {harness:adapter.name, harness_label:adapter.harnessLabel || adapter.name,
    workspace_name:event.workspace_name, cwd:event.cwd || cwd, reason:event.reason};
}

// stdio MCP and the HTTP service can run in separate processes.
export function createHostRestarts(options) {
  const home = options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const dir = options.stateDirectory || path.join(home, "codex-bridge");
  const file = path.join(dir, "host-restarts.sqlite");
  let db;
  function open(write = false) {
    if (db) return db;
    if (!write && !existsSync(file)) return null;
    if (write) mkdirSync(dir, {recursive:true, mode:0o700});
    db = new DatabaseSync(file);
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS host_restarts (
        harness TEXT PRIMARY KEY, harness_label TEXT NOT NULL, workspace_name TEXT NOT NULL,
        cwd TEXT NOT NULL, reason TEXT NOT NULL, created_ms INTEGER NOT NULL, pending INTEGER NOT NULL
      )`);
    return db;
  }

  function record({harness, harness_label, workspace_name, cwd, reason}) {
    // Keep one revision per host, even after dismissal. A slow restart/dismiss of
    // an earlier revision must not remove a project registered in the meantime.
    open(true).prepare(`INSERT INTO host_restarts
      (harness, harness_label, workspace_name, cwd, reason, created_ms, pending)
      VALUES (?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(harness) DO UPDATE SET harness_label=excluded.harness_label,
        workspace_name=excluded.workspace_name, cwd=excluded.cwd, reason=excluded.reason,
        created_ms=max(host_restarts.created_ms+1, excluded.created_ms), pending=1`)
      .run(harness,harness_label,workspace_name,cwd,reason,Date.now());
  }

  function list() {
    const rows = open()?.prepare(`SELECT harness,harness_label,workspace_name,cwd,reason,created_ms
      FROM host_restarts WHERE pending=1 ORDER BY created_ms,harness`).all() ?? [];
    return rows.map(({created_ms,...entry}) => ({...entry, created_at:new Date(created_ms).toISOString()}));
  }

  function dismiss(harness, expectedCreatedAt) {
    const db = open();
    if (db && expectedCreatedAt == null) {
      db.prepare("UPDATE host_restarts SET pending=0 WHERE harness=?").run(harness);
    } else if (db && Number.isFinite(Date.parse(expectedCreatedAt))) {
      db.prepare("UPDATE host_restarts SET pending=0 WHERE harness=? AND created_ms=?")
        .run(harness,Date.parse(expectedCreatedAt));
    }
    return list();
  }
  return {record, list, dismiss, close() { db?.close(); db = null; }};
}
