import { test } from 'node:test'
import assert from 'node:assert/strict'
import { splitMediaMarkdown } from '../src/client/markdown-media.js'

test('local video, audio and image markdown references become media segments', () => {
  const text = [
    '这次做了新预览。',
    '',
    '[▶ 带音效连招预览](/tmp/Combo.mp4) · [四倍慢放](/tmp/QuarterSpeed.mp4)',
    '',
    '![五刀连招音效](/tmp/Combo.wav)',
    '',
    '普通文字 `[not](/tmp/code.mp4)` 和 [remote](https://example.com/a.mp4)',
    '',
    '```',
    '[fenced](/tmp/fenced.mp4)',
    '```',
    '',
    '![刀光](</tmp/with space.png>)',
  ].join('\n')
  const segments = splitMediaMarkdown(text, '/workspace')
  assert.deepEqual(segments.map(segment => segment.type), ['markdown', 'media', 'media', 'markdown', 'media'])
  assert.deepEqual(segments[1].items.map(item => [item.kind, item.path, item.label]), [
    ['video', '/tmp/Combo.mp4', '▶ 带音效连招预览'],
    ['video', '/tmp/QuarterSpeed.mp4', '四倍慢放'],
  ])
  assert.deepEqual(segments[2].items.map(item => [item.kind, item.path, item.label]), [
    ['audio', '/tmp/Combo.wav', '五刀连招音效'],
  ])
  assert.match(segments[3].text, /\[not\]\(\/tmp\/code\.mp4\)/)
  assert.match(segments[3].text, /\[fenced\]\(\/tmp\/fenced\.mp4\)/)
  assert.match(segments[3].text, /\[remote\]\(https:\/\/example\.com\/a\.mp4\)/)
  assert.deepEqual(segments[4].items.map(item => [item.kind, item.path, item.label]), [
    ['image', '/tmp/with space.png', '刀光'],
  ])
})

test('relative media paths require a session cwd', () => {
  assert.deepEqual(splitMediaMarkdown('![a](./clip.png)\n', undefined), [{ type: 'markdown', text: '![a](./clip.png)' }])
  const withCwd = splitMediaMarkdown('![a](./clip.png)\n', '/workspace')
  assert.equal(withCwd.length, 1)
  assert.equal(withCwd[0].items[0].path, './clip.png')
})
