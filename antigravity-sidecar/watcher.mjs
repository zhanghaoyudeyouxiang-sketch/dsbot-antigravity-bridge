/**
 * Antigravity Sidecar: DS Bot Bridge Watcher
 *
 * - Writes a heartbeat every 10s so DS Bot knows Antigravity + Sidecar are alive.
 * - Watches <BRIDGE_DIR>/inbox for *.json requests from DS Bot.
 * - Maps each DS Bot sessionId to an Antigravity conversationId in sessions.json.
 * - Automatically starts a new Antigravity conversation on new DS Bot sessions,
 *   explicit /new requests, model changes, or idle timeout (>6h by default).
 * - Invokes language_server.exe agentapi directly (avoids Windows .bat UTF-8 path issues).
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = process.env.USERPROFILE || os.homedir()
const BRIDGE_DIR = process.env.BRIDGE_DIR || path.join(HOME, 'DeepSeek Bot', 'antigravity-bridge')
const INBOX_DIR = path.join(BRIDGE_DIR, 'inbox')
const PROCESSING_DIR = path.join(BRIDGE_DIR, 'processing')
const OUTBOX_DIR = path.join(BRIDGE_DIR, 'outbox')
const ARCHIVE_DIR = path.join(BRIDGE_DIR, 'archive')
const LOGS_DIR = path.join(BRIDGE_DIR, 'logs')

const HEARTBEAT_PATH = path.join(BRIDGE_DIR, 'heartbeat.json')
const SESSIONS_PATH = path.join(BRIDGE_DIR, 'sessions.json')
const LOG_PATH = path.join(LOGS_DIR, 'sidecar.log')
const SKILL_PATH = path.join(HOME, '.gemini', 'config', 'skills', 'dsbot-bridge', 'SKILL.md')
const WRITE_REPLY_SCRIPT = path.join(BRIDGE_DIR, 'write_reply.py')

const HEARTBEAT_MS = 10_000
const SCAN_INTERVAL_MS = 1_000
const IDLE_RESET_HOURS = Number(process.env.BRIDGE_IDLE_RESET_HOURS || 6)
const IDLE_RESET_MS = Number.isFinite(IDLE_RESET_HOURS) && IDLE_RESET_HOURS > 0
  ? IDLE_RESET_HOURS * 60 * 60 * 1000
  : 6 * 60 * 60 * 1000

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i
const STARTED_AT = new Date().toISOString()

function ensureDirs() {
  for (const dir of [BRIDGE_DIR, INBOX_DIR, PROCESSING_DIR, OUTBOX_DIR, ARCHIVE_DIR, LOGS_DIR]) {
    fs.mkdirSync(dir, { recursive: true })
  }
}

function log(level, message, extra) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}${extra ? ' ' + JSON.stringify(extra) : ''}\n`
  try {
    fs.appendFileSync(LOG_PATH, line, 'utf8')
  } catch {
    // ignore log write failures
  }
  if (level === 'ERROR') console.error(line.trim())
  else console.log(line.trim())
}

function atomicWriteJson(targetPath, data) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmpPath, targetPath)
}

function findLanguageServer() {
  const candidates = [
    process.env.ANTIGRAVITY_LANGUAGE_SERVER,
    path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function readSessions() {
  try {
    const raw = fs.readFileSync(SESSIONS_PATH, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeSessions(sessions) {
  atomicWriteJson(SESSIONS_PATH, sessions)
}

function writeHeartbeat(alive = true) {
  const lsBin = findLanguageServer()
  try {
    atomicWriteJson(HEARTBEAT_PATH, {
      alive,
      pid: process.pid,
      startedAt: STARTED_AT,
      updatedAt: new Date().toISOString(),
      epochMs: Date.now(),
      languageServerFound: Boolean(lsBin),
      hasLsAddress: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
    })
  } catch (err) {
    log('ERROR', 'Failed to write heartbeat', { error: String(err) })
  }
}

function runAgentApi(args) {
  return new Promise((resolve) => {
    const lsBin = findLanguageServer()
    const command = lsBin || 'agentapi'
    const fullArgs = lsBin ? ['agentapi', ...args] : args

    const child = spawn(command, fullArgs, {
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })

    child.on('error', err => {
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`.trim() })
    })
    child.on('close', code => {
      resolve({ code: code ?? -1, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

function buildPrompt(req, isNewConversation) {
  const msgId = req.msgId
  const dsbotSessionId = req.dsbotSessionId || ''
  const replyMdPath = path.join(OUTBOX_DIR, `${msgId}.reply.md`)
  const reqPath = path.join(PROCESSING_DIR, `${msgId}.json`)

  const lines = [
    `[DS Bot 自动转发消息 | msgId: ${msgId}]`,
    '',
    '请直接回答下方用户的消息，并**务必在结束本轮回复前**把完整回复回传给 DS Bot（DS Bot 正在实时等待结果）：',
    `1. 用 write_file 把给用户的完整 Markdown 回复写入：${replyMdPath}`,
    `2. 运行命令完成原子回传：python "${WRITE_REPLY_SCRIPT}" "${msgId}" "${dsbotSessionId}"` +
      `（若需交付 PDF/图片等文件卡片，可追加 --file "文件路径|说明"；正文里可用 ![说明](<路径>) 内嵌图片，建议把文件放在 ${path.dirname(BRIDGE_DIR)} 下）`,
  ]
  if (isNewConversation) {
    lines.push(`（提示：这是新对话首轮，可先按需参考技能 ${SKILL_PATH} 和共享记忆 ${path.join(BRIDGE_DIR, 'memory.md')}；原始请求存档在 ${reqPath}）`)
  }
  if (Array.isArray(req.attachments) && req.attachments.length > 0) {
    lines.push('', '--- 用户附带的文件/图片（请先用 read_file 查看） ---')
    for (const att of req.attachments) {
      if (!att?.path) continue
      const meta = [att.kind, att.mediaType, att.bytes ? `${att.bytes} bytes` : ''].filter(Boolean).join(', ')
      lines.push(`- ${att.name || path.basename(att.path)}${meta ? ` (${meta})` : ''}: ${att.path}`)
    }
  }
  lines.push(
    '',
    '--- 用户消息开始 ---',
    String(req.text || ''),
    '--- 用户消息结束 ---',
  )
  return lines.join('\n')
}

function writeOutboxError(req, errorMessage) {
  const outPath = path.join(OUTBOX_DIR, `${req.msgId}.json`)
  if (fs.existsSync(outPath)) return
  atomicWriteJson(outPath, {
    msgId: req.msgId,
    dsbotSessionId: req.dsbotSessionId || '',
    conversationId: '',
    status: 'error',
    reply: `⚠️ Antigravity Sidecar 分发消息失败：\n\n${errorMessage}`,
    completedAt: new Date().toISOString(),
  })
}

function extractConversationId(text) {
  const match = UUID_RE.exec(String(text || ''))
  return match ? match[0] : ''
}

async function dispatchRequest(req) {
  const sessions = readSessions()
  const key = req.dsbotSessionId || req.botId || 'default'
  const existing = sessions[key]
  const now = Date.now()

  const idleExpired = existing?.updatedAt && (now - existing.updatedAt > IDLE_RESET_MS)
  const modelChanged = Boolean(req.model && existing?.model && req.model !== existing.model)
  const wantNew = Boolean(
    req.newSession ||
    !existing?.conversationId ||
    idleExpired ||
    modelChanged
  )

  if (!wantNew && existing?.conversationId) {
    const prompt = buildPrompt(req, false)
    log('INFO', 'Sending message to existing conversation', {
      msgId: req.msgId,
      dsbotSessionId: key,
      conversationId: existing.conversationId,
    })
    const res = await runAgentApi([
      'send-message',
      `--title=DS Bot: ${req.msgId}`,
      existing.conversationId,
      prompt,
    ])
    if (res.code === 0) {
      sessions[key] = { ...existing, updatedAt: Date.now() }
      writeSessions(sessions)
      log('INFO', 'send-message succeeded', { msgId: req.msgId, stdout: res.stdout.slice(0, 200) })
      return
    }
    log('WARN', 'send-message failed, falling back to new-conversation', {
      msgId: req.msgId,
      code: res.code,
      stderr: res.stderr.slice(0, 300),
    })
    delete sessions[key]
    writeSessions(sessions)
  }

  // Create a fresh Antigravity conversation
  const prompt = buildPrompt(req, true)
  const titleSnippet = String(req.text || '').replace(/\s+/g, ' ').trim().slice(0, 28) || req.msgId
  const args = ['new-conversation', `--title=DS Bot: ${titleSnippet}`]
  if (req.model) {
    args.push(`--model=${req.model}`)
  }
  args.push('--', prompt)

  log('INFO', 'Starting new Antigravity conversation', {
    msgId: req.msgId,
    dsbotSessionId: key,
    model: req.model || '(default)',
    reason: req.newSession ? 'explicit' : idleExpired ? 'idle-expired' : modelChanged ? 'model-changed' : 'new-dsbot-session',
  })

  const res = await runAgentApi(args)
  if (res.code !== 0) {
    const detail = [res.stderr, res.stdout].filter(Boolean).join('\n') || `exit code ${res.code}`
    log('ERROR', 'new-conversation failed', { msgId: req.msgId, code: res.code, detail })
    writeOutboxError(req, detail)
    return
  }

  const convId = extractConversationId(`${res.stdout}\n${res.stderr}`)
  sessions[key] = {
    conversationId: convId,
    model: req.model || '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastMsgId: req.msgId,
  }
  writeSessions(sessions)
  log('INFO', 'new-conversation succeeded', {
    msgId: req.msgId,
    conversationId: convId || '(will sync from outbox)',
    stdout: res.stdout.slice(0, 200),
  })
}

const inFlight = new Set()

async function scanInbox() {
  let entries
  try {
    entries = fs.readdirSync(INBOX_DIR)
      .filter(f => f.endsWith('.json') && !f.endsWith('.tmp'))
      .sort()
  } catch {
    return
  }

  for (const filename of entries) {
    if (inFlight.has(filename)) continue
    const src = path.join(INBOX_DIR, filename)
    const dst = path.join(PROCESSING_DIR, filename)
    try {
      fs.renameSync(src, dst)
    } catch {
      continue
    }

    inFlight.add(filename)
    ;(async () => {
      try {
        const raw = fs.readFileSync(dst, 'utf8')
        const req = JSON.parse(raw)
        if (!req?.msgId) req.msgId = path.basename(filename, '.json')
        await dispatchRequest(req)
      } catch (err) {
        log('ERROR', 'Failed processing inbox file', { filename, error: String(err) })
      } finally {
        inFlight.delete(filename)
      }
    })()
  }
}

function syncOutboxSessions() {
  let files
  try {
    files = fs.readdirSync(OUTBOX_DIR).filter(f => f.endsWith('.json') && !f.endsWith('.tmp'))
  } catch {
    return
  }

  let sessions = null
  let changed = false

  for (const filename of files) {
    const msgId = path.basename(filename, '.json')
    const procPath = path.join(PROCESSING_DIR, filename)
    if (!fs.existsSync(procPath)) continue

    try {
      const out = JSON.parse(fs.readFileSync(path.join(OUTBOX_DIR, filename), 'utf8'))
      const key = out.dsbotSessionId
      const convId = out.conversationId
      if (key && convId && UUID_RE.test(convId)) {
        if (!sessions) sessions = readSessions()
        if (sessions[key]?.conversationId !== convId) {
          sessions[key] = {
            ...(sessions[key] || {}),
            conversationId: convId,
            updatedAt: Date.now(),
            lastMsgId: msgId,
          }
          changed = true
          log('INFO', 'Synced conversationId from outbox', { dsbotSessionId: key, conversationId: convId })
        }
      }
      // Move processed request into archive once outbox is present
      fs.renameSync(procPath, path.join(ARCHIVE_DIR, filename))
    } catch {
      // ignore partial or already-archived files
    }
  }

  if (changed && sessions) {
    writeSessions(sessions)
  }
}

function main() {
  ensureDirs()
  writeHeartbeat(true)
  log('INFO', 'DS Bot Bridge Sidecar started', {
    bridgeDir: BRIDGE_DIR,
    pid: process.pid,
    languageServer: findLanguageServer() || 'NOT_FOUND',
  })

  if (process.argv.includes('--once')) {
    Promise.resolve(scanInbox()).then(() => {
      syncOutboxSessions()
      writeHeartbeat(false)
      log('INFO', 'Completed --once check')
      process.exit(0)
    })
    return
  }

  // Watch inbox & outbox for instant reaction, plus lightweight periodic scan fallback
  try {
    fs.watch(INBOX_DIR, () => { scanInbox() })
  } catch (err) {
    log('WARN', 'fs.watch(inbox) unavailable, relying on interval', { error: String(err) })
  }
  try {
    fs.watch(OUTBOX_DIR, () => { syncOutboxSessions() })
  } catch (err) {
    log('WARN', 'fs.watch(outbox) unavailable, relying on interval', { error: String(err) })
  }

  const hbTimer = setInterval(() => writeHeartbeat(true), HEARTBEAT_MS)
  const scanTimer = setInterval(() => {
    scanInbox()
    syncOutboxSessions()
  }, SCAN_INTERVAL_MS)

  scanInbox()
  syncOutboxSessions()

  const shutdown = (sig) => {
    log('INFO', `Shutting down (${sig})`)
    clearInterval(hbTimer)
    clearInterval(scanTimer)
    writeHeartbeat(false)
    process.exit(0)
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main()
