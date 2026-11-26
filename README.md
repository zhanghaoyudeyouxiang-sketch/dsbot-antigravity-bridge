# DS Bot ↔ Antigravity Bridge

专为想在 DS Bot 中使用 **Google Antigravity**、又担心第三方 CLI 封号的用户设计：全原生内置 `Sidecar + agentapi`，非外部 CLI/OAuth 劫持，**零安全风险**。

> **为什么安全可靠**：不走任何外部 CLI 模拟、不抓取浏览器 Cookie/OAuth、不做 UI 自动点击。完全通过 Antigravity 官方桌面端原生内置的 **`Sidecar + language_server agentapi`** 下发到真实 IDE 对话中执行，所有消息都在桌面客户端侧栏原生生成、**零安全风险**；交由 AI 探测环境并强制备份后安全安装。

---

## 为什么安全可靠（核心设计原则）

- **纯官方原生桌面内执行，远离 CLI / 脚本封号风险**：完整复用 Google Antigravity 官方自带的 **Sidecar 机制** 与本地 **`language_server agentapi`** 子命令。本质上等价于你在自己电脑的 Antigravity IDE 里正常开对话聊天——不跑第三方套壳 CLI、不模拟 UI 键鼠操作、不劫持 OAuth Token、不走非官方逆向接口，所有对话都在本机 Antigravity 客户端侧栏真实落地、可随时人工接管。
- **纯本地闭环流转，数据不出本机**：消息、附件与交付物仅通过本机 `inbox/ ↔ outbox/` 文件总线交换，不经过任何外部中转服务器；Token、代理端口与个人路径完全隔离在本地运行目录中。
- **最小权限与无损安装**：仅针对匹配的 Antigravity 机器人转发（`Chief` 等普通 DS Bot 原样放行）；安装流程强制要求先只读探测环境并备份原有 `cordis.patch.yml` 与插件目录，失败可秒级无损回滚。

---

## 核心能力

- **零 DS Bot Token 消耗**：在 `llm/stream` 拦截专属机器人请求，直接转发给本机 Antigravity 执行，原样回传完整回复，无中转模型压缩或转述失真。
- **双向图片与文件支持（含 PDF / Office / 图表）**：
  - **DS Bot → Antigravity**：在 DS Bot 发送的图片或文件附件会自动导出至 `attachments/<msgId>/` 并提示 Antigravity 用 `read_file` 读取。
  - **Antigravity → DS Bot**：支持 Markdown 内嵌图片 `![说明](<路径>)` 与 `write_reply.py --file` 原生交付卡片（桌面端预览/打开，手机端下载）。
- **多轮上下文与新会话隔离**：自动维护 `dsbotSessionId ↔ Antigravity conversationId` 映射；支持私聊与群聊（`@Antigravity`）独立上下文；空闲超 6 小时自动开新对话。
- **实用快捷指令**：
  - `/new <问题>`：强制 Antigravity 开全新空白对话回答
  - `/pro <问题>` / `/flash <问题>` / `/flash_lite <问题>`：切换指定模型档位开新对话
  - `/model <模型ID> <问题>`：使用指定模型 ID 开新对话
  - `/status`：查看代理端口、Antigravity 进程、Sidecar 心跳与会话映射状态
  - `/wake`：自动拉起 Antigravity 并等待 Sidecar 心跳就绪（已解决 `ELECTRON_RUN_AS_NODE=1` 继承问题）
  - `/vpn`：检测或尝试拉起本地代理客户端
  - `/check [msgId]`：拉取超时长任务后续完成的回复

---

## 仓库结构

```text
dsbot-antigravity-bridge/
├── README.md                    # 本说明文件
├── AGENT_INSTALL.md             # 写给 AI 的安装与验收 SOP（AI 安装时直接按此执行）
├── LICENSE                      # Apache-2.0
├── .gitignore
├── dsbot-plugin/                # DS Bot 侧本地插件 (antigravity-bridge)
│   ├── package.json
│   ├── lib/index.js
│   └── test/bridge.test.mjs
├── antigravity-sidecar/         # Antigravity 侧原生 Sidecar (dsbot-bridge)
│   ├── sidecar.json.template
│   └── watcher.mjs
├── antigravity-skill/           # Antigravity 侧处理技能模板
│   └── SKILL.md.template
└── bridge-runtime/              # 运行目录模板
    ├── PROTOCOL.md
    ├── write_reply.py
    └── memory.example.md
```

---

## 如何安装（直接交给你的 AI）

1. 将本仓库克隆或下载到本机任意目录（或直接把仓库地址发给 Antigravity / DS Bot）。
2. 对你的 AI 发送下面这段话即可：

```text
请阅读本仓库里的 AGENT_INSTALL.md，帮我把 DS Bot ↔ Antigravity 桥接安装到我当前这台电脑上。
要求：先探测我本机实际的 DS Bot profile 目录、Node/Python 路径和代理端口再动手；修改任何配置文件前先备份；装完后跑通全部测试，再告诉我怎么重启生效和验收。
```

---

## 运行机制简图

```text
DS Bot (Antigravity 机器人)
  │  1. 导出用户附件 -> attachments/<msgId>/
  │  2. 写入请求     -> inbox/<msgId>.json
  ▼
Antigravity Sidecar (dsbot-bridge / watcher.mjs)
  │  3. 认领到 processing/<msgId>.json
  │  4. 通过 language_server agentapi 投递至对应 conversationId
  ▼
Antigravity Agent (遵循 dsbot-bridge SKILL.md)
  │  5. 读取附件、完成任务、将生成文件放进工作区
  │  6. 写入 <msgId>.reply.md 并执行 write_reply.py [--file ...]
  ▼
outbox/<msgId>.json
  │  7. DS Bot 插件 fs.watch 秒级回传文本并追加 deliverables/presented 卡片
  ▼
DS Bot 聊天界面（桌面端 / 手机端 / 群聊）
```

## License

Apache-2.0
