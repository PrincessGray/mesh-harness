import os from "node:os";
import {readFileSync} from "node:fs";
import {MANAGE_NETWORK_TOOL} from "../../cloud/manage-network.mjs";
import {defaultSuperAgentConfigPath} from "../super-agent.mjs";
import path from "node:path";
import {TOOLS} from "../../mesh-tool-definitions.mjs";
import {createLivePump} from "./deepseek-live.mjs";
import {connectMesh} from "./deepseek-mcp-client.mjs";

export const name="dsh-agent-mesh";
export const inject=["tools","sessionController","sessionQuery","workspaceRegistry"];

export function nativeTools(call, definitions = TOOLS){
  return definitions.map(({name,description,inputSchema})=>{
    const source=["send_message","create_thread","list_channels","list_threads","get_turn_status"].includes(name)?"source_harness":name==="create_handoff"?"from_harness":null;
    const properties={...inputSchema.properties};
    if(source){delete properties[source];delete properties.source_thread;}
    const dshName=name==="send_message"?"mesh_send_message":name;
    return {name:dshName,description,parameters:{...inputSchema,properties},
      output:{schema:{type:"object",additionalProperties:true},render:(_args,result)=>[{type:"text",text:JSON.stringify(result)}]},
      execute:(args,exec)=>{
        const sessionId=exec?.agent?.session?.id;
        if(!sessionId)throw Error("Mesh Harness 需要从原生 DSH 会话调用");
        return call(name,source?{...args,[source]:"deepseek",source_thread:sessionId}:args,exec.signal,sessionId);
      }};
  });
}

// DSH evaluates the registration predicate before building each native step's tool list.
export function mountNetworkTool(ctx, call, readConfig = () => {
  try { return JSON.parse(readFileSync(defaultSuperAgentConfigPath(), "utf8")); }
  catch { return null; }
}) {
  const [tool] = nativeTools(call, [MANAGE_NETWORK_TOOL]);
  ctx.effect(() => ctx.tools.register(tool, {when:({agent}) => {
    const config = readConfig();
    const id = agent?.session?.id;
    return Boolean(id && config?.enabled && config.harnessId === "deepseek" && config.threadId === id);
  }}));
}

export function apply(ctx){
  const mounted=ctx.get("dshHomePath",false);
  const dshHome=typeof mounted==="string"?mounted:process.env.DSH_HOME||path.join(os.homedir(),".dsh");
  const client=connectMesh({env:{...process.env,DSH_HOME:dshHome}});
  mountNetworkTool(ctx, client.call);
  ctx.effect(()=>()=>client.close());
  for(const tool of nativeTools(client.call))ctx.effect(()=>ctx.tools.register(tool));
  ctx.effect(()=>{
    const pump=createLivePump(ctx,{dshHome});
    let lastError;
    const poll=()=>pump.tick().then(()=>{lastError=null;}).catch(e=>{
      if(e.message!==lastError){lastError=e.message;ctx.logger.warn("Mesh Harness: %s",lastError);}
    });
    void poll();
    const timer=setInterval(poll,1000);timer.unref?.();
    return ()=>{clearInterval(timer);return pump.close();};
  });
}
