import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { uuid } from "../addresses.mjs";

const execute = promisify(execFile);

export async function enqueueCodex({ threadId, message, cwd }, codexHome, invocation) {
  const { cmd, spawnArgs } = invocation(["queue", "--resume", "--thread", threadId, "--message", message]);
  try {
    const { stdout, stderr } = await execute(cmd, spawnArgs, {
      cwd: cwd || undefined, env: { ...process.env, CODEX_HOME: codexHome },
      timeout: 30_000, windowsHide: true,
    });
    return { exitCode: 0, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (error) {
    return { exitCode: 1, stdout: error.stdout?.trim(), stderr: error.stderr?.trim() || error.message };
  }
}

export function queuedSubmissionId(stdout, threadId) {
  const receipt = /\bQueued message ([\da-f-]+) for thread ([\da-f-]+)\b/i.exec(stdout || "");
  return receipt && uuid.test(receipt[1]) && receipt[2].toLowerCase() === threadId.toLowerCase() ? receipt[1] : null;
}

// Resume only an idle conversation with our submission at the head of its native queue.
// Resume can itself drain the queue, so inspect it again before requesting a start.
export async function wakeCodexQueue({ threadId, submissionId }, connect, readActivity) {
  if (await readActivity(threadId) === "running") return "busy";
  const client = connect();
  let resumedThread;
  const first = async () => (await client.request("thread/queue/list", { threadId, limit: 1 })).data[0]?.id;
  try {
    await client.initialize();
    const head = await first();
    if (head !== submissionId) return head ? "waiting_in_queue" : "no_longer_pending";
    resumedThread = threadId;
    const { thread } = await client.request("thread/resume", { threadId, excludeTurns: true });
    if (thread.id !== threadId) throw Error("Codex 恢复了不同会话");
    if (thread.status?.type === "active") return "busy";
    if (await first() !== submissionId) return "no_longer_pending";
    await client.request("thread/queue/start", { threadId, queuedSubmissionId: submissionId });
    return "start_requested";
  } finally {
    client.release({ resumedThread });
  }
}
