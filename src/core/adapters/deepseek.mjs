import { listTurnRows } from "../active-turns.mjs";
import { SEND_MODES } from "../mesh-modes.mjs";
import {homeKey,openLedger,ledgerPath} from "./deepseek-ledger.mjs";
import {existsSync} from "node:fs";
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {fileURLToPath,pathToFileURL} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import {routeHeader} from "../addresses.mjs";
import {dshDirectory,sessionWorkspace,chatSnapshot} from "./deepseek-directory.mjs";
import {initJobs,reserveJob,pollJob} from "../branch-jobs.mjs";
import {runDeepSeek} from "./deepseek-headless.mjs";

const worker=fileURLToPath(import.meta.url);
const now=()=>new Date().toISOString();

function connect(file){
  const db=openLedger(file);
  initJobs(db);
  return db;
}

async function execute(file,home,id,run=runDeepSeek){
  const db=connect(file);
  try{
    // Only one worker can take a given session. A restarted process may poll
    // the same id, but can never invoke headless a second time for that turn.
    const row=db.prepare(`UPDATE turns AS t SET status='running',pid=?,updated=?
      WHERE id=? AND status='queued' AND NOT EXISTS(SELECT 1 FROM live_deliveries d WHERE d.id=t.id) AND NOT EXISTS(
        SELECT 1 FROM turns p WHERE p.thread=t.thread AND p.rowid<t.rowid AND p.status IN ('running','queued','native_queued','native_running'))
      RETURNING *`).get(process.pid,now(),id);
    if(!row)return;
    try{
      const target=await dshDirectory(home).resolveThread(row.thread);
      // Work queued before the native transport existed has no delivery row.
      // Recheck the selected preset here as it can also change after enqueue.
      if(target.preset){
        db.exec("BEGIN IMMEDIATE");
        try{
          db.prepare("INSERT OR IGNORE INTO live_deliveries(id,home) VALUES(?,?)").run(id,homeKey(home));
          db.prepare("UPDATE turns SET status='native_queued',pid=NULL,updated=? WHERE id=?").run(now(),id);
          db.exec("COMMIT");
        }catch(error){db.exec("ROLLBACK");throw error;}
        return;
      }
      if((await chatSnapshot(target,{history:false})).busy){
        db.prepare("UPDATE turns SET status='queued',pid=NULL,updated=? WHERE id=?").run(now(),id);
        return;
      }
      const cwd=await sessionWorkspace(target);
      const prompt=routeHeader(JSON.parse(row.route))+"\n\n"+row.body;
      const onApproval=({status,approval_event})=>{
        try{
          db.prepare("UPDATE turns SET status=?,approval_event=?,updated=? WHERE id=? AND status IN ('running','awaiting_approval','awaiting_input')")
            .run(status,approval_event?JSON.stringify(approval_event):null,now(),id);
        }catch{}
      };
      const reply=await run({sessionId:target.thread_id,home,cwd,prompt,onApproval});
      if(typeof reply!=="string"||!reply.trim())throw Error("DSH 未返回最终回复");
      db.prepare("UPDATE turns SET status='completed',reply=?,approval_event=NULL,updated=? WHERE id=?").run(reply,now(),id);
    }catch(e){
      db.prepare("UPDATE turns SET status='failed',error=?,approval_event=NULL,updated=? WHERE id=?").run(String(e.message).slice(0,400),now(),id);
    }
  }finally{db.close();}
}

function spawnWorker(file,home,id){
  const child=spawn(process.execPath,[worker,file,home,id],{stdio:"ignore",windowsHide:true,detached:true});
  child.on("error",e=>console.error("[deepseek worker]",e.code||e.name));child.unref();
}

export function createDeepSeekAdapter(options={}){
  const home=options.dshHome||process.env.DSH_HOME||path.join(os.homedir(),".dsh");
  const file=ledgerPath(options);
  const nativeHome=homeKey(home);
  const directory=dshDirectory(home);
  let connection;
  const db=()=>connection??=connect(file);

  function pump(){
    if(!existsSync(file))return;
    const conn=db();
    for(const row of conn.prepare("SELECT id,pid FROM turns WHERE status='running' AND NOT EXISTS(SELECT 1 FROM live_deliveries d WHERE d.id=turns.id)").all()){
      try{process.kill(row.pid,0);}catch(e){
        if(e.code==="ESRCH")conn.prepare("UPDATE turns SET status='failed',error=?,updated=? WHERE id=? AND status='running' AND pid=?")
          .run("DSH 工作进程已中断，投递结果无法确认，未重投",now(),row.id,row.pid);
      }
    }
    for(const row of conn.prepare("SELECT id FROM turns WHERE status='branch'").all())branchState(row.id);
    const time=Date.now();
    const candidates=conn.prepare(`SELECT q.id FROM turns q WHERE q.status='queued' AND q.launched<? AND NOT EXISTS(SELECT 1 FROM live_deliveries d WHERE d.id=q.id) AND NOT EXISTS(
       SELECT 1 FROM turns p WHERE p.thread=q.thread AND p.rowid<q.rowid AND p.status IN ('running','queued','native_queued','native_running'))`).all(time-5000);
    for(const {id} of candidates){
      if(!conn.prepare("UPDATE turns SET launched=? WHERE id=? AND status='queued' AND launched<?").run(time,id,time-5000).changes)continue;
      if(options.deepseekRunner)setImmediate(()=>execute(file,home,id,options.deepseekRunner).catch(e=>console.error("[deepseek worker]",e.message)));
      else spawnWorker(file,home,id);
    }
  }

  function branchState(id){
    const outcome=pollJob(db(),file,id,options.branchRunner);
    if(outcome && ["completed","failed"].includes(outcome.status)){
      db().prepare("UPDATE turns SET status=?,reply=?,error=?,updated=? WHERE id=? AND status='branch'")
        .run(outcome.status,outcome.reply,outcome.error,now(),id);
    }
    return outcome;
  }
  function view(row){
    if(!row)return null;
    const route=JSON.parse(row.route);
    const status=row.status==="native_queued"?"queued":row.status==="native_running"?"running":row.status;
    const live=db().prepare("SELECT h.seen FROM live_deliveries d LEFT JOIN live_hosts h ON h.home=d.home WHERE d.id=?").get(row.id);
    return {turn_id:row.id,harness:"deepseek",thread_id:row.thread,title:route.to.label,
      source:row.origin?JSON.parse(row.origin):null,route,mode:row.mode,message:row.body,status,
      ...(row.mode==="create" && {needs_id:true}),
      approval_event:row.approval_event?JSON.parse(row.approval_event):null,
      ...(live && {transport:"dsh_plugin",...(status==="queued" && (!live.seen || live.seen<Date.now()-15000) && {waiting_for:"dsh_plugin"})}),
      handoff_id:row.handoff,reply:row.reply||"",error:row.error,started_at:row.created,updated_at:row.updated,
      return_turn_id:row.return_turn,return_status:row.return_status,...branchState(row.id)};
  }
  function getTurnStatus({turnId,idempotencyKey,activeOnly=false}={}){
    if(!existsSync(file))return turnId || idempotencyKey ? null : {turns:[]};
    if (idempotencyKey) return view(db().prepare("SELECT * FROM turns WHERE idem=?").get(idempotencyKey));
    return turnId?view(db().prepare("SELECT * FROM turns WHERE id=?").get(turnId)):
      {turns:listTurnRows(db(), {activeOnly}).map(view)};
  }
  async function send({thread,message,mode="task",source=null,route,handoffId=null,idempotencyKey=null,wait=false,suppressReturn = false, onSubmitted = null, timeoutSec=900}={}){
    if(!route || typeof message!=="string"||!message.trim()||!SEND_MODES.includes(mode))throw Error("缺少来源、目标、消息或有效模式");
    if(idempotencyKey!==null && (typeof idempotencyKey!=="string"||!idempotencyKey.trim()))throw Error("无效的幂等键");
    const target=await directory.resolveThread(thread);
    const id="dsh_"+randomUUID().replace(/-/g,"").slice(0,8),stamp=now(),body=route.return_of?message:message.trim(),origin=source?JSON.stringify(source):null;
    const conn=db();
    const snap=mode==="chat"?await chatSnapshot(target):null;
    conn.exec("BEGIN IMMEDIATE");
    try{
      const busy=snap && (snap.busy || conn.prepare("SELECT 1 FROM turns WHERE thread=? AND status IN ('queued','running','native_queued','native_running') LIMIT 1").get(target.thread_id));
      const inserted=conn.prepare(`INSERT INTO turns(id,idem,thread,body,mode,route,origin,handoff,status,created,updated,return_status)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(idem) DO NOTHING`)
        .run(id,idempotencyKey,target.thread_id,body,mode,JSON.stringify(route),origin,handoffId,busy?"branch":"queued",stamp,stamp, suppressReturn ? "blocked" : null);
      if(inserted.changes && !busy && (target.preset || conn.prepare("SELECT 1 FROM live_hosts WHERE home=? AND seen>?").get(nativeHome,Date.now()-15000))){
        conn.prepare("UPDATE turns SET status='native_queued' WHERE id=?").run(id);
        conn.prepare("INSERT INTO live_deliveries(id,home) VALUES(?,?)").run(id,nativeHome);
      }
      if(inserted.changes && busy)reserveJob(conn,id,"deepseek",routeHeader(route)+"\n\n"+body,snap,target.thread_id,home);
      conn.exec("COMMIT");
    }catch(error){conn.exec("ROLLBACK");throw error;}
    const row=idempotencyKey?conn.prepare("SELECT * FROM turns WHERE idem=?").get(idempotencyKey):conn.prepare("SELECT * FROM turns WHERE id=?").get(id);
    const prior=JSON.parse(row.route).from;
    const sameBody = row.body===body || (route.return_of && row.body===body.trim() && JSON.parse(row.route)?.return_of===route.return_of);
    if(row.thread!==target.thread_id||!sameBody||row.mode!==mode||row.origin!==origin||row.handoff!==handoffId||
       prior.thread!==route.from.thread||prior.harness!==route.from.harness)throw Error("幂等键已用于不同请求");
    if (suppressReturn && !row.return_turn && !row.return_status) {
      conn.prepare("UPDATE turns SET return_status='blocked' WHERE id=? AND return_turn IS NULL AND return_status IS NULL").run(row.id);
    }
    const deadline=Date.now()+Math.max(1,Math.min(3600,Number(timeoutSec)||900))*1000;
    for(;;){
      pump();
      const turn=getTurnStatus({turnId:row.id});
      if (onSubmitted) { onSubmitted(turn); onSubmitted = null; }
      if(!wait||!["queued","running"].includes(turn.status))return turn;
      if(Date.now()>=deadline)return {...turn,wait_timed_out:true};
      await delay(options.pollMs||300);
    }
  }
  function pendingReturns(){
    pump();
    return existsSync(file)?db().prepare("SELECT * FROM turns WHERE origin IS NOT NULL AND status IN ('completed','failed') AND return_turn IS NULL AND COALESCE(return_status,'')!='blocked'").all().map(view):[];
  }
  function markReturn(id,receipt){
    db().prepare("UPDATE turns SET return_turn=?,return_status=?,updated=? WHERE id=?").run(receipt.turn_id,receipt.status,now(),id);
  }
  async function createSession({title="",cwd,request_id=randomUUID(),message,source=null,suppressReturn=true,wait=false,timeout_sec=900}, withPrompt) {
    if(withPrompt && (typeof message!=="string" || !message.trim())) throw Error("新建 DSH 会话需要首条消息 message");
    if(cwd!=null && (typeof cwd!=="string" || !path.isAbsolute(cwd))) throw Error("DSH 工作区必须是绝对路径");
    const conn=db(), host=conn.prepare("SELECT seen FROM live_hosts WHERE home=?").get(nativeHome);
    if(!host || Date.now()-host.seen>15000) throw Error("请打开已启用 Mesh Harness 插件的 DSH，再创建会话");
    const label=title.trim() || (withPrompt ? Array.from(message.trim().replace(/^来源：[^\n]*(?:\r?\n)+/u,"").trim().replace(/\s+/gu," ")).slice(0,80).join("") : "");
    const read=()=>conn.prepare("SELECT * FROM empty_sessions WHERE home=? AND request_id=?").get(nativeHome,request_id);
    let creation;
    conn.exec("BEGIN IMMEDIATE");
    try {
      creation=read();
      if(!creation){
        const session="session-"+randomUUID(), turn=withPrompt?"dsh_"+randomUUID():null;
        conn.prepare("INSERT INTO empty_sessions(home,request_id,session_id,title,state,cwd,turn_id) VALUES(?,?,?,?,'queued',?,?)")
          .run(nativeHome,request_id,session,label,cwd??null,turn);
        if(turn){
          const stamp=now(), route={from:source?{harness:source.harness,thread:source.thread,label:source.title || source.thread}:{harness:"external",thread:null,label:"Mesh Harness"},
            to:{harness:"deepseek",thread:session,label:label || session}};
          conn.prepare("INSERT INTO turns(id,thread,body,mode,route,origin,status,created,updated,return_status) VALUES(?,?,?,'create',?,?,'native_queued',?,?,?)")
            .run(turn,session,message.trim(),JSON.stringify(route),source?JSON.stringify(source):null,stamp,stamp,!source || wait || suppressReturn?"blocked":null);
          conn.prepare("INSERT INTO live_deliveries(id,home) VALUES(?,?)").run(turn,nativeHome);
        }
        creation=read();
      }else{
        const old=creation.turn_id && conn.prepare("SELECT body,origin FROM turns WHERE id=?").get(creation.turn_id);
        if(Boolean(old)!==withPrompt || (creation.cwd??null)!==(cwd??null) || creation.title!==label ||
          (old && (old.body!==message.trim() || old.origin!==(source?JSON.stringify(source):null)))) throw Error("创建请求 ID 已用于不同请求");
      }
      conn.exec("COMMIT");
    } catch(e){ conn.exec("ROLLBACK"); throw e; }
    const confirmed=async()=>{
      const receipt={harness:"deepseek",status:"created",thread_id:creation.session_id,title:label,...(cwd && {cwd})};
      if(!withPrompt) return receipt;
      const deadline=Date.now()+Math.max(1,Math.min(3600,timeout_sec))*1000;
      for(;;){
        const turn=getTurnStatus({turnId:creation.turn_id});
        if(!wait || !["queued","running"].includes(turn.status))return {...receipt,...turn,needs_id:true};
        if(Date.now()>=deadline)return {...receipt,...turn,needs_id:true,wait_timed_out:true};
        await delay(options.pollMs||250);
      }
    };
    for(let i=0;i<60;i++){
      const row=read();
      if(row.state==="created")return confirmed();
      if(row.state==="failed")throw Error(row.error);
      await delay(options.pollMs||250);
    }
    // A live host may have created the requested session before its acknowledgement arrived.
    if(read().state==="creating"){
      const native=await directory.resolveThread(creation.session_id).catch(()=>null);
      if(native && (!cwd || (native.cwd && homeKey(native.cwd)===homeKey(cwd)))){
        conn.prepare("UPDATE empty_sessions SET state='created' WHERE home=? AND request_id=? AND state='creating'").run(nativeHome,request_id);
        return confirmed();
      }
    }
    if(read().state==="created")return confirmed();
    if(withPrompt) return {harness:"deepseek",turn_id:creation.turn_id,thread_id:creation.session_id,status:"queued",needs_id:true,waiting_for:"dsh_plugin",...(wait && {wait_timed_out:true})};
    if(conn.prepare("DELETE FROM empty_sessions WHERE home=? AND request_id=? AND state='queued'").run(nativeHome,request_id).changes)
      throw Error("DSH 未确认空白会话，请检查桌面插件版本后重试");
    throw Error("DSH 创建结果待确认，请按会话 ID 核对："+creation.session_id);
  }
  return {name:"deepseek",harnessLabel:"DeepSeek Harness",workspaceReload:"immediate",createEmptyThread:args=>createSession(args,false),createThread:args=>createSession(args,true),isAvailable:()=>existsSync(path.join(home,"sessions")),...directory,send,getTurnStatus,pendingReturns,markReturn,
    close:()=>{connection?.close();connection=null;}};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [file,home,id]=process.argv.slice(2);
  await execute(file,home,id);
}
