import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {setTimeout as delay} from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import {createAntigravityAdapter} from "./antigravity.mjs";

const run=promisify(execFile);
const adapter=createAntigravityAdapter();
// AgentAPI requires the environment injected by the Antigravity desktop host.
// Invoke the native Windows executable with an argv array, keeping message text out of cmd.exe.
const win=process.platform==="win32";
const bin=win?path.join(os.homedir(),"AppData","Local","Programs","antigravity","resources","bin","language_server.exe"):"agentapi";
async function deliver(thread,text){
  await run(bin,[...(win?["agentapi"]:[]),"send-message",thread,text],{timeout:25000,maxBuffer:128000,windowsHide:true});
}
async function createConversation({title,model,prompt}){
  const args=[...(win?["agentapi"]:[]),"new-conversation"];
  if(model)args.push("--model="+model);
  if(title)args.push("--title="+title);
  args.push(prompt);
  const {stdout}=await run(bin,args,{timeout:25000,maxBuffer:128000,windowsHide:true});
  const m=/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i.exec(stdout||"");
  if(!m)throw Error("agentapi 未返回新会话 UUID: "+(stdout||"").trim().slice(0,120));
  return m[0];
}
let untilStopped=true;
for(const signal of ["SIGTERM","SIGINT"])process.once(signal,()=>{untilStopped=false;});
try {
  while(untilStopped){
    try{await adapter.pump(deliver,createConversation);}catch(e){console.error("mesh sidecar:",e.code||e.name);}
    await delay(700);
  }
}finally{adapter.close();}
