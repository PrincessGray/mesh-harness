import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";

const server=fileURLToPath(new URL("../../mcp.mjs",import.meta.url));

// All sessions share one stdio connection; request ids correlate concurrent calls.
export function connectMesh({env=process.env,launch=spawn}={}){
  let child=null,ready=null,next=0,closed=false;
  const pending=new Map();
  function start(){
    if(closed)throw Error("Mesh Harness 插件已关闭");
    const proc=launch(process.execPath,[server],{windowsHide:true,shell:false,stdio:["pipe","pipe","ignore"],
      env:{...env,MESH_DSH_NATIVE_TOOLS:"1",...(process.versions.electron?{ELECTRON_RUN_AS_NODE:"1"}:{})}});
    child=proc;const lines=createInterface({input:proc.stdout});
    function disconnected(error){
      if(child!==proc)return;
      child=null;ready=null;
      lines.close();
      for(const request of [...pending.values()])request.reject(error);
    }
    proc.once("error",disconnected);proc.stdin.on("error",disconnected);
    proc.once("close",()=>disconnected(Error("Mesh Harness MCP 已断开")));
    lines.on("line",line=>{
      let reply;try{reply=JSON.parse(line);}catch{return;}
      const handler=pending.get(reply.id);
      if(reply.error)handler?.reject(Error(reply.error.message));else handler?.resolve(reply.result);
    });
    ready=request("initialize",{protocolVersion:"2024-11-05",capabilities:{},clientInfo:{name:"dsh-agent-mesh",version:"1"}},AbortSignal.timeout(10000))
      .then(result=>{
        if(!result?.capabilities?.tools)throw Error("Mesh Harness MCP 未提供工具");
        proc.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
      }).catch(error=>{disconnected(error);proc.kill();throw error;});
    return ready;
  }
  function request(method,params,signal){
    signal.throwIfAborted();
    const id=++next;
    return new Promise((resolve,reject)=>{
      const cleanup=()=>{pending.delete(id);signal.removeEventListener("abort",abort);};
      const fail=e=>{cleanup();reject(e);};
      const abort=()=>fail(signal.reason);
      pending.set(id,{resolve:m=>{cleanup();resolve(m);},reject:fail});
      signal.addEventListener("abort",abort,{once:true});
      child.stdin.write(JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n",e=>{if(e)fail(e);});
    });
  }
  async function call(name,args,signal,sessionId){
    await (ready||start());
    const deadline=AbortSignal.timeout((Math.min(3600,Math.max(10,Number(args.timeout_sec)||900))+20)*1000);
    const result=await request("tools/call",{name,arguments:args,...(sessionId && {_meta:{dsh_session_id:sessionId}})},signal?AbortSignal.any([signal,deadline]):deadline);
    const body=JSON.parse(result.content[0].text);
    if(result.isError)throw Object.assign(Error(body.error||"Mesh Harness 调用失败"),{status:body.status});
    return body;
  }
  function close(){
    closed=true;
    const proc=child;
    if(!proc)return Promise.resolve();
    return new Promise(resolve=>{
      const timer=setTimeout(()=>proc.kill(),2000);
      proc.once("close",()=>{clearTimeout(timer);resolve();});
      proc.stdin.end();
    });
  }
  return {call,close};
}
