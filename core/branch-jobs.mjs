import {DatabaseSync} from "node:sqlite";
import {createHash} from "node:crypto";
import {spawn} from "node:child_process";
import {fileURLToPath,pathToFileURL} from "node:url";
import {dshDirectory} from "./adapters/deepseek-directory.mjs";
import {runSnapshot,cleanupSnapshot} from "./branch-runner.mjs";

const worker=fileURLToPath(import.meta.url);
export function initJobs(db){
  db.exec("CREATE TABLE IF NOT EXISTS mesh_branch_jobs(id TEXT PRIMARY KEY, harness TEXT NOT NULL, state TEXT NOT NULL, payload TEXT, cutoff TEXT NOT NULL, launched INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, reply TEXT, error TEXT)");
}

export function snapshot(page){
  if(!page?.rollout_found)throw Error("主会话记录不可读，无法建立快照");
  const rows=page.messages.filter(m=>["assistant","user"].includes(m.role)&&typeof m.text==="string");
  const last=rows.at(-1);
  return {
    messages:rows.map(m=>({role:m.role,text:m.text.length<=2000?m.text:m.text.slice(0,990)+"\n[…]\n"+m.text.slice(-990)})),
    cutoff:{message_number:last?.message_number??0,source_line:last?.source_line??0,timestamp:last?.timestamp??null,
      segment:page.rollout_path?createHash("sha256").update(page.rollout_path).digest("hex").slice(0,12):null,captured_at:new Date().toISOString(),message_count:rows.length}
  };
}

export function reserveJob(db,id,harness,question,snap,parentThreadId,conversationsDir){
  db.prepare("INSERT INTO mesh_branch_jobs(id,harness,state,payload,cutoff,created) VALUES(?,?,'queued',?,?,?)")
    .run(id,harness,JSON.stringify({question,messages:snap.messages,model:snap.model,parentThreadId,conversationsDir}),JSON.stringify(snap.cutoff),Date.now());
}

async function executeJob(file,id,run=runSnapshot){
  const db=new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    // Take the private payload once; only the receipt and the cutoff survive a completed claim.
    db.exec("BEGIN IMMEDIATE");
    let job;
    try {
      job=db.prepare("SELECT harness,payload FROM mesh_branch_jobs WHERE id=? AND state='queued'").get(id);
      if(job)db.prepare("UPDATE mesh_branch_jobs SET state='running',payload=NULL WHERE id=?").run(id);
      db.exec("COMMIT");
    }catch(e){db.exec("ROLLBACK");throw e;}
    if(!job)return;
    try {
      const {question,messages,model,parentThreadId,conversationsDir}=JSON.parse(job.payload);
      if(job.harness==="deepseek")await dshDirectory(conversationsDir).resolveThread(parentThreadId);
      const result=await run(job.harness,question,messages,id,parentThreadId,conversationsDir,model);
      const answer=typeof result==="string"?result:result?.reply;
      if(typeof answer!=="string"||!answer.trim())throw Error("只读分支未给出答案");
      db.prepare("UPDATE mesh_branch_jobs SET state='completed',reply=?,cutoff=COALESCE(?,cutoff) WHERE id=? AND state='running'")
        .run(answer,result?.cutoff?JSON.stringify(result.cutoff):null,id);
    }catch(e){
      db.prepare("UPDATE mesh_branch_jobs SET state=?,error=? WHERE id=? AND state='running'").run(e.code==="MESH_CLEANUP_FAILED"?"cleanup":"failed",String(e.message).slice(0,300),id);
    }
  }finally{db.close();}
}

function launch(args){
  const child=spawn(process.execPath,[worker,...args],{detached:true,stdio:"ignore",windowsHide:true});
  child.on("error",e=>console.error("[branch launcher]",e.message));child.unref();
}

export function recoverJobs(db,file){
  const now=Date.now();
  db.prepare("UPDATE mesh_branch_jobs SET state='cleanup',payload=NULL WHERE state IN ('queued','running') AND created<?").run(now-150000);
  for(const row of db.prepare("SELECT id FROM mesh_branch_jobs WHERE state='cleanup' AND launched<?").all(now-15000)){
    if(db.prepare("UPDATE mesh_branch_jobs SET launched=? WHERE id=? AND state='cleanup' AND launched<?").run(now,row.id,now-15000).changes)
      launch([file,row.id,"cleanup"]);
  }
}

export function pollJob(db,file,id,runner){
  const time=Date.now();
  const row=db.prepare("SELECT state,created,cutoff,reply,error FROM mesh_branch_jobs WHERE id=?").get(id);
  if(!row)return null;
  if(row.state==="cleanup"||(["queued","running"].includes(row.state)&&row.created<time-150000))recoverJobs(db,file);
  if(row.state==="queued"&&db.prepare("UPDATE mesh_branch_jobs SET launched=? WHERE id=? AND state='queued' AND launched<?").run(time,id,time-5000).changes){
    if(runner) setImmediate(()=>executeJob(file,id,runner).catch(e=>console.error("[branch]",e.message)));
    else launch([file,id]);
  }
  return {answered_by:"ephemeral_branch",snapshot_cutoff:JSON.parse(row.cutoff),status:row.state==="cleanup"?"running":row.state,reply:row.reply||"",error:row.error};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [, ,file,id,action]=process.argv;
  if(action==="cleanup"){
    const db=new DatabaseSync(file);
    try{
      db.exec("PRAGMA busy_timeout=5000");
      const row=db.prepare("SELECT harness FROM mesh_branch_jobs WHERE id=? AND state='cleanup'").get(id);
      if(row){
        try{await cleanupSnapshot(row.harness,id);}
        catch(e){
          db.prepare("UPDATE mesh_branch_jobs SET state='failed',error=? WHERE id=? AND state='cleanup'").run("分支清理受阻："+String(e.message).slice(0,180),id);
          throw e;
        }
        db.prepare("UPDATE mesh_branch_jobs SET state='failed',error='临时分支已中断，隔离目录已清理' WHERE id=? AND state='cleanup'").run(id);
      }
    }finally{db.close();}
  }else await executeJob(file,id);
}
