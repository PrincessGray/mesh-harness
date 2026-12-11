import {createHostRestarts,workspaceReloadNotice} from "../host-restarts.mjs";
import { listTurnRows } from "../active-turns.mjs";
import { SEND_MODES } from "../mesh-modes.mjs";
import path from "node:path";
import os from "node:os";
import {existsSync, mkdirSync} from "node:fs";
import {open} from "node:fs/promises";
import {createInterface} from "node:readline";
import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as delay} from "node:timers/promises";
import {initJobs,pollJob,reserveJob} from "../branch-jobs.mjs";
import {integer} from "../history.mjs";

import {uuid,resolveActive,routeHeader} from "../addresses.mjs";
import {antigravityDirectory} from "./antigravity-directory.mjs";
const workspaceHost = {name:"antigravity",harnessLabel:"Antigravity",workspaceReload:"restart_required"};
const now=()=>new Date().toISOString();
function decode(e) {
  const text=typeof e.content==="string"?e.content.trim():typeof e.text==="string"?e.text.trim():"";
  if(!text) return null;
  if(e.type==="USER_INPUT"||e.role==="user") return {role:"user",text};
  if(e.type==="SYSTEM_MESSAGE") {
    const match=/\[Message\][^\n]*?\bcontent=([\s\S]*?)\n<\/SYSTEM_MESSAGE>/.exec(text);
    if(match && !match[1].startsWith("[Notice]")) return {role:"user",text:match[1].trim()};
  }
  if(e.type==="PLANNER_RESPONSE"||e.role==="assistant"||e.role==="model")return {role:"assistant",text};
  return null;
}

export function createAntigravityAdapter(options={}) {
  const brain=options.brainDir||process.env.AGY_BRAIN_DIR||path.join(os.homedir(),".gemini","antigravity","brain");
  const directory=options.stateDirectory||path.join(options.codexHome||process.env.CODEX_HOME||path.join(os.homedir(),".codex"),"codex-bridge");

  const restarts = createHostRestarts(options);
  const ledger=path.join(directory,"antigravity.sqlite");
  let connection;
  function db(){
    if(!connection){
      mkdirSync(directory,{recursive:true});
      connection=new DatabaseSync(ledger);
      connection.exec(`PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY,idem TEXT UNIQUE,thread TEXT NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL,
        mode TEXT NOT NULL,handoff TEXT,origin TEXT,return_turn TEXT,return_status TEXT,reply TEXT,error TEXT,created TEXT NOT NULL,updated TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS queue ON turns(status,thread);
        CREATE TABLE IF NOT EXISTS heartbeat(id INTEGER PRIMARY KEY,at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS create_requests(id TEXT PRIMARY KEY,title TEXT,model TEXT,prompt TEXT NOT NULL,status TEXT NOT NULL,thread_id TEXT,error TEXT,created TEXT NOT NULL,updated TEXT NOT NULL,cwd TEXT,project_id TEXT,workspace_registration TEXT);`);
      initJobs(connection);
      connection.exec("BEGIN IMMEDIATE");
      try {
        const createColumns=connection.prepare("PRAGMA table_info(create_requests)").all().map(c=>c.name);
        if(!createColumns.includes("cwd")) connection.exec("ALTER TABLE create_requests ADD COLUMN cwd TEXT");
        if(!createColumns.includes("project_id")) connection.exec("ALTER TABLE create_requests ADD COLUMN project_id TEXT");
        if(!createColumns.includes("workspace_registration")) connection.exec("ALTER TABLE create_requests ADD COLUMN workspace_registration TEXT");
        if(!connection.prepare("PRAGMA table_info(turns)").all().some(c=>c.name==="route"))
          connection.exec("ALTER TABLE turns ADD COLUMN route TEXT");
        if(!connection.prepare("PRAGMA table_info(turns)").all().some(c=>c.name==="baseline"))
          connection.exec("ALTER TABLE turns ADD COLUMN baseline INTEGER DEFAULT 0");
        if(!connection.prepare("PRAGMA table_info(turns)").all().some(c=>c.name==="approval_event"))
          connection.exec("ALTER TABLE turns ADD COLUMN approval_event TEXT");
        connection.exec("COMMIT");
      } catch(e){connection.exec("ROLLBACK");connection.close();connection=null;throw e;}
    }return connection;
  }
  function location(id){
    if(!uuid.test(id))throw Error("需要 Antigravity 桌面会话的完整 UUID");
    return path.join(brain,id,".system_generated","logs","transcript.jsonl");
  }
  async function* messages(file) {
    const handle=await open(file);
    const {size}=await handle.stat();
    if(!size){await handle.close();return;}
    const stream=handle.createReadStream({autoClose:false,end:size-1});
    const lines=createInterface({input:stream,crlfDelay:Infinity});
    let seq=0,line=0;
    try {for await(const raw of lines){
      line++;let e;try{e=JSON.parse(raw);}catch{continue;}
      const m=decode(e);if(!m)continue;
      yield {...m,message_number:++seq,source_line:line,timestamp:e.created_at||e.timestamp||null,
        final:e.status!=="RUNNING"&&!e.tool_calls?.length};
    }}finally{lines.close();stream.destroy();await handle.close();}
  }
  async function listThreads({query="",offset=0,limit,include_internal=false}={}){
    const catalog=await antigravityDirectory(brain,location);
    const q=String(query).toLowerCase();
    const rows=catalog.filter(row=>(include_internal===true||Boolean(row.title&&row.title.trim()))&&(row.title+" "+row.thread_id).toLowerCase().includes(q));
    const start=integer(offset,"offset",0),n=limit==null?rows.length:integer(limit,"limit",1);
    return {threads:rows.slice(start,start+n),total:rows.length,offset:start,next_offset:start+n<rows.length?start+n:null};
  }
  async function resolveThread(reference,{workspace=false}={}) {
    return resolveActive(await antigravityDirectory(brain,location,{workspace}),reference);
  }
  async function readThread({thread,limit=8,before,start,query="",path_only=false}={}){
    const row=await resolveThread(thread);
    thread=row.thread_id;
    const file=location(thread),found=existsSync(file);
    const result={...row,rollout_found:found,rollout_path:found?file:null,messages:[]};
    if(path_only||!found)return result;
    if(before!=null&&start!=null)throw Error("before 和 start 只能传一个");
    const n=integer(limit,"limit",1,200),min=integer(start??1,"start",1),max=integer(before??Number.MAX_SAFE_INTEGER,"before",1);
    let total=0,count=0,first,last;
    for await(const {final,...m} of messages(file)){
      total=m.message_number;
      if(!m.text.toLowerCase().includes(String(query).toLowerCase()))continue;
      count++;first??=total;last=total;
      if(total<min||total>=max)continue;
      if(result.messages.length===n){if(start!=null)continue;result.messages.shift();}
      result.messages.push(m);
    }
    const page=result.messages;
    return {...result,total_messages:total,matching_messages:count,next_before:first<page[0]?.message_number?page[0].message_number:null,next_start:last>page.at(-1)?.message_number?page.at(-1).message_number:null};
  }
  function view(r){
    if(!r)return null;
    const route=r.route?JSON.parse(r.route):null;
    const branch=pollBranch(r);
    return {turn_id:r.id,harness:"antigravity",thread_id:r.thread, ...(r.mode==="create" && {needs_id:true}),route,message:route?r.body.slice(routeHeader(route).length+2):r.body,
      status:r.status,approval_event:r.approval_event?JSON.parse(r.approval_event):null,
      mode:r.mode,handoff_id:r.handoff,source:r.origin?JSON.parse(r.origin):null,return_turn_id:r.return_turn,
      return_status:r.return_status,reply:r.reply||"",error:r.error,started_at:r.created,updated_at:r.updated,...branch};
  }
  function pollBranch(r){
    if(!db().prepare("SELECT 1 FROM mesh_branch_jobs WHERE id=?").get(r.id))return null;
    const outcome=pollJob(db(),ledger,r.id,options.branchRunner);
    if(r.status==="branch"&&["completed","failed"].includes(outcome.status)){
      db().prepare("UPDATE turns SET status=?,reply=?,error=?,updated=? WHERE id=? AND status='branch'").run(outcome.status,outcome.reply,outcome.error,now(),r.id);
    }
    return outcome;
  }
  function getTurnStatus({turnId,idempotencyKey,activeOnly=false}={}){
    if (idempotencyKey) return view(db().prepare("SELECT * FROM turns WHERE idem=?").get(idempotencyKey));
    return turnId?view(db().prepare("SELECT * FROM turns WHERE id=?").get(turnId)):
    {turns:listTurnRows(db(), {activeOnly}).map(view)};}
  const active=()=>Boolean(db().prepare("SELECT 1 FROM heartbeat WHERE at>?").get(Date.now()-15000));
  async function send({thread,message,mode="task",source=null,route,handoffId=null,idempotencyKey=null,wait=false,suppressReturn = false, onSubmitted = null, timeoutSec=900}={}){
    const target=await resolveThread(thread);
    thread=target.thread_id;
    if(!route)throw Error("跨端投递需要来源与目标");
    if(typeof message!=="string"||!message.trim()||!SEND_MODES.includes(mode))throw Error("缺少消息或模式错误");
    if(idempotencyKey!==null && (typeof idempotencyKey!=="string"||!idempotencyKey.trim()))throw Error("无效的幂等键");
    const origin=source?JSON.stringify(source):null,id="agy_"+randomUUID().replace(/-/g,"").slice(0,8),stamp=now();
    const conn=db();
    conn.exec("BEGIN IMMEDIATE");
    try{
      const busy=mode==="chat" && (/(?:^|_)(RUNNING|QUEUED)$/i.test(target.activity||"") ||
        conn.prepare("SELECT 1 FROM turns WHERE thread=? AND status IN ('queued','dispatching','running') LIMIT 1").get(thread));
      const inserted=conn.prepare("INSERT INTO turns(id,idem,thread,body,status,mode,handoff,origin,route,created,updated,return_status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(idem) DO NOTHING")
        .run(id,idempotencyKey,thread,routeHeader(route)+"\n\n"+message.trim(),busy?"branch":"queued",mode,handoffId,origin,JSON.stringify(route),stamp,stamp, suppressReturn ? "blocked" : null);
      if(inserted.changes && busy){
        const pending={messages:[],cutoff:{kind:"antigravity_trajectory",captured_at:null}};
        reserveJob(conn,id,"antigravity",message.trim(),pending,thread,path.join(path.dirname(brain),"conversations"));
      }
      conn.exec("COMMIT");
    }catch(e){conn.exec("ROLLBACK");throw e;}
    const r=idempotencyKey?db().prepare("SELECT * FROM turns WHERE idem=?").get(idempotencyKey):db().prepare("SELECT * FROM turns WHERE id=?").get(id);
    if(r.thread!==thread||view(r).message!==message.trim()||r.origin!==origin||r.mode!==mode)throw Error("幂等键已用于不同请求");
    if (suppressReturn && !r.return_turn && !r.return_status) {
      conn.prepare("UPDATE turns SET return_status='blocked' WHERE id=? AND return_turn IS NULL AND return_status IS NULL").run(r.id);
    }
    const deadline=Date.now()+Math.min(3600,Math.max(1,Number(timeoutSec)||900))*1000;
    for(;;){
      const result=getTurnStatus({turnId:r.id});
      if (onSubmitted) { onSubmitted(result); onSubmitted = null; }
      if(!result.answered_by&&!active()&&result.status==="queued")return {...result,transport_online:false};
      if(!wait||!["queued","dispatching","running"].includes(result.status))return result;
      if(Date.now()>=deadline)return {...result,wait_timed_out:true};
      await delay(options.pollMs||500);
    }
  }
  function setState(id,status,reply=null,error=null){
    db().prepare("UPDATE turns SET status=?,reply=?,error=?,updated=? WHERE id=? AND status IN ('dispatching','running','awaiting_approval','awaiting_input','delivery_uncertain')").run(status,reply,error,now(),id);
  }
  async function createThread({message,title="",model="",cwd=null,project_id=null,timeoutSec=30,source,suppressReturn}={}){
    if(typeof message!=="string"||!message.trim())throw Error("新建 Antigravity 会话需要首条消息 message");
    const id="agy_new_"+randomUUID().replace(/-/g,"").slice(0,8),stamp=now();
    const cleanTitle=typeof title==="string"?title.trim():"";
    const cleanModel=typeof model==="string"?model.trim():"";
    const conn=db(), returnStatus=suppressReturn ? "blocked" : null;
    conn.exec("BEGIN IMMEDIATE");
    try {
      conn.prepare("INSERT INTO create_requests(id,title,model,prompt,status,created,updated,cwd,project_id) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(id,cleanTitle,cleanModel,message.trim(),"queued",stamp,stamp,cwd,project_id);
      if(source) conn.prepare(`INSERT INTO turns(id,thread,body,status,mode,origin,return_status,created,updated)
        VALUES(?,'',?,'creating','create',?,?,?,?)`).run(id,message.trim(),JSON.stringify(source),returnStatus,stamp,stamp);
      conn.exec("COMMIT");
    }catch(e){conn.exec("ROLLBACK");throw e;}
    const deadline=Date.now()+Math.max(5,Math.min(120,Number(timeoutSec)||30))*1000;
    for(;;){
      const row=db().prepare("SELECT * FROM create_requests WHERE id=?").get(id);
      if(row.status==="completed")return {harness:"antigravity",thread_id:row.thread_id,title:cleanTitle||message.trim().slice(0,40),label:cleanTitle||message.trim().slice(0,40),status:"running",
        ...(source && {turn_id:id,needs_id:true,return_status:returnStatus}),
        ...(row.workspace_registration && {workspace_registration:JSON.parse(row.workspace_registration)})};
      if(row.status==="failed")throw Error(row.error||"新建 Antigravity 会话失败");
      if(!active()&&row.status==="queued")throw Error("Antigravity 桌面端 sidecar 未在线，无法新建会话");
      if(Date.now()>=deadline)throw Error("新建 Antigravity 会话超时");
      await delay(options.pollMs||300);
    }
  }
  async function pump(deliver,createConversation){
    db().prepare("INSERT OR REPLACE INTO heartbeat VALUES(1,?)").run(Date.now());
    if(createConversation){
      const req=db().prepare("UPDATE create_requests SET status='creating',updated=? WHERE id=(SELECT id FROM create_requests WHERE status='queued' ORDER BY rowid LIMIT 1) RETURNING *").get(now());
      if(req){
        try{
          let registration = null;
          const threadId=await createConversation({title:req.title||"",model:req.model||"",prompt:req.prompt,
            ...(req.cwd && {cwd:req.cwd}), ...(req.project_id && {project_id:req.project_id})}, {
            onWorkspaceRegistration(event) {
              registration = event;
              // Publish as soon as the desktop rejects the new project. The fallback
              // can outlive its caller; replaying a receipt must not undo "Later".
              const notice = workspaceReloadNotice(workspaceHost, event, req.cwd);
              if (notice) {
                try { restarts.record(notice); registration = {...event, published:true}; }
                catch (err) { console.error("[mesh workspace restart]", err.code || err.name); }
              }
            },
          });
          const conn=db();
          conn.exec("BEGIN IMMEDIATE");
          try {
            conn.prepare("UPDATE turns SET thread=?,status='running',updated=? WHERE id=? AND status='creating'").run(threadId,now(),req.id);
            conn.prepare("UPDATE create_requests SET status='completed',thread_id=?,workspace_registration=?,updated=? WHERE id=?")
              .run(threadId,registration && JSON.stringify(registration),now(),req.id);
            conn.exec("COMMIT");
          }catch(e){conn.exec("ROLLBACK");throw e;}
        }catch(e){
          db().prepare("UPDATE create_requests SET status='failed',error=?,updated=? WHERE id=?").run(e.message||String(e),now(),req.id);
          db().prepare("UPDATE turns SET status='failed',error=?,return_status='blocked',updated=? WHERE id=? AND status='creating'").run(e.message||String(e),now(),req.id);
        }
      }
    }
    const claim=db().prepare(`UPDATE turns SET status='dispatching',updated=? WHERE id=(
      SELECT q.id FROM turns q WHERE q.status='queued' AND NOT EXISTS(
        SELECT 1 FROM turns b WHERE b.thread=q.thread AND b.status IN ('dispatching','running','awaiting_approval','awaiting_input'))
      ORDER BY q.rowid LIMIT 1) RETURNING *`).get(now());
    if(claim){
      try{
        if(!claim.route){setState(claim.id,"failed",null,"旧投递缺少来源和目标，请按原会话重新发起");}
        else {
          const route = JSON.parse(claim.route);
          // Only automatic return receipts are complete on delivery.
          const needsReply = !route.return_of;
          await resolveThread(claim.thread);
          const file=location(claim.thread);
          let baseline=0;
          if(existsSync(file)) for await(const m of messages(file)) baseline=m.message_number;
          db().prepare("UPDATE turns SET baseline=? WHERE id=?").run(baseline,claim.id);
          await deliver(claim.thread,claim.body);
          setState(claim.id,needsReply?"running":"completed",needsReply?null:"已送达");
        }
      }
      catch(e){setState(claim.id,e.code==="THREAD_UNAVAILABLE"?"failed":"delivery_uncertain",null,e.message);}
    }
    const pending=db().prepare("SELECT * FROM turns WHERE status IN ('dispatching','running','awaiting_approval','awaiting_input','delivery_uncertain') AND (status!='delivery_uncertain' OR created>?)").all(new Date(Date.now()-3600000).toISOString());
    if(!pending.length)return;
    const activityMap=new Map((await antigravityDirectory(brain,location)).map(row=>[row.thread_id,row.activity||""]));
    for(const r of pending){
      const activity=activityMap.get(r.thread)||"";
      const waitingApproval=/(?:^|_)(WAITING_FOR_APPROVAL|AWAITING_APPROVAL|PENDING_APPROVAL|WAITING_FOR_USER)$/i.test(activity);
      const busy=/(?:^|_)(RUNNING|QUEUED)$/i.test(activity);
      if(waitingApproval){
        const ev={type:activity,summary:"Antigravity 等待用户在桌面端审批命令或确认操作"};
        db().prepare("UPDATE turns SET status='awaiting_approval',approval_event=?,updated=? WHERE id=?").run(JSON.stringify(ev),now(),r.id);
        continue;
      }
      if(busy&&["awaiting_approval","awaiting_input"].includes(r.status)){
        db().prepare("UPDATE turns SET status='running',approval_event=NULL,updated=? WHERE id=?").run(now(),r.id);
      }
      const file=location(r.thread);if(!existsSync(file))continue;
      let matched=false,ambiguous=false,lastReply="";
      const expected=r.body.trim(),base=Number(r.baseline)||0;
      for await(const m of messages(file)){
        if(m.message_number<=base)continue;
        if(m.role==="user"){
          if(!matched&&m.text.trim()===expected)matched=true;
          else if(matched){ambiguous=true;break;}
        }else if(matched&&m.final&&m.text.trim()){
          lastReply=m.text.trim();
        }
      }
      if(ambiguous){db().prepare("UPDATE turns SET approval_event=NULL WHERE id=?").run(r.id);setState(r.id,"ambiguous",null,"原会话出现另一条输入，无法确认结果归属");continue;}
      if(matched&&lastReply&&!busy){db().prepare("UPDATE turns SET approval_event=NULL WHERE id=?").run(r.id);setState(r.id,"completed",lastReply);continue;}
      if(["running","dispatching"].includes(r.status)&&Date.now()-Date.parse(r.updated)>300000)setState(r.id,"delivery_uncertain",null,"未收到最终回复；不会自动重投");
    }
  }
  function pendingReturns(){
    for(const row of db().prepare("SELECT * FROM turns WHERE status='branch'").all())pollBranch(row);
    return db().prepare("SELECT * FROM turns WHERE origin IS NOT NULL AND status IN ('completed','failed','aborted','ambiguous') AND return_turn IS NULL AND COALESCE(return_status,'')!='blocked'").all().map(view);}
  function markReturn(id,turn){db().prepare("UPDATE turns SET return_turn=?,return_status=?,updated=? WHERE id=?").run(turn.turn_id,turn.status,now(),id);}
  return {...workspaceHost,isAvailable:()=>existsSync(brain),listThreads,resolveThread,readThread,createThread,send,getTurnStatus,pump,pendingReturns,markReturn,transportOnline:active,close:()=>{restarts.close();connection?.close();connection=null;}};
}
