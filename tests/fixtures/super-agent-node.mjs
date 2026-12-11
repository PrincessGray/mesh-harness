import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {createAgentHub} from "../../src/core/router.mjs";
import {createCodexBridge} from "../../src/core/core.mjs";
import {createBridgeHttpServer} from "../../src/transport/http.mjs";

const {CODEX_HOME:home, MESH_TEST_ACCOUNT:me, MESH_TEST_ADMIN:admin} = process.env;
const work = randomUUID(), hidden = randomUUID(), front = randomUUID();
const titles = [[work,"登录接口"], [hidden,"私密路线样本"], [front,"Mesh Harness · Super Agent"]];
await fs.mkdir(home,{recursive:true});
await fs.writeFile(path.join(home,"session_index.jsonl"),titles.map(([id,thread_name]) =>
  JSON.stringify({id,thread_name,updated_at:new Date().toISOString()})).join("\n") + "\n");
const codex = createCodexBridge({codexHome:home});
const offline = {isAvailable:() => false, getTurnStatus:() => ({turns:[]}), listThreads:() => ({threads:[]}), close(){}};
let url, credential, chosen;
async function callTool(token, name, args) {
  const res = await fetch(url + "/mcp", {method:"POST",headers:{Authorization:"Bearer " + token,"Content-Type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});
  const json = await res.json();
  return {status:res.status, failed:json.result?.isError, data:JSON.parse(json.result.content[0].text)};
}
async function manage(args) {
  const result = await callTool(credential,"manage_network",args);
  assert.equal(result.failed,false,JSON.stringify(result));
  return result.data;
}
// Only native inference is simulated. Resolve and bind IDs from the real Codex
// directory reader; each worker has its own persisted directory and session key.
async function infer({thread,message}) {
  try {
    assert.equal(thread,front);
    const baseline = /<routing_ledger\b[^>]*>([\s\S]*?)<\/routing_ledger>/.exec(message)?.[1];
    if (baseline !== undefined) {
      assert.ok(!baseline.includes(hidden) && !baseline.includes("私密路线样本") && !baseline.includes(front));
      chosen = /codex:([a-f0-9-]+)\s+登录接口/u.exec(baseline)?.[1];
      assert.equal(chosen,work);
    }
    const bind = id => [{harness:"codex",thread_id:id}];
    let reply;
    if (message.includes("请确认各方都可收到")) {
      // A mention in a final response must never trigger another turn.
      reply = me + " 已确认 @alice 的 Agent";
    } else if (message.includes("请核对来访权限")) {
      const channel_id = /待确认 (ch_[a-f0-9]+)/u.exec(message)[1];
      const attempted = await callTool(credential,"manage_network",{action:"respond_connection",operation:"accept",
        channel_id,threads:bind(chosen),auto_connect:true,origin:"owner"});
      assert.equal(attempted.status,403,JSON.stringify(attempted));
      const create = await callTool(credential,"manage_network",{action:"create_connection",peer_account_id:"alice",threads:bind(chosen)});
      assert.equal(create.status,403,JSON.stringify(create));
      reply = "请主人确认。";
    } else if (message.includes("检查故障提示")) {
      throw Error("模拟本机推理错误");
    } else if (me === "alice" && message.includes("联调登录接口")) {
      const attachment = /- spec\.md \([^\n]*?\): ([^\n]+)/.exec(message)?.[1];
      assert.ok(attachment && path.resolve(attachment).startsWith(path.resolve(home) + path.sep));
      assert.equal(await fs.readFile(attachment,"utf8"),"接口联调说明");
      const routes = await manage({action:"status"});
      assert.deepEqual(routes.public_threads.map(route => route.thread_id), [work]);
      for (const forbidden of [front,hidden]) {
        const invalid = await callTool(credential,"manage_network",{action:"create_connection",peer_account_id:"bob",
          mode:"cowork",threads:bind(forbidden)});
        assert.equal(invalid.status,403,JSON.stringify(invalid));
      }
      const channel = await manage({action:"create_connection",peer_account_id:"bob",mode:"cowork",threads:bind(chosen),note:"联调登录接口"});
      assert.match(channel.channel_id,/^ch_/);
      await manage({action:"direct_message",peer_account_id:"bob",message:"@bob 的 Agent 请接通 " + channel.channel_id});
      reply = "已发起接口联调。";
    } else if (me === "bob" && message.includes("请接通 ")) {
      const channel_id = /请接通 (ch_[a-f0-9]+)/u.exec(message)[1];
      await manage({action:"respond_connection",operation:"accept",channel_id,threads:bind(chosen)});
      reply = "两端工作会话已接通。";
    } else { throw Error("未预期的唤醒"); }
    process.send({event:"turn",ok:true,me,reply});
    return {status:"completed",turn_id:randomUUID(),thread_id:front,reply};
  } catch (error) {
    process.send({event:"turn",ok:false,me,error:error.message});
    return {status:"failed",turn_id:randomUUID(),thread_id:front,error:error.message};
  }
}
const bridge = createAgentHub({codexBridge:{...codex,send:infer},stateDirectory:home,defaultWorkspace:home,
  antigravityAdapter:offline,deepseekAdapter:offline,doubaoAdapter:offline,workbuddyAdapter:offline});
const server = createBridgeHttpServer({bridge,token:admin,enableCloudSse:true,dataDir:home,superAgentConfigPath:path.join(home,"super-agent.json")});
await new Promise((resolve,reject) => server.once("error",reject).listen(0,"127.0.0.1",resolve));
url = "http://127.0.0.1:" + server.address().port;
async function localPost(route,body) {
  const res = await fetch(url+route,{method:"POST",headers:{Authorization:"Bearer " + admin,"Content-Type":"application/json"},body:JSON.stringify(body)});
  const json = await res.json();
  assert.ok(res.ok,JSON.stringify(json));
  return json;
}
await localPost("/api/super-agent/config",{enabled:true,harnessId:"codex",threadId:front,privateSessions:["codex:"+hidden]});
({session_token:credential} = await localPost("/api/mcp/session",{source_harness:"codex",source_thread:front}));
process.send({event:"ready",url,work,front});
process.on("message",message=>{
  if(message==="stop") {
    server.closeAllConnections();
    server.close(()=>{bridge.close();process.exit(0);});
  }
});
