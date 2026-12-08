import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {writeFile} from "node:fs/promises";
import path from "node:path";
import {dshInvocation} from "./deepseek-headless.mjs";

// The shipped headless profile uses launch-time model credentials. A private
// DSH_HOME also keeps initialization and projection caches away from the user.
export async function runDeepSeekBranch(prompt,model,workspace,launch=spawn){
  const root=path.dirname(workspace);
  const plugin=fileURLToPath(new URL("./deepseek-branch-plugin.mjs",import.meta.url));
  const patch=path.join(root,"readonly.patch.yml");
  await writeFile(patch,JSON.stringify([{id:"headless-runner",disabled:true},
    {insert:[{id:"mesh-readonly-answer",name:plugin}]}]),{flag:"wx",mode:0o600});
  const env={...process.env,DSH_HOME:path.join(root,"data"),DSH_PERMISSION_MODE:"read-only"};
  for(const key of ["DSH_SESSION_ID","CODEX_THREAD_ID","ANTIGRAVITY_CONVERSATION_ID"])delete env[key];
  const {exe,args,env:childEnv}=dshInvocation(["--profile","headless","--patch",patch,"-"],env);
  return new Promise((resolve,reject)=>{
    const child=launch(exe,args,{cwd:workspace,env:childEnv,windowsHide:true,shell:false,stdio:["pipe","pipe","pipe"]});
    let output="",error;
    const abort=e=>{error??=e;child.kill();};
    const timer=setTimeout(()=>abort(Error("DSH 只读分支超时")),90000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data",chunk=>{output+=chunk;if(output.length>2e6)abort(Error("DSH 分支输出超限"));});
    child.stderr.resume();
    child.stdin.on("error",e=>{if(e.code!=="EPIPE")abort(e);});
    child.once("error",e=>{clearTimeout(timer);reject(e);});
    child.once("close",code=>{
      clearTimeout(timer);
      if(error)return reject(error);
      for(const line of output.trim().split(/\r?\n/).reverse()){
        let item;try{item=JSON.parse(line);}catch{continue;}
        if(item.mesh_readonly!==true)continue;
        if(code===0&&typeof item.reply==="string"&&item.reply.trim())return resolve(item.reply);
        if(item.error)return reject(Error("DSH 只读分支失败："+item.error));
      }
      reject(Error("DSH 未返回只读分支回执（退出码 "+code+"）"));
    });
    child.stdin.end(JSON.stringify({prompt,model}),"utf8");
  });
}
