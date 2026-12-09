import {readdir, readFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";

export async function readAntigravityProjects(projectsDir = path.join(os.homedir(), ".gemini", "config", "projects")) {
  let files;
  try { files = await readdir(projectsDir, {withFileTypes:true}); }
  catch (err) { if (err.code === "ENOENT" || err.code === "ENOTDIR") return []; throw err; }

  const projects = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    let data;
    try { data = JSON.parse(await readFile(path.join(projectsDir, file.name), "utf8")); }
    catch (err) { if (err instanceof SyntaxError || err.code === "ENOENT") continue; throw err; }
    if (typeof data?.id !== "string" || !data.id) continue;
    const folders = [];
    const resources = data.projectResources?.resources;
    for (const resource of Array.isArray(resources) ? resources : []) {
      if (typeof resource?.folderUri !== "string") continue;
      try { folders.push(fileURLToPath(resource.folderUri)); }
      catch { /* Non-file project resources cannot match a local workspace. */ }
    }
    projects.push({id:data.id, name:data.name || "", folders});
  }
  return projects;
}

export function projectForWorkspace(projects, cwd, preferredId) {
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
  // An inherited project ID disambiguates overlapping projects only if its folder actually matches.
  const preferred = matches.find(m => m.project.id === preferredId);
  if (preferred) return preferred.project;
  matches.sort((a,b) => b.depth - a.depth);
  if (matches.length && matches[0].depth !== matches[1]?.depth) return matches[0].project;
  const defaults = projects.filter(p => p.name === "AgentMesh Route");
  return defaults.length === 1 ? defaults[0] : null;
}
