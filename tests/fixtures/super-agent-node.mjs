import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {createAgentHub} from "../../src/core/router.mjs";
import {createCodexBridge} from "../../src/core/core.mjs";
import {createBridgeHttpServer} from "../../src/transport/http.mjs";

const {CODEX_HOME:home, MESH_TEST_ACCOUNT:me, MESH_TEST_ADMIN:admin} = process.env;
const fullAccess = process.env.MESH_TEST_FULL_ACCESS === "1";
const work = randomUUID(), hidden = randomUUID(), front = randomUUID(), former = randomUUID();
const titles = [[work,"登录接口"], [hidden,"私密路线样本"], [front,"Mesh Harness · Super Agent"]];
if (fullAccess) titles.push([former,"旧的专属窗口"]);
await fs.mkdir(home,{recursive:true});
await fs.writeFile(path.join(home,"session_index.jsonl"),titles.map(([id,thread_name]) =>
  JSON.stringify({id,thread_name,updated_at:new Date().toISOString()})).join("\n") + "\n");
const codex = createCodexBridge({codexHome:home});
const offline = {isAvailable:() => false, getTurnStatus:() => ({turns:[]}), listThreads:() => ({threads:[]}), close(){}};
let url, credential, chosen, releaseRead;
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
    if (fullAccess && me === "bob" && message.includes("请代理核验工作会话")) {
      assert.match(message,/full_access["']?\s*[:=]\s*true/);
      const target = {harness:"codex",thread:work};
      const routes = await manage({action:"status"});
      for (const id of [front,former,hidden])
        assert.ok(!routes.public_threads.some(row=>row.thread_id===id));
      const history = await manage({action:"read_thread",...target});
      assert.equal(history.messages[0].content,"bob 登录接口");
      const sent = await manage({action:"send_work",...target,message:"核验用例",mode:"chat",wait:true});
      assert.equal(sent.reply,"bob 收到 核验用例");
      assert.equal((await manage({action:"turn_status",turn_id:sent.turn_id})).reply,sent.reply);
      const created = await manage({action:"create_work",harness:"codex",message:"准备清单",title:"代理创建"});
      assert.equal(created.title,"代理创建");
      for (const args of [
        ...[front,former,hidden].flatMap(thread=>[
          {action:"read_thread",...target,thread},
          {action:"create_connection",peer_account_id:"alice",threads:bind(thread)}
        ]),
        {action:"friend",operation:"delete",peer_account_id:"alice"},
        {action:"configure",privateSessions:[],fullAccessPeers:{}},
      ]) {
        const blocked = await callTool(credential,"manage_network",args);
        assert.equal(blocked.failed,true,JSON.stringify(blocked));
        assert.equal(blocked.status,403,JSON.stringify(blocked));
      }
      reply = "公开会话核验完毕。";
    } else if (fullAccess && me === "bob" && message.includes("撤销后再试")) {
      const blocked = await callTool(credential,"manage_network",{
        action:"send_work",harness:"codex",thread:work,message:"拒绝派发",full_access:true
      });
      assert.equal(blocked.status,403,JSON.stringify(blocked));
      reply = "需要重新授权。";
    } else if (message.includes("请确认各方都可收到")) {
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
// Keep all work inside the temporary directory, including successful remote
// creates. The router, MCP server, both SSE clients and Hub are unmodified.
const turns = new Map();
function completed(thread_id, reply) {
  const turn = {turn_id:randomUUID(),thread_id,harness:"codex",status:"completed",reply};
  turns.set(turn.turn_id,turn);
  return turn;
}
const protectedTurns = [hidden,front,former].map(id=>completed(id,"不可公开").turn_id);
const testCodex = {
  async send(args) {
    if (args.thread === front) return infer(args);
    assert.equal(args.thread,work);
    return completed(work,me+" 收到 "+args.message);
  },
  async readThread({thread,query}) {
    if (query === "wait-for-revocation") {
      // Synchronize on native invocation, not a sleep that can race the RPC.
      process.send({event:"reading",me});
      await new Promise(resolve=>{releaseRead=resolve;});
    }
    const title = titles.find(([id])=>id===thread)?.[1];
    assert.ok(title);
    return {thread_id:thread,title,messages:[{role:"user",content:me+" "+title}]};
  },
  async createThread({title,open_desktop}) {
    assert.notEqual(open_desktop,true);
    const id = randomUUID();
    titles.push([id,title]);
    await fs.appendFile(path.join(home,"session_index.jsonl"),JSON.stringify({id,thread_name:title,updated_at:new Date().toISOString()})+"\n");
    return {harness:"codex",thread_id:id,title,status:"created",native_turn_id:randomUUID()};
  },
  getTurnStatus({turnId,activeOnly,idempotencyKey}) {
    if (turnId || idempotencyKey) return turns.get(turnId) ?? null;
    return {turns:activeOnly ? [] : [...turns.values()]};
  }
};
function directory(name) {
  if (!fullAccess) return offline;
  const row = {harness:name,thread_id:randomUUID(),title:name+" 工作区"};
  return {...offline,name,isAvailable:()=>true,listThreads:()=>({threads:[row]})};
}
const bridge = createAgentHub({codexBridge:{...codex,...(fullAccess ? testCodex : {send:infer})},stateDirectory:home,defaultWorkspace:home,
  antigravityAdapter:directory("antigravity"),deepseekAdapter:directory("deepseek"),
  doubaoAdapter:directory("doubao"),workbuddyAdapter:directory("workbuddy")});
const server = createBridgeHttpServer({bridge,token:admin,enableCloudSse:true,dataDir:home,superAgentConfigPath:path.join(home,"super-agent.json")});
await new Promise((resolve,reject) => server.once("error",reject).listen(0,"127.0.0.1",resolve));
url = "http://127.0.0.1:" + server.address().port;
async function localPost(route,body) {
  const res = await fetch(url+route,{method:"POST",headers:{Authorization:"Bearer " + admin,"Content-Type":"application/json"},body:JSON.stringify(body)});
  const json = await res.json();
  assert.ok(res.ok,JSON.stringify(json));
  return json;
}
if (fullAccess) await localPost("/api/super-agent/config",{enabled:true,harnessId:"codex",threadId:former});
await localPost("/api/super-agent/config",{enabled:true,harnessId:"codex",threadId:front,privateSessions:["codex:"+hidden]});
({session_token:credential} = await localPost("/api/mcp/session",{source_harness:"codex",source_thread:front}));
process.send({event:"ready",url,work,front,hidden,former,protectedTurns});
process.on("message",message=>{
  if(message==="release-read") releaseRead?.();
  if(message==="stop") {
    server.closeAllConnections();
    server.close(()=>{bridge.close();process.exit(0);});
  }
});
