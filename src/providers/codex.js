import { createReadStream, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { capture, expandHome, resolveCommand, versionOf } from './cli.js'
import { tailText } from './files.js'
import { JsonRpcClient } from './jsonrpc.js'
import { codexItemToEvent, codexThreadSummary, codexTurnToEvents, mergeCodexTasks, parseBase64Media, tasksFromCodexItems } from './codex-format.js'
import { messageOf } from '../remote.js'
import { readUpload } from '../uploads.js'

const PERMISSION_MODES = ['ask-for-approval', 'approve-for-me', 'full-access', 'read-only']
const PERMISSION_OVERRIDES = {
  'ask-for-approval': { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
  'approve-for-me': { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' },
  'full-access': { sandbox: 'danger-full-access', approvalPolicy: 'never' },
  'read-only': { sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
}
// Approval-only ids saved before the permission-profile picker stay launchable.
const PERMISSION_ALIASES = {
  untrusted: { approvalPolicy: 'untrusted' },
  'on-request': { approvalPolicy: 'on-request' },
  never: { approvalPolicy: 'never' },
}
const SANDBOX_POLICIES = {
  'read-only': { type: 'readOnly' },
  'workspace-write': { type: 'workspaceWrite' },
  'danger-full-access': { type: 'dangerFullAccess' },
}

function permissionModeFromConfig(config) {
  const approval = config.approval_policy ?? 'on-request'
  const sandbox = config.sandbox_mode ?? 'workspace-write'
  if (sandbox === 'danger-full-access' && approval === 'never') return 'full-access'
  if (sandbox === 'read-only') return 'read-only'
  if (sandbox === 'workspace-write' && approval === 'on-request') return config.approvals_reviewer === 'auto_review' ? 'approve-for-me' : 'ask-for-approval'
  return undefined
}
const LIST_PAGE = 200
const LIST_MAX_PAGES = 10
const TURNS_PAGE = 10
const REFRESH_MAX_PAGES = 8
const TASK_TURNS = 2
const TASK_ITEM_LIMIT = 100
const TASK_ITEM_MAX_PAGES = 20
const TASK_ITEM_TYPES = new Set(['commandExecution', 'collabAgentToolCall', 'subAgentActivity'])
const SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer']
const ALL_SOURCE_KINDS = [...SOURCE_KINDS, 'subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown']

const AUDIO_PREFIX = 64
const AUDIO_CACHE_LIMIT = 8

function hasReasoningText(parts) {
  return Array.isArray(parts) && parts.some(part => typeof part === 'string' && part.trim() !== '')
}

function needsAudioRecovery(turns) {
  for (const turn of turns) {
    for (const item of turn?.items ?? []) {
      if (item?.type === 'commandExecution' && parseBase64Media(item.aggregatedOutput) !== undefined) return true
    }
  }
  return false
}

function recoverAudioTurns(turns, index) {
  if (index.size === 0) return turns
  return turns.map(turn => {
    const items = turn?.items
    if (!Array.isArray(items)) return turn
    let changed = false
    const next = items.map(item => {
      if (item?.type !== 'commandExecution' || typeof item.aggregatedOutput !== 'string') return item
      const parsed = parseBase64Media(item.aggregatedOutput)
      if (parsed === undefined || parsed.head.length < AUDIO_PREFIX) return item
      const candidates = index.get(parsed.head.slice(0, AUDIO_PREFIX))
      if (candidates === undefined) return item
      const full = candidates.find(candidate => candidate.startsWith(parsed.head) && (parsed.tail === undefined || candidate.endsWith(parsed.tail)))
      if (full === undefined || full === item.aggregatedOutput) return item
      changed = true
      return { ...item, aggregatedOutput: full }
    })
    return changed ? { ...turn, items: next } : turn
  })
}

function fileChangeUpdate(previous, params, ts) {
  const id = params.itemId
  if (typeof id !== 'string' || id === '') return undefined
  const changes = Array.isArray(params.changes) ? params.changes : []
  const mapped = codexItemToEvent({ type: 'fileChange', id, changes }, previous?.ts ?? ts, false)
  return mapped === undefined ? undefined : mergeTurnEvent(previous, mapped)
}

function mergeTurnEvent(previous, event) {
  if (previous === undefined) return event
  if (event.type === 'thinking' && previous.type === 'thinking' && event.text === '') {
    return { ...previous, ...event, text: previous.text ?? '' }
  }
  return { ...previous, ...event }
}

// Codex's TUI owns its slash commands; the app-server transport never parses
// them. Keep the full client-side catalog so every command is answered.
const COMMANDS = [
  ['model', 'choose what model and reasoning effort to use'],
  ['presets', 'run or save reusable prompts and slash commands'],
  ['daybreak', 'turn Daybreak on or off'],
  ['ide', 'include current selection, open files, and other context from your IDE'],
  ['permissions', 'choose what Codex is allowed to do'],
  ['keymap', 'remap TUI shortcuts'],
  ['vim', 'toggle Vim mode for the composer'],
  ['setup-default-sandbox', 'set up elevated agent sandbox'],
  ['experimental', 'toggle experimental features'],
  ['approve', 'approve one retry of a recent auto-review denial'],
  ['memories', 'configure memory use and generation'],
  ['skills', 'use skills to improve how Codex performs specific tasks'],
  ['import', 'import setup, this project, and recent chats from Claude'],
  ['hooks', 'view and manage lifecycle hooks'],
  ['review', 'review my current changes and find issues'],
  ['rename', 'rename the current thread'],
  ['new', 'start a new chat during a conversation'],
  ['archive', 'archive this session'],
  ['delete', 'permanently delete this session'],
  ['resume', 'resume a saved chat'],
  ['fork', 'fork the current chat'],
  ['worktree', 'start or continue a conversation in a new worktree'],
  ['app', 'continue this session in the Desktop app'],
  ['init', 'create an AGENTS.md file with instructions for Codex'],
  ['compact', 'summarize conversation to prevent hitting the context limit'],
  ['config', 'configure Codex preferences'],
  ['recap', 'summarize the current conversation now'],
  ['plan', 'switch to Plan mode'],
  ['voice', 'start or stop voice; use /voice settings to choose a voice'],
  ['goal', 'set or view the goal for a long-running task'],
  ['agents', 'open the agent command center'],
  ['side', 'start a side conversation'],
  ['btw', 'start a side conversation'],
  ['copy', 'copy the last response or part of it'],
  ['export', 'export the conversation as markdown'],
  ['raw', 'toggle raw scrollback mode for copy-friendly terminal selection'],
  ['tui', 'choose the TUI mode for the next launch'],
  ['diff', 'show git diff (including untracked files)'],
  ['mention', 'mention a file'],
  ['status', 'show current session configuration and token usage'],
  ['daemon', 'manage the local background server'],
  ['rc', 'manage remote control for the local background server'],
  ['warnings', 'view retained warnings and diagnostic details'],
  ['cd', 'change the current working directory'],
  ['pwd', 'show the current working directory'],
  ['usage', 'view account usage or use a usage limit reset'],
  ['debug-config', 'show config layers and requirement sources for debugging'],
  ['title', 'configure which items appear in the terminal title'],
  ['statusline', 'configure which items appear in the status line'],
  ['theme', 'choose a syntax highlighting theme'],
  ['pets', 'choose or hide the terminal pet'],
  ['mcp', 'list MCP tools'],
  ['apps', 'manage apps'],
  ['plugins', 'browse plugins'],
  ['logout', 'log out of Codex'],
  ['quit', 'exit Codex'],
  ['exit', 'exit Codex'],
  ['feedback', 'send logs to maintainers or save a ZIP'],
  ['ps', 'list background terminals'],
  ['stop', 'stop all background terminals'],
  ['clear', 'clear the terminal and start a new chat'],
  ['subagents', "switch between this session's subagents"],
].map(([name, description]) => ({ name, description }))

function permissionOverrides(options) {
  return PERMISSION_OVERRIDES[options?.permissionMode] ?? PERMISSION_ALIASES[options?.permissionMode]
}

function launchParams(options) {
  const params = { ...permissionOverrides(options) }
  if (options?.model) params.model = options.model
  return params
}

// thread/resume drops permission overrides on Codex 0.172; per-turn params are honored.
function turnParams(options) {
  const overrides = permissionOverrides(options) ?? {}
  const params = {}
  if (overrides.approvalPolicy !== undefined) params.approvalPolicy = overrides.approvalPolicy
  if (overrides.approvalsReviewer !== undefined) params.approvalsReviewer = overrides.approvalsReviewer
  if (overrides.sandbox !== undefined) params.sandboxPolicy = SANDBOX_POLICIES[overrides.sandbox]
  if (options?.model) params.model = options.model
  return params
}

/**
 * Codex provider over one shared `codex app-server` (JSON-RPC stdio). Threads
 * are listed/read through the server's own API and turns run through
 * thread/resume + turn/start, so both legacy and paginated histories render
 * the same way. No instructions, config or personality overrides are sent;
 * turns request reasoning summaries so the thinking row can render.
 * @param {{ command: string, home: string }} config
 * @returns {import('../registry.js').AgentCliProvider}
 */
export function createCodexProvider(config) {
  const commandName = config.command || 'codex'
  const home = config.home ? expandHome(config.home) : undefined
  let client
  let starting
  const routers = new Map()
  const turnIds = new Map()
  const threadUsage = new Map()
  const threadTasks = new Map()
  const threadTaskItems = new Map()
  const threadEvidence = new Map()
  const processItems = new Map()
  const ownThreads = new Set()
  const loadedThreads = new Set()
  const liveThreads = new Map()
  const watchedThreads = new Set()
  const watchTimers = new Map()

  function rolloutFile(id, knownPath) {
    if (typeof knownPath === 'string' && knownPath !== '' && existsSync(knownPath)) return knownPath
    const root = join(home ?? join(homedir(), '.codex'), 'sessions')
    if (!existsSync(root)) return undefined
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(`-${id}.jsonl`)) return join(entry.parentPath ?? entry.path, entry.name)
    }
    return undefined
  }

  const audioIndexes = new Map()

  function audioIndexFor(file) {
    let info
    try { info = statSync(file) } catch { return Promise.resolve(new Map()) }
    const cached = audioIndexes.get(file)
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.loading
    const loading = (async () => {
      const index = new Map()
      try {
        const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
        for await (const line of lines) {
          if (!line.includes('input_audio') && !line.includes('inputAudio')) continue
          let record
          try { record = JSON.parse(line) } catch { continue }
          const output = record?.type === 'response_item' ? record.payload?.output : undefined
          if (!Array.isArray(output)) continue
          for (const part of output) {
            if (part === null || typeof part !== 'object') continue
            const type = String(part.type ?? '').toLowerCase()
            if (type !== 'input_audio' && type !== 'audio' && type !== 'inputaudio') continue
            const url = part.audio_url ?? part.audioUrl ?? part.url
            if (typeof url !== 'string') continue
            const comma = url.indexOf(',')
            const b64 = url.startsWith('data:') && comma !== -1 ? url.slice(comma + 1) : url
            if (b64.length < AUDIO_PREFIX) continue
            const key = b64.slice(0, AUDIO_PREFIX)
            const list = index.get(key)
            if (list === undefined) index.set(key, [b64])
            else if (!list.includes(b64)) list.push(b64)
          }
        }
      } catch {}
      return index
    })()
    if (audioIndexes.size >= AUDIO_CACHE_LIMIT) {
      const oldest = audioIndexes.keys().next().value
      if (oldest !== undefined) audioIndexes.delete(oldest)
    }
    audioIndexes.set(file, { mtimeMs: info.mtimeMs, size: info.size, loading })
    return loading
  }

  async function withRolloutAudio(threadId, turns, knownPath) {
    if (!needsAudioRecovery(turns)) return turns
    const file = rolloutFile(threadId, knownPath)
    if (file === undefined) return turns
    return recoverAudioTurns(turns, await audioIndexFor(file))
  }

  // Reopened threads have no live token report; the rollout's last token_count carries the same buckets.
  function diskUsage(id, knownPath) {
    const file = rolloutFile(id, knownPath)
    if (file === undefined) return undefined
    let info
    for (const line of tailText(file, 256 * 1024).text.split('\n')) {
      let record
      try { record = JSON.parse(line) } catch { continue }
      const payload = record.type === 'event_msg' ? record.payload : record
      if (payload?.type === 'token_count' && payload.info !== undefined) info = payload.info
    }
    const total = info?.total_token_usage
    if (total === undefined) return undefined
    return {
      inputTokens: Math.max(0, (total.input_tokens ?? 0) - (total.cached_input_tokens ?? 0)),
      outputTokens: total.output_tokens ?? 0,
      cacheReadTokens: total.cached_input_tokens ?? 0,
      cacheWriteTokens: total.cache_write_input_tokens ?? 0,
      contextTokens: info.last_token_usage?.total_tokens ?? 0,
      capacity: info.model_context_window ?? null,
    }
  }

  // The app-server reports threads it holds loaded as active; for threads this
  // plugin drove that is our own turn, not another process holding the session.
  function summary(thread) {
    const row = codexThreadSummary(thread)
    return loadedThreads.has(thread.id) ? { ...row, live: undefined } : row
  }

  function route(threadId) {
    return routers.get(threadId)
  }

  function cancelWatchTimer(threadId) {
    const timer = watchTimers.get(threadId)
    if (timer !== undefined) {
      clearTimeout(timer)
      watchTimers.delete(threadId)
    }
  }

  function resetLiveThreads() {
    for (const timer of watchTimers.values()) clearTimeout(timer)
    watchTimers.clear()
    watchedThreads.clear()
    liveThreads.clear()
  }

  function scheduleLiveRelease(threadId) {
    if (!watchedThreads.has(threadId) || watchTimers.has(threadId)) return
    const timer = setTimeout(() => {
      watchTimers.delete(threadId)
      if (!watchedThreads.delete(threadId)) return
      liveThreads.delete(threadId)
      const rpc = client
      if (rpc !== undefined && !rpc.closed) void rpc.request('thread/unsubscribe', { threadId }).catch(() => {})
    }, 4000)
    timer.unref?.()
    watchTimers.set(threadId, timer)
  }

  async function watchThread(rpc, threadId) {
    if (watchedThreads.has(threadId) || routers.has(threadId) || loadedThreads.has(threadId)) return
    watchedThreads.add(threadId)
    cancelWatchTimer(threadId)
    try {
      await rpc.request('thread/resume', { threadId, excludeTurns: true }, { timeoutMs: 60_000 })
    } catch {
      watchedThreads.delete(threadId)
      liveThreads.delete(threadId)
    }
  }

  function ensureLiveTurn(threadId, turnId) {
    let state = liveThreads.get(threadId)
    if (state === undefined) {
      state = { turns: new Map() }
      liveThreads.set(threadId, state)
    }
    const id = typeof turnId === 'string' && turnId !== '' ? turnId : 'live'
    let turn = state.turns.get(id)
    if (turn === undefined) {
      turn = { id, status: 'inProgress', items: new Map() }
      state.turns.set(id, turn)
    }
    return turn
  }

  function liveEntryOf(turn, item, startedAtMs) {
    const id = item.id ?? `${item.type ?? 'item'}:${startedAtMs ?? Date.now()}`
    const existing = turn.items.get(id)
    const entry = existing ?? { item: {}, startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : Date.now() }
    entry.item = { ...entry.item, ...item }
    if (Number.isFinite(startedAtMs) && entry.startedAtMs === undefined) entry.startedAtMs = startedAtMs
    if (item.type === 'agentMessage' && entry.text === undefined) entry.text = item.text ?? ''
    if (item.type === 'commandExecution' && entry.output === undefined) entry.output = item.aggregatedOutput ?? ''
    turn.items.set(id, entry)
    if (turn.startedAt === undefined && Number.isFinite(entry.startedAtMs)) turn.startedAt = entry.startedAtMs / 1000
    return { id, entry }
  }

  function liveItemOf(entry) {
    const item = { ...entry.item }
    if (item.type === 'reasoning') {
      if (entry.summaryText !== undefined && (!entry.completed || !hasReasoningText(item.summary))) item.summary = [entry.summaryText]
      if (entry.contentText !== undefined && (!entry.completed || !hasReasoningText(item.content))) item.content = [entry.contentText]
    }
    if (entry.startedAtMs !== undefined) item.startedAtMs = item.startedAtMs ?? entry.startedAtMs
    if (entry.completed) {
      if (entry.completedAtMs !== undefined) item.completedAtMs = item.completedAtMs ?? entry.completedAtMs
      return item
    }
    if (item.type === 'agentMessage' && entry.text !== undefined) item.text = entry.text
    if (item.type === 'commandExecution' && entry.output !== undefined) item.aggregatedOutput = entry.output
    return item
  }

  function onLiveNotification(method, params) {
    const threadId = params.threadId
    if (typeof threadId !== 'string' || !watchedThreads.has(threadId)) return
    if (method === 'turn/started') {
      cancelWatchTimer(threadId)
      const turn = ensureLiveTurn(threadId, params.turn?.id)
      if (params.turn?.status !== undefined) turn.status = params.turn.status
      if (Number.isFinite(params.turn?.startedAt)) turn.startedAt = params.turn.startedAt
      return
    }
    if (method === 'turn/completed') {
      const turn = ensureLiveTurn(threadId, params.turn?.id)
      turn.status = params.turn?.status ?? 'completed'
      if (Number.isFinite(params.turn?.completedAt)) turn.completedAt = params.turn.completedAt
      else if (Number.isFinite(params.turn?.durationMs) && turn.startedAt !== undefined) turn.completedAt = turn.startedAt + params.turn.durationMs / 1000
      else turn.completedAt = Date.now() / 1000
      const error = params.turn?.error
      if (typeof error === 'string') turn.error = error
      else if (typeof error?.message === 'string') turn.error = error.message
      scheduleLiveRelease(threadId)
      return
    }
    if (method === 'item/started') {
      if (params.item === undefined || params.item === null) return
      cancelWatchTimer(threadId)
      const turn = ensureLiveTurn(threadId, params.turnId)
      const { entry } = liveEntryOf(turn, params.item, params.startedAtMs)
      if (!entry.completed) entry.item = { ...entry.item, ...params.item }
      return
    }
    if (method === 'item/completed') {
      if (params.item === undefined || params.item === null) return
      const turn = ensureLiveTurn(threadId, params.turnId)
      const { entry } = liveEntryOf(turn, params.item, params.startedAtMs)
      entry.item = { ...entry.item, ...params.item }
      entry.completed = true
      entry.completedAtMs = Number.isFinite(params.completedAtMs) ? params.completedAtMs : Date.now()
      if (entry.item.type === 'agentMessage') entry.text = entry.item.text ?? entry.text
      if (entry.item.type === 'commandExecution') entry.output = entry.item.aggregatedOutput ?? entry.output
      return
    }
    if (method === 'item/agentMessage/delta') {
      const turn = ensureLiveTurn(threadId, params.turnId)
      const id = params.itemId
      if (typeof id !== 'string') return
      let entry = turn.items.get(id)
      if (entry === undefined) entry = liveEntryOf(turn, { type: 'agentMessage', id, text: '' }, Date.now()).entry
      entry.text = (entry.text ?? entry.item.text ?? '') + (params.delta ?? '')
      entry.item.text = entry.text
      return
    }
    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const turn = ensureLiveTurn(threadId, params.turnId)
      const id = params.itemId
      if (typeof id !== 'string') return
      let entry = turn.items.get(id)
      if (entry === undefined) entry = liveEntryOf(turn, { type: 'reasoning', id, summary: [], content: [] }, Date.now()).entry
      if (method === 'item/reasoning/summaryTextDelta') entry.summaryText = (entry.summaryText ?? '') + (params.delta ?? '')
      else entry.contentText = (entry.contentText ?? '') + (params.delta ?? '')
      return
    }
    if (method === 'item/commandExecution/outputDelta') {
      const state = liveThreads.get(threadId)
      if (state === undefined) return
      const text = params.delta !== undefined
        ? String(params.delta)
        : Buffer.from(params.deltaBase64 ?? '', 'base64').toString('utf8')
      for (const turn of state.turns.values()) {
        if (params.turnId !== undefined && turn.id !== params.turnId) continue
        let entry = typeof params.itemId === 'string' ? turn.items.get(params.itemId) : undefined
        if (entry === undefined && params.processId !== undefined) {
          for (const candidate of turn.items.values()) {
            if (candidate.item.processId === params.processId) { entry = candidate; break }
          }
        }
        if (entry === undefined) continue
        entry.output = (entry.output ?? entry.item.aggregatedOutput ?? '') + text
        entry.item.aggregatedOutput = entry.output
      }
      return
    }
    if (method === 'thread/tokenUsage/updated' && params.tokenUsage !== undefined) {
      threadUsage.set(threadId, usageFromReport(params.tokenUsage))
    }
  }

  function mergeLiveTurns(persistedTurns, state) {
    const out = [...persistedTurns]
    for (const live of state.turns.values()) {
      const persisted = live.id === 'live' ? undefined : persistedTurns.find(turn => turn.id === live.id)
      const items = new Map()
      for (const item of persisted?.items ?? []) if (item.id !== undefined) items.set(item.id, item)
      for (const entry of live.items.values()) {
        const item = liveItemOf(entry)
        if (item.id === undefined) continue
        const persistedItem = items.get(item.id)
        if (persistedItem === undefined) {
          items.set(item.id, item)
        } else if (item.type === 'reasoning' && persistedItem.type === 'reasoning' && !hasReasoningText(persistedItem.summary) && !hasReasoningText(persistedItem.content)) {
          const summary = hasReasoningText(item.summary) ? item.summary : persistedItem.summary
          const content = hasReasoningText(item.content) ? item.content : persistedItem.content
          if (hasReasoningText(summary) || hasReasoningText(content)) items.set(item.id, { ...persistedItem, summary, content })
        }
      }
      const extra = (persisted?.items ?? []).filter(item => item.id === undefined)
      if (persisted !== undefined) {
        const terminal = persisted.status !== undefined && persisted.status !== 'inProgress'
        const status = terminal ? persisted.status : (live.status ?? persisted.status)
        const completedAt = persisted.completedAt ?? (status !== 'inProgress' ? live.completedAt : undefined)
        const error = persisted.error ?? live.error
        const index = out.indexOf(persisted)
        out[index] = {
          ...persisted,
          status,
          items: [...items.values(), ...extra],
          ...(completedAt !== undefined ? { completedAt } : {}),
          ...(error !== undefined ? { error } : {}),
        }
        continue
      }
      if (items.size === 0 && live.status === undefined) continue
      const stamps = [...items.values()].map(item => item.startedAtMs).filter(Number.isFinite)
      const startedAt = live.startedAt ?? (stamps.length > 0 ? Math.min(...stamps) / 1000 : undefined)
      const terminal = live.status !== 'inProgress'
      out.push({
        id: live.id === 'live' ? `live:${startedAt ?? 0}` : live.id,
        status: live.status ?? 'inProgress',
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(terminal && live.completedAt !== undefined ? { completedAt: live.completedAt } : {}),
        ...(live.error !== undefined ? { error: live.error } : {}),
        items: [...items.values(), ...extra],
      })
    }
    return out
  }

  function onNotification(method, params) {
    const router = route(params.threadId)
    const watching = typeof params.threadId === 'string' && watchedThreads.has(params.threadId)
    if (method === 'item/commandExecution/outputDelta') {
      const target = processItems.get(params.processId)
      if (target !== undefined) {
        const owner = route(target.threadId)
        if (owner !== undefined) {
          const text = Buffer.from(params.deltaBase64 ?? '', 'base64').toString('utf8')
          owner.appendOutput(target.itemId, text)
          return
        }
      }
      if (watching) onLiveNotification(method, params)
      return
    }
    if (router !== undefined) {
      router.onNotification(method, params)
      return
    }
    if (watching) onLiveNotification(method, params)
  }

  async function ensure() {
    if (client !== undefined && !client.closed) return client
    if (starting !== undefined) return starting
    const command = resolveCommand(commandName)
    if (command === undefined) throw new Error(`codex: "${commandName}" was not found on PATH`)
    starting = (async () => {
      const rpc = new JsonRpcClient({
        command,
        args: ['app-server', '--listen', 'stdio://'],
        cwd: homedir(),
        env: home === undefined ? {} : { CODEX_HOME: home },
      })
      rpc.onNotification(onNotification)
      rpc.onRequest('item/commandExecution/requestApproval', params => askApproval(params, 'command'))
      rpc.onRequest('item/fileChange/requestApproval', params => askApproval(params, 'file'))
      rpc.onRequest('item/permissions/requestApproval', async () => ({ permissions: {}, scope: 'turn' }))
      rpc.onRequest('item/tool/requestUserInput', params => askQuestion(params))
      rpc.onRequest('mcpServer/elicitation/request', async () => ({ action: 'decline', content: null, _meta: null }))
      rpc.onExit(reason => {
        for (const router of routers.values()) router.fail(reason)
        routers.clear()
        ownThreads.clear()
        loadedThreads.clear()
        processItems.clear()
        resetLiveThreads()
        if (client === rpc) client = undefined
      })
      try {
        await rpc.request('initialize', { clientInfo: { name: 'dsh-agents', title: 'dsh agents', version: '0.1.0' }, capabilities: { experimentalApi: true, requestAttestation: false } })
        rpc.notify('initialized')
      } catch (error) {
        rpc.close()
        throw error
      }
      client = rpc
      return rpc
    })()
    try {
      return await starting
    } finally {
      starting = undefined
    }
  }

  function askApproval(params, kind) {
    const router = route(params.threadId)
    if (router === undefined) return Promise.resolve({ decision: 'cancel' })
    return router.askApproval(params, kind)
  }

  function askQuestion(params) {
    const router = route(params.threadId)
    if (router === undefined) return Promise.resolve({ answers: {} })
    return router.askQuestion(params)
  }

  async function listAllThreads(rpc, extra = {}) {
    const threads = []
    let cursor
    for (let page = 0; page < LIST_MAX_PAGES; page++) {
      const response = await rpc.request('thread/list', { limit: LIST_PAGE, sortKey: 'recency_at', sortDirection: 'desc', sourceKinds: SOURCE_KINDS, archived: false, ...extra, ...(cursor === undefined ? {} : { cursor }) })
      threads.push(...(response.data ?? []))
      if (!response.nextCursor) break
      cursor = response.nextCursor
    }
    return threads
  }

  function threadUnloaded(error) {
    return /thread not loaded|thread not found|no rollout found for thread id/i.test(messageOf(error))
  }

  function threadError(error, threadId) {
    if (threadUnloaded(error)) return new Error(`codex: session ${threadId} not found`)
    return error
  }

  async function readThread(rpc, threadId, extra = {}) {
    try {
      const { thread } = await rpc.request('thread/read', { threadId, ...extra })
      return thread
    } catch (error) {
      throw threadError(error, threadId)
    }
  }

  async function readTurnsPage(rpc, threadId, cursor, limit = TURNS_PAGE) {
    try {
      const response = await rpc.request('thread/turns/list', {
        threadId,
        itemsView: 'full',
        limit,
        sortDirection: 'desc',
        ...(cursor === undefined || cursor === null ? {} : { cursor }),
      })
      return { turns: response.data ?? [], nextCursor: response.nextCursor ?? null }
    } catch (error) {
      if (/not supported|unknown method|-32601/i.test(messageOf(error))) return null
      throw threadError(error, threadId)
    }
  }

  function cursorOf(response, base) {
    const oldest = response.turns.at(-1)
    return {
      offset: typeof oldest?.id === 'string' ? oldest.id : '',
      aligned: true,
      token: response.nextCursor,
      base,
    }
  }

  async function loadTailPage(rpc, threadId, base) {
    const response = await readTurnsPage(rpc, threadId)
    if (response === null) {
      const thread = await readThread(rpc, threadId, { includeTurns: true })
      return { turns: thread.turns ?? [], cursor: null, hasEarlier: false }
    }
    return {
      turns: [...response.turns].reverse(),
      cursor: cursorOf(response, base),
      hasEarlier: response.nextCursor !== null && response.turns.length > 0,
    }
  }

  async function readOlderPage(rpc, threadId, before) {
    const token = before?.token
    if (typeof token !== 'string' || token === '') return { events: [], cursor: null, hasEarlier: false }
    const response = await readTurnsPage(rpc, threadId, token)
    if (response === null || response.turns.length === 0) return { events: [], cursor: null, hasEarlier: false }
    const base = Number.isFinite(before?.base) ? before.base : 0
    const turns = [...response.turns].reverse()
    rememberTurnItems(threadId, turns)
    const mapped = await withRolloutAudio(threadId, turns)
    return {
      events: mapped.flatMap(turn => codexTurnToEvents(turn, base)),
      cursor: cursorOf(response, base),
      hasEarlier: response.nextCursor !== null,
    }
  }

  async function readRefreshPage(rpc, threadId, from) {
    const base = Number.isFinite(from?.base) ? from.base : 0
    let turns
    let cursor = from
    let hasEarlier = Boolean(from?.token)
    if (typeof from?.offset === 'string' && from.offset !== '') {
      const collected = []
      let cursorToken
      for (let page = 0; page < REFRESH_MAX_PAGES; page++) {
        const response = await readTurnsPage(rpc, threadId, cursorToken)
        if (response === null) break
        const anchor = response.turns.findIndex(turn => turn.id === from.offset)
        if (anchor !== -1) {
          collected.push(...response.turns.slice(0, anchor + 1))
          turns = collected.reverse()
          break
        }
        collected.push(...response.turns)
        if (!response.nextCursor) break
        cursorToken = response.nextCursor
      }
    }
    if (turns === undefined) {
      const tail = await loadTailPage(rpc, threadId, base)
      turns = tail.turns
      cursor = tail.cursor
      hasEarlier = tail.hasEarlier
    }
    const live = liveThreads.get(threadId)
    const merged = live === undefined ? turns : mergeLiveTurns(turns, live)
    rememberTurnItems(threadId, merged)
    const mapped = await withRolloutAudio(threadId, merged)
    return {
      events: mapped.flatMap(turn => codexTurnToEvents(turn, base)),
      cursor,
      hasEarlier,
    }
  }

  function usageFromReport(report) {
    const last = report?.last ?? report?.total
    return {
      inputTokens: Math.max(0, (report?.total?.inputTokens ?? 0) - (report?.total?.cachedInputTokens ?? 0)),
      outputTokens: report?.total?.outputTokens ?? 0,
      cacheReadTokens: report?.total?.cachedInputTokens ?? 0,
      cacheWriteTokens: report?.total?.cacheWriteInputTokens ?? 0,
      contextTokens: last?.totalTokens ?? 0,
      capacity: report?.modelContextWindow ?? null,
    }
  }

  function recordEvidence(items) {
    for (const item of items) {
      if (item === null || typeof item !== 'object') continue
      const at = Number.isFinite(item.completedAtMs) ? item.completedAtMs : Number.isFinite(item.startedAtMs) ? item.startedAtMs : undefined
      if (item.type === 'subAgentActivity') {
        const id = item.agentThreadId
        if (typeof id !== 'string' || id === '') continue
        const status = item.kind === 'completed' ? 'completed' : item.kind === 'interrupted' ? 'interrupted' : item.kind === 'started' || item.kind === 'interacted' ? 'running' : undefined
        if (status !== undefined) threadEvidence.set(id, { status, ...(at === undefined ? {} : { at }) })
      } else if (item.type === 'collabAgentToolCall') {
        const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []
        const states = item.agentsStates !== null && typeof item.agentsStates === 'object' ? item.agentsStates : {}
        for (const id of receivers) {
          if (typeof id !== 'string' || id === '') continue
          const raw = states[id]?.status ?? (receivers.length === 1 ? item.status : undefined)
          if (raw === undefined) continue
          const status = raw === 'completed' ? 'completed'
            : raw === 'failed' || raw === 'errored' || raw === 'declined' ? 'failed'
              : raw === 'interrupted' || raw === 'shutdown' ? 'interrupted'
                : 'running'
          threadEvidence.set(id, { status, ...(at === undefined ? {} : { at }) })
        }
      }
    }
  }

  function taskItemKey(item) {
    if (typeof item.id === 'string' && item.id !== '') return item.id
    if (item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string') return `${item.type}:${item.agentThreadId}:${item.kind ?? ''}`
    return `${item.type}:${item.startedAtMs ?? item.completedAtMs ?? ''}:${item.status ?? ''}`
  }

  function rememberTurnItems(threadId, turns) {
    let items = threadTaskItems.get(threadId)
    if (items === undefined) {
      items = new Map()
      threadTaskItems.set(threadId, items)
    }
    const fresh = []
    for (const turn of turns) {
      for (const item of turn?.items ?? []) {
        if (!TASK_ITEM_TYPES.has(item?.type)) continue
        items.set(taskItemKey(item), { item, turnId: turn.id })
        fresh.push(item)
      }
    }
    if (fresh.length > 0) recordEvidence(fresh)
  }

  function recomputeThreadTasks(threadId, now = Date.now()) {
    const stored = threadTaskItems.get(threadId)
    const items = stored === undefined ? [] : [...stored.values()].map(entry => entry.item)
    const fresh = tasksFromCodexItems(items, now)
    const tasks = mergeCodexTasks(threadTasks.get(threadId) ?? [], fresh, now)
    threadTasks.set(threadId, tasks)
    return tasks
  }

  function taskTurnMap(threadId) {
    const out = new Map()
    const stored = threadTaskItems.get(threadId)
    if (stored === undefined) return out
    for (const { item, turnId } of stored.values()) {
      if (typeof turnId !== 'string' || turnId === '') continue
      const id = item.type === 'subAgentActivity' ? (item.agentThreadId ?? item.id) : item.id
      if (typeof id === 'string' && id !== '') out.set(id, turnId)
    }
    return out
  }

  async function refreshTurnTaskItems(rpc, threadId, turnId) {
    let cursor
    for (let page = 0; page < TASK_ITEM_MAX_PAGES; page++) {
      const response = await rpc.request('thread/items/list', {
        threadId,
        turnId,
        limit: TASK_ITEM_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      })
      const items = []
      for (const entry of response?.data ?? []) {
        const item = entry?.item
        if (item === null || typeof item !== 'object' || !TASK_ITEM_TYPES.has(item.type)) continue
        items.push({
          ...item,
          ...(Number.isFinite(item.startedAtMs) || !Number.isFinite(entry.startedAtMs) ? {} : { startedAtMs: entry.startedAtMs }),
          ...(Number.isFinite(item.completedAtMs) || !Number.isFinite(entry.completedAtMs) ? {} : { completedAtMs: entry.completedAtMs }),
        })
      }
      if (items.length > 0) rememberTurnItems(threadId, [{ id: turnId, items }])
      if (!response?.nextCursor) break
      cursor = response.nextCursor
    }
  }

  async function descendantThreads(rpc, parentId) {
    try {
      return await listAllThreads(rpc, { ancestorThreadId: parentId, sourceKinds: ALL_SOURCE_KINDS })
    } catch (error) {
      if (!/not supported|unknown|invalid|unexpected|-32601/i.test(messageOf(error))) throw error
    }
    const out = []
    const seen = new Set([parentId])
    let frontier = [parentId]
    for (let depth = 0; depth < 8 && frontier.length > 0; depth += 1) {
      const next = []
      for (const id of frontier) {
        for (const thread of await listAllThreads(rpc, { parentThreadId: id, sourceKinds: ALL_SOURCE_KINDS })) {
          if (seen.has(thread.id)) continue
          seen.add(thread.id)
          out.push(thread)
          next.push(thread.id)
        }
      }
      frontier = next
    }
    return out
  }

  function firstLineOf(text) {
    if (typeof text !== 'string') return ''
    return text.split('\n')[0].trim().slice(0, 80)
  }

  function subagentEntryOf(thread, parentId) {
    const evidence = threadEvidence.get(thread.id)
    const active = thread.status?.type === 'active'
    const running = active || (thread.status === undefined && evidence?.status === 'running')
    const fallbackDone = thread.status?.type === 'idle' || thread.status?.type === 'notLoaded'
    const lastTurnCompleted = !running && (evidence === undefined ? fallbackDone : evidence.status === 'completed')
    const used = threadUsage.get(thread.id) ?? diskUsage(thread.id, thread.path)
    const tokens = used === undefined ? 0 : (used.inputTokens ?? 0) + (used.outputTokens ?? 0) + (used.cacheReadTokens ?? 0) + (used.cacheWriteTokens ?? 0)
    const nickname = typeof thread.agentNickname === 'string' && thread.agentNickname.trim() !== '' ? thread.agentNickname.trim() : undefined
    const role = typeof thread.agentRole === 'string' && thread.agentRole.trim() !== '' ? thread.agentRole.trim() : undefined
    const threadName = typeof thread.name === 'string' && thread.name.trim() !== '' ? thread.name.trim() : undefined
    const label = threadName || firstLineOf(thread.preview) || nickname || role || thread.id
    const name = nickname || role
    const mode = thread.canAcceptDirectInput === false ? 'one-shot' : thread.canAcceptDirectInput === true ? 'continuable' : 'unknown'
    const createdAt = typeof thread.createdAt === 'number' && thread.createdAt > 0 ? thread.createdAt * 1000 : undefined
    const updatedAt = typeof thread.updatedAt === 'number' && thread.updatedAt > 0 ? thread.updatedAt * 1000 : createdAt
    const finishedAt = running ? undefined : (evidence?.at ?? updatedAt)
    return {
      id: thread.id,
      parentId: thread.parentThreadId ?? parentId,
      label,
      ...(name !== undefined ? { name } : {}),
      mode,
      activity: running ? 'running' : 'inactive',
      lastTurnCompleted,
      ...(createdAt !== undefined ? { startedAt: createdAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      tokens,
      ...(role !== undefined ? { agentType: role } : {}),
      ...(typeof thread.model === 'string' && thread.model !== '' ? { model: thread.model } : {}),
      ...(typeof thread.cwd === 'string' && thread.cwd !== '' ? { cwd: thread.cwd } : {}),
    }
  }

  async function loadThread(rpc, id, options = {}) {
    const thread = await readThread(rpc, id)
    if (options.watchLive === true && thread?.status?.type === 'active') await watchThread(rpc, id)
    const base = (thread.createdAt ?? 0) * 1000
    const tail = await loadTailPage(rpc, id, base)
    const live = liveThreads.get(id)
    const turns = live === undefined ? tail.turns : mergeLiveTurns(tail.turns, live)
    const mapped = await withRolloutAudio(id, turns, thread.path)
    const events = []
    const entries = []
    for (const turn of mapped) {
      entries.push(...(turn.items ?? []))
      events.push(...codexTurnToEvents(turn, base))
    }
    rememberTurnItems(id, turns)
    const counted = threadUsage.get(id) ?? diskUsage(id, thread.path)
    const usage = counted === undefined ? null : { ...counted, turns: entries.filter(item => item.type === 'userMessage').length, steps: entries.filter(item => item.type === 'agentMessage').length }
    const tasks = recomputeThreadTasks(id)
    return { thread, events, usage, tasks, cursor: tail.cursor, hasEarlier: tail.hasEarlier }
  }

  async function ensureLoaded(rpc, threadId) {
    if (loadedThreads.has(threadId)) return
    // No overrides: a command must not change the thread's model or approval policy.
    try {
      await rpc.request('thread/resume', { threadId, excludeTurns: true }, { timeoutMs: 60_000 })
    } catch (error) {
      throw threadError(error, threadId)
    }
    loadedThreads.add(threadId)
    ownThreads.add(threadId)
  }

  async function withLoadedThread(rpc, threadId, run) {
    await ensureLoaded(rpc, threadId)
    try {
      return await run()
    } catch (error) {
      if (!threadUnloaded(error)) throw error
      loadedThreads.delete(threadId)
      await ensureLoaded(rpc, threadId)
      return run()
    }
  }

  function releaseThread(rpc, threadId) {
    void rpc.request('thread/unsubscribe', { threadId }).catch(() => {}).finally(() => {
      if (!routers.has(threadId)) loadedThreads.delete(threadId)
    })
  }

  function normalizeCodexMcpServer(row) {
    const status = { notStarted: 'pending', starting: 'pending', connected: 'connected', authenticationRequired: 'needs-auth', failed: 'failed', cancelled: 'failed', disabled: 'disabled' }[row.runtimeStatus] ?? 'pending'
    const tools = row.tools && typeof row.tools === 'object' ? Object.values(row.tools) : []
    return {
      name: row.name,
      status,
      source: undefined,
      error: undefined,
      tools: tools.map(tool => ({ name: tool.name, readOnly: tool.annotations?.readOnly === true || tool.annotations?.readOnlyHint === true })),
    }
  }

  async function mcpServersFor(rpc, sessionId) {
    return withLoadedThread(rpc, sessionId, async () => {
      const rows = []
      let cursor
      do {
        const page = await rpc.request('mcpServerStatus/list', { threadId: sessionId, detail: 'full', ...(cursor !== undefined ? { cursor } : {}) })
        rows.push(...(Array.isArray(page?.data) ? page.data : []))
        cursor = page?.nextCursor ?? undefined
      } while (cursor !== undefined)
      return rows.map(normalizeCodexMcpServer)
    })
  }

  function safeRealpath(path) {
    try { return realpathSync(path) } catch { return path }
  }

  function projectTrustedIn(projects, cwd) {
    if (projects === null || typeof projects !== 'object' || Array.isArray(projects)) return false
    const targets = new Set([cwd, safeRealpath(cwd)].filter(Boolean))
    for (const [key, value] of Object.entries(projects)) {
      if (value?.trust_level !== 'trusted') continue
      if (targets.has(key) || targets.has(safeRealpath(key))) return true
    }
    return false
  }

  function projectLayerOf(config) {
    const layers = Array.isArray(config?.layers) ? config.layers : []
    return layers.find(layer => layer?.name?.type === 'project')
  }

  function projectMcpConfigOf(config) {
    const servers = projectLayerOf(config)?.config?.mcp_servers
    return servers !== null && typeof servers === 'object' && !Array.isArray(servers) ? servers : {}
  }

  function reviewCodexMcpServers(rows, projectServers, trusted) {
    const out = []
    const seen = new Set()
    for (const row of rows) {
      const cfg = projectServers[row.name]
      const isProject = cfg !== undefined
      seen.add(row.name)
      if (!isProject) { out.push(row); continue }
      const enabled = cfg?.enabled !== false
      const approval = !trusted ? 'pending' : enabled ? 'approved' : 'rejected'
      out.push({
        ...row,
        source: 'project',
        project: true,
        approval,
        ...(trusted && !enabled ? { status: 'disabled', blockedBy: 'project' } : {}),
      })
    }
    for (const [name, cfg] of Object.entries(projectServers)) {
      if (seen.has(name)) continue
      const enabled = cfg?.enabled !== false
      out.push({
        name,
        status: !trusted ? 'pending' : enabled ? 'pending' : 'disabled',
        source: 'project',
        project: true,
        tools: [],
        approval: !trusted ? 'pending' : enabled ? 'approved' : 'rejected',
        ...(trusted && !enabled ? { blockedBy: 'project' } : {}),
      })
    }
    return out
  }

  function codexEventName(label) {
    return typeof label === 'string' && label !== '' ? `${label[0].toLowerCase()}${label.slice(1)}` : 'unknown'
  }

  function previewProjectHooks(cwd) {
    const path = join(cwd, '.codex', 'hooks.json')
    if (!existsSync(path)) return { hooks: [], warnings: [] }
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'))
      const groups = data?.hooks
      if (groups === null || typeof groups !== 'object' || Array.isArray(groups)) return { hooks: [], warnings: [] }
      const hooks = []
      for (const [eventLabel, entries] of Object.entries(groups)) {
        if (!Array.isArray(entries)) continue
        for (const entry of entries) {
          for (const handler of Array.isArray(entry?.hooks) ? entry.hooks : []) {
            const type = handler?.type ?? 'command'
            const command = type === 'command' ? (handler?.command ?? '') : ''
            const server = type === 'mcpTool' ? handler?.server : undefined
            const tool = type === 'mcpTool' ? handler?.tool : undefined
            const displayText = type === 'command' ? command : type === 'mcpTool' ? [server, tool].filter(Boolean).join('.') : (handler?.prompt ?? '')
            hooks.push({
              event: codexEventName(eventLabel),
              matcher: entry?.matcher ?? '',
              source: 'project',
              type,
              displayText,
              ...(command === '' ? {} : { command }),
              ...(server === undefined ? {} : { server }),
              ...(tool === undefined ? {} : { tool }),
              enabled: handler?.enabled !== false,
              trustStatus: 'pending',
              sourcePath: path,
              projectPreview: true,
            })
          }
        }
      }
      return { hooks, warnings: [] }
    } catch (error) {
      return { hooks: [], warnings: [`${path}: ${messageOf(error)}`] }
    }
  }

  function normalizeCodexHook(hook) {
    const detail = hook.handlerType === 'command'
      ? (hook.command ?? '')
      : hook.handlerType === 'mcpTool'
        ? [hook.server, hook.tool].filter(Boolean).join('.')
        : ''
    return {
      key: hook.key,
      event: hook.eventName ?? '',
      matcher: hook.matcher ?? '',
      source: hook.source ?? 'unknown',
      type: hook.handlerType ?? 'command',
      displayText: detail,
      ...(hook.command === undefined ? {} : { command: hook.command }),
      ...(hook.server === undefined ? {} : { server: hook.server }),
      ...(hook.tool === undefined ? {} : { tool: hook.tool }),
      enabled: hook.enabled !== false,
      trustStatus: hook.trustStatus ?? 'untrusted',
      currentHash: hook.currentHash,
      sourcePath: hook.sourcePath,
      isManaged: hook.isManaged === true,
    }
  }

  function hooksFromResponse(response, warnings) {
    const hooks = []
    for (const entry of response?.data ?? []) {
      for (const warning of entry?.warnings ?? []) if (typeof warning === 'string' && warning !== '') warnings.push(warning)
      for (const error of entry?.errors ?? []) {
        if (error === null || typeof error !== 'object') continue
        const message = String(error.message ?? '')
        warnings.push(error.path ? `${error.path}: ${message}` : message)
      }
      hooks.push(...(Array.isArray(entry?.hooks) ? entry.hooks : []).map(normalizeCodexHook))
    }
    return hooks.sort((a, b) => (a.sourcePath ?? '').localeCompare(b.sourcePath ?? '') || a.key.localeCompare(b.key))
  }

  function unsupportedMcp() {
    const error = new Error('codex: MCP management is read-only')
    error.code = 'unsupported'
    return error
  }

  // Compaction and goal-set run as server-side turns; track them like a turn but
  // without approvals or steering, which neither command accepts.
  async function commandTurn(threadId, sink, start, options = {}) {
    const rpc = await ensure()
    // Turns unsubscribe on finish; compact/goal turns do not re-subscribe by themselves.
    try {
      await rpc.request('thread/resume', { threadId, excludeTurns: true }, { timeoutMs: 60_000 })
    } catch (error) {
      throw threadError(error, threadId)
    }
    ownThreads.add(threadId)
    loadedThreads.add(threadId)
    sink.setSession(threadId)
    const turnKey = randomUUID().slice(0, 8)
    sink.emit({ id: `${turnKey}:meta`, type: 'meta', ts: Date.now() })
    const items = new Map()
    let turnId
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      for (const [id, item] of items) {
        if (item.type !== 'compaction' || item.status !== 'running') continue
        const done = { ...item, ts: Date.now(), status: 'done' }
        items.set(id, done)
        sink.emit(done)
      }
      turnIds.delete(threadId)
      routers.delete(threadId)
      sink.finish(result)
      releaseThread(rpc, threadId)
    }
    routers.set(threadId, {
      askApproval: async () => ({ decision: 'cancel' }),
      askQuestion: async () => ({ answers: {} }),
      appendOutput: () => {},
      fail: reason => finish({ status: 'error', error: reason }),
      close: () => finish({ status: 'cancelled' }),
      onNotification(method, params) {
        if (params.threadId !== threadId) return
        switch (method) {
          case 'item/started':
          case 'item/completed': {
            const completed = method === 'item/completed'
            const mapped = codexItemToEvent(params.item, Date.now(), completed)
            if (mapped === undefined) return
            if (params.item?.type === 'contextCompaction' && completed) {
              const progress = { id: `${mapped.id}:compaction`, type: 'compaction', ts: Date.now(), status: 'done' }
              items.set(progress.id, progress)
              sink.emit(progress)
            }
            const event = options.manualCompact === true && mapped.type === 'turn' && mapped.reason === 'compact' ? { ...mapped, manual: true } : mapped
            const merged = mergeTurnEvent(items.get(event.id), event)
            items.set(event.id, merged)
            sink.emit(merged)
            return
          }
          case 'item/fileChange/patchUpdated': {
            const merged = fileChangeUpdate(items.get(params.itemId), params, Date.now())
            if (merged === undefined) return
            items.set(merged.id, merged)
            sink.emit(merged)
            return
          }
          case 'thread/tokenUsage/updated':
            threadUsage.set(threadId, usageFromReport(params.tokenUsage))
            return
          case 'turn/completed': {
            const status = params.turn?.status === 'completed' ? 'done' : params.turn?.status === 'interrupted' ? 'cancelled' : 'error'
            finish({ status, error: status === 'error' ? params.turn?.error?.message ?? 'turn failed' : undefined })
            return
          }
          case 'error':
            if (params.willRetry === false) finish({ status: 'error', error: params.error?.message ?? 'error' })
            return
          default:
            return
        }
      },
    })
    try {
      const response = await start(rpc)
      turnId = response?.turn?.id
      if (turnId !== undefined) turnIds.set(threadId, turnId)
    } catch (error) {
      finish({ status: 'error', error: messageOf(error) })
      throw error
    }
    return {
      cancel: () => {
        if (!settled && turnId !== undefined) void rpc.request('turn/interrupt', { threadId, turnId }).catch(() => {})
      },
      answer: () => {},
      dispose: () => finish({ status: 'cancelled' }),
    }
  }

  return {
    id: 'codex',
    label: 'Codex',
    permissionModes: PERMISSION_MODES,
    permissionAliases: Object.keys(PERMISSION_ALIASES),
    commands: ['goal', 'compact', 'rename', 'model', 'permissions', 'status'],

    async detect() {
      const command = resolveCommand(commandName)
      if (command === undefined) return { available: false, command: commandName, error: `"${commandName}" was not found on PATH` }
      try {
        const version = versionOf(await capture(command, ['--version']))
        let authenticated
        try {
          const rpc = await ensure()
          const account = await rpc.request('account/read', {})
          authenticated = account.account !== null && account.account !== undefined
        } catch {
          authenticated = undefined
        }
        return { available: true, command, version, authenticated }
      } catch (error) {
        return { available: false, command, error: messageOf(error) }
      }
    },

    async listModels() {
      const rpc = await ensure()
      const response = await rpc.request('model/list', { limit: 100 })
      return (response.data ?? []).filter(m => m.hidden !== true).map(m => ({
        id: m.model ?? m.id,
        label: m.displayName ?? m.model ?? m.id,
        description: m.description ?? undefined,
        efforts: (m.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort),
        defaultEffort: m.defaultReasoningEffort ?? undefined,
        isDefault: m.isDefault === true,
      }))
    },

    async launchDefaults() {
      const rpc = await ensure()
      const response = await rpc.request('config/read', { includeLayers: false })
      const config = response.config ?? {}
      const permissionMode = permissionModeFromConfig(config)
      const model = typeof config.model === 'string' && config.model !== '' ? config.model : undefined
      const effort = typeof config.model_reasoning_effort === 'string' && config.model_reasoning_effort !== '' ? config.model_reasoning_effort : undefined
      return {
        ...(model !== undefined ? { model } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(effort !== undefined ? { effort } : {}),
      }
    },

    async listSessions() {
      const rpc = await ensure()
      const [active, archived] = await Promise.all([listAllThreads(rpc), listAllThreads(rpc, { archived: true })])
      const rows = new Map()
      for (const thread of active) {
        if (thread.parentThreadId !== null && thread.parentThreadId !== undefined) continue
        rows.set(thread.id, { ...summary(thread), archived: false })
      }
      for (const thread of archived) {
        if (thread.parentThreadId !== null && thread.parentThreadId !== undefined) continue
        if (!rows.has(thread.id)) rows.set(thread.id, { ...summary(thread), archived: true })
      }
      return [...rows.values()]
    },

    async readTranscript(id, page) {
      const rpc = await ensure()
      if (page?.before !== undefined) return readOlderPage(rpc, id, page.before)
      if (page?.from !== undefined) return readRefreshPage(rpc, id, page.from)
      const { thread, events, usage, tasks, cursor, hasEarlier } = await loadThread(rpc, id)
      return { session: summary(thread), events, usage, tasks, cursor, hasEarlier }
    },

    async subagentCatalog(parentSessionId) {
      const rpc = await ensure()
      const threads = await descendantThreads(rpc, parentSessionId)
      const byId = new Map(threads.filter(thread => thread.id !== parentSessionId).map(thread => [thread.id, thread]))
      const byParent = new Map()
      for (const thread of byId.values()) {
        const parent = typeof thread.parentThreadId === 'string' && (thread.parentThreadId === parentSessionId || byId.has(thread.parentThreadId)) ? thread.parentThreadId : parentSessionId
        const list = byParent.get(parent) ?? []
        list.push(thread)
        byParent.set(parent, list)
      }
      const out = []
      const seen = new Set()
      const visit = parentId => {
        const children = (byParent.get(parentId) ?? []).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id))
        for (const thread of children) {
          if (seen.has(thread.id)) continue
          seen.add(thread.id)
          const entry = subagentEntryOf(thread, parentId)
          if (entry.parentId !== parentSessionId && !byId.has(entry.parentId)) entry.parentId = parentId
          if (entry.parentId === entry.id) entry.parentId = parentId
          out.push(entry)
          visit(thread.id)
        }
      }
      visit(parentSessionId)
      return out
    },

    async readSubagentTranscript(parentSessionId, childId, page) {
      const rpc = await ensure()
      if (page?.before !== undefined) return readOlderPage(rpc, childId, page.before)
      if (page?.from !== undefined) return readRefreshPage(rpc, childId, page.from)
      const { thread, events, usage, tasks, cursor, hasEarlier } = await loadThread(rpc, childId, { watchLive: true })
      return { session: summary(thread), events, usage, tasks, subagent: subagentEntryOf(thread, parentSessionId), cursor, hasEarlier }
    },

    async tasks(id) {
      const rpc = await ensure()
      const recent = await readTurnsPage(rpc, id, undefined, TASK_TURNS)
      if (recent === null) {
        const thread = await readThread(rpc, id, { includeTurns: true })
        const items = (thread.turns ?? []).flatMap(turn => turn.items ?? [])
        recordEvidence(items)
        const tasks = mergeCodexTasks(threadTasks.get(id) ?? [], tasksFromCodexItems(items))
        threadTasks.set(id, tasks)
        return tasks
      }
      const turns = [...recent.turns].reverse()
      rememberTurnItems(id, turns)
      const recentTurnIds = new Set(turns.map(turn => turn.id))
      const current = recomputeThreadTasks(id)
      const runningTurns = new Map()
      const turnsByTask = taskTurnMap(id)
      for (const task of current) {
        if (task.status !== 'running') continue
        const turnId = turnsByTask.get(task.id)
        if (typeof turnId === 'string' && turnId !== '' && !recentTurnIds.has(turnId)) runningTurns.set(turnId, true)
      }
      if (runningTurns.size > 0) {
        for (const turnId of runningTurns.keys()) await refreshTurnTaskItems(rpc, id, turnId)
        return recomputeThreadTasks(id)
      }
      return current
    },

    async startTurn(request, sink) {
      const rpc = await ensure()
      if (!existsSync(request.cwd)) throw new Error(`codex: working directory does not exist: ${request.cwd}`)
      const overrides = launchParams(request.options)
      const perTurn = turnParams(request.options)
      let thread
      if (request.sessionId !== undefined) {
        let response
        try {
          response = await rpc.request('thread/resume', { threadId: request.sessionId, excludeTurns: true, ...overrides }, { timeoutMs: 60_000 })
        } catch (error) {
          throw threadError(error, request.sessionId)
        }
        thread = response.thread
      } else {
        const response = await rpc.request('thread/start', { cwd: request.cwd, ...overrides }, { timeoutMs: 60_000 })
        thread = response.thread
      }
      const threadId = thread.id
      ownThreads.add(threadId)
      loadedThreads.add(threadId)
      sink.setSession(threadId)
      const turnKey = randomUUID().slice(0, 8)
      sink.emit({ id: `${turnKey}:meta`, type: 'meta', ts: Date.now(), model: thread.model ?? undefined, cwd: thread.cwd })
      sink.emit({ id: `${turnKey}:user`, type: 'user', ts: Date.now(), text: request.text, ...(request.images?.length ? { images: request.images } : {}) })

      const items = new Map()
      const rawItems = new Map()
      const approvals = new Map()
      const questions = new Map()
      let turnId
      let usage
      let settled = false
      const emit = item => sink.emit(item)
      const put = (item, done, ts) => {
        // The turn's own user echo carries the pasted images; the server's
        // userMessage item would duplicate it without them.
        if (item.type === 'userMessage') return
        if (item.id !== undefined) {
          if (item.type === 'commandExecution' || item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
            const stored = { ...item }
            if (!Number.isFinite(stored.startedAtMs)) {
              const started = done ? rawItems.get(item.id)?.startedAtMs : ts
              if (Number.isFinite(started)) stored.startedAtMs = started
            }
            if (done && !Number.isFinite(stored.completedAtMs)) stored.completedAtMs = ts
            rawItems.set(item.id, stored)
            if (item.type !== 'commandExecution') recordEvidence([stored])
          } else {
            rawItems.set(item.id, item)
          }
        }
        if (item.type === 'commandExecution' || item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
          threadTasks.set(threadId, mergeCodexTasks(threadTasks.get(threadId) ?? [], tasksFromCodexItems([...rawItems.values()]), ts))
        }
        const event = codexItemToEvent(item, ts, done)
        if (event === undefined) return
        if (item.type === 'contextCompaction' && done) {
          const progress = { id: `${event.id}:compaction`, type: 'compaction', ts, status: 'done' }
          items.set(progress.id, progress)
          emit(progress)
        }
        const merged = mergeTurnEvent(items.get(event.id), event)
        items.set(event.id, merged)
        if (item.type === 'commandExecution' && item.processId) processItems.set(item.processId, { threadId, itemId: event.id })
        emit(merged)
      }
      const finish = result => {
        if (settled) return
        settled = true
        for (const [id, item] of items) {
          if (item.type !== 'compaction' || item.status !== 'running') continue
          const done = { ...item, ts: Date.now(), status: 'done' }
          items.set(id, done)
          emit(done)
        }
        turnIds.delete(threadId)
        for (const pending of approvals.values()) pending.resolve({ decision: 'cancel' })
        approvals.clear()
        for (const pending of questions.values()) pending.resolve({ answers: {} })
        questions.clear()
        routers.delete(threadId)
        sink.finish(result)
        releaseThread(rpc, threadId)
      }
      const router = {
        askApproval(params, kind) {
          const requestId = randomUUID()
          return new Promise(resolve => {
            approvals.set(requestId, { resolve })
            emit({
              id: `approval:${requestId}`,
              type: 'approval',
              ts: Date.now(),
              requestId,
              name: kind === 'command' ? 'Bash' : 'Edit',
              input: kind === 'command' ? { command: params.command, cwd: params.cwd } : { grantRoot: params.grantRoot },
              message: params.reason ?? undefined,
              options: ['allow', 'allow_session', 'deny'],
              status: 'running',
            })
          })
        },
        askQuestion(params) {
          const requestId = randomUUID()
          return new Promise(resolve => {
            questions.set(requestId, { resolve, params })
            emit({
              id: `question:${requestId}`,
              type: 'question',
              ts: Date.now(),
              requestId,
              questions: (params.questions ?? []).map(q => ({
                key: q.id,
                question: q.question,
                header: q.header,
                multiSelect: false,
                options: q.options ?? [],
              })),
              status: 'running',
            })
          })
        },
        appendOutput(itemId, text) {
          const previous = items.get(itemId)
          if (previous === undefined) return
          const merged = { ...previous, output: (previous.output ?? '') + text }
          items.set(itemId, merged)
          emit(merged)
        },
        fail(reason) {
          finish({ status: 'error', error: reason })
        },
        close() {
          finish({ status: 'cancelled' })
        },
        onNotification(method, params) {
          const ts = params.startedAtMs ?? params.completedAtMs ?? Date.now()
          switch (method) {
            case 'turn/started':
              turnId ??= params.turn?.id
              if (turnId !== undefined) turnIds.set(threadId, turnId)
              return
            case 'item/started':
              put(params.item, false, ts)
              return
            case 'item/completed':
              put(params.item, true, ts)
              return
            case 'item/fileChange/patchUpdated': {
              const merged = fileChangeUpdate(items.get(params.itemId), params, Date.now())
              if (merged === undefined) return
              items.set(merged.id, merged)
              emit(merged)
              return
            }
            case 'item/agentMessage/delta': {
              const previous = items.get(params.itemId) ?? { id: params.itemId, type: 'assistant', ts, text: '', done: false }
              const merged = { ...previous, text: (previous.text ?? '') + (params.delta ?? '') }
              items.set(params.itemId, merged)
              emit(merged)
              return
            }
            case 'item/reasoning/summaryTextDelta':
            case 'item/reasoning/textDelta': {
              const previous = items.get(params.itemId) ?? { id: params.itemId, type: 'thinking', ts, text: '', done: false }
              const merged = { ...previous, text: (previous.text ?? '') + (params.delta ?? '') }
              items.set(params.itemId, merged)
              emit(merged)
              return
            }
            case 'turn/completed': {
              const turn = params.turn ?? {}
              const status = turn.status === 'completed' ? 'done' : turn.status === 'interrupted' ? 'cancelled' : 'error'
              finish({ status, error: status === 'error' ? turn.error?.message ?? 'turn failed' : undefined, usage })
              return
            }
            case 'thread/tokenUsage/updated': {
              const report = params.tokenUsage
              const last = report?.last ?? report?.total
              if (last) usage = { inputTokens: last.inputTokens, outputTokens: last.outputTokens }
              if (report !== undefined) {
                const reported = usageFromReport(report)
                threadUsage.set(params.threadId ?? threadId, reported)
                sink.setContext?.({ contextTokens: reported.contextTokens, ...(reported.capacity === null ? {} : { capacity: reported.capacity }) })
              }
              return
            }
            case 'error':
              emit({ id: `${turnKey}:err:${ts}`, type: 'error', ts, message: params.error?.message ?? 'error' })
              if (params.willRetry === false) finish({ status: 'error', error: params.error?.message ?? 'error' })
              return
            case 'thread/status/changed':
              if (params.status?.type === 'systemError') emit({ id: `${turnKey}:syserr`, type: 'error', ts, message: 'Codex reported a system error for this thread (check its login and logs)' })
              return
            default:
              return
          }
        },
      }
      routers.set(threadId, router)
      const userInput = message => {
        const input = message.text.trim() === '' ? [] : [{ type: 'text', text: message.text, text_elements: [] }]
        for (const image of message.images ?? []) input.push({ type: 'localImage', path: readUpload(image.id).path })
        return input
      }
      let steerCount = 0
      try {
        // app-server streams no reasoning summaries unless a turn asks; display-only override.
        const response = await rpc.request('turn/start', { threadId, input: userInput(request), clientUserMessageId: `${turnKey}:user`, effort: request.options?.effort || null, cwd: request.cwd, summary: 'auto', ...perTurn }, { timeoutMs: 60_000 })
        turnId = response.turn?.id
        if (turnId !== undefined) turnIds.set(threadId, turnId)
      } catch (error) {
        finish({ status: 'error', error: messageOf(error) })
        throw error
      }
      return {
        steer: async message => {
          const notLive = reason => { const error = new Error(reason); error.code = 'not-live'; return error }
          if (settled || turnId === undefined) throw notLive('codex: turn is not running')
          steerCount += 1
          const messageId = `${turnKey}:steer:${steerCount}:user`
          try {
            await rpc.request('turn/steer', { threadId, expectedTurnId: turnId, input: userInput(message), clientUserMessageId: messageId }, { timeoutMs: 60_000 })
          } catch (error) {
            throw notLive(messageOf(error))
          }
          sink.emit({ id: messageId, type: 'user', ts: Date.now(), text: message.text, ...(message.images?.length ? { images: message.images } : {}) })
        },
        cancel: () => {
          if (settled || turnId === undefined) return
          void rpc.request('turn/interrupt', { threadId, turnId }).catch(() => {})
        },
        answer: (requestId, decision) => {
          const pending = approvals.get(requestId)
          if (pending === undefined) return
          approvals.delete(requestId)
          pending.resolve({ decision: decision === 'deny' ? 'decline' : decision === 'allow_session' ? 'acceptForSession' : 'accept' })
        },
        answerQuestion: (requestId, answers) => {
          const pending = questions.get(requestId)
          if (pending === undefined) return
          questions.delete(requestId)
          pending.resolve({
            answers: Object.fromEntries((pending.params.questions ?? []).map((q, i) => [q.id, { answers: answers[i] ?? [] }])),
          })
        },
        dispose: () => {
          finish({ status: 'cancelled' })
        },
      }
    },

    compact(sessionId, sink) {
      return commandTurn(sessionId, sink, rpc => rpc.request('thread/compact/start', { threadId: sessionId }, { timeoutMs: 60_000 }), { manualCompact: true })
    },

    review(sessionId, target, sink) {
      return commandTurn(sessionId, sink, rpc => rpc.request('review/start', { threadId: sessionId, target }, { timeoutMs: 60_000 }))
    },

    async listCommands() {
      return COMMANDS
    },

    async forkThread(sessionId) {
      const rpc = await ensure()
      const response = await rpc.request('thread/fork', { threadId: sessionId, excludeTurns: true }, { timeoutMs: 60_000 })
      return { id: response.thread.id, cwd: response.cwd, model: response.model }
    },

    async renameSession(sessionId, title) {
      const name = title.trim()
      if (name === '') throw new Error('codex: a session name is required')
      const rpc = await ensure()
      await rpc.request('thread/name/set', { threadId: sessionId, name })
      return { title: name }
    },

    async archiveThread(sessionId) {
      const rpc = await ensure()
      await rpc.request('thread/archive', { threadId: sessionId })
      ownThreads.delete(sessionId)
      loadedThreads.delete(sessionId)
      return { archived: true }
    },

    async deleteThread(sessionId) {
      const rpc = await ensure()
      await rpc.request('thread/delete', { threadId: sessionId })
      ownThreads.delete(sessionId)
      loadedThreads.delete(sessionId)
      threadTasks.delete(sessionId)
      threadUsage.delete(sessionId)
      threadEvidence.delete(sessionId)
      return { deleted: true }
    },

    async unarchiveThread(sessionId) {
      const rpc = await ensure()
      await rpc.request('thread/unarchive', { threadId: sessionId })
      return { unarchived: true }
    },

    async listSkills(sessionId, cwd) {
      const rpc = await ensure()
      const response = await rpc.request('skills/list', { cwds: [cwd] })
      return (response.data ?? []).flatMap(entry => entry.skills ?? [])
        .filter(skill => skill.enabled !== false)
        .map(skill => ({ name: skill.name, description: skill.description ?? '' }))
    },

    async listApps(sessionId) {
      const rpc = await ensure()
      const response = await rpc.request('app/list', { threadId: sessionId, limit: 100 })
      return (response.data ?? []).map(app => ({ name: app.name, description: app.description ?? '' }))
    },

    async listPlugins(sessionId, cwd) {
      const rpc = await ensure()
      const response = await rpc.request('plugin/list', { cwds: [cwd] })
      return (response.marketplaces ?? []).flatMap(market => market.plugins ?? [])
        .filter(plugin => plugin.installed === true)
        .map(plugin => ({ name: plugin.interface?.displayName ?? plugin.name ?? plugin.id, description: plugin.interface?.shortDescription ?? '' }))
    },

    async readConfig(sessionId, cwd) {
      const rpc = await ensure()
      const response = await rpc.request('config/read', { cwd, includeLayers: false })
      return response.config ?? {}
    },

    async accountUsage(sessionId) {
      const rpc = await ensure()
      return rpc.request('account/usage/read', { threadId: sessionId })
    },

    async logout() {
      const rpc = await ensure()
      await rpc.request('account/logout', null)
      return { loggedOut: true }
    },

    rolloutPath(sessionId) {
      return rolloutFile(sessionId) ?? null
    },

    setGoal(sessionId, objective, sink) {
      return commandTurn(sessionId, sink, rpc => rpc.request('thread/goal/set', { threadId: sessionId, objective, origin: 'user' }, { timeoutMs: 60_000 }))
    },

    async getGoal(sessionId) {
      const rpc = await ensure()
      return withLoadedThread(rpc, sessionId, () => rpc.request('thread/goal/get', { threadId: sessionId }))
    },

    async clearGoal(sessionId) {
      const rpc = await ensure()
      return withLoadedThread(rpc, sessionId, () => rpc.request('thread/goal/clear', { threadId: sessionId, origin: 'user' }))
    },

    async mcpStatus(sessionId) {
      const rpc = await ensure()
      return { servers: await mcpServersFor(rpc, sessionId) }
    },

    mcpReconnect() { throw unsupportedMcp() },
    mcpToggle() { throw unsupportedMcp() },
    mcpAdd() { throw unsupportedMcp() },
    mcpRemove() { throw unsupportedMcp() },

    async auditStatus(sessionId, cwd) {
      const rpc = await ensure()
      const settle = promise => promise.then(value => ({ value }), error => ({ error: messageOf(error) }))
      const [configResult, hooksResult, mcpResult] = await Promise.all([
        settle(rpc.request('config/read', { cwd, includeLayers: true })),
        settle(rpc.request('hooks/list', { cwds: [cwd] })),
        settle(mcpServersFor(rpc, sessionId)),
      ])
      const config = configResult.value
      const layer = projectLayerOf(config)
      const trusted = projectTrustedIn(config?.config?.projects, cwd) || layer?.disabledReason === null
      const projectServers = projectMcpConfigOf(config)
      const warnings = []
      if (configResult.error !== undefined) warnings.push(configResult.error)
      let hooks
      if (hooksResult.error === undefined) hooks = hooksFromResponse(hooksResult.value, warnings)
      else {
        hooks = []
        warnings.push(hooksResult.error)
      }
      if (!trusted) {
        const preview = previewProjectHooks(cwd)
        hooks.push(...preview.hooks)
        warnings.push(...preview.warnings)
      }
      const servers = reviewCodexMcpServers(mcpResult.value ?? [], projectServers, trusted)
      return {
        trusted: trusted === true,
        mcpServers: servers,
        hooks,
        hookPolicy: null,
        warnings,
        ...(mcpResult.error === undefined ? {} : { mcpError: mcpResult.error }),
      }
    },

    async auditTrust(sessionId, cwd) {
      const rpc = await ensure()
      const result = await rpc.request('config/value/write', {
        keyPath: `projects.${JSON.stringify(cwd)}.trust_level`,
        value: 'trusted',
        mergeStrategy: 'upsert',
      })
      if (result?.status !== undefined && result.status !== 'ok') throw new Error(`codex: could not trust project: ${result.status}`)
      return { trusted: true }
    },

    async auditHook(sessionId, cwd, key, trusted) {
      if (typeof key !== 'string' || key === '') throw new Error('codex: a hook key is required')
      const rpc = await ensure()
      const response = await rpc.request('hooks/list', { cwds: [cwd] })
      let hook
      for (const entry of response?.data ?? []) {
        for (const row of entry?.hooks ?? []) if (row?.key === key) hook = row
      }
      if (hook === undefined) throw new Error(`codex: hook not found: ${key}`)
      if (hook.isManaged === true || hook.trustStatus === 'managed') {
        const error = new Error('codex: managed hooks cannot be changed')
        error.code = 'unsupported'
        throw error
      }
      const keyPath = `hooks.state.${JSON.stringify(key)}.trusted_hash`
      let value = null
      if (trusted === true) {
        if (typeof hook.currentHash !== 'string' || hook.currentHash === '') throw new Error(`codex: hook has no current hash: ${key}`)
        value = hook.currentHash
      }
      const result = await rpc.request('config/value/write', { keyPath, value, mergeStrategy: 'upsert' })
      if (result?.status !== undefined && result.status !== 'ok') throw new Error(`codex: could not update hook trust: ${result.status}`)
      return { key, trusted: trusted === true }
    },

    // One shared app-server serves every thread, so a thread only stays closeable
    // while that process is up.
    heldSessions() {
      const held = new Set(routers.keys())
      if (client !== undefined) for (const id of ownThreads) held.add(id)
      return [...held]
    },

    async closeSession(sessionId) {
      const rpc = client
      const router = routers.get(sessionId)
      let closed = false
      if (router !== undefined) {
        const turnId = turnIds.get(sessionId)
        if (rpc !== undefined && turnId !== undefined) await rpc.request('turn/interrupt', { threadId: sessionId, turnId }).catch(() => {})
        router.close()
        closed = true
      }
      if (rpc !== undefined && !rpc.closed) {
        await rpc.request('thread/unsubscribe', { threadId: sessionId }).catch(() => {})
        ownThreads.delete(sessionId)
        loadedThreads.delete(sessionId)
        // One shared app-server serves every thread; close the process only
        // when no other session still needs it.
        if (routers.size === 0 && turnIds.size === 0) {
          rpc.close()
          if (client === rpc) client = undefined
          closed = true
        }
      }
      return { closed }
    },

    dispose() {
      for (const router of routers.values()) router.fail('codex: provider unloaded')
      routers.clear()
      ownThreads.clear()
      loadedThreads.clear()
      resetLiveThreads()
      client?.close()
      client = undefined
    },
  }
}
