import { statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { activeDirectory, resolveActive } from "../addresses.mjs";
import { integer, readHistoryPage } from "../history.mjs";
import { manualDesktop } from "./manual-desktop.mjs";
import { DatabaseSync } from "node:sqlite";
import { nativeCliTurns } from "./native-cli-turns.mjs";
import { publicText } from "./workbuddy-cli.mjs";

export function workBuddyMessage(record) {
  const provider = record?.providerData;
  if (record?.type !== "message" || !["user", "assistant"].includes(record.role) ||
      provider?.isCompactInternal || provider?.skipRun || provider?.agent === "compact") return null;
  if (!Array.isArray(record.content)) return null;
  const text = publicText(record);
  const date = new Date(record.timestamp);
  return text ? { role: record.role, text, timestamp: Number.isFinite(record.timestamp) && Number.isFinite(date.getTime()) ? date.toISOString() : null } : null;
}

async function entries(dir) {
  try { return await readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

async function firstPrompt(file) {
  const handle = await open(file);
  try {
    for await (const line of handle.readLines()) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const message = workBuddyMessage(record);
      if (message?.role === "user") return message.text;
    }
    return null;
  } finally { await handle.close(); }
}

export function createWorkBuddyAdapter(options = {}) {
  const ai = path.join(homedir(), ".workbuddy-ai");
  const home = options.workbuddyHome ?? (statSync(path.join(ai, "workbuddy.db"), { throwIfNoEntry: false }) ? ai : path.join(homedir(), ".workbuddy"));
  const root = path.join(home, "projects");
  const database = path.join(home, "workbuddy.db");
  const exe = options.workbuddyExecutable ?? process.env.AGENT_MESH_WORKBUDDY_EXE ??
    (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "WorkBuddyAI", "WorkBuddyAI.exe"));
  const desktop = manualDesktop(
    "workbuddy",
    exe,
    "https://copilot.tencent.com/work/",
    options.launchDesktop,
    "未检测到 WorkBuddy 官方 CLI（codebuddy-lite-wb.mjs）。Mesh Harness 采用按需安装策略（不预装三方 CLI）；如需自动向 WorkBuddy 发消息，请先征得用户同意后安装或更新 WorkBuddy 客户端，或手动打开客户端发送。"
  );
  const cli = options.workbuddyCli ?? process.env.AGENT_MESH_WORKBUDDY_CLI ??
    (exe && path.join(path.dirname(exe), "resources", "app.asar.unpacked", "cli", "dist", "codebuddy-lite-wb.mjs"));
  const installedCli = cli && path.isAbsolute(cli) && statSync(cli, { throwIfNoEntry: false })?.isFile();
  const turns = (installedCli || options.workbuddyRunner) && statSync(database, { throwIfNoEntry: false })?.isFile()
    && nativeCliTurns(options, "workbuddy", cli, home);
  async function directory() {
    const rows = [];
    let sessions;
    if (statSync(database, { throwIfNoEntry: false })?.isFile()) {
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        sessions = new Map(db.prepare(`SELECT id, title, custom_title, cwd, updated_at, status, transport
          FROM sessions WHERE deleted_at IS NULL AND COALESCE(status,'') NOT IN ('archived','deleted')
          AND COALESCE(is_background_automation,0)=0`).all().map(row => [row.id, row]));
      } finally { db.close(); }
    }
    for (const project of await entries(root)) {
      if (!project.isDirectory()) continue;
      const folder = path.join(root, project.name);
      for (const file of await entries(folder)) {
        if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
        const log = path.join(folder, file.name);
        const id = file.name.slice(0, -6);
        if (!id) continue;
        try {
          const native = sessions?.get(id);
          if (sessions && !native) continue;
          const title = native?.custom_title || native?.title || await firstPrompt(log);
          if (title) rows.push({ harness: "workbuddy", thread_id: id, title,
            updated_at: native?.updated_at ? new Date(native.updated_at).toISOString() : (await stat(log)).mtime.toISOString(),
            ...(native && { cwd: native.cwd, status: native.status, transport: native.transport }), rollout_path: log });
        } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
    }
    return activeDirectory(rows).sort((a,b) => b.updated_at.localeCompare(a.updated_at) || a.thread_id.localeCompare(b.thread_id));
  }
  async function resolveThread(ref) {
    const rows = await directory();
    const byId = rows.filter(row => row.thread_id === ref);
    if (byId.length > 1) throw Error("WorkBuddy 会话 ID 重复：" + ref);
    return byId[0] ?? resolveActive(rows, ref);
  }
  return { ...desktop, resolveThread,
    ...(turns && { send: turns.send, getTurnStatus: turns.getTurnStatus, markReturn: turns.markReturn,
      pendingReturns: turns.pendingReturns, close: turns.close, transportOnline: () => null }),
    isAvailable: () => desktop.isAvailable() || Boolean(statSync(root, { throwIfNoEntry: false })?.isDirectory()),
    async listThreads({ query = "", offset = 0, limit } = {}) {
      const needle = String(query).toLowerCase();
      const rows = (await directory()).filter(r => (r.raw_title + " " + r.thread_id).toLowerCase().includes(needle));
      const start = integer(offset, "offset", 0);
      const end = start + (limit == null ? rows.length : integer(limit, "limit", 1));
      return { threads: rows.slice(start, end).map(({ rollout_path, ...row }) => row),
        total: rows.length, offset: start, next_offset: end < rows.length ? end : null };
    },
    async readThread({ thread, path_only, ...args }) {
      const row = await resolveThread(thread);
      return { ...row, rollout_found: true, ...(path_only ? { messages: [] } : await readHistoryPage(row.rollout_path, args, workBuddyMessage)) };
    }
  };
}
