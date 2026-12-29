import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClaudeProvider } from '../src/providers/claude.js'
import { TurnManager } from '../src/turns.js'
import { waitForChildrenExit } from './process-exit.mjs'

const fixture = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
chmodSync(fixture, 0o755)
const windows = process.platform === 'win32'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-claude-'))
  const home = join(dir, 'home')
  const cwd = join(dir, 'work')
  mkdirSync(cwd, { recursive: true })
  // Windows cannot exec a shebang script; the npm-style .cmd shim is what a real install ships there.
  const command = windows ? join(dir, 'fake-claude.cmd') : fixture
  if (windows) writeFileSync(command, `@"${process.execPath}" "${fixture}" %*\r\n`)
  const log = join(dir, 'spawns.log')
  writeFileSync(log, '')
  const saved = { config: process.env.CLAUDE_CONFIG_DIR, log: process.env.FAKE_SPAWN_LOG, window: process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS }
  process.env.CLAUDE_CONFIG_DIR = home
  process.env.FAKE_SPAWN_LOG = log
  delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS
  const learned = []
  const provider = createClaudeProvider({ command, home, onCapacity: (model, window) => learned.push([model, window]) })
  const turns = new TurnManager({ retentionMs: 60_000 })
  const lines = () => readFileSync(log, 'utf8').split('\n').filter(Boolean)
  return {
    dir, home, cwd, provider, turns, learned, command,
    spawns: () => lines().filter(l => l.startsWith('spawn')).length,
    // A Windows kill is TerminateProcess, so the fixture never gets to log its exit; count dead pids instead.
    exits: () => windows
      ? lines().filter(l => l.startsWith('spawn')).filter(l => !alive(Number(l.split(' ')[1]))).length
      : lines().filter(l => l.startsWith('exit')).length,
    async cleanup() {
      turns.dispose()
      provider.dispose()
      if (saved.config === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.config
      if (saved.log === undefined) delete process.env.FAKE_SPAWN_LOG; else process.env.FAKE_SPAWN_LOG = saved.log
      if (saved.window === undefined) delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS; else process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = saved.window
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
  throw new Error(`turn ${turnId} never reached ${statuses.join('|')}: ${JSON.stringify(turns.poll(turnId, 0).status)}`)
}

async function waitExits(s, count, timeout = 5000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    if (s.exits() >= count) return
    await sleep(20)
  }
  throw new Error(`expected ${count} exited children, saw ${s.exits()}`)
}

async function waitTask(provider, sessionId, taskId, status, timeout = 5000, ready = () => true) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    const task = provider.tasks(sessionId).find(t => t.id === taskId || t.toolUseId === taskId)
    if (task !== undefined && task.status === status && ready(task)) return task
    await sleep(20)
  }
  throw new Error(`task ${taskId} never reached ${status}: ${JSON.stringify(provider.tasks(sessionId))}`)
}

test('model catalog marks the CLI default model and launch defaults', async () => {
  const s = setup()
  try {
    mkdirSync(s.home, { recursive: true })
    writeFileSync(join(s.home, 'settings.json'), JSON.stringify({ effortLevel: 'xhigh' }))
    assert.deepEqual(await s.provider.listModels(), [{ id: 'fake-model', label: 'Fake', description: undefined, isDefault: true }])
    assert.deepEqual(await s.provider.launchDefaults(), { model: 'fake-model', permissionMode: 'manual', effort: 'xhigh' })
    assert.deepEqual(await s.provider.listCommands(), [
      { name: 'compact', description: 'Free up context by summarizing the conversation', hint: '<instructions>' },
      { name: 'run', description: 'Launch this project’s app', hint: '' },
    ])
  } finally {
    await s.cleanup()
  }
})

test('one child serves successive turns; a background task outlives the turn and leaves a record', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'BG' })
    const done = await waitStatus(s.turns, first.turnId, ['done'])
    const sessionId = done.sessionId
    // The fixture's assistant frames report 10 + 5 + 100 + 20 tokens.
    assert.equal(done.context.contextTokens, 135)
    assert.equal(s.spawns(), 1)
    assert.equal(s.exits(), 0)
    const running = await waitTask(s.provider, sessionId, 'toolu_bg', 'running')
    assert.equal(running.kind, 'bash')
    assert.equal(running.toolUseId, 'toolu_bg')
    const settled = await waitTask(s.provider, sessionId, 'toolu_bg', 'completed', 5000, t => t.detail !== undefined)
    assert.equal(s.provider.tasks(sessionId).length, 1)
    assert.match(settled.detail, /exit code 0/)
    assert.ok(settled.finishedAt > 1e11)
    assert.ok(settled.finishedAt >= settled.startedAt)
    assert.equal(s.exits(), 0)
    const output = s.provider.taskOutput(sessionId, 'toolu_bg')
    assert.equal(output.text, 'BG_DONE\n')
    const disk = s.provider.readTranscript ? await s.provider.readTranscript(sessionId) : undefined
    assert.equal(disk.tasks.find(t => t.toolUseId === 'toolu_bg').status, 'completed')
    assert.equal(disk.usage.turns, 1)
    assert.equal(disk.usage.inputTokens, 10)
    assert.equal(disk.usage.contextTokens, 135)
    assert.equal(disk.usage.capacity, 200_000)
    assert.ok(disk.usage.steps >= 1)
    assert.deepEqual(s.learned, [['fake-model', 200_000]])
    const seeded = createClaudeProvider({ command: s.command, home: s.home, capacity: { 'fake-model': 200_000 } })
    assert.equal((await seeded.readTranscript(sessionId)).usage.capacity, 200_000)
    seeded.dispose()
    writeFileSync(join(s.home, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: 500_000 } }))
    const configured = createClaudeProvider({ command: s.command, home: s.home, capacity: { 'fake-model': 200_000 } })
    assert.equal((await configured.readTranscript(sessionId)).usage.capacity, 500_000)
    configured.dispose()
    const second = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'again' })
    const secondDone = await waitStatus(s.turns, second.turnId, ['done'])
    assert.ok(secondDone.events.some(e => e.type === 'assistant' && e.text === 'echo:again'))
    assert.ok(secondDone.events.some(e => e.type === 'meta' && e.model === 'fake-model'))
    assert.equal(s.spawns(), 1)
    s.provider.dispose()
    await waitExits(s, 1)
  } finally {
    await s.cleanup()
  }
})

test('hook messages stream live and persist as notices and context', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.cwd, text: 'HINDSIGHT' })
    const done = await waitStatus(s.turns, turnId, ['done'])
    const liveNotices = done.events.filter(event => event.type === 'notice')
    assert.equal(liveNotices.length, 1)
    assert.equal(liveNotices[0].text, 'Hindsight · goal: recall\n  ↳ memory bank "fake"')
    assert.equal(liveNotices[0].hookName, 'UserPromptSubmit')
    assert.equal(liveNotices[0].hookEvent, 'UserPromptSubmit')
    const liveContexts = done.events.filter(event => event.type === 'context')
    assert.equal(liveContexts.length, 1)
    assert.equal(liveContexts[0].text, '<hindsight_pages>\nprobe memory\n</hindsight_pages>')
    const disk = await s.provider.readTranscript(done.sessionId)
    assert.deepEqual(disk.events.filter(event => event.type === 'notice').map(event => event.text), ['Hindsight · goal: recall\n  ↳ memory bank "fake"'])
    assert.deepEqual(disk.events.filter(event => event.type === 'context').map(event => event.text), ['<hindsight_pages>\nprobe memory\n</hindsight_pages>'])
    assert.ok(disk.events.some(event => event.type === 'assistant' && event.text === 'HINDSIGHT_OK'))
  } finally {
    await s.cleanup()
  }
})

test('live context follows usage from message_delta and ignores zeroed assistant usage', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.cwd, text: 'GATEWAY' })
    const done = await waitStatus(s.turns, turnId, ['done'])
    assert.equal(done.context.contextTokens, 850)
    const zero = await s.turns.start(s.provider, { cwd: s.cwd, text: '/missing-command' })
    const zeroDone = await waitStatus(s.turns, zero.turnId, ['done'])
    assert.equal(zeroDone.context, undefined)
  } finally {
    await s.cleanup()
  }
})

test('subagent progress and completion reach the task view with counters', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.cwd, text: 'AGENT' })
    const { sessionId } = await waitStatus(s.turns, turnId, ['done'])
    // The disk notification lands before the live frame; wait for the live counters to catch up.
    const task = await waitTask(s.provider, sessionId, 'toolu_ag', 'completed', 5000, t => t.detail !== undefined && t.tokens === 1500)
    assert.equal(s.provider.tasks(sessionId).length, 1)
    assert.equal(task.kind, 'agent')
    assert.equal(task.subagentType, 'Explore')
    assert.equal(task.label, 'list files')
    assert.equal(task.tokens, 1500)
    assert.equal(task.toolUses, 4)
    assert.equal(task.durationMs, 900)
    assert.equal(task.result, '3 files')
    assert.equal(task.lastTool, 'Glob')
    assert.ok(task.finishedAt > 1e11)
    assert.ok(task.finishedAt >= task.startedAt)
  } finally {
    await s.cleanup()
  }
})

test('changed launch options restart the child; approvals and interrupt still work', async () => {
  const s = setup()
  try {
    const a = await s.turns.start(s.provider, { cwd: s.cwd, text: 'ASK', options: { model: 'fake-model' } })
    const awaiting = await waitStatus(s.turns, a.turnId, ['awaiting'])
    const approval = awaiting.events.find(e => e.type === 'approval')
    s.turns.answer(a.turnId, approval.requestId, 'allow')
    const { sessionId } = await waitStatus(s.turns, a.turnId, ['done'])
    assert.equal(s.spawns(), 1)
    const b = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'HANG', options: { model: 'fake-model' } })
    await waitStatus(s.turns, b.turnId, ['running'])
    s.turns.cancel(b.turnId)
    assert.equal(s.turns.poll(b.turnId, 0).status, 'cancelled')
    await sleep(150)
    const c = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'after stop', options: { model: 'fake-model' } })
    const cDone = await waitStatus(s.turns, c.turnId, ['done'])
    assert.ok(cDone.events.some(e => e.type === 'assistant' && e.text === 'echo:after stop'))
    assert.equal(s.spawns(), 1)
    const d = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'other model', options: { model: 'other' } })
    await waitStatus(s.turns, d.turnId, ['done'])
    assert.equal(s.spawns(), 2)
    await waitExits(s, 1)
  } finally {
    await s.cleanup()
  }
})

test('approval on a reused child is delivered to the same process', async () => {
  const s = setup()
  try {
    const a = await s.turns.start(s.provider, { cwd: s.cwd, text: 'first' })
    const { sessionId } = await waitStatus(s.turns, a.turnId, ['done'])
    const b = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'ASK' })
    const awaiting = await waitStatus(s.turns, b.turnId, ['awaiting'])
    const approval = awaiting.events.find(e => e.type === 'approval')
    s.turns.answer(b.turnId, approval.requestId, 'allow')
    const done = await waitStatus(s.turns, b.turnId, ['done'])
    assert.ok(done.events.some(e => e.type === 'assistant' && e.text === 'APPROVED'))
    assert.equal(s.spawns(), 1)
  } finally {
    await s.cleanup()
  }
})

test('interrupt spares background tasks; stop_task kills one', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'SLOW' })
    const { sessionId } = await waitStatus(s.turns, first.turnId, ['done'])
    await waitTask(s.provider, sessionId, 'toolu_slow', 'running')
    const hang = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'HANG' })
    await waitStatus(s.turns, hang.turnId, ['running'])
    s.turns.cancel(hang.turnId)
    await waitStatus(s.turns, hang.turnId, ['cancelled'])
    await sleep(200)
    assert.equal(s.provider.tasks(sessionId).find(t => t.toolUseId === 'toolu_slow').status, 'running')
    assert.equal(await s.provider.stopTask(sessionId, 'toolu_slow'), undefined)
    const killed = await waitTask(s.provider, sessionId, 'toolu_slow', 'killed')
    assert.match(killed.detail, /killed/)
    assert.equal(s.exits(), 0)
  } finally {
    await s.cleanup()
  }
})

test('a local slash command settles from its stdout record without a result frame', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'hello' })
    const { sessionId } = await waitStatus(s.turns, first.turnId, ['done'])
    const command = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: '/compact' })
    const done = await waitStatus(s.turns, command.turnId, ['done'])
    assert.ok(done.events.some(e => e.type === 'turn' && e.reason === 'compact'))
    const disk = await s.provider.readTranscript(sessionId)
    assert.ok(disk.events.some(e => e.type === 'turn' && e.reason === 'compact'))
    assert.ok(!disk.events.some(e => e.type === 'user' && String(e.text).includes('<command-name>')))
    const after = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'again' })
    await waitStatus(s.turns, after.turnId, ['done'])
    assert.equal(s.spawns(), 1)
  } finally {
    await s.cleanup()
  }
})

test('auto-compaction shows a running row live, then lands the checkpoint without settling the turn', async () => {
  const s = setup()
  try {
    const turn = await s.turns.start(s.provider, { cwd: s.cwd, text: 'AUTOCOMPACT' })
    const until = Date.now() + 3000
    let mid
    while (Date.now() < until) {
      mid = s.turns.poll(turn.turnId, 0)
      if (mid.events.some(e => e.type === 'compaction' && e.status === 'running')) break
      await sleep(10)
    }
    assert.equal(mid.status, 'running')
    assert.ok(mid.events.some(e => e.type === 'compaction' && e.status === 'running'))
    assert.ok(!mid.events.some(e => e.type === 'turn' && e.reason === 'compact'))
    const done = await waitStatus(s.turns, turn.turnId, ['done'])
    assert.ok(done.events.some(e => e.type === 'assistant' && e.text === 'AFTER_COMPACT'))
    assert.ok(done.events.some(e => e.type === 'compaction' && e.status === 'done'))
    const landed = done.events.find(e => e.type === 'turn' && e.reason === 'compact')
    assert.ok(landed !== undefined)
    assert.equal(landed.manual, undefined)
    const disk = await s.provider.readTranscript(done.sessionId)
    assert.ok(disk.events.some(e => e.type === 'turn' && e.reason === 'compact'))
  } finally {
    await s.cleanup()
  }
})

test('streamed Write reports its growing content size live and keeps it on disk', async () => {
  const s = setup()
  try {
    const turn = await s.turns.start(s.provider, { cwd: s.cwd, text: 'WRITE' })
    const until = Date.now() + 3000
    let mid
    while (Date.now() < until) {
      mid = s.turns.poll(turn.turnId, 0)
      const tool = mid.events.find(e => e.type === 'tool' && e.id === 'toolu_write')
      if (tool?.contentBytes === 2048) break
      await sleep(10)
    }
    const running = mid.events.find(e => e.type === 'tool' && e.id === 'toolu_write')
    assert.equal(running.status, 'running')
    assert.equal(running.contentBytes, 2048)
    assert.ok(running.input.file_path.endsWith(`${sep}written.txt`))
    const done = await waitStatus(s.turns, turn.turnId, ['done'])
    const tool = done.events.find(e => e.type === 'tool' && e.id === 'toolu_write')
    assert.equal(tool.status, 'done')
    assert.equal(tool.contentBytes, 4096)
    assert.equal(tool.input.content.length, 4096)
    const disk = await s.provider.readTranscript(done.sessionId)
    assert.equal(disk.events.find(e => e.id === 'toolu_write').contentBytes, 4096)
  } finally {
    await s.cleanup()
  }
})

test('a string-content command replay consumes the queued message so the result settles', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'hello' })
    const { sessionId } = await waitStatus(s.turns, first.turnId, ['done'])
    const goal = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: '/goal ship it' })
    const done = await waitStatus(s.turns, goal.turnId, ['done'])
    assert.ok(done.events.some(e => e.type === 'assistant' && e.text === 'GOAL_OK'))
    const disk = await s.provider.readTranscript(sessionId)
    assert.ok(!disk.events.some(e => e.type === 'user' && String(e.text).includes('<command-name>')))
  } finally {
    await s.cleanup()
  }
})

test('a resume task-notification result does not settle the queued user turn', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'hello' })
    const { sessionId } = await waitStatus(s.turns, first.turnId, ['done'])
    const resumed = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'RESUME_NOTIFICATION' })
    await sleep(30)
    const mid = s.turns.poll(resumed.turnId, 0)
    assert.equal(mid.status, 'running')
    assert.ok(!mid.events.some(e => e.type === 'assistant' && e.text === 'echo:RESUME_NOTIFICATION'))
    const done = await waitStatus(s.turns, resumed.turnId, ['done'])
    assert.ok(done.events.some(e => e.type === 'assistant' && e.text === 'echo:RESUME_NOTIFICATION'))
  } finally {
    await s.cleanup()
  }
})

test('a rename local command settles from its marked result without a user replay', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'hello' })
    const { sessionId } = await waitStatus(s.turns, first.turnId, ['done'])
    const rename = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: '/rename renamed-session' })
    const done = await waitStatus(s.turns, rename.turnId, ['done'])
    assert.ok(done.events.some(e => e.type === 'assistant' && e.text === 'Session renamed to: renamed-session' && e.localCommand === true))
    const disk = await s.provider.readTranscript(sessionId)
    assert.ok(disk.events.some(e => e.type === 'assistant' && e.text === 'Session renamed to: renamed-session' && e.localCommand === true))
    assert.ok(!disk.events.some(e => e.type === 'user' && String(e.text).includes('<command-name>')))
    assert.ok(!disk.events.some(e => e.type === 'user' && String(e.text).includes('local-command-caveat')))
    const after = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'again' })
    await waitStatus(s.turns, after.turnId, ['done'])
    assert.equal(s.spawns(), 1)
  } finally {
    await s.cleanup()
  }
})

test('renameSession renames live and closed sessions through the native control request', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'hello' })
    const { sessionId } = await waitStatus(s.turns, first.turnId, ['done'])
    assert.deepEqual(await s.provider.renameSession(sessionId, 'live rename'), { title: 'live rename' })
    assert.equal(s.spawns(), 1)
    assert.equal((await s.provider.listSessions()).find(row => row.id === sessionId).title, 'live rename')
    const liveDisk = await s.provider.readTranscript(sessionId)
    assert.equal(liveDisk.session.title, 'live rename')
    assert.equal(liveDisk.events.some(event => event.type === 'assistant' && event.text === 'Session renamed to: live rename'), false)

    s.provider.closeSession(sessionId)
    await waitExits(s, 1)
    assert.deepEqual(await s.provider.renameSession(sessionId, 'closed rename'), { title: 'closed rename' })
    assert.equal(s.spawns(), 2)
    await waitExits(s, 2)
    assert.equal((await s.provider.listSessions()).find(row => row.id === sessionId).title, 'closed rename')
    const closedDisk = await s.provider.readTranscript(sessionId)
    assert.equal(closedDisk.session.title, 'closed rename')
    assert.equal(closedDisk.events.some(event => event.type === 'assistant' && event.text === 'Session renamed to: closed rename'), false)
  } finally {
    await s.cleanup()
  }
})

test('renameSession renames a session while its turn is running', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'hello' })
    const { sessionId } = await waitStatus(s.turns, first.turnId, ['done'])
    const running = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'HANG' })
    await waitStatus(s.turns, running.turnId, ['running'])
    assert.deepEqual(await s.provider.renameSession(sessionId, 'running rename'), { title: 'running rename' })
    assert.equal(s.turns.poll(running.turnId, 0).status, 'running')
    assert.equal(s.spawns(), 1)
    assert.equal((await s.provider.listSessions()).find(row => row.id === sessionId).title, 'running rename')
    const disk = await s.provider.readTranscript(sessionId)
    assert.equal(disk.session.title, 'running rename')
    assert.equal(disk.events.some(event => event.type === 'assistant' && event.text === 'Session renamed to: running rename'), false)
    s.turns.cancel(running.turnId)
    await waitStatus(s.turns, running.turnId, ['cancelled'])
  } finally {
    await s.cleanup()
  }
})

test('a slash command the CLI answers itself settles without a user replay', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'hello' })
    const { sessionId } = await waitStatus(s.turns, first.turnId, ['done'])
    const missing = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: '/missing-command' })
    const done = await waitStatus(s.turns, missing.turnId, ['done'])
    assert.ok(done.events.some(e => e.type === 'assistant' && e.text.includes("isn't available")))
    const after = await s.turns.start(s.provider, { cwd: s.cwd, sessionId, text: 'again' })
    await waitStatus(s.turns, after.turnId, ['done'])
    assert.equal(s.spawns(), 1)
  } finally {
    await s.cleanup()
  }
})

test('a background task outliving its turn does not keep the session marked as running', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'SLOW' })
    const { sessionId } = await waitStatus(s.turns, first.turnId, ['done'])
    await waitTask(s.provider, sessionId, 'toolu_slow', 'running')
    assert.ok(s.provider.tasks(sessionId).some(task => task.id === 'toolu_slow' && task.status === 'running'))
    assert.deepEqual(s.turns.activeByProvider('claude').filter(turn => turn.sessionId === sessionId), [])
  } finally {
    await s.cleanup()
  }
})

test('a killed shell settles from its output exit marker without a notification', async () => {
  const s = setup()
  try {
    const first = await s.turns.start(s.provider, { cwd: s.cwd, text: 'SLOW' })
    const { sessionId } = await waitStatus(s.turns, first.turnId, ['done'])
    const running = await waitTask(s.provider, sessionId, 'toolu_slow', 'running')
    writeFileSync(running.outputFile, 'partial output\n[killed]\n')
    const settled = await waitTask(s.provider, sessionId, 'toolu_slow', 'killed')
    assert.equal(settled.status, 'killed')
    assert.ok(settled.finishedAt >= running.startedAt)
  } finally {
    await s.cleanup()
  }
})

test('claude subagent catalog and transcript expose nested sidechain records', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.cwd, text: 'AGENT' })
    const { sessionId } = await waitStatus(s.turns, turnId, ['done'])
    const live = s.provider.subagentCatalog(sessionId)
    assert.deepEqual(live.map(entry => entry.id), ['ag1', 'ag1nested'])
    assert.equal(live[0].activity, 'running')
    assert.equal(live[0].lastTurnCompleted, false)
    assert.equal(live[1].activity, 'inactive')
    assert.equal(live[1].lastTurnCompleted, true)
    await waitTask(s.provider, sessionId, 'toolu_ag', 'completed', 5000, task => task.tokens === 1500)
    const catalog = s.provider.subagentCatalog(sessionId)
    assert.deepEqual(catalog.map(entry => entry.id), ['ag1', 'ag1nested'])
    const first = catalog[0]
    assert.equal(first.parentId, sessionId)
    assert.equal(first.label, 'list files')
    assert.equal(first.mode, 'one-shot')
    assert.equal(first.activity, 'inactive')
    assert.equal(first.lastTurnCompleted, true)
    assert.equal(first.tokens, 135)
    assert.equal(first.agentType, 'Explore')
    assert.equal(first.model, 'fake-model')
    assert.ok(first.startedAt > 0)
    assert.ok(first.finishedAt >= first.startedAt)
    const nested = catalog[1]
    assert.equal(nested.parentId, 'ag1')
    assert.equal(nested.label, 'nested check')
    assert.equal(nested.mode, 'one-shot')
    assert.equal(nested.activity, 'inactive')
    assert.equal(nested.lastTurnCompleted, true)

    const transcript = await s.provider.readSubagentTranscript(sessionId, 'ag1')
    assert.equal(transcript.session.id, 'ag1')
    assert.equal(transcript.session.title, 'count files')
    assert.deepEqual(transcript.events.filter(event => event.type === 'user' || event.type === 'assistant').map(event => [event.type, event.text]), [['user', 'count files'], ['assistant', '3 files']])
    assert.equal(transcript.usage.contextTokens, 135)
    assert.equal(transcript.usage.capacity, 200_000)
    assert.equal(transcript.subagent.id, 'ag1')
    assert.equal(transcript.subagent.label, 'list files')
    assert.equal(transcript.subagent.parentId, sessionId)
    assert.equal(transcript.hasEarlier, false)
    assert.throws(() => s.provider.readSubagentTranscript(sessionId, '../ag1'), /unknown subagent/)
    assert.throws(() => s.provider.readSubagentTranscript(sessionId, 'missing'), /not found/)

    const parent = await s.provider.readTranscript(sessionId)
    const file = join(parent.session.path.slice(0, -'.jsonl'.length), 'subagents', 'agent-ag1.jsonl')
    const record = r => JSON.stringify({ sessionId, cwd: s.cwd, version: '0.0.0-fake', isSidechain: true, agentId: 'ag1', timestamp: new Date().toISOString(), ...r })
    const filler = (prefix, count) => Array.from({ length: count }, (_, index) => record({ type: 'progress', uuid: `${prefix}-${index}`, data: 'x'.repeat(100_000) })).join('\n') + '\n'
    appendFileSync(file, filler('fill-a', 30))
    appendFileSync(file, record({ type: 'user', uuid: 'second-user', message: { role: 'user', content: 'second prompt' } }) + '\n')
    appendFileSync(file, record({ type: 'assistant', uuid: 'second-assistant', message: { role: 'assistant', model: 'fake-model', content: [{ type: 'text', text: 'second answer' }] } }) + '\n')
    appendFileSync(file, filler('fill-b', 15))
    const tail = await s.provider.readSubagentTranscript(sessionId, 'ag1')
    assert.equal(tail.hasEarlier, true)
    assert.ok(tail.events.some(event => event.type === 'user' && event.text === 'second prompt'))
    assert.ok(!tail.events.some(event => event.type === 'assistant' && event.text === '3 files'))
    const older = await s.provider.readSubagentTranscript(sessionId, 'ag1', { before: tail.cursor })
    assert.ok(older.events.some(event => event.type === 'assistant' && event.text === '3 files'))
    const refresh = await s.provider.readSubagentTranscript(sessionId, 'ag1', { from: tail.cursor })
    assert.ok(Array.isArray(refresh.events))
  } finally {
    await s.cleanup()
  }
})
