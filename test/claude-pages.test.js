import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeProvider } from '../src/providers/claude.js'
import { parseClaudeRecords } from '../src/providers/claude-format.js'
import { readJsonlWindow } from '../src/providers/files.js'
import { mergePageEvents } from '../src/client/transcript-pages.js'
import { buildTranscript } from '../src/client/transcript-groups.js'
import { presentationPolicyFor } from '../src/client/transcript-policy.js'

const policy = presentationPolicyFor('detailed')
const content = events => events.filter(event => event.type !== 'turn-start' && event.type !== 'turn-end')

function clockFactory() {
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  return () => new Date((clock += 1000)).toISOString()
}
const prompt = (uuid, ts, text = 'hello') => ({ type: 'user', uuid, timestamp: ts(), message: { role: 'user', content: text } })
const assistant = (uuid, ts, text) => ({ type: 'assistant', uuid, timestamp: ts(), message: { content: [{ type: 'text', text }] } })
const toolUse = (uuid, ts, id, name = 'Bash') => ({ type: 'assistant', uuid, timestamp: ts(), message: { content: [{ type: 'tool_use', id, name, input: { command: 'ls' } }] } })
const toolResult = (uuid, ts, id, output = 'ok') => ({ type: 'user', uuid, timestamp: ts(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output }] } })

function setup(records) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-pages-'))
  const home = join(dir, 'home')
  const project = join(home, 'projects', 'p')
  mkdirSync(project, { recursive: true })
  const path = join(project, 'sess.jsonl')
  const lines = records.map(record => `${JSON.stringify(record)}\n`)
  writeFileSync(path, lines.join(''))
  const provider = createClaudeProvider({ command: 'claude', home })
  return { dir, path, provider, lines, cleanup() { provider.dispose(); rmSync(dir, { recursive: true, force: true }) } }
}

test('jsonl window returns exact byte offsets and trims only a partial first line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-window-'))
  try {
    const lines = [
      JSON.stringify({ n: 0, text: '你好世界' }),
      JSON.stringify({ n: 1, text: 'x'.repeat(60) }),
      JSON.stringify({ n: 2, text: 'tail' }),
    ]
    const offsets = []
    let at = 0
    for (const line of lines) {
      offsets.push(at)
      at += Buffer.byteLength(line) + 1
    }
    const path = join(dir, 'a.jsonl')
    writeFileSync(path, `${lines.join('\n')}\n`)
    const whole = readJsonlWindow(path, { maxBytes: 1024 })
    assert.equal(whole.start, 0)
    assert.deepEqual(whole.entries.map(entry => entry.record.n), [0, 1, 2])
    assert.deepEqual(whole.entries.map(entry => entry.start), offsets)
    const tail = readJsonlWindow(path, { maxBytes: 40 })
    assert.deepEqual(tail.entries.map(entry => entry.record.n), [2])
    assert.equal(tail.entries[0].start, offsets[2])
    const before = readJsonlWindow(path, { end: offsets[2], maxBytes: offsets[2] - offsets[1] + 8 })
    assert.deepEqual(before.entries.map(entry => entry.record.n), [1])
    assert.equal(before.entries[0].start, offsets[1])
    const exact = readJsonlWindow(path, { end: offsets[1], maxBytes: 1024 })
    assert.deepEqual(exact.entries.map(entry => entry.record.n), [0])
    assert.equal(exact.start, 0)
    const widened = readJsonlWindow(path, { end: offsets[2], maxBytes: 10 })
    assert.ok(widened.start < offsets[2])
    assert.deepEqual(widened.entries.map(entry => entry.record.n), [1])
    assert.equal(widened.entries[0].start, offsets[1])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a page cut at a prompt composes exactly with the full parse', () => {
  const ts = clockFactory()
  const records = [
    prompt('u1', ts, 'first'),
    assistant('a1', ts, 'one'),
    prompt('u2', ts, 'second'),
    assistant('a2', ts, 'two'),
  ]
  const full = parseClaudeRecords(records)
  const older = parseClaudeRecords(records.slice(0, 2))
  const newer = parseClaudeRecords(records.slice(2))
  assert.deepEqual([...older, ...newer], full)
})

test('a page split mid-turn composes into one turn', () => {
  const ts = clockFactory()
  const records = [
    prompt('u1', ts, 'run it'),
    assistant('a1', ts, 'thinking out loud'),
    toolUse('a2', ts, 't1'),
    toolResult('r1', ts, 't1', 'ok'),
    assistant('a3', ts, 'part two'),
    prompt('u2', ts, 'next'),
    assistant('a4', ts, 'reply'),
  ]
  const full = parseClaudeRecords(records)
  const cut = 3
  const older = parseClaudeRecords(records.slice(0, cut), { partialEnd: true })
  const newer = parseClaudeRecords(records.slice(cut), { partialStart: 'cut' })
  assert.ok(older.some(event => event.type === 'turn-start' && event.turnId === 'u1'))
  assert.equal(older.some(event => event.type === 'turn-end' && event.turnId === 'u1'), false)
  const tailEnd = newer.find(event => event.type === 'turn-end' && event.turnId === undefined)
  assert.ok(tailEnd !== undefined)
  const { events: combined, olderCount } = mergePageEvents(older, newer)
  assert.equal(olderCount, older.length)
  const tool = combined.find(event => event.id === 't1')
  assert.deepEqual([tool.name, tool.input, tool.status, tool.output], ['Bash', { command: 'ls' }, 'done', 'ok'])
  assert.deepEqual(content(combined).map(event => event.id), content(full).map(event => event.id))
  assert.deepEqual(buildTranscript(combined, { policy }).turns, buildTranscript(full, { policy }).turns)
})

test('merging pages keeps a straddling tool call once across prepend and refresh', () => {
  const tail = [
    { id: 't1', type: 'tool', ts: 3, output: 'ok', status: 'done' },
    { id: 'a2', type: 'assistant', ts: 4, text: 'after', done: true },
  ]
  const page = [
    { id: 'turn:u1:start', type: 'turn-start', ts: 1, turnId: 'u1', startedAt: 1 },
    { id: 't1', type: 'tool', ts: 2, name: 'Bash', input: { command: 'ls' }, status: 'running' },
    { id: 'a1', type: 'assistant', ts: 2, text: 'before', done: true },
  ]
  const first = mergePageEvents(page, tail, 0)
  assert.equal(first.olderCount, 3)
  assert.equal(first.events.length, 4)
  assert.deepEqual(first.events.find(event => event.id === 't1'), { id: 't1', type: 'tool', ts: 3, name: 'Bash', input: { command: 'ls' }, status: 'done', output: 'ok' })

  const freshTail = [
    { id: 't1', type: 'tool', ts: 3, output: 'ok', status: 'done' },
    { id: 'a2', type: 'assistant', ts: 4, text: 'after', done: true },
    { id: 'a3', type: 'assistant', ts: 5, text: 'more', done: true },
  ]
  const refreshed = mergePageEvents(first.events.slice(0, first.olderCount), freshTail)
  assert.equal(refreshed.olderCount, first.olderCount)
  assert.equal(refreshed.events.filter(event => event.id === 't1').length, 1)
  assert.equal(refreshed.events.find(event => event.id === 't1').name, 'Bash')
  assert.equal(refreshed.events.filter(event => event.id === 'a3').length, 1)

  const withPrefixTool = mergePageEvents([{ id: 't0', type: 'tool', ts: 1.8, output: 'yes', status: 'done' }], refreshed.events, refreshed.olderCount)
  assert.equal(withPrefixTool.olderCount, refreshed.olderCount + 1)
  const older = [
    { id: 'u0', type: 'user', ts: 0, text: 'hi' },
    { id: 't0', type: 'tool', ts: 1.7, name: 'Read', input: { file_path: '/a' }, status: 'running' },
  ]
  const extended = mergePageEvents(older, withPrefixTool.events, withPrefixTool.olderCount)
  assert.equal(extended.olderCount, 2 + withPrefixTool.olderCount - 1)
  const t0 = extended.events.filter(event => event.id === 't0')
  assert.equal(t0.length, 1)
  assert.deepEqual([t0[0].name, t0[0].output, t0[0].status], ['Read', 'yes', 'done'])
})

test('claude transcript pages align at turns and rebuild the full transcript', async () => {
  const ts = clockFactory()
  const records = []
  for (let turn = 0; turn < 60; turn++) {
    records.push(prompt(`u${turn}`, ts, `turn ${turn}`))
    for (let part = 0; part < 8; part++) records.push(assistant(`a${turn}-${part}`, ts, `${turn}:${part}:${'x'.repeat(12_000)}`))
  }
  const s = setup(records)
  try {
    const pages = []
    let page = await s.provider.readTranscript('sess')
    let guard = 0
    while (guard++ < 40) {
      pages.unshift(page)
      if (page.hasEarlier !== true || page.cursor == null) break
      page = await s.provider.readTranscript('sess', { before: page.cursor })
    }
    assert.equal(page.hasEarlier, false)
    assert.equal(page.cursor.offset, 0)
    assert.ok(pages.length > 1)
    assert.ok(pages.every(part => part.events.length > 0))
    assert.ok(pages.slice(1).every(part => part.cursor.aligned === true))
    const combined = pages.flatMap(part => part.events)
    assert.deepEqual(combined, parseClaudeRecords(records))
  } finally {
    s.cleanup()
  }
})

test('a turn larger than a page window splits mid-turn and still rebuilds one turn', async () => {
  const ts = clockFactory()
  const records = []
  for (let turn = 0; turn < 4; turn++) {
    records.push(prompt(`u${turn}`, ts, `turn ${turn}`))
    records.push(assistant(`a${turn}`, ts, `small ${turn}`))
  }
  records.push(prompt('big', ts, 'big turn'))
  for (let part = 0; part < 30; part++) records.push(assistant(`b${part}`, ts, `big:${part}:${'y'.repeat(160_000)}`))
  records.push(prompt('after', ts, 'after'))
  records.push(assistant('a-after', ts, 'tail'))

  const s = setup(records)
  try {
    const pages = []
    let page = await s.provider.readTranscript('sess')
    let guard = 0
    while (guard++ < 40) {
      pages.unshift(page)
      if (page.hasEarlier !== true || page.cursor == null) break
      page = await s.provider.readTranscript('sess', { before: page.cursor })
    }
    assert.ok(pages.length >= 3)
    assert.ok(pages.some(part => part.cursor.aligned === false))
    const combined = pages.flatMap(part => part.events)
    const full = parseClaudeRecords(records)
    assert.deepEqual(content(combined).map(event => event.id), content(full).map(event => event.id))
    const rebuilt = buildTranscript(combined, { policy }).turns
    const expected = buildTranscript(full, { policy }).turns
    assert.deepEqual(rebuilt.map(turn => [turn.id, turn.closed, turn.status, turn.durationMs]), expected.map(turn => [turn.id, turn.closed, turn.status, turn.durationMs]))
    assert.deepEqual(
      rebuilt.flatMap(turn => turn.entries.map(entry => `${turn.id}:${entry.kind}:${entry.key}`)),
      expected.flatMap(turn => turn.entries.map(entry => `${turn.id}:${entry.kind}:${entry.key}`)),
    )
  } finally {
    s.cleanup()
  }
})

test('refresh from the tail cursor re-reads appended turns and falls back past the byte cap', async () => {
  const ts = clockFactory()
  const records = []
  for (let turn = 0; turn < 50; turn++) {
    records.push(prompt(`u${turn}`, ts, `turn ${turn}`))
    for (let part = 0; part < 8; part++) records.push(assistant(`a${turn}-${part}`, ts, `${turn}:${part}:${'x'.repeat(12_000)}`))
  }
  const s = setup(records)
  try {
    const first = await s.provider.readTranscript('sess')
    assert.equal(first.hasEarlier, true)
    assert.ok(first.cursor.offset > 0)
    let index = 0
    let at = 0
    for (; index < s.lines.length; index++) {
      if (at === first.cursor.offset) break
      at += Buffer.byteLength(s.lines[index])
    }
    assert.equal(at, first.cursor.offset)

    const appended = [
      prompt('u-new', ts, 'new turn'),
      assistant('a-new', ts, 'fresh reply'),
    ]
    appendFileSync(s.path, appended.map(record => `${JSON.stringify(record)}\n`).join(''))
    const refreshed = await s.provider.readTranscript('sess', { from: first.cursor })
    assert.deepEqual(refreshed.cursor, first.cursor)
    assert.deepEqual(refreshed.events, parseClaudeRecords(records.slice(index).concat(appended), { partialStart: first.cursor.aligned ? undefined : String(first.cursor.offset) }))
    assert.ok(refreshed.events.some(event => event.type === 'assistant' && event.text === 'fresh reply'))

    const huge = []
    for (let part = 0; part < 25; part++) huge.push(assistant(`g${part}`, ts, `g:${part}:${'z'.repeat(200_000)}`))
    appendFileSync(s.path, huge.map(record => `${JSON.stringify(record)}\n`).join(''))
    const fallback = await s.provider.readTranscript('sess', { from: first.cursor })
    assert.equal(fallback.hasEarlier, true)
    assert.notEqual(fallback.cursor.offset, first.cursor.offset)
    assert.ok(fallback.events.length > 0)
  } finally {
    s.cleanup()
  }
})
