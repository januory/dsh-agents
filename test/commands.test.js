import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyToken, commandRows, detectSlash, filterRows, goalClaim, goalPrefix, goalWire, hitKey, rpcCommand } from '../src/client/commands.js'

const LABELS = { 'palette.file': '文件', 'palette.goal': '目标', 'palette.plan': '计划', 'palette.compact': '压缩', 'palette.rename': '重命名' }
const t = key => LABELS[key] ?? key

test('detectSlash follows dsh boundary rules', () => {
  assert.deepEqual(detectSlash('/', 1), { start: 0, end: 1, query: '' })
  assert.deepEqual(detectSlash('hi /comp', 8), { start: 3, end: 8, query: 'comp' })
  assert.deepEqual(detectSlash('hi\n/comp', 8), { start: 3, end: 8, query: 'comp' })
  assert.deepEqual(detectSlash('(/plan', 6), { start: 1, end: 6, query: 'plan' })
  assert.equal(detectSlash('word/comp', 9), null)
  assert.equal(detectSlash('//comp', 6), null)
  assert.equal(detectSlash('https:/x', 8), null)
  assert.equal(detectSlash('http://x', 8), null)
  assert.equal(detectSlash('/comp ', 6), null)
  assert.equal(detectSlash('plain', 5), null)
  assert.deepEqual(detectSlash('/comp', 3), { start: 0, end: 3, query: 'co' })
})

test('hitKey and applyToken remove exactly the trigger span', () => {
  const hit = detectSlash('hi /comp', 8)
  assert.equal(hitKey(hit), '3:8:comp')
  assert.deepEqual(applyToken('hi /comp', hit), { text: 'hi ', caret: 3 })
})

test('commandRows follows provider capability and merges the native catalog', () => {
  const claude = { id: 'claude', commands: ['goal', 'compact', 'rename'] }
  const codex = { id: 'codex', commands: ['goal', 'compact', 'rename', 'model', 'permissions', 'status'] }
  assert.deepEqual(commandRows({ provider: claude, t }).map(r => r.name), ['file', 'goal', 'compact', 'rename'])
  assert.deepEqual(commandRows({ provider: codex, t }).map(r => r.name), ['file', 'goal', 'compact', 'rename', 'model', 'permissions', 'status'])
  assert.deepEqual(commandRows({ provider: { id: 'x', commands: [] }, t }).map(r => r.name), ['file'])
  assert.deepEqual(commandRows({ provider: { id: 'x', commands: ['goal'] }, t }).map(r => r.name), ['file', 'goal'])
  assert.deepEqual(commandRows({ provider: undefined, t }).map(r => r.name), ['file'])
  const rows = commandRows({ provider: claude, t })
  assert.deepEqual(rows.map(r => r.section), ['palette.section.add', 'palette.section.add', 'palette.section.commands', 'palette.section.commands'])
  // A native command stays listed when the provider has no dedicated row for it.
  const native = [{ name: 'review', description: 'Review changes' }, { name: 'compact', description: 'duplicate' }, { name: 'model' }, { name: 'skills' }]
  const merged = commandRows({ provider: claude, commands: native, t })
  assert.deepEqual(merged.map(r => r.name), ['file', 'goal', 'compact', 'rename', '/review', '/model', '/skills'])
  assert.equal(merged.find(r => r.name === '/review').insert, '/review ')
  assert.equal(merged.find(r => r.name === '/review').description, 'Review changes')
  assert.equal(merged.find(r => r.name === '/model').insert, '/model ')
  assert.equal(merged.filter(r => r.name === 'compact').length, 1)
  const codexNative = commandRows({ provider: codex, commands: [{ name: 'model' }], t })
  assert.equal(codexNative.filter(r => r.name === 'model').length, 1)
})

test('filterRows keeps sections for empty query and ranks name/label only', () => {
  const rows = commandRows({ provider: { commands: ['goal', 'compact'] }, t })
  assert.equal(filterRows(rows, ''), rows)
  assert.deepEqual(filterRows(rows, 'cpt').map(r => r.name), ['compact'])
  assert.deepEqual(filterRows(rows, 'go').map(r => r.name), ['goal'])
  assert.deepEqual(filterRows(rows, '文件').map(r => r.name), ['file'])
  assert.deepEqual(filterRows(rows, 'PNG'), [])
  assert.deepEqual(filterRows(rows, 'zzz'), [])
})

test('goalClaim mirrors the show/clear/set grammar', () => {
  assert.deepEqual(goalClaim('/goal'), { op: 'get', objective: '' })
  assert.deepEqual(goalClaim('/goal   '), { op: 'get', objective: '' })
  assert.deepEqual(goalClaim('/目标'), { op: 'get', objective: '' })
  assert.deepEqual(goalClaim('/goal clear'), { op: 'clear', objective: '' })
  assert.deepEqual(goalClaim('/goal CLEAR'), { op: 'clear', objective: '' })
  assert.deepEqual(goalClaim('/goal clearance'), { op: 'set', objective: 'clearance' })
  assert.deepEqual(goalClaim('/goal ship it\nnow'), { op: 'set', objective: 'ship it\nnow' })
  assert.equal(goalClaim('before /goal x'), null)
  assert.equal(goalClaim('/goalie x'), null)
  assert.equal(goalPrefix(), '/goal ')
})

test('goalWire translates the localized command the CLIs reject', () => {
  assert.equal(goalWire('/目标 修复问题'), '/goal 修复问题')
  assert.equal(goalWire('/目标 clear'), '/goal clear')
  assert.equal(goalWire('/goal 修复问题'), '/goal 修复问题')
  assert.equal(goalWire('/目标性工作'), '/目标性工作')
})

test('rpcCommand runs the commands the Codex transport cannot parse', () => {
  assert.deepEqual(rpcCommand('/rename 通信测试'), { op: 'rename', title: '通信测试' })
  assert.deepEqual(rpcCommand('/rename   two words '), { op: 'rename', title: 'two words' })
  assert.deepEqual(rpcCommand('/rename'), { op: 'rename', title: '' })
  assert.deepEqual(rpcCommand('/compact'), { op: 'compact' })
  assert.deepEqual(rpcCommand('/compact   '), { op: 'compact' })
  assert.deepEqual(rpcCommand('/compact now'), { op: 'unsupported', name: 'compact' })
  assert.deepEqual(rpcCommand('/model gpt-6'), { op: 'model', arg: 'gpt-6' })
  assert.deepEqual(rpcCommand('/model'), { op: 'model', arg: '' })
  assert.deepEqual(rpcCommand('/permissions'), { op: 'permissions', arg: '' })
  assert.deepEqual(rpcCommand('/approvals auto'), { op: 'permissions', arg: 'auto' })
  assert.deepEqual(rpcCommand('/status'), { op: 'status' })
  assert.deepEqual(rpcCommand('/pwd'), { op: 'pwd' })
  assert.deepEqual(rpcCommand('/new'), { op: 'new' })
  assert.deepEqual(rpcCommand('/renamed x'), { op: 'unsupported', name: 'renamed' })
  assert.deepEqual(rpcCommand('/review'), { op: 'review', target: { type: 'uncommittedChanges' } })
  assert.deepEqual(rpcCommand('/review focus on auth'), { op: 'review', target: { type: 'custom', instructions: 'focus on auth' } })
  assert.deepEqual(rpcCommand('/fork'), { op: 'fork' })
  assert.deepEqual(rpcCommand('/side'), { op: 'fork', side: true })
  assert.deepEqual(rpcCommand('/archive'), { op: 'archive' })
  assert.deepEqual(rpcCommand('/delete'), { op: 'delete' })
  assert.deepEqual(rpcCommand('/skills'), { op: 'skills' })
  assert.deepEqual(rpcCommand('/export'), { op: 'export' })
  assert.deepEqual(rpcCommand('/copy'), { op: 'copy' })
  assert.deepEqual(rpcCommand('/ps'), { op: 'ps' })
  assert.deepEqual(rpcCommand('/clean'), { op: 'stop' })
  assert.deepEqual(rpcCommand('/logout'), { op: 'logout' })
  assert.deepEqual(rpcCommand('/quit'), { op: 'quit' })
  assert.deepEqual(rpcCommand('/title new name'), { op: 'rename', title: 'new name' })
  assert.deepEqual(rpcCommand('/cd /tmp'), { op: 'cd', arg: '/tmp' })
  assert.deepEqual(rpcCommand('/mcp'), { op: 'mcp' })
  assert.deepEqual(rpcCommand('/hooks'), { op: 'hooks' })
  assert.deepEqual(rpcCommand('/rollout'), { op: 'rollout' })
  assert.deepEqual(rpcCommand('/plan'), { op: 'tui', name: 'plan' })
  assert.deepEqual(rpcCommand('/theme'), { op: 'tui', name: 'theme' })
  // A first token carrying a `/` is a path, not a command: it goes out as text.
  assert.equal(rpcCommand('/etc/hosts'), null)
  assert.equal(rpcCommand('/usr/lib/foo bar'), null)
  assert.equal(rpcCommand('rename x'), null)
})
