import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSubagentForest, describeSubagent, flattenSubagents, formatSubagentDuration, formatSubagentExactDuration,
  formatSubagentTokens, subagentActivityLabel, subagentDirectChildren, subagentDuration, subagentEntryName,
  subagentLineage, subagentModeLabel, subagentReadOnlyReason, subagentRowStatus, subagentRowTime, subagentStatusText,
  subagentSubtree, subagentTokens,
} from '../src/client/subagents.js'
import { TAB_TYPES, openKind, sanitizeSession, seedSession } from '../src/client/sidebar.js'

const t = (key, vars = {}) => Object.keys(vars).length === 0 ? key : `${key}(${Object.values(vars).join(',')})`

test('subagent duration and token format keys match dsh scales', () => {
  assert.equal(formatSubagentDuration(0, t), 'subagent.duration.seconds(0)')
  assert.equal(formatSubagentDuration(61_000, t), 'subagent.duration.minutes(1,01)')
  assert.equal(formatSubagentDuration(3_661_000, t), 'subagent.duration.hours(1,01,01)')
  assert.equal(formatSubagentDuration(2 * 86_400_000, t), 'subagent.duration.days(2)')
  assert.equal(formatSubagentDuration(2 * 86_400_000 + 3 * 3_600_000, t), 'subagent.duration.daysHours(2,3)')
  assert.equal(formatSubagentDuration(30 * 86_400_000, t), 'subagent.duration.months(1)')
  assert.equal(formatSubagentDuration(32 * 86_400_000, t), 'subagent.duration.monthsDays(1,2)')
  assert.equal(formatSubagentDuration(365 * 86_400_000, t), 'subagent.duration.years(1)')
  assert.equal(formatSubagentDuration(395 * 86_400_000, t), 'subagent.duration.yearsMonths(1,1)')
  assert.equal(formatSubagentDuration(3_661_000, t), 'subagent.duration.hours(1,01,01)')
  assert.equal(formatSubagentExactDuration(86_400_000 + 3_661_000, t), 'subagent.duration.exactDays(1,01,01,01)')
  assert.equal(formatSubagentTokens(517, t), 'subagent.tokens.total(517)')
  assert.equal(formatSubagentTokens(12_200, t), 'subagent.tokens.total(subagent.tokens.thousand(12.2))')
  assert.equal(formatSubagentTokens(517_000, t), 'subagent.tokens.total(subagent.tokens.thousand(517))')
  assert.equal(formatSubagentTokens(1_250_000, t), 'subagent.tokens.total(subagent.tokens.million(1.3))')
  assert.equal(formatSubagentTokens(2_000_000, t), 'subagent.tokens.total(subagent.tokens.million(2))')
})

test('entry names, labels, modes, and read-only reasons follow entry mode', () => {
  const label = { label: 'inspect', mode: 'continuable', name: 'scout' }
  assert.equal(subagentEntryName(label), 'scout')
  assert.equal(subagentEntryName({ id: 'c1', mode: 'external', name: 'remote' }), 'remote')
  assert.equal(subagentEntryName({ id: 'c1', mode: 'one-shot', name: 'ignored' }), 'c1')
  assert.equal(subagentEntryName({ id: 'c1', mode: 'unknown' }), 'c1')
  assert.deepEqual(describeSubagent(label, t), {
    primaryLabel: 'inspect', secondaryLabel: 'scout', modeLabel: 'subagent.mode.continuable',
  })
  assert.deepEqual(describeSubagent({ id: 'c1', mode: 'one-shot' }, t), {
    primaryLabel: 'c1', secondaryLabel: undefined, modeLabel: 'subagent.mode.oneShot',
  })
  assert.equal(subagentModeLabel({ mode: 'external' }, t), 'subagent.mode.external')
  assert.equal(subagentModeLabel({ mode: 'unknown' }, t), 'subagent.mode.unknown')
  assert.equal(subagentReadOnlyReason({ mode: 'one-shot' }), 'one-shot')
  assert.equal(subagentReadOnlyReason({ mode: 'continuable' }), 'unknown')
  assert.equal(subagentReadOnlyReason(undefined), 'unknown')
})

test('row status, activity, duration, and trailing time mirror dsh', () => {
  assert.equal(subagentRowStatus({ mode: 'external', activity: 'running' }), 'inactive')
  assert.equal(subagentRowStatus({ mode: 'one-shot', activity: 'running', lastTurnCompleted: false }), 'running')
  assert.equal(subagentRowStatus({ mode: 'one-shot', activity: 'inactive', lastTurnCompleted: true }), 'done')
  assert.equal(subagentRowStatus({ mode: 'one-shot', activity: 'inactive', lastTurnCompleted: false }), 'inactive')
  assert.equal(subagentActivityLabel({ mode: 'external' }, t), undefined)
  assert.equal(subagentActivityLabel({ mode: 'one-shot', activity: 'running' }, t), 'subagent.activity.running')
  assert.equal(subagentActivityLabel({ mode: 'one-shot', activity: 'inactive', lastTurnCompleted: true }, t), 'subagent.activity.completed')
  assert.equal(subagentActivityLabel({ mode: 'one-shot', activity: 'inactive' }, t), 'subagent.activity.inactive')
  assert.equal(subagentStatusText({ mode: 'one-shot', activity: 'running' }, t), 'subagent.activity.running · subagent.mode.oneShot')
  assert.equal(subagentDuration({ startedAt: 1000, activity: 'running' }, 5000), 4000)
  assert.equal(subagentDuration({ startedAt: 1000, finishedAt: 3500, activity: 'inactive' }, 5000), 2500)
  assert.equal(subagentDuration({ activity: 'inactive' }, 5000), undefined)
  assert.equal(subagentTokens({ mode: 'external', tokens: 10 }), undefined)
  assert.equal(subagentTokens({ mode: 'one-shot', tokens: 10 }), 10)
  assert.equal(subagentTokens({ mode: 'one-shot' }), undefined)
  assert.equal(subagentRowTime({ startedAt: 1000, activity: 'running' }, 61_000, t), 'task.duration.minutes(1,0)')
  assert.equal(subagentRowTime({ startedAt: 1000, finishedAt: 2000, activity: 'inactive', lastTurnCompleted: true }, 2000, t), 'task.relative.now')
  assert.equal(subagentRowTime({ activity: 'inactive', lastTurnCompleted: false }, 2000, t), undefined)
})

const catalog = [
  { id: 'a', parentId: 'root', label: 'first', mode: 'continuable', name: 'one', activity: 'inactive', startedAt: 1, finishedAt: 2, tokens: 5 },
  { id: 'a1', parentId: 'a', label: 'nested', mode: 'one-shot', activity: 'inactive', startedAt: 3 },
  { id: 'b', parentId: 'root', label: 'second', mode: 'external', activity: 'inactive' },
  { id: 'b1', parentId: 'b', label: 'hidden', mode: 'one-shot', activity: 'inactive' },
  { id: 'orphan', parentId: 'missing', label: 'orphan', mode: 'unknown', activity: 'running' },
]

test('catalog helpers flatten pre-order, stop at external leaves, and filter subtrees', () => {
  const forest = buildSubagentForest('root', catalog)
  assert.ok(forest.childrenOf.get('root').some(entry => entry.id === 'a'))
  assert.ok(forest.childrenOf.get('root').some(entry => entry.id === 'orphan'))
  const flat = flattenSubagents('root', catalog)
  assert.deepEqual(flat.map(item => item.entry.id), ['a', 'a1', 'b', 'orphan'])
  assert.deepEqual(flat[1].ancestors, ['one'])
  assert.equal(flat[2].ancestors.length, 0)
  assert.deepEqual(subagentSubtree('a', catalog).map(entry => entry.id), ['a1'])
  assert.deepEqual(subagentSubtree('root', catalog).map(entry => entry.id), ['a', 'a1', 'b', 'b1'])
  assert.deepEqual(subagentDirectChildren('root', catalog, 'root').map(entry => entry.id), ['a', 'b', 'orphan'])
})

test('lineage follows parent pointers from root to the current child', () => {
  assert.deepEqual(subagentLineage('root', 'a1', catalog).map(entry => entry.id), ['a', 'a1'])
  assert.deepEqual(subagentLineage('root', 'root', catalog), [])
  assert.deepEqual(subagentLineage('root', 'b1', catalog).map(entry => entry.id), ['b', 'b1'])
  assert.deepEqual(subagentLineage('root', 'missing', catalog), [])
})

test('subagent chat tabs survive sanitize with only their address fields', () => {
  const type = TAB_TYPES.find(candidate => candidate.kind === 'subagentchat')
  assert.equal(type.entry, false)
  assert.equal(type.icon, 'agent')
  let state = openKind({ bySession: {} }, 'k', 'subagentchat', { id: 'c1', parentId: 'r1', mode: 'one-shot', label: 'child' }, 1000)
  const tabId = state.bySession.k.activeTab
  state = openKind(state, 'k', 'subagentchat', { id: 'c1', parentId: 'r1' })
  assert.equal(state.bySession.k.tabs.length, 1)
  assert.equal(state.bySession.k.tabs[0].id, tabId)
  state = openKind(state, 'k', 'subagentchat', { id: 'c2', parentId: 'r1' })
  assert.equal(state.bySession.k.tabs.length, 2)
  const seeded = seedSession(1000)
  const clean = sanitizeSession({
    ...seeded,
    tabs: [
      { id: 't1', kind: 'subagentchat', data: { id: 'c1', parentId: 'r1', mode: 'continuable', label: 'child', extra: 1 } },
      { id: 't2', kind: 'subagentchat', data: { id: 'c2', parentId: '', mode: 'bad', label: '' } },
      { id: 't3', kind: 'subagentchat', data: { id: '' } },
      { id: 't4', kind: 'compaction', data: { id: 'b1', extra: 1 } },
    ],
  })
  assert.deepEqual(clean.tabs, [
    { id: 't1', kind: 'subagentchat', data: { id: 'c1', parentId: 'r1', mode: 'continuable', label: 'child' } },
    { id: 't2', kind: 'subagentchat', data: { id: 'c2' } },
    { id: 't3', kind: 'subagentchat' },
    { id: 't4', kind: 'compaction', data: { id: 'b1' } },
  ])
})
