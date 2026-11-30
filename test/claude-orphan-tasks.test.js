import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeProvider } from '../src/providers/claude.js'

function setup(liveStartedAt) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-orphan-'))
  const home = join(dir, 'home')
  const cwd = join(dir, 'work')
  mkdirSync(cwd, { recursive: true })
  const sessionId = 'sess-orphan'
  const project = join(home, 'projects', cwd.replace(/[\\/:.]/g, '-'))
  mkdirSync(project, { recursive: true })
  const launch = startedAt => ({
    type: 'assistant',
    uuid: `uuid-${startedAt}`,
    timestamp: new Date(startedAt).toISOString(),
    message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu-${startedAt}`, name: 'Bash', input: { command: 'sleep 999', description: 'orphan probe', run_in_background: true } }] },
  })
  const old = launch(Date.now() - 4 * 3600_000)
  const fresh = launch(Date.now() - 60_000)
  writeFileSync(join(project, `${sessionId}.jsonl`), `${JSON.stringify(old)}\n${JSON.stringify(fresh)}\n`)
  mkdirSync(join(home, 'sessions'), { recursive: true })
  writeFileSync(join(home, 'sessions', 'self.json'), JSON.stringify({ sessionId, pid: process.pid, startedAt: liveStartedAt, updatedAt: Date.now() }))
  const provider = createClaudeProvider({ command: 'claude', home })
  return { dir, provider, sessionId, old: old.message.content[0].id, fresh: fresh.message.content[0].id }
}

test('a task older than the process now holding the session is orphaned', () => {
  const liveStartedAt = Date.now() - 2 * 3600_000
  const s = setup(liveStartedAt)
  try {
    const tasks = s.provider.tasks(s.sessionId)
    const byId = Object.fromEntries(tasks.map(task => [task.id, task]))
    assert.equal(byId[s.old].status, 'interrupted')
    assert.equal(byId[s.old].finishedAt, liveStartedAt)
    assert.equal(byId[s.fresh].status, 'running')
  } finally {
    s.provider.dispose()
    rmSync(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})