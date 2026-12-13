import { SEND_MODES } from "./core/mesh-modes.mjs";
const HARNESS_ENUM = ["codex", "antigravity", "deepseek", "workbuddy", "doubao"];
const remoteFields = {
  host: { type: "string", description: "已授予完全权限的远程主机账号。仅可操作公开会话，跨机直通仅支持文本，查询时须提供 turn_id。" },
  channel: { type: "string", description: "可用 host:<账号> 指定远程主机，等价于 host 参数。" },
};

// Resolve explicit host selectors before choosing any local fallback.
export function remoteHost(args = {}) {
  const {host, channel} = args;
  if (channel != null && typeof channel !== "string") throw Object.assign(Error("channel 必须为字符串"),{status:400});
  const selector = channel?.trim() ?? "";
  if (host === undefined && !/^host:/i.test(selector)) return null;
  const peer = host === undefined ? selector.slice(5) : host;
  if (typeof peer !== "string" || !peer || /[\s:/\\?#%\x00-\x1f\x7f]/u.test(peer) || peer === "." || peer === ".." ||
      (channel !== undefined && channel !== "host:" + peer)) {
    throw Object.assign(Error("请以 host 或 channel=host:<账号> 指定同一远程主机"), {status:400});
  }
  return peer;
}

const channelSource = {
  source_harness:{type:"string",enum:HARNESS_ENUM,description:"当前调用会话的宿主；支持原生身份自动识别。"},
  source_thread:{type:"string",description:"当前调用会话的标题或 ID。共享 MCP 宿主请与 source_harness 一起填写；有原生身份或会话凭据时必须与其一致。"},
};
const returnInstruction = "绑定来源的异步派工默认回流唤醒。成功派出后立即结束当前轮次，严禁重复调研或用 sleep 轮询干等。";

export const TOOLS = [
  {
    name: "list_threads",
    description: "列出本机或远程已授权频道的会话目录。传 channel='self' 查本机全量；传 channel='ch_xxx' 查该远程频道对方已授权会话；传 channel='host:<账号>' 查已授权主机的公开会话。不传则汇总本机关联会话、远程有权限会话和 remote_hosts。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...channelSource,
        ...remoteFields,
        channel: { type: "string", description: "'self' 查本机，'ch_xxx' 查频道授权会话，'host:<账号>' 查已授权主机。省略则汇总目录与远程主机。" },
        directory: { type: "string", description: "远程主机的会话目录视图，可选 dashboard。" },
        harness: { type: "string", enum: HARNESS_ENUM, description: "可选：目标 Harness（codex / antigravity / deepseek / workbuddy / doubao）；省略则汇总全部已检测端。" },
        query: { type: "string", description: "可选：搜索活跃会话标题；UUID 仅供消歧。" },
        limit: { type: "integer", minimum: 1, description: "本页最多返回的会话数。" },
        offset: { type: "integer", minimum: 0, description: "分页偏移量，默认 0。" },
        include_internal: { type: "boolean", description: "包含后台审批/子代理内部会话，默认 false。" },
      },
    },
  },
  {
    name: "list_channels",
    description: "列出绑定至当前调用会话的跨账号会话频道。直接连接仅供人际聊天。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...channelSource,
        include_expired: { type: "boolean", description: "是否包含已过期或已吊销频道，默认 false。" },
      },
    },
  },
  {
    name: "read_thread",
    description: "只读拉取指定 Harness 会话的消息记录与对话过程，支持分页与关键词搜索。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["thread"],
      properties: {
        ...remoteFields,
        harness: { type: "string", enum: HARNESS_ENUM, description: "目标 Harness（默认 codex）。" },
        thread: { type: "string", description: "完整活跃会话标题。重名、无标题或旧标题失效时使用已核实的 UUID。" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "每页消息数，默认 8。" },
        before: { type: "integer", minimum: 1, description: "只读此消息序号之前的匹配项。" },
        start: { type: "integer", minimum: 1, description: "从此消息序号开始往后读。" },
        query: { type: "string", description: "关键词过滤。" },
        path_only: { type: "boolean", description: "仅返回原始日志路径与元数据。" },
      },
    },
  },
  {
    name: "send_message",
    description: "通过 Mesh Harness 向本机会话或已授权的远程频道发消息。交接默认只记录，纯通知或抄送传 wake=false。对本机 mode=task：" + returnInstruction,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["message"],
      anyOf: [{required:["thread"]},{required:["reply_to"]}],
      properties: {
        ...remoteFields,
        harness: { type: "string", enum: HARNESS_ENUM, description: "本机目标 Harness（codex / antigravity / deepseek / workbuddy / doubao，默认 codex）。" },
        thread: { type: "string", description: "本机会话标题/UUID，或远程 1v1 频道 ID（ch_xxx）/ 远端授权标题。" },
        message: { type: "string", description: "要发送的完整消息内容。" },
        files: { type: "array", items: { type: "string" }, description: "可选：随消息发送的本地文件路径列表（自动拦截敏感文件；频道发送自动打包附带，host 直通不接收文件路径）。" },
        reply_to:{type:"string",description:"原路回问时填原投递 turn_id，本机轮次交换两端；跨账号轮次沿原频道和目标续聊。"},
        source_harness:{type:"string",enum:HARNESS_ENUM,description:"发起宿主。首次投递须提供来源，或由单一原生身份绑定。"},
        source_thread:{type:"string",description:"发起会话的完整标题，遇重名等情况再用 UUID。"},
        mode: { type: "string", enum: SEND_MODES, description: "chat=简单对话(默认 wait=true), task=后台任务(默认 wait=false), cowork=显式协作，双方只通过 send_message 通信，本地输出默认不转发(默认 wake=true、wait=false、wake_on_return=false), handoff=交接(默认静默)。" },
        wake: { type: "boolean", description: "是否唤醒目标 Agent。handoff 默认 false，其余模式默认 true。纯通知、抄送传 false。" },
        wait: { type: "boolean", description: "是否等待模型回复。跨账号 cowork 的 wait=true 只等接收端确认投递。wake=false 时默认 false，不能显式传 true。" },
        wake_on_return: { type: "boolean", description: "异步执行完成后是否唤醒发起方。task、显式异步 chat 默认 true；cowork、handoff 默认 false。仅本机 cowork 可显式开启完成回流。同步等待或外部来源不触发回流唤醒。" },
        timeout_sec: { type: "integer", minimum: 10, maximum: 3600, description: "wait=true 时的超时秒数，默认 900。" },
        idempotency_key: { type: "string", description: "可选幂等键。" },
      },
    },
  },
  {
    name: "get_turn_status",
    description: "查询后台任务/交接的实时状态（recorded=已静默投递 / queued / running / awaiting_approval / awaiting_input / completed）与最终回复；跨账号轮次也可查询 running / completed / failed 和回复；不传 turn_id 列出最近轮次。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...channelSource,
        ...remoteFields,
        turn_id: { type: "string", description: "send_message 或 create_thread 返回的 turn_id（可选）。" },
        harness: { type: "string", enum: [...HARNESS_ENUM,"channel"], description: "可选：按 Harness 过滤；channel 只看跨账号轮次。" },
      },
    },
  },
  {
    name: "create_handoff",
    description: "生成跨端交接索引（Markdown 文件：含背景、接收方下一步、文档路径索引与关键对话过程摘录），默认静默投递；显式 wake=true 或 wait=true 才唤醒目标。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "to_harness", "target_thread"],
      properties: {
        from_harness: { type: "string", enum: HARNESS_ENUM, description: "发起方 Harness，和 source_thread 一起填写。" },
        to_harness: { type: "string", enum: HARNESS_ENUM, description: "接收方 Harness（codex / antigravity / deepseek / workbuddy / doubao）。" },
        target_thread: { type: "string", description: "接收方完整目标会话标题，异常时用活跃 UUID。" },
        source_thread: { type: "string", description: "发起方完整会话标题，消歧时用 UUID。" },
        title: { type: "string", description: "交接主题标题。" },
        summary: { type: "string", description: "背景、已拍板结论与当前目标。" },
        next_step: { type: "string", description: "接收方下一步明确动作。" },
        docs: { type: "array", items: { type: "string" }, description: "关键文档或代码路径索引（file:line）。" },
        dialogue: {
          type: "array",
          items: {
            type: "object",
            properties: {
              role: { type: "string" },
              text: { type: "string" },
              message_number: { type: "integer" },
            },
          },
          description: "关键对话过程摘录。",
        },
        wake: { type: "boolean", description: "是否唤醒接收方，默认 false。静默记录可用 get_turn_status 查询。" },
        wait: { type: "boolean", description: "显式 true 会唤醒目标并等待回复，与 wake=false 互斥。" },
        dispatch: { type: "boolean", description: "是否立即同步投递给目标会话，默认 true。" },
      },
    },
  },
  {
    name: "create_thread",
    description: "在 codex、antigravity、已连接插件的 deepseek 或已登录官方 CLI 的 doubao 新建会话并发送首条消息。新工作区尚待宿主重启加载时，回执附 restart_recommended，当前会话可继续。WorkBuddy 或缺少 CLI 的豆包返回 manual_required，open_desktop=true 可打开客户端或官网入口。" + returnInstruction,
    inputSchema: {
      type: "object", additionalProperties: false, required: ["harness", "message"],
      properties: {
        ...remoteFields,
        harness: { type: "string", enum: ["codex", "antigravity", "deepseek", "workbuddy", "doubao"] },
        source_harness: { type: "string", enum: HARNESS_ENUM, description: "发起宿主，与 source_thread 成对提供。客户端已绑定原生身份时自动填写。" },
        source_thread: { type: "string", description: "发起会话的标题或 ID。结果送回这条会话。" },
        wake_on_return: { type: "boolean", description: "已绑定来源的异步创建默认 true。false 只保留账本结果；同步等待或无来源不回流。" },
        cwd: { type: "string", description: "可选，已有目录的绝对路径。支持工作区的宿主优先沿用发起会话目录，否则使用 AGENT_MESH_DEFAULT_WORKSPACE 或 ~/.mesh-harness/workspace。" },
        message: { type: "string", minLength: 1, description: "首条用户消息。识别到发起会话时自动附上来源。" },
        title: { type: "string", minLength: 1, description: "可选会话标题。" },
        model: { type: "string", minLength: 1, description: "Antigravity 可选 flash / pro 等模型。豆包支持官方 CLI 的模型 ID 或可唯一匹配的名称，可用 doubao model list 查看。" },
        wait: { type: "boolean", default: false, description: "豆包默认后台创建并返回 turn_id，绑定来源时新 thread_id 与完整回复自动送回。豆包传 true 同步等首条回复；其他宿主沿用原有创建行为。" },
        timeout_sec: { type: "integer", minimum: 1, maximum: 3600, description: "豆包 wait=true 的等待上限，默认 900 秒。超时后继续查询原 turn_id。" },
        open_desktop: { type: "boolean", description: "Codex 默认打开新会话。新工作区先由桌面端登记。如回执 desktop.status 为 awaiting_workspace，请在桌面确认目录后打开 desktop.url 进入已建会话。后台创建传 false。" },
      },
    },
  },
];

