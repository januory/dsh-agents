import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-codex-mcp-'))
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

test('mcpStatus maps connection state and read-only hints into the shared shape', async () => {
  const s = setup()
  try {
    const { servers } = await s.provider.mcpStatus('th1')
    assert.deepEqual(servers.map(server => [server.name, server.status]), [['alpha', 'connected'], ['beta', 'needs-auth'], ['gamma', 'disabled']])
    const alpha = servers[0]
    assert.deepEqual(alpha.tools, [{ name: 'read_file', readOnly: true }, { name: 'write_file', readOnly: false }])
    assert.deepEqual(servers[1].tools, [])
    const list = s.requests().find(r => r.method === 'mcpServerStatus/list')
    assert.equal(list.params.detail, 'full')
    assert.equal(list.params.threadId, 'th1')
  } finally {
    await s.cleanup()
  }
})

test('mcpStatus reloads a thread after its turn unsubscribes it', async () => {
  const s = setup()
  try {
    const cwd = join(s.dir, 'work')
    mkdirSync(cwd, { recursive: true })
    const { turnId } = await s.turns.start(s.provider, { cwd, text: 'hello' })
    const until = Date.now() + 5000
    let poll = s.turns.poll(turnId, 0)
    while (Date.now() < until && poll.status !== 'done') {
      await sleep(20)
      poll = s.turns.poll(turnId, 0)
    }
    assert.equal(poll.status, 'done')
    const sessionId = poll.sessionId
    while (Date.now() < until && !s.requests().some(r => r.method === 'thread/unsubscribe' && r.params.threadId === sessionId)) await sleep(10)
    await sleep(20)
    const { servers } = await s.provider.mcpStatus(sessionId)
    assert.deepEqual(servers.map(server => server.name), ['alpha', 'beta', 'gamma'])
    const requests = s.requests()
    const unsubscribed = requests.findIndex(r => r.method === 'thread/unsubscribe' && r.params.threadId === sessionId)
    const resumed = requests.findIndex((r, index) => index > unsubscribed && r.method === 'thread/resume' && r.params.threadId === sessionId)
    assert.ok(unsubscribed !== -1 && resumed !== -1, 'mcpStatus did not resume the unsubscribed thread')
  } finally {
    await s.cleanup()
  }
})

test('mcpStatus reloads a thread after the shared app-server exits', async () => {
  const s = setup()
  try {
    await s.provider.mcpStatus('th1')
    assert.deepEqual(await s.provider.closeSession('other'), { closed: true })
    const { servers } = await s.provider.mcpStatus('th1')
    assert.deepEqual(servers.map(server => server.name), ['alpha', 'beta', 'gamma'])
    assert.equal(s.requests().filter(r => r.method === 'thread/resume' && r.params.threadId === 'th1').length, 2)
  } finally {
    await s.cleanup()
  }
})

test('codex MCP management is read-only and reports unsupported', async () => {
  const s = setup()
  try {
    for (const run of [
      () => s.provider.mcpReconnect('th1', '/work', 'alpha'),
      () => s.provider.mcpToggle('th1', '/work', 'alpha', false),
      () => s.provider.mcpAdd('th1', '/work', 'x', {}, 'user'),
      () => s.provider.mcpRemove('th1', '/work', 'alpha', 'user'),
    ]) {
      assert.throws(run, error => error.code === 'unsupported')
    }
  } finally {
    await s.cleanup()
  }
})
