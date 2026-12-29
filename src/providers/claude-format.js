import { saveDataUrl } from '../uploads.js'

const MAX_OUTPUT = 64 * 1024
const MAX_STRUCTURED = 32 * 1024

function ts(value) {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : Date.now()
}

function cap(text, limit = MAX_OUTPUT) {
  if (typeof text !== 'string') return ''
  return text.length > limit ? `${text.slice(0, limit)}\n… [${text.length - limit} more characters]` : text
}

function joinedText(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.filter(item => typeof item === 'string').join('\n')
}

function stripAnsi(text) {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
}

function hookText(value) {
  return cap(stripAnsi(joinedText(value)).trim())
}

function hookOutputOf(frame) {
  const raw = typeof frame.stdout === 'string' && frame.stdout.trim() !== ''
    ? frame.stdout
    : typeof frame.output === 'string' ? frame.output : ''
  if (raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function resultText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content === undefined || content === null ? '' : JSON.stringify(content)
  return content.map(block => {
    if (block.type === 'text') return block.text ?? ''
    if (block.type === 'image' || block.type === 'audio' || block.type === 'video') return `[${block.type}]`
    return `[${block.type ?? 'block'}]`
  }).join('\n')
}

// Base64 media blocks (pasted prompts, or tool results like Read on an image)
// are stored so the transcript can offer a playable preview.
function base64Attachments(content) {
  const images = []
  const media = []
  let invalidImages = 0
  let invalidMedia = 0
  if (!Array.isArray(content)) return { images, media, invalidImages, invalidMedia }
  for (const block of content) {
    const kind = block?.type
    if (kind !== 'image' && kind !== 'audio' && kind !== 'video') continue
    const source = block.source ?? {}
    if (source.type !== 'base64' || typeof source.data !== 'string') {
      if (kind === 'image') invalidImages += 1
      else invalidMedia += 1
      continue
    }
    const mediaType = source.media_type ?? source.mediaType ?? (kind === 'image' ? 'image/png' : kind === 'audio' ? 'audio/wav' : 'video/mp4')
    const stored = saveDataUrl(`data:${mediaType};base64,${source.data}`)
    if (stored === undefined) {
      if (kind === 'image') invalidImages += 1
      else invalidMedia += 1
      continue
    }
    if (kind === 'image') images.push(stored)
    else media.push(stored)
  }
  return { images, media, invalidImages, invalidMedia }
}

const MUTATION_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit'])
const CONTENT_KEYS = new Set(['content', 'old_string', 'new_string', 'new_source'])
const PATH_KEYS = new Set(['file_path', 'notebook_path', 'path'])
const JSON_ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
const KEY_BUFFER_LIMIT = 64
const PATH_LIMIT = 4096

function isMutationTool(name) {
  return MUTATION_TOOLS.has(String(name ?? '').toLowerCase())
}

/**
 * Decoded size of the content a file-mutation tool call carries, mirroring
 * dsh's file-row suffix. Undefined when the call has no content field yet.
 * @param {string} name - tool name
 * @param {object} input - parsed tool input
 * @returns {number|undefined}
 */
export function mutationContentBytes(name, input) {
  if (!isMutationTool(name) || input === null || typeof input !== 'object') return undefined
  let found = false
  let bytes = 0
  const add = value => {
    if (typeof value !== 'string') return
    found = true
    bytes += value.length
  }
  for (const key of CONTENT_KEYS) add(input[key])
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) {
      if (edit === null || typeof edit !== 'object') continue
      add(edit.old_string)
      add(edit.new_string)
    }
  }
  return found ? bytes : undefined
}

// Streams growing tool-input JSON without re-scanning earlier chunks, tracking
// decoded content sizes and the early file path the way dsh watches prepared args.
class MutationJsonScanner {
  constructor() {
    this.outside = true
    this.role = ''
    this.lastSig = ''
    this.lastKey = ''
    this.pendingKey = undefined
    this.keyText = ''
    this.keyOverflow = false
    this.valueKey = ''
    this.stringText = ''
    this.path = ''
    this.pathField = undefined
    this.escaped = false
    this.unicodeLeft = 0
    this.unicodeHex = ''
    this.contentBytes = 0
    this.hasContent = false
  }

  push(chunk) {
    for (let index = 0; index < chunk.length; index++) this.#step(chunk[index])
    return { contentBytes: this.contentBytes, hasContent: this.hasContent, path: this.path, pathField: this.pathField }
  }

  #step(ch) {
    if (this.outside) {
      if (ch === '"') {
        this.outside = false
        this.escaped = false
        this.unicodeLeft = 0
        this.stringText = ''
        if (this.lastSig === ':') {
          this.role = 'value'
          this.valueKey = this.lastKey
          if (CONTENT_KEYS.has(this.lastKey)) this.hasContent = true
        } else {
          this.role = 'key'
          this.keyText = ''
          this.keyOverflow = false
        }
        return
      }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') return
      if (ch === ':') {
        if (this.pendingKey !== undefined) this.lastKey = this.pendingKey
        this.pendingKey = undefined
      } else this.pendingKey = undefined
      this.lastSig = ch
      return
    }
    if (this.unicodeLeft > 0) {
      this.unicodeHex += ch
      this.unicodeLeft -= 1
      if (this.unicodeLeft === 0) {
        const code = Number.parseInt(this.unicodeHex, 16)
        if (Number.isFinite(code)) this.#append(String.fromCharCode(code))
        this.unicodeHex = ''
      }
      return
    }
    if (this.escaped) {
      this.escaped = false
      if (ch === 'u') {
        this.unicodeLeft = 4
        this.unicodeHex = ''
        return
      }
      this.#append(JSON_ESCAPES[ch] ?? ch)
      return
    }
    if (ch === '\\') {
      this.escaped = true
      return
    }
    if (ch === '"') {
      if (this.role === 'key') this.pendingKey = this.keyOverflow ? undefined : this.keyText
      else if (this.role === 'value' && PATH_KEYS.has(this.valueKey)) {
        this.path = this.stringText
        this.pathField = this.valueKey
      }
      this.outside = true
      this.role = ''
      this.lastSig = '"'
      this.stringText = ''
      return
    }
    this.#append(ch)
  }

  #append(ch) {
    if (this.role === 'key') {
      if (this.keyText.length < KEY_BUFFER_LIMIT) this.keyText += ch
      else {
        this.keyOverflow = true
        this.keyText = ''
      }
      return
    }
    if (this.role !== 'value') return
    if (CONTENT_KEYS.has(this.valueKey)) {
      this.contentBytes += 1
      this.hasContent = true
    } else if (PATH_KEYS.has(this.valueKey) && this.stringText.length < PATH_LIMIT) this.stringText += ch
  }
}

export function toolImagesOf(content) {
  const { images } = base64Attachments(content)
  return images.length > 0 ? images : undefined
}

function toolMediaOf(content) {
  const { images, media } = base64Attachments(content)
  return {
    ...(images.length > 0 ? { images } : {}),
    ...(media.length > 0 ? { media } : {}),
  }
}

function structuredOf(value) {
  if (value === undefined || value === null || typeof value !== 'object') return undefined
  const json = JSON.stringify(value)
  if (json.length > MAX_STRUCTURED) return undefined
  return value
}

export function userTextOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
}

// Slash-command plumbing opens with the CLI's wrapper tag; a prompt that only quotes the tag is a real message.
function isCommandPlumbing(text) {
  const trimmed = text.trimStart()
  return trimmed.startsWith('<command-name>') || trimmed.startsWith('<local-command-stdout>')
}

// Claude flags synthetic companions (image-source notes, caveats, reminders) isMeta; nobody typed them.
function isHumanUser(record, includeSidechain = false) {
  if (record.type !== 'user' || (!includeSidechain && record.isSidechain === true) || record.isMeta === true) return false
  const content = record.message?.content
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n') : ''
  if (isCommandPlumbing(text)) return false
  if (typeof content === 'string') return true
  return Array.isArray(content) && content.some(block => block.type === 'text')
}

// A record that opens a turn: the human prompt, not CLI plumbing or a model-facing replay.
export function isClaudePrompt(record, includeSidechain = false) {
  if (record.type !== 'user' || (!includeSidechain && record.isSidechain === true) || record.isMeta === true || record.isCompactSummary === true) return false
  const content = record.message?.content
  if (typeof content !== 'string' && !Array.isArray(content)) return false
  const text = typeof content === 'string' ? content : userTextOf(record.message)
  if (isCommandPlumbing(text)) return false
  const mediaCount = Array.isArray(content) ? content.filter(block => block.type === 'image' || block.type === 'audio' || block.type === 'video').length : 0
  return taskNotificationOf(text) === undefined && (text.trim() !== '' || mediaCount > 0)
}

// Native archive semantics treat a human prompt sent after the archive mark as
// unarchived, including queued prompt attachments.
function promptTimeOf(record, includeSidechain = false) {
  if (!includeSidechain && record.isSidechain === true) return undefined
  if (record.type === 'user') {
    if (record.origin !== undefined && record.origin?.kind !== 'human') return undefined
    if (!isClaudePrompt(record, includeSidechain)) return undefined
  } else if (record.type === 'attachment' && record.attachment?.type === 'queued_command') {
    if (record.isMeta === true) return undefined
    if (record.attachment.origin !== undefined && record.attachment.origin?.kind !== 'human') return undefined
    const prompt = record.attachment.prompt
    const text = typeof prompt === 'string' ? prompt : Array.isArray(prompt) ? prompt.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n') : ''
    const hasMedia = Array.isArray(prompt) && prompt.some(block => block.type === 'image' || block.type === 'document' || block.type === 'audio' || block.type === 'video')
    if (text.trim() === '' && !hasMedia) return undefined
  } else return undefined
  if (typeof record.timestamp !== 'string') return undefined
  const time = Date.parse(record.timestamp)
  return Number.isFinite(time) ? time : undefined
}

/**
 * Fold Claude Code JSONL records into normalized transcript items. Each
 * assistant record carries one content block; tool results arrive as user
 * records and merge into the tool item by tool_use id.
 * @param {object[]} records
 * @param {{ partialStart?: string | boolean, partialEnd?: boolean, includeSidechain?: boolean }} [options] - a page cut mid-turn at its start and/or end
 * @returns {import('../registry.js').TurnEvent[]}
 */
export function parseClaudeRecords(records, { partialStart, partialEnd = false, includeSidechain = false } = {}) {
  const events = []
  const index = new Map()
  const put = item => {
    const at = index.get(item.id)
    if (at === undefined) {
      index.set(item.id, events.length)
      events.push(item)
    } else events[at] = { ...events[at], ...item }
  }
  let turn = null
  let unmarked = false
  let lastContentTs
  let counter = 0
  const markContent = time => {
    if (Number.isFinite(time)) lastContentTs = time
    if (turn === null) unmarked = true
    else turn.lastTs = lastContentTs
  }
  const closeTurn = (endedAt, status = 'completed') => {
    if (turn !== null) {
      const end = endedAt ?? turn.lastTs ?? turn.startedAt
      events.push({
        id: `turn:${turn.id}:end`,
        type: 'turn-end',
        ts: end,
        turnId: turn.id,
        ...(Number.isFinite(end) ? { endedAt: end } : {}),
        status,
      })
      turn = null
    } else if (unmarked) {
      const id = partialStart ? `tail:${partialStart}:${counter++}` : `claude-tail:${counter++}`
      const end = endedAt ?? lastContentTs
      events.push({
        id: `turn:${id}:end`,
        type: 'turn-end',
        ts: end,
        // A page that opens mid-turn cannot know the earlier page's turn id; matching any open turn lets it close across the seam.
        ...(partialStart ? {} : { turnId: id }),
        ...(Number.isFinite(end) ? { endedAt: end } : {}),
        status,
      })
    }
    unmarked = false
  }
  const openTurn = (time, recordId) => {
    if (turn !== null) closeTurn(turn.lastTs ?? time)
    else if (unmarked) closeTurn(lastContentTs)
    const id = typeof recordId === 'string' && recordId !== '' ? recordId : `claude-turn:${counter++}`
    turn = { id, startedAt: time, lastTs: time }
    lastContentTs = time
    events.push({
      id: `turn:${id}:start`,
      type: 'turn-start',
      ts: time,
      turnId: id,
      ...(Number.isFinite(time) ? { startedAt: time } : {}),
    })
  }
  for (const record of records) {
    if (!includeSidechain && record.isSidechain === true) continue
    const time = ts(record.timestamp)
    if (record.type === 'user') {
      // The compaction summary is prompt material the CLI writes back for the model,
      // tens of kilobytes long, and its own transcript UI hides it too.
      if (record.isCompactSummary === true) continue
      const content = record.message?.content
      if (record.isMeta !== true && (typeof content === 'string' || Array.isArray(content))) {
        const text = typeof content === 'string' ? content : userTextOf(record.message)
        // Slash-command plumbing records; the compact boundary row carries the visible outcome.
        if (isCommandPlumbing(text)) continue
        if (isClaudePrompt(record, includeSidechain)) {
          const { images, media, invalidImages, invalidMedia } = base64Attachments(content)
          openTurn(time, record.uuid)
          put({
            id: record.uuid,
            type: 'user',
            ts: time,
            text,
            ...(images.length > 0 ? { images } : {}),
            ...(invalidImages > 0 ? { imageCount: invalidImages } : {}),
            ...(media.length > 0 ? { media } : {}),
            ...(invalidMedia > 0 ? { mediaCount: invalidMedia } : {}),
          })
        }
      }
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type !== 'tool_result') continue
          markContent(time)
          put({
            id: block.tool_use_id,
            type: 'tool',
            ts: time,
            output: cap(resultText(block.content)),
            isError: block.is_error === true,
            status: block.is_error === true ? 'error' : 'done',
            structured: structuredOf(record.toolUseResult),
            ...toolMediaOf(block.content),
          })
        }
      }
      continue
    }
    if (record.type === 'assistant') {
      // The CLI writes this placeholder when resuming past an orphaned task notification; it is not a reply.
      if (record.message?.model === '<synthetic>' && userTextOf(record.message).trim() === 'No response requested.') continue
      const blocks = Array.isArray(record.message?.content) ? record.message.content : []
      if (blocks.length > 0) markContent(time)
      for (const block of blocks) {
        if (block.type === 'text') put({ id: record.uuid, type: 'assistant', ts: time, text: block.text ?? '', done: true })
        else if (block.type === 'thinking') put({ id: record.uuid, type: 'thinking', ts: time, text: block.thinking ?? '', done: true })
        else if (block.type === 'tool_use') {
          const bytes = mutationContentBytes(block.name, block.input)
          put({ id: block.id, type: 'tool', ts: time, name: block.name, input: block.input ?? {}, status: 'running', ...(bytes === undefined ? {} : { contentBytes: bytes }) })
        }
      }
      continue
    }
    if (record.type === 'system' && record.subtype === 'compact_boundary') {
      if (record.compactMetadata?.trigger === 'manual') {
        closeTurn(lastContentTs)
        lastContentTs = time
        put({ id: record.uuid, type: 'turn', ts: time, phase: 'end', reason: 'compact', manual: true })
      } else {
        markContent(time)
        put({ id: record.uuid, type: 'turn', ts: time, phase: 'end', reason: 'compact' })
      }
      continue
    }
    if (record.type === 'system' && record.subtype === 'turn_duration') {
      closeTurn(time)
      continue
    }
    if (record.type === 'system' && record.subtype === 'local_command' && String(record.content ?? '').includes('<local-command-stdout>')) {
      const text = String(record.content).replace(/<\/?local-command-stdout>/g, '').trim()
      if (text !== '') put({ id: record.uuid, type: 'assistant', ts: time, text, done: true, localCommand: true })
      continue
    }
    if (record.type === 'attachment') {
      const attachment = record.attachment
      if (attachment === null || typeof attachment !== 'object') continue
      const id = typeof record.uuid === 'string' && record.uuid !== '' ? record.uuid : `claude-hook:${counter++}`
      if (attachment.type === 'hook_system_message') {
        const text = hookText(attachment.content)
        if (text === '') continue
        markContent(time)
        put({
          id,
          type: 'notice',
          ts: time,
          text,
          ...(typeof attachment.hookEvent === 'string' ? { hookEvent: attachment.hookEvent } : {}),
          ...(typeof attachment.hookName === 'string' ? { hookName: attachment.hookName } : {}),
        })
      } else if (attachment.type === 'hook_additional_context') {
        const text = hookText(attachment.content)
        if (text === '') continue
        markContent(time)
        put({
          id,
          type: 'context',
          ts: time,
          text,
          ...(typeof attachment.hookEvent === 'string' ? { hookEvent: attachment.hookEvent } : {}),
          ...(typeof attachment.hookName === 'string' ? { hookName: attachment.hookName } : {}),
        })
      }
    }
  }
  if (!partialEnd) closeTurn(lastContentTs)
  return events
}

/**
 * Session summary from the head and tail of a transcript file. Title records
 * are rewritten after every turn, so the last one in the tail is current.
 * @param {{ path: string, id: string, head: object[], tail: object[], size: number, mtimeMs: number, customTitle?: string, live?: object, includeSidechain?: boolean, archivedAt?: number }} input
 * @returns {import('../registry.js').SessionSummary}
 */
export function summarizeClaude({ path, id, head, tail, size, mtimeMs, customTitle, live, includeSidechain = false, archivedAt }) {
  const all = [...head, ...tail]
  let cwd, gitBranch, model, createdAt, lastTs, firstUser = ''
  let aiTitle = ''
  let fileTitle = ''
  let messages = 0
  let lastPromptAt
  for (const record of all) {
    const promptAt = promptTimeOf(record, includeSidechain)
    if (promptAt !== undefined) lastPromptAt = Math.max(lastPromptAt ?? promptAt, promptAt)
    if (typeof record.cwd === 'string' && cwd === undefined) cwd = record.cwd
    if (typeof record.gitBranch === 'string' && record.gitBranch !== '' && gitBranch === undefined) gitBranch = record.gitBranch
    const time = ts(record.timestamp)
    if (record.timestamp !== undefined) {
      createdAt ??= time
      lastTs = time
    }
    if (record.type === 'ai-title' && typeof record.aiTitle === 'string') aiTitle = record.aiTitle
    if (record.type === 'custom-title' && typeof record.customTitle === 'string') fileTitle = record.customTitle
    if (record.type === 'assistant' && (includeSidechain || record.isSidechain !== true)) {
      messages += 1
      if (typeof record.message?.model === 'string') model = record.message.model
    }
    if (isHumanUser(record, includeSidechain)) {
      messages += 1
      if (firstUser === '') firstUser = userTextOf(record.message).trim()
    }
  }
  const title = (customTitle ?? fileTitle) || aiTitle || firstUser.split('\n')[0].slice(0, 80)
  const liveName = live && typeof live.name === 'string' && live.nameSource !== 'auto' ? live.name : ''
  const archived = Number.isFinite(archivedAt) && !(lastPromptAt !== undefined && lastPromptAt > archivedAt)
  return {
    provider: 'claude',
    id,
    title: liveName || title,
    cwd,
    gitBranch,
    model,
    createdAt: createdAt ?? mtimeMs,
    updatedAt: Math.max(lastTs ?? 0, mtimeMs),
    messageCount: messages,
    archived,
    path,
    size,
    live: live ? { pid: live.pid, status: live.status, waitingFor: live.waitingFor, entrypoint: live.entrypoint, kind: live.kind } : undefined,
  }
}

function tagOf(text, tag) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)
  return match === null ? undefined : match[1].trim()
}

/**
 * The CLI persists a background task's completion as a queued
 * `<task-notification>` message; the same XML the model later receives.
 */
export function normalizeTaskStatus(status) {
  return status === 'stopped' ? 'killed' : status
}

export function taskNotificationOf(content) {
  if (typeof content !== 'string' || !content.includes('<task-notification>')) return undefined
  const taskId = tagOf(content, 'task-id')
  const toolUseId = tagOf(content, 'tool-use-id')
  if (taskId === undefined && toolUseId === undefined) return undefined
  const usage = tagOf(content, 'usage')
  return {
    taskId,
    toolUseId,
    status: normalizeTaskStatus(tagOf(content, 'status') ?? 'completed'),
    summary: tagOf(content, 'summary'),
    result: tagOf(content, 'result'),
    outputFile: tagOf(content, 'output-file'),
    tokens: usage === undefined ? undefined : Number(tagOf(usage, 'subagent_tokens') ?? 0),
    toolUses: usage === undefined ? undefined : Number(tagOf(usage, 'tool_uses') ?? 0),
    durationMs: usage === undefined ? undefined : Number(tagOf(usage, 'duration_ms') ?? 0),
  }
}

function applyNotification(tasks, notification, at) {
  let task = notification.toolUseId === undefined ? undefined : tasks.get(notification.toolUseId)
  if (task === undefined && notification.taskId !== undefined) {
    for (const existing of tasks.values()) if (existing.id === notification.taskId) { task = existing; break }
  }
  if (task === undefined) {
    task = { id: notification.taskId ?? notification.toolUseId, toolUseId: notification.toolUseId, kind: 'task', label: notification.summary ?? '', background: true, startedAt: at, tokens: 0, toolUses: 0, durationMs: 0 }
    tasks.set(task.toolUseId ?? task.id, task)
  }
  task.status = normalizeTaskStatus(notification.status)
  task.finishedAt = at
  if (notification.taskId !== undefined) task.taskId = notification.taskId
  if (notification.summary !== undefined) task.detail = notification.summary
  if (notification.result !== undefined) task.result = notification.result
  if (notification.outputFile !== undefined) task.outputFile = notification.outputFile
  if (notification.tokens !== undefined) task.tokens = notification.tokens
  if (notification.toolUses !== undefined) task.toolUses = notification.toolUses
  if (notification.durationMs !== undefined) task.durationMs = notification.durationMs
}

/**
 * Background tasks and subagents reconstructed from a transcript: the launch
 * tool call opens a task, its result or a queued task notification settles it.
 * @param {object[]} records
 * @param {{ includeSidechain?: boolean }} [options]
 * @returns {object[]}
 */
export function tasksFromRecords(records, { includeSidechain = false } = {}) {
  const tasks = new Map()
  for (const record of records) {
    if (!includeSidechain && record.isSidechain === true) continue
    const time = ts(record.timestamp)
    if (record.type === 'assistant') {
      for (const block of record.message?.content ?? []) {
        if (block.type !== 'tool_use') continue
        const input = block.input ?? {}
        const agent = block.name === 'Agent' || block.name === 'Task'
        if (!agent && !(block.name === 'Bash' && input.run_in_background === true)) continue
        if (tasks.has(block.id)) continue
        tasks.set(block.id, {
          id: block.id,
          toolUseId: block.id,
          kind: agent ? 'agent' : 'bash',
          label: input.description ?? (agent ? '' : input.command ?? ''),
          subagentType: input.subagent_type ?? '',
          background: !agent || input.run_in_background === true,
          status: 'running',
          startedAt: time,
          tokens: 0,
          toolUses: 0,
          durationMs: 0,
        })
      }
      continue
    }
    if (record.type === 'user') {
      for (const block of Array.isArray(record.message?.content) ? record.message.content : []) {
        if (block.type !== 'tool_result') continue
        const task = tasks.get(block.tool_use_id)
        if (task === undefined) continue
        const text = resultText(block.content)
        const written = /Output is being written to: (\S+)/.exec(text)
        if (written !== null && task.outputFile === undefined) task.outputFile = written[1].replace(/\.$/, '')
        if (task.kind !== 'agent' || task.background || task.status !== 'running') continue
        task.status = block.is_error === true ? 'failed' : 'completed'
        task.finishedAt = time
        task.result = text
      }
      continue
    }
    if (record.type === 'queue-operation' && record.operation === 'enqueue') {
      const notification = taskNotificationOf(record.content)
      if (notification !== undefined) applyNotification(tasks, notification, time)
      continue
    }
    if (record.type === 'system' && record.subtype === 'task_notification') {
      applyNotification(tasks, {
        taskId: record.task_id,
        toolUseId: record.tool_use_id ?? record.task_id,
        status: record.status ?? 'completed',
        summary: record.summary,
        result: record.result === undefined ? undefined : resultText(record.result.content),
        outputFile: record.output_file,
        tokens: record.usage?.total_tokens,
        toolUses: record.usage?.tool_uses,
        durationMs: record.usage?.duration_ms,
      }, time)
    }
  }
  return [...tasks.values()]
}

/** What one assistant step leaves sitting in the model's context. */
export function claudeContextTokens(usage) {
  return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0)
}

/**
 * Session token totals and context occupancy from the transcript's own usage
 * blocks; the last assistant usage is what still sits in the model's context,
 * unless a compaction boundary comes after it.
 * @param {object[]} records
 * @param {number|undefined} capacity
 * @param {{ includeSidechain?: boolean }} [options]
 * @returns {{inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, contextTokens: number, capacity: number|null, turns: number, steps: number}}
 */
export function claudeUsageOf(records, capacity, { includeSidechain = false } = {}) {
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let contextTokens = 0
  let turns = 0
  let steps = 0
  for (const record of records) {
    if (!includeSidechain && record.isSidechain === true) continue
    if (record.type === 'user' && record.isMeta !== true) {
      const content = record.message?.content
      if (typeof content === 'string' || (Array.isArray(content) && content.some(block => block.type === 'text'))) turns += 1
    }
    if (record.type === 'system' && record.subtype === 'compact_boundary') {
      // A manual /compact writes no assistant record until the next message, so
      // without this the occupancy stays at the pre-compaction figure.
      const postTokens = record.compactMetadata?.postTokens
      if (typeof postTokens === 'number') contextTokens = postTokens
      continue
    }
    if (record.type !== 'assistant') continue
    steps += 1
    const usage = record.message?.usage
    if (usage === undefined) continue
    inputTokens += usage.input_tokens ?? 0
    outputTokens += usage.output_tokens ?? 0
    cacheReadTokens += usage.cache_read_input_tokens ?? 0
    cacheWriteTokens += usage.cache_creation_input_tokens ?? 0
    contextTokens = claudeContextTokens(usage)
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, contextTokens, capacity: capacity ?? null, turns, steps }
}

/** Disk-derived tasks merged with the live child's view; live counters win. */
export function mergeTasks(disk, live) {
  const merged = []
  const seen = new Set()
  for (const task of disk) {
    const own = live.find(entry => entry.toolUseId !== undefined && entry.toolUseId === task.toolUseId)
    if (own === undefined) { merged.push({ ...task }); continue }
    seen.add(own.id)
    const combined = { ...task, ...own, result: own.result ?? task.result, detail: own.detail ?? task.detail, outputFile: own.outputFile ?? task.outputFile }
    // A stop_task notification may reach the transcript while the live child
    // still advertises the task as running; the settled record wins.
    if (task.status !== undefined && task.status !== 'running' && (own.status === undefined || own.status === 'running')) {
      combined.status = task.status
      combined.finishedAt = task.finishedAt ?? own.finishedAt
      if (task.detail !== undefined) combined.detail = task.detail
      if (task.result !== undefined) combined.result = task.result
      if (task.tokens) combined.tokens = task.tokens
      if (task.toolUses) combined.toolUses = task.toolUses
      if (task.durationMs) combined.durationMs = task.durationMs
    }
    merged.push(combined)
  }
  for (const task of live) if (!seen.has(task.id)) merged.push({ ...task })
  return merged
}

/**
 * Live stream-json decoder: turns partial stream events, completed assistant
 * frames, tool results and permission requests into normalized items, keeping
 * one id per item so updates replace rather than duplicate.
 */
export class ClaudeLive {
  constructor(sink, { turnKey }) {
    this.sink = sink
    this.turnKey = turnKey
    this.messageId = undefined
    this.pending = new Map()
    this.finalized = new Set()
    this.toolIds = new Set()
    this.result = undefined
    this.sessionId = undefined
    this.steerCount = 0
    this.hookCount = 0
    this.compacting = false
    this.compactionRound = 0
    this.compactionActive = undefined
    this.scanners = new Map()
  }

  start(text, images) {
    this.sink.emit({ id: `${this.turnKey}:user`, type: 'user', ts: Date.now(), text, ...(images?.length ? { images } : {}) })
  }

  steer(text, images) {
    this.steerCount += 1
    this.sink.emit({ id: `${this.turnKey}:steer:${this.steerCount}:user`, type: 'user', ts: Date.now(), text, ...(images?.length ? { images } : {}) })
  }

  onFrame(frame) {
    const time = Date.now()
    switch (frame.type) {
      case 'system':
        if (frame.subtype === 'init') {
          this.sessionId = frame.session_id
          this.sink.setSession(frame.session_id)
          this.sink.emit({ id: `${this.turnKey}:meta`, type: 'meta', ts: time, model: frame.model, cwd: frame.cwd, version: frame.claude_code_version, permissionMode: frame.permissionMode })
        } else if (frame.subtype === 'hook_response') {
          this.#hookResponse(frame, time)
        } else if (frame.subtype === 'status') {
          this.#status(frame, time)
        } else if (frame.subtype === 'compact_boundary') {
          this.#compactBoundary(frame, time)
        }
        return
      case 'stream_event':
        if (frame.parent_tool_use_id) return
        this.#stream(frame.event, time)
        return
      case 'assistant':
        if (frame.parent_tool_use_id) return
        this.#assistant(frame, time)
        return
      case 'user':
        if (frame.parent_tool_use_id) return
        this.#user(frame, time)
        return
      case 'result':
        this.result = frame
        return
      default:
        return
    }
  }

  #emit(item) {
    this.sink.emit(item)
  }

  settle() {
    this.compacting = false
    this.#settleCompaction(Date.now())
  }

  #settleCompaction(time) {
    if (this.compactionActive === undefined) return
    this.sink.emit({ id: `${this.turnKey}:compact:${this.compactionActive}`, type: 'compaction', ts: time, status: 'done' })
    this.compactionActive = undefined
  }

  #status(frame, time) {
    if (frame.status === 'compacting') {
      if (this.compacting) return
      this.compacting = true
      this.compactionRound += 1
      this.compactionActive = this.compactionRound
      this.sink.emit({ id: `${this.turnKey}:compact:${this.compactionRound}`, type: 'compaction', ts: time, status: 'running' })
      return
    }
    this.compacting = false
    if (frame.compact_result !== 'failed') return
    const round = this.compactionActive ?? (this.compactionRound += 1)
    this.compactionActive = undefined
    const error = typeof frame.compact_error === 'string' && frame.compact_error.trim() !== '' ? frame.compact_error : undefined
    this.sink.emit({ id: `${this.turnKey}:compact:${round}`, type: 'compaction', ts: time, status: 'error', ...(error === undefined ? {} : { error }) })
  }

  #compactBoundary(frame, time) {
    const meta = frame.compact_metadata ?? frame.compactMetadata ?? {}
    if (meta.trigger === 'manual') return
    this.compacting = false
    this.#settleCompaction(time)
    const id = typeof frame.uuid === 'string' && frame.uuid !== '' ? frame.uuid : `${this.turnKey}:compact:landed:${this.compactionRound}`
    this.sink.emit({ id, type: 'turn', ts: time, phase: 'end', reason: 'compact' })
  }

  #hookResponse(frame, time) {
    const output = hookOutputOf(frame)
    if (output === undefined) return
    const hookId = typeof frame.hook_id === 'string' && frame.hook_id !== ''
      ? frame.hook_id
      : typeof frame.uuid === 'string' && frame.uuid !== '' ? frame.uuid : `hook:${++this.hookCount}`
    const meta = {
      ...(typeof frame.hook_event === 'string' ? { hookEvent: frame.hook_event } : {}),
      ...(typeof frame.hook_name === 'string' ? { hookName: frame.hook_name } : {}),
    }
    const notice = hookText(output.systemMessage)
    if (notice !== '') this.#emit({ id: `${this.turnKey}:hook:${hookId}:notice`, type: 'notice', ts: time, text: notice, ...meta })
    const context = hookText(output.hookSpecificOutput?.additionalContext)
    if (context !== '') this.#emit({ id: `${this.turnKey}:hook:${hookId}:context`, type: 'context', ts: time, text: context, ...meta })
  }

  #stream(event, time) {
    switch (event.type) {
      case 'message_start':
        this.messageId = event.message?.id
        this.pending = new Map()
        this.finalized = new Set()
        return
      case 'content_block_start': {
        const block = event.content_block ?? {}
        const key = `${this.messageId}:${event.index}`
        if (block.type === 'text') {
          const item = { id: `s:${key}`, type: 'assistant', ts: time, text: block.text ?? '', done: false }
          this.pending.set(event.index, item)
          this.#emit(item)
        } else if (block.type === 'thinking') {
          const item = { id: `s:${key}`, type: 'thinking', ts: time, text: block.thinking ?? '', done: false }
          this.pending.set(event.index, item)
          this.#emit(item)
        } else if (block.type === 'tool_use') {
          const item = { id: block.id, type: 'tool', ts: time, name: block.name, input: {}, inputText: '', status: 'running' }
          this.pending.set(event.index, item)
          this.toolIds.add(block.id)
          if (isMutationTool(block.name)) this.scanners.set(block.id, new MutationJsonScanner())
          this.#emit(item)
        }
        return
      }
      case 'content_block_delta': {
        const item = this.pending.get(event.index)
        if (item === undefined) return
        const delta = event.delta ?? {}
        let next
        if (delta.type === 'text_delta') next = { ...item, text: item.text + (delta.text ?? '') }
        else if (delta.type === 'thinking_delta') next = { ...item, text: item.text + (delta.thinking ?? '') }
        else if (delta.type === 'input_json_delta') {
          const partial = delta.partial_json ?? ''
          next = { ...item, inputText: item.inputText + partial }
          const scanner = this.scanners.get(item.id)
          if (scanner !== undefined) {
            const fields = scanner.push(partial)
            if (fields.pathField !== undefined && fields.path !== '') next.input = { ...item.input, [fields.pathField]: fields.path }
            if (fields.hasContent) next.contentBytes = fields.contentBytes
          }
        } else return
        this.pending.set(event.index, next)
        this.#emit(next)
        return
      }
      case 'content_block_stop': {
        const item = this.pending.get(event.index)
        if (item === undefined) return
        if (item.type === 'tool') {
          let input = {}
          try { input = item.inputText === '' ? {} : JSON.parse(item.inputText) } catch { input = { raw: item.inputText } }
          const scanner = this.scanners.get(item.id)
          this.scanners.delete(item.id)
          const bytes = mutationContentBytes(item.name, input) ?? (scanner?.hasContent ? scanner.contentBytes : undefined)
          this.#emit({ ...item, input, inputText: undefined, ...(bytes === undefined ? {} : { contentBytes: bytes }) })
        } else this.#emit({ ...item, done: true })
        return
      }
      default:
        return
    }
  }

  #takePending(type, predicate) {
    for (const [index, item] of this.pending) {
      if (item.type !== type || this.finalized.has(index)) continue
      if (predicate !== undefined && !predicate(item)) continue
      this.finalized.add(index)
      return item
    }
    return undefined
  }

  #assistant(frame, time) {
    const blocks = Array.isArray(frame.message?.content) ? frame.message.content : []
    const localCommand = frame.local_command_source !== undefined || frame.local_command_run !== undefined
    for (const block of blocks) {
      if (block.type === 'text') {
        const pending = this.#takePending('assistant')
        this.#emit({ id: pending?.id ?? frame.uuid, type: 'assistant', ts: time, text: block.text ?? '', done: true, ...(localCommand ? { localCommand: true } : {}) })
      } else if (block.type === 'thinking') {
        const pending = this.#takePending('thinking')
        this.#emit({ id: pending?.id ?? frame.uuid, type: 'thinking', ts: time, text: block.thinking ?? '', done: true })
      } else if (block.type === 'tool_use') {
        const pending = this.#takePending('tool', item => item.id === block.id)
        this.toolIds.add(block.id)
        this.scanners.delete(block.id)
        const bytes = mutationContentBytes(block.name, block.input) ?? (pending?.contentBytes)
        this.#emit({ id: block.id, type: 'tool', ts: time, name: block.name, input: block.input ?? {}, inputText: undefined, status: 'running', ...(bytes === undefined ? {} : { contentBytes: bytes }) })
      }
    }
    if (frame.error) this.sink.emit({ id: `${this.turnKey}:err:${frame.uuid}`, type: 'error', ts: time, message: String(frame.error) })
  }

  #user(frame, time) {
    const content = frame.message?.content
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (block.type !== 'tool_result') continue
      this.#emit({
        id: block.tool_use_id,
        type: 'tool',
        ts: time,
        output: cap(resultText(block.content)),
        isError: block.is_error === true,
        status: block.is_error === true ? 'error' : 'done',
        structured: structuredOf(frame.tool_use_result),
        ...toolMediaOf(block.content),
      })
    }
  }
}
