import test from "node:test";
import assert from "node:assert/strict";
import { createWorkBuddyAdapter, workBuddyMessage } from "../src/core/adapters/workbuddy.mjs";
import { createDoubaoAdapter } from "../src/core/adapters/doubao.mjs";
import { createAgentHub, normalizeHarness } from "../src/core/router.mjs";
import { TOOLS } from "../src/mesh-tool-definitions.mjs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

test("WorkBuddy discovers native logs and pages visible history by id or title", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "mesh-workbuddy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const project = path.join(home, "projects", "demo");
  await mkdir(project, { recursive: true });
  const file = path.join(project, "session-a.jsonl");
  const messages = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "项目 A" }] },
    { type: "function_call", arguments: "internal" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "答复" }] }
  ];
  await writeFile(file, messages.map(m => JSON.stringify(m)).join("\n"));
  const adapter = createWorkBuddyAdapter({ workbuddyHome: home, workbuddyExecutable: "" });
  assert.equal(adapter.isAvailable(), true);
  assert.deepEqual((await adapter.listThreads({ query: "项目" })).threads.map(r => r.thread_id), ["session-a"]);
  const page = await adapter.readThread({ thread: "项目 A", limit: 1 });
  assert.equal(page.messages[0].text, "答复");
  assert.equal(page.next_before, 2);
  assert.equal((await adapter.readThread({ thread: "session-a", before: 2 })).messages[0].source_line, 1);
});

test("WorkBuddy decodes public transcript messages", () => {
  const record = { type: "message", role: "assistant", timestamp: 1000,
    content: [{ type: "reasoning", text: "internal" }, { type: "output_text", text: "answer" }] };
  assert.deepEqual(workBuddyMessage(record), { role: "assistant", text: "answer", timestamp: new Date(1000).toISOString() });
  assert.equal(workBuddyMessage({ ...record, type: "function_call" }), null);
  assert.equal(workBuddyMessage({ ...record, providerData: { agent: "compact" } }), null);
});

test("both new harnesses distinguish manual launch from delivery", async () => {
  const calls = [];
  const options = { launchDesktop: async target => calls.push(target), workbuddyExecutable: "", doubaoCli: "", doubaoExecutable: "" };
  for (const adapter of [createWorkBuddyAdapter(options), createDoubaoAdapter(options)]) {
    const args = { message: "private first message" };
    const manual = await adapter.createThread(args);
    assert.equal(manual.desktop.opened, false);
    assert.equal(manual.status, "manual_required");
    assert.equal(manual.delivered, false);
    assert.equal(manual.thread_id, undefined);
    assert.equal((await adapter.createThread({ ...args, open_desktop: true })).desktop.opened, true);
    assert.throws(() => adapter.send(args), { code: "TRANSPORT_UNAVAILABLE" });
  }
  assert.deepEqual(calls, ["https://copilot.tencent.com/work/", "https://www.doubao.com/work"]);
});

test("Doubao Work explicitly reports missing native history", async () => {
  const adapter = createDoubaoAdapter({ doubaoCli: "", doubaoExecutable: "", doubaoUserData: "" });
  assert.equal(adapter.isAvailable(), false);
  assert.equal((await adapter.listThreads()).discovery_available, false);
  await assert.rejects(adapter.readThread({ thread: "missing" }), { code: "THREAD_UNAVAILABLE" });
});

test("router and MCP accept all four modes with consistent wake and wait defaults", async t => {
  const schema = TOOLS.find(tool => tool.name === "send_message").inputSchema.properties;
  assert.deepEqual(schema.mode.enum, ["task","chat","cowork","handoff"]);
  for (const name of ["workbuddy","doubao"]) {
    assert.equal(normalizeHarness(name), name);
    assert.ok(schema.harness.enum.includes(name));
  }
  const resolveThread = async ref => ({ thread_id: ref, label: ref });
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "mesh-mode-policy-"));
  const hub = createAgentHub({ stateDirectory, codexBridge: { resolveThread, send: async args => args, close() {} },
    antigravityAdapter: { resolveThread }, deepseekAdapter: {} });
  t.after(async () => { hub.close(); await rm(stateDirectory, {recursive:true, force:true}); });
  const route = { harness: "codex", thread: "target", source_harness: "antigravity", source_thread: "source", message: "test" };
  for (const mode of schema.mode.enum) {
    const receipt = await hub.sendMessage({ ...route, mode });
    assert.equal(receipt.mode, mode);
    if (mode === "handoff") {
      assert.equal(receipt.status, "recorded");
      assert.equal(receipt.woken, false);
    } else {
      assert.equal(receipt.wake, true);
      assert.equal(receipt.wait, mode === "chat");
    }
  }
  await assert.rejects(hub.sendMessage({ ...route, mode: "typo" }), /mode/);
});

test("Doubao directory ignores superseded rows and rejects a truncated write", async () => {
  const { serialize } = await import("node:v8");
  const { decodeDirectory } = await import("../src/core/adapters/doubao-directory.mjs");
  const size = n => n < 128 ? Buffer.from([n]) : Buffer.from([128 | (n & 127), n >> 7]);
  const field = bytes => Buffer.concat([size(bytes.length), bytes]);
  const put = (key, value) => Buffer.concat([Buffer.from([1]), field(key), field(value)]);
  const key = Buffer.from("000302010107006f0076006500720061006c006c","hex");
  function snapshot(conversations) {
    return Buffer.concat([Buffer.from("02ff15fe000000000000000000000000","hex"),
      serialize({ schema: "conversation-list-data-overall-v2", data: { conversations, hasMore: false } })]);
  }
  function log(ops) {
    const header = Buffer.alloc(12);
    header.writeUInt32LE(ops.length, 8);
    const data = Buffer.concat([header, ...ops]);
    const prefix = Buffer.alloc(7);
    prefix.writeUInt16LE(data.length, 4);
    prefix[6] = 1;
    let crc = -1;
    for (const byte of Buffer.concat([prefix.subarray(6), data])) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0);
    }
    crc = ~crc;
    prefix.writeUInt32LE(((((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0), 0);
    return Buffer.concat([prefix, data]);
  }
  const meta = put(Buffer.from("00030000320200", "hex"), Buffer.from("conversationListDataSnapshots", "utf16le").swap16());
  const rows = [{ conversation_id: "123", name: "demo" }];
  const first = put(key, snapshot(rows)), last = put(key, snapshot([]));
  assert.deepEqual(decodeDirectory(log([meta, first])).conversations, rows);
  assert.throws(() => decodeDirectory(log([first])));
  assert.deepEqual(decodeDirectory(log([first]), { compacted: true }).conversations, rows);
  assert.throws(() => decodeDirectory(log([first, put(key, Buffer.from("bad"))]), { compacted: true }));
  assert.deepEqual(decodeDirectory(log([meta, first, last])).conversations, []);
  assert.throws(() => decodeDirectory(log([meta, first, last]).subarray(0,-1)));
});
