import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {setTimeout as delay} from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {createAntigravityAdapter} from "./antigravity.mjs";
import {defaultWorkspace, absoluteDirectory} from "../create-workspace.mjs";
import {defaultRouteProject, ensureAntigravityProject, matchWorkspaceProject, readAntigravityProjects} from "./antigravity-projects.mjs";
import {uuid} from "../addresses.mjs";

const run = promisify(execFile);
const win = process.platform === "win32";
const bin = win ? path.join(os.homedir(), "AppData", "Local", "Programs", "antigravity", "resources", "bin", "language_server.exe") : "agentapi";
const cliOptions = {timeout:25000, maxBuffer:128000, windowsHide:true};

function rpcUrl(address) {
  let url;
  try { url = new URL(address.includes("://") ? address : "http://" + address); } catch {}
  if (!url || !["http:", "https:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    return null;
  }
  return new URL("/product.v1.ConversationService/CreateConversation", url);
}

async function createViaRpc(url, token, projectId, {title,model,prompt}, request) {
  let res;
  try {
    res = await request(url, {method:"POST", redirect:"manual", signal:AbortSignal.timeout(25000),
      headers:{"Content-Type":"application/json", "Connect-Protocol-Version":"1", "x-antigravity-csrf-token":token},
      body:JSON.stringify({projectId, ...(title && {title}), ...(model && {model}), prompt:[{text:prompt}]})});
  } catch (err) {
    if (["ECONNREFUSED", "ENOTFOUND", "ENETUNREACH", "EHOSTUNREACH"].includes(err.cause?.code || err.code)) return {};
    throw Error("Antigravity 建会话回执中断，结果未确认。请先检查桌面会话列表，避免重复创建");
  }
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) return {clearHost:true};
    if (res.status === 400 || res.status === 404) return {projectRejected:true};
    if ([405, 415, 501].includes(res.status)) return {};
    throw Error("Antigravity 建会话 RPC 返回 HTTP " + res.status + "，请检查桌面宿主");
  }
  const result = await res.json().catch(() => null);
  const id = result?.conversation?.id;
  if (typeof id !== "string" || !uuid.test(id)) throw Error("Antigravity 已接收创建请求，但未返回有效会话 ID；请检查桌面会话列表");
  return {id};
}

export async function createDesktopConversation(input, {
  env = process.env, projectsDir, request = fetch, runCli = run, onWorkspaceRegistration,
} = {}) {
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  const token = env.ANTIGRAVITY_CSRF_TOKEN;
  const url = address && rpcUrl(address);
  let clearHost = Boolean(address && !url);
  let cliCwd = input.cwd;
  if (url && token) {
    const routeDirectory = defaultWorkspace(os.homedir(), env);
    const cwd = input.cwd ?? routeDirectory;
    if (!absoluteDirectory(cwd)) throw Error("Antigravity 项目工作区必须是绝对路径");

    const projects = await readAntigravityProjects(projectsDir);
    const {project: existing, ambiguous} = matchWorkspaceProject(projects, cwd, input.project_id);
    const useRoute = ambiguous || (absoluteDirectory(routeDirectory) && path.relative(cwd, routeDirectory) === "");
    const project = existing ?? ensureAntigravityProject(useRoute
      ? {projectsDir, cwd: routeDirectory, name: "AgentMesh Route"}
      : {projectsDir, cwd});
    // A successful RPC can use the new project before the desktop sidebar lists it.
    if (project.created === true) onWorkspaceRegistration?.({
      created: true, loaded: false, workspace_name: project.name, cwd: project.folders[0],
      reason: "新工作区配置已保存，重启桌面端后显示在项目列表",
    });
    if (ambiguous || (!existing && !cliCwd)) cliCwd = project.folders[0] ?? (useRoute ? routeDirectory : cwd);
    let result = await createViaRpc(url, token, project.id, input, request);
    if (project.created === true && result.projectRejected) {
      // Setup or the desktop may have registered the Route project since the first lookup.
      const route = defaultRouteProject(await readAntigravityProjects(projectsDir));
      if (route && route.id !== project.id) result = await createViaRpc(url, token, route.id, input, request);
    }
    if (result.id) return result.id;
    clearHost = result.clearHost;
  }
  const args = [...(win ? ["agentapi"] : []), "new-conversation"];
  if (input.model) args.push("--model=" + input.model);
  if (input.title) args.push("--title=" + input.title);
  args.push(input.prompt);
  // A rejected or non-local endpoint must never receive the desktop token via the fallback either.
  const cliEnv = clearHost ? Object.fromEntries(Object.entries(env).filter(([key]) =>
    !["ANTIGRAVITY_LS_ADDRESS","ANTIGRAVITY_CSRF_TOKEN"].includes(key.toUpperCase()))) : env;
  let stdout;
  try { ({stdout} = await runCli(bin, args, {...cliOptions, env:cliEnv, ...(cliCwd && {cwd:cliCwd})})); }
  catch (err) {
    const exit = Number.isInteger(err.code) ? "，退出码 " + err.code : "";
    throw Error("Antigravity agentapi 新建会话失败" + exit + "。请检查桌面宿主的登录与权限");
  }
  const match = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i.exec(stdout || "");
  if (!match) throw Error("agentapi 未返回新会话 UUID，请检查桌面会话列表");
  return match[0];
}

async function start() {
  const adapter = createAntigravityAdapter();
  const deliver = (thread, text) => run(bin,[...(win ? ["agentapi"] : []),"send-message",thread,text],cliOptions);
  let running = true;
  for (const signal of ["SIGTERM","SIGINT"]) process.once(signal, () => { running = false; });
  try {
    while (running) {
      try { await adapter.pump(deliver,createDesktopConversation); } catch (err) { console.error("mesh sidecar:", err.code || err.name); }
      await delay(700);
    }
  } finally { adapter.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await start();
