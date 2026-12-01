import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeProvider } from '../src/providers/claude.js'

const sessionId = 'sess-goal'

function setup(records) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-goal-'))
  const home = join(dir, 'home')
  const cwd = join(dir, 'work')
  mkdirSync(cwd, { recursive: true })
  const project = join(home, 'projects', cwd.replace(/[\\/:.]/g, '-'))
  mkdirSync(project, { recursive: true })
  const file = join(project, `${sessionId}.jsonl`)
  writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n')
  const provider = createClaudeProvider({ command: 'claude', home })
  return {
    provider,
    append(record) {
      appendFileSync(file, JSON.stringify(record) + '\n')
    },
    cleanup() {
      provider.dispose()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}

const goalRecord = (condition, met, timestamp = '2026-12-01T00:00:00.000Z') => ({
  type: 'attachment',
  uuid: `uuid-${condition}-${met}`,
  timestamp,
  attachment: { type: 'goal_status', condition, ...(met === true ? { met: true } : { met: false, sentinel: true }) },
})

test('claude goal reads the latest goal_status attachment', () => {
  const s = setup([goalRecord('first objective', false), goalRecord('second objective', false)])
  try {
    assert.deepEqual(s.provider.getGoal(sessionId), { goal: { objective: 'second objective', status: 'active', updatedAt: Date.parse('2026-12-01T00:00:00.000Z') } })
  } finally {
    s.cleanup()
  }
})

test('a met goal_status closes the goal', () => {
  const s = setup([goalRecord('objective', false), goalRecord('objective', true)])
  try {
    assert.equal(s.provider.getGoal(sessionId).goal.status, 'complete')
  } finally {
    s.cleanup()
  }
})

test('a poll picks up goal records appended after the first read', () => {
  const s = setup([goalRecord('first objective', false)])
  try {
    assert.equal(s.provider.getGoal(sessionId).goal.objective, 'first objective')
    s.append(goalRecord('second objective', false, '2026-12-01T00:00:01.000Z'))
    assert.equal(s.provider.getGoal(sessionId).goal.objective, 'second objective')
    s.append(goalRecord('second objective', true, '2026-12-01T00:00:02.000Z'))
    assert.equal(s.provider.getGoal(sessionId).goal.status, 'complete')
  } finally {
    s.cleanup()
  }
})

test('no goal_status means no goal', () => {
  const s = setup([{ type: 'user', uuid: 'u1', timestamp: '2026-12-01T00:00:00.000Z', message: { role: 'user', content: 'hi' } }])
  try {
    assert.equal(s.provider.getGoal(sessionId).goal, null)
  } finally {
    s.cleanup()
  }
})