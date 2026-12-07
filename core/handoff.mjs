/**
 * Handoff Packet Store (文档索引 + 关键对话过程)
 * 将每次跨端交接保存为可读的 Markdown 索引文件 (.md) + JSON 目录索引，
 * 让目标端（如 Codex）只需读短短几行摘要 + 绝对路径即可完整接手上下文。
 */

import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

import {routeHeader} from "./addresses.mjs";

function nowIso() {
  return new Date().toISOString();
}

function makeHandoffId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const rand = Math.random().toString(16).slice(2, 6);
  return `HO-${stamp}-${rand}`;
}

function renderMarkdown(packet) {
  const docsBlock = packet.docs.length
    ? packet.docs.map((d) => `- \`${d}\``).join("\n")
    : "- （无附加文档路径）";

  const dialogueBlock = packet.dialogue.length
    ? packet.dialogue
        .map((m) => `### [${m.role === "user" ? "发起方" : "AI"}]${m.message_number ? ` #${m.message_number}` : ""}\n${m.text}`)
        .join("\n\n")
    : "（无附带对话摘录）";

  return [
    `# 跨端交接索引：${packet.title}`,
    "",
    packet.header,
    "",
    `- **交接编号**：\`${packet.id}\``,
    `- **创建时间**：${packet.created_at}`,
    "",
    "## 1. 背景与当前目标",
    packet.summary || "（无摘要）",
    "",
    packet.next_step ? "## 2. 接收方下一步" : null,
    packet.next_step || null,
    packet.next_step ? "" : null,
    "## 3. 关键文档与代码索引",
    docsBlock,
    "",
    "## 4. 关键对话过程摘录",
    dialogueBlock,
    "",
    "## 5. 协作约定",
    "- 本次为上下文交接（Handoff），如发现需求歧义、缺失信息或需要二选一拍板，**请直接提问**，无需硬猜。",
    "",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

export function createHandoffStore(baseDir) {
  const dir = path.join(baseDir, "handoffs");
  const indexPath = path.join(dir, "index.json");

  async function readIndex() {
    if (!existsSync(indexPath)) return [];
    try {
      const raw = await fs.readFile(indexPath, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async function writeIndex(items) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(indexPath, JSON.stringify(items, null, 2), "utf8");
  }

  async function createHandoff({
    title,
    summary = "",
    next_step = "",
    docs = [],
    dialogue = [],
    route,
  } = {}) {
    if(!route?.from?.label || !route?.to?.label)throw Error("交接索引需要已核实的来源和目标");
    const {from,to}=route;
    const cleanTitle = String(title || "").trim() || "未命名交接";
    const id = makeHandoffId();
    const filePath = path.join(dir, `${id}.md`);
    const cleanDocs = (Array.isArray(docs) ? docs : String(docs || "").split(/\r?\n/))
      .map((s) => String(s || "").trim())
      .filter(Boolean);
    const cleanDialogue = (Array.isArray(dialogue) ? dialogue : [])
      .map((m) => ({
        role: m?.role || "user",
        text: String(m?.text || "").trim(),
        message_number: m?.message_number ?? null,
      }))
      .filter((m) => m.text);

    const packet = {
      id,
      title: cleanTitle,
      summary: String(summary || "").trim(),
      next_step: String(next_step || "").trim(),
      docs: cleanDocs,
      dialogue: cleanDialogue,
      from_harness:from.harness, to_harness:to.harness,
      source_thread:from.thread, target_thread:to.thread,
      source_title:from.label, target_title:to.label, header:routeHeader(route),
      file_path: filePath,
      created_at: nowIso(),
    };

    const markdown = renderMarkdown(packet);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(filePath, markdown, "utf8");

    const items = await readIndex();
    items.unshift({
      id: packet.id,
      title: packet.title,
      summary: packet.summary,
      docs_count: packet.docs.length,
      dialogue_count: packet.dialogue.length,
      from_harness: packet.from_harness,
      to_harness: packet.to_harness,
      source_title:packet.source_title, target_title:packet.target_title,
      source_thread: packet.source_thread,
      target_thread: packet.target_thread,
      file_path: packet.file_path,
      created_at: packet.created_at,
    });
    await writeIndex(items.slice(0, 100));

    return { ...packet, markdown };
  }

  async function listHandoffs({ limit = 30 } = {}) {
    const items = await readIndex();
    return { total: items.length, handoffs: items.slice(0, limit) };
  }

  async function getHandoff(id) {
    const items = await readIndex();
    const meta = items.find((x) => x.id === id);
    if (!meta) throw new Error(`未找到交接索引: ${id}`);
    const markdown = existsSync(meta.file_path) ? await fs.readFile(meta.file_path, "utf8") : "";
    return { ...meta, markdown };
  }

  return { createHandoff, listHandoffs, getHandoff };
}
