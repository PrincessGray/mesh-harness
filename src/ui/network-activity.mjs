// The directory contains connection changes; message activity has its own timestamps.
export function messagePreview(row) {
  const body = row.reply || row.body || row.content || row.text || "";
  const files = row.files?.length ? row.files : row.attachments;
  const text = String(body).replace(/\s+/g, " ").trim().slice(0, 160) ||
    (files?.length ? "[附件] " + (files[0]?.name || "文件") : "");
  const at = (row.reply && row.updated_at) || row.created_at || row.timestamp;
  return text && at ? {text, at} : null;
}

// Store only read timestamps, scoped by the dashboard account. First sync establishes a baseline.
export function networkReadState(storage, scope) {
  const key = "mesh-harness.network-read.v1:" + scope;
  let seen;
  try { seen = new Map(JSON.parse(storage.getItem(key)) || []); } catch { seen = new Map(); }
  const unread = new Set();
  let pendingSave = false;
  function acknowledge(id, at) {
    unread.delete(id);
    if ((seen.get(id) || 0) >= at) return;
    seen.delete(id);
    seen.set(id,at);
    if (seen.size > 1024) seen.delete(seen.keys().next().value);
    if (!pendingSave) {
      pendingSave = true;
      queueMicrotask(() => {
        pendingSave = false;
        try { storage.setItem(key,JSON.stringify([...seen])); } catch {}
      });
    }
  }
  function observe(id, row, preview, accountId, visible) {
    const at = Date.parse(preview.at);
    if (!Number.isFinite(at)) return;
    const mine = !row.reply && (row.role === "user" || row.sender_role === "guest" ||
      (row.sender_type !== "agent" && [row.sender_id,row.sender_account_id,row.sender_user_id].includes(accountId || "local")));
    if (visible || mine || !seen.has(id)) acknowledge(id,at);
    else if (at > seen.get(id)) unread.add(id);
  }
  return {unread, acknowledge, observe};
}

export function networkActivity({api, changed, observe = () => {}}) {
  const previews = new Map(), cursors = new Map(), checked = new Map(), jobs = new Map();
  let workers = 0, generation = 0, flush = false;

  function remember(id, rows) {
    let best = previews.get(id), latestRow;
    for (const row of rows) {
      const next = messagePreview(row);
      if (next && (!best || Date.parse(next.at) >= Date.parse(best.at))) {
        best = next; latestRow = row;
      }
    }
    const prior = previews.get(id);
    if (!best || (prior?.text === best.text && prior.at === best.at)) return;
    previews.set(id, best);
    observe(id, latestRow, best);
    if (!flush) {
      flush = true;
      queueMicrotask(() => { flush = false; changed(); });
    }
  }

  async function read({id, kind, seq, stamp}, version) {
    let cursor = cursors.get(id) || 0;
    const room = kind === "groups", guest = kind === "pair";
    if (room && seq != null) cursor = Math.max(cursor, seq - 1);
    const limit = guest ? 64 : 200;
    for (;;) {
      const params = guest ? "after=" + cursor + "&wait=0" :
        (room ? "after=" : "since=") + cursor + "&limit=" + limit;
      const page = await api("/api/" + kind + "/" + encodeURIComponent(id) + "/messages?" + params);
      if (version !== generation) return;
      const rows = page.messages || [];
      remember(id, rows);
      const last = Number(rows.at(-1)?.seq);
      if (!last || last <= cursor) break;
      cursors.set(id, cursor = last);
      if (rows.length < limit || room) break;
    }
    checked.set(id, {stamp, time:Date.now()});
  }

  function drain() {
    while (workers < 4 && jobs.size) {
      const [id, job] = jobs.entries().next().value;
      jobs.delete(id);
      const version = generation;
      workers++;
      job.inFlight.add(id);
      void read(job, version).catch(() => {}).finally(() => {
        workers--;
        job.inFlight.delete(id);
        drain();
      });
    }
  }
  let inFlight = new Set();
  function schedule(kind, items) {
    const now = Date.now();
    for (const row of items) {
      const id = row.room_id || row.guest_id || row.channel_id;
      if (!id || row.my_status === "pending" || (kind === "pair" && row.status !== "active")) continue;
      const historical = kind === "channels" && (["expired","revoked","closed"].includes(row.status) ||
        (row.expires_at && Date.parse(row.expires_at) <= now));
      if (historical && (row.peer_account_id === null || row.peer_account_id === "")) continue;
      if (historical && row.last_message) continue;
      const stamp = [row.last_seq, row.updated_at, row.status].join("|");
      const prior = checked.get(id);
      if (prior?.stamp === stamp && (kind === "groups" || historical || now - prior.time < 45000)) continue;
      if (!inFlight.has(id)) jobs.set(id, {id, kind, seq:row.last_seq, stamp, inFlight});
    }
    drain();
  }
  function clear() {
    generation++;
    previews.clear(); cursors.clear(); checked.clear(); jobs.clear(); inFlight = new Set();
  }
  return {previews, remember, schedule, clear};
}
