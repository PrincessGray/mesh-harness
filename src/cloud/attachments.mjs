import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const LARGE_FILE_BYTES = 100_000_000;
export const MAX_INLINE_BYTES = 20 * 1024 * 1024;

const SENSITIVE_NAME_RE = /^(?:\.env(?:\..+)?|credentials\.json|id_rsa(?:\..+)?|id_ed25519(?:\..+)?|.*\.(?:pem|key|p12|pfx))$/i;

export function isSensitiveFile(filePath) {
  const base = path.basename(String(filePath || "").trim());
  return SENSITIVE_NAME_RE.test(base);
}

function safeName(name) {
  const base = path.basename(String(name || "file").replace(/\\/g, "/")).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  return base && base !== "." && base !== ".." ? base : "file";
}

function safeFolder(label) {
  const clean = String(label || "default").replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
  return clean || "default";
}

function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function prepareOutgoingFiles(filePaths, { inlineContent = false } = {}) {
  if (!Array.isArray(filePaths) || !filePaths.length) return [];
  const items = [];
  for (const raw of filePaths) {
    const abs = path.resolve(String(raw || "").trim());
    if (!abs) continue;
    if (isSensitiveFile(abs)) {
      throw new Error(`禁止发送敏感文件：${path.basename(abs)}`);
    }
    let st;
    try {
      st = await fs.stat(abs);
    } catch {
      throw new Error(`找不到要发送的文件：${abs}`);
    }
    if (!st.isFile()) {
      throw new Error(`仅支持发送普通文件（不支持目录）：${abs}`);
    }
    if (st.size >= LARGE_FILE_BYTES) {
      throw new Error(`文件 ${path.basename(abs)} 大小为 ${fmtSize(st.size)}（>= 100 MB），请先向用户确认或改用外部链接`);
    }
    if (inlineContent && st.size > MAX_INLINE_BYTES) {
      throw new Error(`跨设备直传单文件上限 20 MB，${path.basename(abs)} 为 ${fmtSize(st.size)}，请改用链接或精简后再发`);
    }
    const buf = await fs.readFile(abs);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    items.push({
      name: safeName(path.basename(abs)),
      path: abs,
      size: buf.length,
      sha256,
      ...(inlineContent ? { content_base64: buf.toString("base64") } : {}),
    });
  }
  return items;
}

export function prepareBrowserFiles(attachments) {
  if (!Array.isArray(attachments)) throw Error("附件必须是列表");
  let total = 0;
  return attachments.map(file => {
    if (!file || typeof file.name !== "string" || !file.name.trim() || /[/\\]/.test(file.name))
      throw Error("无效的附件名");
    const name = safeName(file.name);
    if (isSensitiveFile(name)) throw Error("禁止发送敏感文件：" + name);
    const data = file.content_base64;
    if (typeof data !== "string" || data.length > 4 * Math.ceil(MAX_INLINE_BYTES / 3))
      throw Error("跨设备直传单文件上限 20 MB");
    const buf = Buffer.from(data, "base64");
    if (buf.toString("base64") !== data || (file.size !== undefined && file.size !== buf.length))
      throw Error("附件内容或大小无效：" + name);
    total += buf.length;
    if (total > MAX_INLINE_BYTES) throw Error("每条消息的浏览器附件总计限 20 MB");
    return {name, size:buf.length, sha256:crypto.createHash("sha256").update(buf).digest("hex"), content_base64:data};
  });
}

export async function saveIncomingAttachments(attachments, { inboxDir, sourceKey = "remote" } = {}) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  const root = inboxDir || process.env.AGENT_MESH_INBOX_DIR || path.join(os.homedir(), ".agent-mesh", "inbox");
  const dir = path.join(root, safeFolder(sourceKey));
  await fs.mkdir(dir, { recursive: true });

  const saved = [];
  for (const att of attachments) {
    if (!att || typeof att.content_base64 !== "string") continue;
    const name = safeName(att.name);
    if (isSensitiveFile(name)) continue;
    const buf = Buffer.from(att.content_base64, "base64");
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");

    let target = path.join(dir, name);
    let reused = false;
    let renamed = false;
    try {
      const existing = await fs.readFile(target);
      const existingHash = crypto.createHash("sha256").update(existing).digest("hex");
      if (existingHash === sha256) {
        reused = true;
      } else {
        const ext = path.extname(name);
        const stem = ext ? name.slice(0, -ext.length) : name;
        target = path.join(dir, `${stem}-${sha256.slice(0, 8)}${ext}`);
        renamed = true;
      }
    } catch {
      // does not exist yet
    }

    if (!reused) {
      await fs.writeFile(target, buf);
    }
    // Verify readable before returning
    await fs.access(target);
    saved.push({ name: path.basename(target), path: target, size: buf.length, sha256, reused, renamed });
  }
  return saved;
}

export function formatAttachmentsBlock(items) {
  if (!Array.isArray(items) || !items.length) return "";
  const lines = items.map((f) => `- ${f.name} (${fmtSize(f.size)}): ${f.path}`);
  return `\n\n附带文件：\n${lines.join("\n")}`;
}
