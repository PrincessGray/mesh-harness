/**
 * Unified Multi-Harness Router (Harness-Agnostic Agent Hub)
 * 对外提供统一的会话与交接操作：
 *  1. listThreads   (支持 harness 参数，省略时汇总本机已检测到的全部 Harness)
 *  2. readThread    (支持 harness + thread)
 *  3. sendMessage   (支持 harness + thread + mode: chat|task|cowork|handoff + wait)
 *  4. getTurnStatus (统一轮询任意 Harness 的 turn_id)
 *  5. createHandoff / listHandoffs / getHandoff (统一文档+对话索引交接包)
 */

import { createWorkspace } from "./create-workspace.mjs";
import { createHostRestarts, workspaceReloadNotice } from "./host-restarts.mjs";
import { routeHeader } from "./addresses.mjs";
import { createCodexBridge } from "./core.mjs";
import { createAntigravityAdapter } from "./adapters/antigravity.mjs";
import { createDeepSeekAdapter } from "./adapters/deepseek.mjs";

import { createWorkBuddyAdapter } from "./adapters/workbuddy.mjs";
import { createDoubaoAdapter } from "./adapters/doubao.mjs";
import { COWORK_NOTICE, deliveryPolicy } from "./mesh-modes.mjs";
import { hasRoutingActivity } from "./active-turns.mjs";
import { createChannelTurns } from "./channel-turns.mjs";
import { createRecordedTurns } from "./recorded-turns.mjs";

const ALIASES = {
  workbuddy: "workbuddy",
  doubao: "doubao",
  "豆包工作": "doubao",
  codex: "codex",
  oai: "codex",
  openai: "codex",
  antigravity: "antigravity",
  agy: "antigravity",
  gemini: "antigravity",
  deepseek: "deepseek",
  dsh: "deepseek",
};

export function normalizeHarness(name) {
  if (!name) return null;
  const key = ALIASES[String(name).trim().toLowerCase()];
  if (!Object.hasOwn(ALIASES, String(name).trim().toLowerCase())) throw new Error(`未知或暂未接入的 harness: ${name}（当前支持: codex, antigravity, deepseek, workbuddy, doubao）`);
  return key;
}

export function createAgentHub(options = {}) {
  const recorded = createRecordedTurns(options);
  const restarts = createHostRestarts(options);
  const channels = createChannelTurns(options);
  const codex = options.codexBridge || createCodexBridge(options);
  const antigravity = options.antigravityAdapter || createAntigravityAdapter(options);

  const adapters = {
    codex: {
      name: "codex", harnessLabel: "Codex", workspaceReload: "restart_required",
      isAvailable: () => true,
      listThreads: async (args) => {
        const res = await codex.listThreads(args);
        return {
          ...res,
          threads: (res.threads || []).map((t) => ({ ...t, harness: "codex" })),
        };
      },
      createThread: args => codex.createThread(args),
      resolveThread: (reference, options) => codex.resolveThread(reference, options),
      readThread: async (args) => ({ harness: "codex", ...(await codex.readThread(args)) }),
      send: async (args) => ({ harness: "codex", ...(await codex.send(args)) }),
      getTurnStatus: (args) => {
        const res = codex.getTurnStatus(args);
        if (res?.turns) {
          return { turns: res.turns.map((t) => ({ harness: "codex", ...t })) };
        }
        return res ? { harness: "codex", ...res } : null;
      },
      pendingReturns:()=>codex.pendingReturns(), markReturn:(id,t)=>codex.markReturn(id,t),
      close: () => codex.close(),
    },
    antigravity,
    workbuddy: options.workbuddyAdapter || createWorkBuddyAdapter(options),
    doubao: options.doubaoAdapter || createDoubaoAdapter(options),
    deepseek: options.deepseekAdapter || createDeepSeekAdapter(options),
    ...options.adapters,
  };

  function registeredHarness(name) {
    const key = String(name ?? "").trim().toLowerCase();
    return Object.hasOwn(adapters,key) ? key : normalizeHarness(name);
  }

  function listHarnesses() {
    return Object.values(adapters)
      .filter((a) => a.isAvailable())
      .map((a) => ({harness:a.name,online:true,...(a.transportOnline && {transport_online:a.transportOnline()})}));
  }

  async function collectRelatedKeys() {
    const byId = new Set(), byTitle = new Set();
    const add = (host, id, title) => {
      const h = host ? String(host).toLowerCase() : "";
      if (!h) return;
      if (id) byId.add(`${h}:${String(id).toLowerCase()}`);
      if (title) byTitle.add(`${h}#${String(title).trim()}`);
    };
    for (const ep of recorded.related()) add(ep.harness, ep.thread, ep.label);
    for (const adapter of Object.values(adapters)) {
      if (!adapter.isAvailable?.()) continue;
      try {
        const res = adapter.getTurnStatus?.({});
        for (const t of res?.turns || []) {
          const th = t.harness || adapter.name;
          add(th, t.thread_id, t.title || t.route?.to?.label);
          if (t.source?.harness) add(t.source.harness, t.source.thread, t.source.title || t.route?.from?.label);
          if (t.route?.from) add(t.route.from.harness, t.route.from.thread, t.route.from.label);
          if (t.route?.to) add(t.route.to.harness, t.route.to.thread, t.route.to.label);
        }
      } catch {
        // ignore adapter ledger errors
      }
    }
    try {
      const ho = await codex.listHandoffs?.({ limit: 100 });
      for (const h of ho?.handoffs || []) {
        add(h.from_harness, h.source_thread, h.source_title);
        add(h.to_harness, h.target_thread, h.target_title);
      }
    } catch {
      // ignore handoff index errors
    }
    return { byId, byTitle };
  }

  function applyRelatedPriority(rows, fallbackHarness, related) {
    return rows
      .map((row) => {
        const h = String(row.harness || fallbackHarness || "").toLowerCase();
        const isRelated =
          (row.thread_id && related.byId.has(`${h}:${String(row.thread_id).toLowerCase()}`)) ||
          (row.title && related.byTitle.has(`${h}#${String(row.title).trim()}`));
        return isRelated ? { ...row, related: true } : row;
      })
      .sort((a, b) => {
        const ra = a.related ? 1 : 0;
        const rb = b.related ? 1 : 0;
        if (ra !== rb) return rb - ra;
        return String(b.updated_at || "").localeCompare(String(a.updated_at || ""));
      });
  }

  async function listThreads({ harness = null, query = "", limit, offset = 0, include_internal = false, localDirectoryOnly = false } = {}) {
    const h = registeredHarness(harness);
    const related = await collectRelatedKeys();
    const start = Math.max(0, Number(offset) || 0);
    if (h) {
      const res = await adapters[h].listThreads({ query, offset: 0, include_internal, localDirectoryOnly });
      const ordered = applyRelatedPriority(res.threads || [], h, related);
      const count = limit === undefined ? ordered.length : Math.max(1, Number(limit) || 30);
      const page = ordered.slice(start, start + count);
      return {
        ...res,
        total: ordered.length,
        offset: start,
        next_offset: start + page.length < ordered.length ? start + page.length : null,
        threads: page,
      };
    }
    const available = Object.values(adapters).filter((a) => a.isAvailable());
    const results = await Promise.all(
      available.map((a) => a.listThreads({ query, offset: 0, include_internal, localDirectoryOnly }))
    );
    const merged = applyRelatedPriority(
      results.flatMap((r) => r.threads || []),
      null,
      related
    );
    const count = limit === undefined ? merged.length : Math.max(1, Number(limit) || 30);
    const page = merged.slice(start, start + count);
    return {
      total: merged.length,
      harnesses: available.map((a) => a.name),
      offset: start,
      next_offset: start + page.length < merged.length ? start + page.length : null,
      threads: page,
    };
  }

  async function createThread({ harness, source_harness, source_thread, wake_on_return, ...args } = {}, beforeDispatch) {
    const host = registeredHarness(harness);
    const adapter = adapters[host];
    const create = (args.empty === true && adapter?.createEmptyThread) || adapter?.createThread;
    if (!create) throw Error("新建持久会话仅支持 harness=codex、antigravity、deepseek 或已登录官方 CLI 的 doubao；workbuddy 提供手动创建入口");

    const from = source_harness !== undefined || source_thread !== undefined
      ? await endpoint(source_harness, source_thread, true) : null;
    const source = from && {harness: from.harness, thread: from.thread, title: from.label};
    if (adapter.workspaceReload === "immediate" || adapter.workspaceReload === "restart_required") {
      const workspace = await createWorkspace(args.cwd, from, options.defaultWorkspace);
      args.cwd = workspace.cwd;
      // A native project ID is only meaningful inside the originating Harness.
      delete args.project_id;
      if (from?.harness === host && workspace.project_id) args.project_id = workspace.project_id;
    }
    if (from && !args.empty && typeof args.message === "string" && args.message.trim() && !/^\s*来源：/u.test(args.message)) {
      const body = args.message;
      if (args.title === undefined) {
        if (host === "codex") args.title = Array.from(body.trim().replace(/\s+/gu, " ")).slice(0, 80).join("");
        if (host === "antigravity") args.title = body.trim().slice(0, 40);
      }
      args.message = routeHeader({from}) + "\n\n" + body;
    }
    const policy = deliveryPolicy({mode: "task", wait: args.wait, wake_on_return});
    beforeDispatch?.();
    const result = await create.call(adapter, {...args, source, suppressReturn: !source || !policy.wake_on_return});
    if (!result?.workspace_registration) return result;
    const {workspace_registration: registration, ...receipt} = result;
    const notice = workspaceReloadNotice({...adapter, name:host}, registration, args.cwd);
    if (notice) {
      receipt.restart_recommended = {harness:host, workspace_name:notice.workspace_name, reason:notice.reason};
      if (!registration.published) {
        try { restarts.record(notice); }
        catch (error) {
          // The chat already exists; keep its ID even if the dashboard store is unavailable.
          receipt.restart_notice_error = "无法保存待重启提示：" + error.message;
        }
      }
    }
    return receipt;
  }

  async function readThread({ harness = "codex", ...rest } = {}) {
    const h = registeredHarness(harness) || "codex";
    return adapters[h].readThread(rest);
  }

  async function endpoint(harness, reference, includeWorkspace = false) {
    const host=registeredHarness(harness);
    if(!host || !reference)throw Error("跨端投递需要来源和目标的宿主与会话标题");
    const row=await adapters[host].resolveThread(reference, {workspace:includeWorkspace});
    return {harness:host,thread:row.thread_id,label:row.label || row.title || row.thread_id,
      ...(includeWorkspace && {cwd:row.cwd, project_id:row.project_id})};
  }

  async function resolveRoute(fromHarness,fromThread,toHarness,toThread) {
    const [from,to]=await Promise.all([endpoint(fromHarness,fromThread),endpoint(toHarness,toThread)]);
    if(from.harness===to.harness && from.thread===to.thread)throw Error("来源与目标是同一会话");
    return {from,to};
  }

  async function deliver(route,request,returnResult=true,onSubmitted=null) {
    if (request.wake === false) {
      const receipt = recorded.record(route, request);
      onSubmitted?.(receipt);
      return receipt;
    }
    if (request.mode === "cowork" && !route.channel_origin && typeof request.message === "string" && request.message.trim()) {
      const key = request.idempotencyKey;
      if (key != null && (typeof key !== "string" || !key.trim())) throw Error("无效幂等键");
      const prior = key && adapters[route.to.harness].getTurnStatus({idempotencyKey:key});
      // Turns created before the cadence change always carried the notice.
      const due = prior?.turn_id ? (prior.route?.cowork_notice ?? true) : recorded.localCoworkNotice(route.to, key);
      route = {...route, cowork_notice:due};
      if (due) {
        const instruction = request.wake_on_return || request.wait
          ? "[cowork 协作模式] 本轮已显式请求结果。继续与发起会话协作时，请显式调用 send_message"
          : COWORK_NOTICE;
        request = {...request, message:instruction + "，使用 cowork 模式发回原会话。\n\n" + request.message};
      }
    }
    const source=returnResult?{harness:route.from.harness,thread:route.from.thread}:null;
    const suppressReturn = !returnResult || request.wait === true || request.wake_on_return === false;
    // Keep pre-policy handoffs quiet while allowing new, explicitly requested receipts.
    if ((request.mode === "handoff" || request.mode === "cowork") && !suppressReturn) route = {...route, wake_on_return:true};
    return adapters[route.to.harness].send({...request,thread:route.to.thread,source,route,suppressReturn,onSubmitted});
  }

  async function reverseRoute(turn) {
    const source=turn.route?.from || turn.source;
    if(!source)throw Error("原投递未记录来源，无法原路回问");
    return resolveRoute(turn.harness,turn.thread_id,source.harness,source.thread);
  }

  // Cloud transport authenticates the grant and supplies a one-shot publisher.
  // No local Harness is asked to resolve or run the remote endpoint.
  async function sendChannelTurn({hub,account,source,channelId,targetThreadId,request,post,fingerprint}) {
    const policy = deliveryPolicy(request);
    // A remote cowork receipt acknowledges delivery, never a model answer.
    if (policy.mode === "cowork") policy.wake_on_return = false;
    const from = await endpoint(source.harness,source.thread_id);
    if (from.thread !== source.thread_id) throw Error("原会话身份已变更");
    const to = {harness:"channel",thread:channelId,label:channelId,target_thread_id:targetThreadId ?? null};
    const route = {from,to,hub_url:hub,account_id:account,wake_on_return:policy.wake_on_return,
      ...(request.reply_to ? {reply_to:request.reply_to} : {})};
    return channels.send({route,hub,account,message:request.message,policy,post,fingerprint,
      key:request.idempotency_key ?? request.idempotencyKey, timeoutSec:request.timeout_sec ?? request.timeoutSec,
      resumeOnTimeout:policy.mode !== "cowork" && policy.wait && policy.wake && (request.wake_on_return ?? (policy.mode !== "handoff")),
      onTerminal:() => void pumpReturns().catch(e=>console.error("[mesh return]",e.message))});
  }

  function cloudContext(turn) {
    const route=turn?.route;
    if (!route) return null;
    if (turn.transport === "cloud_channel") return {owner:route.from,hub_url:route.hub_url,account_id:route.account_id,
      channel_id:turn.channel_id,target_thread_id:route.to.target_thread_id};
    if (route.channel_origin) return {...route.channel_origin, owner:route.to};
    if (route.return_of?.startsWith("cloud_")) {
      const original=channels.getTurnStatus({turnId:route.return_of});
      if (!original) throw Error("找不到原跨账号轮次");
      return cloudContext(original);
    }
    return null;
  }
  async function syncChannelReceipt(hub,account,msg) {
    if (channels.apply(hub,account,msg)) await pumpReturns();
  }

  async function sendMessage({harness,thread,source_harness,source_thread,external_source,reply_to,...request}={}, channelOrigin, beforeDispatch) {
    Object.assign(request, deliveryPolicy(request));
    if(reply_to) {
      const original = getTurnStatus({turnId:reply_to});
      const route=await reverseRoute(original);
      for(const [host,ref,end] of [[source_harness,source_thread,route.from],[harness,thread,route.to]]) {
        if(host && registeredHarness(host)!==end.harness)throw Error("指定宿主与原交接不符");
        if(ref && (await endpoint(end.harness,ref)).thread!==end.thread)throw Error("指定会话与原交接不符");
      }
      let linked = false;
      const recordReply = receipt => {
        if (!linked && original.status !== "recorded" && acceptedDelivery(receipt)) {
          adapters[route.from.harness].markReturn(reply_to, {turn_id:receipt.turn_id, status:"blocked"});
          linked = true;
        }
      };
      const receipt = await deliver({...route, reply_to}, request, true, recordReply);
      recordReply(receipt);
      return receipt;
    }
    if (external_source && !source_harness && !source_thread) {
      const to = await endpoint(harness || "codex", thread);
      // Endpoint discovery can block on a native CLI. Re-check the resolved
      // target just before submitting anything on behalf of a remote peer.
      beforeDispatch?.(to);
      const extLabel = String(external_source).slice(0, 120);
      return deliver({ from: { harness: "external", thread: extLabel, label: extLabel }, to,
        ...(channelOrigin ? {channel_origin:channelOrigin} : {}) }, request, false);
    }
    return deliver(await resolveRoute(source_harness,source_thread,harness||"codex",thread),request);
  }

  function withReturn(turn) {
    if (!turn?.source || !turn.return_turn_id || turn.return_status === "blocked") return turn;
    const receipt=adapters[turn.source.harness].getTurnStatus({turnId:turn.return_turn_id});
    return {...turn,return_dispatch_status:turn.return_status,return_status:receipt?.status??turn.return_status};
  }
  function getTurnStatus({ turnId = null, harness = null, activeOnly = false } = {}) {
    const h = harness === "channel" ? harness : registeredHarness(harness);
    if (turnId) {
      if (turnId.startsWith("cloud_") || h === "channel") {
        const turn = channels.getTurnStatus({turnId});
        if (turn && (!h || h === "channel" || h === turn.source.harness)) return withReturn(turn);
        throw Error(`Unknown turn_id: ${turnId}`);
      }
      if (turnId.startsWith("recorded_")) {
        const turn = recorded.get(turnId);
        if (turn && (!h || h === turn.harness)) return turn;
        throw new Error(`Unknown turn_id: ${turnId}`);
      }
      if (h) return withReturn(adapters[h].getTurnStatus({ turnId }));
      for (const adapter of Object.values(adapters)) {
        try {
          const hit = adapter.getTurnStatus({ turnId });
          if (hit) return withReturn(hit);
        } catch {
          // try next adapter
        }
      }
      throw new Error(`Unknown turn_id: ${turnId}`);
    }
    // Silent records and outbound cloud turns do not represent work on a local Harness thread.
    const all = activeOnly ? [] : recorded.recent(h);
    if (!activeOnly) all.push(...channels.getTurnStatus({}).turns.filter(t=> !h || h === "channel" || h === t.source.harness));
    for (const adapter of Object.values(adapters)) {
      if (h && adapter.name !== h) continue;
      try {
        const res = adapter.getTurnStatus({activeOnly});
        if (res?.turns) all.push(...(activeOnly ? res.turns.filter(hasRoutingActivity) : res.turns));
      } catch {
        // ignore adapter error
      }
    }
    all.sort((a, b) => String(b.updated_at || b.started_at || "").localeCompare(String(a.updated_at || a.started_at || "")));
    return { turns: activeOnly ? all : all.slice(0, 30).map(withReturn) };
  }

  async function createHandoff(args = {}) {
    const policy = deliveryPolicy({mode:"handoff", wake:args.wake, wait:args.wait});
    const route=await resolveRoute(args.from_harness,args.source_thread,args.to_harness||args.harness||"codex",args.target_thread||args.thread);
    const packet=await codex.createHandoff({...args,route});
    let turn=null;
    if(args.dispatch!==false) {
      const dispatchMsg = [
        `【跨端交接 ${packet.id}】${packet.title}`,
        packet.summary ? `背景：${packet.summary}` : null,
        packet.next_step ? `接收方下一步：${packet.next_step}` : null,
        `完整索引文档（含文件清单与关键对话过程）：${packet.file_path}`,
        `请先阅读该索引文档接手上下文；如有任何歧义、缺失信息或需要拍板的地方，请直接提问。`,
      ]
        .filter(Boolean)
        .join("\n");
      turn = await deliver(route,{
        message: dispatchMsg,
        ...policy,
        handoffId: packet.id,
      });
    }
    return { handoff: packet, turn };
  }

  function acceptedDelivery(turn) {
    return turn?.turn_id && ["recorded", "queued", "running", "awaiting_input", "awaiting_approval", "completed"].includes(turn.status);
  }

  function newerDirectMessage(turn, fromHarness, explicitOnly) {
    const since = Date.parse(turn.started_at) || 0;
    try {
      const {turns = []} = adapters[turn.source.harness].getTurnStatus({});
      const matches = turns.filter(other => {
        if (other.thread_id !== turn.source.thread || !acceptedDelivery(other) || other.route?.return_of) return false;
        // Old automatic receipts did not record return_of.
        if (!other.source && /^【跨端(?:回复|任务异常停止) [^】]+】/.test(other.message || "")) return false;
        const from = other.source || other.route?.from;
        return from?.harness === fromHarness && from.thread === turn.thread_id;
      });
      return matches.find(other => other.route?.reply_to === turn.turn_id) ||
        (!explicitOnly && matches.find(other => !other.route?.reply_to && Date.parse(other.started_at) >= since));
    } catch { return null; }
  }

  let busy=false;
  async function pumpReturns(){
    if(busy)return;
    busy=true;
    try {
      for(const adapter of [...Object.values(adapters),channels])for(const t of adapter.pendingReturns()){
        if(t.status==="ambiguous"){adapter.markReturn(t.turn_id,{turn_id:null,status:"blocked"});continue;}
        const creating = t.mode === "create";
        const remote = adapter === channels;
        const abnormal=["aborted","failed"].includes(t.status) || ((creating || remote) && t.status === "delivery_uncertain");
        if (t.mode === "cowork" && (remote || !t.route?.wake_on_return)) {
          adapter.markReturn(t.turn_id, {turn_id:null, status:"blocked"});
          continue;
        }
        if(!abnormal && t.mode==="handoff" && !t.route?.wake_on_return){adapter.markReturn(t.turn_id,{turn_id:null,status:"blocked"});continue;}
        if(!abnormal && !remote && !t.reply?.trim())continue;
        const cutoff=t.snapshot_cutoff;
        let provenance="";
        if(t.answered_by==="ephemeral_branch" && cutoff){
          const position=cutoff.kind==="antigravity_trajectory"
            ? "完整历史 "+cutoff.step_count+" 步（末步索引 "+(cutoff.last_step_index??"无")+"）"
            : "快照截止消息 #"+cutoff.message_number+"（原始行 "+cutoff.source_line+"）";
          provenance="answered_by: ephemeral_branch · "+position+" · "+cutoff.captured_at+"\n";
        }
        const createdId = creating && t.thread_id ? "新会话 thread_id："+t.thread_id+"\n" : "";
        const message=abnormal
          ? `【跨端任务异常停止 ${t.turn_id}】\n${createdId}状态：${t.status}\n原因：${t.error || "目标会话已中止或中断，未返回最终结果"}`
          : "【跨端回复 "+t.turn_id+"】\n"+createdId+provenance+t.reply;
        try{
          // A creation receipt comes from the durable job. It can also report
          // a failure before the provider allocates a native session ID.
          const route = remote ? {
            from:t.route.to, to:await endpoint(t.source.harness,t.source.thread),
          } : creating ? {
            from:{harness:adapter.name, thread:t.thread_id || t.turn_id, label:t.title || "新建会话"},
            to:await endpoint(t.source.harness,t.source.thread),
          } : await reverseRoute({...t,harness:adapter.name});
          if ((creating || remote) && route.to.thread !== t.source.thread) throw Object.assign(Error("原会话身份已变更"),{code:"THREAD_UNAVAILABLE"});
          // Route resolution yields; a different client may have replied while we were waiting.
          const current = adapter.getTurnStatus({turnId:t.turn_id});
          if (current?.return_status === "blocked" || current?.return_turn_id) continue;
          const direct = newerDirectMessage(t, adapter.name, abnormal || creating || remote);
          if (direct) {
            adapter.markReturn(t.turn_id, {turn_id:direct.route?.reply_to ? direct.turn_id : null, status:"blocked"});
            continue;
          }
          const receipt=await deliver({...route,return_of:t.turn_id},{message,mode:"task",wait:false,idempotencyKey:"mesh-return:"+t.turn_id},false);
          if(receipt.status!=="dispatching")adapter.markReturn(t.turn_id,receipt);
        }catch(error){
          if(["THREAD_UNAVAILABLE","TRANSPORT_UNAVAILABLE"].includes(error.code))adapter.markReturn(t.turn_id,{turn_id:null,status:"blocked"});
          else console.error("[mesh return]",t.turn_id,error.message);
        }
      }
    }finally{busy=false;}
  }
  return {
    pumpReturns,listHarnesses,createThread,resolveEndpoint:endpoint,
    listHostRestarts: restarts.list, dismissHostRestart: restarts.dismiss,
    sendChannelTurn,cloudContext,syncChannelReceipt,pendingChannelMessages:channels.pendingMessages,
    findInboundTurn(harness,idempotencyKey) { return adapters[registeredHarness(harness)].getTurnStatus({idempotencyKey}); },
    listThreads,
    readThread,
    sendMessage,
    send: sendMessage,
    getTurnStatus,
    createHandoff,
    listHandoffs: (args) => codex.listHandoffs(args),
    getHandoff: (id) => codex.getHandoff(id),
    close() {
      restarts.close();
      recorded.close();
      channels.close();
      for (const a of Object.values(adapters)) a.close?.();
    },
  };
}
