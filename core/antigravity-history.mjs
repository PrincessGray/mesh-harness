import {DatabaseSync, backup} from "node:sqlite";
import {mkdir, lstat} from "node:fs/promises";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {uuid} from "./addresses.mjs";

// Online backup includes committed WAL pages. Pin one read transaction so the
// reported high-water mark and the copied pages describe the same trajectory.
export async function cloneConversation(parentId, conversationsDir, privateData) {
  if (!uuid.test(parentId)) throw Error("无效的 Antigravity 主会话编号");
  const file = path.join(conversationsDir, parentId + ".db");
  const info = await lstat(file).catch(err => {
    if (err.code === "ENOENT") throw Error("Antigravity 主会话的完整历史数据库不存在");
    throw err;
  });
  if (!info.isFile()) throw Error("Antigravity 主会话数据库必须是普通文件");
  const sessionId = randomUUID();
  const folder = path.join(privateData, "conversations");
  await mkdir(folder);
  const copy = path.join(folder, sessionId + ".db");
  const source = new DatabaseSync(file, {readOnly:true});
  let cutoff;
  try {
    source.exec("PRAGMA busy_timeout=3000; BEGIN");
    if (!source.prepare("SELECT 1 FROM trajectory_meta WHERE cascade_id=?").get(parentId)) {
      throw Error("Antigravity 主会话与历史库标识不一致");
    }
    const row = source.prepare("SELECT COUNT(*) AS step_count, MAX(idx) AS last_step_index FROM steps").get();
    cutoff = {kind:"antigravity_trajectory", ...row, captured_at:new Date().toISOString()};
    await backup(source, copy);
  } finally {
    source.close();
  }
  // The filenames and cascade ID identify the session to ACP. Keep the native
  // trajectory ID, step payloads, compaction records and metadata intact.
  const fork = new DatabaseSync(copy);
  try {
    fork.prepare("UPDATE trajectory_meta SET cascade_id=? WHERE cascade_id=?").run(sessionId, parentId);
  } finally {
    fork.close();
  }
  return {sessionId, cutoff};
}
