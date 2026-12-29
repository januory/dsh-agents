import { DEFAULT_FOLDED_REPLIES, presentationPolicyFor } from './transcript-policy.js'

const DETAIL_MAX = 160
const DETAIL_KEYS = [
  'title', 'description', 'objective', 'task', 'task_name', 'name', 'question', 'questions', 'prompt', 'message',
  'command', 'cmd', 'queries', 'query', 'pattern', 'url', 'uri', 'file_path', 'path', 'target', 'action', 'status',
]
const segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : undefined

function graphemes(text) {
  return segmenter === undefined ? Array.from(text) : [...segmenter.segment(text)].map(part => part.segment)
}

function normalizeDetail(value) {
  const raw = typeof value === 'string'
    ? value
    : Array.isArray(value) && value.every(item => typeof item === 'string')
      ? value.join(', ')
      : ''
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (normalized.length <= DETAIL_MAX) return normalized
  const parts = graphemes(normalized)
  if (parts.length <= DETAIL_MAX) return normalized
  return `${parts.slice(0, DETAIL_MAX - 1).join('').trimEnd()}…`
}

function questionDetail(value) {
  if (!Array.isArray(value)) return ''
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const detail = normalizeDetail(item.question)
    if (detail !== '') return detail
  }
  return ''
}

function liveToolDetail(name, input) {
  if (input !== null && typeof input === 'object') {
    for (const key of DETAIL_KEYS) {
      if (!(key in input)) continue
      const detail = key === 'questions'
        ? questionDetail(input[key])
        : normalizeDetail(input[key])
      if (detail !== '') return detail
    }
  }
  return normalizeDetail(typeof name === 'string' ? name : '')
}

/**
 * Classify one tool name into dsh's process activity categories, matching the
 * foreign CLIs' capitalized tool names case-insensitively.
 * @param {string | undefined} name
 * @returns {'read'|'readImage'|'search'|'write'|'edit'|'commands'|'code'|'webSearch'|'webFetch'|'subagents'|'plan'|'questions'|'tools'}
 */
export function toolCategory(name) {
  const lower = typeof name === 'string' ? name.toLowerCase() : ''
  if (lower === 'read' || lower === 'read_file') return 'read'
  if (lower === 'read_image' || lower === 'viewimage' || lower === 'view_image') return 'readImage'
  if (lower === 'grep' || lower === 'glob' || lower === 'search' || lower.endsWith('_inspect')) return 'search'
  if (lower === 'write' || lower === 'write_file') return 'write'
  if (lower === 'edit' || lower === 'multiedit' || lower === 'apply_patch' || lower === 'notebookedit' || lower === 'patch' || lower === 'edit_file') return 'edit'
  if (['bash', 'pwsh', 'shell', 'powershell', 'exec_command', 'write_stdin'].includes(lower) || lower.startsWith('terminal_')) return 'commands'
  if (lower === 'run_code' || lower === 'cua_run_code') return 'code'
  if (lower === 'web_search' || lower === 'websearch') return 'webSearch'
  if (lower === 'web_fetch' || lower === 'webfetch') return 'webFetch'
  if (lower === 'subagent' || lower === 'agent' || lower === 'task' || lower === 'spawnagent' || lower === 'resumeagent' || lower.startsWith('subagent_')) return 'subagents'
  if (lower === 'todo_write' || lower === 'todowrite' || lower === 'create_goal' || lower === 'update_goal' || lower === 'get_goal') return 'plan'
  if (lower === 'ask_user_question' || lower === 'request_user_input' || lower === 'askuserquestion') return 'questions'
  return 'tools'
}

function liveReasoningDetail(events) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.type !== 'thinking' || event.done !== false) continue
    const paragraphs = String(event.text ?? '').split(/\r?\n[\t ]*\r?\n/)
    for (let p = paragraphs.length - 1; p >= 0; p--) {
      const detail = normalizeDetail(paragraphs[p].replaceAll('**', ''))
      if (detail !== '') return detail
    }
  }
  return ''
}

/**
 * Rank one group's tool categories and select its live running activity.
 * @param {object[]} events
 * @param {boolean} closed
 * @returns {{ counts: { kind: string, count: number }[], running?: string, runningDetail: string }}
 */
export function summarizeGroup(events, closed) {
  const counts = new Map()
  const seen = new Set()
  const tools = []
  for (const event of events) {
    if (event.type !== 'tool') continue
    const key = event.id ?? event
    if (seen.has(key)) continue
    seen.add(key)
    const kind = toolCategory(event.name)
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
    tools.push(event)
  }
  if (events.length > 0 && events.every(event => event.type === 'context')) counts.set('context', events.length)
  let running
  let runningDetail = ''
  if (!closed) {
    let runningTime = Number.NEGATIVE_INFINITY
    for (const tool of tools) {
      if (tool.status !== 'running') continue
      const at = Number.isFinite(tool.ts) ? tool.ts : 0
      if (at >= runningTime) {
        running = toolCategory(tool.name)
        runningDetail = liveToolDetail(tool.name, tool.input)
        runningTime = at
      }
    }
    if (running === undefined) {
      let question
      for (const event of events) {
        if (event.type !== 'question' || event.status !== 'running') continue
        if (question === undefined || (event.ts ?? 0) >= (question.ts ?? 0)) question = event
      }
      if (question !== undefined) {
        running = 'questions'
        runningDetail = normalizeDetail(question.questions?.[0]?.question ?? '')
      }
    }
    if (running === undefined) runningDetail = liveReasoningDetail(events)
  }
  const ranked = [...counts]
    .map(([kind, count]) => ({ kind, count }))
    .sort((left, right) => right.count - left.count)
  return { counts: ranked, ...(running === undefined ? {} : { running }), runningDetail }
}

/**
 * Closed group title: the ranked top three categories without counts.
 * @param {{ counts: { kind: string, count: number }[] }} summary
 * @param {(key: string, params?: object) => string} t
 */
export function processTitle(summary, t) {
  const labels = summary.counts.slice(0, 3).map(({ kind }) => t(`message.stepProcess.done.${kind}`))
  const first = labels[0]
  if (first === undefined) return t('message.stepProcess.done.thinking')
  const continuation = label => label.charAt(0).toLowerCase() + label.slice(1)
  const second = labels[1]
  if (second === undefined) return first
  if (labels.length === 2) {
    const prefix = t('message.stepProcess.sharedPrefix')
    const shared = prefix !== '' && first.startsWith(prefix) && second.startsWith(prefix)
    return t('message.stepProcess.joinTwo', { first, second: continuation(shared ? second.slice(prefix.length) : second) })
  }
  const title = [first, ...labels.slice(1).map(continuation)].join(t('message.stepProcess.comma'))
  return summary.counts.length > 3 ? t('message.stepProcess.more', { title }) : title
}

/**
 * Open group title without a running tool: analysis before any non-Context
 * work, then the completed title followed by the next-step phrase.
 * @param {{ counts: { kind: string, count: number }[] }} summary
 * @param {(key: string, params?: object) => string} t
 */
export function thinkingTitle(summary, t) {
  const first = summary.counts[0]
  if (first === undefined || first.kind === 'context') return t('message.stepProcess.thinking')
  return t('message.stepProcess.thinkingNext', { title: processTitle(summary, t) })
}

function visibleEvent(event) {
  switch (event.type) {
    case 'user': return typeof event.text === 'string' && event.text.trim() !== ''
      || (event.images?.length ?? 0) > 0 || (event.imageCount ?? 0) > 0
      || (event.media?.length ?? 0) > 0 || (event.mediaCount ?? 0) > 0
    case 'assistant':
    case 'thinking':
    case 'notice':
    case 'context':
      return typeof event.text === 'string' ? event.text.trim() !== '' : true
    case 'tool':
    case 'approval':
    case 'question':
    case 'error':
      return true
    case 'turn':
      return event.reason === 'compact'
    case 'compaction':
      return event.status === 'running' || event.status === 'error'
    default:
      return false
  }
}

function normalizeStatus(status) {
  if (status === 'failed' || status === 'error') return 'failed'
  if (status === 'interrupted' || status === 'cancelled' || status === 'aborted') return 'stopped'
  return 'completed'
}

function lastEventTs(turn) {
  let last
  for (const event of turn.events) {
    if (Number.isFinite(event.ts)) last = event.ts
  }
  return last
}

function isSessionCompaction(event) {
  return event.type === 'turn' && event.reason === 'compact' && event.manual === true
}

function sessionCompactionTurn(event) {
  return {
    id: `compaction:${event.id}`,
    session: true,
    startedAt: undefined,
    closed: true,
    status: 'completed',
    events: [event],
    explicit: false,
    implicit: false,
  }
}

function splitTurnsByUser(events, live) {
  const turns = []
  let current = { id: 'implicit:0', startedAt: undefined, closed: false, events: [], implicit: true }
  turns.push(current)
  const close = () => {
    if (current.events.length === 0) return
    current.closed = true
    current.status = 'completed'
    current.endedAt = lastEventTs(current)
  }
  for (const event of events) {
    if (event.type === 'user') {
      close()
      current = { id: `user:${event.id}`, startedAt: undefined, closed: false, events: [], explicit: true }
      turns.push(current)
      current.events.push(event)
      continue
    }
    if (isSessionCompaction(event)) {
      close()
      turns.push(sessionCompactionTurn(event))
      current = { id: `implicit:${turns.length}`, startedAt: undefined, closed: false, events: [], implicit: true }
      turns.push(current)
      continue
    }
    current.events.push(event)
  }
  const last = turns[turns.length - 1]
  if (last !== undefined) {
    last.closed = !live
    if (last.closed) {
      last.status = 'completed'
      last.endedAt = lastEventTs(last)
    }
  }
  return turns.filter(turn => turn.events.length > 0)
}

function collectTurns(events, live) {
  const bounded = events.some(event => event.type === 'turn-start' || event.type === 'turn-end')
  if (!bounded) return splitTurnsByUser(events, live)
  const turns = []
  let current = null
  const closeImplicit = turn => {
    if (turn === null || turn.closed) return
    turn.closed = true
    turn.status = 'completed'
    turn.endedAt = lastEventTs(turn) ?? turn.startTs
  }
  for (const event of events) {
    if (isSessionCompaction(event)) {
      closeImplicit(current)
      turns.push(sessionCompactionTurn(event))
      current = null
      continue
    }
    if (event.type === 'turn-start') {
      closeImplicit(current)
      current = {
        id: event.turnId ?? event.id,
        startedAt: Number.isFinite(event.startedAt) ? event.startedAt : undefined,
        startTs: event.ts,
        closed: false,
        events: [],
        explicit: true,
        implicit: false,
      }
      turns.push(current)
      continue
    }
    if (event.type === 'turn-end') {
      const matches = current !== null && !current.closed
        && (current.implicit === true || event.turnId === undefined || current.id === event.turnId)
      if (!matches) {
        closeImplicit(current)
        current = {
          id: event.turnId ?? event.id,
          startedAt: undefined,
          closed: false,
          events: [],
          explicit: true,
          implicit: false,
        }
        turns.push(current)
      }
      current.closed = true
      current.status = event.status
      current.error = event.error
      current.endedAt = Number.isFinite(event.endedAt) ? event.endedAt : (Number.isFinite(event.ts) ? event.ts : undefined)
      continue
    }
    if (current === null || current.closed) {
      current = {
        id: `implicit:${turns.length}`,
        startedAt: undefined,
        closed: false,
        events: [],
        explicit: false,
        implicit: true,
      }
      turns.push(current)
    }
    current.events.push(event)
  }
  if (current !== null && !current.closed && current.events.length === 0 && turns.length > 1) {
    turns.pop()
  }
  return turns
}

function buildTurn(raw, key, policy, deferred) {
  if (raw.session === true) {
    const event = raw.events[0]
    return {
      key,
      id: raw.id,
      session: true,
      closed: true,
      status: 'completed',
      interleaved: false,
      deferred: false,
      openingCount: 0,
      entries: [{ kind: 'compact', key: `compact:${event.id}`, event, foldable: false }],
      hasContent: false,
      alwaysOpen: true,
      canCollapse: false,
      foldable: false,
    }
  }
  const closed = raw.closed
  const status = closed ? normalizeStatus(raw.status) : 'open'
  const events = raw.events.filter(visibleEvent)
  const preamble = raw.implicit === true && events.length > 0 && events.every(event => event.type === 'notice' || event.type === 'context')
  const entries = []
  let group = null
  let evidence = false
  let interleaved = false
  let finalId
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.type === 'assistant' && event.done !== false && event.localCommand !== true) { finalId = event.id; break }
  }
  const flush = groupClosed => {
    if (group === null) return
    group.closed = groupClosed
    group.summary = summarizeGroup(group.events, groupClosed)
    entries.push(group)
    group = null
  }
  for (const event of events) {
    switch (event.type) {
      case 'user':
        if (evidence) interleaved = true
        flush(true)
        entries.push({ kind: 'input', key: `in:${event.id}`, event, foldable: false })
        continue
      case 'assistant':
        evidence = true
        flush(true)
        if (event.localCommand === true) {
          entries.push({ kind: 'local', key: `local:${event.id}`, event, foldable: false })
          continue
        }
        entries.push({ kind: 'reply', key: `reply:${event.id}`, event, final: event.id === finalId, foldable: false })
        continue
      case 'error':
        flush(true)
        entries.push({ kind: 'error', key: `error:${event.id}`, event, foldable: false })
        continue
      case 'notice':
        flush(true)
        entries.push({ kind: 'notice', key: `notice:${event.id}`, event, foldable: false })
        continue
      default:
        // dsh keeps a recorded question at the Turn level (its question-reply
        // node sits at groupTree 'turn'), so an answer survives the fold.
        if (event.type === 'question' || (event.type === 'approval' && event.status === 'running')) {
          evidence = true
          flush(true)
          entries.push({ kind: 'interaction', key: `interaction:${event.id}`, event, foldable: false })
          continue
        }
        if (event.type !== 'turn' && event.type !== 'context' && event.type !== 'compaction') evidence = true
        if (group === null) {
          group = {
            kind: 'process',
            key: `${key}:g:${event.id}`,
            closed: false,
            events: [],
            summary: { counts: [], runningDetail: '' },
            foldable: false,
          }
        }
        group.events.push(event)
    }
  }
  flush(closed)
  const turnError = closed && typeof raw.error === 'string' ? raw.error.trim() : ''
  if (turnError !== '') {
    let matched = false
    for (const entry of entries) {
      if (entry.kind !== 'error' || String(entry.event.message ?? '').trim() !== turnError) continue
      entry.event = { ...entry.event, turnError: true }
      matched = true
    }
    if (!matched) {
      entries.push({
        kind: 'error',
        key: `turn-error:${key}`,
        foldable: false,
        event: {
          id: `turn-error:${key}`,
          type: 'error',
          ts: raw.endedAt ?? lastEventTs(raw) ?? raw.startedAt ?? 0,
          message: raw.error,
          turnError: true,
        },
      })
    }
  }
  let finalIndex = -1
  for (let index = 0; index < entries.length; index++) {
    if (entries[index].kind === 'reply' && entries[index].final) { finalIndex = index; break }
  }
  if (finalIndex === -1) finalIndex = entries.length
  const keepAll = policy.foldedReplies === DEFAULT_FOLDED_REPLIES
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (preamble || index >= finalIndex) continue
    if (entry.kind === 'process') entry.foldable = entry.events.length > 0
    else if (entry.kind === 'reply') entry.foldable = !keepAll
  }
  const firstNonInput = entries.findIndex(entry => entry.kind !== 'input')
  const openingCount = firstNonInput === -1 ? entries.length : firstNonInput
  const hasContent = !preamble && !interleaved && entries.some(entry => entry.foldable)
  const alwaysOpen = preamble || !closed || interleaved || status === 'stopped' || status === 'failed'
  const startedAt = closed ? raw.startedAt : undefined
  const endedAt = closed ? raw.endedAt : undefined
  return {
    key,
    id: raw.id,
    closed,
    status,
    error: raw.error,
    startedAt,
    endedAt,
    durationMs: startedAt !== undefined && endedAt !== undefined ? Math.max(1000, endedAt - startedAt) : undefined,
    interleaved,
    deferred,
    openingCount,
    entries,
    preamble,
    hasContent,
    alwaysOpen,
    canCollapse: !preamble && policy.foldCompletedTurns && closed && hasContent && !alwaysOpen,
    foldable: policy.foldCompletedTurns && closed,
  }
}

/**
 * Turn the flat provider transcript into dsh's folding model: one whole-turn
 * control per completed turn after its opening inputs, plus process groups
 * between replies/inputs/errors with ranked activity summaries.
 * @param {object[]} events - normalized transcript items with turn boundary markers
 * @param {{ policy?: ReturnType<typeof presentationPolicyFor>, live?: boolean }} [options]
 */
export function buildTranscript(events, options = {}) {
  const policy = options.policy ?? presentationPolicyFor('detailed')
  const rawTurns = collectTurns(events, options.live === true)
  let latestStart = 0
  for (let index = 0; index < rawTurns.length; index++) {
    if (rawTurns[index].events.some(event => event.type === 'user' && visibleEvent(event))) latestStart = index
  }
  const seen = new Map()
  const turns = []
  for (let index = 0; index < rawTurns.length; index++) {
    const raw = rawTurns[index]
    const occurrences = seen.get(raw.id) ?? 0
    seen.set(raw.id, occurrences + 1)
    const key = occurrences === 0 ? raw.id : `${raw.id}#${occurrences}`
    const deferred = policy.collapseTiming === 'next-input' && index >= latestStart
    const turn = buildTurn(raw, key, policy, deferred)
    if (turn.entries.length > 0) turns.push(turn)
  }
  return { turns }
}
