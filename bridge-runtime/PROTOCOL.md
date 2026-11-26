# DS Bot ↔ Antigravity 全自动桥接协议

本目录是 **DS Bot**（通过本地 DSH 插件 `antigravity-bridge`）与 **Antigravity**（通过原生 Sidecar `dsbot-bridge` + Skill `dsbot-bridge`）之间的本地全自动消息总线。

## 目录结构

```text
<BRIDGE_DIR>\
├── PROTOCOL.md        # 本协议说明
├── memory.md          # 双方共享的轻量长期记忆（只存摘要/偏好，不存长对话全文）
├── write_reply.py     # 原子打包写入 outbox/<msgId>.json 的辅助脚本
├── heartbeat.json     # Antigravity Sidecar 每 10 秒刷新的存活心跳
├── sessions.json      # DS Bot sessionId <-> Antigravity conversationId 映射表
├── inbox\             # DS Bot -> Antigravity 待处理消息 (<msgId>.json)
├── outbox\            # Antigravity -> DS Bot 回复消息 (<msgId>.json)
├── processing\        # Sidecar 已认领正在处理的消息快照
├── attachments\       # DS Bot 入站图片/文件附件导出目录 (<msgId>\...)
├── archive\           # 已完成归档
└── logs\              # 运行日志 (sidecar.log / plugin.log)
```

## 消息格式

### 1. 请求 (`inbox/<msgId>.json`)
```json
{
  "msgId": "20261126-101500-a1b2c3",
  "dsbotSessionId": "session-xxxx",
  "botId": "session-yyyy",
  "botName": "Antigravity",
  "text": "用户的原始消息内容",
  "isFirstTurn": true,
  "newSession": false,
  "model": "",
  "attachments": [
    {
      "kind": "image",
      "name": "chart.png",
      "mediaType": "image/png",
      "bytes": 12345,
      "path": "<BRIDGE_DIR>\\attachments\\<msgId>\\1-chart.png"
    }
  ],
  "createdAt": "2026-11-26T10:15:00.000Z"
}
```

### 2. 回复 (`outbox/<msgId>.json`)
必须**原子写入**：先写 `outbox/<msgId>.tmp`，写完后重命名为 `outbox/<msgId>.json`。
```json
{
  "msgId": "20261126-101500-a1b2c3",
  "dsbotSessionId": "session-xxxx",
  "conversationId": "antigravity-conversation-uuid",
  "status": "ok",
  "reply": "给用户展示的完整回复内容（Markdown，可用 ![说明](<路径>) 内嵌图片）",
  "files": [
    {
      "path": "<WORKSPACE_DIR>\\report.pdf",
      "description": "生成的 PDF 报告"
    }
  ],
  "completedAt": "2026-11-26T10:15:18.000Z"
}
```

## 在 DS Bot 里可用的快捷指令

直接发给名称包含 `Antigravity` 或 `AGY`（或已在 `botIds` 中绑定）的机器人即可：
- 普通消息：直接转发给 Antigravity，自动按当前 DS Bot 对话绑定上下文。
- `/new <问题>`：强制让 Antigravity 开一个全新对话再回答（不带旧上下文）。
- `/pro <问题>` / `/flash <问题>` / `/flash_lite <问题>`：使用指定档位模型开新对话回答。
- `/model <模型ID> <问题>`：使用指定模型 ID 开新对话回答。
- `/status`：查看代理端口、Antigravity 进程、Sidecar 心跳及当前会话映射状态。
- `/vpn`：检测并尝试拉起本地代理客户端。
- `/wake`：检测并自动拉起 Antigravity，等待 Sidecar 心跳就绪。
- `/check [msgId]`：拉取超时长任务后续完成的回复。
