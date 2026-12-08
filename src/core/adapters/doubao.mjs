import path from "node:path";
import { activeDirectory, resolveActive } from "../addresses.mjs";
import { integer } from "../history.mjs";
import { manualDesktop } from "./manual-desktop.mjs";
import { doubaoCache } from "./doubao-directory.mjs";
import { cliDirectory, historyPage, invalidateCliDirectory, invokeCli, isSessionId, officialCli, transcript } from "./doubao-cli.mjs";
import { nativeCliTurns } from "./native-cli-turns.mjs";

export function createDoubaoAdapter(options = {}) {
  const base = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "DoubaoWork");
  const executable = options.doubaoExecutable ?? process.env.AGENT_MESH_DOUBAO_EXE ??
    (base && path.join(base, "Application", "app", "DoubaoWork.exe"));
  const root = options.doubaoUserData ?? (base && path.join(base, "User Data"));
  const desktop = manualDesktop(
    "doubao",
    executable,
    "https://www.doubao.com/work",
    options.launchDesktop,
    "未检测到豆包官方 CLI（doubao.exe）。Mesh Harness 采用按需安装策略（不预装体积较大的三方 CLI）；如需自动向豆包发消息，请先征得用户同意后安装豆包官方 CLI，或手动打开豆包桌面端发送。"
  );
  const exe = officialCli(options);
  const run = options.doubaoRunner ?? (exe && ((args, input) => invokeCli(exe, args, input)));
  const turns = run && nativeCliTurns(options, "doubao", exe);
  let online = run ? null : false;
  let currentLookup;
  async function loadCatalog(requiredId, localDirectoryOnly = false) {
    let cliError;
    if (run && !localDirectoryOnly) {
      try {
        const rows = activeDirectory(await cliDirectory(run, {requiredId}));
        online = true;
        return { rows, source: "doubao_cli", hasMore: false };
      } catch (error) { cliError = error.message; online = false; }
    }
    try {
      const data = await doubaoCache(root);
      if (!data) return { rows: [], cliError, reason: cliError ?? "未找到豆包桌面端的会话目录缓存。" };
      const rows = activeDirectory(data.conversations.filter(c => c?.conversation_status === 1 && /^\d+$/.test(c.conversation_id))
        .map(c => ({ harness: "doubao", thread_id: c.conversation_id, title: typeof c.name === "string" ? c.name : "",
          updated_at: /^\d{10}$/.test(c.update_time) ? new Date(Number(c.update_time) * 1000).toISOString() : null })));
      rows.sort((a,b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
      return { rows, hasMore: data.hasMore === true, cliError };
    } catch (error) { return { rows: [], cliError, reason: error.message }; }
  }
  async function catalog() {
    if (!currentLookup) currentLookup = loadCatalog().finally(() => { currentLookup = null; });
    return currentLookup;
  }
  async function resolveThread(ref) {
    const { rows, reason, cliError } = run && isSessionId(ref) ? await loadCatalog(ref) : await catalog();
    if (cliError) throw Object.assign(Error(`豆包官方 CLI 校验会话目录失败：${cliError}`), { code: "THREAD_UNAVAILABLE" });
    if (reason) throw Object.assign(Error(reason), { code: "THREAD_UNAVAILABLE" });
    if (!isSessionId(ref)) return resolveActive(rows, ref);
    const row = rows.find(row => row.thread_id === ref);
    if (!row) throw Object.assign(Error("豆包会话 ID 不在活跃目录中。"), { code: "THREAD_UNAVAILABLE" });
    return row;
  }
  return { ...desktop, resolveThread, isAvailable: () => Boolean(run) || desktop.isAvailable(),
    transportOnline: () => online,
    ...(turns && {
      send: turns.send, pendingReturns: turns.pendingReturns, markReturn: turns.markReturn,
      getTurnStatus: turns.getTurnStatus, close: turns.close,
      async createThread({ message, open_desktop = false, wait = false, model, timeout_sec = 900, source, suppressReturn } = {}) {
        if (typeof message !== "string" || !message.trim() || typeof open_desktop !== "boolean") throw Error("Invalid first message or open_desktop.");
        if (typeof wait !== "boolean") throw Error("wait 必须为布尔值。");
        if (model !== undefined && (typeof model !== "string" || !model.trim() || model.includes("\0") || model.trim().startsWith("-")))
          throw Error("model 需要填写豆包 CLI 支持的模型 ID 或名称。");
        if (!Number.isInteger(timeout_sec) || timeout_sec < 1 || timeout_sec > 3600) throw Error("timeout_sec 必须在 1 到 3600 秒之间。");
        try { await cliDirectory(run); }
        catch (error) {
          online = false;
          return { ...await desktop.createThread({ message, open_desktop }), reason: error.message };
        }
        if (open_desktop) await desktop.createThread({ message, open_desktop: true });
        online = true;
        const turn = await turns.create({message, model: model?.trim(), open_desktop, wait, timeoutSec: timeout_sec, source, suppressReturn});
        if (turn.thread_id) invalidateCliDirectory(run);
        return turn;
      }
    }),
    async listThreads({ offset = 0, limit, query = "", localDirectoryOnly = false } = {}) {
      const { rows, reason, hasMore, source, cliError } = localDirectoryOnly ? await loadCatalog(undefined, true) : await catalog();
      const needle = String(query).toLowerCase();
      const matches = rows.filter(r => (r.raw_title + " " + r.thread_id).toLowerCase().includes(needle));
      const start = integer(offset, "offset", 0);
      const end = start + (limit == null ? matches.length : integer(limit,"limit",1));
      return { threads: matches.slice(start,end), total: matches.length, offset: start, next_offset: end < matches.length ? end : null,
        source: source ?? "local_directory_snapshot", discovery_available: !reason, ...(cliError && { cli_error: cliError }),
        ...(reason ? { reason } : { cache_has_more: hasMore }) };
    },
    async readThread({ thread, path_only, ...args }) {
      const row = await resolveThread(thread);
      if (run) {
        if (path_only) return { ...row, rollout_path: null, rollout_found: false, messages: [], reason: "CLI exports history on demand." };
        let history;
        try { history = await transcript(run, row.thread_id); }
        catch (error) {
          online = false;
          return { ...row, history_available: false, rollout_found: false, messages: [], reason: error.message };
        }
        online = true;
        return { ...row, source: "doubao_cli", rollout_found: false, history_available: true, ...historyPage(history, args) };
      }
      return { ...row, rollout_found: false, history_available: false, messages: [],
        reason: "This directory snapshot contains conversation metadata. No verified message transcript is available." };
    }
  };
}
