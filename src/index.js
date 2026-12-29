import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { INVOCATIONS, NAMESPACE, PACKAGE, REGISTRY_KEY, failure } from './remote.js'
import { mediaTypeOf, mediaTypeOfPath, readUpload, saveUpload, uploadPath } from './uploads.js'
import { serveMedia } from './media.js'
import { AgentCliRegistry } from './registry.js'
import { TurnManager } from './turns.js'
import { applyOverlay, mergeLaunchOptions, normalizeWorkspaceOrder, overlayKey, providerWorkspaceNames, providerWorkspaceOrder, providerWorkspaces, readState, reportedCapacity, sessionOptions, setSessionUnread, writeState } from './store.js'
import { createClaudeProvider } from './providers/claude.js'
import { createCodexProvider } from './providers/codex.js'
import { expandHome } from './providers/cli.js'
import { renameWorkspaceInState } from './workspaces.js'

export const name = 'dsh-agents'

const ProviderConfig = z.object({
  enabled: z.boolean().default(true),
  command: z.string().default(''),
  home: z.string().default(''),
})

export const Config = z.object({
  claude: ProviderConfig,
  codex: ProviderConfig,
  turnRetentionMs: z.number().step(1).min(1_000).default(10 * 60_000),
})

const DETECT_TTL_MS = 60_000
const run = promisify(execFile)

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function markdownOf(providerId, session, events) {
  const lines = [`# ${session.title || session.id}`, '']
  if (session.cwd) lines.push(`- cwd: ${session.cwd}`)
  if (session.model) lines.push(`- model: ${session.model}`)
  lines.push(`- provider: ${providerId}`, '')
  for (const event of events) {
    if (event.type === 'user' && event.text) lines.push('## User', '', event.text, '')
    else if (event.type === 'assistant' && event.text) lines.push('## Assistant', '', event.text, '')
    else if (event.type === 'tool' && typeof event.name === 'string') lines.push(`- tool: \`${event.name}\``)
  }
  return lines.join('\n')
}

async function diffOf(cwd) {
  const diff = await run('git', ['-C', cwd, 'diff', '--no-color'], { maxBuffer: 16 * 1024 * 1024 })
  const status = await run('git', ['-C', cwd, 'status', '--porcelain'], { maxBuffer: 16 * 1024 * 1024 })
  const untracked = status.stdout.split('\n').filter(line => line.startsWith('?? ')).map(line => line.slice(3))
  return { diff: diff.stdout, untracked }
}

const CONFIG_KEYS = ['model', 'model_provider', 'approval_policy', 'sandbox_mode', 'profile', 'service_tier']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Config} config
 */
export function apply(ctx, config) {
  const registry = new AgentCliRegistry()
  ctx.provide(REGISTRY_KEY, registry)
  // A turn this plugin drove that finished cleanly leaves its session unread, so
  // the sidebar can lead it with the completion dot until the user opens it.
  const markUnread = ({ providerId, sessionId, status }) => {
    if (status !== 'done' || typeof sessionId !== 'string' || sessionId === '') return
    const state = readState()
    if (setSessionUnread(state, providerId, sessionId, true)) writeState(state)
  }
  const turns = new TurnManager({
    retentionMs: config.turnRetentionMs,
    logger: ctx.logger,
    onSettled: markUnread,
  })
  ctx.effect(() => () => turns.dispose(), 'agent-cli: running turns')

  const mount = provider => ctx.effect(() => {
    const unregister = registry.register(provider)
    return () => {
      unregister()
      provider.dispose?.()
    }
  }, `agent-cli: ${provider.id} provider`)
  if (config.claude.enabled) mount(createClaudeProvider({
    ...config.claude,
    capacity: reportedCapacity(readState(), 'claude'),
    onCapacity: (model, window) => {
      const state = readState()
      state.capacity = { ...state.capacity, claude: { ...state.capacity.claude, [model]: window } }
      writeState(state)
    },
  }))
  if (config.codex.enabled) mount(createCodexProvider(config.codex))

  const detected = new Map()
  async function detect(provider) {
    const cached = detected.get(provider.id)
    if (cached !== undefined && Date.now() - cached.at < DETECT_TTL_MS) return cached.value
    const value = await provider.detect().catch(error => ({ available: false, command: '', error: failure(error).error }))
    detected.set(provider.id, { at: Date.now(), value })
    return value
  }

  function supportsPermissionMode(provider, mode) {
    return (provider.permissionModes ?? []).includes(mode) || (provider.permissionAliases ?? []).includes(mode)
  }

  // Richest tier first: this request, then the session's own saved choice.
  function launchOptions(provider, requested, sessionId) {
    const state = readState()
    const options = mergeLaunchOptions([requested, sessionId === undefined ? undefined : sessionOptions(state, provider.id, sessionId)])
    if (options.permissionMode !== '' && !supportsPermissionMode(provider, options.permissionMode)) {
      throw new Error(`agent-cli: ${provider.id} does not support permission mode "${options.permissionMode}"`)
    }
    return options
  }

  const service = {
    async providers() {
      try {
        const providers = []
        for (const provider of registry.list()) {
          const status = await detect(provider)
          providers.push({
            id: provider.id,
            label: provider.label,
            permissionModes: provider.permissionModes ?? [],
            reasoningEfforts: provider.reasoningEfforts ?? [],
            commands: provider.commands ?? [],
            compact: typeof provider.compact === 'function',
            goal: typeof provider.setGoal === 'function',
            ...status,
          })
        }
        return { ok: true, providers }
      } catch (error) {
        return failure(error)
      }
    },
    async sessions(providerId) {
      try {
        const provider = registry.get(providerId)
        const state = readState()
        const held = new Set(provider.heldSessions === undefined ? [] : await provider.heldSessions())
        const sessions = (await provider.listSessions()).map(summary => ({ ...applyOverlay(summary, state), owned: held.has(summary.id) }))
        sessions.sort((a, b) => b.updatedAt - a.updatedAt)
        return {
          ok: true,
          sessions,
          workspaces: providerWorkspaces(state, providerId),
          workspaceOrder: providerWorkspaceOrder(state, providerId),
          workspaceNames: providerWorkspaceNames(state, providerId),
        }
      } catch (error) {
        return failure(error)
      }
    },
    activeTurns(providerId) {
      try {
        registry.get(providerId)
        return { ok: true, turns: turns.activeByProvider(providerId) }
      } catch (error) {
        return failure(error)
      }
    },
    async models(providerId) {
      try {
        const provider = registry.get(providerId)
        const models = provider.listModels === undefined ? [] : await provider.listModels()
        const commands = provider.listCommands === undefined ? [] : await provider.listCommands()
        const defaults = provider.launchDefaults === undefined ? {} : await provider.launchDefaults().catch(() => ({}))
        return { ok: true, models, commands, defaults }
      } catch (error) {
        return failure(error)
      }
    },
    async transcript(providerId, sessionId, page) {
      try {
        const provider = registry.get(providerId)
        if (page !== undefined && page !== null) {
          const result = await provider.readTranscript(sessionId, page)
          return { ok: true, events: result.events, cursor: result.cursor ?? null, hasEarlier: result.hasEarlier === true }
        }
        const result = await provider.readTranscript(sessionId)
        const state = readState()
        return {
          ok: true,
          session: applyOverlay(result.session, state),
          events: result.events,
          tasks: result.tasks ?? [],
          usage: result.usage ?? null,
          // The session's own choice, not the resolved launch: a session that
          // never chose must keep following the provider default.
          options: sessionOptions(state, provider.id, sessionId),
          activeTurns: turns.activeFor(providerId, sessionId),
          cursor: result.cursor ?? null,
          hasEarlier: result.hasEarlier === true,
        }
      } catch (error) {
        return failure(error)
      }
    },
    async subagents(providerId, sessionId) {
      try {
        const provider = registry.get(providerId)
        const entries = provider.subagentCatalog === undefined ? [] : await provider.subagentCatalog(sessionId)
        return { ok: true, entries }
      } catch (error) {
        return failure(error)
      }
    },
    async subagentTranscript(providerId, parentSessionId, childId, page) {
      try {
        const provider = registry.get(providerId)
        if (provider.readSubagentTranscript === undefined) throw new Error(`agent-cli: ${providerId} has no subagent transcript`)
        if (page !== undefined && page !== null) {
          const result = await provider.readSubagentTranscript(parentSessionId, childId, page)
          return { ok: true, events: result.events, cursor: result.cursor ?? null, hasEarlier: result.hasEarlier === true }
        }
        const result = await provider.readSubagentTranscript(parentSessionId, childId)
        return {
          ok: true,
          session: result.session,
          events: result.events,
          tasks: result.tasks ?? [],
          usage: result.usage ?? null,
          subagent: result.subagent ?? null,
          cursor: result.cursor ?? null,
          hasEarlier: result.hasEarlier === true,
        }
      } catch (error) {
        return failure(error)
      }
    },
    async tasks(providerId, sessionId) {
      try {
        const provider = registry.get(providerId)
        return { ok: true, tasks: provider.tasks === undefined ? [] : await provider.tasks(sessionId) }
      } catch (error) {
        return failure(error)
      }
    },
    taskOutput(providerId, sessionId, taskId) {
      try {
        const provider = registry.get(providerId)
        if (provider.taskOutput === undefined) throw new Error(`agent-cli: ${providerId} has no task output`)
        return { ok: true, ...provider.taskOutput(sessionId, taskId) }
      } catch (error) {
        return failure(error)
      }
    },
    async stopTask(providerId, sessionId, taskId) {
      try {
        const provider = registry.get(providerId)
        if (provider.stopTask === undefined) throw new Error(`agent-cli: ${providerId} cannot stop tasks`)
        return { ok: true, error: await provider.stopTask(sessionId, taskId) }
      } catch (error) {
        return failure(error)
      }
    },
    async closeSession(providerId, sessionId) {
      try {
        const provider = registry.get(providerId)
        if (provider.closeSession === undefined) throw new Error(`agent-cli: ${providerId} cannot close sessions`)
        return { ok: true, ...(await provider.closeSession(sessionId)) }
      } catch (error) {
        return failure(error)
      }
    },
    async compactSession(providerId, sessionId) {
      try {
        const provider = registry.get(providerId)
        const status = await detect(provider)
        if (!status.available) return { ok: false, error: status.error }
        return { ok: true, ...(await turns.compact(provider, sessionId)) }
      } catch (error) {
        return failure(error)
      }
    },
    async goalSession(providerId, sessionId, op, objective) {
      try {
        const provider = registry.get(providerId)
        if (op === 'set') {
          if (typeof objective !== 'string' || objective.trim() === '') return { ok: false, error: 'empty objective' }
          return { ok: true, ...(await turns.goalSet(provider, sessionId, objective.trim())) }
        }
        if (op === 'get') return { ok: true, goal: (await provider.getGoal(sessionId)).goal ?? null }
        if (op === 'clear') return { ok: true, ...(await provider.clearGoal(sessionId)) }
        return { ok: false, error: `agent-cli: unknown goal op "${op}"` }
      } catch (error) {
        return failure(error)
      }
    },
    async compactionSummary(providerId, sessionId, boundaryId) {
      try {
        const provider = registry.get(providerId)
        if (provider.compactionSummary === undefined) return { ok: false, error: 'unavailable' }
        const markdown = await provider.compactionSummary(sessionId, boundaryId)
        return markdown === null ? { ok: false, error: 'notFound' } : { ok: true, markdown }
      } catch (error) {
        return failure(error)
      }
    },
    async mcpSession(providerId, sessionId, cwd, op, payload) {
      try {
        const provider = registry.get(providerId)
        const manage = name => {
          if (provider[name] === undefined) { const error = new Error(`agent-cli: ${providerId} cannot manage MCP`); error.code = 'unsupported'; throw error }
          return provider[name]
        }
        if (op === 'status') return { ok: true, ...(await manage('mcpStatus')(sessionId, cwd)) }
        if (op === 'reconnect') return { ok: true, result: await manage('mcpReconnect')(sessionId, cwd, payload?.name) }
        if (op === 'toggle') return { ok: true, result: await manage('mcpToggle')(sessionId, cwd, payload?.name, payload?.enabled === true) }
        if (op === 'add') return { ok: true, result: await manage('mcpAdd')(sessionId, cwd, payload?.name, payload?.cfg, payload?.scope) }
        if (op === 'remove') return { ok: true, result: await manage('mcpRemove')(sessionId, cwd, payload?.name, payload?.scope) }
        return { ok: false, error: `agent-cli: unknown mcp op "${op}"` }
      } catch (error) {
        return { ...failure(error), ...(typeof error?.code === 'string' ? { code: error.code } : {}) }
      }
    },
    async auditSession(providerId, sessionId, cwd, op, payload) {
      try {
        const provider = registry.get(providerId)
        const need = (name, action) => {
          if (typeof provider[name] !== 'function') {
            const error = new Error(`agent-cli: ${providerId} cannot ${action}`)
            error.code = 'unsupported'
            throw error
          }
          return provider[name].bind(provider)
        }
        if (op === 'status') return { ok: true, ...(await need('auditStatus', 'review MCP and hooks')(sessionId, cwd)) }
        if (op === 'trust') return { ok: true, result: await need('auditTrust', 'trust this workspace')(sessionId, cwd) }
        if (op === 'mcp') return { ok: true, result: await need('auditMcp', 'review MCP servers')(sessionId, cwd, payload?.name, payload?.approved === true) }
        if (op === 'hook') return { ok: true, result: await need('auditHook', 'review hooks')(sessionId, cwd, payload?.key, payload?.trusted === true) }
        return { ok: false, error: `agent-cli: unknown audit op "${op}"` }
      } catch (error) {
        return { ...failure(error), ...(typeof error?.code === 'string' ? { code: error.code } : {}) }
      }
    },
    async reviewSession(providerId, sessionId, cwd, target) {
      try {
        const provider = registry.get(providerId)
        const status = await detect(provider)
        if (!status.available) throw new Error(status.error ?? `${provider.label} is not available`)
        if (!existsSync(cwd)) throw new Error(`agent-cli: working directory does not exist: ${cwd}`)
        const started = await turns.review(provider, sessionId, target)
        return { ok: true, ...started }
      } catch (error) {
        return failure(error)
      }
    },
    async commandSession(providerId, sessionId, cwd, op, arg) {
      try {
        const provider = registry.get(providerId)
        const need = name => {
          if (typeof provider[name] !== 'function') {
            const error = new Error(`agent-cli: ${providerId} does not support ${op}`)
            error.code = 'unsupported'
            throw error
          }
          return provider[name].bind(provider)
        }
        if (op === 'fork') return { ok: true, ...(await need('forkThread')(sessionId)) }
        if (op === 'archive') return { ok: true, ...(await need('archiveThread')(sessionId)) }
        if (op === 'delete') return { ok: true, ...(await need('deleteThread')(sessionId)) }
        if (op === 'unarchive') return { ok: true, ...(await need('unarchiveThread')(sessionId)) }
        if (op === 'skills') return { ok: true, skills: await need('listSkills')(sessionId, cwd) }
        if (op === 'apps') return { ok: true, apps: await need('listApps')(sessionId) }
        if (op === 'plugins') return { ok: true, plugins: await need('listPlugins')(sessionId, cwd) }
        if (op === 'mcp') return { ok: true, ...(await need('mcpStatus')(sessionId)) }
        if (op === 'usage') {
          const usage = await need('accountUsage')(sessionId)
          return { ok: true, summary: usage.summary ?? null, threadUsage: usage.threadUsage ?? null }
        }
        if (op === 'config') {
          const config = await need('readConfig')(sessionId, cwd)
          const summary = CONFIG_KEYS.filter(key => config[key] !== undefined && config[key] !== null).map(key => `${key}=${JSON.stringify(config[key])}`).join(' · ')
          return { ok: true, summary: summary === '' ? 'default' : summary }
        }
        if (op === 'logout') return { ok: true, ...(await need('logout')()) }
        if (op === 'rollout') {
          const path = need('rolloutPath')(sessionId)
          return { ok: true, path }
        }
        if (op === 'export') {
          let page = await provider.readTranscript(sessionId)
          const { session } = page
          let events = page.events
          const seen = new Set()
          while (page.hasEarlier === true && page.cursor != null) {
            const key = `${page.cursor.offset}:${page.cursor.aligned}`
            if (seen.has(key)) break
            seen.add(key)
            page = await provider.readTranscript(sessionId, { before: page.cursor })
            events = [...page.events, ...events]
          }
          const path = join(cwd, `${providerId}-export-${stamp()}.md`)
          writeFileSync(path, markdownOf(providerId, session, events))
          return { ok: true, path }
        }
        if (op === 'diff') {
          const { diff, untracked } = await diffOf(cwd)
          const path = join(cwd, `${providerId}-diff-${stamp()}.patch`)
          const text = `${diff}${untracked.length === 0 ? '' : `\n# untracked\n${untracked.map(name => `?? ${name}`).join('\n')}\n`}`
          writeFileSync(path, text)
          return { ok: true, path, lines: text.split('\n').length }
        }
        if (op === 'cd') {
          const raw = String(arg ?? '').trim()
          if (raw === '') throw new Error('agent-cli: a directory is required')
          const target = expandHome(raw)
          const path = resolve(cwd, target)
          if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`agent-cli: not a directory: ${path}`)
          return { ok: true, cwd: path }
        }
        return { ok: false, error: `agent-cli: unknown command op "${op}"` }
      } catch (error) {
        return { ...failure(error), ...(typeof error?.code === 'string' ? { code: error.code } : {}) }
      }
    },
    async startTurn(providerId, request) {
      try {
        const provider = registry.get(providerId)
        const status = await detect(provider)
        if (!status.available) throw new Error(status.error ?? `${provider.label} is not available`)
        const options = launchOptions(provider, request?.options, request?.sessionId)
        const images = (request?.images ?? []).map(image => {
          const stored = readUpload(image?.id)
          return { id: image.id, mediaType: stored.mediaType }
        })
        const started = await turns.start(provider, { ...request, images, options })
        return { ok: true, ...started }
      } catch (error) {
        return failure(error)
      }
    },
    pollTurn(turnId, afterSeq) {
      try {
        return { ok: true, ...turns.poll(turnId, afterSeq) }
      } catch (error) {
        return failure(error)
      }
    },
    async steerTurn(turnId, request) {
      try {
        const images = (request?.images ?? []).map(image => {
          const stored = readUpload(image?.id)
          return { id: image.id, mediaType: stored.mediaType }
        })
        return { ok: true, ...await turns.steer(turnId, { ...request, images }) }
      } catch (error) {
        return { ...failure(error), ...(typeof error?.code === 'string' ? { code: error.code } : {}) }
      }
    },
    cancelTurn(turnId) {
      try {
        return turns.cancel(turnId)
      } catch (error) {
        return failure(error)
      }
    },
    answerApproval(turnId, requestId, decision) {
      try {
        return turns.answer(turnId, requestId, decision)
      } catch (error) {
        return failure(error)
      }
    },
    answerQuestion(turnId, requestId, answers) {
      try {
        return turns.answerQuestion(turnId, requestId, answers)
      } catch (error) {
        return failure(error)
      }
    },
    async renameSession(providerId, sessionId, title) {
      try {
        const provider = registry.get(providerId)
        if (typeof title !== 'string') throw new Error('agent-cli: title must be a string')
        if (typeof sessionId !== 'string' || sessionId === '') throw new Error('agent-cli: renaming a session needs a session')
        if (typeof provider.renameSession !== 'function') {
          const error = new Error(`agent-cli: ${providerId} cannot rename sessions`)
          error.code = 'unsupported'
          throw error
        }
        return { ok: true, ...(await provider.renameSession(sessionId, title)) }
      } catch (error) {
        return { ...failure(error), ...(typeof error?.code === 'string' ? { code: error.code } : {}) }
      }
    },
    markSessionRead(providerId, sessionId) {
      try {
        registry.get(providerId)
        if (typeof sessionId !== 'string' || sessionId === '') throw new Error('agent-cli: reading a session needs a session')
        const state = readState()
        if (setSessionUnread(state, providerId, sessionId, false)) writeState(state)
        return { ok: true }
      } catch (error) {
        return failure(error)
      }
    },
    addWorkspace(providerId, path) {
      try {
        registry.get(providerId)
        if (typeof path !== 'string' || path.trim() === '') throw new Error('agent-cli: workspace path must be a non-empty string')
        const dir = resolve(path.trim())
        if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`agent-cli: not a directory: ${dir}`)
        const state = readState()
        const workspaces = providerWorkspaces(state, providerId)
        if (!workspaces.some(entry => entry.path === dir)) workspaces.push({ path: dir, addedAt: Date.now() })
        state.workspaces[providerId] = workspaces
        writeState(state)
        return { ok: true, workspaces }
      } catch (error) {
        return failure(error)
      }
    },
    removeWorkspace(providerId, path) {
      try {
        registry.get(providerId)
        const dir = resolve(String(path ?? ''))
        const state = readState()
        const workspaces = providerWorkspaces(state, providerId).filter(entry => entry.path !== dir)
        state.workspaces[providerId] = workspaces
        writeState(state)
        return { ok: true, workspaces }
      } catch (error) {
        return failure(error)
      }
    },
    reorderWorkspaces(providerId, paths) {
      try {
        registry.get(providerId)
        if (!Array.isArray(paths)) throw new Error('agent-cli: workspace order must be an array of paths')
        const state = readState()
        state.workspaceOrder[providerId] = normalizeWorkspaceOrder(paths)
        writeState(state)
        return { ok: true, workspaceOrder: state.workspaceOrder[providerId] }
      } catch (error) {
        return failure(error)
      }
    },
    async renameWorkspace(providerId, path, name) {
      try {
        const provider = registry.get(providerId)
        const state = readState()
        const result = await renameWorkspaceInState(state, providerId, path, name, async () => {
          const sessions = typeof provider.listSessions === 'function'
            ? await provider.listSessions().catch(() => [])
            : []
          return sessions.map(row => row.cwd)
        })
        if (result.changed) writeState(state)
        return { ok: true, name: result.title, workspaceNames: result.names }
      } catch (error) {
        return { ...failure(error), ...(typeof error?.code === 'string' ? { code: error.code } : {}) }
      }
    },
    /**
     * Record the launch options one session chose for itself. A patch value of ''
     * clears that option, leaving the CLI default to decide.
     */
    saveSessionOptions(providerId, sessionId, patch) {
      try {
        const provider = registry.get(providerId)
        if (typeof sessionId !== 'string' || sessionId === '') throw new Error('agent-cli: session options need a session')
        if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('agent-cli: session options must be an object')
        const state = readState()
        const next = { ...sessionOptions(state, providerId, sessionId) }
        for (const key of Object.keys(next)) {
          const value = patch[key]
          if (value !== undefined) next[key] = typeof value === 'string' ? value.trim() : ''
        }
        if (next.permissionMode !== '' && !supportsPermissionMode(provider, next.permissionMode)) {
          throw new Error(`agent-cli: ${provider.id} does not support permission mode "${next.permissionMode}"`)
        }
        const key = overlayKey(providerId, sessionId)
        if (Object.values(next).every(value => value === '')) delete state.settings.sessions[key]
        else state.settings.sessions[key] = next
        writeState(state)
        return { ok: true, options: next }
      } catch (error) {
        return failure(error)
      }
    },
  }
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: NAMESPACE, namespace: NAMESPACE }),
  })
  ctx.provide(NAMESPACE, service)

  // Pasted images ride the connection's HTTP carrier: the Remote JSON uplink
  // is capped at 256 KiB, far below a screenshot.
  ctx.inject(['connection'], connectionCtx => {
    const connection = connectionCtx.get('connection')
    if (connection === undefined) return
    const json = (body, status = 200) => Response.json(body, { status })
    const disposers = [
      connection.fetch.register({
        path: '/api/agent-cli.upload',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async request => {
          try {
            const mediaType = new URL(request.url).searchParams.get('mediaType') ?? ''
            const bytes = new Uint8Array(await request.arrayBuffer())
            return json({ ok: true, id: saveUpload(mediaType, bytes), mediaType, size: bytes.byteLength })
          } catch (error) {
            return json(failure(error), 400)
          }
        },
      }),
      connection.fetch.register({
        path: '/api/agent-cli.attachment',
        methods: ['GET', 'HEAD'],
        requestBody: 'buffered',
        fetch: async request => {
          const id = new URL(request.url).searchParams.get('id') ?? ''
          const file = uploadPath(id)
          if (file === null || !existsSync(file)) return json({ ok: false, error: 'unknown attachment' }, 404)
          return serveMedia(request, file, mediaTypeOf(id), { cacheControl: 'private, max-age=86400' })
        },
      }),
      connection.fetch.register({
        path: '/api/agent-cli.media',
        methods: ['GET', 'HEAD'],
        requestBody: 'buffered',
        fetch: async request => {
          const params = new URL(request.url).searchParams
          const raw = params.get('path') ?? ''
          const cwd = params.get('cwd') ?? ''
          if (raw === '' || raw.includes('\0')) return json({ ok: false, error: 'path required' }, 400)
          let file
          if (isAbsolute(raw)) file = resolve(raw)
          else if (cwd !== '' && !cwd.includes('\0') && isAbsolute(cwd)) file = resolve(cwd, raw)
          else return json({ ok: false, error: 'absolute path required' }, 400)
          const mediaType = mediaTypeOfPath(file)
          if (mediaType === undefined) return json({ ok: false, error: 'unsupported media type' }, 415)
          try {
            if (!statSync(file).isFile()) return json({ ok: false, error: 'not found' }, 404)
          } catch {
            return json({ ok: false, error: 'not found' }, 404)
          }
          return serveMedia(request, file, mediaType)
        },
      }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  })

  ctx.inject(['typert'], typertCtx => {
    const typert = typertCtx.get('typert')
    if (typert === undefined) return
    return typert.register({
      package: PACKAGE,
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: INVOCATIONS,
    })
  })
}
