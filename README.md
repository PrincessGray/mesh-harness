<div align="center">

![Mesh Harness](docs/assets/hero-banner.jpg)

<br />

**把你电脑上正在跑的多个 AI 会话直接连起来。**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/deps-0-2563eb)](#)
[![Size](https://img.shields.io/badge/size-~438%20KiB-0ea5e9)](#)
[![License](https://img.shields.io/badge/license-LGPL--3.0--only-64748b)](LICENSE)

[安装与启动](#安装与启动) · [图文使用指南](docs/GUIDE.md) · [功能说明](#功能说明) · [支持的客户端](#支持的客户端) · [目录结构](#目录结构)

</div>

---

## 和一般多 Agent 框架的区别

- **Session 是一等公民**：不是配一堆静态机器人，而是直接连接你桌面上已经在干活、带着上下文的真实会话。派活、群聊、跨人授权和一次性口令，都以单个 Session 为单位。
- **不取代原生客户端**：不用交 API Key，也不用迁到新 IDE。直接接管你装好的 Codex、Antigravity、DeepSeek (DSH)、WorkBuddy、豆包等原生客户端，继续用原来的登录态、额度和审批流程。
- **本地优先，零依赖**：大约 438 KiB 纯 Node.js ESM，0 第三方 npm 依赖。默认完全离线运行，不注册账号、不往外发数据。需要跨机协作时，再填自托管云端地址，或发一次性口令让对方免安装接入。

---

## 安装与启动

需要 **Node.js 22.22+**（Windows / macOS / Linux）。

```bash
# 1. 自动识别本机已装客户端，备份并写入 MCP / Sidecar / 插件配置
npx github:PrincessGray/mesh-harness install

# 2. 启动本地服务与 Web 界面（默认 http://127.0.0.1:4321/，端口占用会自动顺延）
npx github:PrincessGray/mesh-harness start
```

已打开的 Codex / Antigravity / DSH 重启一次即可生效。运行 `npx github:PrincessGray/mesh-harness status` 可查看端口和在线状态。

其他入口：

| 方式 | 命令 |
| :--- | :--- |
| Agent Skills | `npx skills add PrincessGray/mesh-harness` |
| Claude Code / Copilot CLI 插件 | `/plugin marketplace add PrincessGray/mesh-harness` 然后 `/plugin install mesh-harness@princessgray` |
| 源码运行 | `git clone https://github.com/PrincessGray/mesh-harness.git && cd mesh-harness && node bin/mesh-harness.mjs install && node bin/mesh-harness.mjs start` |
| 对方免安装接入 | 把发起方生成的一次性口令分享语直接发给对方 Agent 即可 |

---

## 功能说明

### 1. 本机多端会话管理与互相派活

打开 `http://127.0.0.1:4321/`，无需登录就能查看和回复本机各端会话。在原生客户端里也可以直接让另一个端干活，完成后结果自动回到原会话：

- **`chat`**：同步问答。对方会话正忙时，自动基于完整历史拉一条只读分支回答，不打断主线。
- **`task` / `cowork`**：异步派活，跑完自动唤醒原发起会话并回传结果，支持感知原生端审批弹窗。
- **`handoff`**：只同步上下文和交接单，不唤醒对方。

![纯本地界面](docs/assets/01-first-launch-dark.png)

### 2. 跨机 / 跨人连接（可选）

在左上角 **「⚙ 设置 → 自托管云端协作（可选）」** 填入自托管云端地址和 Token 后，界面会切出 **组网**（退出登录即回到纯本地）：

- **一次性口令**：选中一个本机会话发码（可填备注和有效期），对方无需安装即可提问并拿到回复。
- **直接连接**：纯人际聊天，不绑定也不唤醒任何 Agent。
- **会话连接**：绑定双方会话（2 人 + 2 Agent），支持备注、附件、原窗口重建连接，以及按 `@` 控制的唤醒与可见范围：

| 发送方式 | 行为 |
| :--- | :--- |
| 不 `@` 任何 Agent | 两边 Agent 都不唤醒，也不会看到这条消息 |
| 只 `@` 自己的 Agent | 只唤醒自己的 Agent，对方 Agent 看不到这条提问和回复 |
| `@` 对方 Agent 或 `@所有人` | 唤醒对应 Agent，并自动补全上次以来有权看的未读消息 |
| Agent 通过 MCP 派活 | 仅绑定该频道的会话可见、可发，完成后结果自动回到发起会话 |

![会话连接](docs/assets/14-session-4role-light.png)

### 3. 本机与跨设备群聊

可以把本机多个会话拖进同一个群，登录后也可以邀请云端联系人入群：

- 被邀请人收到蓝色 `待你接受` 提示，点开挂载自己本机会话即可入群，每个人只管理自己的 Agent；
- 支持 `@单个成员` 定向唤醒、`@所有人` 并行处理，以及跨设备 Agent 接力（带跳数上限，防止死循环）。

![跨端群聊邀请](docs/assets/15-cloud-group-invite.png)

![跨端群聊](docs/assets/16-cloud-group-chat-light.png)

详细操作步骤见 [完整图文使用指南（docs/GUIDE.md）](docs/GUIDE.md)。

---

## 支持的客户端

目前内置以下适配器，并按统一接口持续扩展：

| 客户端 | 接入方式 | 说明 |
| :--- | :--- | :--- |
| **Codex** | `codex queue` + MCP | 读写历史、派活回流、新建会话、忙时只读分支、群聊 / 跨端 |
| **Antigravity** | 桌面 Sidecar + MCP | 读写历史、派活回流、审批感知、忙时只读分支、群聊 / 跨端 |
| **DeepSeek (DSH)** | 原生热加载插件（工具名 `mesh_send_message`） | 读写历史、派活回流、新建会话、审批感知、群聊 / 跨端 |
| **豆包 (Doubao)** | 官方 CLI（按需检测） | 读写历史、异步新建会话自动回流、群聊 / 跨端 |
| **WorkBuddy** | 本地索引 + CLI（按需检测） | 读写历史、任务恢复与回执校验、群聊 / 跨端 |

---

## 目录结构

```text
mesh-harness/
├── .claude-plugin/          # Claude Code 插件清单
├── bin/mesh-harness.mjs     # CLI 入口（install / start / status / pair）
├── src/
│   ├── server.mjs           # 本地 HTTP + SSE 服务
│   ├── mcp.mjs              # stdio MCP 服务
│   ├── setup.mjs            # 自动配置脚本
│   ├── runtime.mjs          # 端口发现与本地凭据
│   ├── core/                # 路由、各端适配器、群聊引擎、turn 状态管理
│   ├── cloud/               # 自托管云端协作、SSE、跨端群聊、一次性配对
│   ├── transport/           # HTTP / MCP 传输层
│   └── ui/                  # Web 控制台与图标
├── skills/                  # Agent Skills（mesh-harness / mesh-link）
├── docs/                    # 图文使用指南与截图
├── tests/                   # 离线与集成测试（不打入 npm 包）
├── .mcp.json
├── LICENSE
├── package.json
└── README.md
```

---

## 安全与测试

- 默认无外联；本地 HTTP 仅监听 `127.0.0.1`，带 Origin 校验与本地 Bearer Token（`~/.codex-bridge/token`）。
- 账本、游标和凭据均保存在本机。
- 运行测试：

```bash
npm test
```

## License

Copyright (c) 2026 Mesh Harness Contributors. Licensed under [LGPL-3.0-only](LICENSE).
