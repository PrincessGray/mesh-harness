import assert from "node:assert/strict";

export function networkFrontFixture({modern,configured,thread,alternate,channels,histories,human,channel,fullAccess = false}) {
  const config = {
    enabled:false,harnessId:"codex",threadId:null,privateSessions:[],autoAcceptPeers:{},
    compressEpoch:0,lastInjectedLedgerVersion:0,
  };
  const history = new Map();
  const directory = {friends:[],incoming:[],outgoing:[],supported:modern && configured};
  const item = (peer,status,requester_id,note) => ({peer_account_id:peer,status,requester_id,note,
    created_at:new Date().toISOString(),updated_at:new Date().toISOString()});
  if (modern && configured) {
    directory.friends.push(item("bob","accepted","bob","联调联系人"),item("mina","accepted","mina",""));
    directory.incoming.push(item("iris","pending","iris","一起验证支付接口"));
    histories.ch_bobchat.push({...human(4,"bob","我已找到负责登录接口的工作会话。",2),
      sender_type:"agent",response_to:"qa-3",relay_hop:1},
      {...human(5,"bob","请稍后重新发起协作。",1),sender_type:"agent",state:"failed",response_to:"qa-other",response_failed:true});
    channels.push(channel("oldchat","luna","active","",120,"alice","direct"));
    histories.ch_oldchat=[human(1,"luna","上次的访谈记录还在这里。",120)];
  }
  const active = () => ({...config,bound:!!config.threadId,routing_count:2-config.privateSessions.length,
    capabilities:{full_access:fullAccess,direct_super_agent:modern&&configured,friends:modern&&configured,instant_direct:modern&&configured}});
  function createWindow() {
    config.threadId="qa-front-"+config.harnessId+"-"+config.compressEpoch;
    history.set(config.threadId,[]);
  }
  const calls = [];
  let stream;
  const streamReady=Promise.withResolvers();
  const handle = async (route,url) => {
    const method=route.request().method(), p=url.pathname;
    const send=async data=>{await route.fulfill({json:data});return true;};
    if (modern && configured && p==="/api/channels/events") {
      stream=route;streamReady.resolve();return true;
    }
    if (p==="/api/super-agent/config") {
      if(method==="POST"){
        const patch=route.request().postDataJSON();
        calls.push({p,method,patch});
        const wasEnabled=config.enabled;
        if(patch.harnessId && patch.harnessId!==config.harnessId)config.threadId=null;
        Object.assign(config,patch);
        if(config.enabled && !wasEnabled && !config.threadId)createWindow();
      }
      return send(active());
    }
    if (p==="/api/super-agent/send") {
      const {message}=route.request().postDataJSON();
      assert.equal(config.enabled,true);
      if(!config.threadId)createWindow();
      const rows=history.get(config.threadId);
      rows.push({role:"user",text:message,message_number:rows.length+1,timestamp:new Date().toISOString()});
      const reply="已找到登录接口的工作会话，可以向 bob 发起联调。";
      rows.push({role:"assistant",text:reply,message_number:rows.length+1,timestamp:new Date().toISOString()});
      return send({status:"completed",thread_id:config.threadId,reply});
    }
    if(p==="/api/super-agent/rollover"){
      calls.push({p,method});
      config.compressEpoch++;createWindow();return send(active());
    }
    if(p.startsWith("/api/threads/qa-front-") && p.endsWith("/messages"))
      return send({messages:history.get(decodeURIComponent(p.split("/")[3]))||[],next_before:null});
    if(p==="/api/threads" && modern && config.threadId) {
      const rows=[thread,alternate,{harness:config.harnessId,thread_id:config.threadId,title:"Mesh Harness · Super Agent"}];
      return send({threads:rows.filter(r=>!url.searchParams.get("harness") || r.harness===url.searchParams.get("harness")),next_offset:null});
    }
    if(p==="/api/friends")return send(directory);
    if(p.startsWith("/api/friends/")){
      const segments=p.split("/"),peer=segments[3]==="request"?route.request().postDataJSON().peer_account_id:decodeURIComponent(segments[3]);
      let row=[...directory.incoming,...directory.outgoing,...directory.friends].find(r=>r.peer_account_id===peer);
      const body=method==="POST"?route.request().postDataJSON()||{}:{};
      calls.push({p,method,body});
      if(p==="/api/friends/request"){
        row=item(peer,"pending","alice",body.note||"");
        directory.outgoing=directory.outgoing.filter(f=>f.peer_account_id!==peer).concat(row);
      }else if(segments[4]==="accept"){
        assert.ok(directory.incoming.some(r=>r.peer_account_id===peer),"can only accept a received friend request");
        directory.incoming=directory.incoming.filter(r=>r.peer_account_id!==peer);
        row={...row,status:"accepted"};
        directory.friends.push(row);
      }else if(segments[4]==="reject"||method==="DELETE"){
        for(const group of ["incoming","outgoing","friends"])directory[group]=directory[group].filter(r=>r.peer_account_id!==peer);
      }else throw Error("Unexpected friend operation "+method+" "+p);
      return send(row||{});
    }
    if(modern && p==="/api/channels" && method==="POST"){
      const body=route.request().postDataJSON();
      if(body.channel_kind==="direct"){
        calls.push({p,method,body});
        const peer=body.peer_account_id;
        assert.ok(directory.friends.some(r=>r.peer_account_id===peer)||channels.some(r=>r.peer_account_id===peer&&r.channel_kind==="session"&&r.status==="active"));
        const row=channel("instant_"+peer,peer,"active","",0,"alice","direct");
        channels.push(row);histories[row.channel_id]=[];return send(row);
      }
    }
    return false;
  };
  return {handle,config,directory,calls,async incomingBySse(peer) {
    directory.incoming.push(item(peer,"pending",peer,"来自实时通知的好友申请"));
    await streamReady.promise;
    const request=stream;stream=null;
    await request.fulfill({status:200,contentType:"text/event-stream",body:"event: friends\ndata: {}\n\n"});
  }};
}

export async function inspectNetworkFront({page,front,configured,tab,subtab,listAction,workspace,panel,backToSidebar,checkText,capture,problems}) {
  const net=page.locator("#networkList"), pinned=net.locator('[data-net-action="super-agent"]');
  const settings=page.locator("#saDialog"), log=page.locator("#log"), input=page.locator("#message");
  page.on("dialog",async dialog=>{assert.equal(dialog.type(),"confirm");await dialog.accept();});
  if(configured)await page.locator("#dismissHostRestart").click();
  await tab("messages").click();
  await pinned.waitFor();
  assert.equal(await net.locator("[data-net-action]").first().getAttribute("data-net-action"),"super-agent");
  const stage=key=>capture((configured?"2b-":"2b-offline-")+key);
  await stage("pinned");
  await pinned.click();
  const enable = page.locator("#saEnable");
  await enable.waitFor();
  await checkText(enable,"front enable");
  await stage("enable");
  await page.locator("#saHost").selectOption("codex");
  await enable.click();
  await page.locator("#saMessage").fill("帮我找 bob 联调登录接口");
  await page.locator("#saMessage").press("Enter");
  await page.locator("#saLog").getByText("已找到登录接口的工作会话，可以向 bob 发起联调。",{exact:true}).waitFor();
  await checkText(page.locator("#saLog").getByText("帮我找 bob 联调登录接口",{exact:true}),"front owner");
  await checkText(page.locator("#saLog").getByText("已找到登录接口的工作会话，可以向 bob 发起联调。",{exact:true}),"front answer");
  await stage("conversation");
  await page.locator("#saSettings").click();
  await settings.waitFor();
  const privacy=page.locator("#saPrivacyList").getByRole("checkbox",{name:/发布前检查/});
  await privacy.waitFor();
  const savedPrivacy=page.waitForResponse(r=>new URL(r.url()).pathname==="/api/super-agent/config" &&r.request().method()==="POST");
  await privacy.check();await savedPrivacy;
  assert.deepEqual(front.config.privateSessions,["codex:qa-local"]);
  assert.equal(await page.locator("#saPrivacyList").getByRole("checkbox",{name:/Mesh Harness · Super Agent/}).count(),0);
  await checkText(settings.getByRole("button",{name:"换新窗",exact:true}),"front settings action");
  await stage("privacy");
  await settings.locator("#saRollover").click();
  await page.waitForFunction(()=>document.querySelector("#saRollover")?.disabled!==true);
  assert.equal(front.config.compressEpoch,1);
  if(await settings.isVisible()) await settings.getByRole("button",{name:"关闭设置"}).click();
  await page.locator("#saMessage").waitFor();
  if (!configured) {
    await page.locator("#saSettings").click();
    await settings.locator("#saSettingsHost").selectOption("deepseek");
    await settings.getByText("已切换宿主",{exact:true}).waitFor();
    assert.equal(front.config.harnessId,"deepseek");
    assert.equal(front.config.threadId,null);
    await settings.getByRole("button",{name:"关闭设置"}).click();
    await page.locator("#saMessage").fill("继续处理本地协作");
    await page.locator("#saMessage").press("Enter");
    await page.locator("#saLog").getByText("继续处理本地协作",{exact:true}).waitFor();
    await page.locator("#saLog").getByText("已找到登录接口的工作会话，可以向 bob 发起联调。",{exact:true}).waitFor();
    assert.match(front.config.threadId,/deepseek/);
    await page.locator("#saSettings").click();
    await settings.locator("#saDisable").click();
    await enable.waitFor();
    assert.equal(front.config.enabled,false);
    return;
  }

  await backToSidebar();
  await listAction("chat","bob").click();
  const mine=page.locator("#mentions").getByRole("button",{name:"@alice 的 Agent",exact:true});
  const their=page.locator("#mentions").getByRole("button",{name:"@bob 的 Agent",exact:true});
  await mine.click();await their.click();
  assert.match(await input.inputValue(),/@alice 的 Agent\s+@bob 的 Agent/);
  await input.fill("");
  const humanText=log.getByText("我已经整理好了，发你看一下。",{exact:true});
  const mineText=log.getByText("发布清单已经更新。",{exact:true});
  const theirText=log.getByText("我已找到负责登录接口的工作会话。",{exact:true});
  await humanText.waitFor();await mineText.waitFor();await theirText.waitFor();
  await log.getByText("alice 的 Agent",{exact:false}).first().waitFor();
  await log.getByText("bob 的 Agent",{exact:false}).first().waitFor();
  await checkText(mine,"front direct mention");
  await checkText(mineText,"front direct outgoing agent");await checkText(theirText,"front direct incoming agent");
  await stage("direct-mixed");
  const hide=workspace.locator("[data-agent-filter]");
  await hide.click();
  assert.equal(await hide.getAttribute("aria-pressed"),"true");
  assert.equal(await mineText.count(),0);assert.equal(await theirText.count(),0);
  if (await log.getByText(/请稍后重新发起协作/).count()) problems.push("Agent failure receipt visible in human-only direct conversation");
  await humanText.waitFor();
  await stage("direct-human");
  await hide.click();
  await workspace.getByRole("button",{name:"聊天与连接详情"}).click();
  await panel.locator('[data-peer-action="friend-remove"]').waitFor();
  const auto=panel.getByRole("switch",{name:/允许自动建连/});
  await auto.waitFor();
  assert.equal(await auto.getAttribute("aria-checked"),"true");
  await checkText(auto,"front auto connect");
  await stage("friend-controls");
  const savedPolicy=page.waitForResponse(r=>new URL(r.url()).pathname==="/api/super-agent/config" &&r.request().method()==="POST");
  await auto.click();await savedPolicy;
  assert.equal(front.config.autoAcceptPeers.bob,false);
  await page.waitForFunction(()=>document.querySelector('[data-peer-action="toggle-auto"]')?.getAttribute("aria-checked")==="false");
  await panel.locator("#connectionClose").click();
  await backToSidebar();
  await subtab("contacts").click();
  await listAction("person","mina").waitFor();
  await stage("contacts");
  await listAction("pending").click();
  const pending=workspace.locator('[data-invite-id="iris"][data-invite-type="friend"]');
  await pending.getByText("一起验证支付接口",{exact:false}).waitFor();
  assert.ok(await workspace.locator('[data-invite-type="group"]').count()>0);
  assert.ok(await workspace.locator('[data-invite-id="ch_invite"]').count()>0);
  await stage("friend-inbox");
  const refreshed=page.waitForResponse(r=>new URL(r.url()).pathname==="/api/friends");
  await front.incomingBySse("jules");
  await refreshed;
  const liveRequest=workspace.locator('[data-invite-type="friend"][data-invite-id="jules"]');
  await liveRequest.getByText("来自实时通知的好友申请",{exact:false}).waitFor();
  await liveRequest.locator('[data-action="revoke"]').click();
  await liveRequest.waitFor({state:"detached"});
  await pending.locator('[data-action="accept"]').click();
  await pending.waitFor({state:"detached"});
  assert.ok(front.directory.friends.some(v=>v.peer_account_id==="iris"));
  await backToSidebar();
  await listAction("person","mina").click();
  await panel.locator("#connectionClose").click();
  assert.equal(await input.isEnabled(),true);
  await input.fill("这是好友首条直接消息。");
  const sent=page.waitForRequest(req=>new URL(req.url()).pathname==="/api/send" &&req.method()==="POST");
  await input.press("Enter");
  const sentBody=(await sent).postDataJSON();
  assert.equal(sentBody.thread,"ch_instant_mina");
  assert.deepEqual(front.calls.filter(v=>v.p==="/api/channels" && v.body?.peer_account_id==="mina").map(v=>v.body.channel_kind),["direct"]);
  await log.getByText("这是好友首条直接消息。",{exact:true}).waitFor();
  await workspace.getByRole("button",{name:"聊天与连接详情"}).click();
  const removed=page.waitForResponse(r=>new URL(r.url()).pathname==="/api/friends/mina" &&r.request().method()==="DELETE");
  await panel.locator('[data-peer-action="friend-remove"]').click();await removed;
  await panel.locator('[data-peer-action="friend-request"]').waitFor();
  await panel.locator("#connectionClose").click();
  await log.getByText("这是好友首条直接消息。",{exact:true}).waitFor();
  assert.equal(await input.isDisabled(),true);
  await backToSidebar();
  await listAction("person","luna").click();
  await panel.locator('[data-peer-action="friend-request"]').waitFor();
  assert.equal(await panel.getByRole("switch",{name:/允许自动建连/}).getAttribute("aria-checked"),"false");
  await stage("temporary-details");
  await panel.locator("#connectionClose").click();
  await log.getByText("上次的访谈记录还在这里。",{exact:true}).waitFor();
  assert.equal(await input.isDisabled(),true);
  assert.match(await input.getAttribute("placeholder"),/连接已结束，加为好友后可随时联系/);
  const add=page.locator("#directFriendAction");
  await checkText(add,"front temporary add friend");
  await stage("temporary-readonly");
  await add.click();
  await workspace.getByRole("button",{name:"聊天与连接详情"}).click();
  await panel.locator('[data-peer-action="friend-reject"]').waitFor();
  assert.ok(front.directory.outgoing.some(v=>v.peer_account_id==="luna"));
  await panel.locator('[data-peer-action="friend-reject"]').click();
  await panel.locator('[data-peer-action="friend-request"]').waitFor();
  await panel.locator("#connectionClose").click();
  await backToSidebar();
  await listAction("invite").click();
  const form=page.locator("#friendRequestForm");
  await form.locator('[name="peer"]').fill("nora");
  await form.locator('[name="note"]').fill("一起验证登录接口");
  await stage("add-friend");
  const submitted=page.waitForRequest(req=>new URL(req.url()).pathname==="/api/friends/request" &&req.method()==="POST");
  await form.getByRole("button",{name:"发送申请"}).click();
  assert.deepEqual((await submitted).postDataJSON(),{peer_account_id:"nora",note:"一起验证登录接口"});
}
