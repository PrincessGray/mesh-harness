import {open,readdir,readFile,stat} from "node:fs/promises";
import {createReadStream} from "node:fs";
import {createInterface} from "node:readline";
import {Readable} from "node:stream";
import {zstdDecompress} from "node:zlib";
import {promisify} from "node:util";
import path from "node:path";
import {uuid,activeDirectory,resolveActive} from "../addresses.mjs";
import {integer} from "../history.mjs";

const decompress=promisify(zstdDecompress);
const nativeId=id=>typeof id==="string"&&uuid.test(id.replace(/^session-/i,""));
const shortId=id=>id.replace(/^session-/i,"").toLowerCase();
const missing=e=>e.code==="ENOENT";
async function dirs(dir){try{return await readdir(dir,{withFileTypes:true});}catch(e){if(missing(e))return [];throw e;}}
async function json(file){try{return JSON.parse(await readFile(file,"utf8"));}catch(e){if(missing(e))return null;throw e;}}

export function dshDirectory(home){
  async function directory(){
    const storage=path.join(home,"storages"),root=path.join(home,"sessions");
    const [ws,old,groups]=await Promise.all([json(path.join(storage,"workspace.json")),json(path.join(storage,"session_projcache.json")),dirs(root)]);
    const archived=new Set((ws?.global?.archivedSessionIds||[]).map(shortId));
    const cwdById=new Map();
    for(const group of Object.values(ws?.tables?.workspaces||{}))
      for(const id of group.sessionIds||[])cwdById.set(shortId(id),group.path);
    const rows=[];
    for(const group of groups.filter(g=>g.isDirectory())){
      const folder=path.join(root,group.name);
      for(const item of await dirs(folder)){
        if(!item.isDirectory()||!nativeId(item.name)||archived.has(shortId(item.name)))continue;
        const id=item.name,dir=path.join(folder,id);
        const files=await dirs(dir);
        const names=new Set(files.filter(x=>x.isFile()).map(x=>x.name));
        const name=["session.v4.jsonl.zstd","session.v4.jsonl.zst","session.v4.jsonl","session.jsonl.zstd","session.jsonl.zst","session.jsonl"].find(n=>names.has(n));
        if(!name)continue;
        const file=path.join(dir,name);
        const meta=(await json(path.join(storage,"session_projcache","sessions",id+".json")))?.record||old?.tables?.sessions?.[id]||{};
        const header=await sessionHeader(file);
        if(!header || !nativeId(header.id) || shortId(header.id)!==shortId(id))continue;
        const parent=header.origin==="subagent"?header.parentSession:null;
        const blank=meta.rows?.sessionListMetadata?.val?.blank;
        let placeholder=false;
        if(!cwdById.has(shortId(id)) && header.agentPreset?.startsWith("super-agent-") && !meta.rows?.title?.val && blank!==false){
          placeholder=true;
          for await(const {entry} of events(file,true)){
            if(entry.type==="turn/start" || publicMessage(entry)){placeholder=false;break;}
          }
        }
        const inbox=meta.rows?.inbox?.val;
        const queued=Boolean(inbox?.["next-turn"]?.length || inbox?.["next-step"]?.length);
        const title=meta.rows?.title?.val||meta.rows?.turnOutline?.val?.turns?.[0]?.prompt||"";
        rows.push({harness:"deepseek",thread_id:id,title:typeof title==="string"?title:"",updated_at:(await stat(file)).mtime.toISOString(),
          archived:false, preset:meta.rows?.agentPreset?.val || header.agentPreset, parent, placeholder, queued, model:meta.rows?.modelSelection?.val?.lastUsed, internal:Boolean(header.origin==="subagent" || meta.rows?.subagent?.val?.identity || meta.identity?.delegationDepth>0),
          cwd:[meta.identity?.cwd,cwdById.get(shortId(id)),header.cwd].find(p=>typeof p==="string" && path.isAbsolute(p)),file});
      }
    }
    const parents=new Map(rows.filter(r=>nativeId(r.parent)).map(r=>[shortId(r.thread_id),shortId(r.parent)]));
    function archivedAncestor(row){
      let id=shortId(row.thread_id);
      const seen=new Set();
      while(parents.has(id)){
        if(seen.has(id))return true;
        seen.add(id);id=parents.get(id);
        if(archived.has(id))return true;
      }
      return false;
    }
    return activeDirectory(rows.filter(r=>!r.placeholder && !archivedAncestor(r))).map(row=>({...row,needs_id:row.needs_id||nativeId(row.title),label:nativeId(row.title)?row.title+" · "+row.thread_id:row.label}))
      .sort((a,b)=>b.updated_at.localeCompare(a.updated_at)||a.thread_id.localeCompare(b.thread_id));
  }
  async function resolveThread(ref){
    const rows=await directory();
    if(nativeId(ref)){
      const matches=rows.filter(row=>shortId(row.thread_id)===shortId(ref));
      if(matches.length===1)return matches[0];
      if(matches.length>1)throw Error("DSH 原生会话编号对应多个工作目录，无法确认目标");
      throw Object.assign(Error("DSH 会话已归档或不存在"),{code:"THREAD_UNAVAILABLE"});
    }
    return resolveActive(rows,ref);
  }
  function publicRow({file,cwd,internal,preset,parent,placeholder,queued,model,...address}){return address;}
  async function listThreads({query="",offset=0,limit,include_internal=false}={}){
    const q=String(query).toLowerCase(),all=(await directory()).filter(r=>(include_internal||!r.internal)&&(r.title+" "+r.thread_id).toLowerCase().includes(q));
    const start=integer(offset,"offset",0),n=limit==null?all.length:integer(limit,"limit",1);
    return {threads:all.slice(start,start+n).map(publicRow),total:all.length,offset:start,next_offset:start+n<all.length?start+n:null};
  }
  async function readThread({thread,limit=8,before,start,query="",path_only=false}={}){
    const row=await resolveThread(thread);
    const result={...publicRow(row),rollout_found:true,rollout_path:row.file,messages:[]};
    if(path_only)return result;
    if(before!=null&&start!=null)throw Error("before 和 start 只能传一个");
    const size=integer(limit,"limit",1,200),min=integer(start??1,"start",1),max=integer(before??Number.MAX_SAFE_INTEGER,"before",1);
    const keyword=String(query).toLowerCase();let total=0,count=0,first,last;
    for await(const {entry,source_line} of events(row.file)){
      const message=publicMessage(entry);
      if(!message)continue;
      const {role,text}=message;
      total++;
      if(!text.toLowerCase().includes(keyword))continue;
      first??=total;last=total;count++;
      if(total<min||total>=max)continue;
      if(result.messages.length===size){if(start!=null)continue;result.messages.shift();}
      result.messages.push({message_number:total,source_line,role,text,timestamp:entry.time??entry.timestamp??null});
    }
    return {...result,total_messages:total,matching_messages:count,next_before:first<result.messages[0]?.message_number?result.messages[0].message_number:null,
      next_start:last>result.messages.at(-1)?.message_number?result.messages.at(-1).message_number+1:null};
  }
  return {listThreads,resolveThread,readThread};
}

// Each DSH append can be a separate zstd frame. Node 22 stops after the first
// frame in a chunk, so advance by the compressed byte count returned by zlib.
// Read only the first native frame for catalog metadata; full logs can be very large.
async function sessionHeader(file){
  const fd=await open(file,"r");
  try{
    const {size}=await fd.stat();
    for(let length=Math.min(size,4096);length>0;length=Math.min(size,length*2)){
      const bytes=Buffer.alloc(length);
      const {bytesRead}=await fd.read(bytes,0,length,0);
      let decoded=bytes.subarray(0,bytesRead);
      if(!file.endsWith(".jsonl")){
        try{decoded=await decompress(decoded);}
        catch(error){if(error.code!=="Z_BUF_ERROR")throw error;if(length===size)return null;continue;}
      }
      const newline=decoded.indexOf(10);
      if(newline!==-1||length===size){
        const entry=JSON.parse(decoded.subarray(0,newline===-1?decoded.length:newline).toString());
        return entry.type==="session"?entry:null;
      }
    }
  }finally{await fd.close();}
}

function publicMessage(entry){
  const d=entry.data||{},m=d.message||d;
  const role=entry.type==="user/message"?"user":entry.type==="assistant/message"?"assistant":null;
  if(!role || (role==="user" && (d.source||m.source)?.kind && (d.source||m.source).kind!=="user"))return null;
  const text=typeof m.content==="string"?m.content:Array.isArray(m.content)?m.content.filter(b=>b.type==="text").map(b=>b.text).join(""):"";
  return text.trim()?{role,text}:null;
}

export async function chatSnapshot(row,{history=true}={}){
  const messages=[];
  let busy=false,source_line=0,timestamp=null;
  for await(const event of events(row.file,true)){
    source_line=event.source_line;
    const e=event.entry;
    if(e.type==="turn/start")busy=true;
    if(e.type==="turn/end")busy=false;
    timestamp=e.time??e.timestamp??timestamp;
    if(history){
      const message=publicMessage(e);
      if(message)messages.push(message);
    }
  }
  return {busy:busy||row.queued,messages,model:row.model,cutoff:{kind:"deepseek_dialogue",message_number:messages.length,
    message_count:messages.length,source_line,timestamp,captured_at:new Date().toISOString()}};
}

async function* frames(file){
  const buffer=await readFile(file);
  let offset=0;
  while(offset<buffer.length){
    let frame;
    try{frame=await decompress(buffer.subarray(offset),{info:true});}
    catch(e){if(e.code==="Z_BUF_ERROR")return;throw e;}
    const consumed=frame.engine.bytesWritten;
    if(!consumed)throw Error("DSH 记录的压缩帧无效");
    offset+=consumed;
    yield frame.buffer;
  }
}
async function* events(file,frozen=false){
  const size=frozen && file.endsWith(".jsonl")?(await stat(file)).size:null;
  if(size===0)return;
  const stream=file.endsWith(".jsonl")?createReadStream(file,size!==null?{end:size-1}:{}):Readable.from(frames(file),{objectMode:false});
  const reader=createInterface({input:stream,crlfDelay:Infinity});
  let source_line=0;
  try{
    for await(const line of reader){
      source_line++;if(!line.trim())continue;
      yield {entry:JSON.parse(line),source_line};
    }
  }finally{reader.close();stream.destroy();}
}
export async function sessionWorkspace(row){
  if(row.cwd && path.isAbsolute(row.cwd))return row.cwd;
  for await(const {entry} of events(row.file)){
    if(entry.type==="session" && entry.id===row.thread_id && typeof entry.cwd==="string" && path.isAbsolute(entry.cwd))return entry.cwd;
    break;
  }
  throw Error("找不到 DSH 会话原来的工作目录");
}
