/**
 * Codex Bridge Core Engine (Zero-Dependency Node 22.22+ ESM)
 * 4 个极简核心能力：
 *  1. listThreads   - 查找 Codex 桌面端会话
 *  2. readThread    - 只读拉取会话最近几轮记录（同步上下文）
 *  3. send          - 通过 codex queue 向已有会话排队投递消息（支持同步 wait / 异步返回 turn_id + 幂等）
 *  4. getTurnStatus - 查询指定 turn_id 的实时状态、审批提醒与最终完整回复
 */

import fs from "node:fs/promises";
import { existsSync, readdirSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { integer, readHistoryPage } from "./history.mjs";
import os from "node:os";
import path from "node:path";
import { createCodexThread, openCodexServer } from "./adapters/codex-create.mjs";
import { enqueueCodex, wakeCodexQueue } from "./adapters/codex-queue.mjs";
import { createTurnStore } from "./turns.mjs";
import { createHandoffStore } from "./handoff.mjs";

import {activeDirectory,resolveActive,uuid} from "./addresses.mjs";

export function resolveCodexInvocation(args) {
  if (process.platform === "win32") {
    const candidates = [
      process.env.APPDATA && path.join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js"),
      path.join(os.homedir(), "AppData", "Roaming", "npm", "node_modules", "@openai", "codex", "bin", "codex.js"),
    ].filter(Boolean);
    for (const jsEntry of candidates) {
      if (existsSync(jsEntry)) {
        return { cmd: process.execPath, spawnArgs: [jsEntry, ...args], shell: false };
      }
    }
    return {cmd:"codex.exe",spawnArgs:args,shell:false};
  }
  return { cmd: "codex", spawnArgs: args, shell: false };
}

export function createCodexBridge(options = {}) {
  const codexHome = options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const queueRunner = options.queueRunner || (args => enqueueCodex(args, codexHome, resolveCodexInvocation));
  const pollMs = Number(options.pollMs || 1200);
  const stallMs = Number(options.stallMs || 60_000);

  async function readSessionIndex(retryIo = true) {
    const indexPath = path.join(codexHome, "session_index.jsonl");
    const raw = existsSync(indexPath) ? await fs.readFile(indexPath, "utf8") : "";
    const map = new Map();
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (item?.id) map.set(item.id, item);
      } catch {
        // ignore malformed line
      }
    }
    const database = path.join(codexHome, "state_5.sqlite");
    let catalogSource = "session_index";
    let catalogWarning;
    if (existsSync(database)) {
      let db;
      try {
        db = new DatabaseSync(database, {readOnly:true});
        db.exec("PRAGMA busy_timeout=3000");
        const columns = new Set(db.prepare("PRAGMA table_info(threads)").all().map(col => col.name));
        if (columns.has("id")) {
          const fields = ["id","name","title","updated_at","archived","archived_at","source","thread_source"].filter(col => columns.has(col));
          for (const row of db.prepare("SELECT " + fields.join(",") + " FROM threads").iterate()) {
            const indexed = map.get(row.id);
            const internal = ["guardian_review","subagent"].includes(row.thread_source) ||
              String(row.source || "").startsWith('{"subagent"');
            const time = Number(row.updated_at) * 1000;
            const updated = time > 0 && time < 8.64e15 ? new Date(time).toISOString() : "";
            map.set(row.id, {
              id: row.id, thread_name: row.name || indexed?.thread_name || row.title,
              updated_at: [updated, indexed?.updated_at || ""].sort().at(-1),
              internal, archived: row.archived_at != null || (row.archived == null ? indexed?.archived : /^(?:1|true)$/i.test(String(row.archived))),
            });
          }
          catalogSource = "state_db+session_index";
        }
      } catch (error) {
        // Reopen the Windows WAL after a transient SQLITE_IOERR. Discard any
        // partially read rows and keep failing closed if the second read fails.
        if (retryIo && (error.errcode & 255) === 10) {
          db?.close();
          db = null;
          await delay(100);
          return readSessionIndex(false);
        }
        throw new Error("无法核对 Codex 归档状态："+error.message, { cause: error });
      } finally { db?.close(); }
    }
    const rows = [...map.values()].sort((a,b) =>
      String(b.updated_at || "").localeCompare(String(a.updated_at || "")) || a.id.localeCompare(b.id));
    return {rows, catalogSource, catalogWarning};
  }

  function findRolloutFile(threadId) {
    const matches = [];
    const exactSuffix = `-${threadId}.jsonl`;
    const segmentNeedle = `-${threadId}_`;
    function walk(dir) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (
          entry.name.endsWith(".jsonl") &&
          (entry.name === threadId + ".jsonl" ||
            entry.name.endsWith(exactSuffix) ||
            entry.name.includes(segmentNeedle) ||
            entry.name.startsWith(threadId + "_"))
        ) {
          let mtimeMs = 0;
          try { mtimeMs = statSync(full).mtimeMs; } catch {}
          matches.push({ full, mtimeMs, name: entry.name });
        }
      }
    }
    const root=path.join(codexHome,"sessions");
    if(existsSync(root))walk(root);
    if (!matches.length) return null;
    matches.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
    return matches[0].full;
  }

  function archivedFiles() {
    const root=path.join(codexHome,"archived_sessions");
    const ids=new Set();
    if(existsSync(root)) {
      for(const name of readdirSync(root,{recursive:true})) {
        const hit=String(name).match(/([a-f0-9-]{36})(?:_[a-f0-9-]{36})?\.jsonl(?:\.(?:zst|zstd))?$/i);
        if(hit)ids.add(hit[1].toLowerCase());
      }
    }
    return ids;
  }

  async function catalog(includeInternal=false) {
    const {rows,...metadata}=await readSessionIndex();
    const archived=archivedFiles();
    const entries=rows.filter(r=>includeInternal||!r.internal).map(r=>({
      thread_id:r.id,title:r.thread_name,updated_at:r.updated_at||null,
      archived:/^(?:1|true)$/i.test(String(r.archived))||r.archived_at!=null||archived.has(r.id.toLowerCase())
    }));
    return {...metadata,threads:activeDirectory(entries),known:rows,archived};
  }

  async function resolveThread(reference) {
    const data=await catalog();
    const value=String(reference||"").trim();
    if(uuid.test(value) && !data.known.some(r=>r.id.toLowerCase()===value.toLowerCase()) && !data.archived.has(value.toLowerCase()) && findRolloutFile(value)) {
      return {id:value,thread_name:null,...activeDirectory([{thread_id:value}])[0]};
    }
    const row=resolveActive(data.threads,reference);
    return {...row,id:row.thread_id,thread_name:row.title};
  }

  async function listThreads({query="",limit,offset=0,include_internal=false}={}) {
    const {threads,catalogSource,catalogWarning}=await catalog(include_internal===true);
    const q=String(query).trim().toLowerCase(), start=integer(offset,"offset",0);
    const filtered=threads.filter(r=>(r.thread_id+" "+r.title).toLowerCase().includes(q));
    const count=limit===undefined?filtered.length:integer(limit,"limit",1);
    return {total:filtered.length,catalog_source:catalogSource,catalog_warning:catalogWarning,offset:start,
      next_offset:start+count<filtered.length?start+count:null,threads:filtered.slice(start,start+count)};
  }

  async function readThread({ thread, path_only = false, ...page } = {}) {
    const resolved = await resolveThread(thread);
    const file = findRolloutFile(resolved.id);
    const location = {thread_id:resolved.id, title:resolved.title, needs_id:resolved.needs_id, label:resolved.label, rollout_found:Boolean(file), rollout_path:file};
    if (path_only === true || !file) return {...location, messages:[]};
    return {...location, ...await readHistoryPage(file, page)};
  }

  const directory = options.stateDirectory || path.join(codexHome, "codex-bridge");
  const handoffs = createHandoffStore(directory);
  const connect = options.connectCodexServer || (cwd => openCodexServer({
    invocation: resolveCodexInvocation(["app-server", "--stdio"]), codexHome, cwd,
  }));
  const wakeQueue = options.wakeQueue || (!options.queueRunner && (args => wakeCodexQueue(args, connect,
    async thread => (await readThread({ thread, limit: 1, trackActivity: true })).activity)));
  const store = createTurnStore({directory,resolveThread,findRolloutFile,readThread,queueRunner,wakeQueue,pollMs,stallMs,wakeGraceMs:options.wakeGraceMs,queuedTimeoutMs:options.queuedTimeoutMs??180000,branchRunner:options.branchRunner});
  const {trackCreation, ...turns} = store;
  function createThread(args) {
    const track = args.source && (first => trackCreation(first, args.source, args.suppressReturn));
    return createCodexThread(args, connect, undefined, track || undefined);
  }
  return {resolveThread,listThreads,readThread,createThread,...turns,...handoffs};
}
