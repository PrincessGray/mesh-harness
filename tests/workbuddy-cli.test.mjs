import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, appendFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { createWorkBuddyAdapter } from "../src/core/adapters/workbuddy.mjs";
import { workBuddyCli } from "../src/core/adapters/workbuddy-cli.mjs";

const id = "9ece86db-7bd0-4742-b57e-ef007e584ce9";
const route = { from: { thread: "source", harness: "codex", label: "source" }, to: { harness: "workbuddy", thread: id, label: "renamed" } };
function message(role, text, status) {
  return JSON.stringify({ type: "message", sessionId: id, role, status, content: [{ type: role === "user" ? "input_text" : "output_text", text }] }) + "\n";
}
for (const outcome of ["completed", "expired", "wrong", "busy", "archived", "launch-error", "auth-exit", "no-append"]) {
  test("WorkBuddy desktop correlation: " + outcome, async t => {
    const home = await mkdtemp(path.join(tmpdir(), "mesh-workbuddy-ai-"));
    const dir = path.join(home, "projects", "sample");
    await mkdir(dir, { recursive: true });
    const log = path.join(dir, id + ".jsonl");
    await writeFile(log, message("user", '<system-reminder data-role="user-context">private</system-reminder>\n<user_query>hello</user_query>'));
    const database = new DatabaseSync(path.join(home, "workbuddy.db"));
    database.exec("CREATE TABLE sessions(id,title,custom_title,cwd,updated_at,status,transport,deleted_at,is_background_automation)");
    database.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,NULL,0)").run(id, "old", "renamed", home, Date.now(),
      outcome === "busy" ? "running" : "completed", "local");
    database.close();
    let writes = 0;
    const runner = async ({ prompt, id: selected, cwd }) => {
      writes++;
      assert.equal(selected, id);
      assert.equal(cwd, home);
      if (outcome === "no-append") return;
      if (outcome === "launch-error" || outcome === "auth-exit") {
        const cli = path.join(home, "fixture-cli.mjs");
        const diag = outcome === "auth-exit" ? "Authentication failed. Please use /login" : "private-test-diagnostic";
        await writeFile(cli, "process.stdin.resume(); console.error(" + JSON.stringify(diag) + "); process.exitCode = 23;");
        return workBuddyCli(cli, { id: selected, cwd, home, prompt });
      }
      const result = outcome === "expired" ? message("assistant", "Authentication required. Please use /login command", "incomplete")
        : message("assistant", "OK", "completed");
      await appendFile(log, message("user", outcome === "wrong" ? "unrelated" : prompt) + result);
    };
    const adapter = createWorkBuddyAdapter({ workbuddyHome: home, stateDirectory: home, workbuddyRunner: runner,
      workbuddyExecutable: "", pollMs: 5 });
    t.after(async () => { adapter.close(); await rm(home, { recursive: true, force: true }); });
    const history = await adapter.readThread({ thread: "renamed" });
    assert.equal(history.thread_id, id);
    assert.equal(history.messages[0].text, "hello");
    if (outcome === "archived") {
      const db = new DatabaseSync(path.join(home, "workbuddy.db"));
      db.prepare("UPDATE sessions SET status='archived' WHERE id=?").run(id);
      db.close();
      assert.equal((await adapter.listThreads({ query: "renamed" })).total, 0);
      await assert.rejects(adapter.readThread({ thread: id }), { code: "THREAD_UNAVAILABLE" });
      await assert.rejects(adapter.resolveThread("renamed"), { code: "THREAD_UNAVAILABLE" });
    }
    const args = { route, thread: id, message: "test", idempotencyKey: "once", wait: true };
    const receipt = await adapter.send(args);
    assert.equal(receipt.status, { completed: "completed", expired: "failed", wrong: "delivery_uncertain", busy: "failed", archived: "failed", "launch-error": "delivery_uncertain", "no-append": "delivery_uncertain", "auth-exit": "failed" }[outcome]);
    if (outcome === "completed") assert.equal(receipt.reply, "OK");
    if (outcome === "expired" || outcome === "auth-exit") {
      assert.match(receipt.error, /登录态.*WorkBuddy 桌面端.*\/login/);
      assert.equal(receipt.approval_event.type, "cli_auth_or_permission");
    }
    if (outcome === "auth-exit") assert.match(receipt.error, /退出码 23/);
    if (outcome === "launch-error") {
      assert.match(receipt.error, /WorkBuddy CLI.*退出码 23/);
      assert.doesNotMatch(receipt.error, /private-test-diagnostic|没有可核验/);
    }
    if (outcome === "no-append") assert.match(receipt.error, /没有可核验的新增轮次/);
    assert.equal((await adapter.send(args)).turn_id, receipt.turn_id);
    assert.equal(writes, ["busy", "archived"].includes(outcome) ? 0 : 1);
  });
}
