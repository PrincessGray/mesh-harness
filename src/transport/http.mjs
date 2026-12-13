import http from "node:http";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { forDisplay, formatMcpResult } from "../core/addresses.mjs";
import { defaultRestartHost } from "../setup.mjs";
import { remoteHost, TOOLS } from "../mesh-tool-definitions.mjs";
import { getCloudHubConfig, setCloudHubConfig, clearCloudHubConfig } from "../cloud/config.mjs";
import { callCloudHub, callRemoteHost, routedTurnStatus, channelScope, listAgentChannels, acceptChannel, reactivateChannel, revokeChannel, joinChannel, setChannelThreads, channelBindings, createChannelInvite, channelMessages, channelFile, cloudIdentity, listChannels, listRoutedThreads, routeMessage } from "../cloud/routing.mjs";
import { createPairHost } from "../cloud/pair.mjs";
import { createGroups } from "../core/groups.mjs";
import { createCloudSseReceiver } from "../cloud/sse.mjs";
import { createSuperAgent } from "../core/super-agent.mjs";
import { createNetworkManager, MANAGE_NETWORK_TOOL } from "../cloud/manage-network.mjs";
import { friendAction, listFriends } from "../cloud/routing.mjs";
import { createFullAccessManager } from "../cloud/full-access.mjs";

async function readJsonBody(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw Object.assign(Error("请求内容超过大小上限"),{status:413});
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

function sendJson(res, status, data, raw = false) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  const result=raw || res.req.headers["x-mesh-view"]==="dashboard"?data:forDisplay(data,{pathOnly:new URL(res.req.url,"http://localhost").searchParams.get("path_only")==="true"});
  res.end(JSON.stringify(result, null, 2));
}

export function createBridgeHttpServer({ bridge, token, enableCloudSse = false, server = http.createServer(), dataDir, superAgentConfigPath, resumePairs = false, restartHost = defaultRestartHost }) {
  const restarting = new Map();
  // HTTP MCP hosts without native identity can use a credential issued for one
  // canonical session by the local administrator. The shared /mcp endpoint
  // never treats an arbitrary tool argument as proof of identity.
  const sessionKey = scope => crypto.createHmac("sha256",token).update("mesh-channel-session:v1:" + scope).digest("base64url");
  function credentialCaller(key) {
    if (!token || !key) return null;
    const [encoded, signature, extra] = String(key).split(".");
    if (!encoded || !signature || extra !== undefined) return null;
    const expected = Buffer.from(sessionKey(encoded));
    const actual = Buffer.from(signature);
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual,expected)) return null;
    try { return JSON.parse(Buffer.from(encoded,"base64url").toString("utf8")); } catch { return null; }
  }
  let pairs, groups, identity;
  function knownUser() {
    const cfg = getCloudHubConfig();
    if (!cfg) return null;
    if (identity?.url === cfg.url && identity.token === cfg.token) return identity.id;
    const sse = cloudSse?.status();
    return sse?.url === cfg.url ? sse.account_id : null;
  }
  async function currentAccount() {
    const cfg = getCloudHubConfig();
    if (!cfg) return null;
    const id = knownUser() || await cloudIdentity(cfg);
    identity = {...cfg, id};
    return id;
  }
  async function guestOwner() {
    const cfg = getCloudHubConfig();
    if (!cfg) return "local";
    const id = await currentAccount();
    const now = getCloudHubConfig();
    if (!id || cfg.url !== now?.url || cfg.token !== now?.token) throw Error("云端账号已切换，请重试");
    return JSON.stringify([cfg.url,id]);
  }
  // Transfer only explicit room membership fields to the cloud. Local directory rows may include cwd or paths.
  async function cloudRoomAgents(members) {
    if (!Array.isArray(members) || members.length > 12) throw Object.assign(Error("无效的群成员列表"),{status:400});
    return Promise.all(members.map(async member => {
      const {member_id, harness, thread_id, display_name, handle, note, status, owner_account_id, owner_user_id} = member;
      if (member.kind === "new" || !thread_id) throw Object.assign(Error("请选择本机已有会话"),{status:400});
      // Existing bindings can still be muted or removed after their native session is archived.
      const endpoint = member_id ? {harness,thread:thread_id} : await bridge.resolveEndpoint(harness,thread_id);
      return {member_id,harness:endpoint.harness,thread_id:endpoint.thread,display_name,handle,note,status,owner_account_id,owner_user_id};
    }));
  }
  const pairHost = () => pairs ??= createPairHost({bridge,dataDir});
  const groupStore = () => groups ??= createGroups({bridge,dataDir,currentUser:() => knownUser() || "local",resume:resumePairs});
  const superAgent = createSuperAgent({
    bridge, configPath:superAgentConfigPath,
    runNetworkAction:(scope, args) => manageNetwork(scope, args),
  });
  const manageNetwork = createNetworkManager({bridge, superAgent, pairHost, guestOwner, getConfig:getCloudHubConfig});
  const fullAccess = createFullAccessManager({superAgent,knownUser});
  if (resumePairs) { pairHost().start(); groupStore(); }
  server.once("close", () => { pairs?.close(); groups?.close(); });
  const dashboardStreams = new Set();
  const cloudSse = enableCloudSse ? createCloudSseReceiver({
    getConfig:getCloudHubConfig, bridge, superAgent, onLog:m => console.error(m),
    enableGroups:true,
    onChannelsChanged(kind="channels", update={}) {
      for (const res of dashboardStreams) {
        if (!res.write("event: "+kind+"\ndata: "+JSON.stringify(update)+"\n\n")) {
          dashboardStreams.delete(res);
          res.end();
        }
      }
    },
  }) : null;
  server.on("request", async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
      const agentApi = /^\/api\/mcp\/(channels|threads|send|turns(?:\/[^/]+)?)$/.exec(url.pathname);
      const pathname = agentApi ? "/api/" + agentApi[1] : url.pathname;
      if(!["localhost","127.0.0.1","[::1]"].includes(url.hostname) || (req.headers.origin && req.headers.origin!==url.origin)||req.headers["sec-fetch-site"]==="cross-site")return sendJson(res,403,{error:"loopback origin required"});

      if (req.method === "GET" && ["/", "/ui"].includes(pathname)) {
        const htmlPath = fileURLToPath(new URL("../ui/index.html", import.meta.url));
        let html = await fs.readFile(htmlPath, "utf8");
        const inject = `<script>window.__BRIDGE_TOKEN__=${JSON.stringify(token || "").replaceAll("<", "\\u003c")};</script>`;
        html = html.replace("</head>", `${inject}\n</head>`);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        return res.end(html);
      }

      if (req.method === "GET" && /^\/ui\/[a-z][a-z0-9-]*\.(?:mjs|css)$/.test(pathname)) {
        try {
          const asset = await fs.readFile(new URL(".." + pathname, import.meta.url));
          const type = pathname.endsWith(".css") ? "text/css" : "text/javascript";
          res.writeHead(200, {"Content-Type":type+"; charset=utf-8","Cache-Control":"no-cache"});
          return res.end(asset);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      const iconPathname = pathname === "/favicon.svg" ? "/icons/mesh.svg" : pathname;
      const iconMatch = iconPathname.match(/^\/icons\/([a-z0-9-]+)\.(svg|png)$/);
      if (req.method === "GET" && iconMatch) {
        const iconPath = fileURLToPath(new URL(`../ui/icons/${iconMatch[1]}.${iconMatch[2]}`, import.meta.url));
        try {
          const icon = await fs.readFile(iconPath);
          res.writeHead(200, {
            "Content-Type": iconMatch[2] === "png" ? "image/png" : "image/svg+xml; charset=utf-8",
            "Cache-Control": "public, max-age=86400",
          });
          return res.end(icon);
        } catch {
          return sendJson(res, 404, { error: "icon not found" });
        }
      }

      if (req.method === "GET" && pathname === "/health") {
        return sendJson(res, 200, {
          ok: true,
          service: "agent-mesh-hub",
          product: "Mesh Harness",
          tools: TOOLS.length,
          harnesses: bridge.listHarnesses ? bridge.listHarnesses() : [{ harness: "codex", online: true }],
          ...(cloudSse ? { cloud_sse: cloudSse.status() } : {}),
        });
      }

      if (pathname === "/mcp") {
        if (req.method === "DELETE") { res.writeHead(204); return res.end(); }
        if (req.method === "GET") { res.writeHead(405, { Allow: "POST, DELETE" }); return res.end(); }
        if (req.method !== "POST") { res.writeHead(405, { Allow: "POST, DELETE" }); return res.end(); }
        const rpc = await readJsonBody(req);
        if (rpc.id === undefined || rpc.id === null) {
          res.writeHead(202);
          return res.end();
        }
        const sessionId = req.headers["mcp-session-id"] || `mesh_${crypto.randomBytes(8).toString("hex")}`;
        const sendRpc = (payload, status = 200) => {
          res.writeHead(status, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Mcp-Session-Id": sessionId,
          });
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...payload }));
        };
        if (rpc.method === "initialize") {
          return sendRpc({
            result: {
              protocolVersion: rpc.params?.protocolVersion || "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "agent-mesh-hub", title: "Mesh Harness", version: "0.1.0" },
            },
          });
        }
        if (rpc.method === "ping") return sendRpc({ result: {} });
        if (rpc.method === "tools/list") return sendRpc({ result: { tools: callerTools() } });
        if (rpc.method === "tools/call") {
          try {
            const name = rpc.params?.name;
            const args = rpc.params?.arguments || {};
            const scope = mcpScope(args);
            const host = remoteHost(args);
            const canAccessHosts = Boolean(token && req.headers.authorization === "Bearer " + token) || Boolean(pinnedScope());
            let result;
            if (name === "manage_network") result = await manageForCaller(args);
            else if (isSuperAgentCaller()) throw Object.assign(Error("专属会话请使用 manage_network"), {status:403});
            else if (host) {
              if (!canAccessHosts) throw Object.assign(Error("远程主机操作需要本机凭据"),{status:403});
              result = await callRemoteHost(host,name,args);
            }
            else if (name === "list_channels") result = await listAgentChannels(scope,args.include_expired);
            else if (name === "list_threads") result = await listRoutedThreads(bridge, args.channel, args, scope,canAccessHosts);
            else if (name === "create_thread") result = await createForCaller(args);
            else if (name === "read_thread") result = await bridge.readThread(args);
            else if (name === "send_message") {
              result = await routeMessage(args, (message) =>
                bridge.sendMessage({ ...args, message, timeoutSec: args.timeout_sec, idempotencyKey: args.idempotency_key }), scope, bridge
              );
            }
            else if (name === "get_turn_status") result = await routedTurnStatus(bridge,{turnId:args.turn_id || null,harness:args.harness || null},scope);
            else if (name === "create_handoff") result = await bridge.createHandoff(args);
            else throw new Error(`未知工具: ${name}`);
            return sendRpc({
              result: {
                content: [{ type: "text", text: JSON.stringify(name === "manage_network" ? result : formatMcpResult(name, result, args), null, 2) }],
                isError: false,
              },
            });
          } catch (err) {
            return sendRpc({
              result: {
                content: [{ type: "text", text: JSON.stringify({ error: err.message || String(err), status:err.status }) }],
                isError: true,
              },
            }, err.status === 403 && (["manage_network","send_message"].includes(rpc.params?.name) ||
              rpc.params?.arguments?.host || String(rpc.params?.arguments?.channel).startsWith("host:") || isSuperAgentCaller()) ? 403 : 200);
          }
        }
        return sendRpc({ error: { code: -32601, message: `Method not found: ${rpc.method}` } });
      }

      if (token) {
        const auth = req.headers.authorization || "";
        if (auth !== `Bearer ${token}`) {
          return sendJson(res, 401, { error: "unauthorized" });
        }
      }

      if (pathname === "/api/mcp/tools" && req.method === "GET")
        return sendJson(res, 200, {tools:callerTools()}, true);
      if (pathname === "/api/mcp/manage-network" && req.method === "POST")
        return sendJson(res, 200, await manageForCaller(await readJsonBody(req)), true);
      if (isSuperAgentCaller()) return sendJson(res, 403, {error:"专属会话请使用 manage_network"});

      if (pathname === "/api/full-access" && req.method === "GET")
        return sendJson(res, 200, await fullAccess.list(), true);
      const grant = /^\/api\/full-access\/([^/]+)$/.exec(pathname);
      if (grant && (req.method === "POST" || req.method === "DELETE")) {
        const peer = decodeURIComponent(grant[1]);
        const result = req.method === "POST"
          ? await fullAccess.grant(peer,await readJsonBody(req))
          : await fullAccess.remove(peer,{direction:url.searchParams.get("direction") ?? "granted"});
        return sendJson(res, 200, result, true);
      }
      if (pathname === "/api/super-agent/config" && req.method === "GET")
        return sendJson(res, 200, await fullAccess.describe(), true);
      if (pathname === "/api/super-agent/config" && req.method === "POST")
        return sendJson(res, 200, await superAgent.configure(await readJsonBody(req)), true);
      if (pathname === "/api/super-agent/send" && req.method === "POST") {
        const {message} = await readJsonBody(req);
        return sendJson(res, 200, await superAgent.send(message), true);
      }
      if (pathname === "/api/super-agent/rollover" && req.method === "POST")
        return sendJson(res, 200, await superAgent.rollover(), true);
      if (pathname === "/api/friends" && req.method === "GET")
        return sendJson(res, 200, await listFriends(), true);
      if (pathname === "/api/friends/request" && req.method === "POST") {
        const {peer_account_id, note} = await readJsonBody(req);
        return sendJson(res, 200, await friendAction("request", peer_account_id, note), true);
      }
      const friend = /^\/api\/friends\/([^/]+)(?:\/(accept|reject))?$/.exec(pathname);
      if (friend?.[2] && req.method === "POST")
        return sendJson(res, 200, await friendAction(friend[2], decodeURIComponent(friend[1])), true);
      if (friend && !friend[2] && req.method === "DELETE")
        return sendJson(res, 200, await fullAccess.remove(decodeURIComponent(friend[1]),{unfriend:true}), true);

      const remote = /^\/api\/remote\/([^/]+)\/(threads|send|threads\/([^/]+)\/messages|turns\/([^/]+))$/.exec(pathname);
      if (remote) {
        const peer = decodeURIComponent(remote[1]);
        const query = Object.fromEntries(url.searchParams);
        const invoke = async (op, args) => sendJson(res,200,await callRemoteHost(peer,op,args),true);
        if (req.method === "GET") {
          if (remote[2] === "threads") return await invoke("list_threads",query);
          if (remote[3]) return await invoke("read_thread",{...query,thread:decodeURIComponent(remote[3])});
          if (remote[4]) return await invoke("get_turn_status",{turn_id:decodeURIComponent(remote[4])});
        }
        if (req.method === "POST" && ["send","threads"].includes(remote[2]))
          return await invoke(remote[2] === "send" ? "send_message" : "create_thread",await readJsonBody(req));
        return sendJson(res,405,{error:"不支持的远程操作"});
      }

      if (pathname === "/api/host-restarts" && req.method === "GET") {
        return sendJson(res, 200, {pending:bridge.listHostRestarts?.() ?? []}, true);
      }
      const hostAction = /^\/api\/host-restarts\/([a-z0-9_-]+)\/(restart|dismiss)$/.exec(pathname);
      if (hostAction && req.method === "POST") {
        if (!token) return sendJson(res, 403, {error:"操作宿主需要本机管理员凭据"});
        const [, harness, action] = hostAction;
        const {created_at: version} = await readJsonBody(req);
        const pending = bridge.listHostRestarts();
        const current = pending.find(item => item.harness === harness);
        if (!current) return sendJson(res, 200, {ok:true, applied:false, pending}, true);
        if (version !== undefined && version !== current.created_at) {
          return sendJson(res, 409, {error:"工作区提醒已更新，请查看最新提醒。"});
        }
        let inflight = restarting.get(harness);
        if (inflight && (action === "dismiss" || inflight.version !== current.created_at)) {
          return sendJson(res, 409, {error:"宿主正在重启，请稍候。"});
        }
        if (action === "dismiss") {
          return sendJson(res, 200, {ok:true, applied:true, pending:bridge.dismissHostRestart(harness, current.created_at)}, true);
        }
        if (!inflight) {
          const job = Promise.resolve().then(() => restartHost(harness, {waitForExit:true})).then(result => {
            if (result?.status !== "restarted") {
              const messages = {unsupported:"当前平台尚未注册此宿主的重启方式。", not_running:"宿主当前未运行，请打开后再试。"};
              throw Object.assign(Error(messages[result?.status] || "宿主重启失败，请稍后重试。"), {status:result?.status === "unsupported" ? 501 : 503});
            }
            bridge.dismissHostRestart(harness, current.created_at, {restarted:true});
          }).finally(() => restarting.delete(harness));
          inflight = {version:current.created_at, job};
          restarting.set(harness, inflight);
        }
        await inflight.job;
        return sendJson(res, 200, {ok:true, applied:true, pending:bridge.listHostRestarts()}, true);
      }

      if (req.method === "GET" && pathname === "/api/harnesses") {
        return sendJson(res, 200, { harnesses: bridge.listHarnesses ? bridge.listHarnesses() : [{ harness: "codex", online: true }] });
      }

      if (pathname === "/api/pair/create" && req.method === "POST") {
        return sendJson(res,201,await pairHost().create(await readJsonBody(req)),true);
      }
      if (pathname === "/api/pair/join" && req.method === "POST") {
        const input = await readJsonBody(req);
        return sendJson(res,201,await pairHost().join(input,await guestOwner()),true);
      }
      if (pathname === "/api/pair/guests" && req.method === "GET")
        return sendJson(res,200,{pairs:pairHost().listGuests(await guestOwner())},true);
      if (pathname === "/api/pair" && req.method === "GET") {
        const cfg = getCloudHubConfig(), accountId = knownUser();
        const guests = !cfg ? pairHost().listGuests("local") : accountId ? pairHost().listGuests(JSON.stringify([cfg.url,accountId])) : [];
        return sendJson(res,200,{pairs:[...pairHost().list(),...guests]},true);
      }
      const guest = /^\/api\/pair\/(guest_[\w-]+)(\/messages)?$/.exec(pathname);
      if (guest) {
        const owner = await guestOwner(), id = guest[1];
        if (guest[2] && req.method === "POST")
          return sendJson(res,201,await pairHost().postGuest(id,owner,await readJsonBody(req)),true);
        if (guest[2] && req.method === "GET") {
          const controller = new AbortController();
          res.once("close", () => controller.abort());
          const messages = await pairHost().guestMessages(id,owner,Number(url.searchParams.get("after") || 0),
            Number(url.searchParams.get("wait") || 0),controller.signal);
          if (!res.destroyed) return sendJson(res,200,{messages},true);
          return;
        }
        if (!guest[2] && req.method === "DELETE") return sendJson(res,200,await pairHost().removeGuest(id,owner),true);
      }
      const pair = /^\/api\/pair\/([\w-]+)$/.exec(pathname);
      if (pair && req.method === "DELETE") return sendJson(res,200,await pairHost().remove(pair[1]),true);

      if (pathname === "/api/groups") {
        if (req.method === "GET") {
          const rooms=groupStore().list().map(room=>({...room,scope:"local"}));
          if(!getCloudHubConfig()) return sendJson(res,200,{rooms},true);
          try {const remote=await callCloudHub("/v1/groups");return sendJson(res,200,{rooms:[...rooms,...remote.rooms]},true);}
          catch(e){return sendJson(res,200,{rooms,cloud_error:e.message},true);}
        }
        if (req.method === "POST") {
          const input = await readJsonBody(req);
          if (input.scope==="cloud" || input.invite_accounts?.length) {
            const {title, max_agents_per_user, max_total_agents, max_agent_hops, default_target, unmentioned_policy, note, invite_accounts} = input;
            const agents = await cloudRoomAgents(input.agents ?? input.members ?? []);
            const body = {title, max_agents_per_user, max_total_agents, max_agent_hops, default_target, unmentioned_policy, note, invite_accounts, agents};
            return sendJson(res,201,await callCloudHub("/v1/groups",{method:"POST",body}),true);
          }
          if (!input.users && !knownUser() && getCloudHubConfig()) {
            // An unavailable cloud identity must not prevent creating a local room.
            await currentAccount().catch(() => null);
          }
          return sendJson(res,201,await groupStore().createWithThreads(input),true);
        }
      }
      const cloudGroup = /^\/api\/groups\/(cgrp_[\w-]+)(?:\/(accept|decline|invite|agents|messages|dissolve))?$/.exec(pathname);
      if (cloudGroup) {
        const [ ,id,section ]=cloudGroup;
        const path="/v1/groups/"+id+(section?"/"+section:"")+url.search;
        const body=["POST","PATCH","PUT"].includes(req.method) ? await readJsonBody(req) : null;
        if (body && (section==="accept" || section==="agents") && body.agents !== undefined) body.agents=await cloudRoomAgents(body.agents);
        const data=await callCloudHub(path,{method:req.method,body});
        return sendJson(res,req.method==="POST" && section==="messages"?201:200,data,true);
      }
      const group = /^\/api\/groups\/([\w-]+)(?:\/(messages|members)(?:\/([^/]+))?)?$/.exec(pathname);
      if (group) {
        const [,id,section,member] = group;
        const store = groupStore();
        if (!section && req.method === "GET") return sendJson(res,200,store.detail(id),true);
        if (section === "messages" && !member) {
          if (req.method === "GET") {
            const { running_members,queued_members,roster_version,relay_paused }=store.detail(id);
            const after=Number(url.searchParams.get("after") ?? 0), limit=Number(url.searchParams.get("limit") ?? 100);
            return sendJson(res,200,{messages:store.messages(id,after,limit),running_members,queued_members,roster_version,relay_paused},true);
          }
          if (req.method === "POST") {
            const message=store.post(id,await readJsonBody(req));
            const {running_members,queued_members}=store.detail(id);
            return sendJson(res,201,{...message,running_members,queued_members},true);
          }
        }
        if (section === "members" && !member && req.method === "POST") {
          const input=await readJsonBody(req);
          return sendJson(res,201,await store.lock(id,()=>store.addMember(id,input)),true);
        }
        if (section === "members" && member && ["PATCH","DELETE"].includes(req.method)) {
          const changes=req.method==="DELETE"?{status:"removed"}:await readJsonBody(req);
          return sendJson(res,200,await store.lock(id,()=>store.updateMember(id,decodeURIComponent(member),changes)),true);
        }
        if (!section && req.method === "PATCH") {
          const changes=await readJsonBody(req);
          return sendJson(res,200,await store.lock(id,()=>store.patch(id,changes)),true);
        }
        if (!section && req.method === "DELETE") return sendJson(res,200,await store.lock(id,()=>store.remove(id)),true);
      }

      if (pathname === "/api/cloud-account" && req.method === "GET") {
        return sendJson(res,200,{account_id:await currentAccount()},true);
      }
      if (pathname === "/api/cloud-account" && req.method === "POST") {
        const input = await readJsonBody(req);
        const base = new URL(input.url);
        if (!["http:","https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash)
          throw new Error("请输入有效的 Hub 地址");
        const cfg = {url:base.href.replace(/\/+$/,""), token:String(input.token || "").trim()};
        if (!cfg.token) throw new Error("请输入账号 Token");
        const id = await cloudIdentity(cfg);
        const saved = setCloudHubConfig(cfg);
        identity = {...cfg,id};
        pairs?.start();
        cloudSse?.reload();
        return sendJson(res,200,{...saved,account_id:id},true);
      }
      if (req.method === "GET" && pathname === "/api/cloud-config") {
        const cfg = getCloudHubConfig();
        return sendJson(res, 200, { configured: Boolean(cfg), url: cfg?.url || null });
      }
      if (req.method === "POST" && pathname === "/api/cloud-config") {
        const saved = setCloudHubConfig(await readJsonBody(req));
        pairs?.start();
        cloudSse?.reload();
        return sendJson(res, 200, saved);
      }
      if (req.method === "DELETE" && pathname === "/api/cloud-config") {
        const cleared = clearCloudHubConfig();
        identity = null;
        pairs?.start();
        cloudSse?.reload();
        return sendJson(res, 200, cleared);
      }

      // Signal a directory refresh only. The authenticated list API remains the source of channel data.
      if (pathname === "/api/channels/events" && req.method === "GET") {
        if (!cloudSse) { res.writeHead(204).end(); return; }
        res.writeHead(200, {"Content-Type":"text/event-stream","Cache-Control":"no-store"});
        res.write(": ready\n\n");
        dashboardStreams.add(res);
        res.once("close", () => dashboardStreams.delete(res));
        return;
      }
      if (pathname === "/api/channels/join" && req.method === "POST")
        return sendJson(res,200,await joinChannel(await readJsonBody(req)),true);
      if (req.method === "POST" && pathname === "/api/mcp/session") {
        if (!token) return sendJson(res,403,{error:"签发会话凭据需要本机管理员身份"});
        const args = await readJsonBody(req);
        const caller = await bridge.resolveEndpoint(args.source_harness,args.source_thread);
        const encoded = Buffer.from(JSON.stringify({source_harness:caller.harness,source_thread:caller.thread})).toString("base64url");
        return sendJson(res,201,{session_token:encoded + "." + sessionKey(encoded)},true);
      }
      function pinnedCaller() {
        const auth = req.headers.authorization;
        const trusted = Boolean(token && auth === `Bearer ${token}`);
        if (trusted && req.headers["x-mesh-native-source"] !== undefined) {
          try { return JSON.parse(Buffer.from(req.headers["x-mesh-native-source"], "base64url").toString("utf8")); }
          catch { return null; }
        }
        return credentialCaller(trusted ? req.headers["x-mesh-session-key"] : auth?.replace(/^Bearer /, ""));
      }
      function pinnedScope() {
        const caller = pinnedCaller();
        return caller?.source_harness && caller.source_thread
          ? {harness:caller.source_harness, thread_id:caller.source_thread} : null;
      }
      function isSuperAgentCaller() {
        const scope = pinnedScope();
        return scope && superAgent.matches(scope);
      }
      function callerTools() {
        return isSuperAgentCaller() ? [MANAGE_NETWORK_TOOL] : TOOLS;
      }
      async function manageForCaller(args) {
        const scope = pinnedScope();
        if (!scope || !superAgent.matches(scope) ||
            (args.source_harness != null && args.source_harness !== scope.harness) ||
            (args.source_thread != null && args.source_thread !== scope.thread_id))
          throw Object.assign(Error("仅当前已绑定的 Super Agent 专属会话可以管理组网"), {status:403});
        return manageNetwork(scope, args);
      }
      function mcpScope(args) {
        const auth = req.headers.authorization;
        const trustedHost = Boolean(token && auth === `Bearer ${token}`);
        const native = req.headers["x-mesh-native-source"];
        const sessionKey = req.headers["x-mesh-session-key"];
        return channelScope(bridge, args, pinnedCaller(), {allowDeclaredSource:trustedHost && native === undefined && sessionKey === undefined});
      }
      async function createForCaller(args) {
        const auth = req.headers.authorization;
        const trustedHost = Boolean(token && auth === `Bearer ${token}`);
        const pinned = trustedHost
          ? req.headers["x-mesh-native-source"] !== undefined || req.headers["x-mesh-session-key"] !== undefined
          : Boolean(credentialCaller(auth?.replace(/^Bearer /, "")));
        if (!pinned) return bridge.createThread(args);
        const caller = await mcpScope(args)();
        if (!caller) throw Error("无法核实创建请求的来源会话");
        return bridge.createThread({...args, source_harness: caller.harness, source_thread: caller.thread_id});
      }
      function transportScope(args) {
        return agentApi ? mcpScope(args) : undefined;
      }

      const invite = /^\/api\/channels\/(ch_[\w-]+)(?:\/(accept|reactivate|revoke))?$/.exec(pathname);
      if (invite && req.method === "POST" && invite[2] === "accept")
        return sendJson(res,200,await acceptChannel(invite[1],await readJsonBody(req)),true);
      if (invite && req.method === "POST" && invite[2] === "reactivate")
        return sendJson(res,200,await reactivateChannel(invite[1],await readJsonBody(req)),true);
      if (invite && ((req.method === "DELETE" && !invite[2]) || (req.method === "POST" && invite[2] === "revoke")))
        return sendJson(res,200,await revokeChannel(invite[1]),true);
      const bindings = /^\/api\/channels\/(ch_[\w-]+)\/threads$/.exec(pathname);
      if (bindings && req.method === "PUT") return sendJson(res,200,await setChannelThreads(bindings[1],(await readJsonBody(req)).threads),true);
      if (bindings && req.method === "GET") {
        return sendJson(res, 200, await channelBindings(bindings[1]), true);
      }
      if (req.method === "POST" && pathname === "/api/channels") {
        return sendJson(res, 201, await createChannelInvite(await readJsonBody(req)), true);
      }

      const file = /^\/api\/channels\/(ch_[\w-]+)\/files\/([a-f0-9]{64})$/.exec(pathname);
      if (file && req.method === "GET") {
        const bytes = await channelFile(file[1],file[2]);
        res.writeHead(200, {"Content-Type":"application/octet-stream","Content-Disposition":"attachment",
          "Content-Length":bytes.length,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
        return res.end(bytes);
      }
      const channel = /^\/api\/channels\/(ch_[\w-]+)\/messages$/.exec(pathname);
      if (channel && req.method === "GET") {
        return sendJson(res,200,await channelMessages(channel[1],url.searchParams.get("since") || "0",url.searchParams.get("limit") || "100"),true);
      }

      if (req.method === "GET" && pathname === "/api/channels") {
        const inc = url.searchParams.get("include_expired") === "1" || url.searchParams.get("include_expired") === "true";
        const scope = transportScope(Object.fromEntries(url.searchParams));
        return sendJson(res, 200, scope ? await listAgentChannels(scope,inc) : await listChannels(inc));
      }

      if (req.method === "GET" && pathname === "/api/threads") {
        const data = await listRoutedThreads(bridge, url.searchParams.get("channel"), {
          localDirectoryOnly: url.searchParams.get("directory") === "dashboard" && !getCloudHubConfig(),
          harness: url.searchParams.get("harness") || null,
          query: url.searchParams.get("query") || "",
          limit: url.searchParams.get("limit") ?? undefined,
          offset: url.searchParams.get("offset") ?? undefined,
          include_internal: url.searchParams.get("include_internal") === "true",
        }, transportScope(Object.fromEntries(url.searchParams)));
        return sendJson(res, 200, data);
      }

      if (req.method === "POST" && pathname === "/api/threads") {
        return sendJson(res, 201, await createForCaller(await readJsonBody(req)));
      }

      const readMatch = pathname.match(/^\/api\/threads\/([^/]+)\/messages$/);
      if (req.method === "GET" && readMatch) {
        const data = await bridge.readThread({
          harness: url.searchParams.get("harness") || "codex",
          thread: decodeURIComponent(readMatch[1]),
          limit: url.searchParams.get("limit") ?? undefined,
          start: url.searchParams.get("start") ?? undefined,
          before: url.searchParams.get("before") ?? undefined,
          query: url.searchParams.get("query") ?? "",
          path_only: url.searchParams.get("path_only") === "true",
        });
        return sendJson(res, 200, data);
      }

      if (req.method === "POST" && pathname === "/api/send") {
        const body = await readJsonBody(req, 28 * 1024 * 1024);
        const mode = body.mode || "task";
        const data = await routeMessage(body, (message) =>
          bridge.send({
            harness: body.harness,reply_to:body.reply_to,
            thread: body.thread,
            message,
            source_harness:body.source_harness,source_thread:body.source_thread,
            external_source: body.external_source || null,
            mode,
            handoffId: body.handoff_id ?? body.handoffId ?? null,
            wait: body.wait, wake: body.wake, wake_on_return: body.wake_on_return,
            timeoutSec: body.timeout_sec ?? body.timeoutSec ?? 900,
            idempotencyKey: body.idempotency_key ?? body.idempotencyKey ?? null,
            cwd: body.cwd ?? null,
          }), transportScope(body), bridge
        );
        return sendJson(res, 200, data);
      }

      if (req.method === "GET" && pathname === "/api/handoffs") {
        const limit = Number(url.searchParams.get("limit") || 30);
        return sendJson(res, 200, await bridge.listHandoffs({ limit }));
      }

      const hoMatch = pathname.match(/^\/api\/handoffs\/([^/]+)$/);
      if (req.method === "GET" && hoMatch) {
        return sendJson(res, 200, await bridge.getHandoff(decodeURIComponent(hoMatch[1])));
      }

      if (req.method === "POST" && pathname === "/api/handoffs") {
        const body = await readJsonBody(req);
        const result = await bridge.createHandoff({
          title: body.title,
          summary: body.summary,
          next_step: body.next_step || "",
          docs: body.docs,
          dialogue: body.dialogue,
          from_harness: body.from_harness,
          to_harness: body.to_harness || body.harness || "codex",
          source_thread: body.source_thread || null,
          target_thread: body.target_thread || body.thread || null,
          dispatch: body.dispatch !== false,
          wait: body.wait, wake: body.wake,
        });
        return sendJson(res, 200, result);
      }

      if (req.method === "GET" && pathname === "/api/turns") {
        return sendJson(res, 200, await routedTurnStatus(bridge,{harness:url.searchParams.get("harness") || null},transportScope(Object.fromEntries(url.searchParams))));
      }

      const turnMatch = pathname.match(/^\/api\/turns\/([^/]+)$/);
      if (req.method === "GET" && turnMatch) {
        return sendJson(
          res,
          200,
          await routedTurnStatus(bridge,{turnId:decodeURIComponent(turnMatch[1]),harness:url.searchParams.get("harness") || null},transportScope(Object.fromEntries(url.searchParams)))
        );
      }

      return sendJson(res, 404, { error: "not_found", pathname });
    } catch (err) {
      if (res.destroyed) return;
      return sendJson(res, Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 400, { error: err.message || String(err) });
    }
  });

  if (cloudSse) {
    if (server.listening) cloudSse.start();
    else server.once("listening", () => cloudSse.start());
    server.on("close", () => cloudSse.close());
  }
  return server;
}
