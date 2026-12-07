// User text is escaped at the output boundary. Generated HTML never re-enters the parser.
const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => entities[c]);

export function groupMentions(members, allowBroadcast = true) {
  const aliases = new Set(allowBroadcast ? ["所有人","all"] : []);
  for (const member of members) {
    if (member.handle) aliases.add(member.handle);
    if (member.display_name) aliases.add(member.display_name);
  }
  if (!aliases.size) return null;
  const names = [...aliases].sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // Match the same Unicode word boundaries as the group routing engine.
  return new RegExp("(?<![\\p{L}\\p{N}_@])@(?:" + names.join("|") + ")(?![\\p{L}\\p{N}_-])", "iyu");
}

function webUrl(raw) {
  if (!/^https?:\/\/[^/\\?#]/i.test(raw) || /[\s\\<>"'\u0000-\u001f\u007f]/u.test(raw)) return null;
  try { return new URL(raw).href; } catch { return null; }
}

function readLink(text, start) {
  // Limit lookahead for incomplete links in streamed or unformatted messages.
  const endLabel = text.slice(start + 1, start + 515).match(/^([^[\]]{1,512})\]\(/);
  if (!endLabel) return null;
  const first = start + 1 + endLabel[0].length;
  let depth = 1;
  for (let i = first; i < Math.min(text.length, first + 2049); i++) {
    if (/\s/u.test(text[i])) return null;
    if (text[i] === "(") depth++;
    if (text[i] === ")" && --depth === 0)
      return { label: endLabel[1], url: webUrl(text.slice(first, i)), end: i + 1 };
  }
  return null;
}

const tags = { "*": "em", "**": "strong", "***": "strong", "~~": "del" };
function inline(text, mentions, allowLinks = true) {
  const output = [], emphasis = [];
  const tokens = /\\[\\`*~[\]()|]|`+|!?\[|\*{1,3}|~~|@/g;
  // Index code delimiters once so an unmatched delimiter cannot keep rescanning the line.
  const nextTick = new Map(), lastTick = new Map();
  for (const match of text.matchAll(/`+/g)) {
    const previous = lastTick.get(match[0].length);
    if (previous !== undefined) nextTick.set(previous, match.index);
    lastTick.set(match[0].length, match.index);
  }
  let cursor = 0, token;
  while ((token = tokens.exec(text))) {
    const marker = token[0], start = token.index;
    output.push(escapeHtml(text.slice(cursor, start)).replaceAll("\n","<br>"));
    let end = tokens.lastIndex;
    if (marker[0] === "\\") {
      output.push(escapeHtml(marker.slice(1)));
    } else if (marker[0] === "`" && nextTick.has(start)) {
      const close = nextTick.get(start);
      output.push("<code>" + escapeHtml(text.slice(end, close)) + "</code>");
      end = close + marker.length;
    } else if (marker.endsWith("[") && allowLinks) {
      const link = readLink(text, end - 1);
      if (link) {
        if (link.url && marker === "[") {
          output.push('<a href="' + escapeHtml(link.url) + '" target="_blank" rel="noopener noreferrer">' +
            inline(link.label, null, false) + "</a>");
        } else {
          output.push(escapeHtml(text.slice(start, link.end)));
        }
        end = link.end;
      } else output.push(marker);
    } else if (marker === "@" && mentions) {
      mentions.lastIndex = start;
      const alias = mentions.exec(text);
      if (alias) {
        output.push('<span class="mention">' + escapeHtml(alias[0]) + "</span>");
        end = mentions.lastIndex;
      } else output.push("@");
    } else if (tags[marker]) {
      const top = emphasis.at(-1);
      if (top?.marker === marker && /\S/u.test(text[start - 1] || "")) {
        output[top.index] = marker === "***" ? "<strong><em>" : "<" + tags[marker] + ">";
        output.push(marker === "***" ? "</em></strong>" : "</" + tags[marker] + ">");
        emphasis.pop();
      } else {
        if (/\S/u.test(text[end] || "")) emphasis.push({ marker, index: output.length });
        output.push(marker);
      }
    } else output.push(escapeHtml(marker));
    cursor = tokens.lastIndex = end;
  }
  output.push(escapeHtml(text.slice(cursor)).replaceAll("\n","<br>"));
  return output.join("");
}

const fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
const heading = /^ {0,3}(#{1,3})[ \t]+(.+)$/;
const quote = /^ {0,3}>[ \t]?/;
const item = /^ {0,3}([-+*]|\d{1,9}\.)[ \t]+(.+)$/;

function cells(line) {
  const row = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return row.split(/(?<!\\)\|/).map(cell => cell.trim());
}
function tableHeader(lines, i) {
  if (!lines[i].includes("|") || !lines[i + 1]?.includes("|")) return false;
  const divider = cells(lines[i + 1]);
  return divider.every(cell => /^:?-{3,}:?$/.test(cell)) && cells(lines[i]).length === divider.length;
}

function blocks(lines, mentions, depth) {
  const html = [];
  let paragraph = [];
  function flushParagraph() {
    if (paragraph.length) html.push("<p>" + inline(paragraph.join("\n"), mentions) + "</p>");
    paragraph = [];
  }
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const block = line.match(fence), title = line.match(heading), list = line.match(item);
    if (!line.trim()) { flushParagraph(); i++; continue; }
    if (block) {
      flushParagraph();
      const code = [], close = new RegExp("^ {0,3}" + block[1][0] + "{" + block[1].length + ",}[ \\t]*$");
      i++;
      while (i < lines.length && !close.test(lines[i])) code.push(lines[i++]);
      if (i < lines.length) i++;
      html.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>");
    } else if (title) {
      flushParagraph();
      const tag = "h" + title[1].length;
      html.push("<" + tag + ">" + inline(title[2], mentions) + "</" + tag + ">");
      i++;
    } else if (quote.test(line) && depth < 8) {
      flushParagraph();
      const quoted = [];
      while (i < lines.length && quote.test(lines[i])) quoted.push(lines[i++].replace(quote, ""));
      html.push("<blockquote>" + blocks(quoted, mentions, depth + 1) + "</blockquote>");
    } else if (list) {
      flushParagraph();
      const ordered = list[1].endsWith("."), tag = ordered ? "ol" : "ul";
      const start = ordered ? Number.parseInt(list[1], 10) : 1;
      html.push("<" + tag + (start !== 1 ? ' start="' + start + '"' : "") + ">");
      let entry = list;
      while (entry && entry[1].endsWith(".") === ordered) {
        html.push("<li>" + inline(entry[2], mentions) + "</li>");
        entry = lines[++i]?.match(item);
      }
      html.push("</" + tag + ">");
    } else if (tableHeader(lines, i)) {
      flushParagraph();
      const header = cells(line);
      const rowHtml = (row, tag) => "<tr>" + row.map(cell =>
        "<" + tag + ">" + inline(cell, mentions) + "</" + tag + ">").join("") + "</tr>";
      html.push('<div class="md-table"><table><thead>' + rowHtml(header, "th") + "</thead><tbody>");
      i += 2;
      while (i < lines.length && lines[i].includes("|") && !fence.test(lines[i]) &&
          !heading.test(lines[i]) && !quote.test(lines[i]) && !item.test(lines[i]))
        html.push(rowHtml(cells(lines[i++]).slice(0, header.length), "td"));
      html.push("</tbody></table></div>");
    } else {
      paragraph.push(line);
      i++;
    }
  }
  flushParagraph();
  return html.join("");
}

export function renderMarkdown(value, mentions = null) {
  return blocks(String(value ?? "").replace(/\r\n?/g, "\n").split("\n"), mentions, 0);
}

// Leave literal Markdown examples alone when stripping native transcript metadata.
const displayTokens = /^ {0,3}(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*(?=\n|$)|(?![\s\S]))|(\x60+)[^\n]*?\2|<(oai-mem-citation|environment_context|permissions|collaboration_mode|turn_aborted)\b[^>]*>[\s\S]*?<\/\3\s*>|^[ \t]*::[a-z0-9_-]+\{[^\n]*\}[ \t]*(?:\n|$)/gmu;

export function displayMessage(value, role) {
  let text = String(value ?? "").replace(/\r\n?/g, "\n");
  if (role === "user") text = text.replace(/^来源：external \/ [^\n]+\n\n/, "");
  if (text.includes("<") || text.includes("::"))
    text = text.replace(displayTokens, (block, fence, inline) => fence || inline ? block : "");
  return text.trimEnd();
}
