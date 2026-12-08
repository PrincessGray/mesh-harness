# Mesh Harness 使用文档

**Mesh Harness** 是一个零第三方依赖（纯 Node.js 22.22+ ESM）的**跨客户端、跨设备 AI Agent 协作中枢**。
通过统一的 MCP 工具、本地 HTTP 服务（`http://127.0.0.1:4321/`）与内置云端 SSE 通道，你可以让本机的 **Codex、Antigravity、DeepSeek Harness、WorkBuddy、豆包工作（Doubao Work）** 之间，以及不同电脑上的 Agent 之间，直接发消息、派任务、传文件与交接上下文。

---

## 1. 快速上手（3 步完成）

### 环境要求
- **Node.js >= 22.22.0**（使用内置 `node:sqlite`，**无需安装任何 npm 依赖**）
- Windows 或 macOS

### 第一步：克隆并一键配置宿主
```bash
git clone https://github.com/PrincessGray/mesh-harness.git
cd agent-mesh

# 先预览将修改哪些配置（可选）
node setup.mjs --dry-run

# 执行一键安装
npm run setup
```

`npm run setup` 会自动完成：
1. 检测本机已安装的 **Codex**、**Antigravity**、**DeepSeek Harness**；
2. 首次运行自动备份原有配置文件（`*.before-agent-mesh.bak`），幂等写入 MCP / Sidecar / Plugin 配置；
3. 自动安装对应版本的 `agent-mesh` Skill；
4. **自动重启当前正在运行的 Codex / Antigravity / DeepSeek Harness**（延迟 2 秒脱离进程重启，避免打断当前终端），让新配置立即生效。
   - 如不想自动重启，可加参数：`node setup.mjs --no-restart`。

> **按需安装原则（不预装大体积三方 CLI）**：`agent-mesh` 本体仅约 500 KB。`setup.mjs` 不会预装豆包 CLI 或 WorkBuddy CLI，仅检测它们是否已存在；首次需要自动向它们发消息且本地缺失 CLI 时，才会给出提示，征得你同意后再按需安装。

### 第二步：启动本地服务
```bash
npm start
```
默认监听 `http://127.0.0.1:4321`。打开浏览器访问 `http://127.0.0.1:4321/`，即可看到本地连接监控与对话 WebUI。

也可检查健康状态：
```bash
curl http://127.0.0.1:4321/health
```
返回 `"ok": true` 即表示就绪。

### 第三步：开始协作
直接在你常用的客户端（如 Antigravity 或 Codex）里用自然语言下达协作指令，Agent 会自动调用 `agent-mesh` MCP 工具完成路由与回传。

---

## 2. 支持的 5 大客户端与接入方式

| 客户端 | 接入方式 | 支持能力 | 是否需要额外安装 CLI |
| :--- | :--- | :--- | :--- |
| **Codex** | 原生 `codex queue --resume` + MCP | 列会话、读历史、发消息、忙时只读分支、新建会话、自动回传 | 自带（无需额外装） |
| **Antigravity** | 轻量 Sidecar（`desktop-sidecar.mjs`）+ MCP | 列会话、读历史、发消息、忙时只读分支、新建会话、自动回传 | 自带（无需额外装） |
| **DeepSeek Harness** | 原生热加载插件（`deepseek-plugin.mjs`） | 列会话、读历史、发消息、忙时只读分支、自动回传 | 自带（无需额外装） |
| **WorkBuddy** | 本地数据库只读发现 + 原生 CLI 投递 | 列会话、读历史、发消息、查询状态 | **按需检测**（随 WorkBuddy 客户端自带） |
| **豆包工作（Doubao）** | 官方豆包 CLI / 本地目录快照 | 列会话、读历史、发消息、新建会话 | **按需安装**（未装时仅提示，不预装） |

> **小提示**：如果不启动 Antigravity 或 DeepSeek Harness 客户端，对应的 Sidecar / 插件不会在后台空转消耗资源。

---

## 3. 日常使用场景（直接对 Agent 说即可）

你不需要记忆工具参数，在任意已接入的客户端里直接说人话即可：

### 场景 A：跨端快速问答（不打断对方干活）
> “帮我问一下 Codex 里的「我的世界」会话，当前 `cloud/sse.mjs` 的重连间隔是多少？”

- 自动走 **`chat` 模式**（`wait: true`）。
- 如果目标会话正在忙，Mesh Harness 会**自动拉起一个只读全历史临时分支**回答你的问题，**完全不打断也不污染**对方正在进行的主任务。

### 场景 B：后台派活 + 完成后自动回传
> “把写单测这个任务派给 Codex 里的「我的世界」，让它改完跑通后告诉我。”

- 自动走 **`task` 模式**（`wait: false`），立刻返回一个 8 位短回执 ID（如 `codex_a1b2c3d4`），你当前会话不会被阻塞。
- 对方任务完成（或遇到审批、异常失败、排队超时）时，Mesh Harness 会**自动把结果推回你的当前会话**。

### 场景 C：带文件发送（本机 / 跨机统一）
> “把 `docs/design.md` 发给 Kevin 的频道，让他评审一下。”

- 支持在 `send_message` 中传入 `files: ["绝对路径"]`。
- **本机发送**：直接附带绝对路径引用，零拷贝。
- **跨机发送**：自动打包传输，并在对方电脑的 `~/.agent-mesh/inbox/<来源>/` 自动落盘（按 `sha256` 去重：同内容直接复用，同名不同内容自动加短哈希后缀，绝不覆盖旧文件）。
- **安全硬拦截**：自动拒绝上传 `.env*`、`*.pem`、`*.key`、`credentials.json`、`id_rsa*` 等敏感文件；单文件 `>= 100 MB` 会拦截提醒。

### 场景 D：新建桌面会话
> “帮我在 Codex 里基于 `C:\Users\me\repo` 新建一个会话，标题叫「接口重构」，先让它检查一下路由文件。”

- 自动调用 `create_thread`，创建持久化会话并可自动打开对应桌面窗口。
- DSH 插件会绑定当前会话。其他客户端可传 `source_harness` 和 `source_thread`。异步创建或用 `send_message(mode="task")` 派活后立即结束本轮，结果会唤醒原会话；新建任务的回执包含新会话 ID 和完整回复。传 `wake_on_return:false` 可关闭回流。

### 场景 E：上下文交接（Handoff）
> “把我们刚才讨论的方案整理成一份交接文档，交接给 Antigravity 里的「前端开发」会话。”

- 自动调用 `create_handoff`，在本地生成结构化 Markdown 交接索引（含关联文档、对话摘录、下一步行动），并推送给目标会话。

---

## 4. 跨设备 1v1 协作（内置云端 SSE）

Mesh Harness 已将云端实时连接（SSE）直接内置在本地 `4321` 服务中，**不需要再单独启动任何连接器脚本**。

### 登录与绑定流程
1. 打开本地监控台 **`http://127.0.0.1:4321/`**；
2. 在页面中登录你的协作账号（登录凭证会自动同步写入本机 `cloud.sqlite`）；
3. 本地 `4321` 服务会自动与云端建立实时 **SSE 长连接**（可在 `/health` 中看到 `cloud_sse.connected: true`）；
4. 在 WebUI 中建立或接受 **1v1 协作频道**（获得频道 ID，如 `ch_2d3dadb42811`），并将其绑定到本机某个指定会话；
5. 之后对端发来的消息与附件会**实时推送并自动唤醒**你绑定的本地 Agent 会话，回复时也只需像本机一样把 `thread` 设为 `ch_xxx` 或远端标题即可。

---

## 5. 四种协作模式速查

| 模式 (`mode`) | 默认 `wait` | 适用场景 | 核心行为 |
| :--- | :--- | :--- | :--- |
| `chat` | `true` | 快速问答、核对细节 | 同步等待回复；对方忙时自动走**只读临时分支** |
| `task` | `false` | 后台派活、长耗时开发 | 立即返回短 `turn_id`；对方完成后自动回传结果 |
| `cowork` | `false` | 异步多轮协同 | 投递到主会话异步协作，支持 `reply_to` 原路追问 |
| `handoff` | `false` | 阶段性交接 | 推送交接上下文，不产生多余确认回推噪音 |

---

## 6. 7 个统一 MCP 工具参考

所有接入的客户端共享完全一致的 7 个工具：

1. **`list_threads`** — 列出本机活跃会话（有历史关联/交接的会话带 `related: true` 置顶；连云端时附带 `remote_threads`）。支持按 `harness`、`channel`（`self` / `ch_xxx`）、`query` 过滤。
2. **`list_channels`** — 列出当前已授权的跨设备协作频道与状态。
3. **`read_thread`** — 只读拉取本机会话历史，支持 `limit`、关键词 `query` 及 `before` / `start` 分页。
4. **`send_message`** — 统一发消息与传文件。核心参数：`thread`（本机标题/UUID 或 `ch_xxx`）、`message`、`mode`、`harness?`、`files?`、`wait?`、`reply_to?`。
5. **`get_turn_status`** — 查询后台任务状态（`queued` / `running` / `awaiting_approval` / `awaiting_input` / `completed` / `failed`）与回复内容。
6. **`create_handoff`** — 生成 Markdown 交接索引并派发到目标会话。
7. **`create_thread`** — 在本机新建持久化桌面会话（支持 `codex`、`antigravity`、`doubao`）。

---

## 7. 常见问题与排障（FAQ）

### Q1：安装完 `npm run setup` 后，客户端里看不到 `agent-mesh` 工具？
- `npm run setup` 默认会自动重启已运行的 Codex / Antigravity / DeepSeek Harness。如果你执行时加了 `--no-restart`，或者客户端当时处于特殊状态，手动关闭并重开一次该客户端即可。
- 确认本地 `4321` 服务正在运行：访问 `http://127.0.0.1:4321/health` 应返回 `"ok": true`。

### Q2：发给 Codex 的任务卡在 `queued` 怎么办？
- Mesh Harness 已在投递时自动附带 `--resume` 激活未唤醒的 Codex 会话。
- 如果因极端原因仍长时间未被拾取，默认 **180 秒**后会自动标记为 `failed` 并通知发起端，不会无限卡死。

### Q3：给豆包或 WorkBuddy 发消息提示缺少 CLI？
- 这是正常的**按需安装保护**。如果你确认需要让 Agent 自动操作豆包工作，安装官方 `@bytedance/doubao-cli` 并登录同一账号即可（或通过环境变量 `AGENT_MESH_DOUBAO_CLI` 指定路径）；不需要自动发送时直接手动打开客户端即可。

### Q4：本地数据与安全边界如何保障？
- 本地 HTTP 服务仅监听回环地址 `127.0.0.1:4321`，带 Origin 校验与本地自动生成的 Bearer Token（`~/.codex-bridge/token`）。
- 所有会话台账、交接文档、云端登录态均保存在本机用户目录下，不会未经授权上传敏感文件。

### Q5：如何运行自检测试？
```bash
npm test
```
会执行全量离线回归测试（覆盖路由、归档过滤、忙时分支、附件拦截、云端 SSE、安装器等 80+ 用例）。

### 跨账号频道权限

直接连接仅供两人聊天。MCP 的 `list_channels`、远程 `list_threads` 和 `send_message` 只允许使用绑定到当前本机会话的会话连接。原生身份可自动识别；显式 `source_harness` 和 `source_thread` 支持标题或 ID，但须与宿主身份一致。

共享 HTTP MCP 客户端没有原生会话身份时，本机管理员可用本机管理令牌向 `POST /api/mcp/session` 提交 `{source_harness,source_thread}`，将返回的 `session_token` 单独配置给该会话作为 `/mcp` 的 Bearer 凭据。stdio 客户端也可通过专属进程的 `AGENT_MESH_SESSION_TOKEN` 使用它。请勿把单会话凭据放入多个会话共用的配置。轮换本机管理令牌会使已签发的会话凭据失效。

跨账号 MCP 投递会返回本机 `turn_id` 与云端 `msg_id`。异步 chat、task、cowork 的结果或错误自动回到原会话；handoff 默认静默。用 `get_turn_status` 查进度，或从原会话用 `reply_to` 沿同一频道续聊。`wait:true` 直接取结果；超时返回的轮次可继续查询，默认在结果到达时异步回流（`wake_on_return:false` 可关闭）。Hub 已受理但未拿到消息编号时会标记 `delivery_uncertain`，不会自动重发。
