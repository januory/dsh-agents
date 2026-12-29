import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readUpload } from '../src/uploads.js'
import { solidPng } from './png.mjs'
import { ClaudeLive, claudeUsageOf, mergeTasks, mutationContentBytes, normalizeTaskStatus, parseClaudeRecords, summarizeClaude, taskNotificationOf, tasksFromRecords } from '../src/providers/claude-format.js'
import { codexItemStamp, codexItemToEvent, codexThreadSummary, codexTurnToEvents, orderCodexItems } from '../src/providers/codex-format.js'
import { buildTranscript } from '../src/client/transcript-groups.js'
import { presentationPolicyFor } from '../src/client/transcript-policy.js'

const iso = ms => new Date(ms).toISOString()
const content = events => events.filter(event => event.type !== 'turn-start' && event.type !== 'turn-end')

test('claude records fold text, thinking, tool calls and results', () => {
  const records = [
    { type: 'user', uuid: 'u1', timestamp: iso(1000), message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
    { type: 'assistant', uuid: 'a1', timestamp: iso(2000), message: { content: [{ type: 'thinking', thinking: 'hmm' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: iso(2100), message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', uuid: 'u2', timestamp: iso(2200), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok', is_error: false }] }, toolUseResult: { stdout: 'ok' } },
    { type: 'assistant', uuid: 'a3', timestamp: iso(2300), message: { content: [{ type: 'text', text: 'done' }] } },
    { type: 'assistant', uuid: 's1', isSidechain: true, timestamp: iso(2400), message: { content: [{ type: 'text', text: 'subagent' }] } },
  ]
  const events = content(parseClaudeRecords(records))
  assert.deepEqual(events.map(e => e.type), ['user', 'thinking', 'tool', 'assistant'])
  assert.equal(events[2].name, 'Bash')
  assert.equal(events[2].status, 'done')
  assert.equal(events[2].output, 'ok')
  assert.deepEqual(events[2].structured, { stdout: 'ok' })
  assert.equal(events[3].text, 'done')
})

test('claude local-command output renders from its system record, not the plumbing', () => {
  const events = parseClaudeRecords([
    { type: 'user', uuid: 'c', isMeta: true, timestamp: iso(1000), message: { content: '<local-command-caveat>run directly</local-command-caveat>' } },
    { type: 'user', uuid: 'n', timestamp: iso(1100), message: { content: '<command-name>/rename</command-name>\n<command-args>x</command-args>' } },
    { type: 'system', subtype: 'local_command', uuid: 'echo', timestamp: iso(1200), content: '/rename', commandRun: {} },
    { type: 'system', subtype: 'local_command', uuid: 'out', timestamp: iso(1300), content: '<local-command-stdout>Session renamed to: x</local-command-stdout>', commandRun: { command: 'rename', args: 'x' } },
  ])
  const items = content(events)
  assert.deepEqual(items.map(e => e.type), ['assistant'])
  assert.equal(items[0].id, 'out')
  assert.equal(items[0].text, 'Session renamed to: x')
  assert.equal(items[0].localCommand, true)
})

test('claude keeps a user prompt that merely quotes a command tag', () => {
  const events = content(parseClaudeRecords([
    { type: 'user', uuid: 'u1', timestamp: iso(1000), message: { role: 'user', content: 'why does <local-command-stdout> show up in my transcript?' } },
    { type: 'assistant', uuid: 'a1', timestamp: iso(1100), message: { content: [{ type: 'text', text: 'answer' }] } },
  ]))
  assert.deepEqual(events.map(e => [e.type, e.text]), [['user', 'why does <local-command-stdout> show up in my transcript?'], ['assistant', 'answer']])
})

test('claude drops the synthetic no-response placeholder left by resume', () => {
  const events = content(parseClaudeRecords([
    { type: 'user', uuid: 'u1', timestamp: iso(1000), message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'a1', timestamp: iso(1100), message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } },
    { type: 'user', uuid: 'u2', timestamp: iso(1200), message: { role: 'user', content: 'continue' } },
    { type: 'assistant', uuid: 'a2', timestamp: iso(1300), message: { model: 'claude', content: [{ type: 'text', text: 'ok' }] } },
  ]))
  assert.deepEqual(events.filter(e => e.type === 'assistant').map(e => e.text), ['ok'])
})

test('claude keeps the compact boundary and drops the summary it writes for the model', () => {
  const events = parseClaudeRecords([
    { type: 'assistant', uuid: 'a1', timestamp: iso(1000), message: { content: [{ type: 'text', text: 'before' }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'b1', timestamp: iso(1100), compactMetadata: { trigger: 'auto', preTokens: 490839, postTokens: 21258 } },
    { type: 'user', uuid: 's1', isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: iso(1200), message: { content: 'This session is being continued from a previous conversation'.repeat(400) } },
    { type: 'user', uuid: 'u1', timestamp: iso(1300), message: { content: [{ type: 'text', text: 'after' }] } },
  ])
  assert.deepEqual(content(events).map(e => [e.type, e.id, e.text]), [['assistant', 'a1', 'before'], ['turn', 'b1', undefined], ['user', 'u1', 'after']])
})

test('claude occupancy drops to the compaction boundary until the next reply', () => {
  const usage = { input_tokens: 1, cache_read_input_tokens: 412564, cache_creation_input_tokens: 910, output_tokens: 12285 }
  const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'b1', timestamp: iso(1100), compactMetadata: { trigger: 'manual', preTokens: 425906, postTokens: 21402 } }
  const before = { type: 'assistant', uuid: 'a1', timestamp: iso(1000), message: { content: [{ type: 'text', text: 'before' }], usage } }
  assert.equal(claudeUsageOf([before], 1_000_000).contextTokens, 425_760)
  assert.equal(claudeUsageOf([before, boundary], 1_000_000).contextTokens, 21_402)
  const resumed = { type: 'assistant', uuid: 'a2', timestamp: iso(1200), message: { content: [{ type: 'text', text: 'after' }], usage: { ...usage, cache_read_input_tokens: 8968, cache_creation_input_tokens: 17_333, output_tokens: 1500 } } }
  assert.equal(claudeUsageOf([before, boundary, resumed], 1_000_000).contextTokens, 27_802)
  const bare = { ...boundary, compactMetadata: { trigger: 'manual', preTokens: 425_906 } }
  assert.equal(claudeUsageOf([before, bare], 1_000_000).contextTokens, 425_760)
})

test('claude images echo on the live user event and count in history', () => {
  const emitted = []
  const live = new ClaudeLive({ emit: e => emitted.push(e), setSession: () => {}, finish: () => {} }, { turnKey: 'k' })
  const images = [{ id: 'a.png', mediaType: 'image/png' }, { id: 'b.jpg', mediaType: 'image/jpeg' }]
  live.start('look', images)
  assert.deepEqual(emitted[0], { id: 'k:user', type: 'user', ts: emitted[0].ts, text: 'look', images })
  live.start('plain')
  assert.equal('images' in emitted[1], false)
  live.steer('more', images)
  live.steer('again')
  assert.deepEqual(emitted.slice(2).map(e => e.id), ['k:steer:1:user', 'k:steer:2:user'])
  assert.deepEqual(emitted[2].images, images)
  assert.equal('images' in emitted[3], false)
  const events = parseClaudeRecords([
    { type: 'user', uuid: 'u1', timestamp: iso(1000), message: { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64' } }, { type: 'image', source: { type: 'base64' } }] } },
    { type: 'user', uuid: 'u2', timestamp: iso(2000), message: { role: 'user', content: [{ type: 'image', source: { type: 'base64' } }] } },
    { type: 'user', uuid: 'u3', isMeta: true, turnCompanion: true, timestamp: iso(2100), message: { role: 'user', content: [{ type: 'text', text: '[Image: source: /tmp/1.png]' }] } },
  ])
  assert.deepEqual(content(events).map(e => ({ text: e.text, imageCount: e.imageCount })), [{ text: 'look', imageCount: 2 }, { text: '', imageCount: 1 }])
  const summary = summarizeClaude({ path: '/p', id: 's', head: [{ type: 'user', uuid: 'm', isMeta: true, timestamp: iso(1), message: { content: '<local-command-caveat>x</local-command-caveat>' } }, { type: 'user', uuid: 'h', timestamp: iso(2), message: { content: 'real prompt' } }], tail: [], size: 1, mtimeMs: 3 })
  assert.equal(summary.title, 'real prompt')
  assert.equal(summary.messageCount, 1)
})

test('user prompt images are stored as attachments for display', () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-agents-format-'))
  process.env.DSH_HOME = home
  try {
    const png = solidPng(1, 1, [255, 0, 0])
    const data = png.toString('base64')
    const events = content(parseClaudeRecords([
      { type: 'user', uuid: 'u1', timestamp: iso(1000), message: { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] } },
      { type: 'user', uuid: 'u2', timestamp: iso(2000), message: { role: 'user', content: [{ type: 'text', text: 'mix' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }, { type: 'image', source: { type: 'base64' } }] } },
    ]))
    assert.equal(events[0].images.length, 1)
    assert.equal(events[0].images[0].mediaType, 'image/png')
    assert.equal('imageCount' in events[0], false)
    assert.deepEqual(readUpload(events[0].images[0].id).bytes, png)
    assert.equal(events[1].images.length, 1)
    assert.equal(events[1].imageCount, 1)
    const file = join(home, 'in.png')
    writeFileSync(file, png)
    const codex = codexItemToEvent({ type: 'userMessage', id: 'c', content: [{ type: 'text', text: 'hi' }, { type: 'localImage', path: file }] }, 1, true)
    assert.equal(codex.images.length, 1)
    assert.equal('imageCount' in codex, false)
    assert.deepEqual(readUpload(codex.images[0].id).bytes, png)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('codex tool outputs and user messages extract audio and video media', () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-agents-format-media-'))
  process.env.DSH_HOME = home
  try {
    const wav = Buffer.from('RIFFwav')
    const dataUrl = `data:audio/wav;base64,${wav.toString('base64')}`
    const output = codexItemToEvent({
      type: 'functionCallOutput',
      id: 'f1',
      name: 'exec',
      output: [
        { type: 'input_text', text: 'Script completed' },
        { type: 'input_audio', audio_url: dataUrl },
      ],
    }, 1, true)
    assert.equal(output.output, 'Script completed')
    assert.equal(output.media.length, 1)
    assert.equal(output.media[0].mediaType, 'audio/wav')
    assert.deepEqual(readUpload(output.media[0].id).bytes, wav)
    const again = codexItemToEvent({
      type: 'functionCallOutput',
      id: 'f1b',
      name: 'exec',
      output: [
        { type: 'input_text', text: 'Script completed' },
        { type: 'input_audio', audio_url: dataUrl },
      ],
    }, 1, true)
    assert.equal(again.media[0].id, output.media[0].id)

    const riff = Buffer.alloc(44)
    riff.write('RIFF', 0)
    riff.writeUInt32LE(36, 4)
    riff.write('WAVE', 8)
    riff.write('data', 36)
    riff.writeUInt32LE(0, 40)
    const riffBase64 = riff.toString('base64')
    const commandAudio = codexItemToEvent({
      type: 'commandExecution',
      id: 'c1',
      command: 'ffmpeg -i in.wav out.wav && openssl base64 -A -in out.wav',
      status: 'completed',
      aggregatedOutput: riffBase64,
    }, 1, true)
    assert.equal(commandAudio.output, '')
    assert.equal(commandAudio.media.length, 1)
    assert.equal(commandAudio.media[0].mediaType, 'audio/wav')
    assert.deepEqual(readUpload(commandAudio.media[0].id).bytes, riff)
    const truncatedAudio = codexItemToEvent({
      type: 'commandExecution',
      id: 'c2',
      command: 'openssl base64 -A -in out.wav',
      status: 'completed',
      aggregatedOutput: `${riffBase64.slice(0, 24)}\n... command output truncated for persistence ...\n${riffBase64.slice(-24)}`,
    }, 2, true)
    assert.equal(truncatedAudio.output, '')
    assert.equal(truncatedAudio.media[0].mediaType, 'audio/wav')
    const textBase64 = Buffer.from('plain output').toString('base64')
    const plainBase64 = codexItemToEvent({
      type: 'commandExecution',
      id: 'c3',
      command: 'base64 file',
      status: 'completed',
      aggregatedOutput: textBase64,
    }, 3, true)
    assert.equal(plainBase64.output, textBase64)
    assert.equal(plainBase64.media, undefined)

    const png = solidPng(1, 1, [0, 255, 0])
    const dynamic = codexItemToEvent({
      type: 'dynamicToolCall',
      id: 'd1',
      tool: 'preview',
      contentItems: [
        { type: 'inputText', text: 'ready' },
        { type: 'inputImage', imageUrl: `data:image/png;base64,${png.toString('base64')}` },
        { type: 'inputAudio', audioUrl: dataUrl },
      ],
    }, 2, true)
    assert.equal(dynamic.output, 'ready')
    assert.equal(dynamic.images.length, 1)
    assert.equal(dynamic.media.length, 1)
    assert.deepEqual(readUpload(dynamic.images[0].id).bytes, png)

    const mcp = codexItemToEvent({
      type: 'mcpToolCall',
      id: 'm1',
      server: 'sound',
      tool: 'render',
      result: { content: [{ type: 'text', text: 'done' }, { type: 'audio', data: wav.toString('base64'), mimeType: 'audio/wav' }] },
    }, 3, true)
    assert.equal(mcp.output, 'done')
    assert.equal(mcp.media.length, 1)

    const file = join(home, 'listen.wav')
    writeFileSync(file, wav)
    const user = codexItemToEvent({
      type: 'userMessage',
      id: 'u1',
      content: [{ type: 'text', text: 'listen' }, { type: 'localAudio', path: file }, { type: 'audio', audio_url: dataUrl }],
    }, 4, true)
    assert.equal(user.media.length, 2)
    assert.equal(user.mediaCount, undefined)
    assert.deepEqual(readUpload(user.media[0].id).bytes, wav)
    const missing = codexItemToEvent({
      type: 'userMessage',
      id: 'u2',
      content: [{ type: 'localAudio', path: join(home, 'missing.wav') }],
    }, 5, true)
    assert.equal(missing.mediaCount, 1)
    assert.equal(missing.media, undefined)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('claude audio and video blocks are stored for playback', () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-agents-format-claude-media-'))
  process.env.DSH_HOME = home
  try {
    const wav = Buffer.from('RIFFwav')
    const data = wav.toString('base64')
    const events = content(parseClaudeRecords([
      { type: 'user', uuid: 'u1', timestamp: iso(1000), message: { role: 'user', content: [{ type: 'text', text: 'listen' }, { type: 'audio', source: { type: 'base64', media_type: 'audio/wav', data } }] } },
      { type: 'assistant', uuid: 'a1', timestamp: iso(1100), message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } },
      { type: 'user', uuid: 'u2', timestamp: iso(1200), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'video', source: { type: 'base64', media_type: 'video/mp4', data: Buffer.from('mp4').toString('base64') } }] }] } },
      { type: 'assistant', uuid: 'a2', timestamp: iso(1300), message: { content: [{ type: 'text', text: 'ok' }] } },
    ]))
    const user = events.find(event => event.id === 'u1')
    assert.equal(user.media.length, 1)
    assert.equal(user.media[0].mediaType, 'audio/wav')
    assert.deepEqual(readUpload(user.media[0].id).bytes, wav)
    const tool = events.find(event => event.id === 't1')
    assert.equal(tool.media.length, 1)
    assert.equal(tool.media[0].mediaType, 'video/mp4')
    assert.equal(tool.output, '[video]')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('claude hook attachments surface notices and injected context once', () => {
  const events = content(parseClaudeRecords([
    { type: 'attachment', uuid: 'raw', timestamp: iso(900), attachment: { type: 'hook_success', hookName: 'UserPromptSubmit', hookEvent: 'UserPromptSubmit', content: '{}' } },
    { type: 'attachment', uuid: 'n1', timestamp: iso(1000), attachment: { type: 'hook_system_message', hookName: 'SessionStart:startup', hookEvent: 'SessionStart', content: '\x1b[38;2;0;116;217mHindsight\x1b[0m is tracking\n  ↳ memory bank "x"' } },
    { type: 'attachment', uuid: 'c1', timestamp: iso(1100), attachment: { type: 'hook_additional_context', hookName: 'SessionStart:startup', hookEvent: 'SessionStart', content: ['<hindsight_pages>', 'memory', '</hindsight_pages>'] } },
    { type: 'user', uuid: 'u1', timestamp: iso(1200), message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'a1', timestamp: iso(1300), message: { content: [{ type: 'text', text: 'ok' }] } },
  ]))
  assert.deepEqual(events.map(event => [event.type, event.text]), [
    ['notice', 'Hindsight is tracking\n  ↳ memory bank "x"'],
    ['context', '<hindsight_pages>\nmemory\n</hindsight_pages>'],
    ['user', 'hi'],
    ['assistant', 'ok'],
  ])
  assert.equal(events[0].hookName, 'SessionStart:startup')
  assert.equal(events[0].hookEvent, 'SessionStart')
  assert.deepEqual(content(parseClaudeRecords([
    { type: 'attachment', uuid: 'side', isSidechain: true, timestamp: iso(1), attachment: { type: 'hook_system_message', content: 'side' } },
    { type: 'attachment', uuid: 'blank', timestamp: iso(2), attachment: { type: 'hook_system_message', content: '\x1b[0m  \n' } },
    { type: 'attachment', uuid: 'empty', timestamp: iso(3), attachment: { type: 'hook_additional_context', content: [] } },
    { type: 'attachment', uuid: 'none', timestamp: iso(4), attachment: null },
  ])), [])
  const side = parseClaudeRecords([
    { type: 'attachment', uuid: 'side', isSidechain: true, timestamp: iso(1), attachment: { type: 'hook_additional_context', content: 'ctx' } },
  ], { includeSidechain: true })
  assert.equal(side[0].type, 'context')
  assert.equal(side[0].id, 'side')
})

test('claude live hook responses emit notice and context and skip non-JSON output', () => {
  const emitted = []
  const live = new ClaudeLive({ emit: e => emitted.push(e), setSession: () => {}, finish: () => {} }, { turnKey: 'k' })
  live.onFrame({ type: 'system', subtype: 'hook_started', hook_id: 'h1', hook_name: 'UserPromptSubmit', hook_event: 'UserPromptSubmit', uuid: 's1' })
  live.onFrame({
    type: 'system', subtype: 'hook_response', hook_id: 'h1', hook_name: 'UserPromptSubmit', hook_event: 'UserPromptSubmit',
    stdout: JSON.stringify({
      systemMessage: '\x1b[38;2;0;116;217mHindsight\x1b[0m · goal: recall',
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '<hindsight_pages>\nmemory\n</hindsight_pages>' },
    }),
  })
  live.onFrame({ type: 'system', subtype: 'hook_response', hook_id: 'h2', hook_name: 'Other', stdout: 'not json' })
  live.onFrame({ type: 'system', subtype: 'hook_response', hook_id: 'h3', output: JSON.stringify({ systemMessage: 'fallback' }) })
  live.onFrame({ type: 'system', subtype: 'hook_response', hook_id: 'h4', stdout: JSON.stringify({ systemMessage: ' ', hookSpecificOutput: { additionalContext: [] } }) })
  assert.deepEqual(emitted.map(event => [event.type, event.id, event.text, event.hookName, event.hookEvent]), [
    ['notice', 'k:hook:h1:notice', 'Hindsight · goal: recall', 'UserPromptSubmit', 'UserPromptSubmit'],
    ['context', 'k:hook:h1:context', '<hindsight_pages>\nmemory\n</hindsight_pages>', 'UserPromptSubmit', 'UserPromptSubmit'],
    ['notice', 'k:hook:h3:notice', 'fallback', undefined, undefined],
  ])
  assert.equal(emitted[0].ts, emitted[1].ts)
})

test('codex user message counts image and localImage content', () => {
  assert.deepEqual(codexItemToEvent({ type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'hi' }, { type: 'localImage', path: '/a.png' }, { type: 'image', url: 'x' }] }, 1, true), { id: 'u', type: 'user', ts: 1, text: 'hi', imageCount: 2 })
  assert.equal(codexItemToEvent({ type: 'userMessage', id: 'u', content: [] }, 1, true), undefined)
})

test('claude summary prefers custom title over ai title and first prompt', () => {
  const head = [
    { type: 'user', uuid: 'u1', timestamp: iso(1000), cwd: '/p', gitBranch: 'main', message: { content: 'first prompt' } },
    { type: 'ai-title', aiTitle: 'generated' },
  ]
  const tail = [{ type: 'custom-title', customTitle: 'renamed' }, { type: 'assistant', timestamp: iso(5000), message: { model: 'm', content: [] } }]
  const summary = summarizeClaude({ path: '/p/x.jsonl', id: 'x', head, tail, size: 10, mtimeMs: 6000 })
  assert.equal(summary.title, 'renamed')
  assert.equal(summary.cwd, '/p')
  assert.equal(summary.gitBranch, 'main')
  assert.equal(summary.model, 'm')
  assert.equal(summary.updatedAt, 6000)
  assert.equal(summarizeClaude({ path: '/p/x.jsonl', id: 'x', head, tail: [], size: 10, mtimeMs: 6000 }).title, 'generated')
  assert.equal(summarizeClaude({ path: '/p/x.jsonl', id: 'x', head: [head[0]], tail: [], size: 10, mtimeMs: 6000 }).title, 'first prompt')
})

test('claude disk records and mutation tool inputs carry their content size', () => {
  assert.equal(mutationContentBytes('Write', { file_path: '/p/a', content: 'hello' }), 5)
  assert.equal(mutationContentBytes('Edit', { file_path: '/p/a', old_string: 'a', new_string: 'bc' }), 3)
  assert.equal(mutationContentBytes('MultiEdit', { file_path: '/p/a', edits: [{ old_string: 'ab', new_string: 'c' }, { old_string: 'd', new_string: 'ef' }] }), 6)
  assert.equal(mutationContentBytes('NotebookEdit', { notebook_path: '/p/a', new_source: 'xyz' }), 3)
  assert.equal(mutationContentBytes('Write', { file_path: '/p/a', content: '' }), 0)
  assert.equal(mutationContentBytes('Write', { file_path: '/p/a' }), undefined)
  assert.equal(mutationContentBytes('Bash', { command: 'echo hi', content: 'not a write' }), undefined)

  const events = content(parseClaudeRecords([
    { type: 'user', uuid: 'u1', timestamp: iso(1000), message: { role: 'user', content: 'go' } },
    { type: 'assistant', uuid: 'a1', timestamp: iso(1100), message: { content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: '/p/a', content: 'hello' } }] } },
    { type: 'assistant', uuid: 'a2', timestamp: iso(1200), message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/p/a', old_string: 'a', new_string: 'bc' } }] } },
    { type: 'user', uuid: 'u2', timestamp: iso(1300), message: { content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'ok' }] } },
  ]))
  assert.equal(events.find(event => event.id === 'w1').contentBytes, 5)
  assert.equal(events.find(event => event.id === 'w1').status, 'done')
  assert.equal(events.find(event => event.id === 'e1').contentBytes, 3)
})

test('claude live stream reports growing file content size while tool input arrives', () => {
  const seen = []
  const sink = { emit: event => seen.push(event), setSession: () => {}, finish: () => {} }
  const live = new ClaudeLive(sink, { turnKey: 'k' })
  live.start('write')
  const input = { file_path: '/p/a.ts', content: 'line 1\n"q" \u0001你😀\n' }
  const raw = JSON.stringify(input)
  live.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg1' } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_w', name: 'Write', input: {} } } })
  for (let at = 0; at < raw.length; at += 3) {
    live.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: raw.slice(at, at + 3) } } })
  }
  const partialEvents = seen.filter(event => event.type === 'tool' && event.id === 'toolu_w')
  assert.equal(partialEvents[0].contentBytes, undefined)
  const sized = partialEvents.filter(event => typeof event.contentBytes === 'number')
  assert.ok(sized.length > 1)
  assert.ok(sized[0].contentBytes < input.content.length)
  assert.equal(sized.at(-1).contentBytes, input.content.length)
  assert.equal(sized.at(-1).input.file_path, '/p/a.ts')
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
  const final = seen.at(-1)
  assert.deepEqual(final.input, input)
  assert.equal(final.contentBytes, input.content.length)
  assert.equal('inputText' in final && final.inputText !== undefined, false)

  const bash = []
  const bashLive = new ClaudeLive({ emit: event => bash.push(event), setSession: () => {}, finish: () => {} }, { turnKey: 'b' })
  bashLive.start('run')
  bashLive.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg2' } } })
  bashLive.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_b', name: 'Bash', input: {} } } })
  bashLive.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi"}' } } })
  bashLive.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
  assert.ok(bash.filter(event => event.type === 'tool').every(event => event.contentBytes === undefined))
})

test('claude live stream keeps one id per block and merges results', () => {
  const emitted = new Map()
  const sink = { emit: e => emitted.set(e.id, { ...emitted.get(e.id), ...e }), setSession: () => {}, finish: () => {} }
  const live = new ClaudeLive(sink, { turnKey: 'k' })
  live.start('hello')
  live.onFrame({ type: 'system', subtype: 'init', session_id: 's', model: 'm', cwd: '/p', claude_code_version: 'v', permissionMode: 'default' })
  live.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg1' } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'he' } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'llo' } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
  live.onFrame({ type: 'assistant', uuid: 'a1', message: { id: 'msg1', content: [{ type: 'text', text: 'hello' }] } })
  live.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg2' } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool1', name: 'Bash', input: {} } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
  live.onFrame({ type: 'assistant', uuid: 'a2', message: { id: 'msg2', content: [{ type: 'tool_use', id: 'tool1', name: 'Bash', input: { command: 'ls' } }] } })
  live.onFrame({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool1', content: 'file', is_error: false }] } })
  live.onFrame({ type: 'result', subtype: 'success', is_error: false, result: 'hello', usage: {} })
  const items = [...emitted.values()]
  assert.equal(items.filter(e => e.type === 'assistant').length, 1)
  assert.equal(items.find(e => e.type === 'assistant').text, 'hello')
  assert.equal(items.find(e => e.type === 'assistant').done, true)
  const tool = emitted.get('tool1')
  assert.deepEqual(tool.input, { command: 'ls' })
  assert.equal(tool.output, 'file')
  assert.equal(tool.status, 'done')
  assert.equal(live.result.subtype, 'success')
  assert.equal(emitted.get('k:user').text, 'hello')
})

test('claude live stream surfaces automatic compaction while it runs and lands the checkpoint', () => {
  const emitted = new Map()
  const sink = { emit: e => emitted.set(e.id, { ...emitted.get(e.id), ...e }), setSession: () => {}, finish: () => {} }
  const live = new ClaudeLive(sink, { turnKey: 'k' })
  live.start('hello')
  live.onFrame({ type: 'system', subtype: 'status', session_id: 's', status: 'compacting', uuid: 'st1' })
  assert.deepEqual(emitted.get('k:compact:1'), { id: 'k:compact:1', type: 'compaction', ts: emitted.get('k:compact:1').ts, status: 'running' })
  live.onFrame({ type: 'system', subtype: 'status', session_id: 's', status: 'compacting', uuid: 'st2' })
  assert.equal([...emitted.values()].filter(e => e.type === 'compaction').length, 1)
  live.onFrame({ type: 'system', subtype: 'compact_boundary', session_id: 's', uuid: 'b1', compact_metadata: { trigger: 'auto' } })
  assert.equal(emitted.get('k:compact:1').status, 'done')
  assert.deepEqual(emitted.get('b1'), { id: 'b1', type: 'turn', ts: emitted.get('b1').ts, phase: 'end', reason: 'compact' })
  live.onFrame({ type: 'system', subtype: 'status', session_id: 's', status: null, compact_result: 'success' })
  live.onFrame({ type: 'system', subtype: 'status', session_id: 's', status: 'compacting', uuid: 'st3' })
  assert.ok(emitted.get('k:compact:2'))
  live.onFrame({ type: 'system', subtype: 'status', session_id: 's', uuid: 'st4', status: null, compact_result: 'failed', compact_error: 'context too large' })
  assert.equal(emitted.get('k:compact:2').status, 'error')
  assert.equal(emitted.get('k:compact:2').error, 'context too large')
  live.onFrame({ type: 'system', subtype: 'status', session_id: 's', status: 'compacting', uuid: 'st5' })
  live.settle()
  assert.equal(emitted.get('k:compact:3').status, 'done')
})

test('claude live stream ignores manual compact boundaries', () => {
  const seen = []
  const sink = { emit: e => seen.push(e), setSession: () => {}, finish: () => {} }
  const live = new ClaudeLive(sink, { turnKey: 'k' })
  live.start('/compact')
  live.onFrame({ type: 'system', subtype: 'compact_boundary', session_id: 's', uuid: 'b1', compact_metadata: { trigger: 'manual' } })
  assert.equal(seen.some(e => e.type === 'turn' && e.reason === 'compact'), false)
})

test('claude thinking streams live under one id and finalizes done', () => {
  const seen = []
  const sink = { emit: e => seen.push(e), setSession: () => {}, finish: () => {} }
  const live = new ClaudeLive(sink, { turnKey: 'k' })
  live.onFrame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg1' } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } } })
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: ', yes' } } })
  const mid = seen.filter(e => e.type === 'thinking')
  assert.equal(mid.length, 3)
  assert.deepEqual(mid.map(e => e.text), ['', 'hmm', 'hmm, yes'])
  assert.ok(mid.every(e => e.done === false))
  assert.equal(new Set(mid.map(e => e.id)).size, 1)
  live.onFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
  live.onFrame({ type: 'assistant', uuid: 'a1', message: { id: 'msg1', content: [{ type: 'thinking', thinking: 'hmm, yes' }] } })
  const last = seen[seen.length - 1]
  assert.equal(last.id, mid[0].id)
  assert.equal(last.text, 'hmm, yes')
  assert.equal(last.done, true)
})

test('codex items map to the normalized model', () => {
  assert.deepEqual(codexItemToEvent({ type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'hi' }] }, 1, true), { id: 'u', type: 'user', ts: 1, text: 'hi' })
  assert.equal(codexItemToEvent({ type: 'userMessage', id: 'u', clientId: 'turn1:user', content: [{ type: 'text', text: 'hi' }] }, 1, true).id, 'turn1:user')
  assert.equal(codexItemToEvent({ type: 'agentMessage', id: 'a', text: 'yo', phase: null }, 1, false).done, false)
  assert.deepEqual(codexItemToEvent({ type: 'agentMessage', id: 'call_q', text: 'allow?\n- yes\n- no', delivery: 'async', phase: 'final_answer', questions: [{ title: 'allow?', options: ['yes', 'no'] }] }, 2, true), {
    id: 'call_q', type: 'question', ts: 2, async: true,
    questions: [{ key: 'call_q:0', question: 'allow?', multiSelect: false, options: [{ label: 'yes' }, { label: 'no' }] }],
    status: 'running',
  })
  assert.deepEqual(codexItemToEvent({ type: 'agentMessage', id: 'call_free', delivery: 'async', questions: [{ title: 'why?' }] }, 3, true).questions[0].options, [])
  assert.equal(codexItemToEvent({ type: 'agentMessage', id: 'a2', text: 'plain', delivery: 'async' }, 1, true).type, 'assistant')
  assert.equal(codexItemToEvent({ type: 'reasoning', id: 'r', summary: ['s'], content: ['c'] }, 1, true).text, 's\n\nc')
  const cmd = codexItemToEvent({ type: 'commandExecution', id: 'c', command: 'ls', cwd: '/p', status: 'completed', aggregatedOutput: 'x', exitCode: 0, durationMs: 5 }, 1, true)
  assert.equal(cmd.name, 'Bash')
  assert.equal(cmd.status, 'done')
  assert.equal(cmd.exitCode, 0)
  const running = codexItemToEvent({ type: 'commandExecution', id: 'c', command: 'ls', status: 'inProgress' }, 1, false)
  assert.equal(running.status, 'running')
  const edit = codexItemToEvent({ type: 'fileChange', id: 'f', changes: [{ path: '/p/a', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b\n' }], status: 'completed' }, 1, true)
  assert.equal(edit.name, 'Edit')
  assert.equal(edit.contentBytes, 2)
  const added = codexItemToEvent({ type: 'fileChange', id: 'g', changes: [{ path: '/p/b', kind: { type: 'add' }, diff: '+hello\n+world' }], status: 'inProgress' }, 1, false)
  assert.equal(added.status, 'running')
  assert.equal(added.contentBytes, 10)
  assert.deepEqual(edit.structured.changes[0], { path: '/p/a', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b\n' })
  assert.equal(edit.output, 'update /p/a')
  const mcp = codexItemToEvent({ type: 'mcpToolCall', id: 'm', server: 's', tool: 't', status: 'failed', arguments: { a: 1 }, result: null, error: { message: 'bad' } }, 1, true)
  assert.equal(mcp.name, 's/t')
  assert.equal(mcp.status, 'error')
  assert.equal(mcp.output, 'bad')
  assert.deepEqual(codexItemToEvent({ type: 'hookPrompt', id: 'h', fragments: [{ hookRunId: 'r', text: '<hindsight_pages>\nmemory\n</hindsight_pages>' }, { hookRunId: 'r', text: '  ' }] }, 1, true), {
    id: 'h', type: 'context', ts: 1, text: '<hindsight_pages>\nmemory\n</hindsight_pages>',
  })
  assert.equal(codexItemToEvent({ type: 'hookPrompt', id: 'h0', fragments: [{ text: '' }] }, 1, true), undefined)
  assert.equal(codexItemToEvent({ type: 'sleep', id: 'x' }, 1, true), undefined)
  assert.deepEqual(codexItemToEvent({ type: 'contextCompaction', id: 'c' }, 1, false), { id: 'c:compaction', type: 'compaction', ts: 1, status: 'running' })
  assert.deepEqual(codexItemToEvent({ type: 'contextCompaction', id: 'c' }, 1, true), { id: 'c', type: 'turn', ts: 1, phase: 'end', reason: 'compact' })
  assert.equal(codexItemToEvent({ type: 'futureThing', id: 'x' }, 1, true).name, 'futureThing')
})

test('codex thread summary uses name then preview and seconds timestamps', () => {
  const thread = { id: 't', name: '', preview: 'first\nsecond', cwd: '/p', createdAt: 10, updatedAt: 20, model: 'm', gitInfo: { branch: 'b' }, status: { type: 'active', activeFlags: ['waitingOnApproval'] }, historyMode: 'legacy', source: 'cli', path: '/x' }
  const summary = codexThreadSummary(thread)
  assert.equal(summary.title, 'first')
  assert.equal(summary.createdAt, 10_000)
  assert.equal(summary.updatedAt, 20_000)
  assert.deepEqual(summary.live, { status: 'active', flags: ['waitingOnApproval'] })
  assert.equal(codexThreadSummary({ ...thread, name: 'named' }).title, 'named')
})

test('background tasks and subagents are reconstructed from launch calls and queued notifications', () => {
  const xml = '<task-notification>\n<task-id>taskbg</task-id>\n<tool-use-id>toolu_bg</tool-use-id>\n<output-file>/tmp/x.output</output-file>\n<status>completed</status>\n<summary>Background command "probe" completed (exit code 0)</summary>\n</task-notification>'
  const agentXml = '<task-notification>\n<task-id>taskag</task-id>\n<tool-use-id>toolu_ag</tool-use-id>\n<status>completed</status>\n<summary>Agent "count" finished</summary>\n<result>3 files</result>\n<usage>\n<subagent_tokens>1500</subagent_tokens>\n<tool_uses>4</tool_uses>\n<duration_ms>900</duration_ms>\n</usage>\n</task-notification>'
  const records = [
    { type: 'assistant', uuid: 'a1', timestamp: iso(1000), message: { content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Bash', input: { command: 'sleep 1', description: 'probe', run_in_background: true } }] } },
    { type: 'user', uuid: 'u1', timestamp: iso(1100), message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: 'started' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: iso(1200), message: { content: [{ type: 'tool_use', id: 'toolu_ag', name: 'Agent', input: { description: 'count', subagent_type: 'Explore', run_in_background: true } }] } },
    { type: 'user', uuid: 'u2', timestamp: iso(1300), message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_ag', content: 'launched' }] } },
    { type: 'assistant', uuid: 'a3', timestamp: iso(1400), message: { content: [{ type: 'tool_use', id: 'toolu_fg', name: 'Agent', input: { description: 'foreground', subagent_type: 'Plan' } }] } },
    { type: 'user', uuid: 'u3', timestamp: iso(1500), message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_fg', content: 'plan ready' }] } },
    { type: 'queue-operation', operation: 'enqueue', timestamp: iso(2000), content: xml },
    { type: 'queue-operation', operation: 'remove', timestamp: iso(2100), content: xml },
    { type: 'queue-operation', operation: 'enqueue', timestamp: iso(2200), content: agentXml },
  ]
  const tasks = tasksFromRecords(records)
  const bg = tasks.find(t => t.toolUseId === 'toolu_bg')
  assert.equal(bg.status, 'completed')
  assert.equal(bg.kind, 'bash')
  assert.equal(bg.label, 'probe')
  assert.equal(bg.outputFile, '/tmp/x.output')
  assert.match(bg.detail, /exit code 0/)
  const ag = tasks.find(t => t.toolUseId === 'toolu_ag')
  assert.equal(ag.status, 'completed')
  assert.equal(ag.result, '3 files')
  assert.equal(ag.tokens, 1500)
  assert.equal(ag.toolUses, 4)
  const fg = tasks.find(t => t.toolUseId === 'toolu_fg')
  assert.equal(fg.status, 'completed')
  assert.equal(fg.background, false)
  assert.equal(fg.result, 'plan ready')
  assert.equal(taskNotificationOf('no xml here'), undefined)
  assert.equal(normalizeTaskStatus('stopped'), 'killed')
  assert.equal(normalizeTaskStatus('completed'), 'completed')
  const live = [{ id: 'toolu_bg', toolUseId: 'toolu_bg', kind: 'bash', label: 'probe', status: 'running', tokens: 0, toolUses: 1, durationMs: 300, startedAt: 1000 }]
  const merged = mergeTasks(tasks, live)
  const mergedBg = merged.find(t => t.toolUseId === 'toolu_bg')
  assert.equal(mergedBg.status, 'completed')
  assert.equal(mergedBg.toolUses, 1)
  assert.equal(mergedBg.detail, bg.detail)
  assert.equal(merged.length, tasks.length)
  assert.equal(mergeTasks([], live).length, 1)
})

test('transcript hides the CLI task-notification user feed', () => {
  const events = parseClaudeRecords([
    { type: 'user', uuid: 'u1', timestamp: iso(1000), message: { role: 'user', content: '<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>' } },
    { type: 'user', uuid: 'u2', timestamp: iso(2000), message: { role: 'user', content: 'hello' } },
  ])
  assert.deepEqual(content(events).map(e => e.text), ['hello'])
})

test('codex items order by recorded start time, not listing order', () => {
  const items = [
    { type: 'agentMessage', id: 'a', text: 'done', startedAtMs: 3000 },
    { type: 'commandExecution', id: 'c2', command: 'b', startedAtMs: 2200, completedAtMs: 4000 },
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'go' }], startedAtMs: 1000 },
    { type: 'commandExecution', id: 'c1', command: 'a', startedAtMs: 2000, completedAtMs: 2500 },
  ]
  assert.deepEqual(orderCodexItems(items, 0).map(item => item.id), ['u', 'c1', 'c2', 'a'])
})

test('a command listed after the reply it started before folds into the process run before it', () => {
  const items = [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'fix it' }], startedAtMs: 1000 },
    { type: 'commandExecution', id: 'c1', command: 'a', startedAtMs: 2000, completedAtMs: 2500 },
    { type: 'agentMessage', id: 'a', text: 'done', startedAtMs: 3000 },
    { type: 'commandExecution', id: 'c2', command: 'b', startedAtMs: 2200, completedAtMs: 4000 },
  ]
  const events = orderCodexItems(items, 0).map(item => codexItemToEvent(item, codexItemStamp(item, 0), true))
  const { turns } = buildTranscript(events, { policy: presentationPolicyFor('detailed') })
  assert.equal(turns.length, 1)
  assert.deepEqual(turns[0].entries.map(entry => entry.kind), ['input', 'process', 'reply'])
  assert.deepEqual(turns[0].entries[1].events.map(event => event.id), ['c1', 'c2'])
})

test('a codex turn becomes boundary markers plus ordered items with duration and status', () => {
  const events = codexTurnToEvents({
    id: 'turn-a',
    status: 'completed',
    startedAt: 10,
    completedAt: 14,
    durationMs: 4000,
    items: [
      { type: 'agentMessage', id: 'a', text: 'done', startedAtMs: 13000 },
      { type: 'commandExecution', id: 'c1', command: 'a', startedAtMs: 11000, completedAtMs: 12500, status: 'completed' },
      { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'go' }], startedAtMs: 10500 },
    ],
  }, 0)
  assert.equal(events[0].type, 'turn-start')
  assert.equal(events[0].turnId, 'turn-a')
  assert.equal(events[0].startedAt, 10000)
  assert.deepEqual(events.slice(1, -1).map(event => event.id), ['u', 'c1', 'a'])
  const last = events.at(-1)
  assert.equal(last.type, 'turn-end')
  assert.equal(last.endedAt, 14000)
  assert.equal(last.status, 'completed')

  const failed = codexTurnToEvents({ id: 'turn-b', status: 'failed', startedAt: 20, completedAt: 25, error: { message: 'boom' }, items: [] }, 0)
  assert.equal(failed.at(-1).status, 'failed')
  assert.equal(failed.at(-1).error, 'boom')
  const interrupted = codexTurnToEvents({ id: 'turn-c', status: 'interrupted', startedAt: 30, items: [] }, 0)
  assert.equal(interrupted.at(-1).status, 'interrupted')
  const running = codexTurnToEvents({ id: 'turn-d', status: 'inProgress', startedAt: 40, items: [] }, 0)
  assert.equal(running.some(event => event.type === 'turn-end'), false)
  assert.equal(running[0].startedAt, 40000)
  const streaming = codexTurnToEvents({ id: 'turn-live', status: 'inProgress', startedAt: 80, items: [
    { type: 'commandExecution', id: 'live-c', command: 'sleep 20', status: 'inProgress', startedAtMs: 81000 },
    { type: 'agentMessage', id: 'live-a1', text: 'partial', startedAtMs: 82000 },
    { type: 'agentMessage', id: 'live-a2', text: 'final', startedAtMs: 83000, completedAtMs: 84000 },
  ] }, 0)
  assert.equal(streaming.some(event => event.type === 'turn-end'), false)
  assert.equal(content(streaming).find(event => event.id === 'live-c').status, 'running')
  assert.equal(content(streaming).find(event => event.id === 'live-a1').done, false)
  assert.equal(content(streaming).find(event => event.id === 'live-a2').done, true)

  const manual = codexTurnToEvents({ id: 'turn-m', status: 'completed', startedAt: 50, completedAt: 60, items: [{ type: 'contextCompaction', id: 'c1', startedAtMs: 51000, completedAtMs: 60000 }] }, 0)
  assert.equal(content(manual).find(event => event.reason === 'compact').manual, true)
  const auto = codexTurnToEvents({ id: 'turn-u', status: 'completed', startedAt: 70, completedAt: 80, items: [
    { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'go' }], startedAtMs: 70000 },
    { type: 'contextCompaction', id: 'c2', startedAtMs: 75000, completedAtMs: 79000 },
  ] }, 0)
  assert.equal(content(auto).find(event => event.reason === 'compact').manual, undefined)
})

test('claude and codex user events keep their source send time', () => {
  const claude = content(parseClaudeRecords([
    { type: 'user', uuid: 'u1', timestamp: iso(1_700_000_000_123), message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'a1', timestamp: iso(1_700_000_002_000), message: { content: [{ type: 'text', text: 'hello' }] } },
  ]))
  assert.equal(claude.find(event => event.type === 'user').ts, 1_700_000_000_123)
  const codex = content(codexTurnToEvents({
    id: 'turn-time',
    status: 'completed',
    startedAt: 1_699_999_990,
    completedAt: 1_700_000_010,
    items: [
      { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'hi' }], startedAtMs: 1_700_000_000_456 },
      { type: 'agentMessage', id: 'a', text: 'hello', startedAtMs: 1_700_000_002_000 },
    ],
  }, 0))
  assert.equal(codex.find(event => event.type === 'user').ts, 1_700_000_000_456)
})

test('claude user prompts open turns and turn_duration closes them', () => {
  const events = parseClaudeRecords([
    { type: 'user', uuid: 'u1', timestamp: iso(1000), message: { role: 'user', content: [{ type: 'text', text: 'first' }] } },
    { type: 'assistant', uuid: 'a1', timestamp: iso(2000), message: { content: [{ type: 'text', text: 'reply one' }] } },
    { type: 'system', subtype: 'turn_duration', uuid: 'd1', timestamp: iso(3000), durationMs: 2000 },
    { type: 'user', uuid: 'u2', timestamp: iso(4000), message: { role: 'user', content: [{ type: 'text', text: 'second' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: iso(5000), message: { content: [{ type: 'text', text: 'reply two' }] } },
  ])
  assert.deepEqual(events.map(event => event.type), [
    'turn-start', 'user', 'assistant', 'turn-end', 'turn-start', 'user', 'assistant', 'turn-end',
  ])
  assert.equal(events[0].turnId, 'u1')
  assert.equal(events[3].endedAt, 3000)
  assert.equal(events[4].turnId, 'u2')
  assert.equal(events[7].endedAt, 5000)
  const { turns } = buildTranscript(events, { policy: presentationPolicyFor('detailed') })
  assert.equal(turns.length, 2)
  assert.equal(turns[0].durationMs, 2000)
  assert.equal(turns[1].startedAt, 4000)
  assert.equal(turns[1].endedAt, 5000)
})

test('claude manual compaction closes the open turn and stands outside it', () => {
  const events = parseClaudeRecords([
    { type: 'user', uuid: 'u1', timestamp: iso(1000), message: { role: 'user', content: [{ type: 'text', text: 'before' }] } },
    { type: 'assistant', uuid: 'a1', timestamp: iso(2000), message: { content: [{ type: 'text', text: 'reply' }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'b1', timestamp: iso(3000), compactMetadata: { trigger: 'manual', preTokens: 1, postTokens: 1 } },
    { type: 'user', uuid: 's1', isCompactSummary: true, timestamp: iso(3100), message: { content: 'recap' } },
    { type: 'user', uuid: 'u2', timestamp: iso(4000), message: { role: 'user', content: [{ type: 'text', text: 'after' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: iso(5000), message: { content: [{ type: 'text', text: 'reply two' }] } },
  ])
  assert.deepEqual(events.map(event => event.type), [
    'turn-start', 'user', 'assistant', 'turn-end', 'turn', 'turn-start', 'user', 'assistant', 'turn-end',
  ])
  assert.equal(events[3].endedAt, 2000)
  assert.equal(events[4].manual, true)
  const { turns } = buildTranscript(events, { policy: presentationPolicyFor('detailed') })
  assert.deepEqual(turns.map(turn => (turn.session === true ? 'compact' : turn.id)), ['u1', 'compact', 'u2'])
})
