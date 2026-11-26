# AGENT_INSTALL.md — AI 代理安装与验收指南

> 本文档专供 **AI Coding Agent**（Antigravity、DS Bot Chief 等）阅读执行。请严格按顺序完成探测、备份、安装、校验与交付，**不要跳过验证步骤，也不要硬编码示例用户名或路径**。

---

## 第 1 步：探测用户本机真实环境

动手前，先用命令读取用户的真实环境信息（不要猜测路径）：

1. **操作系统与用户主目录**：
   - Windows：`%USERPROFILE%`、`%LOCALAPPDATA%`
   - macOS / Linux：`$HOME`
2. **定位正在生效的 DS Bot / DSH 实例与 Profile 目录**：
   - 检查运行中进程的启动参数或环境变量 `DSH_HOME`。
   - 检查 DS Bot 的 `locations.json`（Windows 通常在 `%APPDATA%\DeepSeek Bot\locations.json`），读出 `dataDir`（例如 `~/.ds-bot` 或 `~/.dsh`）与 `workspace`（例如 `~/DeepSeek Bot`）。
   - 找到活跃的 profile 目录（例如 `<dataDir>\profiles\ds-bot` 或 `<dataDir>\profiles\desktop`），确认其中存在 `package.json` 与 `cordis.patch.yml`。
3. **定位可执行文件**：
   - **Node.js**（`node` 绝对路径，供 `sidecar.json` 使用，推荐 `>= 18`）
   - **Python 3**（`python` 或 `python3`，供 `write_reply.py` 使用）
   - **Antigravity 主程序与 `language_server`**：
     - Windows 默认：`%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe` 与 `%LOCALAPPDATA%\Programs\antigravity\resources\bin\language_server.exe`
4. **确认网络代理（如有）**：
   - 询问或探测用户当前是否使用本地代理端口（常见如 `127.0.0.1:7897` 或 `7890`）及代理客户端路径（可选）。若用户无需代理检测，在 `cordis.patch.yml` 中保持默认或提示即可。
5. **确认目录选择**：
   - 推荐将 `<WORKSPACE_DIR>` 设为 DS Bot 的 `workspace`（通常为 `~/DeepSeek Bot`），`<BRIDGE_DIR>` 设为 `<WORKSPACE_DIR>/antigravity-bridge`。

---

## 第 2 步：改前备份（必须执行）

在修改以下任何现有文件前，先复制带时间戳的 `.bak` 备份（并记下备份路径以便在交付时告知用户如何还原）：
- `<PROFILE_DIR>/package.json` → `<PROFILE_DIR>/package.json.bak-agybridge-<YYYYMMDD>`
- `<PROFILE_DIR>/cordis.patch.yml` → `<PROFILE_DIR>/cordis.patch.yml.bak-agybridge-<YYYYMMDD>`
- 若目标目录已存在旧版 `antigravity-bridge` 插件、`dsbot-bridge` sidecar 或 skill，也先备份。

---

## 第 3 步：部署 4 个核心组件

### 3.1 部署运行目录 `<BRIDGE_DIR>`（如 `~/DeepSeek Bot/antigravity-bridge`）
1. 创建目录：`<BRIDGE_DIR>` 及其子目录 `inbox`、`outbox`、`processing`、`archive`、`attachments`、`logs`。
2. 从本仓库 `bridge-runtime/` 复制：
   - `write_reply.py` → `<BRIDGE_DIR>/write_reply.py`（注意：`write_reply.py` 默认使用脚本自身所在目录，无需硬编码路径）
   - `PROTOCOL.md` → `<BRIDGE_DIR>/PROTOCOL.md`
   - 若 `<BRIDGE_DIR>/memory.md` 不存在，则将 `memory.example.md` 复制为 `<BRIDGE_DIR>/memory.md`，并把其中的 `{{WORKSPACE_DIR}}` 和 `{{BRIDGE_DIR}}` 替换为用户真实路径。

### 3.2 部署 DS Bot 插件（必须三处齐全）
DS Bot / DSH 插件必须满足以下三处才能被正常加载：
1. **插件源码落地**：将本仓库 `dsbot-plugin/` 完整复制到 `<PROFILE_DIR>/local/antigravity-bridge/`（包含 `package.json`、`lib/index.js`、`test/bridge.test.mjs`）。
2. **声明依赖**：在 `<PROFILE_DIR>/package.json` 的 `dependencies` 中添加：
   ```json
   "antigravity-bridge": "file:./local/antigravity-bridge"
   ```
3. **模块解析入口**：确保 `<PROFILE_DIR>/node_modules/antigravity-bridge` 指向 `<PROFILE_DIR>/local/antigravity-bridge`（Windows 使用 `cmd /c mklink /J` 创建 Junction；macOS/Linux 使用 `ln -s`）。
4. **写入配置补丁**：在 `<PROFILE_DIR>/cordis.patch.yml` 末尾的 `- insert:` 块（或新建 `- insert:` 块）中加入：
   ```yaml
   - insert:
       - id: antigravity-bridge
         name: antigravity-bridge
         config:
           bridgeDir: <BRIDGE_DIR>
           botNamePattern: "antigravity|\\bagy\\b"
           proxyHost: 127.0.0.1
           proxyPort: <PROXY_PORT>
           timeoutMs: 300000
           autoHeal: true
           headless: false
   ```
   > 注意：若用户不想固定机器人名称为 `Antigravity` / `AGY`，可在配置中额外添加 `botIds: ["<该机器人的 session/bot ID>"]`。若用户需要 `/vpn` 自动拉起特定代理客户端，可配置 `vpnExes` 与 `vpnProcessNames`。

### 3.3 部署 Antigravity Sidecar (`dsbot-bridge`)
1. 目标目录：`~/.gemini/config/sidecars/dsbot-bridge/`
2. 复制 `antigravity-sidecar/watcher.mjs` 到该目录。
3. 读取 `antigravity-sidecar/sidecar.json.template`，替换所有占位符后写入 `~/.gemini/config/sidecars/dsbot-bridge/sidecar.json`：
   - `{{NODE_EXE}}`：实际 Node.js 绝对路径（JSON 中反斜杠需转义，或使用 `/`）
   - `{{BRIDGE_DIR}}`：实际 `<BRIDGE_DIR>` 路径
   - `{{WORKSPACE_URI}}`：`file:///` 格式的工作区 URI（含中文或空格需 URL 编码，如 `%20`）
   - `{{BRIDGE_DIR_POSIX}}`：正斜杠格式的 `<BRIDGE_DIR>` 路径（用于 `access_grants`）
4. 检查生成后的 `sidecar.json` 是否为合法 JSON。

### 3.4 部署 Antigravity Skill (`dsbot-bridge`)
1. 目标目录：`~/.gemini/config/skills/dsbot-bridge/`
2. 读取 `antigravity-skill/SKILL.md.template`，替换以下占位符后写入 `~/.gemini/config/skills/dsbot-bridge/SKILL.md`：
   - `{{BRIDGE_DIR}}`：`<BRIDGE_DIR>` 实际路径
   - `{{WORKSPACE_DIR}}`：`<WORKSPACE_DIR>` 实际路径
   - `{{WORKSPACE_DIR_POSIX}}`：正斜杠格式的 `<WORKSPACE_DIR>` 路径

---

## 第 4 步：自动化校验（必须全部通过再交付）

依次执行以下检查并确认全部退出码为 `0`：

1. **JS 语法检查**：
   - `node --check "<PROFILE_DIR>/local/antigravity-bridge/lib/index.js"`
   - `node --check "~/.gemini/config/sidecars/dsbot-bridge/watcher.mjs"`
2. **插件行为回归测试**（覆盖 Bot 放行、收发闭环、`/new` 与模型切换、`/status`、双向图片/PDF、以及 `ELECTRON_RUN_AS_NODE=1` 隔离）：
   - `node "<PROFILE_DIR>/local/antigravity-bridge/test/bridge.test.mjs"`
3. **Python 回传脚本检查**：
   - `python -m py_compile "<BRIDGE_DIR>/write_reply.py"`
4. **Sidecar JSON 校验**：
   - 用 `node -e "JSON.parse(require('fs').readFileSync('...sidecar.json','utf8'))"` 校验合法性。
5. **Sidecar 单次自检（可选）**：
   - `node "~/.gemini/config/sidecars/dsbot-bridge/watcher.mjs" --once`（会写出并清理一次测试心跳，确认无报错）。

---

## 第 5 步：交付用户与最终验收

完成安装并测试全部通过后，向用户清晰说明以下 **4 件事**：

1. **目前尚未在运行中进程生效，需要重启**：
   - **DS Bot**：从系统托盘完全退出并重新打开 DS Bot，以加载新插件。
   - **Antigravity**：在左侧 **Automations** 中开启 **`DS Bot Bridge`** Sidecar（若刚新建配置，建议重启一次 Antigravity 刷新 Sidecar 与 Skill 列表）。
2. **在 DS Bot 中创建专属机器人**：
   - 在 DS Bot 里新建一个机器人，名称包含 **`Antigravity`** 或 **`AGY`**（例如 `Antigravity`），或在 `cordis.patch.yml` 的 `botIds` 中绑定其 ID。
   - 提醒用户：给该机器人发消息不消耗 DS Bot Token。
3. **验收步骤**：
   - 在 DS Bot 给 `Antigravity` 发 `/status` 查看桥接心跳与进程状态；
   - 再发一句「你好，测试一下自动联通」验证完整首轮收发；
   - 可选：发一张图片或测试 `write_reply.py --file` 验证附件收发。
4. **如何还原**：
   - 告知用户第 2 步生成的 `.bak` 备份路径，如有需要可覆盖还原并删除新增的插件、Sidecar 与 Skill 目录。
