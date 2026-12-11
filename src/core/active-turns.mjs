// The routing directory needs outstanding work even after the recent-history window has moved on.
const statuses = new Set([
  "queued", "dispatching", "running", "native_queued", "native_running",
  "awaiting_input", "awaiting_approval", "delivery_uncertain",
]);

export const hasRoutingActivity = turn => Boolean(turn && !turn.completed_at && statuses.has(turn.status));

export function listTurnRows(db, { activeOnly = false, codex = false } = {}) {
  const fields = codex ? "id" : "*";
  if (!activeOnly) return db.prepare(`SELECT ${fields} FROM turns ORDER BY rowid DESC LIMIT ${codex ? 20 : 30}`).all();
  const status = codex ? "json_extract(data,'$.status')" : "status";
  const unfinished = codex ? " AND json_extract(data,'$.completed_at') IS NULL" : "";
  // A native branch receipt is resolved by the adapter before the router filters its public status.
  const candidates = [...statuses, "branch"];
  const parameters = candidates.map(() => "?").join(",");
  return db.prepare(`SELECT ${fields} FROM turns WHERE ${status} IN (${parameters})${unfinished} ORDER BY rowid DESC`).all(...candidates);
}
