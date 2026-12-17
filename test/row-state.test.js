import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rowState } from '../src/client/row-state.js'

const t = key => key
const row = (provider, live) => ({ id: 's1', provider, ...(live === undefined ? {} : { live }) })

test('a session with no process leads with no dot', () => {
  assert.deepEqual(rowState(row('claude'), undefined, {}, t), { state: 'idle', dot: false })
})

test('a session whose process dsh holds reads 空闲 while no turn runs', () => {
  assert.deepEqual(rowState({ ...row('claude'), owned: true }, undefined, {}, t), { state: 'idle', label: 'row.idle', dot: true })
  assert.deepEqual(rowState({ ...row('codex'), owned: true }, undefined, {}, t), { state: 'idle', label: 'row.idle', dot: true })
})

test('a live turn outranks the held-process dot', () => {
  const held = { ...row('claude'), owned: true }
  assert.deepEqual(rowState(held, { sessionId: 's1', status: 'running' }, {}, t), { state: 'ongoing', label: 'row.running', dot: true })
  assert.deepEqual(rowState(held, undefined, { s1: 'awaiting' }, t), { state: 'warning', label: 'row.awaiting', dot: true })
})

test('a claude session open in a terminal keeps its dot while idle', () => {
  assert.deepEqual(rowState(row('claude', { status: 'idle' }), undefined, {}, t), { state: 'idle', label: 'row.elsewhere', dot: true })
  assert.deepEqual(rowState(row('claude', { status: 'busy' }), undefined, {}, t), { state: 'ongoing', label: 'row.elsewhere', dot: true })
  assert.deepEqual(rowState(row('claude', { status: 'waiting' }), undefined, {}, t), { state: 'warning', label: 'row.elsewhereWaiting', dot: true })
})

test('a codex thread the app-server holds open leads with a dot', () => {
  assert.deepEqual(rowState(row('codex', { flags: [] }), undefined, {}, t), { state: 'ongoing', label: 'row.elsewhere', dot: true })
  assert.deepEqual(rowState(row('codex', { flags: ['waitingOnApproval'] }), undefined, {}, t), { state: 'warning', label: 'row.awaiting', dot: true })
})

test('a turn driven here outranks the row own live state', () => {
  const live = row('claude', { status: 'idle' })
  assert.deepEqual(rowState(live, { sessionId: 's1', status: 'awaiting' }, {}, t), { state: 'warning', label: 'row.awaiting', dot: true })
  assert.deepEqual(rowState(live, { sessionId: 'other', status: 'running' }, {}, t), { state: 'idle', label: 'row.elsewhere', dot: true })
  assert.deepEqual(rowState(live, { sessionId: 'other', status: 'running' }, { s1: 'running' }, t), { state: 'ongoing', label: 'row.running', dot: true })
  assert.deepEqual(rowState(live, undefined, { s1: 'awaiting' }, t), { state: 'warning', label: 'row.awaiting', dot: true })
})

test('a session with an unread completion leads with the green dot', () => {
  assert.deepEqual(rowState({ ...row('claude'), unread: true }, undefined, {}, t), { state: 'done', label: 'row.unread', dot: true })
  assert.deepEqual(rowState({ ...row('codex'), owned: true, unread: true }, undefined, {}, t), { state: 'done', label: 'row.unread', dot: true })
})

test('a live turn outranks the unread completion dot', () => {
  const unread = { ...row('claude'), unread: true }
  assert.deepEqual(rowState(unread, { sessionId: 's1', status: 'running' }, {}, t), { state: 'ongoing', label: 'row.running', dot: true })
  assert.deepEqual(rowState(unread, undefined, { s1: 'awaiting' }, t), { state: 'warning', label: 'row.awaiting', dot: true })
})

test('the unread completion dot hides while its session is the one on screen', () => {
  const unread = { ...row('claude'), unread: true }
  assert.deepEqual(rowState(unread, undefined, {}, t, true), { state: 'idle', dot: false })
  assert.deepEqual(rowState({ ...row('claude'), owned: true, unread: true }, undefined, {}, t, true), { state: 'idle', label: 'row.idle', dot: true })
})