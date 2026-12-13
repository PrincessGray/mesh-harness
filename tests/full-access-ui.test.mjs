import test from "node:test";
import assert from "node:assert/strict";
import {createAccess, effectiveGrants, hostBannerMarkup, hostPickerMarkup} from "../src/ui/full-access.mjs";

const config = {capabilities:{full_access:true}};
const blank = {supported:true, granted_to:[], granted_by:[]};
const bob = {peer_account_id:"bob", online:true, expires_at:null};
const alice = {peer_account_id:"alice", online:true, expires_at:null};
const sent = {...bob, local_enabled:true};
const failure = status => Object.assign(Error("请求失败"), {status});

function client(api) {
  const updates = [], hosts = [], messages = [];
  const access = createAccess({
    api,
    changed:state => updates.push(state),
    switched:host => hosts.push(host),
    notify:text => messages.push(text),
  });
  return {access, updates, hosts, messages};
}

test("only live grants count, and outgoing grants must also be enabled locally", () => {
  const expired = {...sent, expires_at:new Date(0).toISOString()};
  const invalid = {...sent, expires_at:"not-a-date"};
  const rows = {
    supported:true,
    granted_to:[bob, {...sent, local_enabled:false}, expired, invalid, sent],
    granted_by:[expired, invalid, alice],
  };
  assert.deepEqual(effectiveGrants(rows), {...blank, granted_to:[sent], granted_by:[alice]});
  assert.deepEqual(effectiveGrants({...rows, supported:false}), {...blank, supported:false});
});

test("a legacy Hub skips unsupported calls and a 404 disables all full access controls", async () => {
  const requests = [];
  const {access} = client(async path => { requests.push(path); throw failure(404); });
  await access.configure({capabilities:{}});
  await access.refresh();
  assert.deepEqual(requests, []);
  await access.configure(config);
  assert.deepEqual(requests, ["/api/full-access"]);
  assert.equal(access.state.supported, false);
  assert.throws(() => access.choose("bob"), /未获得/);
  await assert.rejects(access.change("grant","bob",{confirm:true}), /不可用/);
  assert.equal(requests.length, 1);
});

test("local grant warnings survive a transient Hub outage during initial discovery", async () => {
  const {access} = client(async () => { throw failure(503); });
  await access.configure({...config, fullAccessPeers:[bob]});
  assert.deepEqual(access.state.granted_to, [sent]);
  assert.deepEqual(access.state.granted_by, []);
});

test("expiry timers independently remove an outgoing badge and exit a received host at the deadline", async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"], now:Date.now()});
  const deadline = ms => new Date(Date.now() + ms).toISOString();
  const {access, hosts, messages, updates} = client(async () => ({
    supported:true,
    granted_to:[{...sent, expires_at:deadline(1000)}],
    granted_by:[{...bob, expires_at:deadline(2000)}, alice],
  }));
  await access.configure(config);
  access.choose("bob");
  const signal = access.signal;
  t.mock.timers.tick(1000);
  assert.deepEqual(updates.at(-1).granted_to, []);
  t.mock.timers.tick(999);
  assert.equal(access.host, "bob");
  t.mock.timers.tick(1);
  assert.equal(access.host, "");
  assert.equal(signal.aborted, true);
  assert.deepEqual(hosts, ["bob", ""]);
  assert.deepEqual(access.state.granted_by, [alice]);
  assert.match(messages.at(-1), /到期.*返回本机/);
});

test("an older refresh cannot restore a host after a newer revocation", async () => {
  const old = Promise.withResolvers();
  const grants = {...blank, granted_by:[bob]};
  const replies = [grants, old.promise, blank];
  const {access, messages, updates} = client(() => replies.shift());
  await access.configure(config);
  access.choose("bob");
  const slow = access.refresh();
  await access.refresh();
  assert.equal(access.host, "");
  assert.match(messages.at(-1), /撤销.*返回本机/);
  old.resolve(grants);
  await slow;
  assert.deepEqual(updates, [grants, blank]);
  assert.throws(() => access.choose("bob"), /未获得/);
});

test("grant, revoke and give up operate on independent directions and preserve selected TTL", async () => {
  const requests = [];
  let data = {...blank, granted_by:[bob]};
  const {access} = client(async (path, method, body) => {
    if (method === "GET") return data;
    requests.push({path, method, body});
    if (method === "POST") {
      data = {...data, granted_to:[sent]};
      return sent;
    }
    data = path.endsWith("?direction=received") ? {...data, granted_by:[]} : {...data, granted_to:[]};
    return {ok:true};
  });
  await access.configure(config);
  access.choose("bob");
  await assert.rejects(access.change("grant", "bob", {confirm:"true"}), /确认/);
  assert.equal(requests.length, 0);
  for (const ttl_sec of [3600, 86400, 604800, null]) {
    await access.change("grant", "bob", {confirm:true, ttl_sec});
    assert.deepEqual(requests.at(-1), {path:"/api/full-access/bob", method:"POST", body:{confirm:true, ttl_sec}});
    assert.deepEqual(access.state.granted_to, [sent]);
  }
  await access.change("revoke", "bob");
  assert.deepEqual(requests.at(-1), {path:"/api/full-access/bob", method:"DELETE", body:undefined});
  assert.deepEqual(access.state, {...blank, granted_by:[bob]});
  assert.equal(access.host, "bob");
  await access.change("decline", "bob");
  assert.deepEqual(requests.at(-1), {path:"/api/full-access/bob?direction=received", method:"DELETE", body:undefined});
  assert.deepEqual(access.state, blank);
  assert.equal(access.host, "");
});

test("switching accounts discards old grants, pending writes and remote messages even for the same peer", async () => {
  const write = Promise.withResolvers(), read = Promise.withResolvers();
  const {access} = client((path, method) => {
    if (method === "POST") return write.promise;
    if (path.startsWith("/api/remote/")) return read.promise;
    return {...blank, granted_by:[bob]};
  });
  await access.configure(config);
  access.choose("bob");
  const listing = access.rpc("bob", "/threads");
  const change = access.change("grant", "bob", {confirm:true, ttl_sec:null});
  await assert.rejects(access.change("grant", "bob", {confirm:true}), /正在更新/);
  access.reset();
  assert.deepEqual(access.state, {...blank, supported:false});
  await access.configure(config);
  access.choose("bob");
  write.resolve(sent);
  read.resolve({threads:[{thread_id:"stale"}]});
  await assert.rejects(listing, {name:"AbortError"});
  await assert.rejects(change, {name:"AbortError"});
  assert.deepEqual(access.state.granted_to, []);
});

test("switching hosts and back aborts both stale successes and failures before they affect the new view", async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const replies = [first.promise, second.promise, {ok:true}];
  const calls = [];
  const {access, messages} = client((path, method, body) => {
    if (path === "/api/full-access") return {...blank, granted_by:[bob, alice]};
    calls.push({path, method, body});
    return replies.shift();
  });
  await access.configure(config);
  access.choose("bob");
  const old = access.signal;
  const a = access.rpc("bob", "/threads"), b = access.rpc("bob", "/turns/123");
  access.choose("alice");
  access.choose("bob");
  first.resolve({threads:["stale"]});
  second.reject(failure(403));
  await assert.rejects(a, {name:"AbortError"});
  await assert.rejects(b, {name:"AbortError"});
  await assert.rejects(access.rpc("bob", "/threads", "GET", undefined, old), {name:"AbortError"});
  await assert.rejects(access.rpc("alice", "/threads"), {name:"AbortError"});
  assert.equal(calls.length, 2);
  assert.equal(access.host, "bob");
  assert.deepEqual(messages, []);
  const body = {message:"测试", thread:"one", harness:"codex"};
  assert.deepEqual(await access.rpc("bob", "/send", "POST", body), {ok:true});
  assert.deepEqual(calls.at(-1), {path:"/api/remote/bob/send", method:"POST", body});
});

test("RPC 403 removes access, while 503 falls back locally and keeps the offline host discoverable", async () => {
  for (const status of [403, 503]) {
    let data = {...blank, granted_by:[bob]};
    const {access, messages} = client(async path => {
      if (path === "/api/full-access") return data;
      data = status === 403 ? blank : {...blank, granted_by:[{...bob, online:false}]};
      throw failure(status);
    });
    await access.configure(config);
    access.choose("bob");
    await assert.rejects(access.rpc("bob", "/threads"), {status});
    assert.equal(access.host, "");
    assert.match(messages.at(-1), status === 403 ? /撤销.*返回本机/ : /离线.*返回本机/);
    assert.deepEqual(access.state.granted_by, data.granted_by);
    assert.throws(() => access.choose("bob"), status === 403 ? /未获得/ : /离线/);
  }
});

test("picker and banner are absent locally, escape peer names and expose status and return controls", () => {
  assert.equal(hostPickerMarkup([], ""), "");
  assert.equal(hostBannerMarkup(""), "");
  const peer = '<test>"';
  const picker = hostPickerMarkup([bob, {...alice, online:false}, {peer_account_id:peer}], "bob");
  assert.match(picker, /data-host="" aria-pressed="false">本机/);
  assert.match(picker, /data-host="bob" aria-pressed="true"/);
  assert.match(picker, /bob 的主机 · 在线/);
  assert.match(picker, /alice 的主机 · 离线/);
  assert.match(picker, /状态未知/);
  const banner = hostBannerMarkup(peer, true);
  assert.match(banner, /正在操作 .* 的主机（完全权限）/);
  assert.match(banner, /返回本机/);
  assert.match(banner, /data-access-action="decline".*放弃权限/);
  assert.match(banner, /新建远程会话/);
  assert.doesNotMatch(hostBannerMarkup(peer), /新建远程会话/);
  for (const html of [picker, banner]) {
    assert.doesNotMatch(html, /<test>/);
    assert.match(html, /&lt;test&gt;&quot;/);
  }
});
