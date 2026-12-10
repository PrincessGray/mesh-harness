// Run from the SPA checkout: node agent-mesh/tests/cloud-groups.browser.mjs <screenshot-directory>
// Uses real Hub, node HTTP/SSE, router and SQLite stores. Only the Harness inference endpoints are deterministic.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fork} from "node:child_process";
import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {createBridgeHttpServer} from "../src/transport/http.mjs";
import {createAgentHub} from "../src/core/router.mjs";
import {setCloudHubConfig} from "../src/cloud/config.mjs";
import {createLightningHubServer} from "../../lightning-handoff/hub.mjs";
import {createHandoffStore} from "../../lightning-handoff/store.mjs";

async function listen(server) {
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  return "http://127.0.0.1:"+server.address().port;
}
async function liveReply(harness,prompt) {
  // Only this optional smoke test uses native read-only, ephemeral inference over the synthetic group prompt.
  const env={...process.env};
  delete env.TEST_CREDENTIAL;
  if(env.ORIGINAL_CODEX_HOME)env.CODEX_HOME=env.ORIGINAL_CODEX_HOME;
  else delete env.CODEX_HOME;
  const child=fork(fileURLToPath(import.meta.url),["inference"],{env,windowsHide:true,stdio:["ignore","ignore","inherit","ipc"]});
  return new Promise((resolve,reject)=>{
    child.once("error",reject);
    child.once("exit",code=>reject(Error("推理子进程退出："+code)));
    child.once("message",result=>result.error?reject(Error(result.error)):resolve(result.reply));
    child.send({harness,prompt});
  });
}
async function infer() {
  const [input]=await (await import("node:events")).once(process,"message");
  const {runSnapshot}=await import("../src/core/branch-runner.mjs");
  try {
    const reply=await runSnapshot(input.harness,"仅回复本次群消息里的验收校验码，逐字复制。",[input.prompt]);
    process.send({reply},()=>process.disconnect());
  } catch(e){process.send({error:e.message},()=>process.disconnect());}
}
async function node() {
  const me=process.env.TEST_ACCOUNT, harness=me==="alice"?"codex":"antigravity";
  setCloudHubConfig({url:process.env.TEST_HUB,token:process.env.TEST_CREDENTIAL});
  const thread={thread_id:"session-"+me,label:me+" 本机会话",title:me+" 本机会话",harness,updated_at:new Date().toISOString()};
  const skipped={isAvailable:()=>false,getTurnStatus:()=>({turns:[]}),listThreads:()=>({threads:[]})};
  const adapter={name:harness,isAvailable:()=>true,listThreads:()=>({threads:[thread]}),resolveThread:id=>{assert.equal(id,thread.thread_id);return thread;},
    getTurnStatus:()=>({turns:[]}),close(){},send:async args=>{
      assert.equal(args.thread,thread.thread_id);
      const tail=args.message.split("<messages>").at(-1).split("</messages>")[0];
      const last=[...tail.matchAll(/<msg [^>]+>([\s\S]*?)<\/msg>/g)].at(-1)?.[1] || "";
      process.send({event:"start",me,last});
      await delay(300);
      const reply=last.includes("实机校验") && process.env.TEST_LIVE==="1" ? await liveReply(harness,args.message) : last.includes("接力") ? (me==="alice"?"@bob 的 Agent 请接力校对":"@alice 的 Agent 接力校对完毕") : me+" 已核对";
      process.send({event:"end",me,last});return {status:"completed",turn_id:randomUUID(),reply};
    }};
  const bridge=createAgentHub({stateDirectory:process.env.CODEX_HOME,codexBridge:me==="alice"?adapter:{...skipped,close(){}},
    antigravityAdapter:me==="bob"?adapter:skipped,deepseekAdapter:skipped,workbuddyAdapter:skipped,doubaoAdapter:skipped});
  const server=createBridgeHttpServer({bridge,token:randomUUID(),enableCloudSse:true,dataDir:process.env.CODEX_HOME});
  process.send({url:await listen(server)});
  process.on("message",()=>{server.closeAllConnections();server.close(()=>{bridge.close();process.exit(0);});});
}
async function run() {
  const out=path.resolve(process.argv[2] || "screenshots"),dir=await fs.mkdtemp(path.join(os.tmpdir(),"mesh-dual-"));
  const accounts=["alice","bob"].map(accountId=>({accountId,name:accountId,kind:"test_human",token:randomUUID()}));
  const store=createHandoffStore({dataDir:path.join(dir,"hub"),seedTestAccounts:accounts});
  const hub=createLightningHubServer({store,gcIntervalMs:0}),url=await listen(hub);
  const kids=[],byAccount=new Map(),calls=[],errors=[];
  let browser;
  const start=async acc=>{
    const dataDir=path.join(dir,acc.accountId);await fs.mkdir(dataDir,{recursive:true});
    const child=fork(fileURLToPath(import.meta.url),["worker"],{windowsHide:true,stdio:["ignore","ignore","inherit","ipc"],env:{
      ...process.env,TEST_LIVE:process.argv.includes("--live")?"1":"0",ORIGINAL_CODEX_HOME:process.env.CODEX_HOME || "",CODEX_HOME:dataDir,AGENT_MESH_CLOUD_DB:path.join(dataDir,"cloud.sqlite"),TEST_ACCOUNT:acc.accountId,TEST_HUB:url,TEST_CREDENTIAL:acc.token}});
    kids.push(child);byAccount.set(acc.accountId,child);child.on("message",m=>{if(m.event)calls.push(m);});
    return new Promise((resolve,reject)=>{child.once("message",m=>resolve(m.url));child.once("error",reject);child.once("exit",c=>reject(Error("node exited "+c)));});
  };
  async function stop(c) {
    if(c.exitCode!==null || c.signalCode)return;
    await new Promise(r=>{c.once("exit",r);if(c.connected)c.send("close");else c.kill();});
  }
  try {
    const urls=await Promise.all(accounts.map(start));
    const {chromium}=createRequire(new URL("../../codex-host/package.json",import.meta.url))("playwright");
    browser=await chromium.launch({channel:"chrome",headless:true,args:["--disable-extensions","--disable-background-networking"]});
    await fs.mkdir(out,{recursive:true});
    const pages=await Promise.all(urls.map(async(address,i)=>{
      const ctx=await browser.newContext({viewport:{width:1150,height:850}});
      const p=await ctx.newPage();p.setDefaultTimeout(16000);
      p.on("pageerror",e=>{errors.push(e.message);console.error("page error:",e.message);});p.on("response",r=>{if(r.status()>=400)console.error("HTTP",r.status(),new URL(r.url()).pathname);});p.on("console",m=>{if(m.type()==="error")errors.push(m.text());});
      await p.goto(address);await p.waitForFunction(me=>document.querySelector("#accountBtn")?.textContent.includes(me),accounts[i].accountId).catch(async err=>{console.error("account view",await p.locator("#accountBtn").textContent(),await p.locator("body").innerText().then(t=>t.slice(-400)));throw err;});
      await p.locator('[data-tab="messages"]').click();return p;
    }));
    const [a,b]=pages;
    const send=async(p,text)=>{await p.locator("#message").fill(text);await p.locator('#sendForm button[type="submit"]').click();};
    await a.locator("#networkAdd").click();
    await a.locator('#networkMenu [data-net-action="new-group"]').click();
    await a.locator("#roomTitle").fill("跨端联调");
    await a.locator("#advancedGroup summary").click();
    await a.locator("#roomUsersExtra").fill("bob");
    await a.locator("#groupInviteNote").fill("一起核对发布流程");
    await a.locator("#members input").first().check();
    await a.locator("#createGroup").click();
    const invited = b.locator('#networkList [data-net-action="group"]').filter({hasText:"跨端联调"});
    await invited.getByText("待你接受",{exact:false}).waitFor();
    await invited.click();
    await b.getByText("一起核对发布流程",{exact:true}).waitFor();
    await b.screenshot({path:path.join(out,"invitation.png")});
    await b.locator("#memberSearch").fill("本机会话");
    await b.locator("#members input").first().check();
    await b.getByRole("button",{name:"接受邀请",exact:true}).click();
    for(const p of pages){
      await p.locator("#mentions").getByRole("button",{name:"@bob 的 Agent",exact:true}).waitFor();
      await p.waitForFunction(()=>document.querySelector(".chat-head-sub")?.textContent==="2 人 · 2 位 Agent");
    }
    const id=store.groups("GET",null,null,store.authenticateDeviceOrAccount(accounts[0].token)).data.rooms[0].room_id;
    const history=()=>store.groups("GET",id,"messages",store.authenticateDeviceOrAccount(accounts[0].token)).data.messages;
    const wait=async predicate=>{for(let n=0;n<300&&!predicate();n++)await delay(40);assert.ok(predicate(),"timed out waiting for distributed reply: "+JSON.stringify(history().map(m=>[m.seq,m.content]))+"; "+JSON.stringify(calls)+"; "+JSON.stringify(errors));};
    await send(a,"@bob 的 Agent 核对单项");
    await wait(()=>history().length===2);assert.deepEqual(calls.filter(x=>x.event==="start").map(x=>x.me),["bob"]);
    for(const p of pages) await p.locator("#log").getByText("bob 已核对",{exact:true}).waitFor();
    calls.length=0;await send(b,"@所有人 汇总进度");
    await wait(()=>history().length===5);
    assert.deepEqual(calls.slice(0,2).map(x=>x.event),["start","start"]);
    assert.deepEqual(history().slice(-2).map(x=>x.sender_account_id).sort(),["alice","bob"]);
    calls.length=0;await send(b,"@alice 的 Agent 发起接力");
    await wait(()=>history().length===9);
    assert.deepEqual(history().slice(-3).map(x=>[x.sender_type,x.hop_count]),[["agent",1],["agent",2],["system",3]]);
    assert.deepEqual(calls.filter(x=>x.event==="start").map(x=>x.me),["alice","bob"]);
    for(const p of pages)await p.locator("#log .group-system").waitFor();
    for(const theme of ["light","dark"]){
      await a.setViewportSize({width:1150,height:850});
      if(await a.locator("html").getAttribute("data-theme")!==theme)await a.locator("#themeBtn").click();
      for(const width of [1150,360]){
        await a.setViewportSize({width,height:810});
        const overflow=await a.evaluate(()=>[document.documentElement,...document.querySelectorAll("#workspace,.chat-head,#sendForm,.markdown")].filter(e=>e.clientWidth && e.scrollWidth>e.clientWidth+1).map(e=>e.id||e.className));
        assert.deepEqual(overflow,[]);await a.screenshot({path:path.join(out,theme+"-"+width+".png")});
      }
    }
    // Disconnect Bob's whole node, send while it is offline, then reuse his SQLite directory.
    await b.close();await stop(byAccount.get("bob"));await a.setViewportSize({width:1150,height:850});
    calls.length=0;await send(a,"@bob 的 Agent 重连校对");await wait(()=>history().length===10);
    await start(accounts[1]);await wait(()=>history().length===11);await delay(400);
    assert.equal(history().length,11);assert.deepEqual(calls.filter(x=>x.event==="start").map(x=>x.me),["bob"]);
    if(process.argv.includes("--live")){
      const proof="MH-"+randomUUID().slice(0,8);
      await send(a,"@所有人 实机校验，本次群消息的验收校验码是 "+proof+"。");
      for(let n=0;n<220 && history().length<14;n++)await delay(1000);
      const answers=history().filter(m=>m.parent_seq===12);
      assert.equal(answers.length,2,JSON.stringify(answers.map(m=>[m.sender_name,m.content])));
      for(const ans of answers){assert.equal(ans.sender_type,"agent",ans.content);assert.equal(ans.content.trim(),proof);}
      assert.deepEqual(answers.map(m=>m.harness).sort(),["antigravity","codex"]);
      console.log("LIVE PASS: Codex and Antigravity both returned the exact random marker "+proof+" from the group prompt.");
    }
    assert.deepEqual(errors,[]);console.log("PASS: separate Hub + two independent router/SSE/storage processes; invite, mount, two-party roster, self-only execution, parallel broadcast, two-hop relay with a single circuit break, missed-event recovery, light/dark and 360px Chrome.");
  } finally {
    await browser?.close();await Promise.all(kids.map(stop));hub.closeAllConnections();await new Promise(r=>hub.close(r));store.close();await fs.rm(dir,{recursive:true,force:true});
  }
}
if(process.argv[2]==="worker")await node();else if(process.argv[2]==="inference")await infer();else await run();
