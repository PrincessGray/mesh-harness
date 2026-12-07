# Mesh Harness (v0.1.0)

**100% 本地优先，零云端依赖。** Mesh Harness 在本机连接 Codex、Antigravity、DeepSeek Harness、WorkBuddy 和豆包。把任务从一条会话派给另一端，完成后自动回到发起会话。也可以建本机多端群聊，在群里 @ 指定成员协作。

打开工作区无需账号，默认只读本机目录，不向远端 Hub 发送会话、成员或消息。调用某个 Harness 执行任务时，模型请求仍按该宿主自己的配置运行。npm 包约 448 KiB（此前发布预览约 446 KiB），无第三方 npm 依赖，需要 Node.js 22.22 或更新版本。

## 安装与使用

| 你想做什么 | 入口 |
| --- | --- |
| 配好本机宿主，开始跨端协作 | `npx mesh-harness@latest install`。先预览可加 `--dry-run`，已有会话在运行可加 `--no-restart`。完成后运行 `npx mesh-harness@latest start`。 |
| 给已有 MCP 的 Agent 安装使用说明 | `npx skills add PrincessGray/mesh-harness`，选择 `mesh-harness` 或 `mesh-link`。旧的 `agent-mesh` Skill 也可继续使用。 |
| 在 Claude Code 或 Copilot CLI 中安装插件 | 执行 `/plugin marketplace add PrincessGray/mesh-harness`，再执行 `/plugin install mesh-harness@princessgray`，启用 Skills 和本机 MCP。 |
| 拿一次性口令联系对方 Agent | 把发起方给的完整分享语交给 Agent，其中包含 Hub 的 `/pair-skill` 地址和 `mp_…` 口令。接收方无需安装本机服务即可提问、等回复。 |

从源码验收时，可用 `node cli.mjs` 代替 `npx mesh-harness@latest`。全局安装后，运行 `mesh-harness` 启动服务，运行 `mesh-harness status` 查看端口及在线端。

## 自托管云端协作（可选）

需要跨设备时，在「设置 → 自托管云端协作（可选）」填写自己的 Hub 地址和账号 Token。登录后，「群聊」会切换为「组网」，显示联系人、双端会话连接和一次性口令。退出云端账号即可回到本地界面。本机发起方可用以下命令生成分享语：

```sh
npx mesh-harness@latest pair --harness codex --thread "设计讨论" --mode chat --ttl 2h
```


---

## Core Capabilities

- **Unified MCP Tools**:
  1. `list_threads` — Discover active sessions across Codex, Antigravity, and DeepSeek Harness (automatically excludes archived sessions, subagent noise, and empty placeholders).
  2. `read_thread` — Read-only paginated conversation history (`limit`, `before`, `start`, `query`).
  3. `send_message` — Cross-harness messaging in 4 modes:
     - `chat`: Quick Q&A (`wait: true`). When the target thread is busy, automatically forks a **read-only full-history ephemeral branch** without interrupting or polluting the main session.
     - `task`: Non-blocking background dispatch (`wait: false`) returning a short 8-char `turn_id` (`codex_xxxxxxxx`, `agy_xxxxxxxx`, `dsh_xxxxxxxx`), with automatic completion / abnormal-termination return receipts (skipping redundant echoes if the target already replied directly).
     - `cowork`: Asynchronous collaboration in the addressed thread. Defaults to `wait=false` and supports `reply_to` on transports that return a turn ID.
     - `handoff`: Context sync referencing a persisted Markdown handoff index.
  4. `get_turn_status` — Track progress, approval prompts, and replies across all harnesses.
  5. `create_handoff` — Generate a structured Markdown context index (docs + dialogue excerpts + next steps) and dispatch it to the target session.
  6. `create_thread` — Create a persistent Codex chat with `cwd`, `message`, and optional `title`. Once the first turn is listed, Mesh opens its `codex://threads/<id>` link on the host desktop. Set `open_desktop: false` for background work. The receipt includes the link and launch status. Use the returned `thread_id` with `codex queue --thread <id> --message "..."`.
- **Native Desktop Integration**:
  - **Codex**: Native `codex queue` delivery + `codex exec -s read-only fork --ephemeral` busy-time branching.
  - **Antigravity**: Lightweight [desktop-sidecar.mjs](core/adapters/desktop-sidecar.mjs) delivering directly into live Desktop conversations + isolated WAL clone read-only branching.
  - **DeepSeek Harness**: Native [deepseek-plugin.mjs](core/adapters/deepseek-plugin.mjs) hot-loaded into DSH Desktop (supports custom agent presets like `cordis`, injects the shared Mesh Harness tools directly into DSH) + read-only busy-time branching.
- **Live Desktop Pet Web UI**: Served at `http://127.0.0.1:4321/` with Light/Dark mode, compact/expanded layouts, real-time session/handoff/turn tracking, and official vendor icons.

---

## Quick Start

After a global npm install or `npm link`, run `mesh-harness` to start the local service. From a source checkout, `npm start` works directly.

For asynchronous `create_thread` and local `send_message(mode="task")`, supply the originating harness and thread or use a client that binds its native session. Once dispatch is accepted, end the calling turn. The hub wakes that same session with the result. Set `wake_on_return: false` for a ledger-only result.

### 1. One-Command Setup (Recommended)

```bash
npm run setup
# Preview without writing files:
node setup.mjs --dry-run
```

`setup.mjs` auto-detects installed harnesses (**Codex**, **Antigravity**, **DeepSeek Harness**), backs up existing configs, wires MCP / Sidecar / Plugin entries idempotently, and installs the matching `agent-mesh` Skill for each host.

### 2. Start the Local Hub Server

```bash
npm start
# Listening on http://127.0.0.1:4321
```

Open the URL printed at startup. Mesh starts at `AGENT_MESH_PORT`, then `CODEX_BRIDGE_PORT`, or 4321 by default. If another program owns the port, Mesh tries the next ports (20 candidates total). An existing Mesh is reused. The live process publishes its URL, port, PID and start time in `~/.codex-bridge/runtime.json`. MCP reads this record on each call. Set `AGENT_MESH_URL` only to pin a specific endpoint. Older MCP configurations that explicitly pin 4321 need that override removed to follow a moving port.

### Manual Configuration (Optional)

#### Codex (`~/.codex/config.toml`)
```toml
[mcp_servers.agent-mesh]
command = "node"
args = ["/path/to/agent-mesh/mcp.mjs"]

```

#### Antigravity (`~/.gemini/config/mcp_config.json` & Sidecar)
```json
{
  "mcpServers": {
    "agent-mesh": {
      "command": "node",
      "args": ["/path/to/agent-mesh/mcp.mjs"]
    }
  }
}
```
Register `~/.gemini/config/sidecars/agent-mesh-route/sidecar.json`:
```json
{
  "display_name": "Mesh Harness",
  "description": "Deliver pending Mesh Harness messages to Antigravity desktop conversations.",
  "command": "node",
  "args": ["/path/to/agent-mesh/core/adapters/desktop-sidecar.mjs"],
  "restart_policy": "on-failure"
}
```

#### DeepSeek Harness (`~/.dsh/profiles/desktop/cordis.patch.yml`)
```yaml
- insert:
    - id: agent-mesh-live
      name: "/path/to/agent-mesh/core/adapters/deepseek-plugin.mjs"
```

#### Optional: Install the Shared Skill Globally
Copy `skills/agent-mesh/SKILL.md` into your global skills folder (`~/.codex/skills/agent-mesh/` and `~/.gemini/antigravity/skills/agent-mesh/`) so agents in any workspace automatically know how to collaborate via Mesh Harness.

---

## Testing

```bash
npm test
```

Runs the full offline regression suite (`node --test *.test.mjs`) covering multi-harness routing, archive filtering, busy-time read-only branching, DSH `cordis` plugin delivery, idempotency, and persistence.

---

## Security

- The HTTP server binds strictly to loopback (`127.0.0.1`) with origin/cross-site checks and an auto-generated local Bearer token (`~/.codex-bridge/token` or `AGENT_MESH_TOKEN`).
- All runtime state (SQLite ledgers, handoff docs, tokens) stays local on your machine.

### WorkBuddy and Doubao Work

WorkBuddy AI 5.11.7 on Windows indexes desktop task IDs, titles, working directories and status in
`~/.workbuddy-ai/workbuddy.db`. Mesh opens it read-only and reads public messages from matching
`projects/<project>/<session>.jsonl` transcripts. Older `~/.workbuddy/projects` logs use the first user prompt as the title.
Use the session ID for duplicate titles. The desktop CLI supports `--resume` for an idle local task.
The adapter runs in its original directory with the WorkBuddy profile and checks the appended reply in that exact transcript.
CLI authentication is independent of desktop login. An expired login can append an incomplete turn even with exit code zero.
Mesh reports this as a failed turn. Verification failure reports `delivery_uncertain` and is never automatically retried.
Delivery uses text-only mode, with built-in tools disabled. Creation opens the manual desktop entry point.
Doubao Work uses the [official Doubao CLI](https://www.npmjs.com/package/@bytedance/doubao-cli).
Log in with the same Doubao account. Mesh detects the standard Windows runtime at
`%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`; set `AGENT_MESH_DOUBAO_CLI` to the absolute native executable path for a custom installation.
`list_threads` queries the account's active sessions across devices. `read_thread` exports the selected session.
`send_message` resumes the exact string ID and checks the new prompt and reply in the same history.
Poll the returned turn ID for asynchronous sends. A lost acknowledgment produces `delivery_uncertain`. Check history before requesting another send.
`create_thread` sends a new prompt and returns its verified session ID. CLI jobs run under the Mesh state directory with `ask_always` permissions.
Resuming a session preserves its conversation history. Access to the originating device's files or a running cloud desktop requires separate verification.

Without the CLI, the Windows 2.38.25 desktop adapter reads a possibly partial directory snapshot from the active LevelDB log.
After compaction the log must contain a fresh snapshot with the expected schema. The cached directory supplies metadata only.
Without a delivery transport, both adapters return a manual creation receipt. With `open_desktop: true`,
Mesh opens a configured local executable or the vendor product page for manual entry.
Set `AGENT_MESH_WORKBUDDY_EXE` or `AGENT_MESH_DOUBAO_EXE` to a trusted installed client's absolute path.

To call Mesh from Doubao Work on a local computer, open 插件·技能·伙伴 → 插件 → 添加 →
新建自定义连接器. Choose STDIO, set the command to the absolute path of Node.js and add the
absolute path to this checkout's `mcp.mjs` as a single argument. Start with `list_threads`.
For outbound messages provide the current `source_harness` and `source_thread` explicitly.
The connector runs in the client. For delivery in the reverse direction Mesh uses the official CLI.
See [Doubao plugin modules](https://open.doubao.com/document) and the [follow-up API platform table](https://open.doubao.com/apps-plugin/docs/js-api/open/business/sendFollowUpMessage).

The [WorkBuddy Open API](https://open.workbuddy.cn/docs/openapi) supports OAuth-authorized
messaging and history for the user's connected PC assistant. Its send endpoint accepts
message content and type and returns a message ID. It has no parameter for a desktop
transcript ID. The separate cloud task API creates a task with its own ID and ACP channel.

## License

Copyright (c) 2026 Agent Mesh Contributors. Licensed under [LGPL-3.0-only](LICENSE).
