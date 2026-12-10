import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createAgentHub } from "../src/core/router.mjs";
import { resolveCodexInvocation } from "../src/core/core.mjs";
import { openCodexServer } from "../src/core/adapters/codex-create.mjs";

test("a background Codex creation in a registered desktop project appears in that project's native thread list", { timeout: 60000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mesh-codex-project-"));
  const codexHome = path.join(root, "home");
  const cwd = path.join(root, "project with spaces");
  let hub, client, provider;
  t.after(async () => {
    client?.release();
    hub?.close();
    if (provider?.listening) {
      const closed = once(provider, "close");
      provider.close();
      provider.closeAllConnections();
      await closed;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });
  await Promise.all([mkdir(codexHome), mkdir(cwd)]);
  const cli = resolveCodexInvocation(["--version"]);
  try {
    await promisify(execFile)(cli.cmd, cli.spawnArgs, { cwd, env: { ...process.env, CODEX_HOME: codexHome }, windowsHide: true });
  } catch (error) {
    if (error.code === "ENOENT") return t.skip("Codex CLI is not installed");
    throw error;
  }
  const bypass = process.env.NO_PROXY;
  process.env.NO_PROXY = [bypass, "127.0.0.1", "localhost"].filter(Boolean).join(",");
  t.after(() => {
    if (bypass === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = bypass;
  });
  provider = createServer(async (request, response) => {
    for await (const _ of request) {}
    if (!request.url.endsWith("/responses")) { response.writeHead(404).end(); return; }
    const item = { type: "message", role: "assistant", id: "msg_test", status: "completed",
      content: [{ type: "output_text", text: "received", annotations: [] }] };
    const completed = { id: "resp_test", object: "response", model: "fixture", status: "completed", output: [item] };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { ...completed, status: "in_progress", output: [] } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: completed },
    ]) response.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
    response.end();
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  await writeFile(path.join(codexHome, "config.toml"), [
    'model_provider = "fixture"', 'model = "fixture"', 'web_search = "disabled"', '[features]', 'plugins = false', 'hooks = false',
    '[model_providers.fixture]', 'name = "fixture"', 'wire_api = "responses"', 'base_url = "http://127.0.0.1:' + provider.address().port + '/v1"',
  ].join("\n"));

  client = openCodexServer({ codexHome, cwd, invocation: resolveCodexInvocation(["app-server", "--stdio"]) });
  await client.initialize();
  const { project } = await client.request("project/create", {
    idempotencyKey: "fixture-project", name: "Fixture project", roots: [{ path: cwd }],
  });
  const legacyId = "local-project-fixture";
  const state = JSON.stringify({
    "local-projects": { [legacyId]: { id: legacyId, name: project.name, rootPaths: [cwd], createdAt: 1, updatedAt: 1 } },
    "app-server-project-id-by-legacy-project-id-by-host": { ["local:" + codexHome]: { [legacyId]: project.id } },
  });
  const desktopState = path.join(codexHome, ".codex-global-state.json");
  await writeFile(desktopState, state);
  hub = createAgentHub({ codexHome, stateDirectory: root });
  const receipt = await hub.createThread({ harness: "codex", cwd, title: "Project thread", message: "Reply received.", open_desktop: false });
  assert.equal(receipt.native_turn_id?.length > 0, true);
  assert.equal(receipt.desktop.status, "skipped");
  const { thread } = await client.request("thread/read", { threadId: receipt.thread_id });
  assert.equal(thread.projectId, project.id);
  assert.equal(path.relative(cwd, path.normalize(thread.cwd).replace(/^\\\\\?\\/, "")), "");

  let listed;
  for (let attempt = 0; attempt < 100 && !listed; attempt++) {
    const { data } = await client.request("thread/list", { archived: false, projectId: project.id });
    listed = data.find(row => row.id === receipt.thread_id);
    if (!listed) await delay(100);
  }
  assert.equal(listed?.name, "Project thread");
  assert.equal(listed.projectId, project.id);
  assert.equal(await readFile(desktopState, "utf8"), state);
});
