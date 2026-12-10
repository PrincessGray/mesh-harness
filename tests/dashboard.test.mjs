import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import vm from "node:vm";
import { openGroupEditor } from "../src/ui/group-editor.mjs";
import { createBridgeHttpServer } from "../src/server.mjs";

test("account and cloud controls start hidden until confirmed, including with a cached account",async()=>{
  const html=await readFile(new URL("../src/ui/index.html",import.meta.url),"utf8");
  const app=await readFile(new URL("../src/ui/app.mjs",import.meta.url),"utf8");
  const nodes=new Map(), flags=new Set();
  const element=id=>{if(!nodes.has(id))nodes.set(id,{});return nodes.get(id);};
  const ctx=vm.createContext({$:element, document:{querySelector:element, documentElement:{
    toggleAttribute:(key,on)=>on?flags.add(key):flags.delete(key)}},
    account:{configured:true,account_id:"alice"},identityReady:false});
  vm.runInContext(app.match(/^function paintAccount\(\)[^]*?^}/m)[0],ctx);
  for(const [ready,configured,tab] of [[false,true,"组网"],[true,true,"组网"],[true,false,"组网"]]){
    ctx.identityReady=ready;ctx.account.configured=configured;
    vm.runInContext("paintAccount()",ctx);
    assert.equal(flags.has("data-cloud"),ready&&configured);
    assert.equal(element('[data-tab="messages"]').textContent,tab);
  }
  assert.match(html,/id="accountBtn" data-cloud-only/);
  assert.doesNotMatch(html,/id="(?:activeChannels|openPairStrip|contactConns)"/);
  assert.match(html,/data-tab="external"[^>]*>Harness<[^]*data-tab="messages"[^>]*>组网</);
});

test("group editor sends an optional workspace for blank Codex and DeepSeek members", async () => {
  const elements = new Map();
  const classList = { add() {}, toggle() {} };
  function $(id) {
    if (!elements.has(id)) elements.set(id, {
      value: "", classList, closest: $,
      querySelector: $, reportValidity: () => true,
    });
    return elements.get(id);
  }
  let request;
  await openGroupEditor(null, {
    $, esc: String, icon: String, me: "local", names: { codex: "Codex", deepseek: "DSH" },
    openPage(_kind, _title, html) {
      assert.match(html, /工作目录（可选）/);
      return { options: [] };
    },
    directory: () => [], peers: () => [], current: () => true,
    bindDrop() {}, refreshRooms() {}, enter() {},
    api(_url, _method, body) { request = body; return { room_id: "group" }; },
  });
  $("roomTitle").value = "本地群";
  for (const harness of ["codex", "deepseek"]) {
    $("newHarness").value = harness;
    $("newHarness").onchange?.();
    assert.notEqual($("newCwd").closest("label").hidden, true);
    for (const cwd of ["   ", " /projects/demo "]) {
      $("newCwd").value = cwd;
      $("newDraft").onclick();
    }
  }
  await $("createGroup").onclick();
  assert.deepEqual(request.members.map(({ harness, ...m }) =>
    [harness, Object.hasOwn(m, "cwd"), m.cwd]), [
    ["codex", false, undefined], ["codex", true, "/projects/demo"],
    ["deepseek", false, undefined], ["deepseek", true, "/projects/demo"],
  ]);
});

test("dashboard routes serve the packaged UI, its modules and icons", async t => {
  const server = createBridgeHttpServer({ bridge: {}, token: "test" });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  for (const route of ["/", "/ui"]) {
    const response = await fetch(base + route);
    assert.equal(response.status, 200, route);
    const source = await readFile(new URL("../src/ui/index.html", import.meta.url), "utf8");
    const expected = source.replace("</head>", '<script>window.__BRIDGE_TOKEN__="test";</script>\n</head>');
    assert.equal(await response.text(), expected);
  }
  for (const path of ["/ui/app.mjs", "/ui/connections.mjs", "/ui/markdown.mjs", "/ui/channel-tools.mjs", "/ui/group-editor.mjs", "/ui/network-sidebar.mjs", "/ui/network-activity.mjs", "/ui/network-detail.mjs", "/ui/connection-sidebar.mjs", "/ui/agent-visibility.mjs"]) {
    const module = await fetch(base + path);
    assert.equal(module.status, 200, path);
    assert.match(module.headers.get("content-type"), /javascript/);
  }
  for (const [file, type] of [
    ["mesh.svg", "image/svg+xml"], ["codex.svg", "image/svg+xml"], ["antigravity.svg", "image/svg+xml"], ["deepseek.svg", "image/svg+xml"],
    ["doubao.png", "image/png"], ["workbuddy.svg", "image/svg+xml"],
  ]) {
    const response = await fetch(base + "/icons/" + file);
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get("content-type")?.split(";")[0], type, file);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL("../src/ui/icons/" + file, import.meta.url)), file);
  }
  for (const route of ["/demo", "/legacy"]) {
    assert.equal((await fetch(base + route,{headers:{authorization:"Bearer test"}})).status,404,route);
  }
  assert.equal((await fetch(base + "/icons/missing.png")).status, 404);
  assert.equal((await fetch(base + "/icons/workbuddy.png")).status, 404);
});

test("external rows drag and select the filtered local session, including identical IDs on different hosts", async () => {
  const app = await readFile(new URL("../src/ui/app.mjs", import.meta.url), "utf8");
  // Run the actual sidebar handlers with a minimal DOM and DataTransfer.
  const sourceOf = name => app.match(new RegExp("^function " + name + "\\([^]*?^}", "m"))[0];
  const rows = [
    {harness:"codex",thread_id:"same",title:"Alpha"},
    {harness:"doubao",thread_id:"same",title:"Beta"},
  ];
  const list = {}, search = {value:"beta"}, chosen = [], opened = [];
  const classes = new Set();
  const ctx = vm.createContext({
    rows, names:{doubao:"豆包",codex:"Codex"}, $:id=>id==="search"?search:list,
    document:{querySelector:()=>({classList:classes})}, esc:String, empty:String,
    alphabetical:true, view:{bindSession:t=>chosen.push(t)}, selectView:async(type,t)=>opened.push(t),
  });
  vm.runInContext('const sessionMime = "application/x-mesh-harness-session";\n' +
    ["rowList","matchesSession","resolveDrop"].map(sourceOf).join("\n"), ctx);
  vm.runInContext('rowList("externalList",rows,"thread",t=>({id:t.thread_id,image:"",title:t.title,sub:t.harness}),"");',ctx);
  assert.match(list.innerHTML,/draggable="true"/);
  assert.doesNotMatch(list.innerHTML,/Alpha/);
  const data = new Map();
  const transfer = {get types(){return [...data.keys()]},setData:(k,v)=>data.set(k,v),getData:k=>data.get(k)};
  const event = {target:{closest:()=>({dataset:{index:"0"}})},dataTransfer:transfer};
  list.ondragstart(event);
  ctx.transfer = transfer;
  assert.deepEqual(JSON.parse(transfer.getData("application/x-mesh-harness-session")),rows[1]);
  assert.equal(vm.runInContext("resolveDrop(transfer,rows)",ctx),rows[1]);
  for (const payload of ['{"harness":"other","thread_id":"same"}',"{bad","null"]) {
    transfer.setData("application/x-mesh-harness-session",payload);
    assert.equal(vm.runInContext("resolveDrop(transfer,rows)",ctx),null);
  }
  assert.equal(vm.runInContext('matchesSession(rows[1]," 豆包 BETA ")',ctx),true);
  list.onclick(event);
  assert.deepEqual(chosen,[rows[1]]);
  assert.deepEqual(opened,[]);
  ctx.view=null;
  list.onclick(event);
  assert.deepEqual(opened,[rows[1]]);
  search.value="";
  ctx.view={kind:"thread",id:"doubao/same"};
  vm.runInContext('rowList("externalList",rows,"thread",t=>({id:t.harness+"/"+t.thread_id,image:"",title:t.title,sub:t.harness}),"");',ctx);
  assert.equal((list.innerHTML.match(/aria-current="true"/g) || []).length,1);
  assert.match(list.innerHTML,/class="row-item selected" aria-current="true" draggable="true" data-index="1"/);
});

test("opening a connection preserves the current chat, selects its owner when needed and accepts anonymous invites", async () => {
  const source = await readFile(new URL("../src/ui/app.mjs", import.meta.url),"utf8");
  const active = {id:"peer",peerId:"peer"}, calls = [];
  const ctx = vm.createContext({tab:"messages", view:{kind:"direct",id:active.id},
    allContacts:()=>[active],peerKey:c=>c.peer_account_id || c.channel_id,
    selectView:(kind,p)=>calls.push([kind,p.id]),connectionSidebar:{open:c=>calls.push(["side",c.channel_id])},
    activity:{previews:new Map()},paintNetwork(){}});
  vm.runInContext(source.match(/^async function openConnection\([^]*?^}/m)[0],ctx);
  const open = channel => {ctx.channel=channel;return vm.runInContext("openConnection(channel)",ctx);};
  const session={channel_id:"ch_session",peer_account_id:"peer",channel_kind:"session"};
  await open(session);
  assert.deepEqual(calls.splice(0),[["side","ch_session"]]);
  ctx.view={kind:"invitations",setup:true};
  await open(session);
  assert.deepEqual(calls.splice(0),[["direct","peer"],["side","ch_session"]]);
  await open({...session,peer_account_id:null});
  assert.deepEqual(calls.splice(0),[["side","ch_session"]]);
  await open({...session,channel_kind:"direct"});
  assert.deepEqual(calls,[["direct","peer"]]);
});

test("network search stays visible while Harness keeps its own collapsible filter", async () => {
  const source = await readFile(new URL("../src/ui/app.mjs", import.meta.url), "utf8");
  const fields = new Map();
  function $(id) {
    if (!fields.has(id)) fields.set(id,{value:"",setAttribute(k,v){this[k]=v;}});
    return fields.get(id);
  }
  const ctx = vm.createContext({$,externalSearchOpen:false,tab:"external",sidebarQueries:{},filter:"all",
    sidebarCache:{saveNavigation(){}},paintNavigation:()=>vm.runInContext("paintSearch()",ctx),
    connectionSidebar:{close(){}},paintNetwork(){},loadThreads(){},loadRooms(){},loadChannels(){},loadGuests(){}});
  for (const name of ["paintSearch","setTab"]) {
    vm.runInContext(source.match(new RegExp("^(?:async )?function "+name+"\\([^]*?^}","m"))[0],ctx);
  }
  vm.runInContext("paintSearch()",ctx);
  assert.equal($("searchBox").hidden,true);
  ctx.externalSearchOpen=true;
  $("search").value="release";
  await vm.runInContext('setTab("messages")',ctx);
  assert.equal($("searchBox").hidden,false);
  assert.equal($("searchBtn").hidden,true);
  assert.equal($("search").value,"");
  $("search").value="contact";
  await vm.runInContext('setTab("external")',ctx);
  assert.equal($("searchBtn").hidden,false);
  assert.equal($("search").value,"release");
  await vm.runInContext('setTab("messages")',ctx);
  assert.equal($("search").value,"contact");
});
