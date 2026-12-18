import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readState, writeState } from '../src/store.js'
import { renameWorkspaceInState } from '../src/workspaces.js'
import { workspaceName } from '../src/client/labels.js'

test('workspaceName prefers a custom name and falls back to the directory basename', () => {
  assert.equal(workspaceName('/tmp/project', {}), 'project')
  assert.equal(workspaceName('/tmp/project', { '/tmp/project': 'Renamed' }), 'Renamed')
  assert.equal(workspaceName('', {}), '')
})

test('renameWorkspaceInState persists names per provider and rejects conflicts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-agents-workspace-rename-'))
  const one = join(root, 'one')
  const two = join(root, 'two')
  mkdirSync(one)
  mkdirSync(two)
  const file = join(root, 'state.json')
  const state = readState(file)
  const cwds = async () => [one, two]

  await assert.rejects(() => renameWorkspaceInState(state, 'fake', one, '   '), /non-empty string/)
  await assert.rejects(
    () => renameWorkspaceInState(state, 'fake', one, 'two', cwds),
    error => error.code === 'name-conflict',
  )

  const renamed = await renameWorkspaceInState(state, 'fake', one, '  Project One  ', cwds)
  assert.deepEqual(renamed, { title: 'Project One', names: { [one]: 'Project One' }, changed: true })
  writeState(state, file)
  const loaded = readState(file)
  assert.deepEqual(loaded.workspaceNames, { fake: { [one]: 'Project One' } })
  assert.equal(workspaceName(one, loaded.workspaceNames.fake), 'Project One')

  await assert.rejects(
    () => renameWorkspaceInState(loaded, 'fake', two, 'Project One', cwds),
    error => error.code === 'name-conflict',
  )
  assert.deepEqual(loaded.workspaceNames, { fake: { [one]: 'Project One' } })

  const unchanged = await renameWorkspaceInState(loaded, 'fake', one, 'Project One', cwds)
  assert.equal(unchanged.changed, false)

  const otherProvider = await renameWorkspaceInState(loaded, 'other', two, 'Project One')
  assert.equal(otherProvider.changed, true)
  assert.deepEqual(loaded.workspaceNames, { fake: { [one]: 'Project One' }, other: { [two]: 'Project One' } })

  const renamedBack = await renameWorkspaceInState(loaded, 'fake', one, 'one', cwds)
  assert.equal(renamedBack.title, 'one')
  assert.deepEqual(loaded.workspaceNames.fake, { [one]: 'one' })

  const otherProviderIgnored = await renameWorkspaceInState(loaded, 'fake', two, 'Project One', cwds)
  assert.equal(otherProviderIgnored.changed, true)
  assert.deepEqual(loaded.workspaceNames.fake, { [one]: 'one', [two]: 'Project One' })
})
