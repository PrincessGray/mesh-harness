// Apply this projection to every fresh history snapshot, before creating any bubbles.
// Session delivery failures remain visible. A direct human-only view also hides Agent receipts.
export function filterAgentMessages(kind, rows, hideAgents) {
  if (!hideAgents || !["direct", "contact", "group"].includes(kind)) return { rows, hiddenCount: 0 };

  const visible = [];
  let hiddenCount = 0;
  for (const row of rows) {
    const agent = row.sender_type === "agent";
    if (kind === "direct" && (agent || row.response_to)) {
      hiddenCount += 1 + Number(Boolean(row.reply && row.state !== "failed"));
      continue;
    }
    if (kind === "group") {
      if (agent) hiddenCount++;
      else visible.push(row);
      continue;
    }

    if (row.response_to && row.state === "failed") {
      // channelMessageParts renders this standalone delivery receipt as an error.
      visible.push(row);
      continue;
    }

    const failed = row.state === "failed";
    if (row.reply && !failed) hiddenCount++;
    if (agent) {
      hiddenCount++;
      if (failed && row.reply) {
        // Keep the delivery failure in the existing error renderer, but redact
        // the outgoing Agent text and attachments from the display projection.
        visible.push({ ...row, body: "", files: [], attachments: [] });
      }
    } else {
      visible.push(row.reply && !failed ? { ...row, reply: "" } : row);
    }
  }
  return { rows: visible, hiddenCount };
}

export function createAgentVisibility() {
  const hidden = new Set();
  const key = (scope, kind, id) => JSON.stringify([scope, kind, id]);
  return {
    get(scope, kind, id) { return hidden.has(key(scope, kind, id)); },
    toggle(scope, kind, id) {
      const chat = key(scope, kind, id);
      if (hidden.delete(chat)) return false;
      hidden.add(chat);
      return true;
    },
  };
}

export function agentToggleLabel(hidden, count) {
  if (!hidden) return "隐藏 Agent";
  return count > 0 ? `已隐藏 Agent (${count})` : "已隐藏 Agent";
}

export function agentHiddenEmpty(count) {
  return `已隐藏 ${count} 条 Agent 发言，点击顶栏按钮恢复显示`;
}
