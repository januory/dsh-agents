import { basename, resolve } from 'node:path'
import { providerWorkspaceNames, providerWorkspaces } from './store.js'

/**
 * Persist a workspace's display name in state. Paths are canonicalized before
 * comparing titles, and a title used by another workspace is rejected.
 * @returns {Promise<{ title: string, names: Record<string, string>, changed: boolean }>}
 */
export async function renameWorkspaceInState(state, providerId, path, name, loadCwds = async () => []) {
  if (typeof path !== 'string' || path.trim() === '') throw new Error('agent-cli: workspace path must be a non-empty string')
  if (typeof name !== 'string') throw new Error('agent-cli: workspace name must be a string')
  const title = name.trim()
  if (title === '') throw new Error('agent-cli: workspace name must be a non-empty string')
  const dir = resolve(path.trim())
  const names = {}
  for (const [key, value] of Object.entries(providerWorkspaceNames(state, providerId))) names[resolve(key)] = value
  const current = names[dir] ?? basename(dir)
  if (title !== current) {
    const known = new Set([
      dir,
      ...providerWorkspaces(state, providerId).map(entry => resolve(entry.path)),
      ...Object.keys(names),
      ...(await loadCwds()).flatMap(cwd => typeof cwd === 'string' && cwd !== '' ? [resolve(cwd)] : []),
    ])
    for (const other of known) {
      if (other === dir) continue
      if ((names[other] ?? basename(other)) === title) {
        const error = new Error(`agent-cli: workspace name "${title}" is already in use`)
        error.code = 'name-conflict'
        throw error
      }
    }
    names[dir] = title
    state.workspaceNames[providerId] = names
    return { title, names, changed: true }
  }
  return { title, names, changed: false }
}
