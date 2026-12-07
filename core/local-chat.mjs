import { mkdirSync, openSync, closeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

export function openChatDb(
  name,
  dataDir = path.join(
    process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    "codex-bridge",
  ),
) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, name);
  closeSync(openSync(file, "a", 0o600));
  const db = new DatabaseSync(file);
  db.exec(
    "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;",
  );
  return db;
}

export function requiredText(value, label, max = 256) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error("无效的 " + label);
  return value.trim();
}

const pending = new Set([
  "dispatching",
  "queued",
  "running",
  "branch",
  "native_queued",
  "native_running",
]);
const waitingForHuman = new Set(["awaiting_approval","awaiting_input","waiting_approval","requires_approval"]);
export async function awaitChatReply(bridge, request, signal, {holdForApproval=false}={}) {
  signal.throwIfAborted();
  let turn = await bridge.sendMessage({ ...request, mode: "chat", wait: true });
  while ((pending.has(turn?.status) || (holdForApproval && waitingForHuman.has(turn?.status))) && turn.turn_id) {
    await sleep(500, undefined, { signal });
    turn = await bridge.getTurnStatus({
      turnId: turn.turn_id,
      harness: request.harness,
    });
  }
  signal.throwIfAborted();
  const reply = turn?.reply ?? turn?.final_reply;
  if (
    turn?.status !== "completed" ||
    typeof reply !== "string" ||
    !reply.trim()
  ) {
    throw new Error(turn?.error || "会话没有返回最终回复");
  }
  return reply;
}
