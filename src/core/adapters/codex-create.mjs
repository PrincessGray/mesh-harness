import { execFile, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { readCodexDesktopProject } from "./codex-desktop-projects.mjs";
import { uuid } from "../addresses.mjs";

// A private stdio client of the native desktop protocol. Keep the writer alive
// until Codex completes the first turn, even after returning the create receipt.
export function openCodexServer({ invocation, codexHome, cwd }) {
  const child = spawn(invocation.cmd, invocation.spawnArgs, {
    cwd, env: { ...process.env, CODEX_HOME: codexHome }, windowsHide: true,
    shell: false, stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  const active = new Set();
  let next = 0, released = false, failure, idleTimer, sawTurn = false;
  child.stderr.resume();
  function disconnect(error) {
    failure = error;
    clearTimeout(idleTimer);
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  }
  function finishIfIdle() {
    if (released && active.size === 0 && !child.stdin.writableEnded) child.stdin.end();
  }
  function write(frame) { child.stdin.write(JSON.stringify(frame) + "\n"); }
  child.on("error", disconnect);
  child.stdin.on("error", disconnect);
  child.once("close", code => disconnect(Error("Codex app-server 已退出（" + code + "）")));
  lines.on("line", line => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (frame.method) {
      if (frame.id != null) {
        // This non-interactive client has no approval or user-input UI.
        write({ id: frame.id, error: { code: -32601, message: "Interactive input unavailable in Mesh Harness" } });
      } else if (frame.method === "turn/started") {
        sawTurn = true;
        active.add(frame.params.turn.id);
      }
      else if (frame.method === "turn/completed") {
        sawTurn = true;
        active.delete(frame.params.turn.id);
        finishIfIdle();
      }
      return;
    }
    const request = pending.get(frame.id);
    if (!request) return;
    pending.delete(frame.id);
    if (frame.error) request.reject(Error(request.method + ": " + frame.error.message));
    else request.resolve(frame.result);
  });
  function request(method, params) {
    if (failure) return Promise.reject(failure);
    const id = ++next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error("Codex " + method + " 超时"));
      }, 15000);
      pending.set(id, { method, resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); } });
      write({ id, method, params });
    });
  }
  return {
    request,
    async initialize() {
      await request("initialize", { clientInfo: { name: "agent_mesh", version: "1" }, capabilities: { experimentalApi: true } });
      write({ method: "initialized" });
    },
    release({ resumedThread } = {}) {
      released = true;
      // A start or resume may return before turn/started. Keep stdin open while
      // the accepted turn is running, even if its notification is late.
      if (resumedThread && !sawTurn && !failure) {
        const checkIdle = async () => {
          if (!sawTurn && !failure) {
            try {
              const { thread } = await request("thread/read", { threadId: resumedThread });
              if (thread.status?.type === "active" && !sawTurn) {
                idleTimer = setTimeout(checkIdle, 1000);
                return;
              }
            } catch { /* the server may already have exited */ }
          }
          finishIfIdle();
        };
        idleTimer = setTimeout(checkIdle, 1000);
      } else finishIfIdle();
    },
  };
}

const execute = promisify(execFile);

export async function openDesktop(url) {
  const options = { windowsHide: true, timeout: 8000 };
  if (process.platform === "win32") {
    const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    await execute(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:AGENT_MESH_DESKTOP_URL"],
      { ...options, env: { ...process.env, AGENT_MESH_DESKTOP_URL: url } });
  } else {
    await execute(process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", [url], options);
  }
}

// Give Desktop the folder first. Its native flow registers the project and owns
// any trust prompt. Opening the thread during that prompt would cover it.
async function prepareDesktopWorkspace(cwd, open, launch, { codexHome, waitMs = 3000 }) {
  const url = "codex://new?path=" + encodeURIComponent(cwd);
  const lookup = () => readCodexDesktopProject(codexHome, cwd);
  let project = lookup();
  if (project.registered) return { status: "registered", url, projectId: project.projectId };
  if (!open) return { status: "skipped", url };

  try {
    await launch(url);
  } catch (error) {
    return { status: "failed", url, error: error.message };
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    project = lookup();
    if (project.registered) return { status: "registered", url, projectId: project.projectId };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: "requested", url };
    await delay(Math.min(remaining, 150));
  }
}

export async function createCodexThread({ cwd, message, title, open_desktop = true, empty = false }, connect, launch = openDesktop, trackFirstTurn, desktopOptions) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || (process.platform === "win32" && !/^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(cwd)))
    throw Error("cwd 必须是已有目录的绝对路径");
  if (!empty && (typeof message !== "string" || !message.trim())) throw Error("首条消息不能为空");
  if (typeof open_desktop !== "boolean") throw Error("open_desktop 必须是布尔值");
  if (title !== undefined && (typeof title !== "string" || !title.trim())) throw Error("标题不能为空");
  cwd = path.normalize(cwd);
  if (!(await stat(cwd)).isDirectory()) throw Error("cwd 必须是目录");
  const name = title?.trim() || Array.from((message || "群聊成员").trim().replace(/\s+/gu, " ")).slice(0, 80).join("");
  const client = connect(cwd);
  let threadId, firstTurnRequested = false;
  try {
    await client.initialize();
    const workspace = desktopOptions && await prepareDesktopWorkspace(cwd, open_desktop && !empty, launch, desktopOptions);
    const { thread } = await client.request("thread/start", {
      cwd, ephemeral: false, ...(workspace?.projectId && { projectId: workspace.projectId }),
    });
    if (!uuid.test(thread?.id) || thread.ephemeral) throw Error("Codex 未返回持久会话");
    threadId = thread.id;
    await client.request("thread/name/set", { threadId, name });
    if (empty) return {harness:"codex",status:"created",thread_id:threadId,title:name,cwd};
    firstTurnRequested = true;
    const { turn } = await client.request("turn/start", { threadId, input: [{ type: "text", text: message, text_elements: [] }] });
    if (!turn?.id) throw Error("Codex 未确认首轮消息");
    const tracking = trackFirstTurn?.({threadId, nativeTurnId:turn.id, title:name});
    // The native IDs acknowledge creation. Desktop history can index the turn later.
    const desktop = { url: `codex://threads/${threadId}`, status: "skipped" };
    if (open_desktop && workspace) {
      desktop.workspace = { status: workspace.status, url: workspace.url };
      if (workspace.error) desktop.workspace.error = workspace.error;
    }
    if (open_desktop && workspace?.status === "requested") {
      desktop.status = "awaiting_workspace";
    } else if (open_desktop) {
      try {
        await launch(desktop.url);
        desktop.status = "requested";
      } catch (error) {
        desktop.status = "failed";
        desktop.error = error.message;
      }
    }
    const receipt = { harness: "codex", status: "created", thread_id: threadId, title: name, cwd, native_turn_id: turn.id, desktop, ...tracking };
    if (workspace?.status !== "registered") {
      receipt.workspace_registration = {
        created: true, loaded: false, workspace_name: path.basename(cwd) || cwd, cwd,
        reason: "新工作区会话已就绪，重启 Codex 桌面端后即可在侧栏显示",
      };
    }
    return receipt;
  } catch (error) {
    if (threadId) throw Error("Codex 已分配会话 " + threadId + "，请先按 ID 核对再重试。" + error.message);
    throw error;
  } finally { client.release(firstTurnRequested ? { resumedThread: threadId } : undefined); }
}
