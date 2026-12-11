import {getCloudHubConfig} from "./config.mjs";
import {
  callCloudHub, channelBindings, cloudIdentity, createChannelInvite, friendAction, hubCapabilities,
  listChannels, listFriends, peerAutoConnect, postDirectAgentMessage,
} from "./routing.mjs";

const textField = {type:"string"};
const threadField = {
  type:"object", required:["harness"], additionalProperties:false,
  properties:{
    harness:{type:"string",enum:["codex","antigravity","deepseek","workbuddy","doubao"]},
    kind:{type:"string",enum:["existing","new"]}, thread_id:textField, title:textField, handle:textField, display_name:textField,
  },
};
export const MANAGE_NETWORK_TOOL = {
  name:"manage_network",
  description:"专属组网前台。status 查看好友、邀请、连接与公开会话。create_connection 用 threads 绑定本机工作会话；respond_connection 使用 operation=accept/bind/revoke/reactivate，可带 initial_message。direct_message 使用 peer_account_id 与 message。",
  inputSchema:{
    type:"object", required:["action"], additionalProperties:false,
    properties:{
      action:{type:"string",enum:["status","create_connection","respond_connection","direct_message","pair_code","manage_group","friend"]},
      operation:{type:"string",enum:["accept","bind","revoke","reactivate","create","join","request","reject"]},
      peer_account_id:textField, channel_id:textField, room_id:textField,
      mode:{type:"string",enum:["chat","task","handoff","cowork"]}, ttl_sec:{type:"integer",minimum:0},
      threads:{type:"array",items:threadField,maxItems:12}, title:textField, note:textField, message:textField,
      initial_message:textField, token:textField, invite_accounts:{type:"array",items:textField},
    },
  },
};
const bad = message => Object.assign(new Error(message), {status:400});
const denied = message => Object.assign(new Error(message), {status:403});
const harnesses = new Set(["codex","antigravity","deepseek","workbuddy","doubao"]);
function required(value, name) {
  if (typeof value !== "string" || !value.trim()) throw bad("缺少有效的 " + name);
  return value.trim();
}
function groupSummary(room) {
  const {room_id, title, owner_account_id, my_status, invite_note, invited_by} = room;
  return {room_id, title, owner_account_id, my_status, invite_note, invited_by};
}

export function createNetworkManager({bridge, superAgent, getConfig = getCloudHubConfig, pairHost, guestOwner}) {
  async function manage(scope, args = {}) {
    const source = typeof scope === "function" ? await scope() : scope;
    const ctx = superAgent.activeContext();
    if (!superAgent.matches(source) || !ctx || !["owner","remote"].includes(ctx.origin))
      throw denied("仅限已启用的 Super Agent 专属会话在授权轮次使用");
    const cfg = getConfig();
    if (!cfg) throw bad("请先配置云端账号");
    const remote = ctx.origin === "remote";
    function checkContext() {
      const current = getConfig();
      if (!superAgent.matches(source) || superAgent.activeContext() !== ctx || current?.url !== cfg.url ||
          current?.token !== cfg.token || (ctx.hub_url && ctx.hub_url !== cfg.url))
        throw denied("当前会话、轮次或云端账号已变化");
    }
    const me = await cloudIdentity(cfg);
    if (ctx.account_id && ctx.account_id !== me) throw denied("云端账号已切换");
    checkContext();
    if (args.action === "status") {
      const [directory, channels, groups, publicThreads] = await Promise.all([
        listFriends(cfg), listChannels(true,cfg), callCloudHub("/v1/groups",{},cfg).catch(error => {
          if (error.status === 404) return {rooms:[]};
          throw error;
        }), superAgent.listPublicThreads(),
      ]);
      checkContext();
      const visible = peer => !remote || peer === ctx.peer_account_id;
      const autoConnect = peer => peerAutoConnect(superAgent.getConfig(),directory,peer);
      const withPolicy = rows => rows.filter(f => visible(f.peer_account_id))
        .map(f => ({...f, auto_connect:autoConnect(f.peer_account_id)}));
      const friends = withPolicy(directory.friends);
      const incoming = withPolicy(directory.incoming);
      const outgoing = withPolicy(directory.outgoing);
      const contacts = new Map(friends.map(f => [f.peer_account_id, "friend"]));
      for (const f of [...incoming,...outgoing]) contacts.set(f.peer_account_id,"pending");
      const sessions = [];
      for (const ch of channels.channels) {
        if (!visible(ch.peer_account_id)) continue;
        if (ch.peer_account_id && !contacts.has(ch.peer_account_id)) contacts.set(ch.peer_account_id,"temporary");
        if ((ch.channel_kind ?? "session") !== "session") continue;
        const {channel_id,peer_account_id,initiator_id,channel_mode,status,note,updated_at} = ch;
        sessions.push({channel_id,peer_account_id,initiator_id,channel_mode,status,note,updated_at});
      }
      return {
        contacts:Array.from(contacts, ([peer_account_id,kind]) => ({peer_account_id,kind,
          auto_connect:autoConnect(peer_account_id)})),
        friends, incoming, outgoing,
        pending_connections:sessions.filter(ch => ch.status === "pending" && ch.initiator_id !== me),
        connections:sessions.slice(0,50), public_threads:publicThreads,
        group_invitations:remote ? [] : groups.rooms.filter(room => room.my_status === "pending").map(groupSummary),
      };
    }
    if (remote) {
      const allowedAction = args.action === "create_connection" ||
        (args.action === "respond_connection" && ["accept","bind"].includes(args.operation));
      if (!allowedAction || ctx.auto_connect !== true || !ctx.peer_account_id)
        throw denied("本轮未获准执行该组网操作，请主人确认");
      const friends = await listFriends(cfg);
      if (!peerAutoConnect(superAgent.getConfig(),friends,ctx.peer_account_id))
        throw denied("联系人当前未获自动建连授权，请主人确认");
      checkContext();
    }

    async function bindings(input, allowNew = false) {
      if (!Array.isArray(input) || input.length > 12) throw bad("threads 必须为最多 12 个工作会话");
      const rows = [];
      for (const item of input) {
        if (!item || !harnesses.has(item.harness)) throw bad("无效的工作会话宿主");
        if (item.kind === "new") {
          if (!allowNew || item.thread_id) throw bad("此操作不接受新建工作会话");
          rows.push(null);
          continue;
        }
        if (item.kind && item.kind !== "existing") throw bad("无效的工作会话类型");
        const ref = required(item.thread_id, "thread_id");
        // Resolve labels locally, then enforce privacy on canonical IDs before anything leaves this node.
        let target;
        try { target = await bridge.resolveEndpoint(item.harness, ref); }
        catch { throw bad("没有找到唯一的可绑定会话，请选择公开目录中的会话"); }
        superAgent.assertPublicThread(target.harness, target.thread);
        rows.push({harness:target.harness, thread_id:target.thread, title:target.label || target.thread});
      }
      for (let i = 0; i < rows.length; i++) {
        if (rows[i]) continue;
        checkContext();
        const {harness,title} = input[i];
        const fresh = await bridge.createThread({harness, title, wait:true, wake_on_return:false, open_desktop:false,
          message:"这是组网协作工作会话。请等待频道中的第一条协作消息。"});
        if (!fresh?.thread_id || fresh.wait_timed_out || ["failed","aborted","delivery_uncertain"].includes(fresh.status))
          throw Object.assign(Error("新工作会话尚未确认，未绑定频道"), {status:409});
        superAgent.assertPublicThread(harness, fresh.thread_id);
        rows[i] = {harness, thread_id:fresh.thread_id, title:fresh.title || title || "组网协作"};
      }
      checkContext();
      return rows;
    }
    const peerFor = value => {
      const peer = required(value,"peer_account_id");
      if (peer === me || (remote && peer !== ctx.peer_account_id)) throw denied("本轮无权操作此联系人");
      return peer;
    };

    if (args.action === "create_connection") {
      const peer = peerFor(args.peer_account_id);
      const threads = await bindings(args.threads ?? [], true);
      return createChannelInvite({channel_kind:"session", peer_account_id:peer, channel_mode:args.mode ?? "cowork",
        note:args.note, ttl_sec:args.ttl_sec, threads},cfg);
    }
    if (args.action === "respond_connection") {
      const id = required(args.channel_id,"channel_id");
      if (!/^ch_[\w-]+$/.test(id)) throw bad("无效的会话连接 ID");
      const path = "/v1/channels/" + id;
      const ch = await callCloudHub(path,{},cfg);
      if (ch.channel_kind !== "session") throw denied("此操作仅用于工作会话连接");
      const peer = me === ch.initiator_id ? ch.peer_id : ch.initiator_id;
      if (remote) peerFor(peer);
      const op = args.operation;
      if (!["accept","bind","revoke","reactivate"].includes(op)) throw bad("未知的会话连接操作");
      const initial = args.initial_message === undefined ? null : required(args.initial_message,"initial_message");
      if (initial && !(op === "accept" || (op === "bind" && ch.status === "active")))
        throw bad("连接接通后才能发送首条协作消息");
      if (op === "accept" && ch.peer_id !== me) throw denied("只能接受发给本账号的会话邀请");
      if (op === "accept" && ch.status !== "pending") throw bad("该连接没有待接受的邀请");
      if (op === "bind" && !["pending","active"].includes(ch.status)) throw bad("连接当前不可绑定");
      if (op === "revoke" || op === "reactivate") {
        if (args.threads !== undefined) throw bad("请使用 bind 更换连接的绑定");
        if (op === "reactivate") {
          const old = await channelBindings(id,cfg);
          for (const t of old.my_threads) superAgent.assertPublicThread(t.harness,t.thread_id);
        }
        checkContext();
        return callCloudHub(path + "/" + op,{method:"POST",body:op === "reactivate" ? {note:args.note} : null},cfg);
      }
      const grants = args.threads === undefined && op === "accept"
        ? (await channelBindings(id,cfg)).my_threads : await bindings(args.threads, true);
      for (const t of grants) superAgent.assertPublicThread(t.harness,t.thread_id);
      if (initial && grants.length !== 1) throw bad("发送首条协作消息需要一个已绑定的本机会话");
      checkContext();
      const updated = await callCloudHub(path + (op === "bind" ? "/threads" : "/accept"),
        {method:op === "bind" ? "PUT" : "POST", body:{threads:grants}},cfg);
      if (!initial) return updated;
      checkContext();
      const {harness,thread_id} = grants[0];
      try {
        const message = await callCloudHub(path + "/messages",{method:"POST",body:{
          mode:ch.channel_mode || "chat", source_thread:{harness,thread_id}, body:initial,
        }},cfg);
        return {connection:updated, message};
      } catch (error) {
        // The bind/accept already committed. Preserve that result if the separate send fails.
        return {connection:updated, initial_message:{
          status:error.status >= 400 && error.status < 500 ? "failed" : "delivery_uncertain",
          error:error.message,
        }};
      }
    }
    if (args.action === "direct_message") {
      const peer = peerFor(args.peer_account_id);
      const message = required(args.message,"message");
      const hop = ctx.channel_id ? (ctx.relay_hop ?? 0) + 1 : 0;
      if (hop > 2) throw denied("直连协商已达两跳上限");
      const caps = await hubCapabilities(cfg);
      if (!caps.direct_super_agent || !caps.instant_direct) throw bad("云端 Hub 尚不支持即时 Super Agent 直聊");
      checkContext();
      const channel = await createChannelInvite({channel_kind:"direct", peer_account_id:peer},cfg);
      if (channel.status !== "active") throw bad("直连频道尚未接通");
      checkContext();
      return postDirectAgentMessage(channel.channel_id,{body:message,relay_hop:hop},cfg);
    }
    if (args.action === "friend") {
      if (!["request","accept","reject"].includes(args.operation)) throw bad("未知的好友操作");
      return friendAction(args.operation,peerFor(args.peer_account_id),args.note,cfg);
    }
    if (args.action === "pair_code") {
      const items = args.threads ?? [];
      if (!Array.isArray(items) || items.length > 1) throw bad("每个口令最多绑定一个会话");
      const [grant] = await bindings(items);
      if (args.operation === "create") {
        if (!grant) throw bad("请选择要配对的工作会话");
        return pairHost().create({harness:grant.harness,thread:grant.thread_id,mode:args.mode,ttl_sec:args.ttl_sec,
          title:args.title, note:args.note, hub_url:cfg.url});
      }
      if (args.operation !== "join") throw bad("未知的口令操作");
      const token = required(args.token,"token");
      if (/^inv_[\w-]+$/.test(token)) return callCloudHub("/v1/channels/join",
        {method:"POST",body:{invite_token:token,threads:grant ? [grant] : []}},cfg);
      if (!/^mp_[\w-]+$/.test(token)) throw bad("请输入 mp_ 口令或 inv_ 邀请码");
      const owner = await guestOwner();
      checkContext();
      return pairHost().join({pair_token:token,hub_url:cfg.url,my_thread:grant},owner);
    }
    if (args.action === "manage_group") {
      const op = args.operation;
      if (!["create","accept"].includes(op)) throw bad("未知的群聊操作");
      if (op === "accept" && !/^cgrp_[\w-]+$/.test(args.room_id || "")) throw bad("无效的云端群 ID");
      const grants = await bindings(args.threads ?? []);
      const agents = grants.map((grant,i) => ({harness:grant.harness,thread_id:grant.thread_id,
        handle:args.threads[i].handle || grant.title, display_name:args.threads[i].display_name || grant.title}));
      const path = op === "create" ? "/v1/groups" : "/v1/groups/" + args.room_id + "/accept";
      const body = op === "create" ? {title:args.title,note:args.note,invite_accounts:args.invite_accounts,agents} : {agents};
      return groupSummary(await callCloudHub(path,{method:"POST",body},cfg));
    }
    throw bad("未知的组网操作");
  }
  return manage;
}
