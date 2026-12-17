import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeProvider } from '../src/providers/claude.js'

const sessionId = 'sess-compaction'

function setup(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-compaction-'))
  const home = join(dir, 'home')
  const project = join(home, 'projects', '-work')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, `${sessionId}.jsonl`), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`)
  return { dir, provider: createClaudeProvider({ command: 'claude', home }) }
}

function rows(...extra) {
  const at = stamp => new Date(stamp).toISOString()
  const boundary = uuid => ({ type: 'system', subtype: 'compact_boundary', uuid, timestamp: at(1), cwd: '/work', compactMetadata: { trigger: 'manual', preTokens: 400000, postTokens: 15000 } })
  const summary = (uuid, text) => ({ type: 'user', uuid, timestamp: at(2), cwd: '/work', isCompactSummary: true, message: { role: 'user', content: text } })
  return [
    { type: 'user', uuid: 'u1', timestamp: at(0), cwd: '/work', message: { role: 'user', content: 'before' } },
    boundary('b1'),
    { type: 'attachment', uuid: 'a1', timestamp: at(1), cwd: '/work', attachment: { type: 'file', content: 'x' } },
    summary('s1', '# Session recap\n\nThe user asked about folding.'),
    ...extra,
  ]
}

test('a compaction summary is read from the records the CLI wrote after the boundary', async t => {
  const s = setup(rows())
  t.after(() => { s.provider.dispose(); rmSync(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
  assert.equal(s.provider.compactionSummary(sessionId, 'b1'), '# Session recap\n\nThe user asked about folding.')
  assert.equal(s.provider.compactionSummary(sessionId, 'nope'), null)
})

test('a later boundary resolves to its own summary, not the first one', async t => {
  const s = setup(rows(
    { type: 'system', subtype: 'compact_boundary', uuid: 'b2', timestamp: new Date(3).toISOString(), cwd: '/work', compactMetadata: { trigger: 'auto', preTokens: 200000, postTokens: 9000 } },
    { type: 'user', uuid: 's2', timestamp: new Date(4).toISOString(), cwd: '/work', isCompactSummary: true, message: { role: 'user', content: 'second recap' } },
  ))
  t.after(() => { s.provider.dispose(); rmSync(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
  assert.equal(s.provider.compactionSummary(sessionId, 'b2'), 'second recap')
})

test('a boundary whose summary is empty or never arrives reads as unavailable', async t => {
  const s = setup(rows(
    { type: 'system', subtype: 'compact_boundary', uuid: 'b2', timestamp: new Date(3).toISOString(), cwd: '/work' },
    { type: 'user', uuid: 's2', timestamp: new Date(4).toISOString(), cwd: '/work', isCompactSummary: true, message: { role: 'user', content: '   ' } },
  ))
  t.after(() => { s.provider.dispose(); rmSync(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
  assert.equal(s.provider.compactionSummary(sessionId, 'b2'), null)
})