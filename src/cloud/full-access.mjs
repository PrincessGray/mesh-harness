import {createHash} from "node:crypto";
import {remoteHost} from "../mesh-tool-definitions.mjs";
import {getCloudHubConfig} from "./config.mjs";
import {changeFullAccess, cloudIdentity, friendAction, hubCapabilities, listFriends, listFullAccess} from "./routing.mjs";

const fail = (status,message) => Object.assign(Error(message),{status});
const denied = () => fail(403,"对方未获本机完全权限授权");
const sameConfig = (a,b) => a?.url === b?.url && a?.token === b?.token;
const revocationKey = (cfg,peer) => createHash("sha256").update(JSON.stringify([cfg.url,peer,cfg.token])).digest("hex");
const accepted = (directory,peer) => directory?.friends?.some(row =>
  row.peer_account_id === peer && row.status === "accepted");

export async function verifyAccess({superAgent,peer,scope,config,signal,friends}) {
  if (!config || config.url !== (scope?.url ?? scope?.hub_url) || signal?.aborted ||
      !superAgent.hasFullAccess(peer,scope)) throw denied();
  const grant = superAgent.fullAccessSignal(peer,scope);
  const guard = signal ? AbortSignal.any([signal,grant]) : grant;
  try {
    const [directory,access] = await Promise.all([
      friends ?? listFriends(config,guard), listFullAccess(config,guard),
    ]);
    const cloud = access.granted_to?.find(row => row.peer_account_id === peer);
    if (guard.aborted || !superAgent.hasFullAccess(peer,scope) || !accepted(directory,peer) ||
        !cloud || (cloud.expires_at != null && !(Date.parse(cloud.expires_at) > Date.now()))) throw denied();
  } catch (error) {
    if (guard.aborted || error.status === 401 || error.status === 403) throw denied();
    throw error;
  }
}

// Scope discovery is local to this server. A token change invalidates its identity
// immediately, even if two different users sign in to the same Hub.
export function createFullAccessManager({superAgent,getConfig = getCloudHubConfig,knownUser = () => null}) {
  const changes = new Map();
  let identity;
  function check(config) {
    if (!sameConfig(getConfig(),config)) throw fail(409,"云端账号已切换，请重试");
  }
  function cachedScope(config) {
    if (!config) return null;
    const id = sameConfig(identity,config) ? identity.account_id : knownUser(config);
    return id ? {url:config.url,account_id:id} : null;
  }
  async function resolveScope(config) {
    const id = await cloudIdentity(config);
    check(config);
    if (!id) throw fail(400,"请先配置云端账号");
    identity = {...config,account_id:id};
    return {url:config.url,account_id:id};
  }
  async function describe() {
    const config = getConfig();
    const capabilities = await hubCapabilities(config).catch(() => ({
      friends:false, direct_super_agent:false, instant_direct:false, full_access:false,
    }));
    const scope = cachedScope(config) ?? (capabilities.full_access ? await resolveScope(config).catch(() => null) : null);
    const result = await superAgent.describe(scope);
    check(config);
    return {...result,capabilities};
  }
  async function list() {
    const config = getConfig();
    const grants = await listFullAccess(config);
    check(config);
    if (!grants.supported) return grants;
    const scope = cachedScope(config) ?? await resolveScope(config);
    const local = new Map(superAgent.listFullAccess(scope).map(row => [row.peer_account_id,row]));
    return {...grants,granted_to:grants.granted_to.map(row => {
      const grant = local.get(row.peer_account_id);
      // The earlier clock controls the effective grant.
      const expires_at = grant?.expires_at && (!row.expires_at || Date.parse(grant.expires_at) < Date.parse(row.expires_at))
        ? grant.expires_at : row.expires_at;
      return {...row,local_enabled:Boolean(grant),expires_at};
    })};
  }
  async function grant(peer,body) {
    if (body?.confirm !== true) throw fail(400,"请确认完全权限风险并传入 confirm: true");
    const config = getConfig();
    if (!config) throw fail(400,"请先配置云端账号");
    remoteHost({host:peer});
    if (changes.has(peer)) throw fail(409,"该联系人的授权正在更新");
    const tx = {config};
    changes.set(peer,tx);
    let staged;
    try {
      const [scope,directory] = await Promise.all([resolveScope(config),listFriends(config)]);
      check(config);
      if (changes.get(peer) !== tx) throw denied();
      if (!accepted(directory,peer)) throw fail(403,"只能向已接受的好友授予完全权限");
      const ttl_sec = body.ttl_sec ?? null;
      staged = superAgent.grantFullAccess(peer,{ttl_sec,scope,pending:true,revocationKey:revocationKey(config,peer)});
      tx.write = changeFullAccess(peer,{method:"PUT",ttl_sec},config);
      const cloud = await tx.write;
      check(config);
      if (changes.get(peer) !== tx || cloud.peer_account_id !== peer || !staged.activate()) throw denied();
      return {...cloud,local_enabled:true};
    } catch (error) {
      staged?.rollback();
      throw error;
    } finally {
      if (changes.get(peer) === tx) changes.delete(peer);
    }
  }
  async function remove(peer,{direction = "granted",unfriend = false} = {}) {
    const config = getConfig();
    if (!config) throw fail(400,"请先配置云端账号");
    remoteHost({host:peer});
    if (direction === "received") return changeFullAccess(peer,{method:"DELETE",received:true},config);
    if (direction !== "granted") throw fail(400,"无效的授权方向");
    const prior = changes.get(peer);
    if (prior && (prior.removing || !sameConfig(config,prior.config))) throw fail(409,"该联系人的授权正在更新");
    const tx = {config,removing:true};
    changes.set(peer,tx);
    try {
      // Kill work synchronously, then order DELETE after any already dispatched PUT.
      // Failure of either remote operation can never restore local permission.
      const offline = superAgent.revokeOffline(peer,revocationKey(config,peer));
      if (!offline) {
        const scope = cachedScope(config) ?? await resolveScope(config).catch(() => null);
        if (scope) superAgent.revokeFullAccess(peer,scope);
      }
      if (prior?.write) await prior.write.catch(() => {});
      if (unfriend) return await friendAction("remove",peer,undefined,config);
      try { return await changeFullAccess(peer,{method:"DELETE"},config); }
      catch (error) {
        if (error.status === 404 && (offline || cachedScope(config))) return {ok:true,supported:false};
        throw error;
      }
    } finally {
      changes.delete(peer);
    }
  }
  return {describe,list,grant,remove};
}
