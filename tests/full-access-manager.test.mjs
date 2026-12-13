import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {createSuperAgent} from "../src/core/super-agent.mjs";
import {createFullAccessManager, verifyAccess} from "../src/cloud/full-access.mjs";

const peer = "alice";
const scope = {url:"https://hub.example.test",account_id:"bob"};
const config = {url:scope.url,token:"test-bob"};
const profile = {peer_account_id:peer,expires_at:null,online:true};

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(),"mesh-grant-manager-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const bridge = {listThreads:async () => ({threads:[]}),getTurnStatus:() => ({turns:[]})};
  const open = () => createSuperAgent({bridge,configPath:path.join(dir,"agent.json")});
  const superAgent = open();
  const state = {
    config, friends:[{peer_account_id:peer,status:"accepted"}], access:true,
    cloud:{granted_to:[profile],granted_by:[]}, mutations:[],
  };
  t.mock.method(globalThis,"fetch",async (url,{method,headers,body}) => {
    const endpoint = url.slice(scope.url.length);
    if (state.offline) throw Error("Hub offline");
    if (endpoint === "/v1/me") return Response.json({account_id:headers.Authorization.slice("Bearer test-".length)});
    if (endpoint === "/v1/capabilities") return Response.json({friends:true,full_access:state.access});
    if (endpoint === "/v1/friends") return Response.json({friends:state.friends});
    if (endpoint === "/v1/full-access") return Response.json(state.cloud);
    state.mutations.push({endpoint,method,body:body && JSON.parse(body)});
    if (method === "DELETE") return state.remove?.() ?? Response.json({ok:true});
    if (method === "PUT" && endpoint === "/v1/full-access/alice") return state.put?.() ?? Response.json(profile);
    assert.fail("unexpected request " + method + " " + endpoint);
  });
  const manager = createFullAccessManager({superAgent,getConfig:() => state.config});
  return {superAgent,manager,state,open};
}

test("manager enforces confirmation, friendship and scope and reconciles cloud-only grants",async t => {
  const {manager,state,superAgent} = await fixture(t);
  state.access = false;
  assert.deepEqual(await manager.list(),{supported:false,granted_to:[],granted_by:[]});
  state.access = true;
  for (const confirm of [undefined,false,"true",1]) await assert.rejects(manager.grant(peer,{confirm}),{status:400});
  state.friends[0].status = "pending";
  await assert.rejects(manager.grant(peer,{confirm:true}),{status:403});
  assert.deepEqual(state.mutations,[]);
  state.friends[0].status = "accepted";
  assert.equal((await manager.list()).granted_to[0].local_enabled,false);
  await manager.grant(peer,{confirm:true,ttl_sec:90});
  assert.deepEqual(state.mutations,[{endpoint:"/v1/full-access/alice",method:"PUT",body:{ttl_sec:90}}]);
  const [row] = (await manager.list()).granted_to;
  assert.equal(row.local_enabled,true);
  assert.ok(Date.parse(row.expires_at) > Date.now());
  state.config = {...config,token:"test-carol"};
  assert.equal((await manager.list()).granted_to[0].local_enabled,false);
  assert.deepEqual((await manager.describe()).fullAccessPeers,[]);
  state.config = config;
  assert.equal((await manager.describe()).fullAccessPeers.length,1);
  await manager.remove(peer,{direction:"received"});
  assert.equal(state.mutations.at(-1).endpoint,"/v1/full-access/alice?direction=received");
  assert.equal(superAgent.hasFullAccess(peer,scope),true);
  state.remove = () => Response.json({}, {status:404});
  const removing = manager.remove(peer);
  assert.equal(superAgent.hasFullAccess(peer,scope),false);
  assert.equal((await removing).ok,true);
});

test("PUT failures roll back atomically and an old account cannot finish authorizing a new one",async t => {
  const {manager,state,superAgent,open} = await fixture(t);
  state.put = () => Response.json({error:"unavailable"},{status:503});
  await assert.rejects(manager.grant(peer,{confirm:true}),{status:503});
  assert.equal(open().hasFullAccess(peer,scope),false);
  superAgent.grantFullAccess(peer,{scope});
  await assert.rejects(manager.grant(peer,{confirm:true,ttl_sec:120}),{status:503});
  assert.equal(open().listFullAccess(scope)[0].expires_at,null);
  superAgent.revokeFullAccess(peer,scope);
  state.put = () => {
    state.config = {...config,token:"test-carol"};
    return Response.json(profile);
  };
  await assert.rejects(manager.grant(peer,{confirm:true}),{status:409});
  assert.equal(open().hasFullAccess(peer,scope),false);
  assert.equal(open().hasFullAccess(peer,{...scope,account_id:"carol"}),false);
});

test("staged grants stay disabled until confirmed, DELETE wins against an outstanding PUT",async t => {
  const {manager,state,open,superAgent} = await fixture(t);
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  state.put = async () => {
    start.resolve();
    await finish.promise;
    return Response.json(profile);
  };
  const granting = assert.rejects(manager.grant(peer,{confirm:true}),{status:403});
  await start.promise;
  assert.equal(superAgent.hasFullAccess(peer,scope),false);
  assert.equal(open().hasFullAccess(peer,scope),false);
  await assert.rejects(manager.grant(peer,{confirm:true}),{status:409});
  const deleting = manager.remove(peer);
  finish.resolve();
  await Promise.all([granting,deleting]);
  assert.deepEqual(state.mutations.map(m => m.method),["PUT","DELETE"]);
  assert.equal(open().hasFullAccess(peer,scope),false);
});

test("unfriending removes the physical grant before sending DELETE, even when the cloud is unavailable",async t => {
  const {manager,state,superAgent,open} = await fixture(t);
  await manager.grant(peer,{confirm:true});
  const live = superAgent.fullAccessSignal(peer,scope);
  state.remove = () => Response.json({}, {status:503});
  const removing = manager.remove(peer,{unfriend:true});
  assert.equal(live.aborted,true);
  assert.equal(open().hasFullAccess(peer,scope),false);
  await assert.rejects(removing,{status:503});
  assert.equal(state.mutations.at(-1).endpoint,"/v1/friends/alice");
});

test("offline restart can revoke only a matching credential before the Hub is reachable",async t => {
  const {state,manager,open} = await fixture(t);
  await manager.grant(peer,{confirm:true});
  state.offline = true;
  const superAgent = open();
  const restarted = createFullAccessManager({superAgent,getConfig:() => state.config});
  state.config = {...config,token:"test-carol"};
  await assert.rejects(restarted.remove(peer),/offline/);
  assert.equal(superAgent.hasFullAccess(peer,scope),true);
  state.config = config;
  const removing = restarted.remove(peer);
  assert.equal(superAgent.hasFullAccess(peer,scope),false);
  await assert.rejects(removing,/offline/);
  assert.equal(open().hasFullAccess(peer,scope),false);
});

test("remote authorization needs a live local grant, current cloud grant and accepted friendship",async t => {
  const {state,superAgent} = await fixture(t);
  const verify = options => verifyAccess({superAgent,peer,scope,config,...options});
  await assert.rejects(verify(),{status:403});
  superAgent.grantFullAccess(peer,{scope});
  await verify();
  await assert.rejects(verify({signal:AbortSignal.abort()}),{status:403});
  await assert.rejects(verify({config:{...config,url:scope.url+"/other"}}),{status:403});
  await assert.rejects(verify({friends:{friends:[]}}),{status:403});
  state.cloud = {granted_by:[profile],granted_to:[]};
  await assert.rejects(verify(),{status:403});
  state.cloud.granted_to.push({...profile,expires_at:new Date(0).toISOString()});
  await assert.rejects(verify(),{status:403});
  state.cloud.granted_to = [profile];
  const pending = verify();
  superAgent.revokeFullAccess(peer,scope);
  superAgent.grantFullAccess(peer,{scope});
  await assert.rejects(pending,{status:403});
});
