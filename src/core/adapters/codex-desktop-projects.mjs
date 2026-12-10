import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { uuid } from "../addresses.mjs";

const projectsKey = "local-projects";
const mappingKey = "app-server-project-id-by-legacy-project-id-by-host";
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

function comparablePath(value) {
  if (typeof value !== "string" || !value) return null;
  if (process.platform === "win32") {
    value = value.replace(/\//g, "\\").replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
    if (!/^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)/.test(value)) return null;
    value = value.toLowerCase();
  }
  return path.isAbsolute(value) ? path.resolve(value) : null;
}

function desktopSettings(codexHome) {
  const base = path.join(codexHome, ".codex-global-state");
  const filename = base + ".sqlite";
  let fd;
  try { fd = openSync(filename, "r"); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return JSON.parse(readFileSync(base + ".json", "utf8"));
  }
  // A read-only WAL connection can still try to create missing sidecars.
  // Leave that to Desktop. immutable=1 would silently ignore committed WAL rows.
  const header = Buffer.alloc(20);
  try { if (readSync(fd, header, 0, header.length, 0) !== header.length) return null; }
  finally { closeSync(fd); }
  if ((header[18] === 2 || header[19] === 2) &&
      (!existsSync(filename + "-wal") || !existsSync(filename + "-shm"))) return null;

  const db = new DatabaseSync(filename, {readOnly:true});
  try {
    // One SELECT pins one snapshot for both settings, including uncheckpointed commits.
    const rows = db.prepare("SELECT key, value FROM settings WHERE scope = 'global' AND key IN (?, ?)").all(projectsKey, mappingKey);
    const state = {};
    for (const {key, value} of rows) state[key] = JSON.parse(value);
    return state;
  } finally { db.close(); }
}

export function readCodexDesktopProject(codexHome, cwd) {
  const home = comparablePath(codexHome), directory = comparablePath(cwd);
  if (!home || !directory) return {registered:false};
  let state;
  try { state = desktopSettings(codexHome); } catch { return {registered:false}; }
  if (!isRecord(state?.[projectsKey])) return {registered:false};
  let depth = -1;
  const matches = new Set();
  for (const [key, project] of Object.entries(state[projectsKey])) {
    if (project?.id !== key || !Array.isArray(project.rootPaths)) continue;
    for (const root of project.rootPaths) {
      const normalized = comparablePath(root);
      if (!normalized || normalized.length < depth) continue;
      const relative = path.relative(normalized, directory);
      if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
      if (normalized.length > depth) { matches.clear(); depth = normalized.length; }
      matches.add(key);
    }
  }
  if (!matches.size) return {registered:false};
  const mappings = state[mappingKey];
  if (matches.size !== 1 || !isRecord(mappings)) return {registered:true};
  const hosts = Object.entries(mappings).filter(([key]) =>
    key.startsWith("local:") && comparablePath(key.slice("local:".length)) === home);
  if (hosts.length !== 1 || !isRecord(hosts[0][1])) return {registered:true};
  const [legacyId] = matches;
  const projectId = Object.hasOwn(hosts[0][1], legacyId) ? hosts[0][1][legacyId] : null;
  return typeof projectId === "string" && uuid.test(projectId) ? {registered:true,projectId} : {registered:true};
}
