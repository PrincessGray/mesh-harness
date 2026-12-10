#!/usr/bin/env node
/**
 * Mesh Harness One-Command Installer (Zero-Dependency Node 22+ ESM)
 * Auto-detects installed harnesses (Codex, Antigravity, DeepSeek Harness),
 * wires MCP / Sidecar / Plugin configs idempotently, and installs the shared Skill.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultWorkspace } from "./core/create-workspace.mjs";
import { ensureAntigravityProject } from "./core/adapters/antigravity-projects.mjs";

const pkgRoot = fileURLToPath(new URL("../", import.meta.url));
const toPosix = (p) => p.replace(/\\/g, "/");

function backupOnce(filePath, dryRun) {
  if (!fs.existsSync(filePath)) return;
  const bak = `${filePath}.before-agent-mesh.bak`;
  if (!fs.existsSync(bak) && !dryRun) {
    fs.copyFileSync(filePath, bak);
  }
}

function writeText(filePath, content, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function installSkill(sharedSkillsDir, legacyHostDirs, dryRun) {
  const dest = path.join(sharedSkillsDir, "mesh-harness");
  const entry = path.join(dest, "SKILL.md");
  if (dryRun) return entry;

  const src = path.join(pkgRoot, "skills", "mesh-harness");
  // Install a standalone copy even if a previous skill manager linked this name.
  if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(dest);
  fs.cpSync(src, dest, { recursive: true });

  // Remove only the former skill after the replacement, never the target of a link.
  const legacySkillsDirs = [sharedSkillsDir, ...legacyHostDirs.map(dir => path.join(dir, "skills"))];
  for (const dir of legacySkillsDirs) {
    const legacy = path.join(dir, "agent-mesh");
    const stat = fs.lstatSync(legacy, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) fs.unlinkSync(legacy);
    else if (stat?.isDirectory()) fs.rmSync(legacy, { recursive: true, force: true });
  }
  return entry;
}

function upsertCodexToml(raw, nodeExe, mcpScript, meshUrl) {
  const block = [
    "[mcp_servers.agent-mesh]",
    `command = '${nodeExe}'`,
    `args = ['${toPosix(mcpScript)}']`,
    ...(meshUrl ? ["", "[mcp_servers.agent-mesh.env]", `AGENT_MESH_URL = "${meshUrl}"`] : []),
  ].join("\n");

  const sectionRe = /\[mcp_servers\.agent-mesh\][\s\S]*?(?=\r?\n\[(?!mcp_servers\.agent-mesh\.)|$)/;
  if (sectionRe.test(raw)) {
    return raw.replace(sectionRe, block);
  }
  const sep = raw.trim().length ? "\n\n" : "";
  return `${raw.trimEnd()}${sep}${block}\n`;
}

function upsertDshPatchYaml(raw, pluginPath) {
  const entry = `      name: '${toPosix(pluginPath)}'`;
  const idRe = /(id:\s*agent-mesh-live\r?\n\s*)name:\s*['"]?[^\r\n'"]+['"]?/;
  if (idRe.test(raw)) {
    return raw.replace(idRe, `$1name: '${toPosix(pluginPath)}'`);
  }
  const snippet = `\n- insert:\n    - id: agent-mesh-live\n${entry}\n`;
  return `${raw.trimEnd()}${snippet}`;
}

function antigravityPermissionNote(file) {
  const rule = "mcp(agent-mesh/*)";
  const guide = `打开 Antigravity 的 /permissions，在全局 Allow 列表添加 ${rule}，即可在不同项目中使用 Mesh Harness。`;
  try {
    const config = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    const allow = config?.userSettings?.globalPermissionGrants?.allow;
    if (Array.isArray(allow) && (allow.includes(rule) || allow.includes("mcp(*)"))) return null;
  } catch (error) {
    if (error.code !== "ENOENT") return `未能读取 Antigravity 的全局权限配置。可通过 /permissions 查看全局 Allow 列表中的 ${rule}。`;
  }
  return guide;
}

function detectOnDemandClis(env = process.env) {
  const localAppData = env.LOCALAPPDATA || "";
  const doubaoCli = env.AGENT_MESH_DOUBAO_CLI || (localAppData && path.join(localAppData, "doubao_cli", "app", "current", "doubao.exe"));
  const workbuddyExe = env.AGENT_MESH_WORKBUDDY_EXE || (localAppData && path.join(localAppData, "Programs", "WorkBuddyAI", "WorkBuddyAI.exe"));
  const workbuddyCli = env.AGENT_MESH_WORKBUDDY_CLI ||
    (workbuddyExe && path.join(path.dirname(workbuddyExe), "resources", "app.asar.unpacked", "cli", "dist", "codebuddy-lite-wb.mjs"));

  return [
    {
      harness: "doubao",
      policy: "on_demand",
      cliInstalled: Boolean(doubaoCli && fs.existsSync(doubaoCli)),
      note: "不预装豆包 CLI，首次需要自动向豆包发消息时再检测并提示按需安装。",
    },
    {
      harness: "workbuddy",
      policy: "on_demand",
      cliInstalled: Boolean(workbuddyCli && fs.existsSync(workbuddyCli)),
      note: "不预装 WorkBuddy CLI，首次需要自动向 WorkBuddy 发消息时再检测并提示按需安装。",
    },
  ];
}

const execAsync = promisify(execFile);
const HOST_RESTART_SPECS = {
  codex: {
    winProcess: "Codex",
    winPackage: "OpenAI.Codex",
    winLaunch: "codex://",
    macApp: "Codex",
  },
  antigravity: {
    winProcess: "Antigravity",
    winFallbackExe: (env) => env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "antigravity", "Antigravity.exe"),
    macApp: "Antigravity",
  },
  deepseek: {
    winProcess: "DeepSeek Harness",
    winFallbackExe: (env) => env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "DeepSeek Harness", "DeepSeek Harness.exe"),
    macApp: "DeepSeek Harness",
  },
};

// Windows Store builds can use ChatGPT.exe for Desktop, while codex.exe also
// names the CLI and its app-servers. Match the installed app's image path.
function codexDesktopLookup(packageName) {
  return [
    "$pkg = Get-AppxPackage -Name '" + packageName + "' -ErrorAction SilentlyContinue | Select-Object -First 1",
    "if ($pkg) {",
    "  $entry = (Get-AppxPackageManifest -Package $pkg).Package.Applications.Application | Where-Object { $_.Id -eq 'App' } | Select-Object -First 1",
    "  if ($entry.Executable) {",
    "    $image = [IO.Path]::GetFullPath((Join-Path $pkg.InstallLocation $entry.Executable))",
    "    $proc = Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($image)) -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $image } | Select-Object -First 1",
    "    if ($proc) { $image; return }",
    "  }",
    "}",
    // Support unpackaged Codex Desktop without ever selecting a bare CLI.
    "$app = Get-Process -Name 'Codex' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $_.Path) 'resources/app.asar') -PathType Leaf) } | Select-Object -First 1",
    "if ($app) { $app.Path }",
  ].join("\n");
}

// Installation schedules a restart so its calling host can finish. A dashboard
// request waits for the same launch command to exit before clearing its notice.
export function defaultRestartHost(harness, { platform = process.platform, env = process.env, waitForExit = false, runAsync = execAsync } = {}) {
  if (!Object.hasOwn(HOST_RESTART_SPECS, harness)) return {harness, status:"unsupported"};
  const spec = HOST_RESTART_SPECS[harness];
  const stopped = {harness, status:"not_running"};

  function whenRunning(command, args, restart) {
    const options = {env, encoding:"utf8", windowsHide:true, timeout:5000};
    if (waitForExit) {
      return runAsync(command, args, options).then(({stdout}) => restart(stdout.trim()), () => stopped);
    }
    let result;
    try { result = execFileSync(command, args, options); } catch { return stopped; }
    return restart(result.trim());
  }

  function launch(command, args, target) {
    if (waitForExit) {
      return runAsync(command, args, {env, windowsHide:true, timeout:30000})
        .then(() => ({harness, status:"restarted", target}), () => ({harness, status:"failed"}));
    }
    const child = spawn(command, args, {env, detached:true, stdio:"ignore", windowsHide:true});
    child.unref();
    return {harness, status:"scheduled", target};
  }

  if (platform === "win32") {
    const powershell = path.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const procName = spec.winProcess.replace(/'/g, "''");
    const flags = ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command"];
    const lookup = spec.winPackage ? codexDesktopLookup(spec.winPackage) : `$p = Get-Process -Name '${procName}' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($p) { if ($p.Path) { $p.Path } else { 'RUNNING' } }`;
    return whenRunning(powershell, [...flags, lookup], runningPath => {
      if (!runningPath) return stopped;
      const target = spec.winLaunch || (runningPath !== "RUNNING" ? runningPath : spec.winFallbackExe?.(env));
      if (!target) return {harness, status:"skipped", reason:"launch_target_not_found"};
      const safeTarget = target.replace(/'/g, "''");
      const image = runningPath.replace(/'/g, "''");
      const processes = spec.winPackage
        ? "Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension('" + image + "')) -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '" + image + "' }"
        : "Get-Process -Name '" + procName + "' -ErrorAction SilentlyContinue";
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "Start-Sleep -Seconds 2",
        `${processes} | ForEach-Object { $targetPid = $_.Id; try { Stop-Process -InputObject $_ -Force -ErrorAction Stop } catch { if (Get-Process -Id $targetPid -ErrorAction SilentlyContinue) { throw } } }`,
        "Start-Sleep -Seconds 1",
        `Start-Process -FilePath '${safeTarget}' -ErrorAction Stop`,
      ].join("; ");
      return launch(powershell, [...flags, script], target);
    });
  }

  if (platform === "darwin") {
    return whenRunning("pgrep", ["-x", spec.macApp], () => {
      const app = spec.macApp.replace(/"/g, '\\"');
      const script = `sleep 2 && osascript -e 'quit app "${app}"' >/dev/null && sleep 1 && open -a "${app}"`;
      return launch("/bin/sh", ["-c", script], spec.macApp);
    });
  }
  return {harness, status:"unsupported", reason:`platform ${platform}`};
}

export function runSetup(options = {}) {
  const home = options.homeDir || os.homedir();
  const root = options.repoDir || pkgRoot;
  const nodeExe = options.nodeExe || process.execPath;
  const port = Number(options.port || process.env.AGENT_MESH_PORT || 4321);
  const meshUrl = `http://127.0.0.1:${port}`;
  const dryRun = Boolean(options.dryRun);
  const shouldRestart = Boolean(options.restart);
  const restartHost = options.restartRunner || defaultRestartHost;

  const mcpScript = path.join(root, "src", "mcp.mjs");
  const sidecarScript = path.join(root, "src", "core", "adapters", "desktop-sidecar.mjs");
  const dshPluginScript = path.join(root, "src", "core", "adapters", "deepseek-plugin.mjs");

  const report = {
    dryRun,
    meshUrl,
    installed: [],
    skipped: [],
    notes: [],
    onDemand: detectOnDemandClis(options.env || process.env),
    restarts: [],
  };

  const codexDir = path.join(home, ".codex");
  const agyDir = path.join(home, ".gemini", "antigravity");
  const geminiConfigDir = path.join(home, ".gemini", "config");
  const hasCodex = fs.existsSync(codexDir);
  const hasAntigravity = fs.existsSync(agyDir) || fs.existsSync(geminiConfigDir);
  const sharedSkill = (hasCodex || hasAntigravity)
    ? installSkill(path.join(home, ".agents", "skills"), [codexDir, agyDir, geminiConfigDir], dryRun) : null;

  // 1. Codex
  if (hasCodex) {
    const configPath = path.join(codexDir, "config.toml");
    const current = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
    backupOnce(configPath, dryRun);
    writeText(configPath, upsertCodexToml(current, nodeExe, mcpScript, options.port ? meshUrl : undefined), dryRun);
    report.installed.push({ harness: "codex", config: configPath, skill: sharedSkill });
  } else {
    report.skipped.push({ harness: "codex", reason: `${codexDir} not found` });
  }

  // 2. Antigravity
  if (hasAntigravity) {
    const permissionNote = antigravityPermissionNote(path.join(geminiConfigDir, "config.json"));
    if (permissionNote) report.notes.push(permissionNote);
    const project = dryRun ? null : ensureAntigravityProject({
      projectsDir: path.join(geminiConfigDir, "projects"),
      cwd: defaultWorkspace(home, options.env || process.env),
      name: "AgentMesh Route",
    });
    const mcpConfigPath = path.join(geminiConfigDir, "mcp_config.json");
    let cfg = { mcpServers: {} };
    if (fs.existsSync(mcpConfigPath)) {
      try {
        cfg = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8")) || { mcpServers: {} };
      } catch {
        cfg = { mcpServers: {} };
      }
    }
    cfg.mcpServers = cfg.mcpServers || {};
    cfg.mcpServers["agent-mesh"] = {
      command: toPosix(nodeExe),
      args: [toPosix(mcpScript)],
      ...(options.port ? { env: { AGENT_MESH_URL: meshUrl } } : {}),
    };
    backupOnce(mcpConfigPath, dryRun);
    writeText(mcpConfigPath, `${JSON.stringify(cfg, null, 2)}\n`, dryRun);

    const sidecarPath = path.join(geminiConfigDir, "sidecars", "agent-mesh-route", "sidecar.json");
    const sidecarCfg = {
      display_name: "Mesh Harness",
      description: "Deliver pending Mesh Harness messages to their specified Antigravity desktop conversations.",
      command: nodeExe,
      args: [toPosix(sidecarScript)],
      restart_policy: "on-failure",
    };
    writeText(sidecarPath, `${JSON.stringify(sidecarCfg, null, 2)}\n`, dryRun);

    report.installed.push({ harness: "antigravity", config: mcpConfigPath, sidecar: sidecarPath, skill: sharedSkill, ...(project && { project: project.path }) });
  } else {
    report.skipped.push({ harness: "antigravity", reason: `${agyDir} not found` });
  }

  // 3. DeepSeek Harness
  const dshDesktopDir = path.join(home, ".dsh", "profiles", "desktop");
  if (fs.existsSync(dshDesktopDir)) {
    const patchPath = path.join(dshDesktopDir, "cordis.patch.yml");
    const current = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, "utf8") : "";
    backupOnce(patchPath, dryRun);
    writeText(patchPath, upsertDshPatchYaml(current, dshPluginScript), dryRun);
    report.installed.push({ harness: "deepseek", config: patchPath });
  } else {
    report.skipped.push({ harness: "deepseek", reason: `${dshDesktopDir} not found` });
  }

  // 4. Restart configured hosts so new MCP / Sidecar / Plugin configs take effect
  for (const item of report.installed) {
    if (dryRun) {
      report.restarts.push({ harness: item.harness, status: "skipped", reason: "dry_run" });
    } else if (!shouldRestart) {
      report.restarts.push({ harness: item.harness, status: "skipped", reason: "no_restart" });
    } else {
      report.restarts.push(restartHost(item.harness, { env: options.env || process.env }));
    }
  }

  return report;
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const noRestart = args.includes("--no-restart");
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) : undefined;
  const result = runSetup({ dryRun, port, restart: !dryRun && !noRestart });
  console.log(JSON.stringify(result, null, 2));
}
