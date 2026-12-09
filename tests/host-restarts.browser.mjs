// Run from the SPA checkout with Chrome installed: node agent-mesh/tests/host-restarts.browser.mjs <screenshot-directory>
import assert from "node:assert/strict";
import {randomInt, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdir, mkdtemp, rm} from "node:fs/promises";
import {createRequire} from "node:module";
import os from "node:os";
import path from "node:path";
import {createAgentHub} from "../src/core/router.mjs";
import {createBridgeHttpServer} from "../src/transport/http.mjs";

const out = path.resolve(process.argv[2] || "screenshots");
const dir = await mkdtemp(path.join(os.tmpdir(), "mesh-restart-browser-"));
Object.assign(process.env, {CODEX_HOME:dir, AGENT_MESH_CLOUD_DB:path.join(dir,"cloud.sqlite"), LIGHTNING_HUB_TOKEN:"", LIGHTNING_HUB_URL:""});
const token = randomUUID(), now = new Date().toISOString();
const thread = {thread_id:"qa-session", title:"教研资料整理", label:"教研资料整理", harness:"antigravity", updated_at:now};
const body = "已将访谈摘要和课堂观察分开整理。";
const offline = {isAvailable:()=>false, getTurnStatus:()=>({turns:[]})};
const adapter = {
  name:"antigravity", harnessLabel:"Antigravity", workspaceReload:"restart_required",
  isAvailable:()=>true, listThreads:()=>({threads:[thread]}), getTurnStatus:()=>({turns:[]}),
  readThread:()=>({threads:[],messages:[{seq:1,role:"user",text:"整理这次教研的资料。",timestamp:now},{seq:2,role:"assistant",text:body,timestamp:now}]}),
  resolveThread:()=>thread,
  createThread:async ({cwd})=>({thread_id:thread.thread_id,status:"running",workspace_registration:{
    created:true,loaded:false,cwd,workspace_name:path.basename(cwd),reason:"桌面端尚未加载新工作区",
  }}),
};
const bridge = createAgentHub({stateDirectory:dir, codexHome:dir, brainDir:path.join(dir,"brain"),
  adapters:{codex:offline,antigravity:adapter,deepseek:offline,workbuddy:offline,doubao:offline}});
let count = 0, release, browser;
const server = createBridgeHttpServer({bridge, dataDir:dir, token, restartHost:async harness=>{
  count++;
  await new Promise(resolve=>{release=resolve;});
  return {harness,status:"restarted"};
}});
async function listen() {
  for (;;) {
    server.listen(randomInt(49152,65536),"127.0.0.1");
    try { await once(server,"listening"); return "http://127.0.0.1:"+server.address().port; }
    catch (err) { if(err.code!=="EADDRINUSE")throw err; }
  }
}
const problems = [];
try {
  const base = await listen();
  async function api(route, data) {
    const res = await fetch(base+route,{method:data?"POST":"GET",headers:{authorization:"Bearer "+token,"content-type":"application/json","x-mesh-view":"dashboard"},body:data&&JSON.stringify(data)});
    assert.ok(res.ok,route+" "+res.status);
    return res.json();
  }
  const {chromium} = createRequire(new URL("../../codex-host/package.json",import.meta.url))("playwright");
  browser=await chromium.launch({channel:"chrome",headless:true,args:["--disable-extensions","--disable-background-networking"]});
  await mkdir(out,{recursive:true});
  for(const width of [1280,360]){
    for (const theme of ["dark","light"]) {
      const title = width===360 ? "跨校教研工作区" : "教研组工作区";
      const cwd = path.join(dir,title);
      await mkdir(cwd,{recursive:true});
      const result = await api("/api/threads",{harness:"antigravity",cwd,title:"教研资料整理",message:"整理这次教研的资料。"});
      assert.equal(result.restart_recommended.workspace_name,title);
      const ctx=await browser.newContext({viewport:{width,height:width===360?780:800},colorScheme:theme});
      try {
        await ctx.addInitScript(value=>localStorage.setItem("mesh-harness.theme",JSON.stringify(value)),theme);
        const page=await ctx.newPage();
        page.setDefaultTimeout(12000);
        page.on("pageerror",e=>problems.push(e.message));
        page.on("console",m=>{if(m.type()==="error")problems.push(m.text());});
        page.on("response",r=>{if(r.status()>=400)problems.push(new URL(r.url()).pathname+" "+r.status());});
        await page.goto(base);
        const banner=page.locator("#hostRestartBanner"), restart=page.locator("#restartHost"), later=page.locator("#dismissHostRestart");
        await banner.waitFor();
        assert.equal(await page.locator("html").getAttribute("data-theme"),theme);
        assert.equal(await page.locator("#hostRestartMessage").innerText(), "Antigravity 新增了工作区「"+title+"」，重启后即可在桌面端显示");
        await page.locator('[data-tab="messages"]').click();
        await page.locator('[data-tab="external"]').click();
        await page.locator("#externalList").getByText(thread.title,{exact:true}).click();
        await page.locator("#log").getByText(body,{exact:true}).waitFor();
        await page.locator("#message").fill("下次讨论时继续。");
        const overflow=await page.evaluate(()=>{
          const els=[document.documentElement,...document.querySelectorAll("#hostRestartBanner, #hostRestartMessage, .host-restart-actions, #workspace")];
          return els.filter(el=>el.clientWidth>0 && (el.scrollWidth>el.clientWidth+1 || el.getBoundingClientRect().right>innerWidth+1)).map(el=>el.id||el.tagName);
        });
        assert.deepEqual(overflow,[]);
        await page.screenshot({path:path.join(out,"host-restart-"+theme+"-"+width+".png")});
        const before=count;
        if(theme==="light") {
          await Promise.all([page.waitForResponse(r=>r.url().endsWith("/dismiss") && r.status()===200),later.click()]);
          await banner.waitFor({state:"hidden"});
          assert.equal(count,before);
        } else {
          const sent=page.waitForRequest(r=>r.url().endsWith("/restart")&&r.method()==="POST");
          await restart.click();await sent;
          await page.waitForFunction(()=>document.querySelector("#restartHost").disabled&&document.querySelector("#dismissHostRestart").disabled);
          assert.equal(await restart.textContent(),"正在重启…");
          await restart.evaluate(b=>b.click());
          await page.locator("#message").fill("等待期间仍能输入。");
          assert.equal(count,before+1);
          const resume=release;release=null;resume();
          await banner.waitFor({state:"hidden"});
          await page.getByText("已发送 Antigravity 重启请求",{exact:true}).waitFor();
        }
        assert.deepEqual((await api("/api/host-restarts")).pending,[]);
        await page.reload();
        await page.locator("#externalList").getByText(thread.title,{exact:true}).waitFor();
        assert.ok(await banner.isHidden());
        console.log("PASS",theme,width,theme==="dark"?"restart":"dismiss");
      } finally { if(release){release();release=null;} await ctx.close(); }
    }
  }
  assert.deepEqual(problems,[]);
  console.log("No overflow or browser errors. Screenshots:",out);
} finally {
  if(release)release();
  await browser?.close();
  server.closeAllConnections();
  if(server.listening)await new Promise(resolve=>server.close(resolve));
  bridge.close();
  await rm(dir,{recursive:true,force:true});
}

