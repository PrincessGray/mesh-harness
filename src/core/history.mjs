import { open } from "node:fs/promises";
import { createInterface } from "node:readline";

export function integer(value, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("Invalid " + name);
  }
  return value;
}

function codexMessage(entry) {
  const p = entry?.payload;
  if (entry?.type !== "response_item" || p?.type !== "message" || !["user","assistant"].includes(p.role)) return null;
  const text = (typeof p.content === "string" ? p.content : Array.isArray(p.content)
    ? p.content.map(item => item?.text || "").filter(Boolean).join("\n") : "").trim();
  return text ? { role: p.role, text, timestamp: entry.timestamp || null } : null;
}

export async function readHistoryPage(file, { limit = 8, before, start, query = "", trackActivity=false }, decode = codexMessage) {
  const size = integer(limit, "limit", 1, 200);
  if (before !== undefined && start !== undefined) throw Error("before 和 start 只能传一个");
  const endAt = before === undefined ? Infinity : integer(before, "before", 1);
  const startAt = start === undefined ? 1 : integer(start, "start", 1);
  const keyword = String(query).toLowerCase().trim();
  const page = [];
  let activeTurn=null, activity="unknown";
  let total = 0, matches = 0, firstMatch, lastMatch, lineNumber = 0;
  const handle = await open(file, "r");
  try {
    const {size: bytes} = await handle.stat();
    if (bytes) {
      const stream = handle.createReadStream({end:bytes-1, autoClose:false});
      const lines = createInterface({input:stream, crlfDelay:Infinity});
      try {
        for await (const line of lines) {
          lineNumber++;
          let entry;
          try { entry = JSON.parse(line); } catch { continue; }
          const p = entry?.payload;
          if(trackActivity && entry?.type==="event_msg"){
            if(p?.type==="task_started"){activeTurn=p.turn_id??null;activity="running";}
            else if(["task_complete","task_aborted","turn_aborted"].includes(p?.type) && (!activeTurn||!p.turn_id||activeTurn===p.turn_id)){
              activity="idle";activeTurn=null;
            }
          }
          const message = decode(entry);
          if (!message) continue;
          const { text } = message;
          total++;
          if (keyword && !text.toLowerCase().includes(keyword)) continue;
          matches++;
          firstMatch ??= total;
          lastMatch = total;
          if (total < startAt || total >= endAt) continue;
          if (page.length === size) {
            if (start !== undefined) continue;
            page.shift();
          }
          page.push({message_number:total, source_line:lineNumber, ...message});
        }
      } finally {
        lines.close();
        stream.destroy();
      }
    }
  } finally { await handle.close(); }
  const first = page[0]?.message_number;
  const last = page.at(-1)?.message_number;
  return {
    ...(trackActivity?{activity}:{}),total_messages:total, matching_messages:matches, messages:page,
    next_before:firstMatch < first ? first : null,
    next_start:lastMatch > last ? last + 1 : null,
  };
}

