import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { deserialize } from "node:v8";

// Full directory snapshots in the Windows client's active LevelDB log.
const storeName = Buffer.from("conversationListDataSnapshots", "utf16le").swap16();
const overall = Buffer.from("0107006f0076006500720061006c006c", "hex");
const unsupported = () => { throw Error("Unsupported or incomplete Doubao Work directory cache"); };

function varint(bytes, cursor) {
  let result = 0;
  for (let shift = 0; shift <= 49 && cursor.pos < bytes.length; shift += 7) {
    const b = bytes[cursor.pos++];
    result += (b & 127) * 2 ** shift;
    if (b < 128 && Number.isSafeInteger(result)) return result;
  }
  unsupported();
}
function field(bytes, cursor) {
  const size = varint(bytes, cursor);
  const start = cursor.pos;
  cursor.pos += size;
  if (cursor.pos > bytes.length) unsupported();
  return bytes.subarray(start, cursor.pos);
}
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let b = 0; b < 8; b++) i = (i >>> 1) ^ (i & 1 ? 0x82f63b78 : 0);
  return i >>> 0;
});
function validChecksum(typeAndData, checksum) {
  let crc = 0xffffffff;
  for (const byte of typeAndData) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  crc = ~crc;
  return ((((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0) === checksum;
}
function* batches(bytes) {
  let parts = [];
  for (let pos = 0; pos < bytes.length;) {
    const remaining = 32768 - pos % 32768;
    if (remaining < 7) { pos += remaining; continue; }
    if (pos + 7 > bytes.length) unsupported();
    const size = bytes.readUInt16LE(pos + 4), type = bytes[pos + 6];
    if (size + 7 > remaining || pos + 7 + size > bytes.length || type < 1 || type > 4) unsupported();
    if (!validChecksum(bytes.subarray(pos + 6, pos + 7 + size), bytes.readUInt32LE(pos))) unsupported();
    if ((type === 1 || type === 2) !== (parts.length === 0)) unsupported();
    parts.push(bytes.subarray(pos + 7, pos + 7 + size));
    pos += 7 + size;
    if (type === 1 || type === 4) { yield Buffer.concat(parts); parts = []; }
  }
  if (parts.length) unsupported();
}

// Blink's ff 11 02 wrapper contains a length-prefixed raw Snappy block.
function uncompress(bytes) {
  const cursor = { pos: 0 }, size = varint(bytes, cursor);
  if (size > 32 * 1024 * 1024) unsupported();
  const output = Buffer.alloc(size);
  let written = 0;
  while (cursor.pos < bytes.length) {
    const tag = bytes[cursor.pos++], kind = tag & 3;
    let len = tag >>> 2;
    if (kind === 0) {
      if (len >= 60) {
        const width = len - 59;
        if (cursor.pos + width > bytes.length) unsupported();
        len = bytes.readUIntLE(cursor.pos, width); cursor.pos += width;
      }
      len++;
      if (cursor.pos + len > bytes.length || written + len > size) unsupported();
      bytes.copy(output, written, cursor.pos, cursor.pos + len);
      cursor.pos += len; written += len;
    } else {
      const width = kind === 1 ? 1 : kind === 2 ? 2 : 4;
      if (cursor.pos + width > bytes.length) unsupported();
      let distance = bytes.readUIntLE(cursor.pos, width); cursor.pos += width;
      if (kind === 1) { distance += (tag & 224) << 3; len = 4 + ((tag >>> 2) & 7); }
      else len++;
      if (!distance || distance > written || written + len > size) unsupported();
      for (let i = 0; i < len; i++, written++) output[written] = output[written - distance];
    }
  }
  if (written !== size) unsupported();
  return output;
}

export function decodeDirectory(bytes, { compacted = false } = {}) {
  const stores = new Set();
  let selected, latest;
  for (const batch of batches(bytes)) {
    if (batch.length < 12) unsupported();
    const cursor = { pos: 12 }, count = batch.readUInt32LE(8);
    for (let i = 0; i < count; i++) {
      const op = batch[cursor.pos++];
      if (op !== 0 && op !== 1) unsupported();
      const key = field(batch, cursor), value = op === 1 ? field(batch, cursor) : null;
      if (key.length === 7 && key[0] === 0 && key[2] === 0 && key[3] === 0 &&
          key[4] === 50 && key[6] === 0) {
        const id = key[1] * 256 + key[5];
        if (value?.equals(storeName)) stores.add(id);
        else stores.delete(id);
        if (id === selected) latest = null;
      }
      const id = key[1] * 256 + key[2];
      // After compaction the store definition can be in an SST. A fresh write
      // to "overall" is self-describing; verify its exact schema below.
      if (key[0] === 0 && key[3] === 1 && (stores.has(id) || compacted) && key.subarray(4).equals(overall)) {
        selected = id;
        latest = value;
      }
    }
    if (cursor.pos !== batch.length) unsupported();
  }
  if (!latest) unsupported();
  const cursor = { pos: 0 };
  varint(latest, cursor);
  let envelope = latest.subarray(cursor.pos);
  if (envelope[0] === 255 && envelope[1] === 17 && envelope[2] === 2) envelope = uncompress(envelope.subarray(3));
  if (envelope[0] !== 255 || envelope[1] !== 21 || envelope[2] !== 254 || envelope[15] !== 255) unsupported();
  const snapshot = deserialize(envelope.subarray(15));
  if (snapshot?.schema !== "conversation-list-data-overall-v2" || !Array.isArray(snapshot.data?.conversations)) unsupported();
  return snapshot.data;
}

export async function doubaoCache(root) {
  if (!root) return null;
  const dir = path.join(root, "Default", "IndexedDB", "chrome_doubaowork-chat_0.indexeddb.leveldb");
  async function currentLog() {
    const files = await readdir(dir);
    const logs = files.filter(f => /^\d+\.log$/.test(f));
    if (logs.length !== 1) unsupported();
    const tables = files.filter(f => /\.(sst|ldb)$/.test(f)).sort();
    if (tables.length && !await isCurrentLog(dir, Number.parseInt(logs[0], 10))) unsupported();
    return { file: path.join(dir, logs[0]), tables: tables.join(",") };
  }
  try {
    const { file, tables } = await currentLog(), before = await stat(file);
    if (before.size > 32 * 1024 * 1024) unsupported();
    const bytes = await readFile(file), after = await stat(file);
    const current = await currentLog();
    if (before.size !== bytes.length || before.mtimeMs !== after.mtimeMs || file !== current.file || tables !== current.tables) unsupported();
    return decodeDirectory(bytes, { compacted: Boolean(tables) });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// LevelDB can briefly leave obsolete log files on disk. After compaction
// use a snapshot only if CURRENT's version edits select this log.
async function isCurrentLog(dir, number) {
  const manifest = (await readFile(path.join(dir, "CURRENT"), "utf8")).trim();
  if (!/^MANIFEST-\d+$/.test(manifest)) return false;
  const manifestPath = path.join(dir, manifest);
  if ((await stat(manifestPath)).size > 4 * 1024 * 1024) return false;
  let current, previous = 0;
  for (const edit of batches(await readFile(manifestPath))) {
    const cursor = { pos: 0 };
    while (cursor.pos < edit.length) {
      const tag = varint(edit, cursor);
      if (tag === 1) field(edit, cursor); // comparator
      else if (tag === 2) current = varint(edit, cursor);
      else if (tag === 9) previous = varint(edit, cursor);
      else if (tag === 3 || tag === 4) varint(edit, cursor); // next file, last sequence
      else if (tag === 5) { varint(edit, cursor); field(edit, cursor); }
      else if (tag === 6) { varint(edit, cursor); varint(edit, cursor); }
      else if (tag === 7) {
        varint(edit, cursor); varint(edit, cursor); varint(edit, cursor);
        field(edit, cursor); field(edit, cursor);
      } else return false;
    }
  }
  return current === number && previous === 0;
}
