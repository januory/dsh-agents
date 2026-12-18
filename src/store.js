import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const STORE_DIR = 'agent-cli'

export function harnessHome() {
  const fromEnv = process.env.DSH_HOME
  const selected = typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv : join(homedir(), '.dsh')
  if (selected === '~') return homedir()
  if (selected.startsWith('~/') || selected.startsWith('~\\')) return resolve(join(homedir(), selected.slice(2)))
  return resolve(selected)
}

export function statePath() {
  return join(harnessHome(), STORE_DIR, 'state.json')
}

const EMPTY = { settings: { providers: {}, sessions: {} }, sessions: {}, workspaces: {}, workspaceOrder: {}, workspaceNames: {}, capacity: {} }

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

export function readState(path = statePath()) {
  if (!existsSync(path)) return structuredClone(EMPTY)
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  const root = record(parsed)
  return {
    settings: { providers: record(record(root.settings).providers), sessions: record(record(root.settings).sessions) },
    sessions: record(root.sessions),
    workspaces: record(root.workspaces),
    workspaceOrder: record(root.workspaceOrder),
    workspaceNames: record(root.workspaceNames),
    capacity: record(root.capacity),
  }
}

/** Context windows a provider reported per model, kept across harness restarts. */
export function reportedCapacity(state, provider) {
  const value = record(state.capacity[provider])
  const out = {}
  for (const [model, window] of Object.entries(value)) {
    if (Number.isFinite(window) && window > 0) out[model] = window
  }
  return out
}

export function writeState(next, path = statePath()) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  renameSync(temp, path)
}

export function overlayKey(provider, sessionId) {
  return `${provider}:${sessionId}`
}

/**
 * Plugin-owned unread overlay; native titles and archive state stay untouched.
 * @param {import('./registry.js').SessionSummary} summary
 * @param {object} state
 */
export function applyOverlay(summary, state) {
  const overlay = record(state.sessions[overlayKey(summary.provider, summary.id)])
  return { ...summary, unread: overlay.unread === true }
}

/**
 * Set or clear a session's unread-completion flag; returns whether it changed so
 * the caller can skip a redundant state write.
 */
export function setSessionUnread(state, provider, sessionId, unread) {
  const key = overlayKey(provider, sessionId)
  const entry = { ...(state.sessions[key] ?? {}) }
  if (unread === true) {
    if (entry.unread === true) return false
    entry.unread = true
  } else {
    if (entry.unread !== true) return false
    delete entry.unread
  }
  state.sessions[key] = entry
  return true
}

/**
 * Directories pinned as workspaces for a provider, in the order they were
 * added. Sessions grouped under the same directory are unaffected by this list.
 * @returns {{ path: string, addedAt: number }[]}
 */
export function providerWorkspaces(state, provider) {
  const list = state.workspaces[provider]
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const entry of list) {
    const path = typeof entry?.path === 'string' ? entry.path : ''
    if (path === '' || seen.has(path)) continue
    seen.add(path)
    out.push({ path, addedAt: typeof entry.addedAt === 'number' ? entry.addedAt : 0 })
  }
  return out
}

/** Display names chosen for workspace directories, keyed by absolute path. */
export function providerWorkspaceNames(state, provider) {
  const value = record(state.workspaceNames[provider])
  const out = {}
  for (const [path, name] of Object.entries(value)) {
    if (path === '' || typeof name !== 'string') continue
    const trimmed = name.trim()
    if (trimmed !== '') out[path] = trimmed
  }
  return out
}

/**
 * Directory keys in the order the user dragged the sidebar groups into.
 * Directories missing from it keep their place by session recency.
 * @returns {string[]}
 */
export function providerWorkspaceOrder(state, provider) {
  return normalizeWorkspaceOrder(state.workspaceOrder[provider])
}

/** @returns {string[]} the list without duplicates and non-string entries */
export function normalizeWorkspaceOrder(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const path of list) {
    if (typeof path !== 'string' || seen.has(path)) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

export function providerSettings(state, provider) {
  const value = record(state.settings.providers[provider])
  return {
    permissionMode: typeof value.permissionMode === 'string' ? value.permissionMode : '',
    model: typeof value.model === 'string' ? value.model : '',
  }
}

/**
 * Launch options one session chose for itself, on top of the provider default.
 * An empty value means "not chosen", so the next tier decides.
 * @param {object} state
 * @param {string} provider
 * @param {string} sessionId
 */
export function sessionOptions(state, provider, sessionId) {
  const value = record(state.settings.sessions[overlayKey(provider, sessionId)])
  return {
    permissionMode: typeof value.permissionMode === 'string' ? value.permissionMode : '',
    model: typeof value.model === 'string' ? value.model : '',
    effort: typeof value.effort === 'string' ? value.effort : '',
  }
}

const OPTION_KEYS = ['permissionMode', 'model', 'effort']

/**
 * Fold the launch-option tiers richest first: the first tier holding a value
 * wins that key, and an all-empty result leaves the CLI its own setting.
 * @param {{ permissionMode?: string, model?: string, effort?: string }[]} tiers
 */
export function mergeLaunchOptions(tiers) {
  const options = { permissionMode: '', model: '', effort: '' }
  for (const key of OPTION_KEYS) {
    for (const tier of tiers) {
      const value = tier?.[key]
      if (typeof value === 'string' && value !== '') {
        options[key] = value
        break
      }
    }
  }
  return options
}
