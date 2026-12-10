import test from "node:test";
import assert from "node:assert/strict";
import {connectionControls, readConnectionTail} from "../src/ui/connection-sidebar.mjs";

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
