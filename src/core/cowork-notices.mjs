// Count dispatches per destination. Persist the decision for a keyed retry so the
// native adapter sees the same prompt, even after a restart or concurrent sends.
export function coworkNoticeDue(db, destination, deliveryKey = null) {
  const scope = JSON.stringify(destination);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS cowork_counts (
      scope TEXT PRIMARY KEY, deliveries INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cowork_notice_keys (
      scope TEXT NOT NULL, delivery_key TEXT NOT NULL, show_notice INTEGER NOT NULL,
      PRIMARY KEY(scope, delivery_key)
    ) WITHOUT ROWID`);
    const previous = deliveryKey && db.prepare(
      "SELECT show_notice FROM cowork_notice_keys WHERE scope=? AND delivery_key=?"
    ).get(scope, deliveryKey);
    let due;
    if (previous) {
      due = Boolean(previous.show_notice);
    } else {
      const {deliveries} = db.prepare(`INSERT INTO cowork_counts(scope,deliveries) VALUES(?,1)
        ON CONFLICT(scope) DO UPDATE SET deliveries=deliveries+1 RETURNING deliveries`).get(scope);
      due = (deliveries - 1) % 10 === 0;
      if (deliveryKey) db.prepare("INSERT INTO cowork_notice_keys VALUES(?,?,?)").run(scope, deliveryKey, Number(due));
    }
    db.exec("COMMIT");
    return due;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
