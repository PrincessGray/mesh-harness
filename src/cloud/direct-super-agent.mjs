import {verifyAccess} from "./full-access.mjs";
import {formatAttachmentsBlock} from "./attachments.mjs";
import {withCloudDb} from "./config.mjs";
import {hubCapabilities, listFriends, peerAutoConnect, postDirectAgentMessage} from "./routing.mjs";
import {addressesLocalAgent} from "./session-room.mjs";

export function isDirectAgentMention(msg, me) {
  const hop = msg.relay_hop ?? 0;
  return msg.channel_kind === "direct" && !msg.response_to && msg.mode === "chat" &&
    (!msg.state || ["delivered","files_ready"].includes(msg.state)) &&
    Number.isSafeInteger(hop) && hop >= 0 && hop < 2 &&
    (msg.sender_type === "human" || (msg.sender_type === "agent" && msg.sender_id !== me)) &&
    addressesLocalAgent(msg, me);
}

// Keep an answer until the Hub acknowledges it. A crash during inference must
// not run the same network-management tools a second time.
function claimDelivery(key) {
  return withCloudDb(db => {
    db.exec(`CREATE TABLE IF NOT EXISTS direct_agent_receipts(
      delivery_key TEXT PRIMARY KEY, status TEXT NOT NULL, reply TEXT, failed INTEGER
    )`);
    if (db.prepare("INSERT OR IGNORE INTO direct_agent_receipts VALUES (?, 'running', NULL, NULL)").run(key).changes)
      return {status:"new"};
    return db.prepare("SELECT status,reply,failed FROM direct_agent_receipts WHERE delivery_key=?").get(key);
  });
}

export async function receiveDirectMention({msg, me, config, signal, superAgent, key, request, retry, loadAttachments, onLog}) {
  if (!superAgent?.getConfig().enabled || !isDirectAgentMention(msg, me)) return;
  if (!(await retry(attempt => hubCapabilities(config, attempt))).direct_super_agent) return;
  const channel = await request("/v1/channels/" + encodeURIComponent(msg.channel_id));
  const members = [channel.initiator_id, channel.peer_id];
  if (channel.channel_kind !== "direct" || channel.channel_id !== msg.channel_id || channel.status !== "active" ||
      !members.includes(me) || !members.includes(msg.sender_id)) return;
  const peer = members.find(id => id && id !== me);
  if (!peer) return;
  const owner = msg.sender_type === "human" && msg.sender_id === me;
  const friends = owner ? null : await retry(attempt => listFriends(config, attempt));
  signal.throwIfAborted();
  const profile = superAgent.getConfig();
  if (!profile.enabled) return;
  const scope = {url:config.url,account_id:me};
  let full = false, grantSignal;
  if (!owner && superAgent.hasFullAccess?.(peer,scope)) {
    grantSignal = AbortSignal.any([signal,superAgent.fullAccessSignal(peer,scope)]);
    try {
      await retry(attempt => verifyAccess({superAgent,peer,scope,config,friends,signal:AbortSignal.any([attempt,grantSignal])}));
      full = true;
    } catch (error) {
      signal.throwIfAborted();
      if (error.status !== 403) throw error;
    }
  }
  const permitted = owner || full || peerAutoConnect(profile, friends, peer);
  const hop = msg.relay_hop ?? 0;
  const delivery = claimDelivery(key);
  if (delivery.status === "done") return;

  // A cached privileged answer must not cross a revoke/re-grant boundary.
  const ready = full ? "ready:" + superAgent.listFullAccess(scope).find(g => g.peer_account_id === peer)?.granted_at : "ready";
  if (delivery.status !== ready && delivery.status !== "ready") {
    let failed = false;
    let reply;
    try {
      if (delivery.status !== "new") throw Error("上一轮处理已中断，为避免重复操作未重新派发");
      const rule = owner
        ? "本机主人指令。可使用 manage_network 匹配工作会话并建立连接。需要对方协商时用 direct_message 定向提及对方 Agent。"
        : full ? "远端来信，full_access: true。可用 manage_network 代办组网和公开工作会话操作（read_thread、send_work、create_work、turn_status）。仍严禁泄露或操作隐私会话、前台自身会话或更改安全配置。"
        : permitted ? "远端来信，已允许与本联系人自动建连。可在授权范围内匹配会话并接通连接。"
          : "远端来信，未授权自动建连。仅推荐本机匹配会话并请主人确认，禁止自动创建或接受连接。";
      const attachments = await loadAttachments();
      signal.throwIfAborted();
      const prompt = [rule, "你的最终简报将发回直连聊天，请勿再次提及或唤醒对方 Agent。",
        JSON.stringify({account_id:me, full_access:full, peer_account_id:peer, channel_id:msg.channel_id, sender_id:msg.sender_id, sender_type:msg.sender_type}),
        msg.body + formatAttachmentsBlock(attachments)].join("\n");
      const result = await superAgent.send(prompt, {
        origin:owner ? "owner" : "remote", full_access:full, auto_connect:permitted, peer_account_id:peer, channel_id:msg.channel_id,
        relay_hop:hop, hub_url:config.url, account_id:me, idempotencyKey:"mesh-direct:" + key, signal:full ? grantSignal : signal,
      });
      if (result.status !== "completed" || typeof result.reply !== "string" || !result.reply.trim())
        throw Error("Super Agent 未返回最终回复");
      reply = result.reply;
    } catch (error) {
      signal.throwIfAborted();
      onLog("[cloud-sse] direct Agent: " + error.message);
      failed = true;
      reply = "Super Agent 未能完成本次请求，请主人在本机查看。";
    }
    withCloudDb(db => db.prepare("UPDATE direct_agent_receipts SET status=?,reply=?,failed=? WHERE delivery_key=?")
      .run(failed ? "ready" : ready,reply, Number(failed), key));
    delivery.reply = reply;
    delivery.failed = failed;
  }
  await retry(async attempt => {
    let sendSignal = attempt;
    if (full && !delivery.failed) {
      const guard = AbortSignal.any([attempt,grantSignal]);
      try {
        await verifyAccess({superAgent,peer,scope,config,signal:guard});
        sendSignal = guard;
      } catch (error) {
        if (error.status !== 403) throw error;
        delivery.failed = true;
        delivery.reply = "完全权限已失效，本轮结果未发送。";
      }
    }
    return postDirectAgentMessage(msg.channel_id, {
      response_to:msg.msg_id, relay_hop:hop + 1, response_failed:Boolean(delivery.failed), body:delivery.reply,
    },config,sendSignal);
  });
  withCloudDb(db => db.prepare("UPDATE direct_agent_receipts SET status='done',reply=NULL,failed=NULL WHERE delivery_key=?").run(key));
}
