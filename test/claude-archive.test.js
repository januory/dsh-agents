import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeProvider } from '../src/providers/claude.js'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-claude-archive-'))
  const home = join(dir, 'home')
  const project = join(home, 'projects', '-work')
  mkdirSync(project, { recursive: true })
  const id = 'sess-archive'
  const record = (type, extra = {}) => JSON.stringify({ type, uuid: `uuid-${Math.random()}`, timestamp: new Date().toISOString(), cwd: '/work', ...extra })
  const transcript = join(project, `${id}.jsonl`)
  writeFileSync(transcript, [
    record('user', { timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hello' } }),
    record('assistant', { timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'hi' }] } }),
  ].join('\n') + '\n')
  const provider = createClaudeProvider({ command: 'claude', home })
  return { dir, project, id, transcript, record, provider }
}

test('Claude archive writes and clears the native archived.json sidecar', async () => {
  const s = setup()
  try {
    assert.equal((await s.provider.listSessions()).find(row => row.id === s.id).archived, false)
    assert.deepEqual(await s.provider.archiveThread(s.id), { archived: true })
    const file = join(s.project, s.id, 'archived.json')
    const archived = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(archived.archived, true)
    assert.equal(archived.by, 'sdk')
    assert.ok(Number.isFinite(Date.parse(archived.at)))
    assert.equal((await s.provider.listSessions()).find(row => row.id === s.id).archived, true)
    assert.equal((await s.provider.readTranscript(s.id)).session.archived, true)
    assert.deepEqual(await s.provider.unarchiveThread(s.id), { unarchived: true })
    const cleared = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(cleared.archived, false)
    assert.equal(cleared.by, 'sdk')
    assert.equal((await s.provider.listSessions()).find(row => row.id === s.id).archived, false)
  } finally {
    s.provider.dispose()
    rmSync(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('Claude archive state tracks sidecar changes and later human prompts', async () => {
  const s = setup()
  try {
    const sidecar = join(s.project, s.id, 'archived.json')
    mkdirSync(join(s.project, s.id), { recursive: true })
    writeFileSync(sidecar, JSON.stringify({ archived: true, at: '2026-01-02T00:00:00.000Z', by: 'sdk' }))
    assert.equal((await s.provider.listSessions()).find(row => row.id === s.id).archived, true)
    writeFileSync(sidecar, JSON.stringify({ archived: false, at: '2026-01-02T00:00:01.000Z', by: 'sdk' }))
    assert.equal((await s.provider.listSessions()).find(row => row.id === s.id).archived, false)
    writeFileSync(sidecar, JSON.stringify({ archived: true, at: '2026-01-02T00:00:00.000Z', by: 'sdk' }))
    assert.equal((await s.provider.listSessions()).find(row => row.id === s.id).archived, true)
    appendFileSync(s.transcript, `${s.record('user', { timestamp: '2026-01-03T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'after archive' }] } })}\n`)
    assert.equal((await s.provider.listSessions()).find(row => row.id === s.id).archived, false)
  } finally {
    s.provider.dispose()
    rmSync(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
