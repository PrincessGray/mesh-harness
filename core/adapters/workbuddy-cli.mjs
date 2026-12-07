import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { uuid } from "../addresses.mjs";

export const workBuddyId = id => typeof id === "string" && uuid.test(id);

export function publicText(record) {
  const parts = Array.isArray(record.content) ? record.content : [];
  let text = parts.filter(p => ["input_text","output_text"].includes(p?.type) && typeof p.text === "string")
    .map(p => p.text).join("\n").trim();
  if (record.role === "user" && text.startsWith('<system-reminder data-role="user-context">')) {
    text = /<\/system-reminder>\s*<user_query>([\s\S]*)<\/user_query>\s*$/.exec(text)?.[1]?.trim() ?? "";
  }
  return text;
}

const loginDiagnostic = /Authentication (?:required|failed)[^\r\n]{0,160}\/login/i;
const loginError = exitCode => Object.assign(
  Error(`WorkBuddy CLI 未取得有效登录态${Number.isInteger(exitCode) ? `（退出码 ${exitCode}）` : ""}，请打开 WorkBuddy 桌面端确认或重新登录；如 CLI 仍提示 /login，请按该提示登录后重试。`),
  { code: "AUTH_REQUIRED" },
);

export function workBuddyCli(exe, { home, cwd, id, prompt }) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [exe, "--resume", id, "--permission-mode", "default",
      "--tools", "", "--print", "--output-format", "json"], { cwd, env: { ...process.env, CODEBUDDY_CONFIG_DIR: home },
      windowsHide: true, timeout: 900000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve();
      if (loginDiagnostic.test(stderr) || loginDiagnostic.test(stdout)) return reject(loginError(error.code));
      const reason = error.killed ? "执行超时"
        : Number.isInteger(error.code) ? `退出码 ${error.code}` : (error.code || error.signal || "原因未知");
      reject(Error(`WorkBuddy CLI 未能确认回复（${reason}）。`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt, "utf8");
  });
}

export async function deliverWorkBuddy(run, home, id, prompt) {
  if (!workBuddyId(id)) throw Error("WorkBuddy 会话 ID 无效。");
  const db = new DatabaseSync(path.join(home, "workbuddy.db"), { readOnly: true });
  let row;
  try {
    row = db.prepare("SELECT cwd, status, transport FROM sessions WHERE id=? AND deleted_at IS NULL AND COALESCE(is_background_automation,0)=0").get(id);
  } finally { db.close(); }
  if (!row || row.transport !== "local" || !path.isAbsolute(row.cwd) || !["completed","idle"].includes(row.status))
    throw Error("WorkBuddy 需要一条空闲的本地桌面任务会话。");
  const projects = path.join(home, "projects");
  const logs = [];
  for (const project of await readdir(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const log = path.join(projects, project.name, id + ".jsonl");
    try { if ((await stat(log)).isFile()) logs.push(log); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  if (logs.length !== 1) throw Error("找不到唯一匹配的 WorkBuddy 会话记录。");
  const handle = await open(logs[0], "r");
  try {
    const before = await handle.stat();
    let launchError;
    try { await run({ home, cwd: row.cwd, id, prompt }); } catch (error) { launchError = error; }
    const after = await stat(logs[0]);
    const length = after.size - before.size;
    if (length <= 0 && launchError) throw launchError;
    if (before.ino !== after.ino || length <= 0 || length > 32 * 1024 * 1024)
      throw Error("WorkBuddy 会话记录中没有可核验的新增轮次。");
    const chunks = [];
    for await (const chunk of handle.createReadStream({ start: before.size, end: after.size - 1, autoClose: false })) chunks.push(chunk);
    const records = Buffer.concat(chunks).toString("utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const messages = records.filter(r => r.type === "message" && r.sessionId === id &&
      !r.providerData?.isCompactInternal && r.providerData?.agent !== "compact" && ["user","assistant"].includes(r.role));
    const users = messages.filter(r => r.role === "user");
    if (users.length !== 1 || publicText(users[0]) !== prompt) throw Error("无法在 WorkBuddy 会话记录中确认本次提交的消息。");
    const reply = messages.at(-1);
    if (reply?.role === "assistant" && reply.status === "incomplete" && loginDiagnostic.test(publicText(reply)))
      throw loginError();
    if (launchError || reply?.role !== "assistant" || reply.status !== "completed" ||
        reply.providerData?.skipRun || !publicText(reply))
      throw launchError ?? Error("WorkBuddy 尚未生成可核验的完整回复。");
    return { thread_id: id, reply: publicText(reply) };
  } catch (error) {
    if (error.code !== "AUTH_REQUIRED") error.code = "DELIVERY_UNCERTAIN";
    throw error;
  } finally { await handle.close(); }
}
