import test from "node:test";
import assert from "node:assert/strict";
import {connectionControls, mountConnectionSidebar, readConnectionTail} from "../src/ui/connection-sidebar.mjs";

const channel = (status, initiator_id = "alice") => ({
  channel_kind:"session", channel_id:"ch_session", peer_account_id:"bob", status, initiator_id,
});

test("a live connection allows the independent composer, rebind and end actions", () => {
  assert.deepEqual(connectionControls(channel("active"), "alice"), {
    status:{label:"正在连接",tone:"active"}, canChat:true, canBind:true,
    canEnd:true, canReactivate:false, canArchive:false, invitation:[],
  });
});

test("incoming and outgoing connection invitations retain their own operations", () => {
  const incoming = connectionControls(channel("pending", "bob"), "alice");
  assert.deepEqual(incoming.invitation, ["accept","reject"]);
  assert.equal(incoming.canChat, false);
  assert.equal(incoming.canBind, true);
  const outgoing = connectionControls(channel("pending"), "alice");
  assert.deepEqual(outgoing.invitation, ["revoke"]);
  assert.equal(outgoing.status.tone, "outgoing");
});

test("ended connections expose reactivation or archive; an unclaimed invite can be inspected", () => {
  for (const state of ["closed","revoked","expired"]) {
    const result = connectionControls(channel(state), "alice");
    assert.equal(result.canChat, false);
    assert.equal(result.canBind, false);
    assert.equal(result.canReactivate, true);
    assert.equal(result.canArchive, true);
  }
  const anonymous = connectionControls({...channel("pending"),peer_account_id:null}, "alice");
  assert.deepEqual(anonymous.invitation, ["revoke"]);
  assert.equal(anonymous.canReactivate, false);
});

test("sidebar refresh reconciles new and edited rows without mixing channel pages", async () => {
  const server = Array.from({length:235}, (_,i) => ({seq:i+1,body:"message "+(i+1)}));
  const previous = server.slice(0,210);
  server[130] = {...server[130], reply:"reply in the refreshed tail"};
  const requests = [];
  const signal = new AbortController().signal;
  const api = async (path, method, _body, requestSignal) => {
    const url = new URL(path,"http://localhost");
    assert.equal(url.pathname,"/api/channels/ch_session/messages");
    assert.equal(method,"GET");
    assert.equal(requestSignal,signal);
    const since = Number(url.searchParams.get("since"));
    requests.push(since);
    return {messages:server.slice(since,since+100)};
  };
  const rows = await readConnectionTail("ch_session", previous, api, signal);
  assert.deepEqual(requests,[110,210]);
  assert.equal(rows.length,235);
  assert.equal(rows[100],previous[100]);
  assert.equal(rows[130].reply,"reply in the refreshed tail");
  assert.deepEqual(rows.map(x=>x.seq),server.map(x=>x.seq));
  requests.length = 0;
  server[3] = {...server[3], reply:"late receipt"};
  const updated = await readConnectionTail("ch_session", rows, api, signal, 4);
  assert.equal(requests[0],3);
  assert.equal(updated[3].reply,"late receipt");
});

test("closing or switching the sidebar aborts stale history, including reads that finish late", async () => {
  const controller = new AbortController();
  let finish;
  const request = readConnectionTail("ch_closed", [], () => new Promise(resolve => {finish=resolve;}), controller.signal);
  controller.abort();
  finish({messages:[{seq:1,body:"old channel"}]});
  await assert.rejects(request,{name:"AbortError"});
});

test("a malformed full page cannot loop indefinitely", async () => {
  const api = async () => ({messages:Array.from({length:100},()=>({seq:0}))});
  await assert.rejects(readConnectionTail("ch_bad", [], api, new AbortController().signal), /下一页/);
});

// Only the DOM surfaces used by the sidebar controller; Chrome exercises the actual markup and focus order.
function sidebarFixture() {
  const nodes = new Map();
  let accountId = "local";
  const doc = {defaultView:{matchMedia:() => ({matches:false,addEventListener(){}})}, addEventListener(){}, querySelector:() => null};
  function element(selector) {
    if (nodes.has(selector)) return nodes.get(selector);
    const el = {
      dataset:{}, value:"", ownerDocument:doc, parentElement:{dataset:{},querySelector:element},
      addEventListener(){}, setAttribute(){}, removeAttribute(){}, focus(){}, contains:() => false,
      querySelector:element, querySelectorAll:() => [], replaceChildren(){nodes.clear();},
      elements:{namedItem:() => element("#connectionMessage")},
    };
    nodes.set(selector,el);
    return el;
  }
  const root = element("aside");
  const reads = [];
  const controller = mountConnectionSidebar({
    root, backdrop:element("backdrop"), api:async url => {reads.push(url);return {messages:[]};},
    getAccount:() => ({configured:true,url:"https://test.invalid",account_id:accountId}),
    pairFor:() => ({mine:"Codex · A",theirs:"Codex · B"}), modeName:() => "问答",
    isPermanent:() => false, renderLog(){},
  });
  return {controller, root, element, reads, setAccount:id=>{accountId=id;}};
}

test("an open connection shows separate binding rows and preserves its complete tooltip", async t => {
  const {controller, element} = sidebarFixture();
  t.after(() => controller.reset());
  await controller.open(channel("active"));
  assert.equal(element(".conn-heading").hidden, true, "an unnamed channel must not repeat the host names above the bindings");
  const subtitle = element(".conn-subtitle");
  assert.equal(subtitle.title, "Codex · A ⇄ Codex · B");
  const minePos = subtitle.innerHTML.search(/<[^>]+class="[^"]*\bnet-binding-mine\b[^"]*"/);
  const peerPos = subtitle.innerHTML.search(/<[^>]+class="[^"]*\bnet-binding-theirs\b[^"]*"/);
  const statusPos = subtitle.innerHTML.search(/<[^>]+class="[^"]*\bconn-context-status\b[^"]*"/);
  assert.ok(minePos >= 0 && peerPos > minePos && statusPos > peerPos, "bindings sit above status metadata");
  const mineText = subtitle.innerHTML.slice(minePos, peerPos).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const peerText = subtitle.innerHTML.slice(peerPos, statusPos).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const statusText = subtitle.innerHTML.slice(statusPos).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  assert.equal(mineText, "Codex · A");
  assert.equal(peerText, "⇄ Codex · B");
  assert.equal(statusText.replace(" · ", " "), "正在连接 问答");
  assert.match(subtitle.innerHTML, /\bconn-bindings\b[^>]*\bnet-binding-pair\b/);
  for (const row of [subtitle.innerHTML.slice(minePos, peerPos), subtitle.innerHTML.slice(peerPos, statusPos)]) {
    assert.equal(row.match(/<img\b/g)?.length, 1);
    assert.match(row, /\bnet-binding-icon\b/);
    assert.match(row, /\bcodex-invert\b/);
    assert.match(row, /src="\/icons\/codex\.svg"/);
    assert.match(row, /\balt=""/);
  }
  const meta = subtitle.innerHTML.slice(statusPos);
  assert.match(meta, /\bnet-status-pill\b[^>]*\bactive\b/);
  assert.match(meta, /\bnet-mode-pill\b[^>]*\bmode-chat\b/);

  controller.update({...channel("closed"), note:"  校对发布清单  "});
  assert.equal(element(".conn-heading").hidden, false);
  assert.equal(element("#connectionTitle").textContent, "校对发布清单");
  assert.doesNotMatch(subtitle.innerHTML, /校对发布清单|正在连接/);
  assert.match(subtitle.innerHTML, /\bnet-status-pill\b[^>]*\bneutral\b/);
  assert.match(subtitle.innerHTML, /已结束/);
  assert.equal(subtitle.title, "Codex · A ⇄ Codex · B");
});

test("details and chat swap in one sidebar and restore each connection's draft independently", async t => {
  const {controller,root,element,reads} = sidebarFixture();
  t.after(() => controller.reset());
  const first = channel("active"), second = {...first,channel_id:"ch_other"};
  const person = {peerId:first.peer_account_id,connections:[first,second]};
  controller.openDetails(person);
  assert.equal(controller.mode,"details");
  assert.equal(controller.peerId, person.peerId);
  assert.equal(controller.channel,undefined);
  await controller.refresh();
  assert.deepEqual(reads,[]);
  for (const [connection,draft] of [[first,"第一条连接的草稿"],[second,"另一条连接的草稿"]]) {
    await controller.open(connection);
    assert.equal(controller.mode,"chat");
    assert.equal(controller.channel, connection);
    assert.match(element("#connectionTabs").innerHTML,/data-tab-details/);
    assert.equal(element("#connectionMessage").value,"");
    element("#connectionMessage").value = draft;
    controller.openDetails(person);
    assert.equal(controller.mode,"details");
  }
  controller.updateDetails({...person,connections:[first]});
  assert.doesNotMatch(element("#peerConnections").innerHTML,/ch_other/);
  await controller.open(first);
  assert.equal(element("#connectionMessage").value,"第一条连接的草稿");
  controller.close();
  assert.equal(root.hidden,true);
  assert.equal(controller.mode,null);
  await controller.open({...second,peer_account_id:null});
  assert.doesNotMatch(element("#connectionTabs").innerHTML,/data-tab-details/);
  assert.equal(element("#connectionMessage").value,"另一条连接的草稿");
  controller.reset();
  await controller.open(second);
  assert.equal(element("#connectionMessage").value,"");
});

test("connection tabs stay scoped to the contact across collapse, closing a tab and switching accounts", async t => {
  const {controller, root, element, setAccount} = sidebarFixture();
  t.after(() => controller.reset());
  const first = channel("active"), other = {...first,channel_id:"ch_other",note:"另一项协作"};
  const person = {peerId:"bob",connections:[first,other]};
  controller.openDetails(person);
  await controller.open(first);
  element("#connectionMessage").value = "第一份草稿";
  const upload = element("input[type=file]");
  upload.files = [{name:"notes.txt",size:5,lastModified:1}]; upload.onchange();
  await controller.open(other);
  assert.match(element("#connectionTabs").innerHTML,/data-tab-details/);
  assert.match(element("#connectionTabs").innerHTML,/data-tab-channel="ch_session"/);
  assert.match(element("#connectionTabs").innerHTML,/data-tab-channel="ch_other"/);
  controller.close();
  await controller.reopen(person);
  assert.equal(controller.channel.channel_id,other.channel_id);
  await controller.closeTab(other.channel_id);
  assert.equal(controller.channel.channel_id,first.channel_id);
  assert.equal(element("#connectionMessage").value,"第一份草稿");
  assert.match(element(".file-tray").innerHTML,/notes\.txt/);
  assert.doesNotMatch(element("#connectionTabs").innerHTML,/ch_other/);
  controller.syncTabs([other]);
  assert.equal(controller.mode,"details");
  assert.doesNotMatch(element("#connectionTabs").innerHTML,/ch_session/);
  controller.close();
  setAccount("another-account");
  await controller.reopen(person);
  assert.equal(root.dataset.mode,"details");
  await controller.open(first);
  assert.equal(element("#connectionMessage").value,"");
  assert.doesNotMatch(element(".file-tray").innerHTML || "",/notes\.txt/);
});

test("Full View and Split View reuse the mounted conversation, its reading anchor and pending attachment", async t => {
  const {controller, root, element} = sidebarFixture();
  t.after(() => controller.reset());
  await controller.open(channel("active"));
  const message = element("#connectionMessage"), log = element("#connectionLog");
  message.value = "保留草稿";
  const upload = element("input[type=file]");
  upload.files = [{name:"receipt.md",size:8,lastModified:1}]; upload.onchange();
  Object.assign(log,{clientHeight:200,scrollHeight:800,scrollTop:170,getBoundingClientRect:()=>({top:0})});
  log.children = Array.from({length:8}, (_,i)=>({getBoundingClientRect(){
    const height = root.dataset.presentation === "full" ? 75 : 100;
    return {top:i*height-log.scrollTop,bottom:(i+1)*height-log.scrollTop};
  }}));
  for (const [mode,position] of [["full",145],["split",170]]) {
    controller.setPresentation(mode);
    assert.equal(controller.presentation,mode);
    assert.equal(root.dataset.presentation,mode);
    assert.equal(element("#connectionMessage"),message);
    assert.equal(element("#connectionLog"),log);
    assert.equal(message.value,"保留草稿");
    assert.equal(log.scrollTop,position);
    assert.match(element(".file-tray").innerHTML,/receipt\.md/);
  }
});
