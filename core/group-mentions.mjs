export const reservedAliases = new Set(["所有人", "all", "everyone"]);

function withoutInlineCode(paragraph) {
  const runs = [...paragraph.matchAll(/`+/g)];
  const next = [],
    last = new Map();
  for (let i = runs.length - 1; i >= 0; i--) {
    const size = runs[i][0].length;
    next[i] = last.get(size);
    last.set(size, i);
  }
  const prose = [];
  let cursor = 0;
  for (let i = 0; i < runs.length; i++) {
    const start = runs[i].index,
      end = next[i];
    if (end == null) continue;
    let slashes = 0;
    while (paragraph[start - slashes - 1] === "\\") slashes++;
    if (slashes % 2) continue;
    prose.push(paragraph.slice(cursor, start), " ");
    cursor = runs[end].index + runs[end][0].length;
    i = end;
  }
  return prose.join("") + paragraph.slice(cursor);
}

function proseOnly(content) {
  let fence;
  const lines = content.split(/\r?\n/).map((line) => {
    let depth = 0;
    while (/^ {0,3}>[ \t]?/.test(line)) {
      line = line.replace(/^ {0,3}>[ \t]?/, "");
      depth++;
    }
    if (fence && depth < fence.depth && line.trim()) fence = null;
    const marker = /^ *(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/.exec(
      line,
    );
    if (fence) {
      if (
        marker &&
        marker[1][0] === fence.run[0] &&
        marker[1].length >= fence.run.length &&
        !marker[2].trim()
      )
        fence = null;
      return "";
    }
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = { run: marker[1], depth };
      return "";
    }
    return line;
  });
  return lines
    .join("\n")
    .split(/\n[ \t]*\n/)
    .map(withoutInlineCode)
    .join("\n\n");
}

export function parseMentions(content, members, senderType) {
  const aliases = new Map();
  for (const m of members.filter((m) => m.status !== "removed")) {
    for (const alias of [m.handle, m.display_name])
      aliases.set(alias.toLowerCase(), m.member_id);
  }
  const names = [...new Set(["所有人", "all", ...aliases.keys()])]
    .sort((a, b) => b.length - a.length)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(
    "(?<![\\p{L}\\p{N}_@])@(" + names.join("|") + ")(?![\\p{L}\\p{N}_-])",
    "giu",
  );
  const ids = new Set();
  let addressed = false;
  for (const match of proseOnly(content).matchAll(pattern)) {
    addressed = true;
    const alias = match[1].toLowerCase();
    if (alias === "all" || alias === "所有人") {
      if (senderType === "human") for (const m of members) ids.add(m.member_id);
    } else ids.add(aliases.get(alias));
  }
  return {
    addressed,
    targets: members.filter(
      (m) => m.status === "active" && ids.has(m.member_id),
    ),
  };
}
