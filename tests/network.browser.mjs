// Run with Chrome and Playwright installed (the adjacent codex-host checkout also works).
// node tests/network.browser.mjs <screenshot-directory>
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fullAccessFixture, inspectFullAccess } from "./fixtures/full-access-browser.mjs";
import { networkFrontFixture, inspectNetworkFront } from "./fixtures/network-front-browser.mjs";
import path from "node:path";
import { createBridgeHttpServer } from "../src/transport/http.mjs";

const output = path.resolve(process.argv[2] || "screenshots");
let playwright;
try { playwright = createRequire(import.meta.url)("playwright"); }
catch { playwright = createRequire(new URL("../../codex-host/package.json", import.meta.url))("playwright"); }

const hub = "https://example.test";
const stamp = minutes => new Date(Date.now() - minutes * 60000).toISOString();
const thread = {harness:"codex", thread_id:"qa-local", title:"发布前检查", updated_at:stamp(12)};
const alternate = {harness:"deepseek",thread_id:"qa-review",title:"发行复核"};
const remote = {harness:"antigravity", thread_id:"qa-remote", title:"界面走查"};
const longThread = {harness:"antigravity", thread_id:"qa-platform", title:"AI Native Work Reporting Platform Design"};
const lookupThread = {harness:"codex", thread_id:"qa-lookup", title:"查找 A2A 测试对话"};
const channel = (id, peer, status, note, minutes, initiator = "alice", kind = "session") => ({
  channel_id:"ch_" + id, channel_kind:kind, status, note, channel_mode:"chat",
  peer_account_id:peer, initiator_id:initiator, peer_id:initiator === "alice" ? peer : "alice",
  my_threads_count:kind === "session" ? 1 : 0, peer_threads_count:kind === "session" ? 1 : 0,
  created_at:stamp(minutes + 60), updated_at:stamp(minutes),
});
const room = (room_id, title, scope, my_status, minutes) => ({
  room_id, title, scope, my_status, users:[{user_id:"alice", display_name:"alice"}], members:[],
  owner_account_id:"bob", invite_note:"请一起核对更新说明", invited_by:"bob",
  last_seq:0, updated_at:stamp(minutes), created_at:stamp(minutes + 60),
});
const human = (seq, sender_id, body, minutes) => ({
  seq, msg_id:"qa-" + seq, sender_type:"human", sender_id, body, state:"delivered", created_at:stamp(minutes),
});

function fixture(configured = true, auxiliary = false, modern = false, fullAccess = false) {
  let restartPending = configured;
  const channels = [
    channel("draft","bob","active","校对发布清单",23),
    {...channel("invite","bob","pending",auxiliary ? "  " : "新版本联调",18,"bob"),
      peer_threads_count:auxiliary ? 0 : 1},
    channel("archive","bob","closed","已交付的原型",500),
    channel("single","kevin","active","检查首次安装流程",12),
    channel("ended","luna","expired","上期访谈",1440),
    channel("out","zoe","pending","接口说明",36),
    channel("incoming","river","pending","请核对文档",37,"river"),
    channel("public",null,"pending","下次读书会",30),
    channel("bobchat","bob","active","",27,"alice","direct"),
    channel("kevinchat","kevin","active","",21,"alice","direct"),
  ];
  const rooms = [room("grp_local","发布工作组","local","active",36), room("grp_cloud","设计评审","cloud","pending",41)];
  const groupMessages = [
    {seq:1,sender_type:"human",sender_user_id:"alice",sender_name:"alice",content:"请核对今天的发布记录。",created_at:stamp(42)},
    {seq:2,sender_type:"agent",owner_user_id:"bob",sender_name:"审阅助手",harness:"codex",content:"发布记录和更新说明已经对齐。",created_at:stamp(40)}
  ];
  rooms[0].members = [{member_id:"reviewer",harness:"codex",thread_id:"qa-local",handle:"审阅助手",display_name:"审阅助手",status:"active",owner_user_id:"alice"}];
  rooms[0].last_seq=groupMessages.length;
  const bindings = new Map();
  const histories = {
    ch_bobchat:[human(1,"alice","今天一起把上线清单过一遍吧。",7),
      {...human(2,"alice","发布清单已经更新。",6),sender_type:"agent"},
      human(3,"bob","我已经整理好了，发你看一下。",4)],
    ch_kevinchat:[
      human(1,"alice","我在 [发布清单](https://example.test/release) 更新了 `setup` 的步骤。",59),
      human(2,"kevin","安装包已经准备好了。\n\n请打开 [安装说明](https://example.test/setup)，核对 `install` 命令。",50)
    ],
    ch_public:[{...human(1,"alice","待验证连接测试。",60),sender_type:"agent"}],
    ch_single:[
      human(1,"alice","@所有人 请看一下新的安装步骤。",55),
      {...human(2,"kevin","本机安装验收已通过。",51),sender_type:"agent"}
    ],
    ch_draft:[
      {...human(1,"bob","先对一下交付范围。",55),reply:"已核实这一版的交付项。",state:"agent_done",updated_at:stamp(54)},
      {...human(2,"alice","我把回归结果整理在发布清单里了。",51),sender_type:"agent",attachments:[{name:"检查清单.md",size:11,content_base64:Buffer.from("release-ok\n").toString("base64")}]},
      human(3,"alice","收到，我会按[发布清单](https://example.test/release)复核 `setup`。",49)
    ],
  };
  if (auxiliary) {
    channels.find(c=>c.channel_id==="ch_draft").channel_mode="cowork";
    channels.find(c=>c.channel_id==="ch_archive").channel_mode="handoff";
    channels.push({...channel("notes","bob","active","更新说明",33),channel_mode:"task"});
    histories.ch_notes=[human(1,"bob","我们单独在这里跟进更新说明。",33)];
    const reviewHistory=[
      "发布前先核对桌面端安装流程。","新目录里可以直接启动服务。",
      "我们再走一遍首次授权。","初次授权成功，重复授权不会创建第二条绑定。",
      "邀请码已重新生成，负责人能看到备注。","移动端的邀请按钮也已通过验收。",
      "下一项是频道里的文件下载。","下载的附件和原始文件大小一致。",
      "清单里的操作都需要留下回执。","已核对消息序号，重连后可以继续读取。",
      "状态回写的三个字段都通过了回归。",
      '请把本次核对的结果记在发布记录里。\n\n```json\n{\n  "delivery": "verified",\n  "attachments": "verified"\n}\n```',
      "记录已补好，可以安排下一项。","我接下来核对登录与账号切换。",
      "切号后联系人和连接都刷新了。","之前账号的聊天记录也不会串到这里。",
      "再检查一下连接归档。","恢复归档后还能回到原会话。",
      "交付时间定在今天下午。","验收记录已经发给测试组。",
      "发布清单已同步。","最后一项已经核对完毕。"
    ];
    reviewHistory.forEach((body,i)=>histories.ch_draft.push(human(i+4,i%2?"alice":"bob",body,48-i)));
  }
  const front = networkFrontFixture({modern,configured,channels,histories,thread,alternate,human,channel,fullAccess});
  const access = fullAccessFixture({enabled:fullAccess,stamp});
  const handle = async route => {
    const url = new URL(route.request().url());
    if (await access.handle(route,url) || await front.handle(route,url)) return;
    const parts = url.pathname.split("/").filter(Boolean);
    const send = data => route.fulfill({json:data});
    if (url.pathname === "/health") return send({service:"agent-mesh-hub",harnesses:[{online:true}],cloud_sse:configured ? {url:hub,account_id:"alice"} : {}});
    if (url.pathname === "/api/cloud-config") return send({configured,url:configured ? hub : null});
    if (url.pathname === "/api/cloud-account") return send({account_id:"alice"});
    if (url.pathname === "/api/host-restarts") return send({pending:restartPending ? [{
      harness:"codex", harness_label:"Codex", workspace_name:"release-notes",
      reason:"新工作区会话已就绪，重启 Codex 桌面端后即可在侧栏显示", created_at:stamp(1)
    }] : []});
    if (url.pathname === "/api/host-restarts/codex/dismiss" && route.request().method() === "POST") {
      restartPending = false;
      return send({pending:[],applied:true});
    }
    if (url.pathname === "/api/channels/events") return route.fulfill({status:204,body:""});
    if (url.pathname === "/api/threads") return send({threads:[thread,alternate],next_offset:null});
    if (url.pathname === "/api/turns") return send({turns:[]});
    if (parts[1] === "threads" && parts[3] === "messages") return send({messages:[
      {role:"user",text:"发布说明里还缺哪一步？",timestamp:stamp(20),message_number:1},
      {role:"assistant",text:"建议补上安装完成后的验证命令 `mesh-harness status`。",timestamp:stamp(19),message_number:2}
    ],next_before:null});
    if (url.pathname === "/api/pair/guests") return send({pairs:[{guest_id:"guest-test",hub_url:hub,mode:"chat",status:"active",note:"一次性校对",created_at:stamp(29)}]});
    if (parts[1] === "pair") return send(parts[3] === "messages" ? {messages:[]} : {pairs:[]});
    if (url.pathname === "/api/groups") return send({rooms:configured ? rooms : rooms.filter(r => r.scope === "local")});
    if (parts[1] === "groups") return send(parts[3] === "messages" ?
      {messages:groupMessages.filter(m=>m.seq>Number(url.searchParams.get("after") || 0))} : rooms.find(r => r.room_id === parts[2]));
    if (url.pathname === "/api/channels" && route.request().method()==="POST") {
      const {peer_account_id,note,channel_mode,threads}=route.request().postDataJSON();
      const row={...channel("new",peer_account_id,"pending",note,0),channel_mode,my_threads_count:threads.length};
      channels.push(row);
      bindings.set(row.channel_id,threads);
      return send(row);
    }
    if (url.pathname === "/api/channels") return send({channels});
    if (parts[1] === "channels" && parts[3] === "threads") {
      if (route.request().method() === "PUT") {
        bindings.set(parts[2], route.request().postDataJSON().threads);
        return send(channels.find(c => c.channel_id===parts[2]));
      }
      if (auxiliary && parts[2] === "ch_invite")
        return send({my_threads:[longThread],threads:[]});
      if (auxiliary && parts[2] === "ch_notes")
        return send({my_threads:[alternate],threads:[{harness:"workbuddy",thread_id:"qa-guide",title:"发布说明"}]});
      if (auxiliary && parts[2] === "ch_archive")
        return send({my_threads:[{harness:"doubao",thread_id:"qa-proto",title:"原型验证"}],
          threads:[{harness:"claude",thread_id:"qa-archive",title:"验收存档"}]});
      if (auxiliary && parts[2] === "ch_draft")
        return send({my_threads:bindings.get(parts[2]) || [thread],threads:[lookupThread]});
      return send({my_threads:bindings.get(parts[2]) || [thread],threads:[remote]});
    }
    if (url.pathname === "/api/send") {
      const {thread:id,message,attachments} = route.request().postDataJSON();
      const rows = histories[id];
      if (!rows) throw Error("Unknown channel for send");
      const posted = {...human(rows.length+1,"alice",message,0),attachments};
      rows.push(posted);
      return send(posted);
    }
    if (parts[1] === "channels" && parts[3] === "messages") return send({messages:(histories[parts[2]] || []).filter(m => m.seq > Number(url.searchParams.get("since") || 0))});
    if (parts[1] === "channels" && ["accept","revoke","reactivate"].includes(parts[3])) {
      const item = channels.find(c => c.channel_id === parts[2]);
      item.status = {accept:"active",revoke:"revoked",reactivate:"pending"}[parts[3]];
      item.updated_at = new Date().toISOString();
      return send(item);
    }
    throw Error("Unhandled fixture API " + url.pathname);
  };
  return {handle, front, access, append(id, fields) {
    const rows = histories[id];
    rows.push({...human(rows.length+1, "bob", "", 0), ...fields});
  }};
}

const tempHome = await mkdtemp(path.join(tmpdir(),"mesh-network-browser-"));
const service = createBridgeHttpServer({bridge:{},token:"isolated-fixture",dataDir:tempHome,superAgentConfigPath:path.join(tempHome,"super-agent.json")});
service.listen(0,"127.0.0.1");
await once(service,"listening");
const base = "http://127.0.0.1:" + service.address().port;
const browser = await playwright.chromium.launch({channel:"chrome",headless:true,args:["--disable-extensions","--disable-background-networking"]});
const problems = [];
let screenshots = 0;
const minima = new Map();

// Resolve modern CSS colors with Chrome itself, composite translucent layers, then calculate WCAG contrast.
async function checkText(locator, label) {
  await locator.waitFor({state:"visible"});
  const {ratio, theme} = await locator.evaluate(async el => {
    const row = el.closest(".net-row,.row-item") || el;
    await Promise.all(row.getAnimations({subtree:true}).filter(a=>a.constructor.name==="CSSTransition").map(a=>a.finished.catch(()=>{})));
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", {willReadFrequently:true});
    const rgba = css => {
      ctx.clearRect(0,0,1,1);
      ctx.fillStyle=css;
      ctx.fillRect(0,0,1,1);
      return [...ctx.getImageData(0,0,1,1).data].map(c=>c/255);
    };
    const over = (bottom,top) => bottom.map((c,i)=>c*(1-top[3])+top[i]*top[3]);
    const chain = [];
    for(let node=el;node;node=node.parentElement)chain.push(getComputedStyle(node).backgroundColor);
    const bg = chain.reverse().reduce((c,css)=>over(c,rgba(css)),[1,1,1]);
    const ink = rgba(getComputedStyle(el).color);
    ink[3] *= Number(getComputedStyle(el).opacity);
    const fg = over(bg,ink);
    const luminance = c => c.map(x=>x<=0.04045?x/12.92:((x+0.055)/1.055)**2.4)
      .reduce((sum,x,i)=>sum+x*[0.2126,0.7152,0.0722][i],0);
    const [lo,hi]=[luminance(bg),luminance(fg)].sort((a,b)=>a-b);
    return {ratio:(hi+0.05)/(lo+0.05), theme:document.documentElement.dataset.theme};
  });
  const key = theme + " " + label;
  minima.set(key,Math.min(minima.get(key) ?? Infinity,ratio));
  assert.ok(ratio>=4.5,label+" contrast "+ratio.toFixed(2)+":1");
}

async function checkRow(row) {
  await row.waitFor({state:"visible"});
  const edges = await row.evaluate(el => {
    const r=el.getBoundingClientRect(), side=el.closest(".sidebar").getBoundingClientRect();
    const pane=el.closest(".sidebar-body"), scrollBar=pane.offsetWidth-pane.clientWidth;
    return [Math.abs(r.left-side.left), Math.abs(side.right-r.right-scrollBar)];
  });
  assert.ok(edges.every(delta=>delta<=2),"selected row does not fill sidebar: "+edges);
  const selected=row.locator(".net-copy strong,.row-title").first();
  await checkText(selected,"selected title");
  for(const css of [".net-preview", ".net-trail time", ".row-sub"]) {
    const secondary=row.locator(css);
    if(await secondary.count())await checkText(secondary.first(),"selected metadata");
  }
}
async function inspect(theme, width, configured = true, auxiliary = false, modern = false, fullAccess = false) {
  const context = await browser.newContext({viewport:{width,height:width === 360 ? 800 : 850}, reducedMotion:"reduce",locale:"zh-CN"});
  if (configured) await context.addInitScript(url => {
    const key = "mesh-harness.permanent-peers.v1:" + JSON.stringify([url,"alice"]);
    if (!localStorage.getItem(key)) localStorage.setItem(key,JSON.stringify(["kevin"]));
  },hub);
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on("pageerror", e => problems.push(e.message));
  page.on("console", m => {if (m.type() === "error") problems.push(m.text());});
  page.on("response", r => {if (r.status() >= 400) problems.push(r.status() + " " + r.url());});
  const {handle,append,front,access} = fixture(configured,auxiliary,modern,fullAccess);
  await context.route("**/*", async route => {
    const u = new URL(route.request().url());
    if (u.origin !== base) {problems.push("Unexpected external request " + u.origin);return route.abort();}
    if (u.pathname === "/health" || u.pathname.startsWith("/api/")) {
      try { return await handle(route); }
      catch (e) {problems.push(e.message);return route.fulfill({status:500,json:{error:e.message}});}
    }
    return route.continue();
  });
  const tab = t => page.locator('.tab-bar [data-tab="' + t + '"]');
  const action = (a,id) => page.locator('[data-net-action="' + a + '"]' + (id ? '[data-net-id="' + id + '"]' : ""));
  const subtab = id => page.locator('#networkNav [data-net-id="' + id + '"]');
  const listAction = (a,id) => page.locator("#networkList").locator(action(a,id));
  const capture = async key => {
    await page.evaluate(() => document.fonts.ready);
    const overflow = await page.evaluate(() => [document.documentElement,...document.querySelectorAll(".sidebar,.sidebar-body,#workspace,.chat-head,.mesh-route,.route-header,.conn-head,.setup-nav,#sessionFloat,#peerConnections,.net-connection,.net-binding-pair,.net-mode-pill,.net-status-pill,.conn-subtitle,.net-float-panel,#networkNav,#sendForm,#networkMenu,#connectionSidebar,#connectionLog,#connectionMentions,#connectionSidebar form,.setup-page,.setup-body,#saDialog,#saForm,#saLog,#saPrivacyList,#friendRequestForm,#accessDialog,#remoteBanner,#remoteCreateDialog,.access-dialog button,.access-dialog form,.access-line,.access-panel,#hostPicker")]
      .filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.id || el.className || el.tagName,el.scrollWidth,el.clientWidth]));
    assert.deepEqual(overflow,[],theme+" "+width+" "+key+" overflow");
    const file = theme+"-"+width+"-"+key+".png";
    await page.screenshot({path:path.join(output,file),animations:"disabled"});
    screenshots++;
  };
  const workspace=page.locator("#workspace"), panel=page.locator("#connectionSidebar");
  const mainLog=page.locator("#log"), sideLog=page.locator("#connectionLog");
  const mainInput=page.locator("#message"), sideInput=page.locator("#connectionMessage");
  async function expectFiltered(host, log, humanText, agentTexts) {
    const button=host.locator("[data-agent-filter]");
    assert.equal(await button.getAttribute("aria-pressed"),"false");
    for(const content of agentTexts) await log.getByText(content,{exact:true}).waitFor();
    await button.click();
    assert.equal(await button.getAttribute("aria-pressed"),"true");
    const activeColor=await button.evaluate(el=>{
      const probe=document.createElement("span");
      probe.style.color="var(--selection)";
      el.appendChild(probe);
      const colorMatches=getComputedStyle(probe).color===getComputedStyle(el).backgroundColor;
      probe.remove();
      return colorMatches;
    });
    assert.ok(activeColor,"pressed filter must keep the Mesh selection color while hovered");
    await log.getByText(humanText,{exact:true}).waitFor();
    for(const content of agentTexts) assert.equal(await log.getByText(content,{exact:true}).count(),0,content+" should be hidden");
    return button;
  }
  async function checkCentered() {
    const box=await workspace.locator(".setup-body").boundingBox(), main=await workspace.boundingBox();
    assert.ok(box && main);
    assert.ok(box.width<=730,"setup width "+box.width);
    assert.ok(Math.abs((box.x+box.width/2)-(main.x+main.width/2))<12,"setup page is off center");
  }
  async function backToSidebar() {
    if (await panel.getAttribute("aria-modal") === "true") {
      await panel.locator("#connectionClose").click();
      await panel.waitFor({state:"hidden"});
    }
    if (await page.locator("#networkNav").isVisible()) return;
    const back = page.getByRole("button",{name:/返回列表|侧栏/}).filter({visible:true}).first();
    await back.click();
    await page.locator("#networkNav").waitFor();
  }
  const detailsList = panel.locator("#peerConnections");
  const detailChannel = id => detailsList.locator('[data-channel="' + id + '"]');
  const showDetails = () => workspace.getByRole("button",{name:"聊天与连接详情"}).click();
  const backToDetails = () => panel.locator("#connectionTabs [data-tab-details]").click();
  const widths = async () => {
    const [left, main, right] = await Promise.all([page.locator(".sidebar"),workspace,panel].map(el=>el.boundingBox()));
    return {left:left.width, main:main.width, right:right.width};
  };
  async function dragDivider(divider, dx) {
    const box=await divider.boundingBox();
    assert.ok(box && box.width>=6 && box.width<=10, "splitter has a usable but discreet hit target");
    const x=box.x+box.width/2, y=box.y+box.height/2;
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x+dx,y,{steps:8});
    await page.mouse.up();
    await page.evaluate(()=>new Promise(requestAnimationFrame));
  }
  async function verifyResizing() {
    const left=page.locator("#leftSplitter"), right=page.locator("#rightSplitter");
    if (width<1080) {
      assert.equal(await left.isVisible(),false);
      assert.equal(await right.isVisible(),false);
      assert.equal(await panel.getAttribute("aria-modal"),"true");
      assert.equal(await workspace.evaluate(el=>el.inert),true);
      return;
    }
    for(const divider of [left,right]) {
      assert.equal(await divider.getAttribute("role"),"separator");
      assert.equal(await divider.getAttribute("aria-orientation"),"vertical");
    }
    await left.waitFor();
    await right.waitFor();
    const defaults=await widths();
    await dragDivider(left,42);
    await dragDivider(right,-60);
    const adjusted=await widths();
    assert.ok(adjusted.left >= defaults.left+38 && adjusted.right >= defaults.right+56);
    assert.ok(adjusted.main>=340);
    await capture("splitters-adjusted");
    await page.reload();
    await listAction("person","bob").click();
    await detailsList.waitFor();
    const restored=await widths();
    for (const key of ["left","right"]) assert.ok(Math.abs(restored[key]-adjusted[key])<=1, key+" width must survive refresh");
    await left.focus();
    await page.keyboard.press("ArrowRight");
    assert.ok((await widths()).left>restored.left,"keyboard moves the left edge");
    await right.focus();
    await page.keyboard.press("ArrowLeft");
    assert.ok((await widths()).right>restored.right,"keyboard moves the right edge");
    await page.setViewportSize({width:1080,height:850});
    await page.waitForFunction(()=>document.querySelector("#workspace").getBoundingClientRect().width>=340);
    await dragDivider(right,-180);
    const clamped=await widths();
    assert.ok(clamped.main>=340 && clamped.right<=1080*.55+1 && clamped.right>=320);
    await dragDivider(left,220);
    const crowded=await widths();
    assert.ok(crowded.main>=340 && crowded.left<=420 && crowded.left>=220 && crowded.right>=320);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await page.setViewportSize({width,height:850});
    await left.dblclick();
    await right.dblclick();
    const reset=await widths();
    for (const key of ["left","right"]) assert.ok(Math.abs(reset[key]-defaults[key])<=1,key+" double-click returns to default");
  }

  async function checkConnectionSurface(host, layout) {
    // Measure the actual text nodes, including nested badge labels and button text.
    const nodes = host.locator("*:visible");
    const texts = await nodes.evaluateAll(elements => elements.flatMap((el,i) => {
      const hasText = [...el.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.data.trim());
      if (!hasText) return [];
      const role = el.closest(".net-mode-pill,.net-status-pill,.net-binding-host,.net-binding-name,button");
      return [[i,role?.dataset.action || role?.classList[1] || role?.classList[0] || "label"]];
    }));
    assert.ok(texts.length > 0, layout+" has readable labels");
    for (const [index,role] of texts) await checkText(nodes.nth(index),"connection "+layout+" "+role);
  }

  async function checkBindingRows(host, mine, theirs) {
    for (const [selector, text] of [[".net-binding-mine", mine], [".net-binding-theirs", theirs]]) {
      const row = host.locator(selector);
      await row.filter({hasText:text}).waitFor();
      const visibleText = (await host.textContent()).replace(/\s+/g, " ");
      assert.equal(visibleText.split(text).length - 1, 1, "binding displayed once: " + text);
      const fits = await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1);
      assert.ok(fits, "binding text fits its row: " + text);
      const harness = text.split(" · ")[0];
      const file = {Codex:"codex.svg",Antigravity:"antigravity.svg",DSH:"deepseek.svg",
        WorkBuddy:"workbuddy.svg","豆包":"doubao.png",Claude:"claude.svg"}[harness];
      const icon = row.locator("img.net-binding-icon");
      if (file) {
        assert.equal(await icon.getAttribute("src"),"/icons/"+file);
        assert.equal(await icon.getAttribute("alt"),"");
        assert.equal(await icon.evaluate(img=>img.classList.contains("codex-invert")),harness==="Codex");
        const size = await icon.evaluate(async img=>{
          await img.decode();
          const box = img.getBoundingClientRect();
          return [box.width,box.height];
        });
        assert.ok(size.every(n=>n>=15 && n<=16),file+" icon size "+size);
      } else {
        assert.equal(await icon.count(),0);
        await row.locator(".net-binding-empty").waitFor();
      }
    }
    const mineBox = await host.locator(".net-binding-mine").boundingBox();
    const theirBox = await host.locator(".net-binding-theirs").boundingBox();
    assert.ok(theirBox.y >= mineBox.y + mineBox.height - 1, "peer binding starts on its own row");
    assert.match(await host.locator(".net-binding-theirs").innerText(), /⇄/);
  }

  async function checkCardList(list) {
    const blank = list.locator('[data-channel="ch_invite"]');
    await checkBindingRows(blank, "Antigravity · " + longThread.title, "对方未绑定");
    await checkBindingRows(list.locator('[data-channel="ch_notes"]'),"DSH · 发行复核","WorkBuddy · 发布说明");
    assert.equal(await blank.locator(".net-channel-title").count(),0);
    const blankPeer = await blank.locator(".net-binding-theirs").boundingBox();
    const blankMeta = await blank.locator(".net-connection-meta").boundingBox();
    assert.ok(blankMeta.y >= blankPeer.y + blankPeer.height - 1, "status metadata sits on the bottom row");
    const named = list.locator('[data-channel="ch_draft"]');
    const title = named.getByRole("button", {name:"校对发布清单", exact:true});
    await title.waitFor();
    await checkBindingRows(named, "Codex · " + thread.title, "Codex · " + lookupThread.title);
    const titleBox = await title.boundingBox();
    const namedMine = await named.locator(".net-binding-mine").boundingBox();
    const namedPeer = await named.locator(".net-binding-theirs").boundingBox();
    const namedMeta = await named.locator(".net-connection-meta").boundingBox();
    assert.ok(namedMine.y >= titleBox.y + titleBox.height - 1, "note sits on the first row above bindings");
    assert.ok(namedMeta.y >= namedPeer.y + namedPeer.height - 1, "status metadata sits below bindings");
    const mode = await named.locator(".net-mode-pill").boundingBox();
    assert.ok(mode.x>=titleBox.x+titleBox.width-1 && mode.y<titleBox.y+titleBox.height,"named card mode aligned next to note");
    const managed = await list.getAttribute("id")==="peerConnections";
    if (managed) {
      await checkBindingRows(detailChannel("ch_archive"),"豆包 · 原型验证","Claude · 验收存档");
      const boxes = await list.locator(".net-connection").evaluateAll(cards=>cards.map(el=>el.getBoundingClientRect().toJSON()));
      for (let i=1; i<boxes.length; i++) assert.ok(boxes[i].top-boxes[i-1].bottom>=8,"separate managed cards");
    }
    const modes = await list.locator(".net-mode-pill").allTextContents();
    assert.deepEqual(modes,managed ? ["问答","协作","任务","交接"] : ["问答","协作","任务"]);
    assert.equal(await list.locator(".net-status-pill").count(),modes.length);
    await checkConnectionSurface(list,managed ? "cards" : "expanded");
  }

  async function verifyAuxiliary() {
    const route = (host, to) => host.locator('.route-header [data-route-to="' + to + '"]');
    const detailTab=panel.locator("#connectionTabs [data-tab-details]");
    const channelTab=id=>panel.locator('#connectionTabs [data-tab-channel="'+id+'"]');
    const closeTab=id=>panel.locator('#connectionTabs [data-tab-close="'+id+'"]');
    const split=workspace.locator("#toggleAux");
    const chip=panel.locator(".file-tray").getByText("校对草案.md",{exact:true});
    const draft="清单这边还要确认签字顺序。", notes="这里记录回滚条件。";
    const assertReading = async () => {
      const anchor=sideLog.getByText("状态回写的三个字段都通过了回归。",{exact:true});
      await anchor.waitFor();
      const logBox=await sideLog.boundingBox(), mark=await anchor.boundingBox();
      assert.ok(mark && mark.y+mark.height>logBox.y && mark.y<logBox.y+logBox.height,
        "reading position should stay on item 11");
    };
    const loaded=async () => {
      await sideLog.getByText("最后一项已经核对完毕。",{exact:true}).waitFor({state:"attached"});
    };
    const positionReading=async () => {
      await loaded();
      await sideLog.getByText("状态回写的三个字段都通过了回归。",{exact:true}).evaluate(el=>{
        const log=el.closest('[role="log"]');
        log.scrollTop += el.getBoundingClientRect().top - log.getBoundingClientRect().top - 45;
      });
      await assertReading();
    };
    await page.locator("#dismissHostRestart").click();
    await tab("messages").click();
    await listAction("chat","bob").click();
    await mainLog.getByText("我已经整理好了，发你看一下。",{exact:true}).waitFor();
    await workspace.locator(".mesh-route").getByText("bob",{exact:true}).waitFor();
    await route(workspace,"network").waitFor();
    await route(workspace,"connections").waitFor();
    assert.ok(!(await workspace.locator(".chat-head").innerText()).includes("直接连接"));
    await checkText(route(workspace,"connections"),"direct route activity");
    await capture("direct-route");
    await mainInput.fill("这条草稿留在主聊天。");
    const floating = workspace.locator("#sessionFloat");
    await floating.locator("summary").click();
    await checkCardList(floating.locator(".net-float-panel"));
    await capture("bindings-floating");
    await floating.locator("summary").click();
    await route(workspace,"connections").click();
    await detailsList.waitFor();
    await checkCardList(detailsList);
    if (width===1280) await page.setViewportSize({width,height:1040});
    await capture("bindings-details");
    if (width===1280) await page.setViewportSize({width,height:850});
    await detailChannel("ch_archive").scrollIntoViewIfNeeded();
    await capture("bindings-history");
    await detailsList.evaluate(el=>el.closest(".conn-profile-body").scrollTop=0);
    await detailChannel("ch_invite").locator('[data-action="open"]').press("Enter");
    const subtitle = panel.locator("#connectionPanelSubtitle");
    await checkBindingRows(subtitle, "Antigravity · " + longThread.title, "对方未绑定");
    const titles = await subtitle.evaluate(el => [el, ...el.querySelectorAll("[title]")].map(node => node.title));
    assert.ok(titles.some(title => title.includes(longThread.title)), "full binding title is available on hover");
    await checkConnectionSurface(panel.locator(".conn-head"),"header");
    await capture("bindings-header");
    await closeTab("ch_invite").click();
    await detailsList.waitFor();
    await detailChannel("ch_notes").getByRole("button",{name:"进入查看",exact:true}).click();
    await sideInput.fill(notes);
    await detailTab.click();
    await detailChannel("ch_draft").getByRole("button",{name:"进入查看",exact:true}).click();
    await panel.locator("#connectionFilter").click();
    await sideInput.fill(draft);
    await panel.locator("input[type=file]").setInputFiles({name:"校对草案.md",mimeType:"text/markdown",buffer:Buffer.from("check")});
    await chip.waitFor();
    await positionReading();
    assert.equal(await panel.locator("#connectionTabs [role=tab]").count(),3);
    const clipped = await panel.locator("#connectionTabs").evaluate(el => {
      const box=el.getBoundingClientRect();
      return [...el.querySelectorAll('[role="tab"],[data-tab-close]')].filter(button=>{
        const r=button.getBoundingClientRect();
        return r.left < box.left-1 || r.right > box.right+1;
      }).map(button=>button.title);
    });
    assert.deepEqual(clipped, [], "three short tabs should show complete names and close controls");
    await checkText(channelTab("ch_draft"),"current connection tab");
    await capture("aux-tabs");
    await channelTab("ch_draft").press("Home");
    await detailsList.waitFor();
    await detailTab.press("ArrowRight");
    assert.equal(await channelTab("ch_notes").getAttribute("aria-selected"),"true");
    assert.equal(await sideInput.inputValue(),notes);
    assert.equal(await chip.count(),0);
    await channelTab("ch_draft").click();
    await loaded();
    assert.equal(await sideInput.inputValue(),draft);
    await chip.waitFor();
    assert.equal(await panel.locator("#connectionFilter").getAttribute("aria-pressed"),"true");
    await assertReading();
    await panel.locator("#connectionClose").click();
    await panel.waitFor({state:"hidden"});
    await split.click();
    await loaded();
    assert.equal(await channelTab("ch_draft").getAttribute("aria-selected"),"true");
    await assertReading();
    const conversation=await sideInput.elementHandle();
    await panel.locator("#connectionFull").click();
    await page.waitForFunction(()=>document.querySelector("#connectionSidebar").dataset.presentation==="full");
    await panel.locator("#connectionSplit").waitFor();
    await route(panel,"network").waitFor();
    await route(panel,"peer").waitFor();
    assert.equal(await page.locator("#rightSplitter").isVisible(),false);
    assert.equal(await workspace.locator("#message").isVisible(),false);
    const fullBox=await panel.boundingBox();
    assert.ok(fullBox.width>=(width>=1080?width-422:width-1),"Full View fills available width: "+fullBox.width);
    assert.equal(await sideInput.evaluate((el,original)=>el===original,conversation),true);
    assert.equal(await sideInput.inputValue(),draft);
    await chip.waitFor();
    await assertReading();
    assert.equal(await panel.locator("#connectionFilter").getAttribute("aria-pressed"),"true");
    await checkText(route(panel,"peer"),"full view contact breadcrumb");
    await capture("full-route");
    await panel.locator("#connectionSplit").click();
    await page.waitForFunction(()=>document.querySelector("#connectionSidebar").dataset.presentation==="split");
    assert.equal(await sideInput.evaluate((el,original)=>el===original,conversation),true);
    assert.equal(await mainInput.inputValue(),"这条草稿留在主聊天。");
    await assertReading();
    await conversation.dispose();
    await panel.locator("#connectionFull").click();
    await panel.getByRole("button",{name:"更换会话",exact:true}).click();
    await workspace.locator("#channelForm").waitFor();
    await route(workspace,"network").waitFor();
    await route(workspace,"peer").waitFor();
    await route(workspace,"channel").waitFor();
    await capture("route-bind");
    await route(workspace,"channel").click();
    await panel.locator("#connectionSplit").waitFor();
    assert.equal(await sideInput.inputValue(),draft);
    await chip.waitFor();
    await route(panel,"peer").click();
    await mainInput.waitFor();
    assert.equal(await mainInput.inputValue(),"这条草稿留在主聊天。");
    await split.click();
    await channelTab("ch_notes").waitFor();
    await closeTab("ch_notes").click();
    assert.equal(await channelTab("ch_notes").count(),0);
    await channelTab("ch_draft").click();
    assert.equal(await sideInput.inputValue(),draft);
    await chip.waitFor();
    await panel.locator("#connectionNew").click();
    await workspace.locator("#channelForm").waitFor();
    assert.equal(await workspace.locator("#channelPeer").inputValue(),"bob");
    await route(workspace,"peer").click();
    await mainInput.waitFor();
    await route(workspace,"network").click();
    await listAction("chat","bob").waitFor();
  }

  try {
    await page.goto(base);
    await tab("external").waitFor();
    if (configured) await page.waitForFunction(() => document.querySelector("#accountBtn")?.textContent.includes("alice"));
    if ((await page.locator("html").getAttribute("data-theme")) !== theme) await page.locator("#themeBtn").click();
    assert.deepEqual(await page.locator(".tab-bar [data-tab]").evaluateAll(els => els.map(e=>e.dataset.tab)), ["external","messages"]);
    assert.equal(await page.locator("#networkNav").isVisible(),false);
    if (fullAccess) return await inspectFullAccess({page,access,tab,listAction,workspace,panel,backToSidebar,checkText,capture,width});
    assert.equal(await page.locator("#hostPicker").isVisible(),false);
    assert.equal(await page.locator("#remoteBanner").isVisible(),false);
    if (modern) return await inspectNetworkFront({page,front,configured,tab,subtab,listAction,workspace,panel,backToSidebar,checkText,capture,problems,theme,width});
    if (auxiliary) return await verifyAuxiliary();
    if (configured) {
      const banner=page.locator("#hostRestartBanner");
      await banner.getByText(/Codex.+release-notes/).waitFor();
      const restartMessage = page.locator("#hostRestartMessage");
      assert.match(await restartMessage.innerText(), /新工作区会话已就绪，重启 Codex 桌面端后即可在侧栏显示/);
      assert.ok(await restartMessage.evaluate(el => el.scrollHeight <= el.clientHeight + 1 &&
        el.scrollWidth <= el.clientWidth + 1), "restart reason is cropped");
      await checkText(restartMessage,"restart notice");
      await capture("codex-restart");
      await page.locator("#dismissHostRestart").click();
      await banner.waitFor({state:"hidden"});
      await page.locator("#externalList .row-item").first().click();
      await page.locator("#log .msg-agent-body").waitFor();
      if (width===360) await page.locator("#back").click();
      await checkRow(page.locator("#externalList .row-item.selected"));
      await capture("harness");
    }
    await tab("messages").click();
    await subtab("messages").waitFor();
    if (!configured) {
      await listAction("group","grp_local").waitFor();
      assert.equal(await listAction("chat","bob").count(),0);
      await capture("offline");return;
    }
    await listAction("chat","bob").waitFor();
    assert.equal(await listAction("chat","bob").count(),1);
    await listAction("group","grp_cloud").waitFor();
    await listAction("chat","bob").getByText(/我已经整理好了/).waitFor();
    await listAction("chat","kevin").getByText(/安装包已经准备好了/).waitFor();
    assert.match(await listAction("chat","zoe").textContent(),/等待对方接受/);
    assert.match(await listAction("chat","luna").textContent(),/已结束/);
    await capture("messages");
    await listAction("channel","ch_public").click();
    await panel.locator("#connectionTitle").getByText("下次读书会",{exact:true}).waitFor();
    await sideLog.getByText("待验证连接测试。",{exact:true}).waitFor();
    await panel.locator("[data-agent-filter]").click();
    await sideLog.getByText(/已隐藏 1 条 Agent 发言/).waitFor();
    if (width===360) await page.keyboard.press("Escape");
    else await panel.locator("#connectionClose").click();
    await panel.waitFor({state:"hidden"});
    await backToSidebar();
    const search = page.locator("#search");
    await search.fill("kevin");
    await listAction("chat","bob").waitFor({state:"hidden"});
    await listAction("chat","kevin").waitFor();
    await search.fill("");
    await listAction("group","grp_local").click();
    await page.locator("#log .msg-agent-body").getByText("发布记录和更新说明已经对齐。",{exact:true}).waitFor();
    await checkText(page.locator("#log .msg-user-bubble p").first(),"group outgoing");
    await checkText(page.locator("#log .msg-agent-body p").first(),"group incoming");
    await capture("group");
    const groupFilter=await expectFiltered(workspace,mainLog,"请核对今天的发布记录。",["发布记录和更新说明已经对齐。"]);
    await capture("group-human-only");
    await groupFilter.click();
    await backToSidebar();
    await page.locator("#networkAdd").focus();
    await page.keyboard.press("ArrowDown");
    await page.locator("#networkMenu").waitFor();
    assert.equal(await page.locator("#networkMenu button:focus").count(),1);
    for (const name of ["发起群聊","添加联系人","新建 Agent 连接","生成一次性口令","加入连接"]) {
      await page.locator("#networkMenu").getByText(name,{exact:false}).waitFor();
    }
    await capture("menu");
    await page.keyboard.press("Escape");
    await page.locator("#networkMenu").waitFor({state:"hidden"});
    await listAction("chat","kevin").click();
    await page.locator("#sessionFloat").getByText("检查首次安装流程",{exact:false}).first().waitFor();
    await page.locator("#log").getByText("安装包已经准备好了。",{exact:true}).waitFor();
    for (const [who, bubble] of [["outgoing",".msg-user-bubble"],["incoming",".msg-agent-body"]]) {
      const box = page.locator("#log "+bubble).first();
      for (const selector of ["p","a","code"]) await checkText(box.locator(selector).first(),who+" "+selector);
    }
    await checkText(page.locator("#log .msg-meta").first(),"outgoing timestamp");
    await checkText(page.locator("#log .msg-agent-meta").first(),"incoming timestamp");
    if(width===1280)await checkRow(listAction("chat","kevin"));
    const compact = page.locator('#sessionFloat > .net-connection[data-layout="compact"]');
    await compact.waitFor();
    const compactCenters = await compact.locator(".net-channel-title,.net-status-pill,.net-actions button")
      .evaluateAll(nodes=>nodes.map(n=>{ const box=n.getBoundingClientRect(); return box.top+box.height/2; }));
    assert.ok(compactCenters.length>=3 && Math.max(...compactCenters)-Math.min(...compactCenters)<5,
      "single connection stays on one line: "+compactCenters);
    if (width===1280) assert.equal(await compact.locator("img.net-binding-icon:visible").count(),2);
    await checkConnectionSurface(compact,"compact");
    await capture("single");
    await page.locator("#sessionFloat").getByRole("button",{name:"进入查看",exact:true}).click();
    await panel.waitFor();
    await page.locator("#connectionMentions").getByRole("button",{name:"@所有人",exact:true}).waitFor();
    await checkText(sideLog.locator(".msg-user-bubble p").first(),"session outgoing");
    await checkText(sideLog.locator(".msg-agent-body p").first(),"session incoming");
    await checkBindingRows(panel.locator("#connectionPanelSubtitle"),"Codex · 发布前检查","Antigravity · 界面走查");
    await checkConnectionSurface(panel.locator(".conn-head"),"active header");
    await capture("session");
    await page.locator("#connectionClose").click();
    await panel.waitFor({state:"hidden"});
    await backToSidebar();
    for (const [id,tone] of [["river","incoming"],["zoe","outgoing"],["luna","neutral"],["kevin",null]]) {
      await listAction("chat",id).click();
      if (tone==="outgoing") {
        const outgoing = page.locator('#sessionFloat > .net-connection[data-tone="outgoing"]');
        await outgoing.locator(".net-status-pill").waitFor();
        await checkConnectionSurface(outgoing,"outgoing");
        await capture("bindings-outgoing");
      }
      await backToSidebar();
      const selected=listAction("chat",id);
      assert.equal(await selected.getAttribute("aria-current"),"true");
      if (tone) await checkText(selected.locator(".tone-"+tone),"selected "+tone);
      else assert.match(await selected.locator(".net-preview").textContent(),/安装包已经准备好了/);
      await checkRow(selected);
    }
    await capture("messages-selected");
    await listAction("chat","bob").click();
    const floating = page.locator("#sessionFloat");
    await floating.locator("summary").waitFor();
    await floating.locator("summary").click();
    await floating.getByText("新版本联调",{exact:false}).first().waitFor();
    await floating.locator('[data-action="accept"]').waitFor();
    await page.locator("#log").getByText("我已经整理好了，发你看一下。",{exact:true}).waitFor();
    await capture("multiple");
    const mainFilter=await expectFiltered(workspace,mainLog,"我已经整理好了，发你看一下。",["发布清单已经更新。"]);
    await mainFilter.click();
    await mainInput.fill("这条草稿留在直连框");
    await floating.locator('[data-channel="ch_draft"] [data-action="open"]').click();
    await panel.waitFor();
    const hiddenSources=["已核实这一版的交付项。","我把回归结果整理在发布清单里了。"];
    await sideLog.getByText(hiddenSources[1],{exact:true}).waitFor();
    assert.equal(await mainInput.inputValue(),"这条草稿留在直连框");
    const mainBox=await workspace.boundingBox(),sideBox=await panel.boundingBox();
    if(width>=1080){
      const left=await page.locator(".sidebar").boundingBox();
      assert.ok(left.x+left.width <= mainBox.x+1 && mainBox.x+mainBox.width<=sideBox.x+1);
      assert.ok(sideBox.width>=379 && sideBox.width<=421,"right sidebar should be 380–420px");
    } else {
      assert.ok(mainBox.width>=width-1 && sideBox.x<mainBox.x+mainBox.width);
    }
    const outgoing = sideLog.locator(".msg-user-bubble");
    await checkText(outgoing.locator("a").first(), "session outgoing link");
    await checkText(outgoing.locator("code").first(), "session outgoing inline code");
    await checkText(outgoing.locator(".file-chip > span").first(), "outgoing attachment filename");
    await checkText(outgoing.locator(".file-chip small").first(), "outgoing attachment size");
    if (width >= 1080) {
      const sendButton = workspace.locator(".composer-send");
      assert.ok(await sendButton.isEnabled(), "draft enables the send button");
      await checkText(sendButton, "active send icon");
    }
    await capture("connection-mixed");
    const download=page.waitForEvent("download");
    await sideLog.locator("[data-file-index]").filter({hasText:"检查清单.md"}).click();
    const file=await download;
    assert.equal(file.suggestedFilename(),"检查清单.md");
    assert.equal(await readFile(await file.path(),"utf8"),"release-ok\n");
    const sideFilter=await expectFiltered(panel,sideLog,"先对一下交付范围。",hiddenSources);
    await capture("connection-human-only");
    const hiddenText="自动复核已结束。";
    append("ch_draft",{sender_type:"agent",body:hiddenText});
    append("ch_draft",{body:"我已经收到了新的结果。"});
    await sideLog.getByText("我已经收到了新的结果。",{exact:true}).waitFor({timeout:12000});
    assert.equal(await sideLog.getByText(hiddenText,{exact:true}).count(),0);
    assert.match(await sideFilter.innerText(),/3/);
    await sideFilter.click();
    await sideLog.getByText(hiddenText,{exact:true}).waitFor();
    await panel.getByRole("button",{name:"@所有人",exact:true}).click();
    assert.match(await sideInput.inputValue(),/@所有人/);
    await panel.locator("input[type=file]").setInputFiles({name:"复核.txt",mimeType:"text/plain",buffer:Buffer.from("checked")});
    await panel.locator(".file-tray").getByText("复核.txt").waitFor();
    await sideInput.fill("右侧只发送到会话连接");
    const posted=page.waitForRequest(req=>req.method()==="POST" && new URL(req.url()).pathname==="/api/send");
    await sideInput.press("Enter");
    const payload=(await posted).postDataJSON();
    assert.equal(payload.thread,"ch_draft");
    assert.equal(payload.attachments[0].name,"复核.txt");
    await sideLog.getByText("右侧只发送到会话连接",{exact:true}).waitFor();
    assert.equal(await mainInput.inputValue(),"这条草稿留在直连框");
    assert.equal(await mainLog.getByText("右侧只发送到会话连接",{exact:true}).count(),0);
    if(width===1280){
      const directSend=page.waitForRequest(req=>req.method()==="POST" && new URL(req.url()).pathname==="/api/send");
      await mainInput.press("Enter");
      assert.equal((await directSend).postDataJSON().thread,"ch_bobchat");
      await mainLog.getByText("这条草稿留在直连框",{exact:true}).waitFor();
      assert.equal(await sideLog.getByText("这条草稿留在直连框",{exact:true}).count(),0);
    }
    await panel.getByRole("button",{name:"更换会话",exact:true}).click();
    await workspace.locator("#channelForm").waitFor();
    await checkCentered();
    await capture("bind-centered");
    await page.locator("#channelPicker input").fill(alternate.title);
    await page.locator("#channelPicker [data-index]").filter({hasText:alternate.title}).click();
    const saved=page.waitForRequest(req=>req.method()==="PUT" && new URL(req.url()).pathname==="/api/channels/ch_draft/threads");
    await page.locator("#saveChannel").click();
    assert.equal((await saved).postDataJSON().threads[0].thread_id,alternate.thread_id);
    await panel.waitFor();
    await panel.getByText(new RegExp(alternate.title)).first().waitFor();
    await sideInput.fill("会话连接的未发草稿");
    await panel.locator("#connectionClose").click();
    await panel.waitFor({state:"hidden"});
    await mainLog.getByText("我已经整理好了，发你看一下。",{exact:true}).waitFor();
    if(width===360) assert.equal(await mainInput.inputValue(),"这条草稿留在直连框");
    await capture("connection-closed");
    if (!(await floating.locator("details").evaluate(el=>el.open))) await floating.locator("summary").click();
    await floating.locator('[data-channel="ch_draft"] [data-action="open"]').click();
    assert.equal(await sideInput.inputValue(),"会话连接的未发草稿");
    if(width===360) {
      assert.equal(await panel.getAttribute("aria-modal"),"true");
      assert.equal(await workspace.evaluate(el=>el.inert),true);
      await page.keyboard.press("Escape");
      await panel.waitFor({state:"hidden"});
      assert.equal(await workspace.evaluate(el=>el.inert),false);
    }
    if (width===1280) {
      await panel.waitFor();
      await listAction("group","grp_local").click();
      await panel.waitFor({state:"hidden"});
      await workspace.locator("#groupSettings").waitFor();
      await listAction("chat","bob").click();
    }
    await showDetails();
    await detailsList.waitFor();
    assert.equal(await panel.getAttribute("data-mode"),"details");
    assert.deepEqual(await detailsList.locator("[data-channel]").evaluateAll(nodes=>nodes.map(el=>el.dataset.channel)),["ch_invite","ch_draft","ch_archive"]);
    await detailChannel("ch_archive").getByRole("button",{name:"归档",exact:true}).waitFor();
    assert.equal(await workspace.locator("#peerConnections").count(),0);
    await mainLog.getByText("我已经整理好了，发你看一下。",{exact:true}).waitFor({state:"attached"});
    await capture("details");
    await panel.getByRole("button",{name:"设为长期",exact:true}).click();
    await panel.getByRole("button",{name:"取消长期",exact:true}).click();
    await panel.getByRole("button",{name:"设为长期",exact:true}).waitFor();
    await panel.getByRole("button",{name:"发消息",exact:true}).click();
    await panel.waitFor({state:"hidden"});
    await mainInput.waitFor();
    assert.equal(await mainInput.evaluate(el=>el===document.activeElement),true);
    await showDetails();
    await detailChannel("ch_draft").getByRole("button",{name:"进入查看",exact:true}).click();
    await sideLog.getByText("先对一下交付范围。",{exact:true}).waitFor();
    assert.equal(await panel.getAttribute("data-mode"),"chat");
    assert.equal(await sideInput.inputValue(),"会话连接的未发草稿");
    await capture("details-to-chat");
    await backToDetails();
    await detailsList.waitFor();
    assert.equal(await sideInput.count(),0);
    await panel.locator("#detailNewChannel").click();
    await workspace.locator("#channelForm").waitFor();
    assert.equal(await workspace.locator("#channelPeer").inputValue(),"bob");
    await checkCentered();
    await capture("new-connection-centered");
    if (width<1080) assert.equal(await workspace.evaluate(el=>el.inert),false);
    await workspace.locator("#collaborationNote").fill("新联调窗口");
    const created=page.waitForRequest(req=>req.method()==="POST" && new URL(req.url()).pathname==="/api/channels");
    await workspace.locator("#saveChannel").click();
    assert.equal((await created).postDataJSON().peer_account_id,"bob");
    await mainLog.getByText("我已经整理好了，发你看一下。",{exact:true}).waitFor({state:"attached"});
    await detailChannel("ch_new").getByText("新联调窗口",{exact:true}).waitFor();
    await panel.locator("#connectionClose").click();
    await backToSidebar();
    await listAction("chat","luna").click();
    assert.equal(await page.locator("#sessionFloat").isVisible(),false);
    assert.equal(await page.locator("#message").isDisabled(),true);
    await backToSidebar();
    await subtab("contacts").click();
    await listAction("person","bob").waitFor();
    await listAction("pending").waitFor();
    await capture("directory");
    await listAction("pending").click();
    await page.locator("#workspace").getByText("新版本联调",{exact:false}).first().waitFor();
    await capture("invitations");
    await workspace.locator('[data-invite-id="ch_invite"] [data-action="view"]').click();
    await panel.getByRole("button",{name:"接受邀请",exact:true}).waitFor();
    await panel.getByRole("button",{name:"拒绝",exact:true}).waitFor();
    await capture("connection-pending");
    await panel.locator("#connectionClose").click();
    await page.reload();
    await listAction("person","bob").waitFor();
    await listAction("person","bob").click();
    await detailsList.waitFor();
    await mainLog.getByText("我已经整理好了，发你看一下。",{exact:true}).waitFor({state:"attached"});
    await verifyResizing();
    if (width===360) await backToSidebar();
    await checkRow(listAction("person","bob"));
    await capture("directory-selected");
    if(width===360)await listAction("person","bob").click();
    const archived = detailChannel("ch_archive");
    await archived.getByRole("button",{name:"归档",exact:true}).click();
    await archived.waitFor({state:"detached"});
    await backToSidebar();
    await page.locator("#settingsBtn").click();
    const restore = page.locator('[data-restore="ch_archive"]');
    await restore.waitFor();
    await capture("archive-settings");
    await restore.click();
    await panel.waitFor();
    await panel.locator("#connectionClose").click();
    await page.locator("#sessionFloat summary").click();
    const pending = page.locator('#sessionFloat [data-channel="ch_invite"]');
    const choice = theme === "dark" ? "accept" : "revoke";
    const change = page.waitForRequest(req => req.method() === "POST" &&
      new URL(req.url()).pathname === "/api/channels/ch_invite/" + choice);
    await pending.locator('[data-action="' + choice + '"]').click();
    await change;
    if (choice === "accept") await pending.getByText("正在连接",{exact:true}).waitFor();
    else await pending.waitFor({state:"detached"});
    await page.locator("#peerDetails").click();
    await archived.getByRole("button",{name:"归档",exact:true}).waitFor();
    const changed = page.locator('#peerConnections [data-channel="ch_invite"]');
    await changed.getByText(choice === "accept" ? "正在连接" : "已结束",{exact:true}).waitFor();
  } catch (e) {
    const file = theme+"-"+width+"-debug.png";
    await page.screenshot({path:path.join(output,file)});
    console.error(theme,width,(await page.locator("body").innerText()).slice(0,1500),problems);
    throw e;
  } finally { await context.close(); }
}

try {
  await mkdir(output,{recursive:true});
  for (const width of [1280,360]) for (const theme of ["dark","light"]) {
    if (process.argv.includes("--cards-only")) {
      await inspect(theme,width,true,true);
      continue;
    }
    if (!process.argv.includes("--front-only")) await inspect(theme,width,true,false,true,true);
    if (process.argv.includes("--access-only")) continue;
    await inspect(theme,width,true,false,true);
    if (!process.argv.includes("--front-only")) {
      await inspect(theme,width,true,true);
      await inspect(theme,width);
    }
  }
  if (!process.argv.includes("--access-only") && !process.argv.includes("--cards-only")) {
    await inspect("dark",1280,false,false,true);
    if (!process.argv.includes("--front-only")) await inspect("dark",1280,false);
  }
  assert.deepEqual(problems,[]);
  console.log("Minimum rendered text contrast by role: "+JSON.stringify(Object.fromEntries([...minima].map(([k,v])=>[k,Number(v.toFixed(2))]))));
  console.log("PASS: " + screenshots + " isolated Chrome captures, dark/light, 1280px/360px, no browser errors or overflow. Output: " + output);
} finally {
  await browser.close();
  service.closeAllConnections();
  await new Promise(resolve => service.close(resolve));
  await rm(tempHome,{recursive:true,force:true});
}
