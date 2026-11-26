// antigravity-bridge — DS Bot <-> Antigravity 全自动双向桥接插件
//
// 机制：
//   1. 识别名称匹配 /antigravity|agy/i 的专属 Bot（含私聊新会话 sessionId 与群聊会话）。
//   2. 在 agent/pre-step (step === 1) 抓取当前 sessionId、用户原文、以及是否首轮。
//   3. 在 llm/stream 拦截该 Bot 的模型调用（零 DS Bot Token 消耗、零转述失真）：
//      - 先自检本地代理端口与 Antigravity Sidecar 心跳，未启动则自动拉起；
//      - 将请求原子写入 antigravity-bridge/inbox/<msgId>.json；
//      - 通过 fs.watch + 轮询等待 Antigravity 写入 outbox/<msgId>.json，秒级回传到 DS Bot。
//   4. 当你在 DS Bot 里对同一个机器人点「新会话」时，sessionId 变化会自动触发 Antigravity 开启新对话。

import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const name = 'antigravity-bridge'
export const inject = []

const DEFAULT_TIMEOUT_MS = 300_000
const HEARTBEAT_MAX_AGE_MS = 45_000
const WAKE_WAIT_MS = 60_000
const VPN_WAIT_MS = 15_000
const STATE_CACHE_MS = 2_000

function homeDir() {
  return process.env.USERPROFILE || os.homedir()
}

function defaultStatePath() {
  if (process.env.DSH_HOME) {
    const p = path.join(process.env.DSH_HOME, 'bot', 'state.json')
    if (fs.existsSync(p)) return p
  }
  const dsBotState = path.join(homeDir(), '.ds-bot', 'bot', 'state.json')
  if (fs.existsSync(dsBotState)) return dsBotState
  return path.join(homeDir(), '.dsh', 'bot', 'state.json')
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function sanitizeFilename(name, fallback) {
  const base = path.basename(String(name || '').trim())
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+$/, '')
  return base || fallback
}

function extFromMediaType(mediaType) {
  const map = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/bmp': '.bmp',
    'image/svg+xml': '.svg',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
    'text/markdown': '.md',
    'text/csv': '.csv',
    'application/json': '.json',
  }
  return map[String(mediaType || '').toLowerCase()] || ''
}

function extractText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'image' || block.type === 'image_url') {
      const ref = block.attachment?.name || block.path || block.url || block.image_url?.url || ''
      parts.push(ref ? `[附带图片: ${ref}]` : '[附带图片]')
    } else if (block.type === 'file') {
      const ref = block.attachment?.name || block.path || block.name || ''
      parts.push(ref ? `[附带文件: ${ref}]` : '[附带文件]')
    }
  }
  return parts.join('\n').trim()
}

function checkTcpPort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port })
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function isProcessRunning(imageName) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false)
    execFile(
      'tasklist',
      ['/FI', `IMAGENAME eq ${imageName}`, '/NH'],
      { windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err) return resolve(false)
        resolve(String(stdout || '').toLowerCase().includes(imageName.toLowerCase()))
      },
    )
  })
}

export function launchDetached(exePath, args = [], options = {}) {
  try {
    if (!exePath || !fs.existsSync(exePath)) return false
    const env = { ...process.env, ...(options.env || {}) }
    if (!options.keepElectronRunAsNode) {
      delete env.ELECTRON_RUN_AS_NODE
    }
    const child = spawn(exePath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: Boolean(options.windowsHide),
      cwd: path.dirname(exePath),
      env,
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmpPath, filePath)
}

function makeMsgId() {
  const d = new Date()
  const pad = (n, len = 2) => String(n).padStart(len, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`
  const rand = crypto.randomBytes(3).toString('hex')
  return `${stamp}-${rand}`
}

function parseCommand(rawText) {
  const text = String(rawText || '').trim()
  if (/^\/status\b/i.test(text)) return { cmd: 'status' }
  if (/^\/vpn\b/i.test(text)) return { cmd: 'vpn' }
  if (/^\/wake\b/i.test(text)) return { cmd: 'wake' }

  let m = /^\/check(?:\s+(\S+))?$/i.exec(text)
  if (m) return { cmd: 'check', msgId: m[1] || '' }

  m = /^\/new(?:\s+([\s\S]+))?$/i.exec(text)
  if (m) return { cmd: 'forward', text: (m[1] || '').trim(), newSession: true, model: '' }

  m = /^\/(pro|flash|flash_lite)\s+([\s\S]+)$/i.exec(text)
  if (m) return { cmd: 'forward', text: m[2].trim(), newSession: true, model: m[1].toLowerCase() }

  m = /^\/model\s+(\S+)\s+([\s\S]+)$/i.exec(text)
  if (m) return { cmd: 'forward', text: m[2].trim(), newSession: true, model: m[1] }

  return { cmd: 'forward', text, newSession: false, model: '' }
}

export function apply(ctx, config = {}) {
  const home = homeDir()
  const bridgeDir = typeof config.bridgeDir === 'string' && config.bridgeDir
    ? config.bridgeDir
    : path.join(home, 'DeepSeek Bot', 'antigravity-bridge')
  const inboxDir = path.join(bridgeDir, 'inbox')
  const outboxDir = path.join(bridgeDir, 'outbox')
  const attachmentsDir = path.join(bridgeDir, 'attachments')
  const logsDir = path.join(bridgeDir, 'logs')
  const heartbeatPath = path.join(bridgeDir, 'heartbeat.json')
  const sessionsPath = path.join(bridgeDir, 'sessions.json')
  const logPath = path.join(logsDir, 'plugin.log')

  const statePath = typeof config.statePath === 'string' && config.statePath
    ? config.statePath
    : defaultStatePath()

  const botNameRegex = new RegExp(config.botNamePattern || 'antigravity|\\bagy\\b', 'i')
  const explicitBotIds = new Set(Array.isArray(config.botIds) ? config.botIds : [])
  const timeoutMs = Number.isInteger(config.timeoutMs) && config.timeoutMs > 1000
    ? config.timeoutMs
    : DEFAULT_TIMEOUT_MS
  const autoHeal = config.autoHeal !== false
  const headless = config.headless === true

  const antigravityExe = config.antigravityExe ||
    path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'antigravity', 'Antigravity.exe')

  const vpnExes = Array.isArray(config.vpnExes) && config.vpnExes.length > 0
    ? config.vpnExes
    : [
      'C:\\Program Files\\Clash Verge\\clash-verge.exe',
      'C:\\Program Files\\Clash for Windows\\Clash for Windows.exe',
    ]
  const vpnProcessNames = Array.isArray(config.vpnProcessNames) && config.vpnProcessNames.length > 0
    ? config.vpnProcessNames
    : ['clash-verge.exe', 'Clash for Windows.exe', 'mihomo.exe', 'FlClash.exe']
  const proxyHost = config.proxyHost || '127.0.0.1'
  const proxyPort = Number.isInteger(config.proxyPort) ? config.proxyPort : 7897

  function log(level, message, extra) {
    try {
      fs.mkdirSync(logsDir, { recursive: true })
      const line = `[${new Date().toISOString()}] [${level}] ${message}${extra ? ' ' + JSON.stringify(extra) : ''}\n`
      fs.appendFileSync(logPath, line, 'utf8')
    } catch {
      // ignore
    }
  }

  // ---- 识别专属 Antigravity Bot 会话 -----------------------------------
  let stateCache = { at: 0, sessionMap: new Map() }

  function loadTargetSessions(force = false) {
    const now = Date.now()
    if (!force && now - stateCache.at < STATE_CACHE_MS) {
      return stateCache.sessionMap
    }
    const map = new Map()
    try {
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
      const matchedBotIds = new Map()
      for (const bot of Object.values(state?.bots ?? {})) {
        if (!bot) continue
        const isMatch = explicitBotIds.has(bot.id) || botNameRegex.test(String(bot.name || ''))
        if (!isMatch) continue
        const meta = { botId: bot.id, botName: bot.name || 'Antigravity' }
        matchedBotIds.set(bot.id, meta)
        if (typeof bot.sessionId === 'string') map.set(bot.sessionId, meta)
        if (typeof bot.id === 'string') map.set(bot.id, meta)
        for (const part of bot.openParts ?? []) {
          if (typeof part?.sessionId === 'string') map.set(part.sessionId, meta)
        }
      }
      for (const room of Object.values(state?.rooms ?? {})) {
        for (const [botId, sessionId] of Object.entries(room?.sessions ?? {})) {
          const meta = matchedBotIds.get(botId)
          if (meta && typeof sessionId === 'string') {
            map.set(sessionId, { ...meta, roomId: room.id })
          }
        }
      }
    } catch (err) {
      log('WARN', 'Failed reading DS Bot state.json', { statePath, error: String(err) })
    }
    stateCache = { at: now, sessionMap: map }
    return map
  }

  function resolveBotMeta(sessionId) {
    let meta = loadTargetSessions(false).get(sessionId)
    if (!meta) meta = loadTargetSessions(true).get(sessionId)
    return meta || null
  }

  function readHeartbeat() {
    try {
      const hb = JSON.parse(fs.readFileSync(heartbeatPath, 'utf8'))
      const ageMs = typeof hb?.epochMs === 'number' ? Date.now() - hb.epochMs : Infinity
      return {
        exists: true,
        alive: Boolean(hb?.alive) && ageMs >= -5000 && ageMs <= HEARTBEAT_MAX_AGE_MS,
        ageMs,
        raw: hb,
      }
    } catch {
      return { exists: false, alive: false, ageMs: Infinity, raw: null }
    }
  }

  function readSessions() {
    try {
      return JSON.parse(fs.readFileSync(sessionsPath, 'utf8')) || {}
    } catch {
      return {}
    }
  }

  async function ensureVpn(signal) {
    const portUp = await checkTcpPort(proxyHost, proxyPort)
    if (portUp) return { ok: true, detail: `代理端口 ${proxyHost}:${proxyPort} 正常` }

    for (const proc of vpnProcessNames) {
      if (await isProcessRunning(proc)) {
        return { ok: true, detail: `检测到 ${proc} 正在运行（可能是 TUN 模式）` }
      }
    }

    if (!autoHeal) {
      return { ok: false, detail: `代理端口 ${proxyHost}:${proxyPort} 未通且未检测到 VPN 进程` }
    }

    let launched = ''
    for (const exe of vpnExes) {
      if (launchDetached(exe)) {
        launched = exe
        log('INFO', 'Auto-launched VPN client', { exe })
        break
      }
    }
    if (!launched) {
      return { ok: false, detail: `未找到可用的 VPN 可执行文件（检查路径：${vpnExes.join(', ')}）` }
    }

    const deadline = Date.now() + VPN_WAIT_MS
    while (Date.now() < deadline && !signal?.aborted) {
      if (await checkTcpPort(proxyHost, proxyPort)) {
        return { ok: true, detail: `已自动拉起 ${path.basename(launched)}，代理端口 ${proxyPort} 就绪` }
      }
      await sleep(1000, signal)
    }
    return {
      ok: true,
      detail: `已自动拉起 ${path.basename(launched)}（等待 ${VPN_WAIT_MS / 1000}s 未检测到 ${proxyPort} 端口，将尝试继续通信）`,
    }
  }

  async function ensureAntigravity(signal) {
    let hb = readHeartbeat()
    if (hb.alive) return { ok: true, detail: `Antigravity Sidecar 在线（心跳 ${Math.round(hb.ageMs / 1000)}s 前）` }

    const running = await isProcessRunning('Antigravity.exe')
    let launched = false
    if (!running && autoHeal) {
      const launchOptions = headless
        ? { windowsHide: true, env: { ELECTRON_OZONE_PLATFORM_HINT: 'headless' } }
        : {}
      launched = launchDetached(antigravityExe, [], launchOptions)
      log('INFO', 'Auto-launched Antigravity', { antigravityExe, launched, headless })
    }

    if (!autoHeal) {
      return {
        ok: false,
        detail: `Antigravity Sidecar 心跳不可用（Antigravity.exe ${running ? '运行中' : '未运行'}）。`,
      }
    }

    const deadline = Date.now() + WAKE_WAIT_MS
    while (Date.now() < deadline && !signal?.aborted) {
      await sleep(1500, signal)
      hb = readHeartbeat()
      if (hb.alive) {
        return {
          ok: true,
          detail: launched
            ? '已自动启动 Antigravity 并成功连上 Sidecar'
            : 'Antigravity Sidecar 心跳已恢复',
        }
      }
    }

    const stillRunning = await isProcessRunning('Antigravity.exe')
    return {
      ok: false,
      detail: [
        `等待 ${WAKE_WAIT_MS / 1000} 秒后仍未收到 Antigravity Sidecar 心跳。`,
        `- Antigravity.exe 状态：${stillRunning ? '运行中' : '未运行（拉起失败）'}`,
        `- 排查建议：`,
        `  1. 确认已在 Antigravity 左侧 **Automations** 里开启 **DS Bot Bridge** Sidecar；`,
        `  2. 若 Antigravity 卡在登录/更新弹窗，可让 Chief 用电脑操控截屏查看。`,
      ].join('\n'),
    }
  }

  function waitForOutboxReply(msgId, signal) {
    const outPath = path.join(outboxDir, `${msgId}.json`)
    fs.mkdirSync(outboxDir, { recursive: true })

    return new Promise((resolve) => {
      let settled = false
      let watcher = null
      let pollTimer = null
      let timeoutTimer = null

      const finish = (result) => {
        if (settled) return
        settled = true
        try { watcher?.close() } catch {}
        if (pollTimer) clearInterval(pollTimer)
        if (timeoutTimer) clearTimeout(timeoutTimer)
        signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }

      const tryRead = () => {
        if (!fs.existsSync(outPath)) return
        try {
          const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'))
          finish({ ok: true, data: parsed })
        } catch {
          // wait for complete write
        }
      }

      const onAbort = () => finish({ ok: false, aborted: true })
      if (signal?.aborted) return finish({ ok: false, aborted: true })
      signal?.addEventListener('abort', onAbort, { once: true })

      try {
        watcher = fs.watch(outboxDir, (_ev, filename) => {
          if (!filename || filename === `${msgId}.json`) tryRead()
        })
      } catch {
        // fallback to polling
      }

      pollTimer = setInterval(tryRead, 500)
      timeoutTimer = setTimeout(() => finish({ ok: false, timedOut: true }), timeoutMs)
      tryRead()
    })
  }

  async function buildStatusReport(sessionId) {
    const portUp = await checkTcpPort(proxyHost, proxyPort)
    const agyRunning = await isProcessRunning('Antigravity.exe')
    const hb = readHeartbeat()
    const sessions = readSessions()
    const mapped = sessions[sessionId]

    let vpnProc = '未运行'
    for (const proc of vpnProcessNames) {
      if (await isProcessRunning(proc)) {
        vpnProc = proc
        break
      }
    }

    return [
      '### Antigravity 桥接状态',
      `- **VPN 进程**：${vpnProc}`,
      `- **代理端口 (${proxyHost}:${proxyPort})**：${portUp ? '✅ 在线' : '❌ 未监听'}`,
      `- **Antigravity 进程**：${agyRunning ? '✅ 运行中' : '❌ 未运行'}`,
      `- **Sidecar 心跳**：${hb.alive ? `✅ 在线（${Math.round(hb.ageMs / 1000)}s 前）` : (hb.exists ? `⚠️ 已过期（${Math.round(hb.ageMs / 1000)}s 前）` : '❌ 尚未启动（请在 Antigravity 左侧 Automations 开启 DS Bot Bridge）')}`,
      `- **当前 DS Bot 会话**：\`${sessionId}\``,
      `- **映射的 Antigravity 对话**：${mapped?.conversationId ? `\`${mapped.conversationId}\`` : '（尚未建立，发送消息时将自动新建）'}`,
    ].join('\n')
  }

  function readOutboxCheck(requestedId) {
    fs.mkdirSync(outboxDir, { recursive: true })
    let targetId = requestedId
    if (!targetId) {
      const files = fs.readdirSync(outboxDir)
        .filter(f => f.endsWith('.json') && !f.endsWith('.tmp'))
        .sort()
      if (files.length === 0) return '目前 outbox 里还没有已完成的回复文件。'
      targetId = path.basename(files[files.length - 1], '.json')
    }
    const targetPath = path.join(outboxDir, `${targetId}.json`)
    if (!fs.existsSync(targetPath)) {
      return `⏳ 任务 \`${targetId}\` 尚未写入回复（可能仍在 Antigravity 后台处理中，稍后再发 \`/check ${targetId}\`）。`
    }
    try {
      const data = JSON.parse(fs.readFileSync(targetPath, 'utf8'))
      return String(data.reply || '（回复内容为空）')
    } catch (err) {
      return `读取回复 \`${targetId}\` 失败：${err.message}`
    }
  }

  async function materializeAttachments(msgId, content, signal) {
    if (!Array.isArray(content) || content.length === 0) return []
    let attachmentsSvc = null
    try {
      attachmentsSvc = ctx.get?.('attachments') ?? null
    } catch {
      attachmentsSvc = null
    }

    const results = []
    let targetDir = ''
    const ensureTargetDir = () => {
      if (!targetDir) {
        targetDir = path.join(attachmentsDir, msgId)
        fs.mkdirSync(targetDir, { recursive: true })
      }
      return targetDir
    }

    for (let idx = 0; idx < content.length; idx += 1) {
      const block = content[idx]
      if (!block) continue

      if (block.type === 'image' || block.type === 'image_url') {
        try {
          if (block.attachment && attachmentsSvc) {
            const mediaType = block.attachment.mediaType || block.attachment.mime || block.attachment.mimeType || ''
            const ext = extFromMediaType(mediaType) || '.png'
            let filename = sanitizeFilename(block.attachment.name, `image-${idx + 1}${ext}`)
            if (!path.extname(filename)) filename += ext
            const outPath = path.join(ensureTargetDir(), `${idx + 1}-${filename}`)

            let written = false
            if (typeof attachmentsSvc.readImage === 'function') {
              const res = await attachmentsSvc.readImage(block.attachment, signal)
              if (res?.data) {
                fs.writeFileSync(outPath, Buffer.from(res.data))
                written = true
              }
            }
            if (!written && typeof attachmentsSvc.imageHostPath === 'function') {
              const hostPath = attachmentsSvc.imageHostPath(block.attachment)
              if (hostPath && fs.existsSync(hostPath)) {
                fs.copyFileSync(hostPath, outPath)
                written = true
              }
            }
            if (written) {
              results.push({
                kind: 'image',
                name: filename,
                mediaType,
                bytes: fs.statSync(outPath).size,
                path: outPath,
              })
            }
          } else if (typeof block.path === 'string' && block.path && fs.existsSync(block.path)) {
            results.push({
              kind: 'image',
              name: path.basename(block.path),
              bytes: fs.statSync(block.path).size,
              path: block.path,
            })
          }
        } catch (err) {
          log('WARN', 'Failed extracting image attachment', { msgId, idx, error: String(err) })
        }
      } else if (block.type === 'file') {
        try {
          if (block.attachment && attachmentsSvc) {
            const mediaType = block.attachment.mediaType || block.attachment.mime || block.attachment.mimeType || ''
            const ext = extFromMediaType(mediaType)
            let filename = sanitizeFilename(block.attachment.name, `file-${idx + 1}${ext}`)
            if (ext && !path.extname(filename)) filename += ext
            const outPath = path.join(ensureTargetDir(), `${idx + 1}-${filename}`)

            let written = false
            if (typeof attachmentsSvc.fileHostPath === 'function') {
              const hostPath = attachmentsSvc.fileHostPath(block.attachment)
              if (hostPath && fs.existsSync(hostPath)) {
                fs.copyFileSync(hostPath, outPath)
                written = true
              }
            }
            if (!written && typeof attachmentsSvc.readFileStream === 'function') {
              const chunks = []
              for await (const chunk of attachmentsSvc.readFileStream(block.attachment, signal)) {
                chunks.push(Buffer.from(chunk))
              }
              fs.writeFileSync(outPath, Buffer.concat(chunks))
              written = true
            }
            if (written) {
              results.push({
                kind: 'file',
                name: filename,
                mediaType,
                bytes: fs.statSync(outPath).size,
                path: outPath,
              })
            }
          } else if (typeof block.path === 'string' && block.path && fs.existsSync(block.path)) {
            results.push({
              kind: 'file',
              name: block.name || path.basename(block.path),
              bytes: fs.statSync(block.path).size,
              path: block.path,
            })
          }
        } catch (err) {
          log('WARN', 'Failed extracting file attachment', { msgId, idx, error: String(err) })
        }
      }
    }

    return results
  }

  function presentDeliveredFiles(turn, msgId, outData) {
    const rawFiles = Array.isArray(outData?.files) ? outData.files : []
    if (rawFiles.length === 0 || typeof turn?.session?.append !== 'function') return

    const validFiles = []
    for (const item of rawFiles) {
      const rawPath = typeof item === 'string' ? item : item?.path
      if (typeof rawPath !== 'string' || !rawPath.trim()) continue
      const resolvedPath = path.resolve(rawPath.trim())
      try {
        if (!fs.statSync(resolvedPath).isFile()) continue
      } catch {
        continue
      }
      const desc = typeof item === 'object' && typeof item?.description === 'string' ? item.description.trim() : ''
      validFiles.push(desc ? { path: resolvedPath, description: desc } : { path: resolvedPath })
    }
    if (validFiles.length === 0) return

    let turnNum = Math.max(1, Number(turn.userCount) || 1)
    try {
      const agentsSvc = ctx.get?.('agents')
      const boundary = agentsSvc?.turnBoundaryOf?.(turn.session)
      if (Number.isSafeInteger(boundary?.lastTurn) && boundary.lastTurn >= 1) {
        turnNum = boundary.lastTurn
      }
    } catch {
      // fallback to turn.userCount
    }

    try {
      turn.session.append('deliverables/presented', {
        turn: turnNum,
        callId: `agy-${msgId}`,
        files: validFiles,
      })
      log('INFO', 'Presented delivered files', { msgId, count: validFiles.length, turn: turnNum })
    } catch (err) {
      log('WARN', 'Failed appending deliverables/presented', { msgId, error: String(err) })
    }
  }

  // ---- 主流程：pre-step 采集消息 + llm/stream 拦截回传 -------------------
  const pendingTurns = new Map()

  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, step, signal, messages } = payload ?? {}
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string' || signal?.aborted) return next()

    if (step === 1) pendingTurns.delete(sessionId)
    else return next()

    const meta = resolveBotMeta(sessionId)
    if (!meta) return next()

    let msgList = Array.isArray(messages) && messages.length > 0 ? messages : null
    if (!msgList) {
      try {
        msgList = agent.session?.deriveMessages?.() ?? []
      } catch {
        msgList = []
      }
    }

    const userMessages = msgList.filter(m => m?.role === 'user')
    const latestUser = userMessages[userMessages.length - 1]
    const text = extractText(latestUser?.content)

    pendingTurns.set(sessionId, {
      sessionId,
      botId: meta.botId,
      botName: meta.botName,
      text,
      rawContent: latestUser?.content,
      session: agent?.session,
      userCount: userMessages.length,
      isFirstTurn: userMessages.length <= 1,
    })
    return next()
  })

  ctx.on('llm/stream', (options, next) => {
    const sessionId = options?.sessionId
    if (typeof sessionId !== 'string') return next()
    if (options.purpose !== undefined) return next()

    const turn = pendingTurns.get(sessionId)
    if (!turn) return next()
    pendingTurns.delete(sessionId)

    const signal = options?.signal

    return (async function* bridgeStream() {
      let finalText = ''
      try {
        const parsed = parseCommand(turn.text)
        const hasMedia = Array.isArray(turn.rawContent) && turn.rawContent.some(
          b => b?.type === 'image' || b?.type === 'image_url' || b?.type === 'file',
        )

        if (parsed.cmd === 'status') {
          finalText = await buildStatusReport(sessionId)
        } else if (parsed.cmd === 'vpn') {
          const vpnRes = await ensureVpn(signal)
          finalText = `${vpnRes.ok ? '✅' : '❌'} ${vpnRes.detail}`
        } else if (parsed.cmd === 'wake') {
          const vpnRes = await ensureVpn(signal)
          const agyRes = await ensureAntigravity(signal)
          finalText = [
            `${vpnRes.ok ? '✅' : '⚠️'} VPN：${vpnRes.detail}`,
            `${agyRes.ok ? '✅' : '❌'} Antigravity：${agyRes.detail}`,
          ].join('\n')
        } else if (parsed.cmd === 'check') {
          finalText = readOutboxCheck(parsed.msgId)
        } else if (parsed.cmd === 'forward' && !parsed.text && !hasMedia) {
          if (parsed.newSession) {
            const sessions = readSessions()
            if (sessions[sessionId]) {
              delete sessions[sessionId]
              atomicWriteJson(sessionsPath, sessions)
            }
            finalText = '✅ 已重置当前映射，下一条消息会在 Antigravity 里开启全新对话。'
          } else {
            finalText = '（收到空消息，未转发给 Antigravity。）'
          }
        } else {
          // 正常转发流程：自检 VPN -> 自检/拉起 Antigravity -> 导出附件 -> 写 inbox -> 等 outbox
          const vpnRes = await ensureVpn(signal)
          const agyRes = await ensureAntigravity(signal)
          if (!agyRes.ok) {
            finalText = [
              '⚠️ 暂时无法连上 Antigravity：',
              `- VPN 状态：${vpnRes.detail}`,
              agyRes.detail,
            ].join('\n')
          } else {
            const msgId = makeMsgId()
            const attachments = await materializeAttachments(msgId, turn.rawContent, signal)
            const reqPayload = {
              msgId,
              dsbotSessionId: sessionId,
              botId: turn.botId,
              botName: turn.botName,
              text: parsed.text,
              isFirstTurn: turn.isFirstTurn,
              newSession: parsed.newSession,
              model: parsed.model || '',
              ...(attachments.length > 0 ? { attachments } : {}),
              createdAt: new Date().toISOString(),
            }
            atomicWriteJson(path.join(inboxDir, `${msgId}.json`), reqPayload)
            log('INFO', 'Dispatched message to Antigravity inbox', {
              msgId,
              sessionId,
              newSession: parsed.newSession,
              model: parsed.model || '',
              attachments: attachments.length,
            })

            const waitRes = await waitForOutboxReply(msgId, signal)
            if (waitRes.aborted) {
              finalText = `已取消等待（任务编号 \`${msgId}\`；若 Antigravity 后台完成了，可发 \`/check ${msgId}\` 查看）。`
            } else if (waitRes.timedOut) {
              finalText = `⏳ Antigravity 正在深度处理这个任务，已超过 ${Math.round(timeoutMs / 1000)} 秒等待上限。\n\n后台仍会继续完成，请稍后发送 \`/check ${msgId}\` 取回结果。`
            } else {
              presentDeliveredFiles(turn, msgId, waitRes.data)
              finalText = String(waitRes.data?.reply || '（Antigravity 返回了空内容）')
            }
          }
        }
      } catch (err) {
        log('ERROR', 'Bridge stream error', { sessionId, error: String(err) })
        finalText = `❌ Antigravity 桥接插件异常：${err?.message || String(err)}`
      }

      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: finalText }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: finalText } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  })

  ctx.on('agent/status', ({ agent, status }) => {
    const sessionId = agent?.session?.id
    if (typeof sessionId === 'string' && (status === 'idle' || status === 'error')) {
      pendingTurns.delete(sessionId)
    }
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const sessionId = agent?.session?.id
    if (typeof sessionId === 'string') pendingTurns.delete(sessionId)
  })
}
