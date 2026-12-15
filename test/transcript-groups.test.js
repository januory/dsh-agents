import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildTranscript, processTitle, summarizeGroup, thinkingTitle, toolCategory } from '../src/client/transcript-groups.js'
import { presentationPolicyFor, resolveTranscriptPolicy } from '../src/client/transcript-policy.js'
import { EN, ZH } from '../src/client/locales.js'

const translator = dictionary => (key, params = {}) => {
  const value = dictionary[key]
  assert.notEqual(value, undefined, key)
  return value.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''))
}
const zh = translator(ZH)
const en = translator(EN)

const start = (id, at) => ({ id: `turn:${id}:start`, type: 'turn-start', turnId: id, ts: at, startedAt: at })
const end = (id, at, status = 'completed', error) => ({
  id: `turn:${id}:end`, type: 'turn-end', turnId: id, ts: at, endedAt: at, status, ...(error === undefined ? {} : { error }),
})
const user = (id, ts, text = 'hi') => ({ id, type: 'user', ts, text })
const assistant = (id, ts, text = 'done', done = true) => ({ id, type: 'assistant', ts, text, done })
const thinking = (id, ts, text = 'hmm', done = true) => ({ id, type: 'thinking', ts, text, done })
const tool = (id, ts, name, input = {}, status = 'done') => ({ id, type: 'tool', ts, name, input, status })

test('whole-turn control sits after opening inputs and folds every process group across replies', () => {
  const { turns } = buildTranscript([
    start('t1', 1000),
    user('u1', 1100, 'fix it'),
    thinking('k1', 1200),
    tool('c1', 1300, 'Read', { file_path: '/a.js' }),
    assistant('a1', 2000, 'progress'),
    tool('c2', 2500, 'Bash', { command: 'pnpm test' }),
    assistant('a2', 3000, 'all done'),
    end('t1', 4000),
  ], { policy: presentationPolicyFor('detailed') })
  assert.equal(turns.length, 1)
  const turn = turns[0]
  assert.equal(turn.closed, true)
  assert.equal(turn.status, 'completed')
  assert.equal(turn.durationMs, 3000)
  assert.equal(turn.openingCount, 1)
  assert.equal(turn.interleaved, false)
  assert.equal(turn.hasContent, true)
  assert.equal(turn.canCollapse, true)
  assert.deepEqual(turn.entries.map(entry => entry.kind), ['input', 'process', 'reply', 'process', 'reply'])
  assert.deepEqual(turn.entries[1].events.map(event => event.id), ['k1', 'c1'])
  assert.deepEqual(turn.entries[3].events.map(event => event.id), ['c2'])
  assert.equal(turn.entries[2].final, false)
  assert.equal(turn.entries[4].final, true)
  assert.equal(turn.entries[1].closed, true)
  assert.equal(turn.entries[3].closed, true)
})

test('folded replies keep every reply visible, final-only folds earlier replies too', () => {
  const events = [
    start('t1', 1000),
    user('u1', 1100),
    tool('c1', 1200, 'Bash', { command: 'ls' }),
    assistant('a1', 1500, 'progress'),
    tool('c2', 1600, 'Bash', { command: 'ls -la' }),
    assistant('a2', 2000, 'final'),
    end('t1', 3000),
  ]
  const all = buildTranscript(events, { policy: presentationPolicyFor('detailed', 'completion', 'all') }).turns[0]
  assert.deepEqual(all.entries.map(entry => entry.foldable), [false, true, false, true, false])
  const final = buildTranscript(events, { policy: presentationPolicyFor('detailed', 'completion', 'final') }).turns[0]
  assert.deepEqual(final.entries.map(entry => entry.foldable), [false, true, true, true, false])
})

test('process rows after the final answer stay outside the whole-turn fold', () => {
  const { turns } = buildTranscript([
    start('t1', 1000),
    user('u1', 1100),
    assistant('a1', 1500, 'final'),
    tool('late', 1600, 'Bash', { command: 'background' }),
    end('t1', 3000),
  ], { policy: presentationPolicyFor('standard') })
  assert.deepEqual(turns[0].entries.map(entry => [entry.kind, entry.foldable]), [['input', false], ['reply', false], ['process', false]])
})

test('interleaved input after process evidence disables whole-turn collapse', () => {
  const { turns } = buildTranscript([
    start('t1', 1000),
    user('u1', 1100),
    tool('c1', 1200, 'Bash', { command: 'a' }),
    user('u2', 1300, 'also do b'),
    tool('c2', 1400, 'Bash', { command: 'b' }),
    assistant('a1', 1500, 'done'),
    end('t1', 2000),
  ], { policy: presentationPolicyFor('compact') })
  const turn = turns[0]
  assert.equal(turn.interleaved, true)
  assert.equal(turn.alwaysOpen, true)
  assert.equal(turn.hasContent, false)
  assert.equal(turn.canCollapse, false)
  assert.deepEqual(turn.entries.map(entry => entry.kind), ['input', 'process', 'input', 'process', 'reply'])
  assert.equal(turn.openingCount, 1)
})

test('running, stopped and failed turns stay open and carry their status', () => {
  const running = buildTranscript([
    start('t1', 1000),
    user('u1', 1100),
    tool('c1', 1200, 'Bash', { command: 'a' }, 'running'),
  ], { policy: presentationPolicyFor('detailed') }).turns[0]
  assert.equal(running.closed, false)
  assert.equal(running.status, 'open')
  assert.equal(running.alwaysOpen, true)
  assert.equal(running.canCollapse, false)
  assert.equal(running.durationMs, undefined)
  assert.equal(running.entries[1].closed, false)
  assert.equal(running.entries[1].summary.running, 'commands')
  assert.equal(running.entries[1].summary.runningDetail, 'a')

  const stopped = buildTranscript([
    start('t1', 1000), user('u1', 1100), tool('c1', 1200, 'Bash', { command: 'a' }), end('t1', 2000, 'interrupted'),
  ], { policy: presentationPolicyFor('detailed') }).turns[0]
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.alwaysOpen, true)
  assert.equal(stopped.canCollapse, false)

  const failed = buildTranscript([
    start('t1', 1000), user('u1', 1100), tool('c1', 1200, 'Bash', { command: 'a' }), end('t1', 2000, 'failed', 'boom'),
  ], { policy: presentationPolicyFor('detailed') }).turns[0]
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'boom')
  assert.equal(failed.alwaysOpen, true)
  assert.equal(failed.canCollapse, false)
})

test('a loaded end without a start folds without a duration', () => {
  const turn = buildTranscript([
    tool('c1', 1200, 'Bash', { command: 'a' }),
    end('t1', 2000),
  ], { policy: presentationPolicyFor('detailed') }).turns[0]
  assert.equal(turn.closed, true)
  assert.equal(turn.startedAt, undefined)
  assert.equal(turn.durationMs, undefined)
  assert.equal(turn.hasContent, true)
  assert.equal(turn.canCollapse, true)

  const short = buildTranscript([
    start('t2', 1000), user('u1', 1100), tool('c1', 1200, 'Bash', { command: 'a' }), end('t2', 1100),
  ], { policy: presentationPolicyFor('detailed') }).turns[0]
  assert.equal(short.durationMs, 1000)
})

test('blank reasoning rows are hidden and do not count as process evidence', () => {
  const { turns } = buildTranscript([
    start('t1', 1000),
    user('u1', 1100),
    thinking('k-empty', 1150, '   '),
    user('u2', 1200, 'still opening'),
    thinking('k1', 1300, 'real thought'),
    assistant('a1', 1400, 'answer'),
    end('t1', 2000),
  ], { policy: presentationPolicyFor('detailed') })
  const turn = turns[0]
  assert.equal(turn.interleaved, false)
  assert.equal(turn.openingCount, 2)
  assert.deepEqual(turn.entries.map(entry => entry.kind), ['input', 'input', 'process', 'reply'])
  assert.deepEqual(turn.entries[2].events.map(event => event.id), ['k1'])
})

test('next-input timing keeps the latest interaction segment open by default', () => {
  const events = [
    start('t1', 1000), user('u1', 1100), tool('c1', 1200, 'Bash', { command: 'a' }), assistant('a1', 1500), end('t1', 2000),
    start('t2', 3000), user('u2', 3100), tool('c2', 3200, 'Bash', { command: 'b' }), assistant('a2', 3500), end('t2', 4000),
    start('t3', 5000), tool('c3', 5200, 'Bash', { command: 'c' }), assistant('a3', 5500), end('t3', 6000),
  ]
  const completion = buildTranscript(events, { policy: presentationPolicyFor('detailed', 'completion') })
  assert.deepEqual(completion.turns.map(turn => turn.deferred), [false, false, false])
  const deferred = buildTranscript(events, { policy: presentationPolicyFor('detailed', 'next-input') })
  assert.deepEqual(deferred.turns.map(turn => turn.deferred), [false, true, true])
})

test('verbose mode never folds completed turns', () => {
  const turn = buildTranscript([
    start('t1', 1000), user('u1', 1100), tool('c1', 1200, 'Bash', { command: 'a' }), assistant('a1', 1500), end('t1', 2000),
  ], { policy: presentationPolicyFor('verbose') }).turns[0]
  assert.equal(turn.foldable, false)
  assert.equal(turn.canCollapse, false)
  assert.equal(turn.alwaysOpen, false)
})

test('process activity categories follow dsh names for foreign CLI tool names', () => {
  assert.equal(toolCategory('Read'), 'read')
  assert.equal(toolCategory('ViewImage'), 'readImage')
  assert.equal(toolCategory('Grep'), 'search')
  assert.equal(toolCategory('Glob'), 'search')
  assert.equal(toolCategory('terminal_inspect'), 'search')
  assert.equal(toolCategory('Write'), 'write')
  assert.equal(toolCategory('Edit'), 'edit')
  assert.equal(toolCategory('MultiEdit'), 'edit')
  assert.equal(toolCategory('Bash'), 'commands')
  assert.equal(toolCategory('WebSearch'), 'webSearch')
  assert.equal(toolCategory('WebFetch'), 'webFetch')
  assert.equal(toolCategory('Agent'), 'subagents')
  assert.equal(toolCategory('subagent_codex'), 'subagents')
  assert.equal(toolCategory('TodoWrite'), 'plan')
  assert.equal(toolCategory('AskUserQuestion'), 'questions')
  assert.equal(toolCategory('mcp.read'), 'tools')
  assert.equal(toolCategory('anything'), 'tools')
})

test('group summaries rank distinct tool categories and keep first-seen ties', () => {
  const events = [
    tool('t1', 1, 'Read', { file_path: '/a' }),
    tool('t2', 2, 'Bash', { command: 'ls', description: '  Run   tests  ' }),
    tool('t3', 3, 'Read', { file_path: '/b' }),
    tool('t4', 4, 'Grep', { pattern: 'x' }),
    tool('t4', 5, 'Grep', { pattern: 'x' }),
  ]
  const summary = summarizeGroup(events, true)
  assert.deepEqual(summary.counts, [{ kind: 'read', count: 2 }, { kind: 'commands', count: 1 }, { kind: 'search', count: 1 }])
  assert.equal(summary.running, undefined)
  assert.equal(summary.runningDetail, '')
})

test('live group summaries pick the newest running tool with argument detail', () => {
  const summary = summarizeGroup([
    tool('t1', 10, 'Bash', { command: 'sleep 5', description: 'Wait' }, 'running'),
    tool('t2', 20, 'Read', { file_path: '/src/a.js' }, 'running'),
    tool('t3', 5, 'Bash', { command: 'old' }, 'running'),
  ], false)
  assert.equal(summary.running, 'read')
  assert.equal(summary.runningDetail, '/src/a.js')

  const thinkingOnly = summarizeGroup([
    tool('t1', 10, 'Bash', { command: 'ls' }, 'done'),
    thinking('k1', 11, 'first para\n\n  second **para**  ', false),
  ], false)
  assert.equal(thinkingOnly.running, undefined)
  assert.equal(thinkingOnly.runningDetail, 'second para')

  const questionsOnly = summarizeGroup([
    { id: 'q1', type: 'question', ts: 12, status: 'running', questions: [{ question: 'Which mode?' }] },
  ], false)
  assert.equal(questionsOnly.running, 'questions')
  assert.equal(questionsOnly.runningDetail, 'Which mode?')
})

test('group titles compose from the top categories like dsh', () => {
  assert.equal(processTitle({ counts: [] }, zh), '已完成分析')
  assert.equal(processTitle({ counts: [] }, en), 'Analysis completed')
  assert.equal(
    processTitle({ counts: [{ kind: 'read', count: 2 }, { kind: 'commands', count: 1 }] }, zh),
    '已读取文件并执行了命令',
  )
  assert.equal(
    processTitle({ counts: [{ kind: 'read', count: 2 }, { kind: 'commands', count: 1 }] }, en),
    'Read files and ran commands',
  )
  assert.equal(
    processTitle({ counts: [{ kind: 'read', count: 1 }, { kind: 'search', count: 1 }, { kind: 'edit', count: 1 }] }, zh),
    '已读取文件，已搜索代码，修改了文件',
  )
  assert.equal(
    processTitle({
      counts: [{ kind: 'read', count: 1 }, { kind: 'search', count: 1 }, { kind: 'edit', count: 1 }, { kind: 'commands', count: 1 }],
    }, zh),
    '已读取文件，已搜索代码，修改了文件等',
  )
  assert.equal(thinkingTitle({ counts: [] }, zh), '正在分析请求')
  assert.equal(thinkingTitle({ counts: [{ kind: 'read', count: 1 }] }, zh), '已读取文件，正在思考下一步')
  assert.equal(thinkingTitle({ counts: [{ kind: 'context', count: 2 }] }, zh), '正在分析请求')
})

test('group titles use the latest translations', () => {
  assert.equal(processTitle({ counts: [{ kind: 'commands', count: 1 }] }, zh), '执行了命令')
  assert.equal(processTitle({ counts: [{ kind: 'commands', count: 1 }] }, en), 'Ran commands')
})

test('transcript view preferences resolve like dsh Chat settings', () => {
  assert.equal(resolveTranscriptPolicy(undefined, 'detailed').mode, 'detailed')
  assert.equal(resolveTranscriptPolicy({ transcriptView: 'normal' }).mode, 'detailed')
  assert.equal(resolveTranscriptPolicy({ transcriptView: 'expanded' }).mode, 'detailed')
  assert.equal(resolveTranscriptPolicy({ transcriptView: 'compact' }).mode, 'compact')
  assert.equal(resolveTranscriptPolicy({ transcriptView: 'bogus' }, 'standard').mode, 'standard')
  assert.equal(resolveTranscriptPolicy({ transcriptView: null }, 'standard').mode, 'standard')
  assert.equal(resolveTranscriptPolicy({ collapseTiming: 'next-input' }).collapseTiming, 'next-input')
  assert.equal(resolveTranscriptPolicy({ collapseTiming: 'later' }).collapseTiming, 'completion')
  assert.equal(resolveTranscriptPolicy({ foldedReplies: 'final' }).foldedReplies, 'final')
  assert.equal(resolveTranscriptPolicy({ foldedReplies: 'none' }).foldedReplies, 'all')
  assert.equal(presentationPolicyFor('compact', 'completion', 'all'), presentationPolicyFor('compact'))
  assert.equal(presentationPolicyFor('standard').stepGrouping, 'collapsed')
  assert.equal(presentationPolicyFor('detailed').stepGrouping, 'history')
  assert.equal(presentationPolicyFor('verbose').stepGrouping, 'none')
  assert.equal(presentationPolicyFor('verbose').foldCompletedTurns, false)
  assert.equal(presentationPolicyFor('compact').settledReasoningPreview, false)
  assert.equal(presentationPolicyFor('compact').liveProcessDetail, false)
})

test('pending approvals and questions stay outside process folding', () => {
  const pending = buildTranscript([
    start('t1', 1000),
    user('u1', 1100),
    tool('c1', 1200, 'Bash', { command: 'rm -rf build' }, 'running'),
    { id: 'ap1', type: 'approval', ts: 1300, status: 'running', name: 'Bash', input: { command: 'rm -rf build' } },
    end('t1', 2000),
  ], { policy: presentationPolicyFor('compact') }).turns[0]
  assert.deepEqual(pending.entries.map(entry => entry.kind), ['input', 'process', 'interaction'])
  assert.equal(pending.entries[1].closed, true)
  assert.equal(pending.entries[2].foldable, false)

  const resolved = buildTranscript([
    start('t1', 1000),
    user('u1', 1100),
    tool('c1', 1200, 'Bash', { command: 'ls' }),
    { id: 'ap1', type: 'approval', ts: 1300, status: 'done', name: 'Bash', input: { command: 'ls' }, decision: 'allow' },
    assistant('a1', 1500, 'done'),
    end('t1', 2000),
  ], { policy: presentationPolicyFor('compact') }).turns[0]
  assert.deepEqual(resolved.entries.map(entry => entry.kind), ['input', 'process', 'reply'])
  assert.deepEqual(resolved.entries[1].events.map(event => event.id), ['c1', 'ap1'])
})
