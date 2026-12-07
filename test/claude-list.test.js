import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeProvider } from '../src/providers/claude.js'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-list-'))
  const home = join(dir, 'home')
  const project = join(home, 'projects', '-work')
  mkdirSync(project, { recursive: true })
  const record = (type, extra = {}) => JSON.stringify({ type, uuid: `uuid-${Math.random()}`, timestamp: new Date().toISOString(), cwd: '/work', ...extra })
  // A long session whose head and tail windows hold nothing but hook attachments:
  // no message and no title of its own, so it looks empty to the summary.
  const quiet = 'sess-quiet'
  const attachment = record('attachment', { attachment: { type: 'hook_success', content: 'x'.repeat(4096) } })
  writeFileSync(join(project, `${quiet}.jsonl`), `${Array.from({ length: 40 }, () => attachment).join('\n')}\n`)
  const chatty = 'sess-chatty'
  writeFileSync(join(project, `${chatty}.jsonl`), [
    record('user', { message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }),
    record('assistant', { message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'hi' }] } }),
  ].join('\n'))
  return { dir, provider: createClaudeProvider({ command: 'claude', home }), quiet, chatty }
}

test('an empty-looking transcript is listed only when the host keeps it', async () => {
  const s = setup()
  try {
    assert.deepEqual((await s.provider.listSessions()).map(row => row.id), [s.chatty])
    const kept = await s.provider.listSessions({ keep: id => id === s.quiet })
    assert.deepEqual(kept.map(row => row.id).sort(), [s.chatty, s.quiet].sort())
    assert.equal(kept.find(row => row.id === s.quiet).title, '')
  } finally {
    s.provider.dispose()
    rmSync(s.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
