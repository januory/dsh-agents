import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRange, serveMedia } from '../src/media.js'

test('parseRange resolves open, closed, suffix and invalid byte ranges', () => {
  assert.equal(parseRange(null, 10), null)
  assert.equal(parseRange('bytes=0-3', 10).start, 0)
  assert.equal(parseRange('bytes=0-3', 10).end, 3)
  assert.deepEqual(parseRange('bytes=5-', 10), { start: 5, end: 9 })
  assert.deepEqual(parseRange('bytes=-4', 10), { start: 6, end: 9 })
  assert.deepEqual(parseRange('bytes=0-100', 10), { start: 0, end: 9 })
  assert.deepEqual(parseRange('bytes=10-', 10), { unsatisfiable: true })
  assert.deepEqual(parseRange('bytes=5-2', 10), { unsatisfiable: true })
  assert.equal(parseRange('bytes=0-1,2-3', 10), null)
})

test('serveMedia streams full files and byte ranges with HEAD support', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-media-'))
  try {
    const file = join(dir, 'clip.mp4')
    const bytes = Buffer.from('0123456789')
    writeFileSync(file, bytes)
    const full = serveMedia(new Request('http://local/clip.mp4'), file, 'video/mp4')
    assert.equal(full.status, 200)
    assert.equal(full.headers.get('content-type'), 'video/mp4')
    assert.equal(full.headers.get('accept-ranges'), 'bytes')
    assert.equal(full.headers.get('content-length'), '10')
    assert.equal(full.headers.get('x-content-type-options'), 'nosniff')
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes)

    const range = serveMedia(new Request('http://local/clip.mp4', { headers: { Range: 'bytes=2-5' } }), file, 'video/mp4')
    assert.equal(range.status, 206)
    assert.equal(range.headers.get('content-range'), 'bytes 2-5/10')
    assert.equal(range.headers.get('content-length'), '4')
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(2, 6))

    const head = serveMedia(new Request('http://local/clip.mp4', { method: 'HEAD', headers: { Range: 'bytes=0-1' } }), file, 'video/mp4')
    assert.equal(head.status, 206)
    assert.equal(head.body, null)
    assert.equal(head.headers.get('content-length'), '2')

    const invalid = serveMedia(new Request('http://local/clip.mp4', { headers: { Range: 'bytes=20-' } }), file, 'video/mp4')
    assert.equal(invalid.status, 416)
    assert.equal(invalid.headers.get('content-range'), 'bytes */10')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
