import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { unwrap } from '../remote.js'
import { createSidebarStore } from './sidebarStore.js'
import { isLive } from './live.js'
import { selectOpenWindow } from './transcript-window.js'
import { mergePageEvents } from './transcript-pages.js'

export { isLive }

const TURN_POLL_MS = 250
const APPROVAL_POLL_MS = 600
const LIST_REFRESH_MS = 4_000
const ACTIVE_REFRESH_MS = 2_000
const TASK_REFRESH_MS = 1_500
const TAIL_POLL_MS = 1_500
const TAIL_QUIET_READS = 5
const TAIL_MAX_READS = 20

export const SOURCES = ['dsh', 'claude', 'codex']

const VIEW_DEFAULTS = { source: 'dsh', selected: {}, query: '', expanded: {}, showArchived: false, groupBy: 'project', launch: {} }
const EMPTY_HISTORY = { cursor: null, tailCursor: null, olderCount: 0, hasEarlier: false, historyPartial: false, olderLoading: false, olderError: null, historyStatus: 'idle' }

function emptyBucket() {
  return { list: [], workspaces: [], workspaceOrder: [], workspaceNames: {}, active: {}, loaded: false, loading: false, error: null, at: 0 }
}

function transcriptKey(provider, sessionId) {
  return `${provider}:${sessionId}`
}

/**
 * Browser-side owner of the foreign session data: provider status, per-source
 * session lists, the open transcript, and the live turn polled from the host.
 * View state (source, selection, search) lives here too so the switcher, the
 * list and the page read one snapshot.
 */
export class AgentCliController {
  constructor(call) {
    this.call = call
    this.view = createSnapshotStore(structuredClone(VIEW_DEFAULTS), { persist: { name: 'dsh.agents.view.v1' } })
    // Rehydration replaces the state wholesale, so a view persisted by an
    // older version can lack keys added since; fill them before anything reads.
    this.view.update(d => {
      if (d.showArchived === undefined && d.showHidden !== undefined) d.showArchived = d.showHidden === true
      delete d.showHidden
      for (const key of Object.keys(VIEW_DEFAULTS)) if (d[key] === undefined) d[key] = structuredClone(VIEW_DEFAULTS[key])
      if (!SOURCES.includes(d.source)) d.source = 'dsh'
    })
    this.providers = createSnapshotStore({ list: [], loaded: false, error: null })
    this.sessions = createSnapshotStore({ byProvider: {} })
    this.models = createSnapshotStore({ byProvider: {} })
    this.chrome = createSnapshotStore({ headerMounted: false, headerFailed: false })
    this.transcript = createSnapshotStore({
      key: null,
      provider: null,
      session: null,
      events: [],
      index: {},
      loading: false,
      error: null,
      turn: null,
      sending: false,
      ...EMPTY_HISTORY,
      cwd: null,
      newNonce: 0,
      tasks: [],
      usage: null,
      tailing: false,
      rootId: null,
      rootTitle: null,
      childId: null,
      child: null,
      subagents: [],
      subagentsLoaded: false,
      subagentsLoading: false,
      subagentsError: null,
      seq: 0,
    })
    this.settings = createSnapshotStore({ providers: {}, loaded: false, error: null })
    this.sidebar = createSidebarStore()
    this.sourceChanged = () => {}
    this.pollTimer = undefined
    this.listTimer = undefined
    this.activeTimer = undefined
    this.taskTimer = undefined
    this.tailTimer = undefined
    this.taskPolling = false
    this.subagentsPolling = false
    this.pollSeq = 0
    this.pollRetries = 0
    this.polling = false
    this.turnId = undefined
    this.disposed = false
    this.pendingOlder = null
    this.onVisibility = () => {
      if (document.visibilityState !== 'visible') return
      if (this.view.getSnapshot().source !== 'dsh') {
        void this.refreshSessions()
        void this.refreshActive()
        void this.refreshTasks()
      }
      this.#resumePoll()
    }
    this.onOnline = () => { this.#resumePoll() }
  }

  // Returning from a mobile background / offline: the carrier may have dropped
  // while away, so resume the turn immediately instead of waiting out a backoff.
  #resumePoll() {
    if (this.turnId === undefined) return
    if (this.pollTimer !== undefined) clearTimeout(this.pollTimer)
    this.pollRetries = 0
    void this.#poll()
  }

  async init() {
    document.addEventListener('visibilitychange', this.onVisibility)
    window.addEventListener('online', this.onOnline)
    await Promise.all([this.loadProviders(), this.loadSettings()])
    const source = this.view.getSnapshot().source
    if (source !== 'dsh') this.setSource(source)
  }

  dispose() {
    this.disposed = true
    document.removeEventListener('visibilitychange', this.onVisibility)
    window.removeEventListener('online', this.onOnline)
    this.#stopPolling()
    this.#stopListWatcher()
    this.#stopTaskWatch()
    this.#stopTail()
  }

  bucket(provider) {
    return this.sessions.getSnapshot().byProvider[provider] ?? emptyBucket()
  }

  async loadProviders(force) {
    const answer = await this.call('providers', force === true ? true : undefined)
    this.providers.update(d => {
      d.loaded = true
      if (answer.ok) {
        d.list = answer.providers
        d.error = null
      } else d.error = answer.error
    })
  }

  async loadSettings() {
    const answer = await this.call('settings')
    this.settings.update(d => {
      d.loaded = true
      if (answer.ok) {
        d.providers = answer.providers
        d.error = null
      } else d.error = answer.error
    })
  }

  async saveSettings(providers) {
    const answer = await this.call('saveSettings', { providers })
    if (answer.ok) await this.loadSettings()
    return answer
  }

  async refreshModels(provider) {
    await this.loadModels(provider, true)
  }

  async loadModels(provider, force) {
    const bucket = this.models.getSnapshot().byProvider[provider]
    if (bucket !== undefined && bucket.loaded && force !== true) return
    this.models.update(d => { d.byProvider[provider] ??= { list: [], commands: [], defaults: {}, loaded: false, loading: false } })
    this.models.update(d => { d.byProvider[provider].loading = true })
    const answer = await this.call('models', provider)
    if (this.disposed) return
    this.models.update(d => {
      const entry = d.byProvider[provider]
      entry.loading = false
      entry.loaded = true
      if (answer.ok) {
        entry.list = answer.models
        entry.commands = answer.commands ?? []
        entry.defaults = answer.defaults ?? {}
      }
    })
  }

  /**
   * Record the launch options the open session chose. `sessionId` null is the
   * blank new-session view: nothing to persist yet, so the pick waits for the
   * session the first turn creates.
   */
  setLaunch(provider, sessionId, patch) {
    const key = sessionId ?? ''
    this.view.update(d => { d.launch[provider] ??= {}; d.launch[provider][key] = { ...(d.launch[provider][key] ?? {}), ...patch } })
    if (sessionId === undefined || sessionId === null) return Promise.resolve({ ok: true })
    return this.call('saveSessionOptions', provider, sessionId, patch).then(answer => {
      if (answer.ok && !this.disposed) this.#seedLaunch(provider, sessionId, answer.options)
      return answer
    })
  }

  #seedLaunch(provider, sessionId, options) {
    this.view.update(d => { d.launch[provider] ??= {}; d.launch[provider][sessionId] = { ...options } })
  }

  setChrome(patch) {
    const current = this.chrome.getSnapshot()
    if (Object.keys(patch).every(key => current[key] === patch[key])) return
    this.chrome.set({ ...current, ...patch })
  }

  async refreshSessions(provider = this.view.getSnapshot().source) {
    if (provider === 'dsh') return
    this.sessions.update(d => {
      d.byProvider[provider] ??= emptyBucket()
      d.byProvider[provider].loading = true
    })
    const answer = await this.call('sessions', provider)
    if (this.disposed) return
    this.sessions.update(d => {
      const bucket = d.byProvider[provider] ??= emptyBucket()
      bucket.loading = false
      bucket.loaded = true
      bucket.at = Date.now()
      if (answer.ok) {
        bucket.list = answer.sessions
        bucket.workspaces = answer.workspaces ?? []
        bucket.workspaceOrder = answer.workspaceOrder ?? []
        bucket.workspaceNames = answer.workspaceNames ?? {}
        bucket.error = null
      } else bucket.error = answer.error
    })
    if (answer.ok) {
      this.transcript.update(d => {
        if (d.provider !== provider) return
        if (d.session !== null) {
          const row = answer.sessions.find(item => item.id === d.session.id)
          if (row !== undefined) d.session = { ...d.session, ...row }
        }
        if (d.rootId !== null && d.rootId !== undefined) {
          const rootRow = answer.sessions.find(item => item.id === d.rootId)
          if (rootRow !== undefined) d.rootTitle = rootRow.title
        }
      })
    }
    void this.refreshActive(provider)
  }

  // Sidebar dots for sessions other than the open one: the host's live turns,
  // refreshed on a short cadence so "running / awaiting approval" stays current.
  async refreshActive(provider = this.view.getSnapshot().source) {
    if (provider === 'dsh') return
    const answer = await this.call('activeTurns', provider)
    if (this.disposed || !answer.ok) return
    this.sessions.update(d => {
      const bucket = d.byProvider[provider] ??= emptyBucket()
      bucket.active = Object.fromEntries(answer.turns.map(turn => [turn.sessionId, turn.status]))
    })
  }

  setSource(source) {
    if (!SOURCES.includes(source)) return
    this.view.update(d => {
      d.source = source
      d.query = ''
    })
    if (source === 'dsh') {
      this.#stopListWatcher()
      this.#stopTaskWatch()
    } else {
      if (!this.bucket(source).loaded) void this.refreshSessions(source)
      void this.loadModels(source)
      this.#startListWatcher()
      this.#ensureTaskWatch()
      const selected = this.view.getSnapshot().selected[source] ?? null
      const current = this.transcript.getSnapshot()
      if (current.provider !== source || current.key !== transcriptKey(source, selected ?? '') || current.childId !== null) void this.open(source, selected)
    }
    this.sourceChanged(source)
  }

  setQuery(query) {
    this.view.update(d => { d.query = query })
  }

  toggleGroup(key) {
    this.view.update(d => { d.expanded[key] = !(d.expanded[key] ?? true) })
  }

  setGroupBy(groupBy) {
    this.view.update(d => { d.groupBy = groupBy })
  }

  setShowArchived(showArchived) {
    this.view.update(d => { d.showArchived = showArchived })
  }

  async loadEarlier() {
    const state = this.transcript.getSnapshot()
    if (state.provider === null || state.olderLoading || state.historyStatus === 'pending') return
    if (state.childId === null ? state.session?.id === undefined : state.rootId === undefined || state.rootId === null) return
    if (!state.hasEarlier || state.cursor === null) return
    const key = state.key
    const childId = state.childId
    const seq = state.seq
    const cursor = state.cursor
    this.transcript.update(d => { d.olderLoading = true; d.olderError = null; d.historyStatus = 'loading' })
    const answer = childId === null
      ? await this.call('transcript', state.provider, state.session.id, { before: cursor })
      : await this.call('subagentTranscript', state.provider, state.rootId, childId, { before: cursor })
    const snap = this.transcript.getSnapshot()
    if (this.disposed || snap.key !== key || snap.childId !== childId || snap.seq !== seq) return
    if (!answer.ok) {
      this.transcript.update(d => { d.olderLoading = false; d.olderError = answer.error ?? 'error'; d.historyStatus = 'error' })
      return
    }
    const page = Array.isArray(answer.events) ? answer.events : []
    const next = answer.cursor ?? null
    const hasEarlier = answer.hasEarlier === true && !(next !== null && next.offset === cursor.offset && next.aligned === cursor.aligned && page.length === 0)
    this.pendingOlder = { key, childId, seq, cursor, page, next, hasEarlier }
    let staged = false
    this.transcript.update(d => {
      if (d.cursor?.offset !== cursor.offset || d.cursor?.aligned !== cursor.aligned) return
      d.olderLoading = false
      d.historyStatus = 'pending'
      staged = true
    })
    if (!staged) {
      this.pendingOlder = null
      return
    }
    if (page.length === 0) this.consumeEarlier()
  }

  consumeEarlier() {
    const pending = this.pendingOlder
    if (pending === null) return false
    const state = this.transcript.getSnapshot()
    if (this.disposed || state.key !== pending.key || state.childId !== pending.childId || state.seq !== pending.seq
      || state.cursor?.offset !== pending.cursor.offset || state.cursor?.aligned !== pending.cursor.aligned) {
      this.pendingOlder = null
      this.transcript.update(d => { if (d.historyStatus === 'pending') d.historyStatus = 'idle' })
      return false
    }
    this.pendingOlder = null
    this.transcript.update(d => {
      if (d.key !== pending.key || d.seq !== pending.seq || d.cursor?.offset !== pending.cursor.offset || d.cursor?.aligned !== pending.cursor.aligned) return
      const merged = mergePageEvents(pending.page, d.events, d.olderCount)
      d.events = merged.events
      d.index = Object.fromEntries(merged.events.map((event, at) => [event.id, at]))
      d.olderCount = merged.olderCount
      if (pending.next !== null) d.cursor = pending.next
      d.hasEarlier = pending.hasEarlier
      d.olderLoading = false
      d.olderError = null
      d.historyStatus = 'idle'
    })
    return true
  }

  /**
   * Open a foreign session; `null` selects the blank "new session" view,
   * optionally with a working directory preset (`options.cwd`).
   */
  async open(provider, sessionId, options) {
    this.pendingOlder = null
    const newNonce = this.transcript.getSnapshot().newNonce + 1
    this.view.update(d => { d.selected[provider] = sessionId ?? undefined })
    if (sessionId === null || sessionId === undefined) {
      this.#stopPolling()
      this.#stopTail()
      const seq = this.transcript.getSnapshot().seq + 1
      this.transcript.set({
        key: transcriptKey(provider, ''),
        provider,
        session: null,
        events: [],
        index: {},
        loading: false,
        error: null,
        turn: null,
        sending: false,
        ...EMPTY_HISTORY,
        cwd: options?.cwd ?? null,
        newNonce,
        tasks: [],
        usage: null,
        rootId: null,
        rootTitle: null,
        childId: null,
        child: null,
        subagents: [],
        subagentsLoaded: false,
        subagentsLoading: false,
        subagentsError: null,
        seq,
      })
      this.#ensureTaskWatch()
      return
    }
    const key = transcriptKey(provider, sessionId)
    const seq = this.transcript.getSnapshot().seq + 1
    void this.markRead(provider, sessionId)
    this.#stopPolling()
    this.#stopTail()
    this.transcript.set({
      key,
      provider,
      session: null,
      events: [],
      index: {},
      loading: true,
      error: null,
      turn: null,
      sending: false,
      ...EMPTY_HISTORY,
      cwd: null,
      newNonce,
      tasks: [],
      usage: null,
      rootId: sessionId,
      rootTitle: null,
      childId: null,
      child: null,
      subagents: [],
      subagentsLoaded: false,
      subagentsLoading: false,
      subagentsError: null,
      seq,
    })
    this.#ensureTaskWatch()
    void this.#loadSubagents(provider, sessionId)
    const answer = await this.call('transcript', provider, sessionId, undefined)
    if (this.disposed || this.transcript.getSnapshot().key !== key || this.transcript.getSnapshot().seq !== seq) return
    if (!answer.ok) {
      // A persisted selection can outlive its session file (deleted/renamed);
      // fall back to the blank view instead of stranding the reader on an error.
      if (!answer.transport && /not found/.test(answer.error ?? '')) {
        this.view.update(d => { d.selected[provider] = undefined })
        this.transcript.set({
          key: transcriptKey(provider, ''),
          provider,
          session: null,
          events: [],
          index: {},
          loading: false,
          error: null,
          turn: null,
          sending: false,
          ...EMPTY_HISTORY,
          cwd: null,
          newNonce,
          tasks: [],
          usage: null,
          rootId: null,
          rootTitle: null,
          childId: null,
          child: null,
          subagents: [],
          subagentsLoaded: false,
          subagentsLoading: false,
          subagentsError: null,
          seq: seq + 1,
        })
        return
      }
      this.transcript.update(d => {
        d.loading = false
        d.error = answer.error
      })
      return
    }
    const active = Array.isArray(answer.activeTurns) ? answer.activeTurns[0] : undefined
    const { events, fromSeq } = selectOpenWindow(answer.events, active)
    this.transcript.update(d => {
      d.loading = false
      d.session = answer.session
      d.rootTitle = answer.session?.title ?? ''
      d.events = events
      d.index = Object.fromEntries(events.map((event, i) => [event.id, i]))
      d.tasks = Array.isArray(answer.tasks) ? answer.tasks : []
      d.usage = answer.usage ?? null
      d.cursor = answer.cursor ?? null
      d.tailCursor = answer.cursor ?? null
      d.olderCount = 0
      d.hasEarlier = answer.hasEarlier === true
      d.historyPartial = answer.hasEarlier === true
      d.olderLoading = false
      d.olderError = null
    })
    this.#seedLaunch(provider, sessionId, answer.options ?? {})
    if (active?.turnId !== undefined) this.#attach(active.turnId, fromSeq, active.startedAt)
    this.#ensureTaskWatch()
  }

  async openSubagent(provider, entry) {
    this.pendingOlder = null
    const state = this.transcript.getSnapshot()
    const rootId = state.provider === provider ? (state.rootId ?? state.session?.id ?? this.view.getSnapshot().selected[provider]) : this.view.getSnapshot().selected[provider]
    const childId = typeof entry === 'string' ? entry : entry?.id
    if (rootId === undefined || rootId === null || typeof childId !== 'string' || childId === '') return { ok: false, error: 'no-session' }
    const known = typeof entry === 'object' && entry !== null ? entry : state.subagents.find(candidate => candidate.id === childId)
    const key = transcriptKey(provider, rootId)
    const seq = state.seq + 1
    this.#stopPolling()
    this.#stopTail()
    this.transcript.update(d => ({
      ...d,
      key,
      provider,
      rootId,
      childId,
      child: known ?? { id: childId, parentId: rootId, label: childId, mode: 'unknown', activity: 'inactive' },
      session: null,
      events: [],
      index: {},
      loading: true,
      error: null,
      turn: null,
      sending: false,
      ...EMPTY_HISTORY,
      cwd: null,
      tasks: [],
      usage: null,
      seq,
    }))
    this.#ensureTaskWatch()
    void this.#loadSubagents(provider, rootId)
    const answer = await this.call('subagentTranscript', provider, rootId, childId, undefined)
    const snap = this.transcript.getSnapshot()
    if (this.disposed || snap.key !== key || snap.childId !== childId || snap.seq !== seq) return answer
    if (!answer.ok) {
      this.transcript.update(d => {
        d.loading = false
        d.error = answer.error
      })
      return answer
    }
    this.transcript.update(d => {
      d.loading = false
      d.session = answer.session
      if (answer.subagent !== undefined && answer.subagent !== null) d.child = { ...(d.child ?? {}), ...answer.subagent }
      d.events = Array.isArray(answer.events) ? answer.events : []
      d.index = Object.fromEntries(d.events.map((event, i) => [event.id, i]))
      d.tasks = Array.isArray(answer.tasks) ? answer.tasks : []
      d.usage = answer.usage ?? null
      d.cursor = answer.cursor ?? null
      d.tailCursor = answer.cursor ?? null
      d.olderCount = 0
      d.hasEarlier = answer.hasEarlier === true
      d.historyPartial = answer.hasEarlier === true
      d.olderLoading = false
      d.olderError = null
    })
    this.#ensureTaskWatch()
    return answer
  }

  async loadSubagentTranscript(provider, parentSessionId, childId, page) {
    if (parentSessionId === undefined || parentSessionId === null || typeof childId !== 'string' || childId === '') return { ok: false, error: 'no-session' }
    return this.call('subagentTranscript', provider, parentSessionId, childId, page)
  }

  async refreshSubagents() {
    const state = this.transcript.getSnapshot()
    if (state.provider === null || state.rootId === undefined) return { ok: false, error: 'no-session' }
    return this.#loadSubagents(state.provider, state.rootId)
  }

  async #loadSubagents(provider, rootId) {
    if (this.subagentsPolling || this.disposed) return { ok: false, error: 'busy' }
    this.subagentsPolling = true
    this.transcript.update(d => {
      if (d.provider === provider && d.rootId === rootId) d.subagentsLoading = true
    })
    try {
      const answer = await this.call('subagents', provider, rootId)
      if (this.disposed) return answer
      this.transcript.update(d => {
        if (d.provider !== provider || d.rootId !== rootId) return
        d.subagentsLoading = false
        d.subagentsLoaded = true
        if (answer.ok) {
          d.subagents = Array.isArray(answer.entries) ? answer.entries : []
          d.subagentsError = null
          if (d.childId !== null) {
            const entry = d.subagents.find(candidate => candidate.id === d.childId)
            if (entry !== undefined) d.child = { ...(d.child ?? {}), ...entry }
          }
        } else d.subagentsError = answer.error ?? 'error'
      })
      return answer
    } finally {
      this.subagentsPolling = false
    }
  }

  /**
   * Send a message. A live turn takes it as steering input; otherwise
   * `sessionId` undefined starts a new CLI session in `cwd`.
   */
  async send(provider, request) {
    const state = this.transcript.getSnapshot()
    if (state.sending) return { ok: false, error: 'busy' }
    if (this.turnId !== undefined && state.turn !== null && isLive(state.turn.status)) {
      const answer = await this.#steer(request)
      if (answer.ok || answer.code !== 'not-live') return answer
    }
    return this.#startTurn(provider, request)
  }

  async #steer({ text, images }) {
    const turnId = this.turnId
    this.transcript.update(d => {
      d.sending = true
      d.error = null
    })
    const answer = await this.call('steerTurn', turnId, { text, images })
    if (this.disposed) return answer
    this.transcript.update(d => { d.sending = false })
    if (!answer.ok && answer.code !== 'not-live') this.transcript.update(d => { d.error = answer.error })
    return answer
  }

  async #startTurn(provider, { sessionId, cwd, text, options, images }) {
    const state = this.transcript.getSnapshot()
    if (state.sending) return { ok: false, error: 'busy' }
    const workingDir = cwd ?? state.session?.cwd
    if (!workingDir) return { ok: false, error: 'no-cwd' }
    this.transcript.update(d => {
      d.sending = true
      d.error = null
    })
    // Claude has no compaction RPC, so /compact rides a normal turn; the flag only
    // tells the status row which label to show while that turn runs.
    const compaction = text.trim() === '/compact'
    const answer = await this.call('startTurn', provider, { sessionId, cwd: workingDir, text, options, images, compaction })
    if (this.disposed) return answer
    this.transcript.update(d => { d.sending = false })
    if (!answer.ok) {
      this.transcript.update(d => { d.error = answer.error })
      return answer
    }
    this.pendingCwd = workingDir
    if (answer.sessionId !== undefined) this.#adoptSession(provider, answer.sessionId, workingDir)
    this.#attach(answer.turnId, 0, undefined, compaction)
    return answer
  }

  async cancel() {
    if (this.turnId === undefined) return
    await this.call('cancelTurn', this.turnId)
    void this.refreshActive()
  }

  async review(provider, sessionId, cwd, target) {
    if (sessionId === undefined) return { ok: false, error: 'no-session' }
    const state = this.transcript.getSnapshot()
    if (state.sending) return { ok: false, error: 'busy' }
    this.transcript.update(d => {
      d.sending = true
      d.error = null
    })
    const answer = await this.call('reviewSession', provider, sessionId, cwd, target)
    if (this.disposed) return answer
    this.transcript.update(d => { d.sending = false })
    if (!answer.ok) {
      this.transcript.update(d => { d.error = answer.error })
      return answer
    }
    if (answer.turnId !== undefined) this.#attach(answer.turnId, 0)
    return answer
  }

  async command(provider, sessionId, cwd, op, arg) {
    if (sessionId === undefined) return { ok: false, error: 'no-session' }
    const answer = await this.call('commandSession', provider, sessionId, cwd, op, arg)
    if (!answer.ok || this.disposed) return answer
    if (op === 'fork' && answer.id !== undefined) {
      await this.open(provider, answer.id, { cwd: answer.cwd })
      void this.refreshSessions(provider)
    } else if (op === 'archive' || op === 'delete') {
      void this.open(provider, null, { cwd })
      void this.refreshSessions(provider)
    } else if (op === 'unarchive') {
      this.sessions.update(d => {
        const row = d.byProvider[provider]?.list.find(item => item.id === sessionId)
        if (row !== undefined) row.archived = false
      })
      this.transcript.update(d => {
        if (d.provider === provider && d.session?.id === sessionId) d.session = { ...d.session, archived: false }
      })
      void this.refreshSessions(provider)
    } else if (op === 'cd' && answer.cwd !== undefined) {
      this.transcript.update(d => {
        if (d.session !== null) d.session = { ...d.session, cwd: answer.cwd }
      })
      this.sessions.update(d => {
        const row = d.byProvider[provider]?.list.find(item => item.id === sessionId)
        if (row !== undefined) row.cwd = answer.cwd
      })
    }
    return answer
  }

  async resumeSession(provider, query) {
    const rows = this.sessions.getSnapshot().byProvider[provider]?.list ?? []
    const text = String(query ?? '').trim()
    if (text === '') return { ok: false, error: 'no-match' }
    const needle = text.toLowerCase()
    const row = rows.find(item => item.id === text) ?? rows.find(item => item.title.toLowerCase().includes(needle))
    if (row === undefined) return { ok: false, error: 'no-match' }
    await this.open(provider, row.id)
    return { ok: true, id: row.id, title: row.title }
  }

  async compact(provider, sessionId) {
    const state = this.transcript.getSnapshot()
    if (state.sending || sessionId === undefined) return { ok: false, error: 'busy' }
    this.transcript.update(d => {
      d.sending = true
      d.error = null
    })
    const answer = await this.call('compactSession', provider, sessionId)
    if (this.disposed) return answer
    this.transcript.update(d => { d.sending = false })
    if (!answer.ok) {
      this.transcript.update(d => { d.error = answer.error })
      return answer
    }
    this.#attach(answer.turnId, 0, undefined, true)
    return answer
  }

  async goal(provider, sessionId, op, objective) {
    if (sessionId === undefined) return { ok: false, error: 'no-session' }
    if (op !== 'set') return this.call('goalSession', provider, sessionId, op, objective)
    const state = this.transcript.getSnapshot()
    if (state.sending) return { ok: false, error: 'busy' }
    this.transcript.update(d => {
      d.sending = true
      d.error = null
    })
    const answer = await this.call('goalSession', provider, sessionId, op, objective)
    if (this.disposed) return answer
    this.transcript.update(d => { d.sending = false })
    if (!answer.ok) {
      this.transcript.update(d => { d.error = answer.error })
      return answer
    }
    if (answer.turnId !== undefined) this.#attach(answer.turnId, 0)
    return answer
  }

  async goalGet(provider, sessionId) {
    if (sessionId === undefined) return { ok: false, error: 'no-session' }
    return this.call('goalSession', provider, sessionId, 'get', undefined)
  }

  async mcp(provider, sessionId, cwd, op, payload) {
    if (sessionId === undefined) return { ok: false, error: 'no-session' }
    return this.call('mcpSession', provider, sessionId, cwd, op, payload)
  }

  async compactionSummary(provider, sessionId, boundaryId) {
    if (sessionId === undefined) return { ok: false, error: 'no-session' }
    return this.call('compactionSummary', provider, sessionId, boundaryId)
  }

  async answer(requestId, decision) {
    if (this.turnId === undefined) return
    await this.call('answerApproval', this.turnId, requestId, decision)
    void this.refreshActive()
  }

  async answerQuestion(requestId, answers) {
    if (this.turnId === undefined) return
    await this.call('answerQuestion', this.turnId, requestId, answers)
    void this.refreshActive()
  }

  async addWorkspace(provider, path) {
    const answer = await this.call('addWorkspace', provider, path)
    if (answer.ok && !this.disposed) this.sessions.update(d => { (d.byProvider[provider] ??= emptyBucket()).workspaces = answer.workspaces })
    return answer
  }

  async removeWorkspace(provider, path) {
    const answer = await this.call('removeWorkspace', provider, path)
    if (answer.ok && !this.disposed) this.sessions.update(d => { (d.byProvider[provider] ??= emptyBucket()).workspaces = answer.workspaces })
    return answer
  }

  async reorderWorkspaces(provider, paths) {
    const apply = order => {
      if (this.disposed) return
      this.sessions.update(d => { (d.byProvider[provider] ??= emptyBucket()).workspaceOrder = order })
    }
    // The list re-renders from this before the host answers, so a drop lands at once.
    apply(paths)
    const answer = await this.call('reorderWorkspaces', provider, paths)
    if (answer.ok) apply(answer.workspaceOrder ?? paths)
    return answer
  }

  async renameWorkspace(provider, path, name) {
    const answer = await this.call('renameWorkspace', provider, path, name)
    if (answer.ok && !this.disposed) {
      this.sessions.update(d => {
        const bucket = d.byProvider[provider] ??= emptyBucket()
        bucket.workspaceNames = answer.workspaceNames ?? { ...bucket.workspaceNames, [path]: name }
      })
    }
    return answer
  }

  async rename(provider, sessionId, title) {
    const answer = await this.call('renameSession', provider, sessionId, title)
    if (answer.ok) {
      const value = typeof answer.title === 'string' && answer.title !== '' ? answer.title : title
      this.sessions.update(d => {
        const row = d.byProvider[provider]?.list.find(item => item.id === sessionId)
        if (row !== undefined) row.title = value
      })
      this.transcript.update(d => {
        if (d.provider !== provider) return
        if (d.session?.id === sessionId) d.session.title = value
        if (d.rootId === sessionId) d.rootTitle = value
      })
    }
    return answer
  }

  async archive(provider, sessionId, cwd, archived) {
    if (sessionId === undefined) return { ok: false, error: 'no-session' }
    const answer = await this.call('commandSession', provider, sessionId, cwd ?? '', archived ? 'archive' : 'unarchive', undefined)
    if (!answer.ok || this.disposed) return answer
    this.sessions.update(d => {
      const row = d.byProvider[provider]?.list.find(item => item.id === sessionId)
      if (row !== undefined) row.archived = archived
    })
    this.transcript.update(d => {
      if (d.provider === provider && d.session?.id === sessionId) d.session = { ...d.session, archived }
    })
    void this.refreshSessions(provider)
    return answer
  }

  // Opening a session acknowledges its completion dot. The local row flips at once
  // so the dot never flashes while the host record catches up.
  async markRead(provider, sessionId) {
    if (provider === 'dsh' || typeof sessionId !== 'string' || sessionId === '') return { ok: true }
    this.sessions.update(d => {
      const row = d.byProvider[provider]?.list.find(item => item.id === sessionId)
      if (row !== undefined) row.unread = false
    })
    return this.call('markSessionRead', provider, sessionId)
  }

  #adoptSession(provider, sessionId, cwd) {
    const blank = this.transcript.getSnapshot().session?.id === undefined
    const pending = this.view.getSnapshot().launch[provider]?.['']
    this.view.update(d => { d.selected[provider] = sessionId })
    this.transcript.update(d => {
      d.key = transcriptKey(provider, sessionId)
      d.provider = provider
      d.rootId = sessionId
      d.rootTitle = d.session?.title ?? ''
      d.childId = null
      d.child = null
      d.session = { ...(d.session ?? {}), provider, id: sessionId, cwd: cwd ?? d.session?.cwd, title: d.session?.title ?? '' }
    })
    // The blank view has no session to file a choice under, so what the first turn
    // launched with becomes this session's own; later blanks start from the default.
    if (blank && pending !== undefined) {
      this.view.update(d => { delete d.launch[provider][''] })
      if (Object.values(pending).some(value => value !== '')) void this.setLaunch(provider, sessionId, pending)
    }
    this.#ensureTaskWatch()
    void this.refreshTasks()
  }

  #attach(turnId, fromSeq, startedAt, compaction) {
    this.#stopPolling()
    this.turnId = turnId
    this.pollSeq = fromSeq
    this.pollRetries = 0
    this.transcript.update(d => { d.turn = { id: turnId, status: 'running', error: null, startedAt: startedAt ?? Date.now(), compaction: compaction === true } })
    void this.refreshActive()
    this.#ensureTaskWatch()
    void this.#poll()
  }

  async #poll() {
    const turnId = this.turnId
    if (turnId === undefined || this.disposed || this.polling) return
    this.polling = true
    try {
      await this.#pollOnce(turnId)
    } finally {
      this.polling = false
    }
  }

  async #pollOnce(turnId) {
    const key = this.transcript.getSnapshot().key
    const answer = await this.call('pollTurn', turnId, this.pollSeq)
    if (this.disposed || this.turnId !== turnId) return
    if (!answer.ok) {
      if (answer.transport) {
        // Carrier dropped (mobile background / offline): the turn still runs on
        // the host, so keep it and retry with backoff rather than erroring out.
        this.pollRetries = Math.min(this.pollRetries + 1, 6)
        this.pollTimer = setTimeout(() => { void this.#poll() }, Math.min(8000, 400 * 2 ** this.pollRetries))
        return
      }
      // The host no longer knows the turn (reaped after retention): reload the
      // transcript, which reattaches to any live turn or falls back to history.
      this.turnId = undefined
      const current = this.transcript.getSnapshot()
      if (current.provider !== null && current.session?.id !== undefined) {
        void this.open(current.provider, current.session.id)
        return
      }
      this.transcript.update(d => { d.turn = { id: turnId, status: 'error', error: answer.error } })
      return
    }
    this.pollRetries = 0
    this.pollSeq = answer.seq
    const current = this.transcript.getSnapshot()
    if (current.key === key || answer.sessionId !== undefined) {
      this.transcript.update(d => {
        for (const event of answer.events) {
          const at = d.index[event.id]
          if (at === undefined) {
            d.index[event.id] = d.events.length
            d.events.push(event)
          } else d.events[at] = { ...d.events[at], ...event }
        }
        d.turn = { id: turnId, status: answer.status, error: answer.error ?? null, startedAt: d.turn?.startedAt, compaction: answer.compaction === true }
        // Occupancy moves every step; the cumulative figures only come back from
        // the transcript once the turn settles, so leave them alone here.
        if (answer.context !== undefined && d.usage !== null) d.usage = { ...d.usage, ...answer.context }
      })
      if (answer.sessionId !== undefined && current.session?.id !== answer.sessionId) {
        this.#adoptSession(current.provider ?? this.view.getSnapshot().source, answer.sessionId, this.pendingCwd ?? current.session?.cwd)
      }
    }
    if (isLive(answer.status)) {
      this.pollTimer = setTimeout(() => { void this.#poll() }, answer.status === 'awaiting' ? APPROVAL_POLL_MS : TURN_POLL_MS)
      return
    }
    this.turnId = undefined
    const settledProvider = current.provider ?? this.view.getSnapshot().source
    const settledSession = this.transcript.getSnapshot().session?.id
    // The turn this browser drove just ended; acknowledge it here so the dot only
    // stays for sessions the user has walked away from.
    if (settledSession !== undefined) void this.markRead(settledProvider, settledSession)
    void this.refreshSessions(settledProvider)
    void this.refreshActive(settledProvider)
    // A stream carries no frame for everything the CLI writes: a compaction
    // boundary, a slash command's own output. Re-read disk so those land now
    // instead of at the next background-task change or session reopen.
    void this.#refreshTranscriptEvents()
    void this.refreshTasks()
    void this.#refreshUsage()
  }

  async #refreshUsage() {
    const state = this.transcript.getSnapshot()
    if (state.provider === null || state.session?.id === undefined || state.childId !== null) return
    const key = state.key
    const answer = await this.call('transcript', state.provider, state.session.id, undefined)
    if (this.disposed || this.transcript.getSnapshot().key !== key || !answer.ok) return
    this.transcript.update(d => { d.usage = answer.usage ?? null })
  }

  // Background tasks keep running after the turn's result; watch them while
  // any is live, then let the settled rows rest until the next turn.
  async refreshTasks() {
    const state = this.transcript.getSnapshot()
    const provider = state.provider
    const rootId = state.rootId
    if (provider === null || rootId === undefined || rootId === null || this.disposed || this.taskPolling) return
    this.taskPolling = true
    try {
      if (state.childId !== null) {
        await this.#loadSubagents(provider, rootId)
        await this.#refreshChildEvents()
        return
      }
      const sessionId = state.session?.id
      if (sessionId === undefined) {
        await this.#loadSubagents(provider, rootId)
        return
      }
      const answer = await this.call('tasks', provider, sessionId)
      const snap = this.transcript.getSnapshot()
      if (this.disposed || snap.session?.id !== sessionId || snap.childId !== null || snap.rootId !== rootId) return
      if (answer.ok && Array.isArray(answer.tasks)) {
        this.transcript.update(d => { d.tasks = answer.tasks })
        // A background shell writes its result to the transcript only when it
        // settles; re-read the records when the task set changes so the open
        // conversation keeps updating after the turn ended.
        const signature = `${sessionId}:${answer.tasks.map(task => `${task.id}:${task.status}`).join('|')}`
        if (signature !== this.taskSignature) {
          this.taskSignature = signature
          void this.#refreshTranscriptEvents()
        }
      }
      await this.#loadSubagents(provider, rootId)
    } finally {
      this.taskPolling = false
      this.#ensureTaskWatch()
    }
  }

  async #refreshChildEvents() {
    const state = this.transcript.getSnapshot()
    if (state.provider === null || state.rootId === undefined || state.rootId === null || state.childId === null) return
    const key = state.key
    const rootId = state.rootId
    const childId = state.childId
    const seq = state.seq
    const from = state.tailCursor ?? null
    const answer = from === null
      ? await this.call('subagentTranscript', state.provider, rootId, childId, undefined)
      : await this.call('subagentTranscript', state.provider, rootId, childId, { from })
    if (this.disposed) return
    const snap = this.transcript.getSnapshot()
    if (snap.key !== key || snap.rootId !== rootId || snap.childId !== childId || snap.seq !== seq || !answer.ok) return
    if (from !== null) {
      if (!Array.isArray(answer.events)) return
      let resetHistory = false
      this.transcript.update(d => {
        const sameRegion = d.tailCursor !== null
          && d.tailCursor.offset === from.offset && d.tailCursor.aligned === from.aligned
          && answer.cursor !== null && answer.cursor !== undefined
          && answer.cursor.offset === from.offset && answer.cursor.aligned === from.aligned
        if (sameRegion) {
          const merged = mergePageEvents(d.events.slice(0, d.olderCount), answer.events)
          d.events = merged.events
          d.index = Object.fromEntries(merged.events.map((event, at) => [event.id, at]))
          return
        }
        d.events = answer.events
        d.index = Object.fromEntries(answer.events.map((event, at) => [event.id, at]))
        d.olderCount = 0
        d.cursor = answer.cursor ?? null
        d.tailCursor = answer.cursor ?? null
        d.hasEarlier = answer.hasEarlier === true
        d.historyPartial = d.historyPartial || answer.hasEarlier === true
        d.olderLoading = false
        d.olderError = null
        d.historyStatus = 'idle'
        resetHistory = true
      })
      if (resetHistory) this.pendingOlder = null
      return
    }
    if (!Array.isArray(answer.events)) return
    this.transcript.update(d => {
      d.events = answer.events
      d.index = Object.fromEntries(answer.events.map((event, at) => [event.id, at]))
      if (answer.session !== undefined && answer.session !== null) d.session = answer.session
      if (answer.subagent !== undefined && answer.subagent !== null) d.child = { ...(d.child ?? {}), ...answer.subagent }
      if (Array.isArray(answer.tasks)) d.tasks = answer.tasks
      if (answer.usage !== undefined) d.usage = answer.usage ?? d.usage
      d.cursor = answer.cursor ?? null
      d.tailCursor = answer.cursor ?? null
      d.olderCount = 0
      d.hasEarlier = answer.hasEarlier === true
      d.historyPartial = d.historyPartial || answer.hasEarlier === true
      d.olderLoading = false
      d.olderError = null
      d.historyStatus = 'idle'
    })
  }

  async #refreshTranscriptEvents(reads = 0, quiet = 0) {
    const state = this.transcript.getSnapshot()
    if (state.provider === null || state.session?.id === undefined) return
    // While a turn is live its own poll streams events; re-reading disk here
    // would duplicate them under different ids. Only refresh once it settled.
    if (state.turn !== null && isLive(state.turn.status)) { this.#stopTail(); return }
    const key = state.key
    const seq = state.seq
    const childId = state.childId
    const from = state.tailCursor ?? null
    const answer = from === null
      ? await this.call('transcript', state.provider, state.session.id, undefined)
      : await this.call('transcript', state.provider, state.session.id, { from })
    const snap = this.transcript.getSnapshot()
    if (this.disposed || snap.key !== key || snap.seq !== seq || snap.childId !== childId || !answer.ok) return
    const current = this.transcript.getSnapshot()
    const previousTail = from === null ? current.events.length : Math.max(0, current.events.length - current.olderCount)
    const grew = answer.events.length !== previousTail
    let resetHistory = false
    this.transcript.update(d => {
      const sameRegion = from !== null && d.tailCursor !== null
        && d.tailCursor.offset === from.offset && d.tailCursor.aligned === from.aligned
        && answer.cursor !== null && answer.cursor !== undefined
        && answer.cursor.offset === from.offset && answer.cursor.aligned === from.aligned
      if (sameRegion) {
        const merged = mergePageEvents(d.events.slice(0, d.olderCount), answer.events)
        d.events = merged.events
        d.index = Object.fromEntries(merged.events.map((event, at) => [event.id, at]))
        return
      }
      d.events = answer.events
      d.index = Object.fromEntries(answer.events.map((event, at) => [event.id, at]))
      d.olderCount = 0
      d.cursor = answer.cursor ?? null
      d.tailCursor = answer.cursor ?? null
      d.hasEarlier = answer.hasEarlier === true
      d.historyPartial = d.historyPartial || answer.hasEarlier === true
      d.olderLoading = false
      d.olderError = null
      d.historyStatus = 'idle'
      d.usage = answer.usage ?? d.usage
      resetHistory = true
    })
    if (resetHistory) this.pendingOlder = null
    // The CLI keeps working after its turn settles — a background task wakes it,
    // it verifies the result, and only then does the turn's last word and any
    // goal outcome land. The task signature flips seconds before that, so keep
    // reading until the transcript stops growing.
    if (reads >= TAIL_MAX_READS || (!grew && quiet >= TAIL_QUIET_READS)) { this.#stopTail(); return }
    this.#armTail(reads + 1, grew ? 0 : quiet + 1)
  }

  #armTail(reads, quiet) {
    this.transcript.update(d => { d.tailing = true })
    if (this.tailTimer !== undefined) clearTimeout(this.tailTimer)
    this.tailTimer = setTimeout(() => {
      this.tailTimer = undefined
      if (document.visibilityState === 'visible') void this.#refreshTranscriptEvents(reads, quiet)
      else this.#armTail(reads, quiet)
    }, TAIL_POLL_MS)
  }

  #stopTail() {
    if (this.tailTimer !== undefined) clearTimeout(this.tailTimer)
    this.tailTimer = undefined
    this.transcript.update(d => { d.tailing = false })
  }

  #ensureTaskWatch() {
    const state = this.transcript.getSnapshot()
    // Keep watching while a foreign session is open: an external session has no
    // plugin-driven turn, so a subagent/background shell started after opening
    // would otherwise never be discovered (the chip never appears).
    const wanted = state.provider !== null && state.provider !== 'dsh' && ((state.rootId !== undefined && state.rootId !== null) || state.session?.id !== undefined)
    if (wanted && this.taskTimer === undefined) {
      this.taskTimer = setInterval(() => {
        if (document.visibilityState === 'visible') void this.refreshTasks()
      }, TASK_REFRESH_MS)
    } else if (!wanted) this.#stopTaskWatch()
  }

  #stopTaskWatch() {
    if (this.taskTimer !== undefined) clearInterval(this.taskTimer)
    this.taskTimer = undefined
  }

  loadTaskOutput(taskId) {
    const state = this.transcript.getSnapshot()
    if (state.provider === null || state.session?.id === undefined) return Promise.resolve({ ok: false, error: 'no session' })
    return this.call('taskOutput', state.provider, state.session.id, taskId)
  }

  stopTask(taskId) {
    const state = this.transcript.getSnapshot()
    if (state.provider === null || state.session?.id === undefined) return Promise.resolve({ ok: false, error: 'no session' })
    return this.call('stopTask', state.provider, state.session.id, taskId)
  }

  async closeSession(provider, sessionId) {
    if (sessionId === undefined) return { ok: false, error: 'no-session' }
    const answer = await this.call('closeSession', provider, sessionId)
    if (this.disposed) return answer
    if (!answer.ok) {
      this.transcript.update(d => { d.error = answer.error })
      return answer
    }
    void this.refreshTasks()
    void this.refreshActive(provider)
    return answer
  }

  #stopPolling() {
    if (this.pollTimer !== undefined) clearTimeout(this.pollTimer)
    this.pollTimer = undefined
    this.turnId = undefined
  }

  #startListWatcher() {
    if (this.listTimer === undefined) {
      this.listTimer = setInterval(() => {
        if (document.visibilityState === 'visible') void this.refreshSessions()
      }, LIST_REFRESH_MS)
    }
    if (this.activeTimer === undefined) {
      this.activeTimer = setInterval(() => {
        if (document.visibilityState === 'visible') void this.refreshActive()
      }, ACTIVE_REFRESH_MS)
    }
  }

  #stopListWatcher() {
    if (this.listTimer !== undefined) clearInterval(this.listTimer)
    this.listTimer = undefined
    if (this.activeTimer !== undefined) clearInterval(this.activeTimer)
    this.activeTimer = undefined
  }
}

/**
 * Directories offered by the new-session workspace picker: pinned workspaces
 * plus every directory the CLI has sessions in, most recent first.
 * @returns {{ path: string, at: number }[]}
 */
export function workspaceOptions(bucket) {
  const byPath = new Map()
  for (const row of bucket?.list ?? []) {
    if (typeof row.cwd !== 'string' || row.cwd === '') continue
    const at = byPath.get(row.cwd) ?? 0
    if (row.updatedAt > at) byPath.set(row.cwd, row.updatedAt)
  }
  for (const workspace of bucket?.workspaces ?? []) {
    if (!byPath.has(workspace.path) || workspace.addedAt > byPath.get(workspace.path)) byPath.set(workspace.path, workspace.addedAt)
  }
  return [...byPath.entries()].map(([path, at]) => ({ path, at })).sort((a, b) => b.at - a.at)
}
