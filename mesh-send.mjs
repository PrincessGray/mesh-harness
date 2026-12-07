#!/usr/bin/env node
// UTF-8 JSON via stdin. Uses the same router and persistent queue as MCP and the local dashboard.
import {createAgentHub} from "./core/router.mjs";
import {withRuntimeSource,forDisplay} from "./core/addresses.mjs";
const hub=createAgentHub();
try{
  let input="";process.stdin.setEncoding("utf8");
  for await(const part of process.stdin){input+=part;if(input.length>64000)throw Error("消息过长");}
  const args=withRuntimeSource(JSON.parse(input),"source_harness");
  const receipt=await hub.sendMessage({...args,wait:false,idempotencyKey:args.idempotency_key??null});
  const {turn_id,status,source_title,target_title}=forDisplay(receipt);
  console.log(JSON.stringify({turn_id,status,source_title,target_title}));
}catch(e){console.error(e.message);process.exitCode=1;}finally{hub.close();}
