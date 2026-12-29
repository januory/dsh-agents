import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCodexProvider } from '../src/providers/codex.js'
import { readUpload } from '../src/uploads.js'
import { TurnManager } from '../src/turns.js'
import { waitForChildrenExit } from './process-exit.mjs'

const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
chmodSync(fixture, 0o755)
const windows = process.platform === 'win32'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-codex-pages-'))
  const command = windows ? join(dir, 'fake-codex.cmd') : fixture
  if (windows) writeFileSync(command, `@"${process.execPath}" "${fixture}" %*\r\n`)
  const log = join(dir, 'requests.log')
  writeFileSync(log, '')
  const savedLog = process.env.FAKE_CODEX_LOG
  process.env.FAKE_CODEX_LOG = log
  const provider = createCodexProvider({ command, home: join(dir, 'codex') })
  const turns = new TurnManager({ retentionMs: 60_000 })
  return {
    dir, provider, turns,
    requests: () => readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)),
    async cleanup() {
      turns.dispose()
      provider.dispose()
      if (savedLog === undefined) delete process.env.FAKE_CODEX_LOG
      else process.env.FAKE_CODEX_LOG = savedLog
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
  throw new Error(`turn ${turnId} never reached ${statuses.join('|')}`)
}

const dialogue = events => events
  .filter(event => event.type === 'user' || event.type === 'assistant')
  .map(event => [event.type, event.text])

test('codex transcript pages from the tail, loads earlier turns, and refreshes in place', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.dir, text: 'PAGED' })
    const done = await waitStatus(s.turns, turnId, ['done'])
    const sessionId = done.sessionId

    const tail = await s.provider.readTranscript(sessionId)
    assert.equal(tail.hasEarlier, true)
    assert.match(tail.cursor.offset, /^paged-[a-z0-9]+-5$/)
    assert.equal(typeof tail.cursor.token, 'string')
    assert.equal(typeof tail.cursor.base, 'number')
    assert.deepEqual(dialogue(tail.events), Array.from({ length: 10 }, (_, index) => {
      const at = index + 5
      return [['user', `question ${at}`], ['assistant', `answer ${at}`]]
    }).flat())
    const initialCalls = s.requests().filter(request => request.method === 'thread/turns/list')
    assert.equal(initialCalls.length, 1)
    assert.deepEqual(initialCalls[0].params, { threadId: sessionId, itemsView: 'full', limit: 10, sortDirection: 'desc' })

    const older = await s.provider.readTranscript(sessionId, { before: tail.cursor })
    assert.equal(older.hasEarlier, false)
    assert.equal(older.cursor.token, null)
    assert.match(older.cursor.offset, /^paged-[a-z0-9]+-0$/)
    assert.deepEqual(dialogue(older.events), Array.from({ length: 5 }, (_, at) => [['user', `question ${at}`], ['assistant', `answer ${at}`]]).flat())
    const olderCall = s.requests().filter(request => request.method === 'thread/turns/list').at(-1)
    assert.deepEqual(olderCall.params, { threadId: sessionId, itemsView: 'full', limit: 10, sortDirection: 'desc', cursor: tail.cursor.token })

    const unchanged = await s.provider.readTranscript(sessionId, { from: tail.cursor })
    assert.equal(unchanged.hasEarlier, true)
    assert.deepEqual(unchanged.cursor, tail.cursor)
    assert.deepEqual(dialogue(unchanged.events), dialogue(tail.events))

    const appended = await s.turns.start(s.provider, { cwd: s.dir, sessionId, text: 'APPEND_TURN' })
    await waitStatus(s.turns, appended.turnId, ['done'])
    const refreshed = await s.provider.readTranscript(sessionId, { from: tail.cursor })
    assert.equal(refreshed.hasEarlier, true)
    assert.deepEqual(refreshed.cursor, tail.cursor)
    assert.deepEqual(dialogue(refreshed.events), [
      ...dialogue(tail.events),
      ['user', 'APPEND_TURN'],
      ['assistant', 'appended answer'],
    ])
  } finally {
    await s.cleanup()
  }
})

test('codex recovers truncated command audio from the rollout file', async () => {
  const s = setup()
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = join(s.dir, 'dsh')
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.dir, text: 'AUDIO_MEDIA' })
    const done = await waitStatus(s.turns, turnId, ['done'])
    const transcript = await s.provider.readTranscript(done.sessionId)
    const event = transcript.events.find(entry => entry.type === 'tool' && entry.media?.length > 0)
    assert.ok(event)
    assert.equal(event.output, '')
    assert.equal(event.media.length, 1)
    assert.equal(event.media[0].mediaType, 'audio/wav')
    const bytes = readUpload(event.media[0].id).bytes
    assert.equal(bytes.length, 120)
    assert.equal(bytes.subarray(0, 4).toString(), 'RIFF')
    assert.equal(bytes.subarray(8, 12).toString(), 'WAVE')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await s.cleanup()
  }
})

test('a missing codex thread reads as not found', async () => {
  const s = setup()
  const missing = '01a2be5a-133d-77b2-b028-0cc23fc8d097'
  try {
    await assert.rejects(() => s.provider.readTranscript(missing), /codex: session .* not found/)
    await assert.rejects(() => s.provider.readTranscript(missing, { before: { offset: '', aligned: true, token: 'next', base: 0 } }), /codex: session .* not found/)
    await assert.rejects(() => s.provider.tasks(missing), /codex: session .* not found/)
  } finally {
    await s.cleanup()
  }
})

test('codex task polling reads recent turns and refreshes only running tasks from older turns', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.dir, text: 'OLD_TASK' })
    const done = await waitStatus(s.turns, turnId, ['done'])
    const sessionId = done.sessionId
    const transcript = await s.provider.readTranscript(sessionId)
    assert.equal(transcript.hasEarlier, false)
    const initial = transcript.tasks.find(task => task.id === 'old-shell')
    assert.equal(initial.status, 'running')

    const before = s.requests().length
    const tasks = await s.provider.tasks(sessionId)
    assert.equal(tasks.find(task => task.id === 'old-shell').status, 'running')
    const calls = s.requests().slice(before)
    const turnCalls = calls.filter(request => request.method === 'thread/turns/list')
    assert.equal(turnCalls.length, 1)
    assert.deepEqual(turnCalls[0].params, { threadId: sessionId, itemsView: 'full', limit: 2, sortDirection: 'desc' })
    const itemCalls = calls.filter(request => request.method === 'thread/items/list')
    assert.equal(itemCalls.length, 1)
    assert.deepEqual(itemCalls[0].params, { threadId: sessionId, turnId: 'old-turn-0', limit: 100 })

    const settledTurn = await s.turns.start(s.provider, { cwd: s.dir, sessionId, text: 'SETTLE_OLD_TASK' })
    await waitStatus(s.turns, settledTurn.turnId, ['done'])
    const afterSettle = s.requests().length
    const settled = await s.provider.tasks(sessionId)
    assert.equal(settled.find(task => task.id === 'old-shell').status, 'completed')
    const settleCalls = s.requests().slice(afterSettle)
    assert.equal(settleCalls.filter(request => request.method === 'thread/items/list')[0].params.turnId, 'old-turn-0')
  } finally {
    await s.cleanup()
  }
})
