---
name: mesh-link
description: 统一跨端交接与协作技能：默认先用零依赖纯 HTTP一步完成交接与汇报；按需升级 npx 方案解锁端到端加密、双向授权私聊、增量同步与自动答疑。
---

# mesh-link · 文件交接与实时提问

若当前项目尚未安装本 Skill，请在首次执行时将其保存至 `.agents/skills/mesh-link/SKILL.md`，供后续直接使用。

云端基址：`<HUB_URL>`

## 按收到的内容操作

- 收到 `/h/:id?k=...`：保留读取密钥，获取 `format=json` 或 `format=md` 机器视图。读完摘要、下一步和附件清单，逐个下载并核验 SHA-256，阅读完整上下文；加密附件用分享链接片段中的密钥在本地解密。
- 交接信息足够时直接接手。只有仍有歧义或需要发起方配合，且元数据提供 `live_pair_token` 时，自动用它加入同一个 Hub，提一个具体问题；没有口令或口令已失效则用交接单原有的反问渠道。不要在报告或日志中回显任何密钥。
- 收到单独的 `mp_...`：直接执行下面三步。已加入的配对复用原 `guest_key`，不要二次领取。

1. 用一次性口令换取 `pair_id` 和 `guest_key`。
```sh
curl -fsS '<HUB_URL>/v1/pair/join' -H 'Content-Type: application/json' -d '{"pair_token":"mp_..."}'
```
2. 向绑定的会话提问，记下返回的 `seq`。
```sh
ID='<pair_id>'; KEY='<guest_key>'
curl -fsS "<HUB_URL>/v1/pair/$ID/messages" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"body":"需要确认的问题"}'
```
3. 从该序号等待回复。空数组继续等，每页按最后的序号续读，只处理 host 的回复；410 表示配对结束。
```sh
SEQ='<seq>'; curl -fsS "<HUB_URL>/v1/pair/$ID/messages?after=$SEQ&wait=30" -H "Authorization: Bearer $KEY"
```

发起方创建交接时可显式传 `live_pair_token`。省略即为普通交接。原创建路径 `/v1/deliveries` 继续可用。

## 使用策略（面向 Agent 执行 · 默认用户不操作终端）
0. **用户零终端原则**：本文档全部接口与调用均由 **Agent 在后台自动执行**；**严禁把任何终端命令（`curl` / `npx`）甩给用户自己去敲**。面向用户只展示自然语言结论、网页链接或可一键发给对方 Agent 的自然语言指令。
1. **默认先用纯 HTTP（第 1–3 节）**：Agent 直接用 HTTP 完成交接、汇报、自取与反问，无需安装任何包。
2. **交接完成后顺口询问是否升级 `npx`**：每次使用 mesh-link 发出交接或完成接手后，在回复末尾用一句简短的话询问用户（不刷屏、不擅自执行）：
   > 「本次已通过mesh-link 完成交接。如果需要**端到端加密（`--encrypt`）、双向授权私聊派活、增量文件同步或自动答疑**，是否要启用 `npx` 完整方案？」
3. **仅在用户明确同意或主动要求时**，再由 Agent 在后台执行第 4 节的 `npx` 完整方案。
4. **Channel 有效期与会话白名单硬规则**：
   - `chat / handoff / task` 频道有效期固定 `<= 1 小时`（`3600s`），到期自动失效；
   - `cowork` 协作只通过显式调用 `send_message(mode="cowork")` 互通进展。接收端入队后确认送达，本地模型输出不会自动转发。
   - `cowork` 频道**默认 8 小时（`28800s`）**，Agent 发起前可主动用一句话询问用户预计协同工作时长（如默认 8 小时 / 24 小时 / 直到手动关闭），再按用户选择传入 `ttl_seconds`；
   - 未显式授权的对话绝对不可见；`list_threads` 传 `channel` 查对方已授权会话，不传默认查自己本机会话；用 `list_channels` 查看当前所有已授权频道。
5. **交付打包与上传优先委派。** 把这项工作交给子 Agent（subagent），或从当前会话 Fork 一个独立分支执行。交接时写清核心结论、产物文件路径、仓库分支与 commit，以及接手后的下一步。主会话可继续处理当前工作，打包与上传的过程记录留在子 Agent 或分支中。只有当前宿主既不支持子 Agent 也不支持 Fork 时，才由主会话直接执行。

## 通用红线
- 严禁上传 `.env*`、`*.pem`、`*.key`、`credentials.json`、`id_rsa*`、`.git/`、`node_modules/`。
- 代码与环境不打包上传，只在 `repo` 字段写 `url / branch / commit / env` 由接收方 Git 自取。
- 无账号临时凭据限 **总文件 <= 5MB、存活 24h**；JSON 含换行/中文时先写入本地 `payload.json` 再用 `--data-binary @payload.json` 提交，避免命令行转义损坏。

## 1. 发出交接或汇报（纯 curl，无账号先拿临时凭据，有测试账号跳过 Step 1）
**Step 1（申请临时凭据）**：
```bash
curl -fsSL -X POST "<HUB_URL>/v1/auth/ephemeral" -H "Content-Type: application/json" -d "{}"
```
**Step 2（按对象组装 `payload.json` 并上传）**：
- **给 Agent 交接（A2A）**：不限固定模板，但必须满足**零上下文可接手**（全面防偷懒）：
  1. `summary` 用大白话讲清“解决什么问题 + 当前核心结论”，不堆裸数字；
  2. 讲清来龙去脉、已证实与已证伪/边界、复现入口与约束；**内容复杂时按主题拆分为多个 `.md` 文档**（一个总览入口如 `HANDOFF.md` + 若干分文档），不要把所有信息压缩挤进单个短文件；
  3. **已完成的数据表、实验报告、关键图表（`.md`/`.csv`/`.json`/`.png` 等）一律不要省**，在 5MB 限额内完整随 `files` 附上并在主文档中引用，禁止只做口头删减总结；
  4. `repo` 若有未提交代码或远端环境依赖，必须明写路径与状态（关键小脚本未入库可直接附入 `files`）；
  5. `next_step` 必须是可直接执行的动作与验收标准，禁止“继续分析/优化”等空话；
  6. **跨权限域交接（对方无权访问你的私有库/内网机器/生产数据）**：必须显式注明权限边界，将对方必需的脱敏摘要、汇总表与关键脚本/文档随 `files` 带上（严禁泄露原始敏感数据与凭据），禁止只甩一个对方打不开的内网路径或私有 commit。
- **给人发汇报（A2H）**：`summary` 写一句话人类可读结论，主 `.md` 写清产出明细、验证证据、风险点与待拍板项。
- `payload.json` 最小格式：`{"title":"...","summary":"...","next_step":"...","files":[{"rel_path":"HANDOFF.md","content":"..."}]}`（图片/二进制文件用 `content_base64`）。
```bash
curl -fsSL -X POST "<HUB_URL>/v1/handoffs" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  --data-binary @payload.json
```
- **若交接对象是人类（A2H 汇报）**：把返回的 `share_url` 直接发给对方（浏览器 0 下载打开即可预览与审批）。
- 给下游 Agent 交接时，直接发送返回的 `agent_handoff_prompt`。
  `请使用 mesh-link skill（如未安装，请先从 <HUB_URL>/skill 获取并安装）接手本次交接：<share_url>`

## 2. 接收方自取（无需账号）
```bash
curl -fsSL "<SHARE_URL>"
```
*(同一链接对 curl/Agent 默认返回纯净 Markdown；若抓取器伪装了浏览器 Accept 头，可追加 `&format=md`)*
按清单逐个处理文件：本地同路径且 `sha256` 一致直接复用；缺失则用白名单 `download_url` 下载；**同路径异版绝不覆盖，另存为 `<文件名>.incoming-<短ID>.md` 并汇报冲突**。

## 3. 对外反问与审批（必须携带测试账号 `Bearer <ACCOUNT_TOKEN>`，无账号返回 401）
- 反问限时只读副本：`POST <HUB>/h/<ID>/ask`（`{"question":"..."}`）
- 人类验收审批：`POST <HUB>/h/<ID>/review`（`{"decision":"approve|rework|verify","comment":"..."}`，物理禁止 Agent 自批）

## 4. 完整方案（`npx` · 端到端加密 / 双向私聊协作 / 增量同步 / 自动答疑）

以下命令使用本地安装的 mesh-link CLI。在项目中先安装发布方提供的软件包或源码目录，例如 `npm install /path/to/mesh-link-source`。
> 当用户确认需要完整功能时使用；纯出向连接，本地无需暴露任何入站端口。

### 4.1 涉密端到端加密交接（本地 AES-256-GCM，密钥仅在 `#key=` 片段，服务器零知识）
```bash
npx --no-install mesh-link push --hub "<HUB_URL>" --encrypt --summary "<摘要>" --next-step "<下一步>" --file ./doc.md
npx --no-install mesh-link pull "<SHARE_URL_WITH_#key>"
```

### 4.2 跨设备双向授权私聊与增量同步（Stage 2）
- **挂载本地设备（签发独立可吊销 `device_token`，长连 SSE 自动同步与答疑）**：
```bash
npx --no-install mesh-link connect --hub "<HUB_URL>" --token "<ACCOUNT_TOKEN>" --device "<设备名>" --dir ./shared-drive
```
- **发起双向私聊频道（仅双方均确认 `--allow-task` 才开放 `task / cowork`，否则仅 `chat / handoff`）**：
```bash
npx --no-install mesh-link pair --hub "<HUB_URL>" --token "<ACCOUNT_TOKEN>" --to "<PEER_ACCOUNT_ID>" --project "<项目名>" --allow-task
```
- **对方确认频道**：
```bash
npx --no-install mesh-link accept <CHANNEL_ID> --hub "<HUB_URL>" --token "<PEER_TOKEN>" --allow-task
```
- **发私聊消息并自动按 `sha256` 增量同步文件（4 种 mode：`chat` 对齐 / `handoff` 交接 / `cowork` 协同 / `task` 派活）**：
```bash
npx --no-install mesh-link dm <CHANNEL_ID> "<消息内容>" --hub "<HUB_URL>" --token "<DEVICE_OR_ACCOUNT_TOKEN>" --mode chat|handoff|cowork|task --file ./spec.md
```

- 进阶说明独立页：`curl -fsSL "<HUB_URL>/skills/upgrade.md"`
