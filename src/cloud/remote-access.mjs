import {normalizeHarness} from "../core/router.mjs";
import {deliveryPolicy} from "../core/mesh-modes.mjs";
import {isSensitiveFile} from "./attachments.mjs";
import {callCloudHub,remoteParams} from "./routing.mjs";
import {verifyAccess} from "./full-access.mjs";

const denied = () => Object.assign(Error("对方未获本机完全权限授权"),{status:403});
const invalid = message => Object.assign(Error(message),{status:400});
const forbiddenThread = () => Object.assign(Error("目标不在可共享的工作会话中"),{status:403});

// A native turn might already have been submitted. Drop late results and
// disallow subsequent steps even if the adapter cannot cancel that turn.
export async function whileGranted(signal, run) {
  if (signal?.aborted) throw denied();
  if (!signal) return run();
  let cancel;
  const revoked = new Promise((_,reject) => {
    cancel = () => reject(denied());
    signal.addEventListener("abort",cancel,{once:true});
  });
  try { return await Promise.race([revoked,run()]); }
  finally { signal.removeEventListener("abort",cancel); }
}

const directoryFields = ["harness","thread_id","title","label","updated_at","created_at","needs_id","related","activity","status","cwd"];
const turnFields = ["turn_id","native_turn_id","harness","thread_id","title","mode","status","message","reply","error","woken",
  "started_at","updated_at","completed_at","wait_timed_out","transport","cwd"];
const select = (obj,keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(obj,key)).map(key => [key,obj[key]]));

function publicPage(superAgent, page, args) {
  // Filter before pagination, including totals and offsets.
  const rows = page.threads.filter(row => !row.internal && !row.archived && row.title !== "Mesh Harness · Super Agent" &&
    superAgent.isPublic(row.harness,row.thread_id));
  const offset = Math.max(0,Math.trunc(Number(args.offset)) || 0);
  const limit = args.limit == null ? rows.length : Math.max(1,Math.trunc(Number(args.limit)) || 30);
  const threads = rows.slice(offset,offset+limit).map(row => select(row,directoryFields));
  return {threads,total:rows.length,offset,next_offset:offset+limit < rows.length ? offset+limit : null};
}

// Shared by inbound Hub RPC and the Super Agent. No local source spoofing,
// file paths for upload, reply_to, credentials or idempotency keys.
export async function executePublicOperation({bridge,superAgent,op,params,check = () => {}}) {
  check();
  if (!params || typeof params !== "object" || Array.isArray(params)) throw invalid("远程参数必须为对象");
  const args = remoteParams(op,params);
  for (const key of ["harness","thread","message","query","cwd","title","model","turn_id"]) {
    if (args[key] != null && typeof args[key] !== "string") throw invalid("无效的 " + key);
  }
  if (args.wait != null && typeof args.wait !== "boolean") throw invalid("wait 必须是布尔值");
  let harness;
  try { harness = normalizeHarness(args.harness); }
  catch { throw invalid("请选择有效的工作会话宿主"); }
  if (op === "list_threads") {
    const page = await bridge.listThreads({harness,query:args.query ?? "",localDirectoryOnly:args.directory === "dashboard"});
    check();
    return publicPage(superAgent,page,args);
  }
  if (op === "get_turn_status") {
    let turn;
    try { turn = await bridge.getTurnStatus({turnId:args.turn_id}); }
    catch { throw forbiddenThread(); }
    check();
    if (!turn || turn.turn_id !== args.turn_id) throw forbiddenThread();
    superAgent.assertPublicThread(turn.harness,turn.thread_id);
    const from = turn.route?.from ?? turn.source;
    if (from && from.harness !== "external") superAgent.assertPublicThread(from.harness,from.thread ?? from.thread_id);
    return select(turn,turnFields);
  }
  let target;
  if (op !== "create_thread") {
    try { target = await bridge.resolveEndpoint(harness || "codex",args.thread); }
    catch { throw forbiddenThread(); } // adapter errors may include private IDs
    check();
    superAgent.assertPublicThread(target.harness,target.thread);
  }
  if (op === "read_thread") {
    const history = await bridge.readThread({...args,harness:target.harness,thread:target.thread});
    check();
    if ((history.thread_id && history.thread_id !== target.thread) || (history.harness && history.harness !== target.harness))
      throw forbiddenThread();
    superAgent.assertPublicThread(target.harness,target.thread);
    return {...select(history,[...directoryFields,"total_messages","matching_messages","next_before","next_start","messages"]),
      harness:target.harness,thread_id:target.thread};
  }
  if (!args.message?.trim()) throw invalid("请输入消息");
  if (args.timeout_sec != null && (!Number.isFinite(args.timeout_sec) || args.timeout_sec <= 0))
    throw invalid("无效的超时时间");
  // Leave time to return a receipt before the Hub's 90s RPC deadline.
  const timeoutSec = Math.min(85,args.timeout_sec ?? 85);
  let receipt;
  if (op === "create_thread") {
    if (!harness) throw invalid("请指定创建会话的宿主");
    if (args.cwd && (/^(?:[\\/]{2}|[a-z]+:\/\/)/i.test(args.cwd) ||
        args.cwd.split(/[\\/]/).some(part => isSensitiveFile(part) || /^(?:\.env|id_rsa)/i.test(part))))
      throw Object.assign(Error("不支持敏感路径或网络工作区"),{status:403});
    receipt = await bridge.createThread({harness,message:args.message,title:args.title,model:args.model,cwd:args.cwd,
      wait:args.wait,timeoutSec,wake_on_return:false,open_desktop:false},check);
  } else {
    let policy;
    try { policy = deliveryPolicy({...args,wake_on_return:false}); }
    catch { throw invalid("无效的消息模式或等待、唤醒参数"); }
    receipt = await bridge.sendMessage({...policy,harness:target.harness,thread:target.thread,message:args.message,
      external_source:"Mesh Harness Remote",timeoutSec},undefined,to => {
      check();
      if (to.harness !== target.harness || to.thread !== target.thread) throw forbiddenThread();
      superAgent.assertPublicThread(to.harness,to.thread);
    });
  }
  check();
  if (target) superAgent.assertPublicThread(target.harness,target.thread);
  if (receipt.thread_id) superAgent.assertPublicThread(receipt.harness ?? target?.harness ?? harness,receipt.thread_id);
  return select(receipt,turnFields);
}

export async function receiveRemoteRpc({payload,me,config,getConfig,signal,superAgent,bridge}) {
  const {rpc_id,from_account_id:peer,op,params} = payload;
  if (!/^rpc_[a-f0-9]+$/.test(rpc_id)) return;
  const scope = {url:config.url,account_id:me};
  let response;
  let access;
  function check() {
    const current = getConfig();
    if (signal.aborted || access?.aborted || current?.url !== config.url || current.token !== config.token ||
        !superAgent?.hasFullAccess(peer,scope)) throw denied();
  }
  try {
    check();
    access = AbortSignal.any([signal,superAgent.fullAccessSignal(peer,scope),AbortSignal.timeout(90_000)]);
    const result = await whileGranted(access,async () => {
      await verifyAccess({superAgent,peer,scope,config,signal:access});
      return executePublicOperation({bridge,superAgent,op,params,check});
    });
    check();
    response = {ok:true,result};
    if (Buffer.byteLength(JSON.stringify(response)) > 2 * 1024 * 1024)
      response = {ok:false,status:413,error:"远程结果过大，请缩小分页范围"};
  } catch (error) {
    const status = error.status >= 400 && error.status < 600 ? error.status : 502;
    // Native errors can contain local paths, command lines or candidate titles.
    response = {ok:false,status,error:status === 403 ? denied().message :
      status === 400 ? error.message : "远程工作会话操作未完成"};
  }
  if (signal.aborted) return;
  // Revocation may already have cancelled this RPC on the Hub.
  try {
    await callCloudHub("/v1/remote/rpc/" + rpc_id + "/respond",{
      method:"POST",body:response,signal:response.ok ? access : signal,
    },config);
  } catch (error) {
    if (![404,409].includes(error.status) && !signal.aborted && !access?.aborted) throw error;
  }
}
