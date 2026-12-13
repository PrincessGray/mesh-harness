import assert from "node:assert/strict";

// All authorization and host actions stay in this isolated browser context.
export function fullAccessFixture({enabled,stamp}) {
  const grants = {supported:enabled,granted_to:[],granted_by:[]};
  const history = new Map(), calls = [];
  const stream = Promise.withResolvers();
  const access = {peer_account_id:"bob",online:true,expires_at:null,created_at:stamp(0),updated_at:stamp(0)};
  if (enabled) grants.granted_by.push(access);
  const titles = {
    codex:"登录接口联调", antigravity:"工作区交付清单", deepseek:"测试用例复核",
    workbuddy:"产品需求评审", doubao:"用户调研记录",
  };
  const threads = Object.entries(titles).map(([harness,title],index) => ({
    host:"bob",channel:"host:bob",remote:true,harness,title,thread_id:"host-qa-"+harness,updated_at:stamp(index*8+3)
  }));
  const user = (text,message_number) => ({role:"user",text,message_number,timestamp:stamp(5)});
  const agent = (text,message_number) => ({role:"assistant",text,message_number,timestamp:stamp(2)});
  history.set(threads[0].thread_id,[user("登录验收还缺哪一步？",1),agent("请补测登录过期后的恢复流程。",2)]);

  async function handle(route,url) {
    const method=route.request().method(), p=url.pathname;
    const send=async data=>{await route.fulfill({json:data});return true;};
    if (p==="/api/full-access" && method==="GET") return send(grants);
    if (!enabled) return false;
    if (p==="/api/channels/events") {
      stream.resolve(route);
      return true;
    }
    if (p!=="/api/full-access/bob" && !p.startsWith("/api/remote/")) return false;
    const body=method==="POST" ? route.request().postDataJSON() : null;
    calls.push({p,method,body,query:url.search});
    if (p==="/api/full-access/bob") {
      if (method==="POST") {
        const grant={...access,local_enabled:true,expires_at:body.ttl_sec===null?null:stamp(-body.ttl_sec/60)};
        grants.granted_to=[grant];
        return send(grant);
      }
      assert.equal(method,"DELETE");
      if (url.searchParams.get("direction")==="received") grants.granted_by=[];
      else grants.granted_to=[];
      return send({ok:true});
    }
    assert.ok(grants.granted_by.length,"no host calls after revocation");
    const root="/api/remote/bob";
    if (p===root+"/threads" && method==="GET") {
      const harness=url.searchParams.get("harness"), query=url.searchParams.get("query");
      const rows=threads.filter(t=>(!harness || t.harness===harness) && (!query || t.title.includes(query)));
      return send({threads:rows,total:rows.length,next_offset:null});
    }
    if (p===root+"/threads" && method==="POST") {
      const row={host:"bob",channel:"host:bob",remote:true,harness:body.harness,thread_id:"host-qa-fresh",
        title:body.title || "新建远程任务",updated_at:stamp(0)};
      threads.unshift(row);
      history.set(row.thread_id,[user(body.message,1),agent("已开始整理接口测试清单。",2)]);
      const {thread_id,title,harness}=row;
      return send({thread_id,title,harness,status:"created"});
    }
    if (p.startsWith(root+"/threads/") && p.endsWith("/messages")) {
      const row=threads.find(t=>t.thread_id===decodeURIComponent(p.split("/")[5]));
      assert.ok(row,"unknown remote thread");
      assert.equal(url.searchParams.get("harness"),row.harness);
      const {thread_id,title,harness}=row;
      return send({thread_id,title,harness,messages:history.get(thread_id)||[],next_before:null});
    }
    if (p===root+"/send") {
      const rows=history.get(body.thread);
      assert.ok(rows);
      rows.push(user(body.message,rows.length+1),agent("已补充登录过期用例。",rows.length+2));
      return send({turn_id:"turn-qa-bob",thread_id:body.thread,harness:body.harness,status:"completed",reply:rows.at(-1).text});
    }
    if (p===root+"/turns/turn-qa-bob") return send({turn_id:"turn-qa-bob",harness:"codex",
      thread_id:"host-qa-codex",status:"completed",reply:"已补充登录过期用例。"});
    throw Error("unexpected remote operation "+method+" "+p);
  }
  return {handle,calls,grants,async revoke() {
    grants.granted_by=[];
    await (await stream.promise).fulfill({status:200,contentType:"text/event-stream",body:"event: full_access\ndata: {}\n\n"});
  }};
}

export async function inspectFullAccess({page,access,tab,listAction,workspace,panel,backToSidebar,checkText,capture,width}) {
  const action=(root,name)=>root.locator('[data-access-action="'+name+'"][data-peer="bob"]');
  const screen=name=>capture("access-"+name);
  const controls=async (node,label) => {
    const text=node.locator("button:visible, label:visible, span:visible, strong:visible, p:visible, small:visible, li:visible, h2:visible, h3:visible, bdi:visible, div:visible, b:visible, select:visible, input[type=text]:visible, textarea:visible");
    for (const el of await text.all()) {
      if (!await el.isVisible()) continue;
      const ownText=await el.evaluate(n=>[...n.childNodes].some(c=>c.nodeType===Node.TEXT_NODE && c.textContent.trim()) ||
        ["INPUT","SELECT","TEXTAREA"].includes(n.tagName));
      if (ownText) await checkText(el,label+" "+await el.evaluate(n=>n.className || n.id || n.tagName));
    }
  };
  const confirm=page.locator("#accessConfirm"), risk=page.locator("#accessRisk");
  const peer=page.locator("#accessPeer"), dialog=page.locator("#accessDialog");
  const hostPicker=page.locator("#hostPicker"), host=hostPicker.locator('[data-host="bob"]');
  const banner=page.locator("#remoteBanner"), settings=page.locator("#saDialog");
  const log=page.locator("#log"), input=page.locator("#message");
  page.on("dialog",async dialog=>{assert.equal(dialog.type(),"confirm");await dialog.accept();});
  await page.locator("#dismissHostRestart").click();
  await host.waitFor();
  await tab("messages").click();
  await listAction("chat","luna").click();
  await workspace.locator("#peerDetails").click();
  await panel.getByText(/加为好友后可按需开放完全权限/).waitFor();
  assert.equal(await panel.locator('[data-access-action="grant"]').count(),0);
  await checkText(panel.getByText(/加为好友后可按需开放完全权限/),"temporary access hint");
  await panel.locator("#connectionClose").click();
  await backToSidebar();
  await listAction("chat","bob").click();
  await workspace.locator("#peerDetails").click();
  const grant=action(panel,"grant");
  await grant.waitFor();
  await controls(panel.locator(".access-contact"),"contact initial");
  await grant.click();
  await dialog.waitFor();
  assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)),"opening dialog moves focus inside");
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  assert.ok(await grant.evaluate(el=>el===document.activeElement),"escape restores trigger focus");
  await grant.click();
  assert.equal(await confirm.isDisabled(),true);
  assert.equal(await page.locator("#accessTtl").inputValue(),"86400");
  assert.deepEqual(await page.locator("#accessTtl option").evaluateAll(options=>options.map(o=>o.value)),["3600","86400","604800","null"]);
  await controls(dialog,"risk");
  await screen("risk-locked");
  await peer.fill("bob");
  assert.equal(await confirm.isDisabled(),true);
  await risk.check();
  for (const typo of ["Bob","bob "," bob",""]) {
    await peer.fill(typo);
    assert.equal(await confirm.isDisabled(),true);
  }
  assert.equal(access.calls.length,0);
  if (width===360) await page.locator("#accessTtl").selectOption("null");
  await peer.fill("bob");
  assert.equal(await confirm.isEnabled(),true);
  await controls(dialog,"risk-ready");
  await screen("risk-ready");
  await confirm.click();
  await dialog.waitFor({state:"hidden"});
  assert.equal(access.calls.length,1);
  assert.deepEqual(access.calls[0],{method:"POST",p:"/api/full-access/bob",body:{confirm:true,ttl_sec:width===360 ? null : 86400},query:""});
  await action(panel,"revoke").waitFor();
  await panel.getByText("⚠ 已开放完全权限",{exact:true}).waitFor();
  await panel.locator(".access-expiry").filter({hasText:width===360 ? /长期有效/ : /到期/}).waitFor();
  await controls(panel.locator(".access-contact"),"contact active");
  await page.locator("#toast").waitFor({state:"hidden"});
  await screen("contact");
  await panel.locator("#connectionClose").click();
  await workspace.getByText("⚠ 已开放完全权限",{exact:true}).waitFor();
  await workspace.getByText("对方已开放完全权限",{exact:true}).waitFor();
  await action(workspace,"enter").waitFor();
  await action(workspace,"revoke").waitFor();
  await controls(workspace.locator(".access-direct"),"direct access");
  await screen("chat");
  await backToSidebar();
  await listAction("super-agent").click();
  // Host access remains revocable even when the local Super Agent is off.
  await page.locator("#saEnable").waitFor();
  await page.locator("#saSettings").click();
  for (const button of ["revoke","enter","decline"]) await action(settings,button).waitFor();
  await screen("settings-disabled");
  await settings.locator("[data-sa-close]").click();
  await settings.waitFor({state:"hidden"});
  await page.locator("#saEnable").click();
  await page.locator("#saSettings").click();
  await action(settings,"revoke").waitFor();
  for (const button of ["revoke","enter","decline"]) await action(settings,button).waitFor();
  await controls(settings.locator(".access-settings"),"settings access");
  await screen("settings");
  await action(settings,"revoke").click();
  await action(settings,"revoke").waitFor({state:"hidden"});
  assert.equal(access.grants.granted_to.length,0);
  assert.equal(access.grants.granted_by.length,1);
  assert.ok(access.calls.some(r=>r.method==="DELETE" && !r.query && r.p==="/api/full-access/bob"));
  await action(settings,"enter").click();
  await settings.waitFor({state:"hidden"});
  await banner.waitFor();
  await hostPicker.locator('[data-host=""]').click();
  await banner.waitFor({state:"hidden"});
  await page.locator("#externalList").getByText("发布前检查",{exact:true}).waitFor();
  await controls(hostPicker,"local picker");
  await host.click();
  await banner.waitFor();
  assert.equal(await host.getAttribute("aria-pressed"),"true");

  const rows=page.locator("#externalList .row-item");
  const row=page.locator("#externalList").getByText("登录接口联调",{exact:true});
  const showAll=()=>page.waitForFunction(()=>document.querySelectorAll("#externalList .row-item").length===5);
  await showAll();
  assert.deepEqual((await rows.locator(".row-title").allTextContents()).sort(),
    ["登录接口联调","工作区交付清单","测试用例复核","产品需求评审","用户调研记录"].sort());
  await controls(hostPicker,"picker");
  await controls(banner,"remote host");
  await checkText(page.locator("#newRemoteThread"),"create remote");
  await page.locator("#toast").waitFor({state:"hidden"});
  await screen("directory");
  await page.locator('#harnessFilters [data-h="deepseek"]').click();
  await page.waitForFunction(()=>document.querySelectorAll("#externalList .row-item").length===1);
  assert.equal(await rows.locator(".row-title").innerText(),"测试用例复核");
  await page.locator('#harnessFilters [data-h="all"]').click();
  await showAll();
  await page.locator("#searchBtn").click();
  await page.locator("#search").fill("联调");
  await page.waitForFunction(()=>document.querySelectorAll("#externalList .row-item").length===1);
  await page.locator("#search").press("Escape");
  await showAll();
  await row.click();
  const history="请补测登录过期后的恢复流程。";
  await log.getByText(history,{exact:true}).waitFor();
  assert.equal(await page.locator("#chooseFiles").isVisible(),false);
  assert.equal(await page.locator("#threadPair").isVisible(),false);
  const remoteHint=workspace.getByText(/仅支持文本/);
  await remoteHint.waitFor();
  await checkText(remoteHint,"remote chat text only");
  if (width===360) {
    const mobileBanner=workspace.locator(".remote-banner");
    await mobileBanner.getByText(/正在操作 bob 的主机/).waitFor();
    await controls(mobileBanner,"mobile remote chat");
  }
  await input.fill("请补上这个用例。");
  await input.press("Enter");
  await log.getByText("已补充登录过期用例。",{exact:true}).waitFor();
  const sent=access.calls.filter(r=>r.p==="/api/remote/bob/send");
  assert.equal(sent.length,1);
  assert.equal(sent[0].body.thread,"host-qa-codex");
  assert.equal(sent[0].body.message,"请补上这个用例。");
  assert.ok(!sent[0].body.attachments?.length && !sent[0].body.files?.length);
  await screen("remote-chat");
  if (width===360) await page.locator("#back").click();
  await page.locator("#newRemoteThread").click();
  const creation=page.locator("#remoteCreateDialog");
  await creation.waitFor();
  await page.locator("#remoteHarness").selectOption("codex");
  await page.locator("#remoteMessage").fill("整理一份登录接口测试清单。");
  await controls(creation,"create");
  await screen("new-thread");
  await page.locator("#remoteCreateSubmit").click();
  await log.getByText("已开始整理接口测试清单。",{exact:true}).waitFor();
  const created=access.calls.filter(r=>r.p==="/api/remote/bob/threads"&&r.method==="POST");
  assert.equal(created.length,1);
  assert.equal(created[0].body.harness,"codex");
  assert.equal(created[0].body.message,"整理一份登录接口测试清单。");
  await screen("created");
  const refreshed=page.waitForResponse(r=>new URL(r.url()).pathname==="/api/full-access");
  await access.revoke();
  await refreshed;
  await hostPicker.waitFor({state:"hidden"});
  await banner.waitFor({state:"hidden"});
  await page.locator("#externalList").getByText("发布前检查",{exact:true}).waitFor();
  const restored=page.getByText("对方已撤销完全权限，已返回本机",{exact:true});
  await restored.waitFor();
  await checkText(restored,"revocation toast");
  assert.equal(await log.getByText("已开始整理接口测试清单。",{exact:true}).count(),0);
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/host-qa-|整理一份登录接口测试清单|登录过期用例/);
  await screen("revoked");
}
