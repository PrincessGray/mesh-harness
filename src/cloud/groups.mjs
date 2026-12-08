import {createHash} from "node:crypto";
import {withCloudDb} from "./config.mjs";
import {parseMentions} from "../core/group-mentions.mjs";
import {needsRoster,packContext,rosterSignature,validateRosterBudget} from "../core/group-context.mjs";
import {awaitChatReply} from "../core/local-chat.mjs";

function checkpoint(key) {
  return withCloudDb(db=>{
    db.exec(`CREATE TABLE IF NOT EXISTS group_agent_cursors (
      hub_url TEXT, account_id TEXT, room_id TEXT, member_id TEXT, last_seq INTEGER DEFAULT 0,
      scanned_seq INTEGER DEFAULT 0,last_roster_version INTEGER DEFAULT 0,last_roster_signature TEXT,
      PRIMARY KEY(hub_url,account_id,room_id,member_id))`);
    if (!db.prepare("PRAGMA table_info(group_agent_cursors)").all().some(col=>col.name==="last_roster_signature")) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (!db.prepare("PRAGMA table_info(group_agent_cursors)").all().some(col=>col.name==="last_roster_signature"))
          db.exec("ALTER TABLE group_agent_cursors ADD COLUMN last_roster_signature TEXT");
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    }
    return db.prepare("SELECT * FROM group_agent_cursors WHERE hub_url=? AND account_id=? AND room_id=? AND member_id=?").get(...key)
      ?? {last_seq:0,scanned_seq:0,last_roster_version:0};
  });
}
function save(key, cursor) {
  withCloudDb(db=>db.prepare(`INSERT INTO group_agent_cursors
    (hub_url,account_id,room_id,member_id,last_seq,scanned_seq,last_roster_version,last_roster_signature)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(hub_url,account_id,room_id,member_id) DO UPDATE SET
    last_seq=max(last_seq,excluded.last_seq),scanned_seq=max(scanned_seq,excluded.scanned_seq),
    last_roster_version=CASE WHEN excluded.last_seq>last_seq THEN excluded.last_roster_version ELSE last_roster_version END,
    last_roster_signature=CASE WHEN excluded.last_seq>last_seq THEN excluded.last_roster_signature ELSE last_roster_signature END`)
    .run(...key,cursor.last_seq,cursor.scanned_seq,cursor.last_roster_version,cursor.last_roster_signature ?? null));
}

// Read backwards until the tail fills the shared packer's byte budget.
async function context(room,member,cursor,through,page,includeRoster) {
  const rows=[];
  let end=through, bytes=0;
  while(end>cursor.last_seq && bytes<16384) {
    const after=Math.max(cursor.last_seq,end-50);
    const batch=await page(after,end-after);
    if(batch.length!==end-after) throw Error("云端群聊记录不完整");
    for(const row of batch.reverse()) {
      rows.push(row);
      bytes+=Buffer.byteLength(row.content)+32;
      if(bytes>=16384)break;
    }
    end=after;
  }
  if(includeRoster) {
    try { validateRosterBudget(room); }
    catch {
      // Preserve addressable handles. Long notes and duplicate display labels give way to unread messages.
      room={...room,members:room.members.map(m=>({...m,note:"",display_name:""}))};
    }
  }
  return packContext(room,member,includeRoster,rows,through-cursor.last_seq);
}

async function targetsMember(room,member,row,page) {
  if(row.sender_type==="system" || row.sender_member_id===member.member_id) return false;
  const {addressed,targets}=parseMentions(row.content,room.members,row.sender_type);
  if(addressed || row.sender_type!=="human") return targets.some(m=>m.member_id===member.member_id);
  if(room.default_target==="all") return true;
  if(room.default_target==="last_speaker"){
    let end=row.seq-1;
    while(end>0){
      const after=Math.max(0,end-100);
      const last=(await page(after,end-after)).reverse().find(m=>m.sender_type==="agent");
      if(last)return last.sender_member_id===member.member_id;
      end=after;
    }
  }
  return false;
}

export function createGroupReceiver({url,request,bridge,signal,onLog}) {
  const jobs=new Map();
  let syncing, again=false;
  async function deliver(room,member,cursor,row,page) {
    const base="/v1/groups/"+encodeURIComponent(room.room_id);
    const post=body=>request(base+"/messages",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({
      parent_seq:row.seq,human_epoch:row.human_epoch,sender_member_id:member.member_id,...body})});
    const latest=await request(base);
    const current=latest.members.find(m=>m.member_id===member.member_id);
    if(!current || current.status!=="active" || latest.my_status!=="active" ||
       latest.human_epoch!==row.human_epoch || row.seq<=current.start_seq) return false;
    if(row.hop_count+1>latest.max_agent_hops) {
      await post({sender_type:"system",reason:"hop_limit"});
      return false;
    }
    const signature=rosterSignature(latest);
    const message=await context(latest,current,cursor,row.seq,page,needsRoster(latest,cursor,signature));
    const idempotencyKey="cloud-group:"+createHash("sha256").update(JSON.stringify([url,room.room_id,member.member_id,row.seq])).digest("hex");
    let reply;
    try {
      reply=await awaitChatReply(bridge,{harness:current.harness,thread:current.thread_id,message,
        external_source:"Mesh Harness Group",idempotencyKey},signal,{holdForApproval:true});
    } catch(e) {
      signal.throwIfAborted();
      await post({sender_type:"system",reason:"dispatch_failed",content:(e.message || "投递失败").slice(0,1000)});
      return false;
    }
    await post({sender_type:"agent",content:reply,hop_count:row.hop_count+1});
    cursor.last_roster_version=latest.roster_version ?? 0;
    cursor.last_roster_signature=signature;
    return true;
  }
  async function drain(room,member,account) {
    const key=[url,account,room.room_id,member.member_id], cursor=checkpoint(key);
    const base="/v1/groups/"+encodeURIComponent(room.room_id)+"/messages";
    const page=async(after,limit)=>(await request(base+"?after="+after+"&limit="+limit)).messages;
    let scanned=Math.max(cursor.scanned_seq,member.start_seq);
    while(scanned<room.last_seq){
      signal.throwIfAborted();
      const rows=await page(scanned,Math.min(100,room.last_seq-scanned));
      if(!rows.length)throw Error("云端群聊记录不完整");
      for(const row of rows){
        if(row.seq!==scanned+1 || row.room_id!==room.room_id) throw Error("云端群聊序号不连续");
        if(row.human_epoch===room.human_epoch && await targetsMember(room,member,row,page)){
          try {
            if(await deliver(room,member,cursor,row,page))cursor.last_seq=row.seq;
          } catch(e) {
            if(e.status!==409)throw e; // Superseded epoch.
          }
        }
        scanned=row.seq;cursor.scanned_seq=scanned;
        save(key,cursor);
      }
    }
  }
  function schedule(room,account) {
    if(room.my_status!=="active")return;
    for(const member of room.members.filter(m=>m.owner_account_id===account && m.status==="active" && m.thread_id)){
      const key=JSON.stringify([account,room.room_id,member.member_id]);
      const old=jobs.get(key);
      if(old){old.next={room,member};continue;}
      const slot={next:{room,member}};jobs.set(key,slot);
      void (async()=>{
        while(slot.next && !signal.aborted) {
          const next=slot.next;slot.next=null;
          await drain(next.room,next.member,account);
        }
      })().catch(e=>{if(!signal.aborted && ![403,404].includes(e.status))onLog("[group] "+e.message);})
        .finally(()=>jobs.delete(key));
    }
  }
  function sync(account) {
    if(syncing){again=true;return syncing;}
    syncing=(async()=>{
      do {
        again=false;
        const {rooms}=await request("/v1/groups");
        for(const room of rooms ?? [])schedule(room,account);
      } while(again && !signal.aborted);
    })().catch(e=>{if(!signal.aborted && e.status!==404)onLog("[group] "+e.message);}).finally(()=>{syncing=null;});
    return syncing;
  }
  return {sync};
}
