import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCodexProvider } from '../src/providers/codex.js'
import { TurnManager } from '../src/turns.js'
import { waitForChildrenExit } from './process-exit.mjs'

const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
chmodSync(fixture, 0o755)
const windows = process.platform === 'win32'
const sleep = ms => new Promise(r => setTimeout(r, ms))

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-codex-'))
  // Windows cannot exec a shebang script; the npm-style .cmd shim is what a real install ships there.
  const command = windows ? join(dir, 'fake-codex.cmd') : fixture
  if (windows) writeFileSync(command, `@"${process.execPath}" "${fixture}" %*\r\n`)
  const log = join(dir, 'requests.log')
  writeFileSync(log, '')
  const saved = process.env.FAKE_CODEX_LOG
  process.env.FAKE_CODEX_LOG = log
  const provider = createCodexProvider({ command, home: join(dir, 'codex') })
  const turns = new TurnManager({ retentionMs: 60_000 })
  return {
    dir, provider, turns,
    requests: () => readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)),
    async cleanup() {
      turns.dispose()
      provider.dispose()
      if (saved === undefined) delete process.env.FAKE_CODEX_LOG; else process.env.FAKE_CODEX_LOG = saved
      await waitForChildrenExit(log)
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}

async function waitDone(turns, turnId, timeout = 5000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    const poll = turns.poll(turnId, 0)
    if (poll.status === 'done') return poll
    if (poll.status === 'error') throw new Error(poll.error)
    await sleep(20)
  }
  throw new Error('turn never completed')
}

test('compact resumes without overrides and renders the compaction item', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.compact(s.provider, 'th1')
    const poll = await waitDone(s.turns, turnId)
    const compaction = poll.events.find(e => e.type === 'turn' && e.reason === 'compact')
    assert.equal(compaction.manual, true)
    const until = Date.now() + 2000
    while (Date.now() < until && !s.requests().some(r => r.method === 'thread/unsubscribe')) await sleep(10)
    const requests = s.requests()
    const resume = requests.findIndex(r => r.method === 'thread/resume')
    const compact = requests.findIndex(r => r.method === 'thread/compact/start')
    assert.ok(resume !== -1 && compact !== -1 && resume < compact)
    assert.deepEqual(Object.keys(requests[resume].params).sort(), ['excludeTurns', 'threadId'])
    assert.ok(requests.some(r => r.method === 'thread/unsubscribe'))
  } finally {
    await s.cleanup()
  }
})

test('review runs through review/start as a turn', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.review(s.provider, 'th1', { type: 'uncommittedChanges' })
    const poll = await waitDone(s.turns, turnId)
    assert.ok(poll.events.some(e => e.type === 'assistant' && e.text === 'REVIEW_OK'))
    const start = s.requests().find(r => r.method === 'review/start')
    assert.deepEqual(start.params.target, { type: 'uncommittedChanges' })
    assert.equal(start.params.threadId, 'th1')
  } finally {
    await s.cleanup()
  }
})

test('thread commands, catalogs and account calls reach the app server', async () => {
  const s = setup()
  try {
    const catalog = await s.provider.listCommands()
    assert.equal(catalog.length, 62)
    for (const name of ['review', 'skills', 'export', 'fork', 'archive', 'cd', 'mcp', 'theme']) assert.ok(catalog.some(command => command.name === name), name)
    const fork = await s.provider.forkThread('th1')
    assert.match(fork.id, /^fork-/)
    assert.equal((await s.provider.archiveThread('th1')).archived, true)
    assert.equal((await s.provider.unarchiveThread('th1')).unarchived, true)
    assert.equal((await s.provider.deleteThread('th1')).deleted, true)
    assert.deepEqual(await s.provider.listSkills('th1', '/work'), [{ name: 'commit', description: 'Write commit messages' }])
    assert.deepEqual(await s.provider.listApps('th1'), [{ name: 'App One', description: 'First app' }])
    assert.deepEqual(await s.provider.listPlugins('th1', '/work'), [{ name: 'Plugin One', description: 'Does things' }])
    assert.equal((await s.provider.readConfig('th1', '/work')).model, 'fake-codex')
    assert.equal((await s.provider.accountUsage('th1')).summary.lifetimeTokens, 1234)
    assert.deepEqual(await s.provider.logout(), { loggedOut: true })
    const methods = s.requests().map(r => r.method)
    for (const method of ['thread/fork', 'thread/archive', 'thread/unarchive', 'thread/delete', 'skills/list', 'app/list', 'plugin/list', 'config/read', 'account/usage/read', 'account/logout']) assert.ok(methods.includes(method), method)
  } finally {
    await s.cleanup()
  }
})

test('listSessions includes archived threads and unarchive restores them', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.dir, text: 'hello' })
    const done = await waitDone(s.turns, turnId)
    const id = done.sessionId
    assert.equal((await s.provider.listSessions()).find(row => row.id === id).archived, false)
    await s.provider.archiveThread(id)
    assert.equal((await s.provider.listSessions()).find(row => row.id === id).archived, true)
    assert.ok(s.requests().some(request => request.method === 'thread/list' && request.params.archived === true))
    await s.provider.unarchiveThread(id)
    assert.equal((await s.provider.listSessions()).find(row => row.id === id).archived, false)
  } finally {
    await s.cleanup()
  }
})

test('renameSession sets the native thread name', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.dir, text: 'hello' })
    const done = await waitDone(s.turns, turnId)
    assert.equal((await s.provider.listSessions()).find(row => row.id === done.sessionId).title, 'hello')
    assert.deepEqual(await s.provider.renameSession(done.sessionId, 'renamed thread'), { title: 'renamed thread' })
    const setName = s.requests().find(request => request.method === 'thread/name/set')
    assert.deepEqual(setName.params, { threadId: done.sessionId, name: 'renamed thread' })
    assert.equal((await s.provider.listSessions()).find(row => row.id === done.sessionId).title, 'renamed thread')
  } finally {
    await s.cleanup()
  }
})

test('turns carry the requested working directory', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.start(s.provider, { cwd: s.dir, text: 'hi' })
    await waitDone(s.turns, turnId)
    const start = s.requests().find(r => r.method === 'turn/start')
    assert.equal(start.params.cwd, s.dir)
  } finally {
    await s.cleanup()
  }
})

test('goal set runs as a turn with user origin; get and clear are direct reads', async () => {
  const s = setup()
  try {
    const { turnId } = await s.turns.goalSet(s.provider, 'th1', 'ship it')
    const poll = await waitDone(s.turns, turnId)
    assert.ok(poll.events.some(e => e.type === 'assistant' && e.text === 'GOAL_OK'))
    const set = s.requests().find(r => r.method === 'thread/goal/set')
    assert.equal(set.params.objective, 'ship it')
    assert.equal(set.params.origin, 'user')
    assert.equal((await s.provider.getGoal('th1')).goal.objective, 'ship it')
    assert.equal((await s.provider.clearGoal('th1')).cleared, true)
    assert.equal((await s.provider.getGoal('th1')).goal, null)
    const clear = s.requests().find(r => r.method === 'thread/goal/clear')
    assert.equal(clear.params.origin, 'user')
  } finally {
    await s.cleanup()
  }
})
