import os from "node:os";
import path from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

function cloudDbPath() {
  if (process.env.AGENT_MESH_CLOUD_DB) return process.env.AGENT_MESH_CLOUD_DB;
  const base = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return path.join(base, "codex-bridge", "cloud.sqlite");
}

export function withCloudDb(fn) {
  const file = cloudDbPath();
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated TEXT NOT NULL);");
    return fn(db);
  } finally {
    db.close();
  }
}

export function setCloudHubConfig({ url, token }) {
  const cleanUrl = String(url || "").trim().replace(/\/+$/, "");
  const cleanToken = String(token || "").trim();
  if (!cleanUrl || !cleanToken) throw new Error("需要有效的 url 和 token");
  const now = new Date().toISOString();
  withCloudDb((db) => {
    const stmt = db.prepare("INSERT OR REPLACE INTO kv(key, value, updated) VALUES(?, ?, ?)");
    db.exec("BEGIN IMMEDIATE; DELETE FROM kv WHERE key='disabled'");
    stmt.run("url", cleanUrl, now);
    stmt.run("token", cleanToken, now);
    db.exec("COMMIT");
  });
  return { configured: true, url: cleanUrl };
}

export function clearCloudHubConfig() {
  withCloudDb((db) => {
    db.exec("BEGIN IMMEDIATE; DELETE FROM kv WHERE key IN ('url','token'); INSERT OR REPLACE INTO kv VALUES ('disabled','1',CURRENT_TIMESTAMP); COMMIT");
  });
  return { configured: false, url: null };
}

export function getCloudHubConfig() {
  const envUrl = (process.env.LIGHTNING_HUB_URL || "").trim().replace(/\/+$/, "");
  const envToken = (process.env.LIGHTNING_HUB_TOKEN || "").trim();
  const fallback = envUrl && envToken ? { url: envUrl, token: envToken } : null;
  if (!existsSync(cloudDbPath())) return fallback;
  try {
    return withCloudDb((db) => {
      const rows = Object.fromEntries(db.prepare("SELECT key, value FROM kv WHERE key IN ('url', 'token','disabled')").all().map((r) => [r.key, r.value]));
      if (rows.disabled) return null;
      return rows.url && rows.token ? { url: rows.url, token: rows.token } : fallback;
    });
  } catch {
    return null;
  }
}
