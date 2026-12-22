import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mergeLaunchOptions, providerWorkspaceNames, providerWorkspaceOrder, providerWorkspaces, readState, reportedCapacity, sessionOptions, writeState } from '../src/store.js'

test('readState tolerates a state file without workspaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-store-'))
  const file = join(dir, 'state.json')
  writeFileSync(file, JSON.stringify({ settings: { sessions: { 'claude:s1': { model: 'x' } } }, sessions: {} }))
  const state = readState(file)
  assert.deepEqual(state.workspaces, {})
  assert.deepEqual(state.workspaceOrder, {})
  assert.deepEqual(state.workspaceNames, {})
  assert.deepEqual(providerWorkspaceNames(state, 'claude'), {})
  assert.deepEqual(providerWorkspaces(state, 'claude'), [])
  assert.deepEqual(sessionOptions(state, 'claude', 's1'), { permissionMode: '', model: 'x', effort: '' })
})

test('reportedCapacity keeps positive windows per model across a state round trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-store-'))
  const file = join(dir, 'state.json')
  writeFileSync(file, JSON.stringify({ capacity: { claude: { m: 200000, zero: 0, text: 'x' } } }))
  const state = readState(file)
  assert.deepEqual(reportedCapacity(state, 'claude'), { m: 200000 })
  assert.deepEqual(reportedCapacity(state, 'codex'), {})
  state.capacity = { ...state.capacity, claude: { ...state.capacity.claude, m2: 1000 } }
  writeState(state, file)
  assert.deepEqual(reportedCapacity(readState(file), 'claude'), { m: 200000, m2: 1000 })
})

test('providerWorkspaces keeps order, drops duplicates and malformed entries', () => {
  const state = { workspaces: { claude: [
    { path: '/a', addedAt: 2 },
    { path: '/b', addedAt: 1 },
    { path: '/a', addedAt: 9 },
    { path: '' },
    null,
    { path: '/c' },
  ] } }
  assert.deepEqual(providerWorkspaces(state, 'claude'), [{ path: '/a', addedAt: 2 }, { path: '/b', addedAt: 1 }, { path: '/c', addedAt: 0 }])
  assert.deepEqual(providerWorkspaces(state, 'codex'), [])
})

test('writeState round-trips pinned workspaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-store-'))
  const file = join(dir, 'nested', 'state.json')
  const state = readState(file)
  state.workspaces.codex = [{ path: '/tmp/project', addedAt: 5 }]
  writeState(state, file)
  assert.deepEqual(providerWorkspaces(readState(file), 'codex'), [{ path: '/tmp/project', addedAt: 5 }])
})

test('providerWorkspaceOrder keeps order and drops duplicates and malformed entries', () => {
  const state = { workspaceOrder: { claude: ['/a', '/b', '/a', '', null, 7, '/c'] } }
  assert.deepEqual(providerWorkspaceOrder(state, 'claude'), ['/a', '/b', '', '/c'])
  assert.deepEqual(providerWorkspaceOrder(state, 'codex'), [])
  assert.deepEqual(providerWorkspaceOrder({ workspaceOrder: { claude: '/a' } }, 'claude'), [])
})

test('writeState round-trips the dragged workspace order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-store-'))
  const file = join(dir, 'state.json')
  const state = readState(file)
  state.workspaceOrder.codex = ['/tmp/b', '/tmp/a']
  writeState(state, file)
  assert.deepEqual(providerWorkspaceOrder(readState(file), 'codex'), ['/tmp/b', '/tmp/a'])
})

test('providerWorkspaceNames trims names and drops malformed entries', () => {
  const state = { workspaceNames: { claude: { '/a': '  Work  ', '/b': '', '/c': 7, '': 'none' } } }
  assert.deepEqual(providerWorkspaceNames(state, 'claude'), { '/a': 'Work' })
  assert.deepEqual(providerWorkspaceNames(state, 'codex'), {})
  assert.deepEqual(providerWorkspaceNames({ workspaceNames: { claude: 'bad' } }, 'claude'), {})
})

test('writeState round-trips workspace names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-store-'))
  const file = join(dir, 'state.json')
  const state = readState(file)
  state.workspaceNames.codex = { '/tmp/project': 'Named project' }
  writeState(state, file)
  assert.deepEqual(providerWorkspaceNames(readState(file), 'codex'), { '/tmp/project': 'Named project' })
})

test('sessionOptions reads one session choice and leaves the rest empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-session-options-'))
  const file = join(dir, 'state.json')
  const state = readState(file)
  assert.deepEqual(sessionOptions(state, 'claude', 's1'), { permissionMode: '', model: '', effort: '' })
  state.settings.sessions['claude:s1'] = { model: 'opus', effort: 'high', permissionMode: 4 }
  state.settings.sessions['codex:s1'] = { model: 'gpt-6-luna' }
  writeState(state, file)
  const loaded = readState(file)
  assert.deepEqual(sessionOptions(loaded, 'claude', 's1'), { permissionMode: '', model: 'opus', effort: 'high' })
  assert.deepEqual(sessionOptions(loaded, 'codex', 's1'), { permissionMode: '', model: 'gpt-6-luna', effort: '' })
  assert.deepEqual(sessionOptions(loaded, 'claude', 's2'), { permissionMode: '', model: '', effort: '' })
})

test('mergeLaunchOptions lets each tier fall through to the next', () => {
  const empty = { permissionMode: '', model: '', effort: '' }
  assert.deepEqual(mergeLaunchOptions([]), empty)
  assert.deepEqual(mergeLaunchOptions([undefined, null, {}]), empty)
  assert.deepEqual(mergeLaunchOptions([{ model: '' }, { model: 'session-model', effort: 'high' }, { model: 'default-model' }]), { permissionMode: '', model: 'session-model', effort: 'high' })
  assert.deepEqual(mergeLaunchOptions([{ model: 'request-model' }, { model: 'session-model' }, { model: 'default-model' }]), { permissionMode: '', model: 'request-model', effort: '' })
  // A non-string is not a choice, so the tier below still decides.
  assert.deepEqual(mergeLaunchOptions([{ model: 7 }, { model: 'default-model' }]), { permissionMode: '', model: 'default-model', effort: '' })
})
