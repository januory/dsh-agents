import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TurnManager } from '../src/turns.js'
import { createClaudeProvider } from '../src/providers/claude.js'
import { createCodexProvider } from '../src/providers/codex.js'
import { waitForChildrenExit } from './process-exit.mjs'

const claudeFixture = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
const codexFixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
chmodSync(claudeFixture, 0o755)
chmodSync(codexFixture, 0o755)
const windows = process.platform === 'win32'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

async function startedSession(turns, provider, cwd, text) {
  const { turnId } = await turns.start(provider, { cwd, text })
  const until = Date.now() + 5000
  while (Date.now() < until) {
    const poll = turns.poll(turnId, 0)
    if (poll.sessionId !== undefined) return { turnId, sessionId: poll.sessionId }
    await sleep(20)
  }
  throw new Error('turn never reported a session')
}

function claudeSetup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-close-claude-'))
  const home = join(dir, 'home')
  const cwd = join(dir, 'work')
  mkdirSync(cwd, { recursive: true })
  const command = windows ? join(dir, 'fake-claude.cmd') : claudeFixture
  if (windows) writeFileSync(command, `@"${process.execPath}" "${claudeFixture}" %*\r\n`)
  const log = join(dir, 'spawns.log')
  writeFileSync(log, '')
  const saved = { config: process.env.CLAUDE_CONFIG_DIR, log: process.env.FAKE_SPAWN_LOG }
  process.env.CLAUDE_CONFIG_DIR = home
  process.env.FAKE_SPAWN_LOG = log
  const provider = createClaudeProvider({ command, home })
  const lines = () => readFileSync(log, 'utf8').split('\n').filter(Boolean)
  return {
    provider, cwd,
    // A Windows kill is TerminateProcess, so the fixture never gets to log its exit; count dead pids instead.
    exits: () => windows
      ? lines().filter(line => line.startsWith('spawn')).filter(line => !alive(Number(line.split(' ')[1]))).length
      : lines().filter(line => line.startsWith('exit')).length,
    async cleanup() {
      provider.dispose()
      await waitForChildrenExit(log)
      if (saved.config === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.config
      if (saved.log === undefined) delete process.env.FAKE_SPAWN_LOG; else process.env.FAKE_SPAWN_LOG = saved.log
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}

test('closing a claude session settles its live turn and kills the child', async () => {
  const setup = claudeSetup()
  const turns = new TurnManager({ retentionMs: 60_000 })
  try {
    const { turnId, sessionId } = await startedSession(turns, setup.provider, setup.cwd, 'HANG')
    assert.equal(turns.poll(turnId, 0).status, 'running')
    assert.ok(setup.provider.heldSessions().includes(sessionId), 'the live child was not reported as held')
    assert.deepEqual(await setup.provider.closeSession(sessionId), { closed: true })
    assert.deepEqual(setup.provider.heldSessions(), [], 'the closed session is still reported as held')
    assert.equal(turns.poll(turnId, 0).status, 'cancelled')
    assert.deepEqual(await setup.provider.closeSession(sessionId), { closed: false })
    const until = Date.now() + 5000
    while (setup.exits() === 0 && Date.now() < until) await sleep(20)
    assert.ok(setup.exits() >= 1, 'child process did not exit')
  } finally {
    turns.dispose()
    await setup.cleanup()
  }
})

test('closing a codex session interrupts its turn and frees the shared process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-close-codex-'))
  const log = join(dir, 'codex.log')
  writeFileSync(log, '')
  const saved = process.env.FAKE_CODEX_LOG
  process.env.FAKE_CODEX_LOG = log
  const command = windows ? join(dir, 'fake-codex.cmd') : codexFixture
  if (windows) writeFileSync(command, `@"${process.execPath}" "${codexFixture}" %*\r\n`)
  const cwd = join(dir, 'work')
  mkdirSync(cwd, { recursive: true })
  const provider = createCodexProvider({ command, home: join(dir, 'codex') })
  const turns = new TurnManager({ retentionMs: 60_000 })
  try {
    const { turnId, sessionId } = await startedSession(turns, provider, cwd, 'HANG')
    assert.equal(turns.poll(turnId, 0).status, 'running')
    assert.ok(provider.heldSessions().includes(sessionId), 'the loaded thread was not reported as held')
    assert.deepEqual(await provider.closeSession(sessionId), { closed: true })
    assert.deepEqual(provider.heldSessions(), [], 'the closed thread is still reported as held')
    assert.equal(turns.poll(turnId, 0).status, 'cancelled')
    const methods = readFileSync(log, 'utf8').split('\n').filter(Boolean).filter(line => line.startsWith('{')).map(line => JSON.parse(line).method)
    assert.ok(methods.includes('turn/interrupt'), 'codex turn was not interrupted')
    assert.ok(methods.includes('thread/unsubscribe'), 'codex thread was not unsubscribed')
    assert.deepEqual(await provider.closeSession(sessionId), { closed: false })
    const lines = () => readFileSync(log, 'utf8').split('\n').filter(Boolean)
    // A Windows kill is TerminateProcess, so the fixture never gets to log its exit; check the app-server pid instead.
    const freed = () => {
      if (!windows) return readFileSync(log, 'utf8').includes('exit')
      const server = lines().find(line => line.startsWith('spawn ') && line.split(' ')[2] === 'app-server')
      return server !== undefined && !alive(Number(server.split(' ')[1]))
    }
    const until = Date.now() + 5000
    while (!freed() && Date.now() < until) await sleep(20)
    assert.ok(freed(), 'shared app-server was not freed')
  } finally {
    turns.dispose()
    provider.dispose()
    await waitForChildrenExit(log)
    if (saved === undefined) delete process.env.FAKE_CODEX_LOG; else process.env.FAKE_CODEX_LOG = saved
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})