import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { channelScope } from "../src/cloud/routing.mjs";
import { createAgentHub } from "../src/core/router.mjs";
import { createBridgeHttpServer } from "../src/server.mjs";

const A_ID = "11111111-1111-4111-8111-111111111111";
const C_OLD = "22222222-2222-4222-8222-222222222221";
const C_NEW = "22222222-2222-4222-8222-222222222222";

async function startMockCloudHub(t, grants = [{harness:"codex",thread_id:C_OLD}]) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });

    const json = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data));
    };

    if (req.headers.authorization !== "Bearer cloud_secret") {
      return json(401, { error: "bad cloud token" });
    }
    if (req.method === "GET" && req.url === "/v1/me") return json(200,{account_id:"alice"});
    if (req.method === "GET" && req.url === "/health") return json(200,{service:"lightning-handoff-hub"});
    if (req.method === "GET" && req.url === "/v1/channels/ch_direct") return json(200,{channel_id:"ch_direct",channel_kind:"direct"});
    if (req.method === "GET" && req.url === "/v1/channels/ch_active_1") return json(200,{channel_id:"ch_active_1",channel_kind:"session"});
    if (req.method === "GET" && req.url === "/v1/channels/ch_old_2/bindings") {
      return json(200, {my_threads:[{thread_id:"mine",harness:"codex",title:"我的世界"}], threads:[{harness:"claude",title:"backend"}]});
    }
    if (req.method === "POST" && req.url === "/v1/channels") {
      return json(201, {channel_id:"ch_new_invite",status:"pending"});
    }
    if (req.method === "GET" && req.url.startsWith("/v1/channels")) {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/v1/channels") {
        const inc = url.searchParams.get("include_expired") === "1";
        const channels = [
          { channel_id: "ch_active_1", status: "active", channel_mode: "chat", peer_account_id: "bob" },
          ...(inc ? [{channel_id:"ch_direct",status:"pending",channel_kind:"direct"},{ channel_id: "ch_old_2", status: "expired", channel_mode: "task", peer_account_id: "carol" }] : []),
        ];
        return json(200, { channels });
      }
      if (url.pathname === "/v1/channels/ch_active_1/threads") {
        return json(200, {
          channel_id: "ch_active_1",
          my_threads:grants,
          threads: [{ thread_id: "peer_t1", harness: "codex", title: "Bob 后端联调", label: "Bob 后端联调" }],
        });
      }
    }
    if (req.method === "POST" && req.url === "/v1/channels/ch_active_1/messages") {
      return json(200, { ok: true, message_id: "cmsg_" + requests.length, channel_id: "ch_active_1", status: "queued", echoed: body });
    }
    return json(404, { error: "not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  t.after(() => new Promise((r) => server.close(r)));
  return { url: `http://127.0.0.1:${port}`, requests };
}

async function setupEnv(t, extraAgyId) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-channels-test-"));
  const codexHome = path.join(root, "codex");
  const brainDir = path.join(root, "brain");
  await fs.mkdir(path.join(codexHome, "sessions"), { recursive: true });
  await fs.mkdir(path.join(brainDir, A_ID, ".system_generated", "logs"), { recursive: true });
  await fs.mkdir(path.join(root, "annotations"), { recursive: true });

  await fs.writeFile(
    path.join(codexHome, "session_index.jsonl"),
    [
      JSON.stringify({ id: C_OLD, thread_name: "旧但有关联的会话", updated_at: "2026-11-01T00:00:00.000Z" }),
      JSON.stringify({ id: C_NEW, thread_name: "最新但无关联会话", updated_at: "2026-12-02T10:00:00.000Z" }),
    ].join("\n") + "\n"
  );
  const oldFile = path.join(codexHome, "sessions", `${C_OLD}.jsonl`);
  const newFile = path.join(codexHome, "sessions", `${C_NEW}.jsonl`);
  await fs.writeFile(oldFile, JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ text: "hello old" }] } }) + "\n");
  await fs.writeFile(newFile, JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ text: "hello new" }] } }) + "\n");
  // Make C_NEW strictly newer on disk mtime
  await fs.utimes(oldFile, new Date("2026-11-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
  await fs.utimes(newFile, new Date("2026-12-02T10:00:00Z"), new Date("2026-12-02T10:00:00Z"));

  await fs.writeFile(path.join(brainDir, A_ID, ".system_generated", "logs", "transcript.jsonl"), "");
  await fs.writeFile(path.join(root, "annotations", `${A_ID}.pbtxt`), 'title:"Antigravity 主控"');

  if (extraAgyId) {
    const log = path.join(brainDir, extraAgyId, ".system_generated", "logs");
    await fs.mkdir(log, {recursive:true});
    await fs.writeFile(path.join(log,"transcript.jsonl"), "");
    await fs.writeFile(path.join(root,"annotations",extraAgyId+".pbtxt"), 'title:"未绑定的对话"');
  }
  const deliveries = [];
  const bridge = createAgentHub({
    codexHome,
    brainDir,
    dshHome: path.join(root, "dsh"),
    workbuddyAdapter: { name: "workbuddy", isAvailable: () => false, close() {} },
    doubaoAdapter: { name: "doubao", isAvailable: () => false, close() {} },
    pollMs: 10,
    queueRunner: async (req) => {
      deliveries.push(req);
      return { exitCode: 0 };
    },
  });
  const token = "test_local_token_12345678";
  const server = createBridgeHttpServer({ bridge, token });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((r) => server.close(r));
    bridge.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const api = async (p, opts = {}) => {
    const res = await fetch(`${base}${p}`, {
      ...opts,
      headers: { Authorization: `Bearer ${token}`, ...(opts.body ? { "Content-Type": "application/json" } : {}), ...(opts.headers || {}) },
    });
    return { status: res.status, data: await res.json() };
  };

  const mcp = async (method, params = {}, credential) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(credential ? {Authorization:"Bearer "+credential} : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: res.status, data: await res.json() };
  };

  return { bridge, deliveries, api, mcp, base };
}

test("list_threads tags locally related threads with related=true and sorts them ahead of newer unrelated threads", async (t) => {
  const { bridge, api } = await setupEnv(t);

  // Before any turns/handoffs, C_NEW is first by updated_at
  const before = await bridge.listThreads({ harness: "codex" });
  assert.equal(before.threads[0].title, "最新但无关联会话");
  assert.equal(before.threads[0].related, undefined);

  // Create a handoff referencing C_OLD (no dispatch needed to record relation)
  await bridge.createHandoff({
    from_harness: "antigravity",
    source_thread: "Antigravity 主控",
    to_harness: "codex",
    target_thread: "旧但有关联的会话",
    title: "跨端联调",
    summary: "建立关联",
    dispatch: false,
  });

  // Single-harness listThreads prioritizes C_OLD with related=true
  const afterCodex = await bridge.listThreads({ harness: "codex" });
  assert.equal(afterCodex.threads[0].title, "旧但有关联的会话");
  assert.equal(afterCodex.threads[0].related, true);
  assert.equal(afterCodex.threads[1].title, "最新但无关联会话");
  assert.equal(afterCodex.threads[1].related, undefined);

  // Merged listThreads across all harnesses also prioritizes related threads (both C_OLD and Antigravity 主控)
  const afterAll = await api("/api/threads?channel=self");
  assert.equal(afterAll.status, 200);
  const relatedTitles = afterAll.data.threads.filter((x) => x.related).map((x) => x.title);
  assert.ok(relatedTitles.includes("旧但有关联的会话"));
  assert.ok(relatedTitles.includes("Antigravity 主控"));
  assert.equal(afterAll.data.threads[afterAll.data.threads.length - 1].title, "最新但无关联会话");
});

test("list_channels, list_threads(channel=self|ch_xxx), send_message(channel), and send_message(external_source)", async (t) => {
  const cloud = await startMockCloudHub(t, [{harness:"codex",thread_id:C_OLD},{harness:"antigravity",thread_id:A_ID}]);
  const prevUrl = process.env.LIGHTNING_HUB_URL;
  const prevTok = process.env.LIGHTNING_HUB_TOKEN;
  const prevCloudDb = process.env.AGENT_MESH_CLOUD_DB;
  const cloudDbDir = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-clouddb-"));
  delete process.env.LIGHTNING_HUB_URL;
  delete process.env.LIGHTNING_HUB_TOKEN;
  process.env.AGENT_MESH_CLOUD_DB = path.join(cloudDbDir, "cloud.sqlite");
  t.after(async () => {
    if (prevUrl === undefined) delete process.env.LIGHTNING_HUB_URL;
    else process.env.LIGHTNING_HUB_URL = prevUrl;
    if (prevTok === undefined) delete process.env.LIGHTNING_HUB_TOKEN;
    else process.env.LIGHTNING_HUB_TOKEN = prevTok;
    if (prevCloudDb === undefined) delete process.env.AGENT_MESH_CLOUD_DB;
    else process.env.AGENT_MESH_CLOUD_DB = prevCloudDb;
    await fs.rm(cloudDbDir, { recursive: true, force: true });
  });

  const otherAgyId = "11111111-1111-4111-8111-111111111112";
  const { api, mcp, deliveries, base } = await setupEnv(t, otherAgyId);

  // 0. Configure cloud hub via SQLite-backed /api/cloud-config (no env vars!)
  const beforeCfg = await api("/api/cloud-config");
  assert.equal(beforeCfg.data.configured, false);
  const savedCfg = await api("/api/cloud-config", {
    method: "POST",
    body: JSON.stringify({ url: cloud.url, token: "cloud_secret" }),
  });
  assert.equal(savedCfg.status, 200);
  assert.equal(savedCfg.data.configured, true);
  assert.equal(savedCfg.data.token, undefined); // never leaks token back
  const afterCfg = await api("/api/cloud-config");
  assert.equal(afterCfg.data.configured, true);
  assert.equal(afterCfg.data.url, cloud.url);

  // 1. list_channels via HTTP & MCP
  const chActive = await api("/api/channels");
  assert.equal(chActive.status, 200);
  assert.deepEqual(chActive.data.channels.map((c) => c.channel_id), ["ch_active_1"]);

  const chAllMcp = await mcp("tools/call", { name: "list_channels", arguments: { include_expired: true } });
  const chAll = JSON.parse(chAllMcp.data.result.content[0].text);
  assert.deepEqual(chAll.channels, []);
  assert.match(chAll.hint,/source_thread/);
  const credentials = async thread => (await api("/api/mcp/session",{method:"POST",body:JSON.stringify({source_harness:"codex",source_thread:thread})})).data.session_token;
  const allowed = await credentials(C_OLD), other = await credentials(C_NEW);
  // Real stdio MCP resolves its host identity independently of tool arguments.
  // Even an accidentally inherited token from another session cannot override it.
  const stdioCalls = async (native, calls, key) => {
    const child = spawn(process.execPath,[fileURLToPath(new URL("../src/mcp.mjs",import.meta.url))],{
      env:{...process.env,AGENT_MESH_URL:base,AGENT_MESH_TOKEN:"test_local_token_12345678",AGENT_MESH_NO_REMOTE:"0",
        CODEX_BRIDGE_NO_REMOTE:"0",MESH_DSH_NATIVE_TOOLS:"",CODEX_THREAD_ID:native,DSH_SESSION_ID:"",
        ANTIGRAVITY_CONVERSATION_ID:"",AGENT_MESH_SESSION_TOKEN:key || ""},
      windowsHide:true,stdio:["pipe","pipe","ignore"]
    });
    const lines = createInterface({input:child.stdout});
    try {
      const results = [];
      for (const [name, args] of calls) {
        const reply = once(lines,"line",{signal:AbortSignal.timeout(10000)});
        child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:results.length+1,method:"tools/call",params:{name,arguments:args}})+"\n");
        const [line] = await reply;
        results.push(JSON.parse(JSON.parse(line).result.content[0].text));
      }
      return results;
    } finally { lines.close(); child.stdin.end();child.kill(); }
  };
  const stdioList = async (native,args,key) => (await stdioCalls(native,[["list_channels",args]],key))[0];
  assert.deepEqual((await stdioList(C_OLD,{})).channels.map(c=>c.channel_id),["ch_active_1"]);
  assert.deepEqual((await stdioList(C_NEW,{},allowed)).channels,[]);
  const tool = async (name,args,token) => JSON.parse((await mcp("tools/call",{name,arguments:args},token)).data.result.content[0].text);
  assert.equal((await api("/api/channels?include_expired=1")).data.channels.length,3);
  assert.deepEqual((await tool("list_channels",{include_expired:true,source_harness:"codex",source_thread:"旧但有关联的会话"},allowed)).channels.map(c=>c.channel_id),["ch_active_1"]);
  assert.deepEqual((await tool("list_channels",{source_harness:"codex",source_thread:C_OLD},other)).channels,[]);
  assert.deepEqual((await tool("list_channels",{source_harness:"codex",source_thread:C_OLD})).channels,[]);
  assert.deepEqual((await tool("list_channels",{},other)).channels,[]);
  for (const [id,token,expected] of [["ch_active_1",other,/当前会话未绑定/],["ch_direct",allowed,/直接连接仅限人↔人使用/]]) {
    const before=cloud.requests.filter(r=>r.method==="POST" && r.url.endsWith("/messages")).length;
    assert.match((await tool("send_message",{thread:id,message:"拒绝",mode:"chat",external_source:"WebUI",source_harness:"codex",source_thread:C_OLD},token)).error,expected);
    assert.match((await tool("list_threads",{channel:id},token)).error,expected);
    assert.equal(cloud.requests.filter(r=>r.method==="POST" && r.url.endsWith("/messages")).length,before);
  }

  await t.test("one shared stdio process resolves each caller separately and sends only to its bound session channel", async () => {
    const bound = {source_harness:"antigravity",source_thread:"Antigravity 主控"};
    const unbound = {...bound,source_thread:otherAgyId};
    const send = {thread:"ch_active_1",mode:"chat",wait:false,message:"核对联调结果"};
    const [mine, sent, theirs, denied, missing, partial, direct] = await stdioCalls("", [
      ["list_channels",{...bound,include_expired:true}], ["send_message",{...bound,...send}],
      ["list_channels",unbound], ["send_message",{...unbound,...send}],
      ["list_channels",{}], ["list_channels",{source_thread:A_ID}],
      ["send_message",{...bound,...send,thread:"ch_direct"}],
    ]);
    assert.deepEqual(mine.channels.map(c=>c.channel_id),["ch_active_1"]);
    assert.equal(sent.channel_id,"ch_active_1");
    const posts = cloud.requests.filter(r=>r.method==="POST" && r.body?.body===send.message);
    assert.deepEqual(posts.map(r=>r.body.source_thread),[{harness:"antigravity",thread_id:A_ID}]);
    assert.deepEqual(theirs.channels,[]);
    assert.match(denied.error,/当前会话未绑定/);
    for (const unknown of [missing,partial]) {
      assert.deepEqual(unknown.channels,[]); assert.match(unknown.hint,/source_thread/);
    }
    assert.match(direct.error,/直接连接仅限人↔人/);
    assert.deepEqual((await stdioList("",bound,"invalid-session-credential")).channels,[]);
    assert.deepEqual((await stdioList(C_NEW,bound)).channels,[]);
  });

  // 2. list_threads(channel="self") returns only local threads (no remote_threads)
  const selfRes = await api("/api/threads?channel=self");
  assert.equal(selfRes.status, 200);
  assert.equal(selfRes.data.remote_threads, undefined);

  // 3. list_threads(channel="ch_active_1") proxies to Cloud Hub peer authorized threads
  const peerRes = await api("/api/threads?channel=ch_active_1");
  assert.equal(peerRes.status, 200);
  assert.equal(peerRes.data.threads[0].title, "Bob 后端联调");

  const old = await api("/api/channels/ch_old_2/threads");
  assert.equal(old.status, 200);
  assert.equal(old.data.my_threads[0].thread_id, "mine");
  assert.equal(old.data.threads[0].title, "backend");
  const fallback = await api("/api/channels/ch_active_1/threads");
  assert.equal(fallback.data.threads[0].title, "Bob 后端联调");
  const invite = {peer_account_id:"carol",channel_mode:"task",allow_task:true,project_key:"SPA",threads:old.data.my_threads};
  const created = await api("/api/channels", {method:"POST",body:JSON.stringify({...invite,peer_threads:old.data.threads})});
  assert.equal(created.status,201);
  assert.equal(created.data.status,"pending");
  assert.deepEqual(cloud.requests.at(-1).body,invite);
  assert.equal((await api("/api/channels", {method:"POST",body:JSON.stringify({...invite,channel_mode:"invalid"})})).status,400);

  const beforeDirect = cloud.requests.filter(r=>r.method==="POST" && r.url==="/v1/channels").length;
  const unsupported = await api("/api/channels",{method:"POST",body:JSON.stringify({peer_account_id:"bob",channel_kind:"direct"})});
  assert.equal(unsupported.status,400);
  assert.match(unsupported.data.error,/升级/);
  assert.equal(cloud.requests.filter(r=>r.method==="POST" && r.url==="/v1/channels").length,beforeDirect);

  // 4. list_threads() without channel returns local threads + aggregated remote_threads
  assert.equal((await tool("list_threads",{})).remote_threads,undefined);
  const allRes = await mcp("tools/call", { name: "list_threads", arguments: {} },allowed);
  const allPayload = JSON.parse(allRes.data.result.content[0].text);
  assert.ok(Array.isArray(allPayload.threads));
  assert.equal(allPayload.remote_threads.length, 1);
  assert.equal(allPayload.remote_threads[0].channel_id, "ch_active_1");
  assert.equal(allPayload.remote_threads[0].remote, true);

  // 5. send_message using ch_xxx directly as thread (unified interface, no channel param)
  const sentCloud = await api("/api/send", {
    method: "POST",
    body: JSON.stringify({ thread: "ch_active_1", mode: "cowork", message: "跨公网你好" }),
  });
  assert.equal(sentCloud.status, 200);
  assert.equal(sentCloud.data.ok, true);
  assert.equal(sentCloud.data.echoed.body, "跨公网你好");
  assert.equal(sentCloud.data.echoed.mode, "cowork");
  assert.equal(sentCloud.data.echoed.wake, true);
  assert.equal(sentCloud.data.echoed.target_thread_id, null);

  // 5b. MCP tools/call send_message using ch_xxx directly as thread
  const sentByChAsThread = await mcp("tools/call", {
    name: "send_message",
    arguments: { thread: "ch_active_1", mode: "chat", wait:false, message: "直接用 ch_xxx 当 thread" },
  },allowed);
  const chAsThreadData = JSON.parse(sentByChAsThread.data.result.content[0].text);
  assert.equal(chAsThreadData.ok, true);
  assert.equal(chAsThreadData.channel_id, "ch_active_1");
  assert.equal(chAsThreadData.target, "channel / ch_active_1");
  assert.match(chAsThreadData.turn_id,/^cloud_/);
  assert.equal(chAsThreadData.status,"running");
  assert.equal((await tool("get_turn_status",{turn_id:chAsThreadData.turn_id},allowed)).status,"running");
  assert.match((await tool("get_turn_status",{turn_id:chAsThreadData.turn_id},other)).error,/无权/);

  // 5c. send_message using remote thread title directly
  const sentByRemoteTitle = await api("/api/send", {
    method: "POST",
    body: JSON.stringify({ thread: "Bob 后端联调", mode: "chat", message: "按远端标题自动路由" }),
  });
  assert.equal(sentByRemoteTitle.status, 200);
  assert.equal(sentByRemoteTitle.data.ok, true);
  assert.equal(sentByRemoteTitle.data.echoed.body, "按远端标题自动路由");
  assert.equal(sentByRemoteTitle.data.echoed.target_thread_id, "peer_t1");

  // 5d. send_message with files[] to remote ch_xxx packs base64 attachments
  const attDir = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-send-att-"));
  const inboxDir = path.join(attDir, "inbox");
  const prevInbox = process.env.AGENT_MESH_INBOX_DIR;
  process.env.AGENT_MESH_INBOX_DIR = inboxDir;
  t.after(async () => {
    if (prevInbox === undefined) delete process.env.AGENT_MESH_INBOX_DIR;
    else process.env.AGENT_MESH_INBOX_DIR = prevInbox;
    await fs.rm(attDir, { recursive: true, force: true });
  });
  const docPath = path.join(attDir, "handoff-note.md");
  await fs.writeFile(docPath, "# 跨机附件\n内容正文", "utf8");
  const sentWithFile = await api("/api/send", {
    method: "POST",
    body: JSON.stringify({ thread: "ch_active_1", mode: "handoff", message: "附交接文档", files: [docPath] }),
  });
  assert.equal(sentWithFile.status, 200);
  assert.equal(sentWithFile.data.echoed.wake, false);
  assert.equal(sentWithFile.data.echoed.attachments.length, 1);
  assert.equal(sentWithFile.data.echoed.attachments[0].name, "handoff-note.md");

  // 6. send_message(external_source + attachments) saves files to inbox and appends readable local path
  const extRes = await api("/api/send", {
    method: "POST",
    body: JSON.stringify({
      harness: "codex",
      thread: "最新但无关联会话",
      external_source: "alice@lightning/ch_active_1",
      mode: "task",
      wait: false,
      message: "来自远程同事的任务",
      attachments: sentWithFile.data.echoed.attachments,
    }),
  });
  assert.equal(extRes.status, 200);
  assert.equal(extRes.data.status, "queued");
  assert.equal(extRes.data.source, null);
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0].message, /^来源：external \/ alice@lightning\/ch_active_1\n\n来自远程同事的任务\n\n附带文件：\n- handoff-note\.md/);

  // 7. Standard local HTTP contract smoke check
  const health = await fetch(`${cloud.url}/v1/channels`, { headers: { Authorization: "Bearer cloud_secret" } });
  assert.equal(health.status, 200);
  const hLocal = await api("/health");
  assert.equal(hLocal.status, 200);
  assert.equal(hLocal.data.ok, true);
  assert.equal((await api("/api/harnesses")).status, 200);
  assert.equal((await api(`/api/threads/${encodeURIComponent("最新但无关联会话")}/messages?harness=codex`)).status, 200);
  assert.equal((await api("/api/turns")).status, 200);
  assert.equal((await api("/api/handoffs")).status, 200);
});

test("HTTP and MCP expose silent turns with one shared idempotent receipt", async t => {
  const {api,mcp,deliveries}=await setupEnv(t);
  const send = (endpoint, body) => api(endpoint,{method:"POST",body:JSON.stringify(body)});
  const args={harness:"codex",thread:C_OLD,source_harness:"antigravity",source_thread:A_ID,
    message:"notification",mode:"chat",wake:false,idempotency_key:"test-silent"};
  const bad=await send("/api/send",{...args,wait:true});
  assert.equal(bad.status,400); assert.match(bad.data.error,/wait=true.*wake=false/);
  const result=await mcp("tools/call",{name:"send_message",arguments:args});
  const receipt=JSON.parse(result.data.result.content[0].text);
  assert.equal(receipt.status,"recorded"); assert.equal(receipt.woken,false);
  const dup=await send("/api/send",args);
  assert.equal(dup.data.turn_id,receipt.turn_id); assert.equal(dup.data.deduplicated,true);
  assert.equal((await api("/api/turns/"+receipt.turn_id)).data.woken,false);
  assert.ok((await api("/api/turns?harness=codex")).data.turns.some(x=>x.turn_id===receipt.turn_id));
  const packet={from_harness:"antigravity",source_thread:A_ID,to_harness:"codex",target_thread:C_OLD,title:"FYI"};
  const handoff=await send("/api/handoffs",packet);
  assert.equal(handoff.data.turn.status,"recorded");
  const viaMcp=await mcp("tools/call",{name:"create_handoff",arguments:packet});
  assert.equal(JSON.parse(viaMcp.data.result.content[0].text).woken,false);
  assert.equal(deliveries.length,0);
  assert.equal((await send("/api/handoffs",{...packet,wake:true})).data.turn.status,"queued");
  assert.equal(deliveries.length,1);
});

test("native Codex and DSH scopes stay pinned even when the transport permits shared declarations", async () => {
  const bridge = {resolveEndpoint:async (harness,name) => ({harness,thread:name === "本会话" ? "pinned" : name})};
  for (const harness of ["codex","deepseek"]) {
    const caller = {source_harness:harness,source_thread:"pinned"};
    const scope = thread => channelScope(bridge,{source_harness:harness,source_thread:thread},caller,{allowDeclaredSource:true})();
    assert.deepEqual(await scope("本会话"),{harness,thread_id:"pinned"});
    assert.equal(await scope("other"),null);
  }
});
