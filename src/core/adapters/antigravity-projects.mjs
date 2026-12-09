import {createHash, randomUUID} from "node:crypto";
import {closeSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync} from "node:fs";
import {readdir, readFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {absoluteDirectory} from "../create-workspace.mjs";

function defaultProjectsDir() { return path.join(os.homedir(), ".gemini", "config", "projects"); }
const routeName = "AgentMesh Route";
const isProject = file => file.isFile() && file.name.endsWith(".json");

export function antigravityFolderUri(cwd, windows = process.platform === "win32") {
  const href = pathToFileURL(cwd, {windows}).href;
  // VS Code encodes just the drive colon; keep the URL API's escaping for the rest.
  return windows ? href.replace(/^file:\/\/\/([a-z]):\//i,
    (_, drive) => "file:///" + drive.toLowerCase() + "%3A/") : href;
}

function parseProject(filename, raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return null; }
  if (typeof data?.id !== "string" || !data.id) return null;
  const folders = [];
  const resources = data.projectResources?.resources;
  for (const resource of Array.isArray(resources) ? resources : []) {
    if (typeof resource?.folderUri !== "string") continue;
    try { folders.push(fileURLToPath(resource.folderUri)); }
    catch { /* Non-file resources have no local directory. */ }
  }
  return {id:data.id, name:data.name || "", folders, path:filename};
}

export async function readAntigravityProjects(projectsDir = defaultProjectsDir()) {
  let files;
  try { files = await readdir(projectsDir, {withFileTypes:true}); }
  catch (err) { if (err.code === "ENOENT" || err.code === "ENOTDIR") return []; throw err; }
  const projects = [];
  for (const file of files.filter(isProject)) {
    const filename = path.resolve(projectsDir, file.name);
    try {
      const project = parseProject(filename, await readFile(filename, "utf8"));
      if (project) projects.push(project);
    } catch (err) { if (err.code !== "ENOENT") throw err; }
  }
  return projects;
}

function readProjectsSync(projectsDir) {
  let files;
  try { files = readdirSync(projectsDir, {withFileTypes:true}); }
  catch (err) { if (err.code === "ENOENT") return []; throw err; }
  const projects = [];
  for (const file of files.filter(isProject)) {
    const filename = path.resolve(projectsDir, file.name);
    try {
      const project = parseProject(filename, readFileSync(filename, "utf8"));
      if (project) projects.push(project);
    } catch (err) { if (err.code !== "ENOENT") throw err; }
  }
  return projects;
}

function workspaceMatches(projects, cwd) {
  const matches = [];
  if (cwd && path.isAbsolute(cwd)) {
    for (const project of projects) {
      let depth = -1;
      for (const folder of project.folders) {
        const relative = path.relative(folder, cwd);
        if (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
          depth = Math.max(depth, path.resolve(folder).length);
      }
      if (depth >= 0) matches.push({project, depth});
    }
  }
  return matches.sort((a,b) => b.depth - a.depth);
}

export function projectForWorkspace(projects, cwd, preferredId) {
  const matches = workspaceMatches(projects, cwd);
  const preferred = matches.find(m => m.project.id === preferredId);
  if (preferred) return preferred.project;
  if (matches.length && matches[0].depth !== matches[1]?.depth) return matches[0].project;
  const defaults = projects.filter(p => p.name === routeName);
  return defaults.length === 1 ? defaults[0] : null;
}

function existingProject(projects, cwd, name) {
  const matches = workspaceMatches(projects, cwd);
  const best = matches.filter(m => m.depth === matches[0].depth).map(m => m.project);
  if (best.length === 1) return best[0];
  const named = name ? (best.length ? best : projects).filter(p => p.name === name) : [];
  if (named.length === 1) return named[0];
  if (best.length || named.length) throw Error("Antigravity 项目匹配不唯一，请先在桌面确认工作区");
  return null;
}

// UUIDv5 (URL namespace). Concurrent creators of the same workspace publish to
// one filename. The reserved route name has one identity even if its path moves.
function projectId(cwd, name) {
  const folder = process.platform === "win32" ? cwd.toLowerCase() : cwd;
  const key = name === routeName ? "default" : "folder:" + folder;
  const id = createHash("sha1").update(Buffer.from("6ba7b8119dad11d180b400c04fd430c8","hex"))
    .update("urn:mesh-harness:antigravity-project:" + key).digest().subarray(0,16);
  id[6] = (id[6] & 15) | 0x50;
  id[8] = (id[8] & 63) | 0x80;
  return id.toString("hex").replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
}

export function ensureAntigravityProject({projectsDir = defaultProjectsDir(), cwd, name} = {}) {
  if (!absoluteDirectory(cwd)) throw Error("Antigravity 工作区必须是本机绝对目录路径");
  if (name !== undefined && (typeof name !== "string" || !name.trim())) throw Error("Antigravity 项目名称不能为空");
  cwd = path.resolve(cwd);
  name = name?.trim();
  const existing = existingProject(readProjectsSync(projectsDir), cwd, name);
  if (existing) return {...existing, created:false};

  mkdirSync(cwd, {recursive:true, mode:0o700});
  mkdirSync(projectsDir, {recursive:true, mode:0o700});
  const id = projectId(cwd, name);
  const filename = path.resolve(projectsDir, id + ".json");
  const folderUri = antigravityFolderUri(cwd);
  const project = {id, name:name || path.basename(cwd) || routeName,
    projectResources:{resources:[{folderUri}]},
    permissionGrants:{v2Migrated:true}, settings:{}, isWorkspaceOnly:false};
  const temp = path.join(projectsDir, "." + randomUUID() + ".tmp");
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(project, null, 2) + "\n"); }
    finally { closeSync(fd); }
    // Linking publishes the complete file atomically without replacing another
    // writer's file or a user's existing grants; rename() permits replacement.
    try { linkSync(temp, filename); }
    catch (err) {
      if (err.code !== "EEXIST") throw err;
      const winner = existingProject(readProjectsSync(projectsDir), cwd, name);
      if (winner) return {...winner, created:false};
      throw Error("Antigravity 项目文件已被占用，未覆盖原文件：" + filename);
    }
  } finally { unlinkSync(temp); }
  return {id, name:project.name, folders:[cwd], path:filename, created:true};
}
