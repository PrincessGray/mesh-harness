import { randomUUID, createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { ledgerPath, openTurnLedger } from "./adapters/deepseek-ledger.mjs";
import { waitForTurn } from "./wait-turn.mjs";

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const terminal = state => state === "agent_done" || state === "failed";
const joined = "SELECT t.*, c.hub,c.account,c.msg_id,c.seq,c.fingerprint FROM turns t JOIN cloud_messages c ON c.turn_id=t.id";
const now = () => new Date().toISOString();

function receipt(row) {
  if (!row) return null;
  const route = JSON.parse(row.route), source = JSON.parse(row.origin);
  return {turn_id:row.id,harness:"channel",transport:"cloud_channel",channel_id:row.thread,
    msg_id:row.msg_id,message_id:row.msg_id,thread_id:row.thread,title:route.to.label,route,source,
    source_harness:source.harness,source_thread:source.thread,wake_on_return:route.wake_on_return,
    mode:row.mode,message:row.body,status:row.status,reply:row.reply,error:row.error,
    started_at:row.created,updated_at:row.updated,return_status:row.return_status,return_turn_id:row.return_turn};
}

export function createChannelTurns(options) {
  const file = path.join(path.dirname(ledgerPath(options)), "channel-turns.sqlite");
  let db;
  const early = new Map();
  function open() {
    if (db) return db;
    db = openTurnLedger(file);
    db.exec(`CREATE TABLE IF NOT EXISTS cloud_messages(
      turn_id TEXT PRIMARY KEY REFERENCES turns(id), hub TEXT NOT NULL, account TEXT NOT NULL,
      msg_id TEXT, seq INTEGER, fingerprint TEXT NOT NULL, UNIQUE(hub,account,msg_id));
      CREATE INDEX IF NOT EXISTS cloud_owner ON cloud_messages(hub,account);`);
    // A POST may have reached the Hub before the previous process got its ID.
    // Never resend it automatically. A still-live publisher owns its reservation.
    for (const row of db.prepare("SELECT id,pid FROM turns WHERE status='dispatching'").all()) {
      let gone = false;
      try { process.kill(row.pid,0); } catch (e) { gone = e.code === "ESRCH"; }
      if (gone) fail(row.id,"delivery_uncertain","发送进程退出，尚未取得云端消息编号，投递结果待核实");
    }
    return db;
  }
  const exists = () => !!db || existsSync(file);
  function get(id) { return exists() ? receipt(open().prepare(joined+" WHERE t.id=?").get(id)) : null; }
  function fail(id,status,reason) {
    open().prepare("UPDATE turns SET status=?,error=?,updated=? WHERE id=? AND status='dispatching'").run(status,String(reason),now(),id);
  }
  function apply(hub, account, msg) {
    if (!exists() || !msg?.msg_id || !msg.channel_id || msg.sender_id !== account ||
        msg.channel_kind === "direct" || !terminal(msg.state)) return false;
    const failed = msg.state === "failed";
    const updated = open().prepare(`UPDATE turns SET status=?,reply=CASE WHEN mode='cowork' AND ?='completed' THEN '' ELSE ? END,error=?,updated=?
      WHERE status='running' AND thread=? AND id=(SELECT turn_id FROM cloud_messages WHERE hub=? AND account=? AND msg_id=?)`)
      .run(failed?"failed":"completed",failed?"failed":"completed",failed?null:String(msg.reply ?? ""),failed?String(msg.reply || msg.error || "远端执行失败"):null,
        now(),msg.channel_id,hub,account,msg.msg_id);
    if (updated.changes) return true;
    // SSE may beat the HTTP response. Buffer only while a matching POST is in flight.
    if (open().prepare(joined+" WHERE c.hub=? AND c.account=? AND t.thread=? AND t.status='dispatching' LIMIT 1").get(hub,account,msg.channel_id)) {
      if (early.size >= 128) early.delete(early.keys().next().value);
      early.set(JSON.stringify([hub,account,msg.channel_id,msg.msg_id]),msg);
    }
    return false;
  }

  async function send({route, hub, account, message, policy, key, fingerprint, post, timeoutSec, resumeOnTimeout, onTerminal}) {
    const conn = open(), channel = route.to.thread;
    const origin = {harness:route.from.harness,thread:route.from.thread};
    if (key != null && (typeof key !== "string" || !key.trim())) throw Error("无效幂等键");
    const idem = key ? hash([hub,account,origin,key]) : null;
    const signature = hash([channel,route.to.target_thread_id,route.reply_to,message,policy,resumeOnTimeout,fingerprint]);
    let id = "cloud_" + randomUUID(), fresh = true;
    conn.exec("BEGIN IMMEDIATE");
    try {
      const prior = idem && conn.prepare(joined+" WHERE t.idem=?").get(idem);
      if (prior) {
        if (prior.fingerprint !== signature) throw Error("幂等键已用于不同请求");
        fresh=false; id=prior.id;
      } else {
        const stamp=now();
        conn.prepare(`INSERT INTO turns(id,idem,thread,body,mode,route,origin,status,pid,created,updated,return_status)
          VALUES(?,?,?,?,?,?,?,'dispatching',?,?,?,?)`).run(id,idem,channel,message,policy.mode,JSON.stringify(route),
            JSON.stringify(origin),process.pid,stamp,stamp,policy.wake_on_return?null:"blocked");
        conn.prepare("INSERT INTO cloud_messages(turn_id,hub,account,fingerprint) VALUES(?,?,?,?)").run(id,hub,account,signature);
      }
      conn.exec("COMMIT");
    } catch (e) { conn.exec("ROLLBACK"); throw e; }

    let accepted;
    if (fresh) {
      try {
        const ack = await post();
        const msgId = ack.msg_id || ack.message_id;
        if (!msgId || ack.channel_id !== channel || (ack.sender_id && ack.sender_id !== account) || ack.channel_kind === "direct")
          throw Error("云端未返回匹配的投递回执");
        conn.exec("BEGIN IMMEDIATE");
        try {
          conn.prepare("UPDATE cloud_messages SET msg_id=?,seq=? WHERE turn_id=?").run(msgId,ack.seq ?? null,id);
          const delivered = policy.mode === "cowork" && !policy.wait;
          conn.prepare("UPDATE turns SET status=?,updated=? WHERE id=?").run(delivered ? "completed" : "running",now(),id);
          conn.exec("COMMIT");
        } catch(e) { conn.exec("ROLLBACK"); throw e; }
        if (!policy.wait) accepted = get(id);
        const k = JSON.stringify([hub,account,channel,msgId]);
        const event = early.get(k) ?? {...ack,msg_id:msgId};
        early.delete(k);
        if (apply(hub,account,event)) onTerminal();
      } catch (e) {
        fail(id,e.status>=400 && e.status<500 ? "failed" : "delivery_uncertain",e.message);
        onTerminal();
      }
    }
    if (accepted) return accepted;
    const turn = await waitForTurn(() => get(id), {wait:policy.wait,timeoutSec,pollMs:options.pollMs,pending:["dispatching","running"]});
    if (!turn.wait_timed_out || !resumeOnTimeout) return turn;
    // Transfer ownership to the async return pump only if the synchronous waiter
    // really timed out. If a receipt won the race, return it synchronously.
    const released = conn.prepare(`UPDATE turns SET return_status=NULL,route=json_set(route,'$.wake_on_return',json('true'))
      WHERE id=? AND status IN ('dispatching','running') AND return_status='blocked'`).run(id);
    if (released.changes) return {...turn,wake_on_return:true,return_status:null};
    const current = get(id);
    return ["running","dispatching"].includes(current.status) ? {...current,wait_timed_out:true} : current;
  }

  return {name:"channel",send,apply,
    getTurnStatus({turnId}={}) {
      if (turnId) return get(turnId);
      return {turns:exists()?open().prepare(joined+" ORDER BY t.rowid DESC LIMIT 30").all().map(receipt):[]};
    },
    pendingMessages(hub,account) {
      return exists()?open().prepare(`SELECT t.thread AS channel_id,c.seq,c.msg_id FROM cloud_messages c JOIN turns t ON t.id=c.turn_id
        WHERE c.hub=? AND c.account=? AND t.status='running' ORDER BY t.thread,c.seq`).all(hub,account):[];
    },
    pendingReturns() {
      return exists()?open().prepare(joined+" WHERE t.status IN ('completed','failed','delivery_uncertain') AND t.return_status IS NULL AND t.return_turn IS NULL").all().map(receipt):[];
    },
    markReturn(id,turn) {
      open().prepare("UPDATE turns SET return_turn=?,return_status=?,updated=? WHERE id=? AND return_status IS NULL").run(turn.turn_id,turn.status,now(),id);
    },
    close(){db?.close();db=null;early.clear();}
  };
}
