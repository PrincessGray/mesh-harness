---
name: mesh-harness
description: 跨 Harness 与跨设备协作（Antigravity、Codex、DeepSeek Harness、WorkBuddy、Doubao）。用统一 MCP 工具完成发消息、传文件、快速问答、后台派活、新建会话与交接。
---

# Mesh Harness

通过统一 MCP 工具与本机其他端或远端已授权 1v1 频道会话协作。

在 DeepSeek Harness（DSH）中，跨端发送和追问都用 `mesh_send_message`；内置的 `send_message` 用于 DSH 子代理之间的通信。

## 常用流程
1. **定位目标**：已知标题或远端频道 ID（`ch_xxx`）直接发；未知时调 `list_threads()`（本机关联合话带 `related: true` 排在最前，连云端时附带 `remote_threads`）。
2. **发送消息 / 传文件**：调 `send_message({ thread, message, mode, harness?, files? })`：
   - `thread`：本机会话标题/UUID，或远端 1v1 频道 ID（`ch_xxx`）/ 远端授权标题（对内对外完全统一）。
   - `mode`：`task`（后台派活，默认 `wait=false`，完成后自动回传）、`chat`（快速问答，默认 `wait=true`，忙时走只读分支）、`cowork`（显式协作，默认唤醒接收方，`wait=false`、`wake_on_return=false`）、`handoff`（交接）。
   - `cowork` 双方各自用 `send_message(mode="cowork")` 发送进展、提问或答复。系统不会自动转发本地输出。跨账号发送成功表示 Hub 已收件，`wait:true` 可等接收端确认入队；需要对方的模型答案请用 `chat`。DSH 中工具名为 `mesh_send_message`。
   - `wake` 控制是否启动目标 Agent。`handoff` 默认静默；`task`、`cowork`、`chat` 默认唤醒。纯通知、抄送一律传 `wake: false`，省略 `wait`。回执为 `status: "recorded"`、`woken: false`，可按 `turn_id` 查记录。
   - 异步派活只需留下结果时传 `wake_on_return: false`。目标照常执行，结果留在 `get_turn_status`，发起会话不会被叫醒。`create_handoff` 默认写 Markdown 索引并静默投递，需要接手方立即工作才传 `wake: true`，需要同步等结果则传 `wait: true`。
   - `files`：可选本地文件路径数组，随消息附带文件（自动拦截敏感文件；跨机自动打包落盘到对方收件箱）。
   - 在 Antigravity 中填 `source_harness="antigravity"`，并用当前对话上下文里的 Conversation ID 填 `source_thread`（共享 MCP 进程里查询 `list_channels` 或向远端 `ch_xxx` 发消息时也要带上这两项）。
   - **原路追问**：传 `reply_to="<原 turn_id>"` 与 `message`。

3. **新建豆包会话**：调用 `create_thread({harness:"doubao", message, model?})`。默认 `wait:false`，目录校验通过后立即给出 `turn_id`。绑定来源时，新会话 ID 和完整回复会自动送回。未绑定来源或主动关闭回流时，可用 `get_turn_status({turn_id})` 查结果。需要同步等待时传 `wait:true`；等超时继续查原轮次，遇到 `delivery_uncertain` 先核对豆包历史。

通过 `create_thread` 或 `send_message(mode="task")` 派出本机异步任务时，绑定 `source_harness` 和 `source_thread`（DSH 插件自动绑定当前会话）。成功派出后立即结束本轮，结果会唤醒原会话。严禁自行重复调研或用 `sleep` 轮询干等。显式传 `wake_on_return:false` 或同步等待时仅按回执取结果。

## 按需查阅
- 进阶工具参数（`read_thread`、`get_turn_status`、`create_thread`、`create_handoff`、`list_channels`）：见 `references/tools.md`。
- 新机器安装与启动本地 Mesh Harness 客户端：见 `references/install.md`。
