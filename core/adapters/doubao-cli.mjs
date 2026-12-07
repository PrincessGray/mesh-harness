import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { integer } from "../history.mjs";

export const isSessionId = id => typeof id === "string" && /^\d+$/.test(id);

export function officialCli(options) {
  const base = process.env.LOCALAPPDATA;
  const exe = options.doubaoCli ?? process.env.AGENT_MESH_DOUBAO_CLI ??
    (base && path.join(base, "doubao_cli", "app", "current", "doubao.exe"));
  return exe && path.isAbsolute(exe) && statSync(exe, { throwIfNoEntry: false })?.isFile() ? exe : null;
}

const directoryCache = new WeakMap();
const directoryTtlMs = 15_000;
const networkErrors = new Set(["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND"]);

// The CLI may print headers or request bodies. Classify diagnostics without returning raw output.
function cliFailure(error, diagnostic) {
  const exit = Number.isInteger(error?.code) ? `（退出码 ${error.code}）` : "";
  let code = error?.code;
  let message;
  const networkCode = /\b(ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENOTFOUND)\b/i.exec(diagnostic)?.[1].toUpperCase();
  if (error?.killed || code === "ETIMEDOUT" || /timed?\s*out|timeout|请求超时/i.test(diagnostic)) {
    code = "ETIMEDOUT";
    message = "豆包官方 CLI 请求超时";
  } else if (code === "EACCES" || /\b(?:403|forbidden)\b|permission denied|权限不足/i.test(diagnostic)) {
    code = "EACCES";
    message = "豆包官方 CLI 权限不足，请检查当前账号与会话权限";
  } else if (/\b401\b|unauthenticated|unauthorized|not logged in|log[ -]?in (?:first|required)|auth(?:entication)?[_ ](?:required|failed)|请先登录|登录已过期/i.test(diagnostic)) {
    code = "AUTH_REQUIRED";
    message = "豆包官方 CLI 尚未登录或登录已失效，请重新登录";
  } else if (networkCode || networkErrors.has(code) || /connection reset|网络连接中断/i.test(diagnostic)) {
    code = networkCode ?? (networkErrors.has(code) ? code : "ECONNRESET");
    message = `豆包官方 CLI 网络连接失败（${code}）`;
  } else if (exit) {
    message = "豆包官方 CLI 异常退出";
  } else {
    message = code ? `豆包官方 CLI 执行失败（${code}）` : "豆包官方 CLI 返回错误";
  }
  return Object.assign(Error(message + exit), { code });
}

export function invokeCli(exe, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, { windowsHide: true, encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024, timeout: input === undefined ? 90000 : 15 * 60 * 1000 },
    (error, stdout, stderr) => {
      if (error) return reject(cliFailure(error, stderr + "\n" + stdout));
      try {
        const result = JSON.parse(stdout.replace(/^\uFEFF/, ""));
        if (result?.is_error === true) return reject(cliFailure(null, JSON.stringify(result.error ?? result.message ?? result.result)));
        resolve(result);
      } catch { reject(Error("豆包官方 CLI 返回了无效的 JSON。")); }
    });
    child.stdin.on("error", () => {}); // exit status also covers early termination
    child.stdin.end(input, "utf8");
  });
}

async function fetchDirectory(run) {
  const listArgs = ["--list", "--all", "--json"];
  let list;
  try {
    list = await run(listArgs);
  } catch (error) {
    if (!(Number.isInteger(error.code) && error.code !== 0) && !networkErrors.has(error.code)) throw error;
    list = await run(listArgs);
  }
  if (list?.is_error !== false || list.result?.has_more !== false || !Array.isArray(list.result?.sessions))
    throw Error("豆包官方 CLI 未返回完整的活跃会话目录。");
  return list.result.sessions.map(s => {
    if (!isSessionId(s?.session_id)) throw Error("豆包官方 CLI 返回了无效的会话 ID。");
    return { harness: "doubao", thread_id: s.session_id, title: s.title, updated_at: s.updated_at };
  });
}

export function invalidateCliDirectory(run) {
  directoryCache.delete(run);
}

export function cliDirectory(run, { fresh = false, requiredId } = {}) {
  const cached = directoryCache.get(run);
  if (!fresh && cached && Date.now() < cached.expiresAt) {
    // A detached worker may have created a session since this process listed it.
    if (!requiredId || !cached.rows || cached.rows.some(row => row.thread_id === requiredId)) return cached.promise;
  }

  // Concurrent readers share the pending lookup. Start the TTL once a complete directory arrives.
  const entry = { expiresAt: Infinity };
  entry.promise = fetchDirectory(run).then(rows => {
    entry.rows = rows;
    entry.expiresAt = Date.now() + directoryTtlMs;
    return rows;
  }, error => {
    if (directoryCache.get(run) === entry) directoryCache.delete(run);
    throw error;
  });
  directoryCache.set(run, entry);
  return entry.promise;
}

export async function transcript(run, id) {
  if (!isSessionId(id)) throw Error("豆包会话 ID 无效。");
  const rows = await run(["--export", id]);
  if (!Array.isArray(rows) || rows.some(row => typeof row?.query !== "string" || typeof row.response !== "string"))
    throw Error("豆包官方 CLI 导出的会话记录格式不受支持。");
  return rows;
}

export function historyPage(rows, { limit = 8, before, start, query = "" }) {
  const size = integer(limit, "limit", 1, 200);
  if (before !== undefined && start !== undefined) throw Error("before 和 start 只能传一个");
  const low = start === undefined ? 1 : integer(start, "start", 1);
  const high = before === undefined ? Infinity : integer(before, "before", 1);
  const all = [];
  for (const row of rows) for (const [role, text] of [["user", row.query], ["assistant", row.response]]) {
    if (text) all.push({ role, text, message_number: all.length + 1, timestamp: null });
  }
  const needle = String(query).trim().toLowerCase();
  const hits = all.filter(m => m.text.toLowerCase().includes(needle));
  const range = hits.filter(m => m.message_number >= low && m.message_number < high);
  const messages = start === undefined ? range.slice(-size) : range.slice(0, size);
  const first = messages[0]?.message_number, last = messages.at(-1)?.message_number;
  return { total_messages: all.length, matching_messages: hits.length, messages,
    next_before: hits[0]?.message_number < first ? first : null,
    next_start: hits.at(-1)?.message_number > last ? last + 1 : null };
}

// Issuing the write is a one-way boundary. A timeout or unverifiable acknowledgment
// must never trigger another prompt, including after a worker restart.
export async function deliverCli(run, root, id, prompt, model) {
  if (Buffer.byteLength(prompt, "utf8") > 1048576 || Array.from(prompt).length > 262144)
    throw Error("消息超过豆包官方 CLI 的输入长度限制。");
  const before = id ? await transcript(run, id) : [];
  await mkdir(root, { recursive: true });
  let cwd = id ? path.join(root, id) : await mkdtemp(path.join(root, "new-"));
  // A new session gets its native ID only after its first prompt. Keep its
  // original working directory on later resumes, including after a restart.
  if (id) {
    try {
      const folder = await readFile(path.join(root, id + ".cwd"), "utf8");
      if (!/^new-[a-zA-Z0-9]+$/.test(folder)) throw Error("保存的豆包工作目录无效。");
      cwd = path.join(root, folder);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  await mkdir(cwd, { recursive: true });
  // A task can be archived while queued. Exporting its history alone does not
  // establish that it is still an active destination for --resume.
  if (id && !(await cliDirectory(run, { fresh: true })).some(row => row.thread_id === id))
    throw Object.assign(Error("豆包会话已不在活跃目录中。"), { code: "THREAD_UNAVAILABLE" });
  let confirmedId;
  try {
    const receipt = await run(["-C", cwd, ...(id ? ["--resume", id] : []), ...(model ? ["--model", model] : []),
      "--permission-mode", "ask_always", "-p", "-", "--output-format", "json"], prompt);
    if (receipt?.is_error !== false || !isSessionId(receipt.session_id) || (id && receipt.session_id !== id))
      throw Error("豆包未确认向指定会话的投递。");
    confirmedId = receipt.session_id;
    if (!id) await writeFile(path.join(root, confirmedId + ".cwd"), path.basename(cwd), { flag: "wx" });
    const after = await transcript(run, receipt.session_id);
    if (after.length <= before.length || before.some((r, i) => r.query !== after[i].query || r.response !== after[i].response))
      throw Error("投递期间豆包会话记录发生了变化。");
    const matches = after.slice(before.length).filter(r => r.query === prompt);
    if (matches.length !== 1 || !matches[0].response.trim()) throw Error("无法从豆包会话记录中确认本次回复。");
    return { thread_id: receipt.session_id, reply: matches[0].response, native_turn_id: receipt.message_id };
  } catch (error) {
    throw Object.assign(error, { code: "DELIVERY_UNCERTAIN", thread_id: confirmedId });
  } finally {
    if (!id) invalidateCliDirectory(run);
  }
}
