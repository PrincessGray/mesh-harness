// Run with Chrome and Playwright installed (the adjacent codex-host checkout also works).
// node tests/network.browser.mjs <screenshot-directory>
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createBridgeHttpServer } from "../src/transport/http.mjs";

const output = path.resolve(process.argv[2] || "screenshots");
let playwright;
try { playwright = createRequire(import.meta.url)("playwright"); }
catch { playwright = createRequire(new URL("../../codex-host/package.json", import.meta.url))("playwright"); }

const hub = "https://example.test";
const stamp = minutes => new Date(Date.now() - minutes * 60000).toISOString();
const thread = {harness:"codex", thread_id:"qa-local", title:"发布前检查", updated_at:stamp(12)};
const remote = {harness:"antigravity", thread_id:"qa-remote", title:"界面走查"};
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

function fixture(configured = true) {
  let restartPending = configured;
  const channels = [
    channel("draft","bob","active","校对发布清单",23),
    channel("invite","bob","pending","新版本联调",18,"bob"),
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
  rooms[0].last_seq=groupMessages.length;
  const histories = {
    ch_bobchat:[human(1,"alice","今天一起把上线清单过一遍吧。",7), human(2,"bob","我已经整理好了，发你看一下。",4)],
    ch_kevinchat:[
      human(1,"alice","我在 [发布清单](https://example.test/release) 更新了 `setup` 的步骤。",59),
      human(2,"kevin","安装包已经准备好了。\n\n请打开 [安装说明](https://example.test/setup)，核对 `install` 命令。",50)
    ],
    ch_single:[
      human(1,"alice","@所有人 请看一下新的安装步骤。",55),
      {...human(2,"kevin","本机安装验收已通过。",51),sender_type:"agent"}
    ],
    ch_draft:[human(1,"bob","先对一下交付范围。",55)],
  };
  return async route => {
    const url = new URL(route.request().url());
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
    if (url.pathname === "/api/threads") return send({threads:[thread],next_offset:null});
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
    if (url.pathname === "/api/channels") return send({channels});
    if (parts[1] === "channels" && parts[3] === "threads") return send({my_threads:[thread],threads:[remote]});
    if (parts[1] === "channels" && parts[3] === "messages") return send({messages:(histories[parts[2]] || []).filter(m => m.seq > Number(url.searchParams.get("since") || 0))});
    if (parts[1] === "channels" && ["accept","revoke","reactivate"].includes(parts[3])) {
      const item = channels.find(c => c.channel_id === parts[2]);
      item.status = {accept:"active",revoke:"revoked",reactivate:"pending"}[parts[3]];
      item.updated_at = new Date().toISOString();
      return send(item);
    }
    throw Error("Unhandled fixture API " + url.pathname);
  };
}

const service = createBridgeHttpServer({bridge:{},token:"isolated-fixture"});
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
  const ratio = await locator.evaluate(async el => {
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
    const fg = over(bg,rgba(getComputedStyle(el).color));
    const luminance = c => c.map(x=>x<=0.04045?x/12.92:((x+0.055)/1.055)**2.4)
      .reduce((sum,x,i)=>sum+x*[0.2126,0.7152,0.0722][i],0);
    const [lo,hi]=[luminance(bg),luminance(fg)].sort((a,b)=>a-b);
    return (hi+0.05)/(lo+0.05);
  });
  minima.set(label,Math.min(minima.get(label) ?? Infinity,ratio));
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
async function inspect(theme, width, configured = true) {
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
  const handle = fixture(configured);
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
    const overflow = await page.evaluate(() => [document.documentElement,...document.querySelectorAll(".sidebar,.sidebar-body,#workspace,.chat-head,#sessionFloat,#peerConnections,#networkNav,#sendForm,#networkMenu")]
      .filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.id || el.className || el.tagName,el.scrollWidth,el.clientWidth]));
    assert.deepEqual(overflow,[],theme+" "+width+" "+key+" overflow");
    const file = theme+"-"+width+"-"+key+".png";
    await page.screenshot({path:path.join(output,file),animations:"disabled"});
    screenshots++;
  };
  async function backToSidebar() {
    if (await page.locator("#networkNav").isVisible()) return;
    const back = page.getByRole("button",{name:/返回列表|侧栏/}).filter({visible:true}).first();
    await back.click();
    await page.locator("#networkNav").waitFor();
  }
  try {
    await page.goto(base);
    await tab("external").waitFor();
    if (configured) await page.waitForFunction(() => document.querySelector("#accountBtn")?.textContent.includes("alice"));
    if ((await page.locator("html").getAttribute("data-theme")) !== theme) await page.locator("#themeBtn").click();
    assert.deepEqual(await page.locator(".tab-bar [data-tab]").evaluateAll(els => els.map(e=>e.dataset.tab)), ["external","messages"]);
    assert.equal(await page.locator("#networkNav").isVisible(),false);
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
    assert.match(await listAction("chat","zoe").textContent(),/等待对方接受/);
    assert.match(await listAction("chat","luna").textContent(),/已结束/);
    await capture("messages");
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
    await capture("single");
    await page.locator("#sessionFloat").getByRole("button",{name:"进入查看",exact:true}).click();
    await page.locator("#returnPeer").waitFor();
    await page.locator("#mentions").getByRole("button",{name:"@所有人",exact:true}).waitFor();
    await checkText(page.locator("#log .msg-user-bubble p").first(),"session outgoing");
    await checkText(page.locator("#log .msg-agent-body p").first(),"session incoming");
    await capture("session");
    await page.locator("#returnPeer").click();
    await backToSidebar();
    for (const [id,tone] of [["river","incoming"],["zoe","outgoing"],["luna","neutral"],["kevin","active"]]) {
      await listAction("chat",id).click();
      await backToSidebar();
      const selected=listAction("chat",id);
      assert.equal(await selected.getAttribute("aria-current"),"true");
      await checkText(selected.locator(".tone-"+tone),"selected "+tone);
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
    await page.locator("#peerDetails").click();
    await page.locator("#peerConnections").waitFor();
    await page.locator('#peerConnections [data-action="archive"]').waitFor();
    await capture("details");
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
    await page.reload();
    await listAction("person","bob").waitFor();
    await listAction("person","bob").click();
    await page.locator("#peerConnections").waitFor();
    await backToSidebar();
    await checkRow(listAction("person","bob"));
    await capture("directory-selected");
    if(width===360)await listAction("person","bob").click();
    const archived = page.locator('#peerConnections [data-channel="ch_archive"]');
    await archived.getByRole("button",{name:"归档",exact:true}).click();
    await archived.waitFor({state:"detached"});
    await backToSidebar();
    await page.locator("#settingsBtn").click();
    const restore = page.locator('[data-restore="ch_archive"]');
    await restore.waitFor();
    await capture("archive-settings");
    await restore.click();
    await page.locator("#returnPeer").waitFor();
    await page.locator("#returnPeer").click();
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
  for (const width of [1280,360]) for (const theme of ["dark","light"]) await inspect(theme,width);
  await inspect("dark",1280,false);
  assert.deepEqual(problems,[]);
  console.log("Minimum rendered text contrast by role: "+JSON.stringify(Object.fromEntries([...minima].map(([k,v])=>[k,Number(v.toFixed(2))]))));
  console.log("PASS: " + screenshots + " Chrome captures; two themes, 1280px and 360px, local-only mode, session actions and navigation. Output: " + output);
} finally {
  await browser.close();
  service.closeAllConnections();
  await new Promise(resolve => service.close(resolve));
}
