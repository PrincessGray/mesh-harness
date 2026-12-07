import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import vm from "node:vm";
import { createBridgeHttpServer } from "./server.mjs";

test("account and cloud controls start hidden until confirmed, including with a cached account",async()=>{
  const html=await readFile(new URL("./ui/index.html",import.meta.url),"utf8");
  const app=await readFile(new URL("./ui/app.mjs",import.meta.url),"utf8");
  const nodes=new Map(), flags=new Set();
  const element=id=>{if(!nodes.has(id))nodes.set(id,{});return nodes.get(id);};
  const ctx=vm.createContext({$:element, document:{querySelector:element, documentElement:{
    toggleAttribute:(key,on)=>on?flags.add(key):flags.delete(key)}},
    account:{configured:true,account_id:"alice"},identityReady:false});
  vm.runInContext(app.match(/^function paintAccount\(\)[^]*?^}/m)[0],ctx);
  for(const [ready,configured,tab] of [[false,true,"群聊"],[true,true,"组网"],[true,false,"群聊"]]){
    ctx.identityReady=ready;ctx.account.configured=configured;
    vm.runInContext("paintAccount()",ctx);
    assert.equal(flags.has("data-cloud"),ready&&configured);
    assert.equal(element('[data-tab="messages"]').textContent,tab);
  }
  for(const id of ["accountBtn","activeChannels","openPairStrip","openPairBtnTop","contactConns","permanentSection"])
    assert.match(html,new RegExp('id="'+id+'" data-cloud-only'));
  assert.match(html,/data-tab="messages">群聊/);
});

test("root HTTP entry serves both dashboards and icons from the package root", async t => {
  const server = createBridgeHttpServer({ bridge: {}, token: "test" });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  for (const [route, file] of [["/", "ui/index.html"], ["/ui", "ui/index.html"], ["/legacy", "webui.html"], ["/demo", "demo.html"]]) {
    const response = await fetch(base + route);
    assert.equal(response.status, 200, route);
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    const expected = source.replace("</head>", '<script>window.__BRIDGE_TOKEN__="test";</script>\n</head>');
    assert.equal(await response.text(), expected);
  }
  for (const path of ["/ui/app.mjs", "/ui/connections.mjs", "/ui/markdown.mjs"]) {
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
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL("icons/" + file, import.meta.url)), file);
  }
  assert.equal((await fetch(base + "/icons/missing.png")).status, 404);
  assert.equal((await fetch(base + "/icons/workbuddy.png")).status, 404);
});

test("external rows drag and select the filtered local session, including identical IDs on different hosts", async () => {
  const app = await readFile(new URL("./ui/app.mjs", import.meta.url), "utf8");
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
});

test("dashboard chooses sessions by title and keeps equal native IDs on different hosts distinct",async()=>{
  const html=await readFile(new URL("./demo.html",import.meta.url),"utf8");
  const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const controls=new Map();
  const document={
    addEventListener(){},
    getElementById(id){
      if(!controls.has(id))controls.set(id,{value:"",style:{},replaceChildren(...opts){this.options=opts;}});
      return controls.get(id);
    }
  };
  const ctx=vm.createContext({
    document,window:{},localStorage:{getItem:()=>null},Option:class{constructor(text,value){Object.assign(this,{text,value});}}
  });
  vm.runInContext(script.slice(0,script.lastIndexOf('setTheme("light");')),ctx);
  const id="33333333-3333-4333-8333-333333333333";
  const rows=[{harness:"codex",thread_id:id,title:"代码审查",label:"代码审查"},
              {harness:"antigravity",thread_id:id,title:"平台设计",label:"平台设计"}];
  ctx.rows=rows;
  assert.ok(!html.includes('id="routeSource"'));
  vm.runInContext("state.codexThreads=rows;state.selectedSessionId=sessionKey(rows[0]);",ctx);
  assert.equal(vm.runInContext("defaultSource(state.selectedSessionId).title",ctx),"平台设计");
  assert.equal(vm.runInContext("listedSession(state.selectedSessionId).title",ctx),"代码审查");
  const cards=vm.runInContext("getAllSessions().map(s=>s.title+s.subtitle+s.summary)",ctx);
  assert.ok(cards.every(text=>!text.includes(id)));
  assert.notEqual(vm.runInContext("sessionKey(rows[0])",ctx),vm.runInContext("sessionKey(rows[1])",ctx));
  vm.runInContext("state.codexThreads=[rows[0]];",ctx);
  assert.ok(!vm.runInContext("defaultSource(state.selectedSessionId)",ctx));
});
