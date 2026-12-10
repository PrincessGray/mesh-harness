import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSetup } from "../src/setup.mjs";

test("setup.mjs installs configs and a shared skill idempotently without clobbering existing entries", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-setup-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), '[mcp_servers.other]\nurl = "https://example.com"\n', "utf8");

  fs.mkdirSync(path.join(home, ".gemini", "antigravity"), { recursive: true });
  fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".gemini", "config", "mcp_config.json"),
    JSON.stringify({ mcpServers: { existing: { command: "echo" } } }, null, 2),
    "utf8"
  );

  const sidecarPath = path.join(home, ".gemini", "config", "sidecars", "agent-mesh-route", "sidecar.json");
  fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
  fs.writeFileSync(sidecarPath, JSON.stringify({ args: ["/old/adapters/desktop-sidecar.mjs"] }));
  fs.mkdirSync(path.join(home, ".dsh", "profiles", "desktop"), { recursive: true });
  fs.writeFileSync(path.join(home, ".dsh", "profiles", "desktop", "cordis.patch.yml"),
    "- id: ui-chat\n- insert:\n    - id: agent-mesh-live\n      name: '/old/adapters/deepseek-plugin.mjs'\n", "utf8");

  const first = runSetup({ homeDir: home, env: {}, nodeExe: "/usr/bin/node", port: 4321 });
  assert.deepEqual(first.installed.map((x) => x.harness), ["codex", "antigravity", "deepseek"]);

  // Existing host configs are preserved.
  const codexToml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.match(codexToml, /\[mcp_servers\.other\]/);
  assert.match(codexToml, /\[mcp_servers\.agent-mesh\]/);
  const sharedDir = path.join(home, ".agents", "skills", "mesh-harness");
  const skillFile = path.join(sharedDir, "SKILL.md");
  assert.equal(first.installed.find(host => host.harness === "codex").skill, skillFile);
  assert.equal(first.installed.find(host => host.harness === "antigravity").skill, skillFile);
  const skill = fs.readFileSync(skillFile, "utf8");
  assert.match(skill, /^name: mesh-harness$/m);
  assert.match(skill, /Conversation ID/);
  for (const file of ["SKILL.md", "references/tools.md", "references/install.md"]) {
    const source = new URL("../skills/mesh-harness/" + file, import.meta.url);
    assert.deepEqual(fs.readFileSync(path.join(sharedDir, file)), fs.readFileSync(source));
  }

  const agyCfg = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), "utf8"));
  assert.ok(agyCfg.mcpServers.existing);
  const mcp=fileURLToPath(new URL('../src/mcp.mjs',import.meta.url)).replaceAll('\\','/');
  assert.deepEqual(agyCfg.mcpServers['agent-mesh'].args,[mcp]);
  assert.ok(codexToml.includes(mcp));
  assert.equal(agyCfg.mcpServers["agent-mesh"].env.AGENT_MESH_URL, "http://127.0.0.1:4321");
  const scriptPath = name => fileURLToPath(new URL("../src/core/adapters/" + name, import.meta.url)).replaceAll("\\", "/");
  const sidecar = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
  assert.deepEqual(sidecar.args, [scriptPath("desktop-sidecar.mjs")]);
  assert.ok(fs.statSync(sidecar.args[0]).isFile());
  // DeepSeek patch updated
  const dshYaml = fs.readFileSync(path.join(home, ".dsh", "profiles", "desktop", "cordis.patch.yml"), "utf8");
  assert.match(dshYaml, /id: agent-mesh-live/);
  assert.ok(dshYaml.includes("name: '" + scriptPath("deepseek-plugin.mjs") + "'"));
  assert.ok(fs.statSync(scriptPath("deepseek-plugin.mjs")).isFile());
  assert.doesNotMatch(dshYaml, /\/old\/adapters\//);

  // Re-running setup is idempotent (no duplicate sections)
  runSetup({ homeDir: home, env: {}, nodeExe: "/usr/bin/node", port: 4321 });
  const codexToml2 = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.equal((codexToml2.match(/\[mcp_servers\.agent-mesh\]/g) || []).length, 1);
  const dshYaml2 = fs.readFileSync(path.join(home, ".dsh", "profiles", "desktop", "cordis.patch.yml"), "utf8");
  assert.equal((dshYaml2.match(/agent-mesh-live/g) || []).length, 1);

  // On-demand CLI status is reported without pre-installing third-party CLIs
  assert.deepEqual(first.onDemand.map((x) => [x.harness, x.policy]), [
    ["doubao", "on_demand"],
    ["workbuddy", "on_demand"],
  ]);
});

test("shared skill migration cleans only the retired folders, and dry-run leaves them intact", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-skill-migration-"));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const parents = [".agents", ".codex", ".gemini/antigravity", ".gemini/config"]
    .map(root => path.join(home, root, "skills"));
  for (const parent of parents) {
    const sibling = path.join(parent, "agent-mesh-extra");
    fs.mkdirSync(sibling, {recursive:true});
    fs.writeFileSync(path.join(sibling, "SKILL.md"), "other skill");
    const legacy = path.join(parent, "agent-mesh");
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, "SKILL.md"), "old skill");
  }
  const before = fs.readdirSync(home, {recursive:true}).sort();
  const preview = runSetup({homeDir:home, env:{}, dryRun:true});
  assert.deepEqual(fs.readdirSync(home, {recursive:true}).sort(), before);
  const shared = path.join(parents[0], "mesh-harness", "SKILL.md");
  assert.deepEqual(preview.installed.map(host => host.skill), [shared, shared]);
  assert.equal(fs.existsSync(path.dirname(shared)), false);
  for (const parent of parents) {
    const previous = fs.readFileSync(path.join(parent, "agent-mesh", "SKILL.md"), "utf8");
    assert.equal(previous, "old skill");
  }

  runSetup({homeDir:home, env:{}});
  assert.ok(fs.statSync(shared).isFile());
  for (const parent of parents) {
    assert.equal(fs.lstatSync(path.join(parent, "agent-mesh"), {throwIfNoEntry:false}), undefined);
    assert.equal(fs.readFileSync(path.join(parent, "agent-mesh-extra", "SKILL.md"), "utf8"), "other skill");
  }
});

test("migration unlinks a legacy skill without deleting its target", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-skill-link-"));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const skills = path.join(home, ".codex", "skills");
  const target = path.join(home, "managed-skill");
  const legacy = path.join(skills, "agent-mesh");
  fs.mkdirSync(skills, {recursive:true});
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "SKILL.md"), "managed skill");
  try {
    fs.symlinkSync(target, legacy, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
    return t.skip("Directory links are unavailable on this filesystem");
  }

  runSetup({homeDir:home, env:{}});
  assert.equal(fs.lstatSync(legacy, {throwIfNoEntry:false}), undefined);
  assert.equal(fs.readFileSync(path.join(target, "SKILL.md"), "utf8"), "managed skill");
});

test("setup.mjs restarts installed hosts when restart=true and skips in dry-run", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-restart-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(home, ".gemini", "antigravity"), { recursive: true });
  fs.mkdirSync(path.join(home, ".dsh", "profiles", "desktop"), { recursive: true });

  const restarted = [];
  const res = runSetup({
    homeDir: home,
    env: {},
    nodeExe: "/usr/bin/node",
    restart: true,
    restartRunner: (harness) => {
      restarted.push(harness);
      return { harness, status: "scheduled" };
    },
  });
  assert.deepEqual(restarted, ["codex", "antigravity", "deepseek"]);
  assert.deepEqual(res.restarts, [
    { harness: "codex", status: "scheduled" },
    { harness: "antigravity", status: "scheduled" },
    { harness: "deepseek", status: "scheduled" },
  ]);

  const dryCalls = [];
  const dry = runSetup({
    homeDir: home,
    env: {},
    nodeExe: "/usr/bin/node",
    dryRun: true,
    restart: true,
    restartRunner: (harness) => {
      dryCalls.push(harness);
      return { harness, status: "scheduled" };
    },
  });
  assert.deepEqual(dryCalls, []);
  assert.equal(dry.restarts.every((x) => x.status === "skipped" && x.reason === "dry_run"), true);
});

test("setup reports Antigravity's global MCP grant without changing global permissions", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-permissions-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".gemini", "config");
  const configFile = path.join(dir, "config.json");
  const rule = "mcp(agent-mesh/*)";
  const setup = (dryRun = false) => runSetup({ homeDir: home, env: {}, dryRun }).notes;
  assert.deepEqual(setup(true), []); // Host absent.
  fs.mkdirSync(dir, { recursive: true });
  assert.match(setup(false).join("\n"), /\/permissions.*全局.*mcp\(agent-mesh\/\*\)/);
  assert.equal(fs.existsSync(configFile), false);
  for (const [raw, expectedNote] of [
    [JSON.stringify({ userSettings: { globalPermissionGrants: { allow: [rule] } } }), false],
    [JSON.stringify({ userSettings: { globalPermissionGrants: { allow: ["mcp(*)"] } } }), false],
    [JSON.stringify({ userSettings: { globalPermissionGrants: { ask: [rule], allow: ["mcp(agent-mesh/list_threads)"] } } }), true],
    ["{invalid", true],
  ]) {
    fs.writeFileSync(configFile, raw);
    for (const dryRun of [true, false]) {
      const notes = setup(dryRun);
      assert.equal(notes.length, Number(expectedNote));
      if (expectedNote) assert.match(notes[0], /\/permissions.*mcp\(agent-mesh\/\*\)/);
      assert.equal(fs.readFileSync(configFile, "utf8"), raw);
    }
  }
  assert.equal(fs.existsSync(configFile + ".before-agent-mesh.bak"), false);
});

test("Antigravity setup registers the fallback project once and reports its file only after installation", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-setup-project-"));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const projectsDir = path.join(home, ".gemini", "config", "projects");
  const workspace = path.join(home, ".mesh-harness", "workspace");
  const setup = (dryRun) => runSetup({homeDir:home, env:{}, dryRun}).installed.find(entry => entry.harness === "antigravity");

  assert.equal(setup(false), undefined);
  fs.mkdirSync(path.join(home, ".gemini", "antigravity"), {recursive:true});
  assert.equal(Object.hasOwn(setup(true), "project"), false);
  assert.equal(fs.existsSync(projectsDir), false);
  assert.equal(fs.existsSync(workspace), false);

  const {project, skill} = setup(false);
  assert.equal(skill, path.join(home, ".agents", "skills", "mesh-harness", "SKILL.md"));
  assert.ok(fs.statSync(skill).isFile());
  assert.equal(path.dirname(project), projectsDir);
  const original = JSON.parse(fs.readFileSync(project, "utf8"));
  assert.equal(original.name, "AgentMesh Route");
  assert.equal(path.relative(workspace, fileURLToPath(original.projectResources.resources[0].folderUri)), "");
  assert.deepEqual(original.permissionGrants, {v2Migrated:true});
  assert.ok(fs.statSync(workspace).isDirectory());
  // A reinstall must preserve grants managed in Antigravity.
  original.permissionGrants.ask = ["user-managed"];
  const customized = JSON.stringify(original);
  fs.writeFileSync(project, customized);
  assert.equal(setup(false).project, project);
  assert.equal(fs.readFileSync(project, "utf8"), customized);
  assert.deepEqual(fs.readdirSync(projectsDir).filter(name => name.endsWith(".json")), [path.basename(project)]);
});

test("Antigravity setup honors a custom route workspace", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-setup-override-"));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const workspace = path.join(home, "自定义项目 #1");
  fs.mkdirSync(path.join(home, ".gemini", "config"), {recursive:true});
  const report = runSetup({homeDir:home, env:{AGENT_MESH_DEFAULT_WORKSPACE:workspace}});
  const file = report.installed.find(entry => entry.harness === "antigravity").project;
  const project = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(path.relative(workspace, fileURLToPath(project.projectResources.resources[0].folderUri)), "");
  assert.equal(fs.existsSync(path.join(home, ".mesh-harness", "workspace")), false);
});
