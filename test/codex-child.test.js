import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCodexProvider } from '../src/providers/codex.js'
import { TurnManager } from '../src/turns.js'
import { waitForChildrenExit } from './process-exit.mjs'

const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
const windows = process.platform === 'win32'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

// The provider is given a bare name, so the test also covers PATH/PATHEXT resolution.
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-codex-'))
  const home = join(dir, 'home')
  const cwd = join(dir, 'work')
  mkdirSync(cwd, { recursive: true })
  const shim = join(dir, windows ? 'fake-codex.cmd' : 'fake-codex')
  writeFileSync(shim, windows ? `@"${process.execPath}" "${fixture}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`)
  chmodSync(shim, 0o755)
  const log = join(dir, 'spawns.log')
  writeFileSync(log, '')
  const saved = { path: process.env.PATH, log: process.env.FAKE_CODEX_LOG }
  process.env.PATH = `${dir}${delimiter}${saved.path}`
  process.env.FAKE_CODEX_LOG = log
  const provider = createCodexProvider({ command: 'fake-codex', home })
  const turns = new TurnManager({ retentionMs: 60_000 })
  const lines = () => readFileSync(log, 'utf8').split('\n').filter(Boolean)
  return {
    dir, home, cwd, provider, turns,
    servers: () => lines().filter(l => l.startsWith('spawn') && l.endsWith(' app-server')).length,
    requests: () => lines().filter(l => l.startsWith('{')).map(l => JSON.parse(l)),
    exits: () => windows
      ? lines().filter(l => l.startsWith('spawn') && l.endsWith(' app-server')).filter(l => !alive(Number(l.split(' ')[1]))).length
      : lines().filter(l => l.startsWith('exit')).length,
    async cleanup() {
      turns.dispose()
      provider.dispose()
      process.env.PATH = saved.path
      if (saved.log === undefined) delete process.env.FAKE_CODEX_LOG; else process.env.FAKE_CODEX_LOG = saved.log
      await waitForChildrenExit(log)
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}

async function waitStatus(turns, turnId, statuses, timeout = 5000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    const poll = turns.poll(turnId, 0)
    if (statuses.includes(poll.status)) return poll
    await sleep(20)
  }
  throw new Error(`turn ${turnId} never reached ${statuses.join('|')}: ${JSON.stringify(turns.poll(turnId, 0))}`)
}

test('codex resolves by name, detects, and serves turns through one app-server', async () => {
  const s = setup()
  try {
    const detected = await s.provider.detect()
    assert.equal(detected.available, true, detected.error)
    assert.equal(detected.command, join(s.dir, windows ? 'fake-codex.cmd' : 'fake-codex'))
    assert.equal(detected.version, '0.0.0-fake')
    assert.equal(detected.authenticated, true)
    assert.deepEqual(await s.provider.listModels(), [{ id: 'fake-codex', label: 'Fake Codex', description: undefined, efforts: ['low', 'medium'], defaultEffort: 'medium', isDefault: true }])
    assert.deepEqual(await s.provider.launchDefaults(), { model: 'fake-codex', permissionMode: 'ask-for-approval', effort: 'high' })
    assert.equal(s.servers(), 1)

    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'hello' })
    const done = await waitStatus(s.turns, first.turnId, ['done'])
    assert.ok(done.events.some(e => e.type === 'assistant' && e.text === 'echo:hello' && e.done))
    assert.deepEqual(done.usage, { inputTokens: 20, outputTokens: 7 })
    assert.deepEqual(done.context, { contextTokens: 27, capacity: 128_000 })
    const sessionId = done.sessionId
    assert.ok(sessionId)

    const second = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'again' })
    const again = await waitStatus(s.turns, second.turnId, ['done'])
    assert.ok(again.events.some(e => e.type === 'assistant' && e.text === 'echo:again'))
    assert.equal(s.servers(), 1)

    const sessions = await s.provider.listSessions()
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].id, sessionId)
    assert.equal(sessions[0].title, 'hello')
    const transcript = await s.provider.readTranscript(sessionId)
    assert.deepEqual(transcript.events.filter(e => e.type === 'user' || e.type === 'assistant').map(e => e.text), ['hello', 'echo:hello', 'again', 'echo:again'])
    assert.equal(transcript.usage.contextTokens, 27)
    assert.equal(transcript.usage.capacity, 128_000)

    s.provider.dispose()
    const until = Date.now() + 5000
    while (s.exits() === 0 && Date.now() < until) await sleep(20)
    assert.equal(s.exits(), 1)
  } finally {
    await s.cleanup()
  }
})

test('codex file patches report their growing content size as patch updates arrive', async () => {
  const s = setup()
  try {
    const turn = await s.turns.start(s.provider, { cwd: s.cwd, text: 'WRITE' })
    const until = Date.now() + 3000
    let mid
    while (Date.now() < until) {
      mid = s.turns.poll(turn.turnId, 0)
      const tool = mid.events.find(e => e.type === 'tool' && e.id === 'file-1')
      if (tool?.contentBytes === 2048) break
      await sleep(10)
    }
    const running = mid.events.find(e => e.type === 'tool' && e.id === 'file-1')
    assert.equal(running.status, 'running')
    assert.equal(running.contentBytes, 2048)
    const done = await waitStatus(s.turns, turn.turnId, ['done'])
    const tool = done.events.find(e => e.type === 'tool' && e.id === 'file-1')
    assert.equal(tool.status, 'done')
    assert.equal(tool.contentBytes, 4096)
  } finally {
    await s.cleanup()
  }
})

test('codex keeps streamed reasoning text when the completed item has an empty summary', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.cwd, text: 'REASONING' })
    const done = await waitStatus(s.turns, turnId, ['done'])
    const thinking = done.events.filter(event => event.type === 'thinking')
    assert.ok(thinking.length > 0)
    const final = thinking.at(-1)
    assert.equal(final.text, '**Inspecting** the build')
    assert.equal(final.done, true)
  } finally {
    await s.cleanup()
  }
})

test('codex permission modes reach both thread start and each turn', async () => {
  const s = setup()
  try {
    const expected = {
      'ask-for-approval': { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
      'approve-for-me': { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' },
      'full-access': { sandbox: 'danger-full-access', approvalPolicy: 'never' },
      'read-only': { sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
    }
    const sandboxPolicies = {
      'read-only': { type: 'readOnly' },
      'workspace-write': { type: 'workspaceWrite' },
      'danger-full-access': { type: 'dangerFullAccess' },
    }
    let firstSession
    for (const mode of Object.keys(expected)) {
      const { turnId } = await s.turns.start(s.provider, { cwd: s.cwd, text: mode, options: { permissionMode: mode } })
      const done = await waitStatus(s.turns, turnId, ['done'])
      firstSession ??= done.sessionId
    }
    const seen = s.requests().filter(request => request.method === 'thread/start').map(request => {
      const out = { sandbox: request.params.sandbox, approvalPolicy: request.params.approvalPolicy }
      if (request.params.approvalsReviewer !== undefined) out.approvalsReviewer = request.params.approvalsReviewer
      return out
    })
    assert.deepEqual(seen, Object.values(expected))
    const perTurn = s.requests().filter(request => request.method === 'turn/start').map(request => {
      const out = { approvalPolicy: request.params.approvalPolicy, sandboxPolicy: request.params.sandboxPolicy }
      if (request.params.approvalsReviewer !== undefined) out.approvalsReviewer = request.params.approvalsReviewer
      return out
    })
    assert.deepEqual(perTurn, Object.values(expected).map(preset => {
      const out = { approvalPolicy: preset.approvalPolicy, sandboxPolicy: sandboxPolicies[preset.sandbox] }
      if (preset.approvalsReviewer !== undefined) out.approvalsReviewer = preset.approvalsReviewer
      return out
    }))

    const resumed = await s.turns.start(s.provider, { cwd: s.cwd, sessionId: firstSession, text: 'switch', options: { permissionMode: 'full-access' } })
    await waitStatus(s.turns, resumed.turnId, ['done'])
    const switched = s.requests().filter(request => request.method === 'turn/start').at(-1)
    assert.equal(switched.params.approvalPolicy, 'never')
    assert.deepEqual(switched.params.sandboxPolicy, { type: 'dangerFullAccess' })

    const legacy = await s.turns.start(s.provider, { cwd: s.cwd, text: 'legacy', options: { permissionMode: 'on-request' } })
    await waitStatus(s.turns, legacy.turnId, ['done'])
    const lastStart = s.requests().filter(request => request.method === 'thread/start').at(-1)
    const lastTurn = s.requests().filter(request => request.method === 'turn/start').at(-1)
    assert.equal(lastStart.params.approvalPolicy, 'on-request')
    assert.equal(lastStart.params.sandbox, undefined)
    assert.equal(lastTurn.params.approvalPolicy, 'on-request')
    assert.equal(lastTurn.params.sandboxPolicy, undefined)
  } finally {
    await s.cleanup()
  }
})

test('a missing codex command is reported, not thrown', async () => {
  const provider = createCodexProvider({ command: 'definitely-not-installed-codex', home: '' })
  try {
    const detected = await provider.detect()
    assert.equal(detected.available, false)
    assert.match(detected.error, /was not found on PATH/)
  } finally {
    provider.dispose()
  }
})

test('codex subagent transcript streams running items before the child turn settles', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.cwd, text: 'SUBAGENT_LIVE' })
    const parent = await waitStatus(s.turns, turnId, ['done'])
    const sessionId = parent.sessionId
    const catalog = await s.provider.subagentCatalog(sessionId)
    const child = catalog.find(entry => entry.label === 'live subagent')
    assert.ok(child)
    assert.equal(child.activity, 'running')

    let live
    const untilLive = Date.now() + 1000
    while (Date.now() < untilLive) {
      live = await s.provider.readSubagentTranscript(sessionId, child.id)
      const tool = live.events.find(event => event.type === 'tool' && event.name === 'Bash')
      if (tool?.status === 'running') break
      await sleep(20)
    }
    const running = live.events.find(event => event.type === 'tool' && event.name === 'Bash')
    assert.ok(running, 'running command should be visible before the child turn settles')
    assert.equal(running.status, 'running')
    assert.match(running.input.command, /sleep 20/)
    assert.equal(live.events.some(event => event.type === 'turn-end'), false)

    let streamed
    const untilOutput = Date.now() + 1000
    while (Date.now() < untilOutput) {
      streamed = await s.provider.readSubagentTranscript(sessionId, child.id)
      const tool = streamed.events.find(event => event.type === 'tool' && event.name === 'Bash')
      if (tool?.output?.includes('running')) break
      await sleep(20)
    }
    const streaming = streamed.events.find(event => event.type === 'tool' && event.name === 'Bash')
    assert.match(streaming.output, /running/)

    const resumes = s.requests().filter(request => request.method === 'thread/resume' && request.params.threadId === child.id)
    assert.equal(resumes.length, 1)

    let final
    const untilDone = Date.now() + 3000
    while (Date.now() < untilDone) {
      final = await s.provider.readSubagentTranscript(sessionId, child.id)
      const tool = final.events.find(event => event.type === 'tool' && event.name === 'Bash')
      if (tool?.status === 'done' && final.subagent.activity === 'inactive') break
      await sleep(40)
    }
    const doneTool = final.events.find(event => event.type === 'tool' && event.name === 'Bash')
    assert.equal(doneTool.status, 'done')
    assert.equal(doneTool.output, 'running\ndone\n')
    assert.equal(final.subagent.activity, 'inactive')
    assert.equal(final.events.filter(event => event.type === 'turn-end').length, 1)
  } finally {
    await s.cleanup()
  }
})

test('codex subagent catalog and transcript follow descendant threads', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.cwd, text: 'SUBAGENT' })
    const live = await s.provider.subagentCatalog(s.turns.poll(turnId, 0).sessionId ?? (await waitStatus(s.turns, turnId, ['running', 'done'])).sessionId)
    const done = await waitStatus(s.turns, turnId, ['done'])
    const sessionId = done.sessionId
    const catalog = await s.provider.subagentCatalog(sessionId)
    assert.deepEqual(catalog.map(entry => entry.id), [catalog[0].id, catalog[1].id])
    assert.match(catalog[0].id, /^child-/)
    assert.match(catalog[1].id, /^nested-/)
    const child = catalog[0]
    const nested = catalog[1]
    assert.equal(child.parentId, sessionId)
    assert.equal(child.label, 'inspect repo')
    assert.equal(child.name, undefined)
    assert.equal(child.mode, 'unknown')
    assert.equal(child.activity, 'inactive')
    assert.equal(child.lastTurnCompleted, true)
    assert.equal(child.tokens, 0)
    assert.equal(child.model, 'fake-codex')
    assert.equal(child.cwd, s.cwd)
    assert.ok(child.startedAt > 0)
    assert.ok(child.finishedAt >= child.startedAt)
    assert.equal(nested.parentId, child.id)
    assert.equal(nested.label, 'nested task')
    assert.equal(nested.name, 'scout')
    assert.equal(nested.mode, 'one-shot')
    assert.equal(nested.activity, 'inactive')
    assert.equal(nested.lastTurnCompleted, true)
    assert.equal(nested.agentType, 'Explore')
    assert.equal(nested.model, 'fake-codex')
    assert.equal(nested.cwd, s.cwd)
    const listed = s.requests().filter(request => request.method === 'thread/list' && request.params.ancestorThreadId === sessionId)
    assert.ok(listed.length > 0)
    assert.ok(listed.at(-1).params.sourceKinds.includes('subAgent'))
    if (live.length > 0) {
      assert.equal(live[0].activity, 'running')
      assert.equal(live[0].lastTurnCompleted, false)
      assert.equal(live[1].activity, 'inactive')
    }

    const transcript = await s.provider.readSubagentTranscript(sessionId, child.id)
    assert.equal(transcript.session.id, child.id)
    assert.deepEqual(transcript.events.filter(event => event.type === 'user' || event.type === 'assistant').map(event => [event.type, event.text]), [['user', 'inspect repo'], ['assistant', 'child done']])
    assert.equal(transcript.subagent.id, child.id)
    assert.equal(transcript.subagent.parentId, sessionId)
    assert.equal(transcript.subagent.label, 'inspect repo')
    assert.equal(transcript.subagent.mode, 'unknown')
    assert.equal(transcript.subagent.activity, 'inactive')
    const nestedTranscript = await s.provider.readSubagentTranscript(sessionId, nested.id)
    assert.deepEqual(nestedTranscript.events.filter(event => event.type === 'user' || event.type === 'assistant').map(event => event.text), ['nested task', 'nested done'])
    assert.equal(nestedTranscript.subagent.name, 'scout')
    assert.equal(nestedTranscript.subagent.mode, 'one-shot')
    assert.equal(nestedTranscript.subagent.parentId, child.id)
    const paged = await s.provider.readSubagentTranscript(sessionId, child.id, { before: { offset: 1, aligned: true } })
    assert.deepEqual(paged, { events: [], cursor: null, hasEarlier: false })
  } finally {
    await s.cleanup()
  }
})
