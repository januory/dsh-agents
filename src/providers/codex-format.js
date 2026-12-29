import { mediaKind, saveDataUrl, saveLocalMedia } from '../uploads.js'

const MAX_OUTPUT = 64 * 1024
const BASE64_LINE = /^[A-Za-z0-9+/]+={0,2}$/
const TRUNCATED_OUTPUT = /\r?\n\.\.\. command output truncated[^\n]*\r?\n/

function base64OutputParts(text) {
  if (typeof text !== 'string') return undefined
  const value = text.trim()
  const match = TRUNCATED_OUTPUT.exec(value)
  if (match !== null) {
    const head = value.slice(0, match.index)
    const tail = value.slice(match.index + match[0].length)
    if (head === '' || tail === '' || !BASE64_LINE.test(head) || !BASE64_LINE.test(tail)) return undefined
    return { head, tail }
  }
  if (value.length % 4 !== 0 || !BASE64_LINE.test(value)) return undefined
  return { head: value }
}

function mediaTypeOfBase64Head(head) {
  if (head.length < 16) return undefined
  const headText = head.slice(0, 96).replace(/=+$/, '')
  if (!BASE64_LINE.test(headText)) return undefined
  const bytes = Buffer.from(headText, 'base64')
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WAVE') return 'audio/wav'
  if (bytes.length >= 4 && (bytes.subarray(0, 3).toString('latin1') === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) return 'audio/mpeg'
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === 'OggS') return 'audio/ogg'
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === 'fLaC') return 'audio/flac'
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('latin1') === 'ftyp') return /^(M4A |M4B |F4A )/.test(bytes.subarray(8, 12).toString('latin1')) ? 'audio/mp4' : 'video/mp4'
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm'
  return undefined
}

function padBase64(value) {
  const remainder = value.length % 4
  if (remainder === 0) return value
  if (remainder === 1) return value.slice(0, -1)
  return `${value}${'='.repeat(4 - remainder)}`
}

export function parseBase64Media(text) {
  const parts = base64OutputParts(text)
  if (parts === undefined) return undefined
  const mediaType = mediaTypeOfBase64Head(parts.head)
  if (mediaType === undefined) return undefined
  return { mediaType, ...parts }
}

function base64Media(text) {
  const parsed = parseBase64Media(text)
  if (parsed === undefined) return undefined
  const data = parsed.tail === undefined ? parsed.head : padBase64(parsed.head)
  return saveDataUrl(`data:${parsed.mediaType};base64,${data}`)
}

// ViewImage points at a local file the agent read; copy it into uploads so the
// transcript can offer a clickable preview.
function fileImages(path) {
  const stored = saveLocalMedia(path)
  return stored !== undefined && mediaKind(stored.mediaType) === 'image' ? [stored] : undefined
}

function mediaFromPart(part, hint) {
  if (part === null || typeof part !== 'object') return undefined
  if (typeof part.path === 'string') return saveLocalMedia(part.path)
  if (typeof part.data === 'string') {
    const mime = part.mimeType ?? part.mime_type ?? part.mediaType ?? part.media_type
    if (typeof mime === 'string' && mime.startsWith(`${hint}/`)) return saveDataUrl(`data:${mime};base64,${part.data}`)
  }
  const source = part.source
  if (source !== null && typeof source === 'object' && source.type === 'base64' && typeof source.data === 'string') {
    const mime = source.media_type ?? source.mediaType ?? (hint === 'image' ? 'image/png' : hint === 'audio' ? 'audio/wav' : 'video/mp4')
    return saveDataUrl(`data:${mime};base64,${source.data}`)
  }
  const url = hint === 'image'
    ? part.image_url ?? part.imageUrl ?? part.url
    : hint === 'audio' ? part.audio_url ?? part.audioUrl ?? part.url : part.video_url ?? part.videoUrl ?? part.url
  if (typeof url === 'string' && url.startsWith('data:')) return saveDataUrl(url)
  return undefined
}

function parseContent(content) {
  const textParts = []
  const images = []
  const media = []
  let missingImages = 0
  let missingMedia = 0
  const push = saved => {
    if (saved === undefined) return false
    if (mediaKind(saved.mediaType) === 'image') images.push(saved)
    else media.push(saved)
    return true
  }
  for (const part of content) {
    if (typeof part === 'string') {
      textParts.push(part)
      continue
    }
    if (part === null || typeof part !== 'object') continue
    const type = String(part.type ?? '').toLowerCase()
    if (type === 'text' || type === 'input_text' || type === 'output_text' || type === 'inputtext') {
      textParts.push(part.text ?? '')
    } else if (type === 'image' || type === 'input_image' || type === 'inputimage') {
      if (!push(mediaFromPart(part, 'image'))) { missingImages += 1; textParts.push('[image]') }
    } else if (type === 'audio' || type === 'input_audio' || type === 'inputaudio') {
      if (!push(mediaFromPart(part, 'audio'))) { missingMedia += 1; textParts.push('[audio]') }
    } else if (type === 'video' || type === 'input_video' || type === 'inputvideo') {
      if (!push(mediaFromPart(part, 'video'))) { missingMedia += 1; textParts.push('[video]') }
    } else if (type !== '' && type !== 'encrypted_content') {
      textParts.push(`[${part.type}]`)
    }
  }
  return { text: textParts.join('\n'), images, media, missingImages, missingMedia }
}

function cap(text) {
  if (typeof text !== 'string') return ''
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n… [${text.length - MAX_OUTPUT} more characters]` : text
}

function textOf(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content.map(part => {
    if (typeof part === 'string') return part
    if (part === null || typeof part !== 'object') return ''
    const type = String(part.type ?? '').toLowerCase()
    if (type === 'text' || type === 'input_text' || type === 'output_text' || type === 'inputtext') return part.text ?? ''
    if (type === 'image' || type === 'input_image' || type === 'inputimage' || type === 'localimage') return '[image]'
    if (type === 'audio' || type === 'input_audio' || type === 'inputaudio' || type === 'localaudio') return '[audio]'
    if (type === 'video' || type === 'input_video' || type === 'inputvideo' || type === 'localvideo') return '[video]'
    return ''
  }).filter(Boolean).join('\n')
}

function toolStatus(status) {
  switch (status) {
    case 'inProgress': case 'in_progress': case 'running': return 'running'
    case 'failed': case 'declined': case 'error': return 'error'
    default: return 'done'
  }
}

function taskStatus(status) {
  switch (status) {
    case 'inProgress': case 'in_progress': case 'running': case 'pendingInit': return 'running'
    case 'failed': case 'errored': case 'declined': return 'failed'
    case 'interrupted': case 'shutdown': return 'interrupted'
    default: return 'completed'
  }
}

/**
 * Background shells and subagents reconstructed from Codex thread items: a
 * persistent/running commandExecution is a background shell, a collab agent
 * tool call or sub-agent activity is a subagent.
 * @param {object[]} items
 * @param {number} now
 * @returns {object[]}
 */
export function tasksFromCodexItems(items) {
  const tasks = new Map()
  const timed = (item, status) => ({
    ...(Number.isFinite(item.startedAtMs) ? { startedAt: item.startedAtMs } : {}),
    ...(status !== 'running' && Number.isFinite(item.completedAtMs) ? { finishedAt: item.completedAtMs } : {}),
  })
  for (const item of items) {
    if (item.type === 'commandExecution') {
      const persistent = item.source === 'unifiedExecStartup' || item.source === 'unifiedExecInteraction'
      if (!persistent && item.status !== 'inProgress') continue
      const status = taskStatus(item.status)
      tasks.set(item.id, {
        id: item.id, toolUseId: item.id, kind: 'bash', label: item.command ?? '', background: true,
        status, tokens: 0, toolUses: 0, durationMs: item.durationMs ?? 0,
        ...timed(item, status),
        ...(item.aggregatedOutput ? { detail: cap(item.aggregatedOutput) } : {}),
      })
    } else if (item.type === 'collabAgentToolCall') {
      const status = taskStatus(item.status)
      tasks.set(item.id, {
        id: item.id, toolUseId: item.id, kind: 'agent', label: item.prompt ?? item.tool ?? '', subagentType: item.tool ?? '', background: true,
        status, tokens: 0, toolUses: 0,
        ...timed(item, status),
      })
    } else if (item.type === 'subAgentActivity') {
      const id = item.agentThreadId ?? item.id
      const status = item.kind === 'completed' ? 'completed' : item.kind === 'interrupted' ? 'interrupted' : 'running'
      tasks.set(id, {
        id, toolUseId: id, kind: 'agent', label: item.agentPath ?? '', subagentType: item.model ?? '', background: true,
        status, tokens: 0, toolUses: 0,
        ...timed(item, status),
      })
    }
  }
  return [...tasks.values()]
}

/**
 * Stamp stable start/finish times onto reconstructed tasks: a shell's duration
 * comes from its durationMs, a subagent keeps its first-seen start so the live
 * timer grows instead of resetting on every poll.
 * @param {object[]} previous
 * @param {object[]} fresh
 * @param {number} now
 * @returns {object[]}
 */
export function mergeCodexTasks(previous, fresh, now = Date.now()) {
  const byId = new Map(previous.map(task => [task.id, task]))
  for (const task of fresh) {
    const old = byId.get(task.id)
    const running = task.status === 'running'
    let startedAt
    if (Number.isFinite(task.startedAt)) startedAt = task.startedAt
    else if (old?.startedAt !== undefined) startedAt = old.startedAt
    else if (task.kind === 'bash' && (task.durationMs ?? 0) > 0) startedAt = now - task.durationMs
    else startedAt = now
    let finishedAt
    if (!running) {
      if (Number.isFinite(task.finishedAt)) finishedAt = task.finishedAt
      else if (old?.finishedAt !== undefined) finishedAt = old.finishedAt
      else if (task.kind === 'bash') finishedAt = startedAt + (task.durationMs ?? 0)
      else finishedAt = now
    }
    byId.set(task.id, { ...task, startedAt, ...(finishedAt === undefined ? {} : { finishedAt }) })
  }
  return [...byId.values()]
}

function mcpOutput(result, error) {
  if (error) return { output: cap(typeof error === 'string' ? error : error.message ?? JSON.stringify(error)) }
  if (result === undefined || result === null) return { output: '' }
  if (Array.isArray(result.content)) {
    const parsed = parseContent(result.content)
    return {
      output: cap(parsed.text),
      ...(parsed.images.length > 0 ? { images: parsed.images } : {}),
      ...(parsed.media.length > 0 ? { media: parsed.media } : {}),
    }
  }
  return { output: cap(typeof result === 'string' ? result : JSON.stringify(result, null, 2)) }
}

function diffContentBytes(diff) {
  if (typeof diff !== 'string') return 0
  let bytes = 0
  let start = 0
  let inHunk = false
  while (start <= diff.length) {
    const end = diff.indexOf('\n', start)
    const line = end === -1 ? diff.slice(start) : diff.slice(start, end)
    if (line.startsWith('@@')) inHunk = true
    else if (line[0] === '+' || line[0] === '-') {
      if (inHunk || (!line.startsWith('+++') && !line.startsWith('---'))) bytes += line.length - 1
    }
    if (end === -1) break
    start = end + 1
  }
  return bytes
}

function fileChangeContentBytes(changes) {
  if (!Array.isArray(changes)) return 0
  let bytes = 0
  for (const change of changes) bytes += diffContentBytes(change?.diff)
  return bytes
}

/**
 * Map one Codex app-server ThreadItem to a normalized transcript item.
 * @param {object} item
 * @param {number} ts
 * @param {boolean} done - the item reached item/completed
 * @returns {import('../registry.js').TurnEvent | undefined}
 */
export function codexItemToEvent(item, ts, done) {
  const id = item.id ?? `${item.type}:${ts}`
  switch (item.type) {
    case 'userMessage': {
      const parts = Array.isArray(item.content) ? item.content.filter(entry => entry.type === 'text' || entry.type === 'input_text' || entry.type === 'output_text') : item.content
      const text = textOf(parts)
      const images = []
      const media = []
      let imageCount = 0
      let mediaCount = 0
      for (const entry of Array.isArray(item.content) ? item.content : []) {
        const type = String(entry?.type ?? '').toLowerCase()
        if (type === 'localimage') {
          const found = fileImages(entry.path)
          if (found) images.push(...found)
          else imageCount += 1
        } else if (type === 'image' || type === 'input_image' || type === 'inputimage') {
          const saved = mediaFromPart(entry, 'image')
          if (saved !== undefined && mediaKind(saved.mediaType) === 'image') images.push(saved)
          else imageCount += 1
        } else if (type === 'localaudio' || type === 'localvideo') {
          const saved = saveLocalMedia(entry.path)
          if (saved !== undefined && mediaKind(saved.mediaType) !== 'image') media.push(saved)
          else mediaCount += 1
        } else if (type === 'audio' || type === 'input_audio' || type === 'inputaudio' || type === 'video' || type === 'input_video' || type === 'inputvideo') {
          const saved = mediaFromPart(entry, type.includes('video') ? 'video' : 'audio')
          if (saved !== undefined && mediaKind(saved.mediaType) !== 'image') media.push(saved)
          else mediaCount += 1
        }
      }
      if (text.trim() === '' && images.length === 0 && imageCount === 0 && media.length === 0 && mediaCount === 0) return undefined
      // The turn's own echo in the live buffer uses the clientUserMessageId;
      // matching it here lets a reopen mid-turn merge instead of duplicate it.
      return {
        id: item.clientId ?? id,
        type: 'user',
        ts,
        text,
        ...(images.length > 0 ? { images } : {}),
        ...(imageCount > 0 ? { imageCount } : {}),
        ...(media.length > 0 ? { media } : {}),
        ...(mediaCount > 0 ? { mediaCount } : {}),
      }
    }
    case 'agentMessage': {
      if (item.delivery === 'async' && Array.isArray(item.questions) && item.questions.length > 0) {
        return {
          id,
          type: 'question',
          ts,
          async: true,
          questions: item.questions.map((question, index) => ({
            key: `${id}:${index}`,
            question: question.title ?? '',
            multiSelect: false,
            options: (question.options ?? []).map(label => ({ label })),
          })),
          status: 'running',
        }
      }
      return { id, type: 'assistant', ts, text: item.text ?? '', done, commentary: item.phase === 'commentary' }
    }
    case 'reasoning': {
      const text = [...(item.summary ?? []), ...(item.content ?? [])].filter(Boolean).join('\n\n')
      return { id, type: 'thinking', ts, text, done }
    }
    case 'commandExecution': {
      const output = item.aggregatedOutput ?? ''
      const media = base64Media(output)
      return {
        id,
        type: 'tool',
        ts,
        name: 'Bash',
        input: { command: item.command, cwd: item.cwd },
        output: media === undefined ? cap(output) : '',
        ...(media === undefined ? {} : { media: [media] }),
        exitCode: item.exitCode ?? undefined,
        durationMs: item.durationMs ?? undefined,
        status: done ? toolStatus(item.status) : 'running',
        isError: item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0),
      }
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : []
      const contentBytes = fileChangeContentBytes(changes)
      return {
        id,
        type: 'tool',
        ts,
        name: 'Edit',
        input: { changes: changes.map(change => ({ path: change.path, kind: change.kind })) },
        structured: { changes },
        output: changes.map(change => `${typeof change.kind === 'string' ? change.kind : change.kind?.type ?? 'change'} ${change.path}`).join('\n'),
        status: done ? toolStatus(item.status) : 'running',
        isError: item.status === 'failed' || item.status === 'declined',
        ...(contentBytes > 0 ? { contentBytes } : {}),
      }
    }
    case 'mcpToolCall':
      return {
        id,
        type: 'tool',
        ts,
        name: `${item.server}/${item.tool}`,
        input: item.arguments ?? {},
        ...mcpOutput(item.result, item.error),
        durationMs: item.durationMs ?? undefined,
        status: done ? toolStatus(item.status) : 'running',
        isError: item.error !== undefined && item.error !== null,
      }
    case 'dynamicToolCall': {
      const parsed = parseContent(item.contentItems ?? [])
      return {
        id,
        type: 'tool',
        ts,
        name: item.namespace ? `${item.namespace}/${item.tool}` : item.tool,
        input: item.arguments ?? {},
        output: cap(parsed.text),
        ...(parsed.images.length > 0 ? { images: parsed.images } : {}),
        ...(parsed.media.length > 0 ? { media: parsed.media } : {}),
        status: done ? toolStatus(item.status) : 'running',
        isError: item.success === false,
      }
    }
    case 'functionCallOutput': {
      if (Array.isArray(item.output)) {
        const parsed = parseContent(item.output)
        return {
          id,
          type: 'tool',
          ts,
          name: item.name,
          output: cap(parsed.text),
          ...(parsed.images.length > 0 ? { images: parsed.images } : {}),
          ...(parsed.media.length > 0 ? { media: parsed.media } : {}),
          status: 'done',
        }
      }
      return { id, type: 'tool', ts, name: item.name, output: cap(typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '')), status: 'done' }
    }
    case 'webSearch':
      return { id, type: 'tool', ts, name: 'WebSearch', input: { query: item.query ?? '' }, output: cap(item.action ? JSON.stringify(item.action) : ''), status: done ? 'done' : 'running' }
    case 'imageView': {
      const images = fileImages(item.path)
      return { id, type: 'tool', ts, name: 'ViewImage', input: { path: item.path }, status: 'done', ...(images ? { images } : {}) }
    }
    case 'plan':
      return { id, type: 'assistant', ts, text: item.text ?? '', done }
    case 'contextCompaction':
      return done
        ? { id, type: 'turn', ts, phase: 'end', reason: 'compact' }
        : { id: `${id}:compaction`, type: 'compaction', ts, status: 'running' }
    case 'collabAgentToolCall':
      return { id, type: 'tool', ts, name: item.tool ?? 'agent', input: { prompt: item.prompt, receivers: item.receiverThreadIds }, status: done ? toolStatus(item.status) : 'running' }
    case 'hookPrompt': {
      const fragments = Array.isArray(item.fragments) ? item.fragments : []
      const text = cap(fragments.map(fragment => typeof fragment?.text === 'string' ? fragment.text : '').filter(part => part.trim() !== '').join('\n').trim())
      if (text === '') return undefined
      return { id, type: 'context', ts, text }
    }
    case 'subAgentActivity':
    case 'sleep':
    case 'enteredReviewMode':
    case 'exitedReviewMode':
      return undefined
    default:
      return { id, type: 'tool', ts, name: String(item.type ?? 'item'), input: item, status: done ? 'done' : 'running' }
  }
}

/**
 * @param {object} item - app-server ThreadItem
 * @param {number} base - fallback timestamp (thread creation)
 * @returns {number}
 */
export function codexItemStamp(item, base) {
  return item.startedAtMs ?? item.completedAtMs ?? base
}

/**
 * Order thread items by recorded start time. The app-server can list an item
 * after a reply that finished before it started (a command still running when
 * the reply landed); the transcript must follow time, not the listing order.
 * @param {object[]} items - app-server ThreadItems
 * @param {number} base - fallback timestamp (thread creation)
 * @returns {object[]}
 */
export function orderCodexItems(items, base) {
  return [...items].sort((a, b) => codexItemStamp(a, base) - codexItemStamp(b, base))
}

function turnEndStatus(status) {
  switch (status) {
    case 'failed': return 'failed'
    case 'interrupted': return 'interrupted'
    default: return 'completed'
  }
}

/**
 * Project one Codex app-server Turn to transcript items wrapped in turn
 * boundary markers, ordered by recorded start time inside the turn.
 * @param {object} turn - app-server Turn
 * @param {number} base - fallback timestamp (thread creation)
 * @returns {import('../registry.js').TurnEvent[]}
 */
export function codexTurnToEvents(turn, base) {
  const turnId = typeof turn.id === 'string' && turn.id !== '' ? turn.id : `turn:${turn.startedAt ?? base}`
  const startedAt = typeof turn.startedAt === 'number' ? Math.round(turn.startedAt * 1000) : undefined
  const endedAt = typeof turn.completedAt === 'number' ? Math.round(turn.completedAt * 1000) : undefined
  const itemBase = startedAt ?? base
  const items = turn.items ?? []
  const manualCompaction = items.length > 0 && items.every(item => item.type === 'contextCompaction')
  const events = [{
    id: `turn:${turnId}:start`,
    type: 'turn-start',
    ts: startedAt ?? itemBase,
    turnId,
    ...(startedAt === undefined ? {} : { startedAt }),
  }]
  let lastTs = startedAt ?? itemBase
  const active = turn.status === 'inProgress'
  for (const item of orderCodexItems(items, itemBase)) {
    const stamp = codexItemStamp(item, itemBase)
    const status = item.status
    const done = !active
      || item.completedAtMs !== undefined
      || (status !== undefined && status !== 'inProgress' && status !== 'in_progress' && status !== 'running' && status !== 'pendingInit')
    const event = codexItemToEvent(item, stamp, done)
    if (event === undefined) continue
    events.push(manualCompaction && event.type === 'turn' && event.reason === 'compact' ? { ...event, manual: true } : event)
    if (Number.isFinite(stamp)) lastTs = Math.max(lastTs, stamp)
  }
  if (turn.status !== 'inProgress') {
    let end = endedAt
    if (end === undefined && startedAt !== undefined && typeof turn.durationMs === 'number') end = startedAt + turn.durationMs
    const error = typeof turn.error === 'string' ? turn.error : turn.error?.message
    events.push({
      id: `turn:${turnId}:end`,
      type: 'turn-end',
      ts: end ?? lastTs,
      turnId,
      ...(end === undefined ? {} : { endedAt: end }),
      status: turnEndStatus(turn.status),
      ...(typeof error === 'string' && error !== '' ? { error } : {}),
    })
  }
  return events
}

/**
 * @param {object} thread - app-server Thread
 * @returns {import('../registry.js').SessionSummary}
 */
export function codexThreadSummary(thread) {
  const title = (typeof thread.name === 'string' && thread.name !== '' ? thread.name : '') || thread.preview || ''
  const active = thread.status?.type === 'active'
  return {
    provider: 'codex',
    id: thread.id,
    title: title.split('\n')[0].slice(0, 80),
    cwd: thread.cwd,
    gitBranch: thread.gitInfo?.branch ?? undefined,
    model: thread.model ?? undefined,
    createdAt: (thread.createdAt ?? 0) * 1000,
    updatedAt: (thread.updatedAt ?? thread.createdAt ?? 0) * 1000,
    messageCount: 0,
    archived: thread.archived === true,
    path: thread.path ?? undefined,
    historyMode: thread.historyMode,
    source: typeof thread.source === 'string' ? thread.source : thread.source?.custom ?? 'unknown',
    live: active ? { status: 'active', flags: thread.status.activeFlags ?? [] } : undefined,
  }
}
