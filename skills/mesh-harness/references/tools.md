# Mesh Harness 工具参数与进阶用法

## `list_threads`
- 参数：`{ harness?, channel?, query?, limit?, offset? }`
- 省略 `channel` 返回本机活跃会话（有关联调用/交接记录的带 `related: true` 置顶）+ 远端已授权会话（`remote_threads`）；`channel="self"` 仅查本机；`channel="ch_xxx"` 仅查该频道。

## `list_channels`
- 参数：`{ include_expired? }`
- 列出当前已授权的跨机协作频道（含模式、对端账号与状态）。

## `send_message` 细节与传文件
- 参数：`{ thread, message, mode?, harness?, files?, wake?, wait?, wake_on_return?, reply_to?, source_harness?, source_thread? }`
- `mode`：`chat`（默认 `wait=true`，忙时走只读临时分支）、`task`（默认 `wait=false`，完成后自动回传）、`cowork`（显式协作，默认唤醒接收方，`wait=false`、`wake_on_return=false`）、`handoff`（交接，不回推确认噪音）。
- `cowork` 双方各自用 `send_message(mode="cowork")` 发送进展、提问或答复。系统不会自动转发本地输出。跨账号发送成功表示 Hub 已收件，`wait:true` 可等接收端确认入队；需要对方的模型答案请用 `chat`。DSH 中工具名为 `mesh_send_message`。
- 交接默认静默。纯通知和抄送显式传 `wake: false`，此时 `wait` 默认 `false`；显式 `wait: true` 冲突。静默消息写入 Mesh 账本。
- 异步任务和显式异步聊天默认在完成时唤醒发起方。本机 cowork 只有显式传 `wake_on_return:true` 才会在结束时唤醒来源。传 `wake_on_return: false` 可只通过 `get_turn_status` 获取结果。同步等待和外部来源无需回流唤醒。
- 跨机使用 `wake` 覆盖模式默认值时，云端 Hub 必须在 SSE 消息中保留该字段。旧 Hub 会丢弃它，接收方只能按 `mode` 的默认值处理。例如要向旧 Hub 发静默通知，应使用 `mode: "handoff"`。
- `files`：本地文件路径数组。本机直发附绝对路径；跨机发 `ch_xxx` 自动打包并在对方 `~/.agent-mesh/inbox/` 按 `sha256` 落盘（同版复用、同名异版加短哈希后缀不覆盖）。自动硬拦截 `.env*`、`*.pem`、`*.key`、`credentials.json`、`id_rsa*`；单文件 `>= 100 MB` 拦截提示。

## `create_thread`
- 参数：`{ harness, message, cwd?, title?, model?, open_desktop?, wait?, timeout_sec?, source_harness?, source_thread?, wake_on_return? }`
- 绑定来源的异步创建会将新会话 ID 和完整回复自动送回原会话。默认开启；显式关闭、同步等待或没有来源时不回流。
- 支持工作区的宿主优先使用显式 `cwd`。省略时继承发起会话的工作区；来源没有可用工作区时使用 `~/.mesh-harness/workspace`（可用 `AGENT_MESH_DEFAULT_WORKSPACE` 指定其他目录）。
- 来源会话可识别时，首条消息会带上 `来源：<宿主> / <会话>`。正文已有来源头时保留原文。
- Antigravity 可选 `model`。Codex 与 Antigravity 创建会话后返回 `thread_id`。
- 豆包目录校验通过后默认后台创建（`wait:false`）。绑定来源时，完成后自动送回 `thread_id` 与完整 `reply`。未绑定来源或关闭回流时，可凭 `turn_id` 用 `get_turn_status` 查结果。可选 `model` 使用 `doubao model list` 中的模型 ID 或唯一名称。
- 豆包 `wait:true` 等待首条回复，成功返回 `created`。默认等 900 秒，可设 `timeout_sec`；`wait_timed_out:true` 时继续查原轮次。遇到 `delivery_uncertain` 请先核对原生历史，避免重复创建。

## `read_thread`
- 参数：`{ harness, thread, limit?, before?, start?, query? }`
- 只读拉取本机会话历史，支持关键词过滤与按消息序号向前分页（`before`）。

## `get_turn_status`
- 参数：`{ turn_id?, harness? }`
- 查询后台任务状态（`recorded` / `queued` / `running` / `awaiting_approval` / `awaiting_input` / `completed` / `failed`）与最终回复。

## `create_handoff`
- 参数：`{ from_harness?, source_thread?, to_harness, target_thread, title, summary, next_step, docs?, dialogue?, dispatch?, wake?, wait? }`
- 默认生成 Markdown 并记录静默投递。`dispatch: false` 只生成索引；`wake: true` 立即派工；`wait: true` 唤醒并等待答复。
