import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, rm, readFile, mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {createSuperAgent} from "../src/core/super-agent.mjs";

const scope = {url:"https://hub.example.test/api",account_id:"bob"};
const peer = "alice";

async function fixture(t, overrides = {}, runNetworkAction) {
  const dir = await mkdtemp(path.join(tmpdir(),"mesh-local-grants-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const configPath = path.join(dir,"super-agent.json");
  const bridge = {
    resolveEndpoint:async (harness,thread) => ({harness,thread}),
    listThreads:async () => ({threads:[]}),
    getTurnStatus:() => ({turns:[]}),
    ...overrides,
  };
  const open = () => createSuperAgent({bridge,configPath,runNetworkAction});
  return {agent:open(),open,configPath};
}

test("local full access is isolated by Hub and account, persists independently and rejects config bypass",async t => {
  const {agent,open,configPath} = await fixture(t);
  assert.deepEqual(agent.listFullAccess(scope),[]);
  assert.equal(agent.fullAccessSignal(peer,scope).aborted,true);
  await assert.rejects(agent.configure({fullAccessPeers:{alice:true}}),{status:400});
  assert.throws(() => agent.grantFullAccess(peer),{status:400});
  assert.throws(() => agent.grantFullAccess(scope.account_id,{scope}),{status:400});
  for (const ttl_sec of [0,-1,1.2,"10",Infinity,Number.MAX_SAFE_INTEGER])
    assert.throws(() => agent.grantFullAccess(peer,{scope,ttl_sec}),{status:400});
  const grant = agent.grantFullAccess(peer,{scope:{...scope,token:"ignored-secret"}});
  assert.equal(agent.hasFullAccess(peer,scope),true);
  assert.equal(agent.hasFullAccess(peer,{...scope,url:scope.url+"/"}),true);
  for (const other of [undefined,{...scope,account_id:"carol"},{...scope,url:scope.url+"/other"},
    {...scope,url:"http://hub.example.test/api"}]) {
    assert.equal(agent.hasFullAccess(peer,other),false);
    assert.equal(agent.fullAccessSignal(peer,other).aborted,true);
    assert.deepEqual((await agent.describe(other)).fullAccessPeers,[]);
  }
  const resumed = open();
  const expected = [{peer_account_id:peer,granted_at:grant.granted_at,expires_at:null,remaining_sec:null}];
  assert.deepEqual((await resumed.describe(scope)).fullAccessPeers,expected);
  assert.doesNotMatch(await readFile(configPath,"utf8"),/ignored-secret/);
  const other = {...scope,account_id:"carol"};
  resumed.grantFullAccess(peer,{scope:other});
  assert.equal(resumed.revokeFullAccess(peer,scope),true);
  assert.equal(resumed.revokeFullAccess(peer,scope),false);
  assert.equal(open().hasFullAccess(peer,scope),false);
  assert.equal(open().hasFullAccess(peer,other),true);
});

test("expiry aborts an active grant at its deadline and denies subsequent requests after restart",async t => {
  const {agent,open} = await fixture(t);
  t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
  agent.grantFullAccess(peer,{scope,ttl_sec:10});
  const active = agent.fullAccessSignal(peer,scope);
  assert.equal(active.aborted,false);
  t.mock.timers.tick(9_999);
  assert.equal(agent.listFullAccess(scope)[0].remaining_sec,1);
  t.mock.timers.tick(1);
  assert.equal(active.aborted,true);
  assert.equal(active.reason.status,403);
  assert.deepEqual(agent.listFullAccess(scope),[]);
  assert.equal(open().hasFullAccess(peer,scope),false);
});

test("failed grant rollback restores only its predecessor and cannot undo revocation or newer grants",async t => {
  const {agent,open} = await fixture(t);
  const first = agent.grantFullAccess(peer,{scope});
  assert.equal(first.rollback(),true);
  assert.equal(open().hasFullAccess(peer,scope),false);
  agent.grantFullAccess(peer,{scope});
  const renewal = agent.grantFullAccess(peer,{scope,ttl_sec:60});
  assert.equal(renewal.rollback(),true);
  assert.equal(open().listFullAccess(scope)[0].expires_at,null);
  const stale = agent.grantFullAccess(peer,{scope,ttl_sec:60});
  agent.revokeFullAccess(peer,scope);
  assert.equal(stale.rollback(),false);
  assert.equal(open().hasFullAccess(peer,scope),false);
  const previous = agent.grantFullAccess(peer,{scope,ttl_sec:60});
  agent.grantFullAccess(peer,{scope});
  assert.equal(previous.rollback(),false);
  assert.equal(open().listFullAccess(scope)[0].expires_at,null);
});

test("an in-flight configuration update cannot restore revoked access, dedicated windows stay private",async t => {
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  const {agent,open} = await fixture(t,{
    async resolveEndpoint(harness,thread) {
      start.resolve();
      await finish.promise;
      return {harness,thread};
    },
  });
  agent.grantFullAccess(peer,{scope});
  const configuring = agent.configure({enabled:true,threadId:"first",privateSessions:["codex:secret"]});
  await start.promise;
  agent.revokeFullAccess(peer,scope);
  finish.resolve();
  await configuring;
  await agent.configure({threadId:"next"});
  const resumed = open();
  assert.equal(resumed.hasFullAccess(peer,scope),false);
  for (const id of ["first","next","secret"]) {
    assert.equal(resumed.isPublic("codex",id),false);
    assert.throws(() => resumed.assertPublicThread("codex",id),{status:403});
  }
  assert.equal(resumed.isPublic("doubao","work"),true);
});

test("revocation cancels live and queued full access turns even if permission is immediately restored",async t => {
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  let deliveries = 0;
  const {agent} = await fixture(t,{async sendMessage() {
    deliveries++;
    start.resolve();
    await finish.promise;
    return {status:"completed",reply:"work done"};
  }});
  await agent.configure({enabled:true,threadId:"brain"});
  agent.grantFullAccess(peer,{scope});
  const ctx = {origin:"remote",full_access:true,peer_account_id:peer,hub_url:scope.url,account_id:scope.account_id,
    signal:new AbortController().signal};
  const results = Promise.allSettled([agent.send("first",ctx),agent.send("second",ctx)]);
  await start.promise;
  const signal = agent.activeContext().signal;
  assert.equal(signal.aborted,false);
  agent.revokeFullAccess(peer,scope);
  assert.equal(signal.aborted,true);
  assert.equal(agent.activeContext(),null);
  agent.grantFullAccess(peer,{scope});
  finish.resolve();
  for (const result of await results) assert.equal(result.reason.status,403);
  assert.equal(deliveries,1);
  assert.equal((await agent.send("owner")).reply,"work done");
});

test("revocation during an Antigravity action discards its result without locking the next owner turn",async t => {
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  const sent = [];
  const {agent} = await fixture(t,{
    async sendMessage({message}) {
      sent.push(message);
      return {status:"completed",reply:sent.length === 1 ? JSON.stringify({manage_network:{action:"status"}}) : "ok"};
    },
  },async () => {
    start.resolve();
    await finish.promise;
    return {result:"not for forwarding"};
  });
  await agent.configure({enabled:true,harnessId:"antigravity",threadId:"brain"});
  agent.grantFullAccess(peer,{scope});
  const request = agent.send("incoming",{origin:"remote",full_access:true,peer_account_id:peer,...scope});
  await start.promise;
  agent.revokeFullAccess(peer,scope);
  finish.resolve();
  await assert.rejects(request,{status:403});
  assert.equal((await agent.send("owner")).reply,"ok");
  assert.equal(sent.length,2);
  assert.doesNotMatch(sent[1],/not for forwarding/);
});

test("local revocation remains effective in memory even if disk replacement fails",async t => {
  const {agent,configPath} = await fixture(t);
  agent.grantFullAccess(peer,{scope});
  const signal = agent.fullAccessSignal(peer,scope);
  await rm(configPath);
  await mkdir(configPath);
  assert.throws(() => agent.revokeFullAccess(peer,scope));
  assert.equal(signal.aborted,true);
  assert.equal(agent.hasFullAccess(peer,scope),false);
});
