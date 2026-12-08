import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareOutgoingFiles, saveIncomingAttachments, formatAttachmentsBlock } from "../src/cloud/attachments.mjs";

test("prepareOutgoingFiles validates paths, blocks sensitive files, and encodes base64 for remote sends", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-att-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const md = path.join(dir, "spec.md");
  const envFile = path.join(dir, ".env.local");
  await fs.writeFile(md, "# Hello\n测试附件\n", "utf8");
  await fs.writeFile(envFile, "SECRET=123\n", "utf8");

  // Sensitive file hard-blocked
  await assert.rejects(prepareOutgoingFiles([envFile]), /敏感文件/);

  // Local send: no base64, includes path + sha256
  const local = await prepareOutgoingFiles([md], { inlineContent: false });
  assert.equal(local.length, 1);
  assert.equal(local[0].name, "spec.md");
  assert.equal(local[0].content_base64, undefined);
  assert.match(formatAttachmentsBlock(local), /附带文件：\n- spec\.md/);

  // Remote send: includes base64
  const remote = await prepareOutgoingFiles([md], { inlineContent: true });
  assert.equal(Buffer.from(remote[0].content_base64, "base64").toString("utf8"), "# Hello\n测试附件\n");
});

test("saveIncomingAttachments reuses identical sha256 and renames conflicting filenames without overwriting", async (t) => {
  const inbox = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-inbox-test-"));
  t.after(() => fs.rm(inbox, { recursive: true, force: true }));

  const v1 = Buffer.from("version 1").toString("base64");
  const v2 = Buffer.from("version 2").toString("base64");

  const first = await saveIncomingAttachments([{ name: "report.md", content_base64: v1 }], { inboxDir: inbox, sourceKey: "ch_1" });
  assert.equal(first[0].reused, false);
  assert.equal(first[0].renamed, false);
  assert.equal(await fs.readFile(first[0].path, "utf8"), "version 1");

  // Identical content reuses existing file
  const same = await saveIncomingAttachments([{ name: "report.md", content_base64: v1 }], { inboxDir: inbox, sourceKey: "ch_1" });
  assert.equal(same[0].reused, true);
  assert.equal(same[0].path, first[0].path);

  // Different content at same filename preserves original and saves suffixed copy
  const diff = await saveIncomingAttachments([{ name: "report.md", content_base64: v2 }], { inboxDir: inbox, sourceKey: "ch_1" });
  assert.equal(diff[0].reused, false);
  assert.equal(diff[0].renamed, true);
  assert.notEqual(diff[0].path, first[0].path);
  assert.equal(await fs.readFile(first[0].path, "utf8"), "version 1");
  assert.equal(await fs.readFile(diff[0].path, "utf8"), "version 2");
});
