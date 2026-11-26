// antigravity-bridge 行为测试：验证 Bot 识别、新会话隔离、inbox/outbox 闭环与快捷指令
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const mod = await import('../lib/index.js')

function makeCtx() {
  const handlers = { 'agent/pre-step': [], 'llm/stream': [], 'agent/status': [], 'agent/disposed': [] }
  const ctx = {
    on: (event, handler) => {
      handlers[event]?.push(handler)
      return () => {}
    },
  }
  return { ctx, handlers }
}

async function collect(gen) {
  let out = ''
  for await (const ev of gen) {
    if (ev.type === 'text-delta') out += ev.text
  }
  return out
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-test-'))
const bridgeDir = path.join(tmp, 'bridge')
const statePath = path.join(tmp, 'state.json')
fs.mkdirSync(path.join(bridgeDir, 'inbox'), { recursive: true })
fs.mkdirSync(path.join(bridgeDir, 'outbox'), { recursive: true })

// 写入一个新鲜心跳，模拟 Sidecar 在线
fs.writeFileSync(path.join(bridgeDir, 'heartbeat.json'), JSON.stringify({
  alive: true,
  epochMs: Date.now(),
  updatedAt: new Date().toISOString(),
}))

// 写入模拟 DS Bot state.json（包含 Chief 和 Antigravity 两个 Bot）
fs.writeFileSync(statePath, JSON.stringify({
  bots: {
    'bot-chief': { id: 'bot-chief', name: 'Chief', sessionId: 'session-chief-1' },
    'bot-agy': { id: 'bot-agy', name: 'Antigravity', sessionId: 'session-agy-1' },
  },
  rooms: {},
}))

const { ctx, handlers } = makeCtx()
mod.apply(ctx, {
  bridgeDir,
  statePath,
  autoHeal: false,
  timeoutMs: 5000,
  proxyHost: '127.0.0.1',
  proxyPort: 7897,
})

// 1) 普通 Bot（Chief）绝不能被拦截
{
  const agent = {
    session: {
      id: 'session-chief-1',
      deriveMessages: () => [{ role: 'user', content: '你好 Chief' }],
    },
  }
  await handlers['agent/pre-step'][0]({ agent, step: 1, messages: agent.session.deriveMessages() }, () => {})
  let nextCalled = false
  handlers['llm/stream'][0]({ sessionId: 'session-chief-1' }, () => { nextCalled = true })
  assert.equal(nextCalled, true, '非 Antigravity Bot 必须放行')
  console.log('✓ 非 Antigravity Bot（Chief）放行')
}

// 2) Antigravity Bot 正常转发 -> 模拟 Sidecar 写 outbox -> 秒级收到回复
{
  const agent = {
    session: {
      id: 'session-agy-1',
      deriveMessages: () => [{ role: 'user', content: '测试转发消息' }],
    },
  }
  await handlers['agent/pre-step'][0]({ agent, step: 1, messages: agent.session.deriveMessages() }, () => {})

  // 后台模拟 Antigravity 回复
  setTimeout(() => {
    const files = fs.readdirSync(path.join(bridgeDir, 'inbox')).filter(f => f.endsWith('.json'))
    assert.equal(files.length, 1, 'inbox 应收到 1 条请求')
    const reqPath = path.join(bridgeDir, 'inbox', files[0])
    const req = JSON.parse(fs.readFileSync(reqPath, 'utf8'))
    fs.unlinkSync(reqPath)
    assert.equal(req.dsbotSessionId, 'session-agy-1')
    assert.equal(req.text, '测试转发消息')
    assert.equal(req.isFirstTurn, true)
    fs.writeFileSync(path.join(bridgeDir, 'outbox', `${req.msgId}.json`), JSON.stringify({
      msgId: req.msgId,
      dsbotSessionId: req.dsbotSessionId,
      conversationId: '11111111-2222-3333-4444-555555555555',
      status: 'ok',
      reply: '这是来自 Antigravity 的自动回复！',
    }))
  }, 150)

  let nextCalled = false
  const gen = handlers['llm/stream'][0]({ sessionId: 'session-agy-1' }, () => { nextCalled = true })
  assert.equal(nextCalled, false, 'Antigravity Bot 应由插件接管')
  const reply = await collect(gen)
  assert.equal(reply, '这是来自 Antigravity 的自动回复！')
  console.log('✓ Antigravity Bot 正常收发闭环通过')
}

// 3) 模拟 DS Bot 点击「新会话」（sessionId 变为 session-agy-2）-> 立即刷新识别并透传新 sessionId
{
  fs.writeFileSync(statePath, JSON.stringify({
    bots: {
      'bot-chief': { id: 'bot-chief', name: 'Chief', sessionId: 'session-chief-1' },
      'bot-agy': { id: 'bot-agy', name: 'Antigravity', sessionId: 'session-agy-2' },
    },
    rooms: {},
  }))

  const agent = {
    session: {
      id: 'session-agy-2',
      deriveMessages: () => [{ role: 'user', content: '/pro 帮我分析新话题' }],
    },
  }
  await handlers['agent/pre-step'][0]({ agent, step: 1, messages: agent.session.deriveMessages() }, () => {})

  setTimeout(() => {
    const files = fs.readdirSync(path.join(bridgeDir, 'inbox')).filter(f => f.endsWith('.json')).sort()
    const latest = files[files.length - 1]
    const req = JSON.parse(fs.readFileSync(path.join(bridgeDir, 'inbox', latest), 'utf8'))
    assert.equal(req.dsbotSessionId, 'session-agy-2')
    assert.equal(req.newSession, true)
    assert.equal(req.model, 'pro')
    assert.equal(req.text, '帮我分析新话题')
    fs.writeFileSync(path.join(bridgeDir, 'outbox', `${req.msgId}.json`), JSON.stringify({
      msgId: req.msgId,
      status: 'ok',
      reply: '新会话 + pro 模型已收到！',
    }))
  }, 150)

  const gen = handlers['llm/stream'][0]({ sessionId: 'session-agy-2' }, () => {})
  const reply = await collect(gen)
  assert.equal(reply, '新会话 + pro 模型已收到！')
  console.log('✓ 新会话切换 + /pro 模型指令解析通过')
}

// 4) /status 快捷指令
{
  const agent = {
    session: {
      id: 'session-agy-2',
      deriveMessages: () => [{ role: 'user', content: '/status' }],
    },
  }
  await handlers['agent/pre-step'][0]({ agent, step: 1, messages: agent.session.deriveMessages() }, () => {})
  const gen = handlers['llm/stream'][0]({ sessionId: 'session-agy-2' }, () => {})
  const reply = await collect(gen)
  assert.match(reply, /Antigravity 桥接状态/)
  assert.match(reply, /session-agy-2/)
  console.log('✓ /status 诊断报告通过')
}

// 5) 双向图片/文件支持：入站导出 attachment + 出站回传 deliverables/presented
{
  const samplePdf = path.join(tmp, 'sample.pdf')
  fs.writeFileSync(samplePdf, '%PDF-1.4\n%test\n')
  const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const fakeFileBytes = Buffer.from('%PDF-1.4\ninbound\n')
  const appendedEvents = []

  const { ctx: ctx2, handlers: handlers2 } = makeCtx()
  ctx2.get = (serviceName) => {
    if (serviceName === 'attachments') {
      return {
        async readImage(ref) {
          assert.equal(ref.attachmentId, 'img-1')
          return { ref, data: fakePng }
        },
        async *readFileStream(ref) {
          assert.equal(ref.attachmentId, 'file-1')
          yield fakeFileBytes
        },
      }
    }
    if (serviceName === 'agents') {
      return {
        turnBoundaryOf() {
          return { lastTurn: 3, openTurnStartSeq: 10 }
        },
      }
    }
    return undefined
  }

  mod.apply(ctx2, {
    bridgeDir,
    statePath,
    autoHeal: false,
    timeoutMs: 5000,
    proxyHost: '127.0.0.1',
    proxyPort: 7897,
  })

  const agent = {
    session: {
      id: 'session-agy-2',
      append(type, data) {
        appendedEvents.push({ type, data })
      },
      deriveMessages: () => [{
        role: 'user',
        content: [
          { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'chart.png', bytes: fakePng.length } },
          { type: 'file', attachment: { attachmentId: 'file-1', mediaType: 'application/pdf', name: 'paper.pdf', bytes: fakeFileBytes.length } },
        ],
      }],
    },
  }
  await handlers2['agent/pre-step'][0]({ agent, step: 1, messages: agent.session.deriveMessages() }, () => {})

  setTimeout(() => {
    const files = fs.readdirSync(path.join(bridgeDir, 'inbox')).filter(f => f.endsWith('.json')).sort()
    const latest = files[files.length - 1]
    const reqPath = path.join(bridgeDir, 'inbox', latest)
    const req = JSON.parse(fs.readFileSync(reqPath, 'utf8'))
    fs.unlinkSync(reqPath)
    assert.equal(req.attachments.length, 2)
    assert.equal(req.attachments[0].kind, 'image')
    assert.equal(fs.existsSync(req.attachments[0].path), true)
    assert.deepEqual(fs.readFileSync(req.attachments[0].path), fakePng)
    assert.equal(req.attachments[1].kind, 'file')
    assert.equal(fs.existsSync(req.attachments[1].path), true)
    assert.deepEqual(fs.readFileSync(req.attachments[1].path), fakeFileBytes)

    fs.writeFileSync(path.join(bridgeDir, 'outbox', `${req.msgId}.json`), JSON.stringify({
      msgId: req.msgId,
      status: 'ok',
      reply: `已生成 [测试报告](<${samplePdf}>)`,
      files: [
        { path: samplePdf, description: '测试 PDF 交付' },
        { path: path.join(tmp, 'not-exists.pdf'), description: '不存在的文件应过滤' },
      ],
    }))
  }, 150)

  const gen = handlers2['llm/stream'][0]({ sessionId: 'session-agy-2' }, () => {})
  const reply = await collect(gen)
  assert.match(reply, /测试报告/)
  assert.equal(appendedEvents.length, 1)
  assert.equal(appendedEvents[0].type, 'deliverables/presented')
  assert.equal(appendedEvents[0].data.turn, 3)
  assert.equal(appendedEvents[0].data.files.length, 1)
  assert.equal(appendedEvents[0].data.files[0].path, samplePdf)
  assert.equal(appendedEvents[0].data.files[0].description, '测试 PDF 交付')
  console.log('✓ 双向图片/文件落盘与 deliverables/presented 交付卡片通过')
}

// 6) ELECTRON_RUN_AS_NODE=1 存在时，launchDetached 必须清除该环境变量，避免拉起 Electron 失败
{
  const markerPath = path.join(tmp, 'spawned-env.json')
  const fakeScript = path.join(tmp, 'fake-agy.mjs')
  fs.writeFileSync(fakeScript, [
    "import fs from 'node:fs'",
    `fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ hasRunAsNode: 'ELECTRON_RUN_AS_NODE' in process.env }))`,
  ].join('\n'))

  const prevRunAsNode = process.env.ELECTRON_RUN_AS_NODE
  process.env.ELECTRON_RUN_AS_NODE = '1'
  try {
    const ok = mod.launchDetached(process.execPath, [fakeScript], { windowsHide: true })
    assert.equal(ok, true)
    const deadline = Date.now() + 5000
    while (!fs.existsSync(markerPath) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50))
    }
    assert.equal(fs.existsSync(markerPath), true, '子进程应成功启动并写出标记文件')
    const recorded = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
    assert.equal(recorded.hasRunAsNode, false, '子进程不得继承 ELECTRON_RUN_AS_NODE')
    console.log('✓ ELECTRON_RUN_AS_NODE 隔离拉起 Antigravity 通过')
  } finally {
    if (prevRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = prevRunAsNode
  }
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log('\n全部测试通过！')
