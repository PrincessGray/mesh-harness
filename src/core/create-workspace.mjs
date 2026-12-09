import { mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export function absoluteDirectory(value) {
  // On Windows a single leading slash is relative to the current drive.
  return typeof value === "string" && path.isAbsolute(value) &&
    (process.platform !== "win32" || /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(value));
}

export function defaultWorkspace(home = homedir(), env = process.env) {
  return env.AGENT_MESH_DEFAULT_WORKSPACE || path.join(home, ".mesh-harness", "workspace");
}

export async function createWorkspace(explicit, source, fallback = defaultWorkspace()) {
  if (explicit !== undefined) {
    if (!absoluteDirectory(explicit) || !(await stat(explicit)).isDirectory()) throw Error("cwd 必须是已有目录的绝对路径");
    return {cwd: path.normalize(explicit)};
  }

  if (absoluteDirectory(source?.cwd)) {
    try {
      if ((await stat(source.cwd)).isDirectory()) {
        return {cwd: path.normalize(source.cwd), project_id: source.project_id};
      }
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    }
  }

  if (!absoluteDirectory(fallback)) throw Error("AGENT_MESH_DEFAULT_WORKSPACE 必须是绝对目录路径");
  await mkdir(fallback, {recursive: true, mode: 0o700});
  return {cwd: path.normalize(fallback)};
}
