import {randomUUID} from "node:crypto";
import {routeHeader} from "../addresses.mjs";
import {dshDirectory} from "./deepseek-directory.mjs";
import {homeKey,openLedger,ledgerPath} from "./deepseek-ledger.mjs";
import {parseDshApprovalEvent} from "./deepseek-headless.mjs";

// The controller stores requestId as source.rpcId both in the inbox and in the
// admitted user/message. Forks can inherit events, so ignore their copied prefix.
export function nativeReceipt(session,id){
  let accepted=false,turn=null,matched=false,other=false,answer="",pendingApproval=null;
  for(const e of session.log){
    if(e.seq < (session.inheritedEventCount||0))continue;
    const data=e.data||{};
    if(e.type==="agent/inbox/spliced" && data.inserted?.some(m=>m.source?.rpcId===id))accepted=true;
    if(e.type==="turn/start"){
      if(matched)return {error:"原生轮次被中断，缺少与请求对应的结束记录"};
      turn=data.turn;matched=false;other=false;answer="";pendingApproval=null;
    }else if(e.type==="user/message" && data.source?.kind==="user"){
      if(data.source.rpcId===id){matched=true;accepted=true;}
      else other=true;
    }else if(e.type==="assistant/message" && matched){
      pendingApproval=null;
      const blocks=data.message?.content;
      if(Array.isArray(blocks))answer=blocks.filter(b=>b.type==="text").map(b=>b.text).join("").trim();
    }else if(e.type==="turn/end" && data.turn===turn){
      if(matched){
        if(other)return {error:"同一原生轮次合并了另一条用户输入，无法单独归属回复"};
        if(data.reason?.kind!=="completed")return {error:"DSH 原生轮次结束："+(data.reason?.kind||"unknown")};
        return answer?{reply:answer}:{error:"DSH 原生轮次完成，但没有最终回复正文"};
      }
      turn=null;other=false;answer="";pendingApproval=null;
    }else if(matched){
      const parsed=parseDshApprovalEvent({type:e.type,...data});
      if(parsed){
        pendingApproval=parsed.approval_event?parsed:null;
      }
    }
  }
  return {accepted,...(pendingApproval && {pendingApproval})};
}

export function createLivePump(ctx,options){
  const home=homeKey(options.dshHome),dir=dshDirectory(options.dshHome);
  const db=openLedger(ledgerPath(options)),owner=randomUUID(),stop=new AbortController();
  let current=null,closing=false,lastHeartbeat=0;
  const owned=db.prepare("SELECT 1 FROM live_deliveries WHERE id=? AND owner=?");
  async function processRow(row){
    const signal=AbortSignal.any([stop.signal,AbortSignal.timeout(8000)]);
    const complete=(status,reply,error)=>{
      if(!closing)db.prepare(`UPDATE turns SET status=?,reply=?,error=?,approval_event=NULL,updated=? WHERE id=? AND status IN ('native_queued','native_running','awaiting_approval','awaiting_input')
        AND EXISTS(SELECT 1 FROM live_deliveries d WHERE d.id=turns.id AND d.owner=?)`)
        .run(status,reply,error,new Date().toISOString(),row.id,owner);
    };
    try{
      // Consult the native archive gate and registry again just before admission.
      if(ctx.workspaceRegistry.archivedSessionIds.includes(row.thread))throw Object.assign(Error("DSH 会话已归档"),{code:"THREAD_UNAVAILABLE"});
      let receipt={accepted:false};
      if(["native_running","awaiting_approval","awaiting_input"].includes(row.status)){
        receipt=await ctx.sessionQuery.inspectSession(row.thread,s=>nativeReceipt(s,row.id),signal);
        if(receipt.reply){complete("completed",receipt.reply,null);return;}
        if(receipt.error){complete("failed",null,receipt.error);return;}
        if(receipt.pendingApproval){
          if(!closing)db.prepare("UPDATE turns SET status=?,approval_event=?,updated=? WHERE id=?")
            .run(receipt.pendingApproval.status,JSON.stringify(receipt.pendingApproval.approval_event),new Date().toISOString(),row.id);
          return;
        }else if(["awaiting_approval","awaiting_input"].includes(row.status)){
          if(!closing)db.prepare("UPDATE turns SET status='native_running',approval_event=NULL,updated=? WHERE id=?")
            .run(new Date().toISOString(),row.id);
        }
        if(row.admitted || receipt.accepted){
          if(!row.admitted)db.prepare("UPDATE live_deliveries SET admitted=1 WHERE id=? AND owner=?").run(row.id,owner);
          return;
        }
      }
      // A newly created native session can predate its first on-disk catalogue entry.
      if(row.mode!=="create")await dir.resolveThread(row.thread);
      const state=await ctx.sessionController.state({sessionId:row.thread},signal);
      if(state.running || state.pendingInput?.length)return;
      signal.throwIfAborted();
      if(!owned.get(row.id,owner))return;
      db.prepare("UPDATE turns SET status='native_running',updated=? WHERE id=?").run(new Date().toISOString(),row.id);
      const result=await ctx.sessionController.prompt({sessionId:row.thread,requestId:row.id,mode:"queue",
        content:[{type:"text",text:row.mode==="create" ? row.body : routeHeader(JSON.parse(row.route))+"\n\n"+row.body}]},signal);
      if(!result?.accepted)throw Error("DSH 拒绝接收这条消息");
      if(!closing)db.prepare("UPDATE live_deliveries SET admitted=1 WHERE id=? AND owner=?").run(row.id,owner);
    }catch(e){
      if(stop.signal.aborted)return;
      // An interrupted acknowledgement may already have entered the native inbox.
      // The next observation retries the same native requestId, never a new prompt.
      if(signal.aborted || e?.code==="session/agent-busy")return;
      complete("failed",null,String(e?.message||e).slice(0,400));
    }
  }

  async function run(){
    const time=Date.now();
    if(time-lastHeartbeat>=5000){
      db.prepare("INSERT INTO live_hosts(home,seen) VALUES(?,?) ON CONFLICT(home) DO UPDATE SET seen=excluded.seen").run(home,time);
      lastHeartbeat=time;
    }
    const creation=db.prepare("UPDATE empty_sessions SET state='creating' WHERE rowid=(SELECT rowid FROM empty_sessions WHERE home=? AND state='queued' ORDER BY rowid LIMIT 1) RETURNING *").get(home);
    if (creation) {
      try {
        let workspaceId;
        if(creation.cwd){
          const existing=ctx.workspaceRegistry.list().find(w=>w.path && homeKey(w.path)===homeKey(creation.cwd));
          const workspace=existing ?? await ctx.workspaceRegistry.create(creation.cwd);
          if(!workspace?.id)throw Error("DSH 未确认创建请求的工作区");
          workspaceId=workspace.id;
        }
        const result=await ctx.sessionController.create({sessionId:creation.session_id,...(workspaceId && {workspaceId})});
        if(result.sessionId!==creation.session_id) throw Error("DSH 返回的会话标识不一致");
        // The group display name is durable even on hosts without the native rename service.
        if (creation.title && typeof ctx.sessionController.rename==="function")
          try { await ctx.sessionController.rename({sessionId:result.sessionId,title:creation.title}); } catch { /* Native title is optional. */ }
        db.prepare("UPDATE empty_sessions SET state='created' WHERE home=? AND request_id=?").run(home,creation.request_id);
      } catch(e) {
        const error=String(e.message||e).slice(0,400);
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("UPDATE empty_sessions SET state='failed',error=? WHERE home=? AND request_id=?").run(error,home,creation.request_id);
          if(creation.turn_id) db.prepare("UPDATE turns SET status='failed',error=?,updated=? WHERE id=?").run(error,new Date().toISOString(),creation.turn_id);
          db.exec("COMMIT");
        } catch(writeError) { db.exec("ROLLBACK"); throw writeError; }
      }
    }
    const rows=db.prepare(`SELECT t.*,d.admitted FROM live_deliveries d JOIN turns t ON t.id=d.id
      WHERE d.home=? AND (d.owner=? OR d.lease<?)
      AND (t.mode!='create' OR EXISTS(SELECT 1 FROM empty_sessions e WHERE e.turn_id=t.id AND e.state='created'))
      AND t.status IN ('native_queued','native_running','awaiting_approval','awaiting_input')
      AND NOT EXISTS(SELECT 1 FROM turns p WHERE p.thread=t.thread AND p.rowid<t.rowid AND p.status IN ('native_queued','native_running','queued','running','awaiting_approval','awaiting_input'))
      ORDER BY d.lease,t.rowid LIMIT 16`).all(home,owner,time);
    await Promise.all(rows.map(async row=>{
      if(db.prepare("UPDATE live_deliveries SET owner=?,lease=? WHERE id=? AND (owner=? OR lease<?)").run(owner,time+30000,row.id,owner,time).changes)
        await processRow(row);
    }));
  }
  function tick(){
    if(closing)return Promise.resolve();
    return current??=run().finally(()=>{current=null;});
  }
  async function close(){
    closing=true;stop.abort();
    try{await current;}finally{db.prepare("UPDATE live_deliveries SET lease=0 WHERE owner=?").run(owner);db.close();}
  }
  return {tick,close};
}
