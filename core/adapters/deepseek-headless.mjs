import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import os from "node:os";
import path from "node:path";

// Same headless contract as the v2 mesh transport. Invoke a binary directly;
// on Windows the packaged Electron executable hosts the DSH CLI.
export function dshCommand(sessionId,home,env=process.env){
  const args=["headless","--json","--approval-policy","ask","--session-id",sessionId,"-"];
  const childEnv={...env,DSH_HOME:home,DSH_SESSION_ID:sessionId};
  delete childEnv.CODEX_THREAD_ID;delete childEnv.ANTIGRAVITY_CONVERSATION_ID;
  return dshInvocation(args,childEnv);
}

export function dshInvocation(args,env){
  if(env.SA_V2_DSH_BIN || process.platform!=="win32")return {exe:env.SA_V2_DSH_BIN||"dsh",args,env};
  const dir=path.join(os.homedir(),"AppData/Local/Programs/DeepSeek Harness");
  const cli=path.join(dir,"resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js");
  return {exe:path.join(dir,"DeepSeek Harness.exe"),args:["--expose-internals",cli,...args],env:{...env,ELECTRON_RUN_AS_NODE:"1"}};
}

export function parseDshApprovalEvent(event){
  if(!event || typeof event!=="object")return null;
  const type=String(event.type||event.kind||"");
  if(/(?:approval|permission).*?(?:request|ask|required|pending)|^(?:exec_approval_request|apply_patch_approval_request|approval_request|permission_request)$/i.test(type)){
    const detail=event.summary||event.message||event.command||event.cmd||event.tool||event.toolName||"";
    return {status:"awaiting_approval",approval_event:{type:type||"approval_request",summary:detail?String(detail).slice(0,240):"DeepSeek Harness 请求工具/命令权限审批",...(event.tool&&{tool:String(event.tool)})}};
  }
  if(/(?:user_input|request_user_input|question)/i.test(type)){
    const detail=event.question||event.prompt||event.message||event.summary||"";
    return {status:"awaiting_input",approval_event:{type:type||"request_user_input",summary:detail?String(detail).slice(0,240):"DeepSeek Harness 等待用户输入"}};
  }
  if(/(?:approval|permission).*?(?:resolved|granted|approved|denied)|^(?:tool_start|tool_end|assistant|final)$/i.test(type)){
    return {status:"running",approval_event:null};
  }
  return null;
}

export function runDeepSeek({sessionId,home,cwd,prompt,onApproval},launch=spawn){
  const {exe,args,env}=dshCommand(sessionId,home);
  return new Promise((resolve,reject)=>{
    const child=launch(exe,args,{cwd,env,shell:false,windowsHide:true,stdio:["pipe","pipe","pipe"]});
    const lines=createInterface({input:child.stdout});
    let final=null,failure=null;
    const timer=setTimeout(()=>{failure=Error("DSH 执行超时，未重新投递");child.kill();},900000);
    child.stderr.resume(); // stderr can contain model input and environment details.
    lines.on("line",line=>{
      let event;try{event=JSON.parse(line);}catch{return;}
      const approval=parseDshApprovalEvent(event);
      if(approval && typeof onApproval==="function")onApproval(approval);
      if(event.type==="final"){
        if(final || event.sessionId!==sessionId)failure=Error("DSH 返回的会话与目标不符，或收到重复的最终回执");
        final=event;
      }
    });
    child.once("error",e=>{clearTimeout(timer);reject(e);});
    child.stdin.on("error",e=>{if(e.code!=="EPIPE"){failure=e;child.kill();}});
    child.once("close",code=>{
      clearTimeout(timer);lines.close();
      if(failure)return reject(failure);
      if(code!==0||typeof final?.text!=="string"||!final.text.trim())return reject(Error("DSH 未返回有效的最终回执（退出码 "+code+"）"));
      resolve(final.text.trim());
    });
    child.stdin.end(prompt,"utf8");
  });
}
