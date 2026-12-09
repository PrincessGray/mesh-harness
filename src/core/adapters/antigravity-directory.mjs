import {DatabaseSync} from "node:sqlite";
import {existsSync} from "node:fs";
import {readdir,readFile,stat} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {readAntigravityProjects} from "./antigravity-projects.mjs";
import {activeDirectory,uuid} from "../addresses.mjs";

// CascadeTrajectorySummary.annotations (15) contains title (1) and archived (4).
function* protoFields(bytes) {
  let pos=0;
  function varint() {
    let value=0;
    for (let shift=0;shift<70 && pos<bytes.length;shift+=7) {
      const byte=bytes[pos++];
      value+=(byte&127)*2**shift;
      if (byte<128) return value;
    }
    throw Error("Antigravity 原生摘要损坏，无法核对归档状态");
  }
  while (pos<bytes.length) {
    const key=varint(), type=key%8, field=Math.floor(key/8);
    if(type===0) {yield [field,varint()];continue;}
    const length=type===2?varint():type===1?8:type===5?4:-1;
    if(!field||length<0||length>bytes.length-pos) throw Error("无法解析 Antigravity 原生摘要");
    const start=pos;pos+=length;
    yield [field,bytes.subarray(start,pos)];
  }
}

function nativeSummary(raw) {
  let title="", archived=false;
  if(raw) for(const [n,value] of protoFields(raw)) {
    if(n!==15||typeof value==="number")continue;
    for(const [field,v] of protoFields(value)) {
      if(field===4 && v===1) archived=true;
      if(field===1 && typeof v!=="number")title=Buffer.from(v).toString("utf8");
    }
  }
  return {archived,title};
}

function workspaceFromUris(raw) {
  if (!raw) return;
  let uris;
  try { uris=JSON.parse(raw); } catch { return; }
  if (!Array.isArray(uris)) return;
  for (const uri of uris) {
    if (typeof uri !== "string" || uri.includes("\0")) continue;
    try {
      let folder = uri;
      if (uri.startsWith("file:")) {
        const url = new URL(uri);
        if (url.hostname && url.hostname !== "localhost") continue;
        folder = fileURLToPath(url);
      }
      if (path.isAbsolute(folder) && !folder.includes("\0")) return path.normalize(folder);
    } catch { /* Ignore non-local or invalid workspace URIs. */ }
  }
}

function nativeIndex(root,workspace) {
  const entries=new Map(), archived=new Set();
  const file=path.join(root,"conversation_summaries.db");
  if(!existsSync(file))return {entries,archived};
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const columns=table=>db.prepare("PRAGMA table_info("+table+")").all().map(c=>c.name);
    const fields=columns("conversation_summaries");
    if(fields.includes("conversation_id")) {
      const select=["conversation_id","title","archived","raw_summary","last_modified_time","status",...(workspace?["workspace_uris","project_id"]:[])].filter(k=>fields.includes(k));
      for(const r of db.prepare("SELECT "+select.join(",")+" FROM conversation_summaries").iterate()){
        if(!uuid.test(r.conversation_id))continue;
        const native=nativeSummary(r.raw_summary);
        if(native.archived||/^(?:1|true)$/i.test(String(r.archived))||/(?:^|_)ARCHIVED$/i.test(r.status||""))archived.add(r.conversation_id);
        entries.set(r.conversation_id,{title:native.title||r.title||"",updated:r.last_modified_time,activity:r.status,
          ...(workspace && {cwd:workspaceFromUris(r.workspace_uris), project_id:r.project_id || undefined})});
      }
    }
    if(columns("conversations_fts").includes("archived")) {
      for(const r of db.prepare("SELECT DISTINCT conversation_id FROM conversations_fts WHERE lower(trim(CAST(archived AS TEXT))) IN ('1','true')").iterate())archived.add(r.conversation_id);
    }
  } finally {db.close();}
  return {entries,archived};
}

export async function antigravityDirectory(brain,location,{workspace=false}={}) {
  const root=path.dirname(brain), {entries,archived}=nativeIndex(root,workspace);
  const projects = workspace && [...entries.values()].some(row=>!row.cwd && row.project_id)
    ? await readAntigravityProjects(path.join(root,"..","config","projects")) : [];
  const folders = new Map(projects.map(project=>[project.id,project.folders[0]]));
  const dirs=existsSync(brain)?await readdir(brain,{withFileTypes:true}):[];
  const ids=new Set([...entries.keys(),...dirs.filter(e=>e.isDirectory()&&uuid.test(e.name)).map(e=>e.name)]);
  const rows=await Promise.all([...ids].map(async id=>{
    const entry=entries.get(id);
    const annotation=await readFile(path.join(root,"annotations",id+".pbtxt"),"utf8").catch(e=>{if(e.code==="ENOENT")return "";throw e;});
    // A title may contain text resembling another field. Tokenize quoted strings before inspecting flags.
    let title=entry?.title||"", hidden=archived.has(id);
    for(const match of annotation.matchAll(/(?:\b(title|archived)\s*:\s*)?("(?:\\.|[^"\\])*"|true\b|false\b)/g)){
      if(match[1]==="archived"&&match[2]==="true")hidden=true;
      if(match[1]==="title")title=JSON.parse(match[2]);
    }
    if(entries.size>0 && !entry && !title) return null;
    const log=location(id);
    const timestamp=await stat(existsSync(log)?log:path.join(brain,id)).catch(e=>{if(e.code==="ENOENT")return null;throw e;});
    return {harness:"antigravity",thread_id:id,title,archived:hidden,...(workspace && {cwd:entry?.cwd || folders.get(entry?.project_id), project_id:entry?.project_id}),activity:entry?.activity||null,updated_at:timestamp?.mtime.toISOString()||entry?.updated||""};
  }));
  return activeDirectory(rows.filter(Boolean)).sort((a,b)=>b.updated_at.localeCompare(a.updated_at)||a.thread_id.localeCompare(b.thread_id));
}
