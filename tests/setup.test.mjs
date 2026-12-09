import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSetup } from "../src/setup.mjs";

test("setup.mjs installs configs and host-specific skills idempotently without clobbering existing entries", (t) => {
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

  // Codex config preserved + generic skill installed (no Conversation ID note)
  const codexToml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.match(codexToml, /\[mcp_servers\.other\]/);
  assert.match(codexToml, /\[mcp_servers\.agent-mesh\]/);
  const codexSkill = fs.readFileSync(path.join(home, ".codex", "skills", "agent-mesh", "SKILL.md"), "utf8");
  assert.doesNotMatch(codexSkill, /Conversation ID/);
  assert.ok(fs.existsSync(path.join(home, ".codex", "skills", "agent-mesh", "references", "tools.md")));

  // Antigravity config preserved + sidecar + Antigravity-specific skill installed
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
  const agySkill = fs.readFileSync(path.join(home, ".gemini", "antigravity", "skills", "agent-mesh", "SKILL.md"), "utf8");
  assert.match(agySkill, /Conversation ID/);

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

  const {project} = setup(false);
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
