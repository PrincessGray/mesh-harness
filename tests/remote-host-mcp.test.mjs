import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {remoteHost, TOOLS} from "../src/mesh-tool-definitions.mjs";
import {connectMesh} from "../src/core/adapters/deepseek-mcp-client.mjs";
import {nativeTools} from "../src/core/adapters/deepseek-plugin.mjs";

test("MCP remote host selectors cannot silently change destination", () => {
  for (const name of ["list_threads", "read_thread", "send_message", "create_thread", "get_turn_status"]) {
    const {properties} = TOOLS.find(tool => tool.name === name).inputSchema;
    assert.equal(properties.host.type, "string");
    assert.equal(properties.channel.type, "string");
  }
  for (const channel of [undefined, "self", "ch_example"]) assert.equal(remoteHost({channel}), null);
  assert.equal(remoteHost({host:"bob", channel:"host:bob"}), "bob");
  for (const args of [{host:""}, {host:null}, {host:".."}, {host:"bob",channel:"self"},
    {channel:["host:bob"]}, {channel:"host:"}, {channel:"host:../alice"}, {channel:"host:alice",host:"bob"}]) {
    assert.throws(() => remoteHost(args), {status:400});
  }
});

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "mesh-host-mcp-"));
  t.after(() => rm(home, {recursive:true,force:true}));
  const requests = [];
  const server = createServer(async (req,res) => {
    const url = new URL(req.url,"http://localhost");
    const {pathname} = url;
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push({method:req.method,pathname,query:Object.fromEntries(url.searchParams),body:text && JSON.parse(text),
      caller:JSON.parse(Buffer.from(req.headers["x-mesh-native-source"] || "bnVsbA","base64url").toString())});
    const json = (body,status = 200) => res.writeHead(status,{"content-type":"application/json"}).end(JSON.stringify(body));
    if (pathname === "/api/mcp/threads") return json({threads:[{thread_id:"local",title:"local"}],
      remote_hosts:[{peer_account_id:"bob",channel:"host:bob",online:true,expires_at:null}]});
    if (pathname.startsWith("/api/remote/revoked/")) return json({error:"权限已撤销"},403);
    if (pathname.startsWith("/api/remote/offline/")) return json({error:"主机离线"},503);
    if (pathname === "/api/remote/bob/threads" && req.method === "GET") return json({threads:[{harness:"codex",thread_id:"public",title:"公开"}]});
    if (pathname === "/api/remote/bob/threads" && req.method === "POST") return json({thread_id:"new",status:"created"});
    if (pathname === "/api/remote/bob/send") return json({turn_id:"t",status:"running"});
    if (pathname === "/api/remote/bob/turns/t") return json({turn_id:"t",status:"completed",reply:"ok"});
    if (decodeURIComponent(pathname) === "/api/remote/bob/threads/公开 / A/messages") return json({messages:[{text:"hi"}]});
    return json({error:"unexpected route"},404);
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => server.close());
  const client = connectMesh({env:{...process.env, HOME:home, USERPROFILE:home,
    AGENT_MESH_RUNTIME_FILE:join(home,"runtime.json"), AGENT_MESH_URL:"http://127.0.0.1:"+server.address().port,
    AGENT_MESH_TOKEN:"fixture", AGENT_MESH_SESSION_TOKEN:"", AGENT_MESH_NO_REMOTE:"0", CODEX_BRIDGE_NO_REMOTE:"0"}});
  t.after(() => client.close());
  const tools = nativeTools(client.call);
  const call = (name,args) => tools.find(tool => tool.name === name).execute(args,{agent:{session:{id:"local-session"}}});
  return {requests,call};
}

test("DSH through stdio MCP routes all five host operations and preserves remote IDs", async t => {
  const {requests,call} = await fixture(t);
  const directory = await call("list_threads",{});
  assert.deepEqual(directory.remote_hosts,[{peer_account_id:"bob",channel:"host:bob",online:true,expires_at:null}]);
  assert.equal(directory.threads[0].thread_id,undefined);
  const {threads} = await call("list_threads",{channel:"host:bob",harness:"codex",query:"公",limit:5,offset:0,directory:"dashboard"});
  assert.deepEqual(threads,[{harness:"codex",thread_id:"public",title:"公开",host:"bob",channel:"host:bob",remote:true}]);
  assert.deepEqual(requests.at(-1).query,{harness:"codex",query:"公",limit:"5",offset:"0",directory:"dashboard"});
  const history = await call("read_thread",{host:"bob",thread:"公开 / A",harness:"codex",limit:2,start:1,query:"hi"});
  assert.equal(history.messages[0].text,"hi");
  assert.deepEqual(requests.at(-1).query,{harness:"codex",limit:"2",start:"1",query:"hi"});
  const task = {harness:"codex",thread:"public",message:"hi",mode:"task",wait:false,wake:true};
  const sent = await call("mesh_send_message",{channel:"host:bob",...task});
  assert.equal(sent.host,"bob");
  assert.deepEqual(requests.at(-1).body,task);
  const created = await call("create_thread",{host:"bob",harness:"codex",message:"first",open_desktop:true});
  assert.equal(created.thread_id,"new");
  assert.deepEqual(requests.at(-1).body,{harness:"codex",message:"first"});
  const turn = await call("get_turn_status",{channel:sent.channel,turn_id:sent.turn_id});
  assert.equal(turn.reply,"ok");
  assert.equal(turn.remote,true);
  for (const request of requests) assert.deepEqual(request.caller,{source_harness:"deepseek",source_thread:"local-session"});
});

test("host errors survive MCP, with no local delivery or relay of local file paths", async t => {
  const {requests,call} = await fixture(t);
  const send = {harness:"codex",thread:"public",message:"hi"};
  await assert.rejects(call("mesh_send_message",{...send,host:"revoked"}),{status:403});
  await assert.rejects(call("mesh_send_message",{...send,channel:"host:offline"}),{status:503});
  await assert.rejects(call("mesh_send_message",{...send,host:"bob",files:[".env"]}),{status:403});
  await assert.rejects(call("get_turn_status",{host:"bob"}),{status:400});
  await assert.rejects(call("read_thread",{host:"bob",thread:".."}),{status:400});
  assert.deepEqual(requests.map(r=>r.pathname),["/api/remote/revoked/send","/api/remote/offline/send"]);
});
