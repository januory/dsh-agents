import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { capture, expandHome, parseJsonLine, resolveCommand, spawnLines, versionOf } from './cli.js'
import { headTail, parseLines, readJsonlWindow, readRange, tailRecords, tailText } from './files.js'
import { ClaudeLive, claudeContextTokens, claudeUsageOf, isClaudePrompt, mergeTasks, normalizeTaskStatus, parseClaudeRecords, resultText, summarizeClaude, tasksFromRecords, userTextOf } from './claude-format.js'
import { messageOf } from '../remote.js'
import { readUpload } from '../uploads.js'

const PERMISSION_MODES = ['acceptEdits', 'auto', 'plan', 'dontAsk', 'manual', 'bypassPermissions']
const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024
const TRANSCRIPT_PAGE_BYTES = 1024 * 1024
const MAX_TASK_OUTPUT_BYTES = 128 * 1024
// The CLI owns its background shells: closing stdin or killing the process
// group at turn end would kill them before they write a completion record.
const IDLE_CHILD_MS = 30 * 60_000

function pidAlive(pid) {
  if (typeof pid !== 'number') return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// task_updated patch timestamps are epoch seconds; every other task clock is milliseconds.
function epochMs(value) {
  return value < 1e11 ? value * 1000 : value
}

// A slash command the CLI answers itself (an unsupported one included) reports
// a result with no model usage and never replays the written user frame.
function localReply(usage) {
  return usage.input_tokens === 0 && (usage.output_tokens ?? 0) === 0 && (usage.cache_read_input_tokens ?? 0) === 0 && (usage.cache_creation_input_tokens ?? 0) === 0
}

// The wrapper opens the message; prose that merely quotes the tag (a compaction
// summary, a user prompt) is not command output.
function localCommandOf(frame) {
  if (frame.isCompactSummary === true) return undefined
  const content = frame.message?.content
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n') : ''
  return text.trimStart().startsWith('<local-command-stdout>') ? text : undefined
}

// Goal polls run while a turn is live, so only goal_status lines are parsed;
// everything else in the multi-megabyte tail is skipped as a substring.
function goalRecords(text) {
  const out = []
  for (const line of text.split('\n')) {
    if (!line.includes('goal_status')) continue
    try {
      const record = JSON.parse(line)
      if (record?.type === 'attachment' && record.attachment?.type === 'goal_status') out.push(record)
    } catch {
      // A torn line from a concurrent writer is not a record.
    }
  }
  return out
}

// The CLI persists a goal as goal_status attachments: the latest one with
// met=true closed it, otherwise its condition is the active objective.
function goalOf(records) {
  let goal
  for (const record of records) {
    const attachment = record?.type === 'attachment' ? record.attachment : undefined
    if (attachment?.type !== 'goal_status' || typeof attachment.condition !== 'string') continue
    const time = Date.parse(record.timestamp)
    goal = {
      objective: attachment.condition,
      status: attachment.met === true ? 'complete' : 'active',
      ...(Number.isFinite(time) ? { updatedAt: time } : {}),
    }
  }
  return goal ?? null
}

function pageCut(entries, end, includeSidechain = false) {
  const goal = end - TRANSCRIPT_PAGE_BYTES
  let latestPrompt = -1
  let firstPrompt = -1
  let lastWithin = -1
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    const prompt = isClaudePrompt(entry.record, includeSidechain)
    if (prompt && firstPrompt === -1) firstPrompt = index
    if (entry.start > goal) continue
    lastWithin = index
    if (prompt) latestPrompt = index
  }
  if (latestPrompt !== -1) return latestPrompt
  if (firstPrompt !== -1) return firstPrompt
  return lastWithin === -1 ? 0 : lastWithin
}

function readClaudePage(path, end, includeSidechain = false) {
  const window = readJsonlWindow(path, { end, maxBytes: MAX_TRANSCRIPT_BYTES })
  const cut = window.start > 0 && window.entries.length > 0 ? pageCut(window.entries, window.end, includeSidechain) : 0
  const entries = window.entries.slice(cut)
  const start = entries.length > 0 ? entries[0].start : window.start
  const aligned = start === 0 || (entries.length > 0 && isClaudePrompt(entries[0].record, includeSidechain))
  return { window, entries, start, aligned }
}

function pageEvents(entries, { start, aligned, continues, includeSidechain = false }) {
  return parseClaudeRecords(entries.map(entry => entry.record), {
    partialStart: aligned ? undefined : String(start),
    partialEnd: continues === true,
    includeSidechain,
  })
}

function claudeTailPage(path, includeSidechain = false) {
  const page = readClaudePage(path, undefined, includeSidechain)
  return {
    window: page.window,
    events: pageEvents(page.entries, { start: page.start, aligned: page.aligned, includeSidechain }),
    cursor: { offset: page.start, aligned: page.aligned },
    hasEarlier: page.start > 0,
  }
}

function claudeOlderPage(path, cursor, includeSidechain = false) {
  const end = cursor?.offset
  if (!Number.isFinite(end) || end <= 0) return { events: [], cursor: { offset: 0, aligned: true }, hasEarlier: false }
  const page = readClaudePage(path, end, includeSidechain)
  return {
    events: pageEvents(page.entries, { start: page.start, aligned: page.aligned, continues: cursor.aligned !== true, includeSidechain }),
    cursor: { offset: page.start, aligned: page.aligned },
    hasEarlier: page.start > 0,
  }
}

function claudeRefreshPage(path, cursor, includeSidechain = false) {
  const from = cursor?.offset
  const size = statSync(path).size
  if (!Number.isFinite(from) || from < 0 || size - from > MAX_TRANSCRIPT_BYTES) return claudeTailPage(path, includeSidechain)
  const records = parseLines(readRange(path, from, size - from))
  return {
    events: parseClaudeRecords(records, { partialStart: cursor.aligned === true ? undefined : String(from), includeSidechain }),
    cursor,
    hasEarlier: from > 0,
  }
}

function optionKey(options) {
  return `${options?.permissionMode ?? ''}|${options?.model ?? ''}|${options?.effort ?? ''}`
}

function taskKindOf(toolName, input) {
  if (toolName === 'Agent' || toolName === 'Task') return 'agent'
  if (toolName === 'Bash' && input?.run_in_background === true) return 'bash'
  return undefined
}

// The same task can surface under its tool_use id (launch call) and its CLI
// task id (progress/notification frames); fold them into one row, settled wins.
function collapseTasks(tasks) {
  const out = []
  const same = (a, b) => (a.toolUseId !== undefined && a.toolUseId === b.toolUseId)
    || (a.taskId !== undefined && a.taskId === b.taskId)
    || a.id === b.id
    || (a.toolUseId !== undefined && a.toolUseId === b.id)
    || (b.toolUseId !== undefined && b.toolUseId === a.id)
  for (const task of tasks) {
    const own = out.find(entry => same(entry, task))
    if (own === undefined) { out.push({ ...task }); continue }
    const base = own.status !== 'running' ? own : task.status !== 'running' ? task : task
    const other = base === own ? task : own
    Object.assign(own, other, base)
  }
  return out
}

function frameKind(frame) {
  if (typeof frame.subagent_type === 'string' && frame.subagent_type !== '') return 'agent'
  const type = String(frame.task_type ?? '')
  if (type.includes('agent') || type.includes('subagent')) return 'agent'
  if (type.includes('bash') || type.includes('shell') || type.includes('command')) return 'bash'
  return 'task'
}

/**
 * Claude Code provider: lists transcripts under ~/.claude/projects and drives
 * `claude -p --resume` over stream-json stdio. No settings, prompts or tools
 * are altered; the only flags passed are the transport, the resume target and
 * the launch options the user chose.
 * @param {{ command: string, home: string }} config
 * @returns {import('../registry.js').AgentCliProvider}
 */
export function createClaudeProvider(config) {
  const home = expandHome(config.home || join(homedir(), '.claude'))
  const projectsDir = join(home, 'projects')
  const commandName = config.command || 'claude'
  const summaryCache = new Map()
  const tasksCache = new Map()
  const goalWatches = new Map()
  const pathIndex = new Map()
  const subagentStatsCache = new Map()
  const ownPids = new Set()
  const children = new Map()
  // Context capacity is only known from the CLI's own result report; guessing it misreads custom models.
  // Keyed by model so every session on that model shares the reported window; the host persists reports
  // so reopened sessions keep their meter across harness restarts.
  const modelCapacity = new Map(Object.entries(config.capacity ?? {}))
  // The CLI compacts against CLAUDE_CODE_MAX_CONTEXT_TOKENS when set, while its result report falls back
  // to a catalog default for models it does not know; the configured window is the trustworthy capacity.
  const configuredWindow = (() => {
    const fromEnv = Number(process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS)
    if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv
    try {
      const value = Number(JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))?.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS)
      return Number.isFinite(value) && value > 0 ? value : undefined
    } catch { return undefined }
  })()
  let pendingEntry

  function transcriptFiles() {
    if (!existsSync(projectsDir)) return []
    const files = []
    for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(projectsDir, entry.name)
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.jsonl')) continue
        const path = join(dir, file)
        const id = file.slice(0, -'.jsonl'.length)
        files.push({ path, id })
        pathIndex.set(id, path)
      }
    }
    return files
  }

  function liveSessions() {
    const dir = join(home, 'sessions')
    const live = new Map()
    if (!existsSync(dir)) return live
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue
      try {
        const info = JSON.parse(readFileSync(join(dir, file), 'utf8'))
        if (typeof info.sessionId !== 'string' || ownPids.has(info.pid) || !pidAlive(info.pid)) continue
        const previous = live.get(info.sessionId)
        if (previous === undefined || (info.updatedAt ?? 0) > (previous.updatedAt ?? 0)) live.set(info.sessionId, info)
      } catch {
        // A lock file being rewritten is not a live session fact.
      }
    }
    return live
  }

  function customTitleOf(id) {
    const path = pathIndex.get(id)
    if (path === undefined) return undefined
    const file = join(path.slice(0, -'.jsonl'.length), 'custom-title.json')
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'))
      return typeof value.customTitle === 'string' && value.customTitle !== '' ? value.customTitle : undefined
    } catch {
      return undefined
    }
  }

  function archiveStateOf(path) {
    try {
      const value = JSON.parse(readFileSync(join(path.slice(0, -'.jsonl'.length), 'archived.json'), 'utf8'))
      if (typeof value?.archived !== 'boolean' || typeof value.at !== 'string') return undefined
      const atMs = Date.parse(value.at)
      return Number.isFinite(atMs) ? { archived: value.archived, atMs } : undefined
    } catch {
      return undefined
    }
  }

  function writeArchive(id, archived) {
    const path = findPath(id)
    const dir = path.slice(0, -'.jsonl'.length)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'archived.json'), JSON.stringify({ archived, at: new Date().toISOString(), by: 'sdk' }), { mode: 0o600 })
    summaryCache.delete(path)
  }

  function summarizeFile({ path, id }, live) {
    const stat = statSync(path)
    const archive = archiveStateOf(path)
    const key = `${stat.mtimeMs}:${stat.size}:${archive?.archived === true ? archive.atMs : ''}`
    const cached = summaryCache.get(path)
    if (cached !== undefined && cached.key === key) return { ...cached.summary, live: live?.live }
    const { head, tail, size } = headTail(path)
    const summary = summarizeClaude({ path, id, head, tail, size, mtimeMs: stat.mtimeMs, customTitle: customTitleOf(id), live: live?.live, archivedAt: archive?.archived === true ? archive.atMs : undefined })
    summaryCache.set(path, { key, summary })
    return summary
  }

  function defaultEffort() {
    const fromEnv = process.env.CLAUDE_CODE_EFFORT_LEVEL
    let value = typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv : undefined
    if (value === undefined) {
      try {
        const fromSettings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))?.effortLevel
        if (typeof fromSettings === 'string') value = fromSettings
      } catch {}
    }
    if (value === undefined) return undefined
    const normalized = value.trim().toLowerCase()
    return REASONING_EFFORTS.includes(normalized) ? normalized : undefined
  }

  let catalogCache
  async function probeCatalog() {
    if (catalogCache !== undefined && Date.now() - catalogCache.at < 10 * 60_000) return catalogCache.promise
    const command = resolveCommand(commandName)
    if (command === undefined) return { models: [], commands: [], defaults: {} }
    const promise = new Promise(resolve => {
      let done = false
      const finish = catalog => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(catalog)
      }
      // Initialize-only handshake: the CLI answers with its model and command
      // catalogs and exits on closed stdin without a model call; persistence is
      // off so no transcript is written for the probe.
      const child = spawnLines({
        command,
        args: ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--no-session-persistence'],
        cwd: homedir(),
        onLine: line => {
          const frame = parseJsonLine(line)
          if (frame?.type !== 'control_response') return
          const response = frame.response?.response
          const entries = Array.isArray(response?.models) ? response.models.filter(m => typeof m.value === 'string') : []
          const defaultResolved = entries.find(m => m.value === 'default')?.resolvedModel
          const defaultModel = defaultResolved === undefined ? undefined : entries.find(m => m.value !== 'default' && m.resolvedModel === defaultResolved)?.value
          const models = entries
            .filter(m => m.value !== 'default')
            .map(m => ({
              id: m.value,
              label: m.displayName ?? m.value,
              description: m.description,
              ...(defaultModel !== undefined && m.value === defaultModel ? { isDefault: true } : {}),
            }))
          const listed = Array.isArray(response?.commands)
            ? response.commands.filter(c => typeof c?.name === 'string' && c.name !== '')
            : []
          const builtinsOnly = listed.some(c => c.builtin === true)
          const commands = (builtinsOnly ? listed.filter(c => c.builtin === true) : listed).map(c => ({
            name: c.name,
            description: typeof c.menuDescription === 'string' && c.menuDescription !== ''
              ? c.menuDescription
              : typeof c.description === 'string' ? c.description : '',
            hint: typeof c.argumentHint === 'string' ? c.argumentHint : '',
          }))
          const currentMode = response?.current_permission_mode
          const permissionMode = currentMode === 'default' ? 'manual' : (PERMISSION_MODES.includes(currentMode) ? currentMode : undefined)
          const effort = defaultEffort()
          const defaults = {
            ...(defaultModel !== undefined ? { model: defaultModel } : {}),
            ...(permissionMode !== undefined ? { permissionMode } : {}),
            ...(effort !== undefined ? { effort } : {}),
          }
          finish({ models, commands, defaults })
          child.endInput()
        },
        onExit: () => finish({ models: [], commands: [], defaults: {} }),
        onError: () => finish({ models: [], commands: [], defaults: {} }),
      })
      const timer = setTimeout(() => {
        child.kill()
        finish({ models: [], commands: [], defaults: {} })
      }, 20_000)
      timer.unref?.()
      child.write(`${JSON.stringify({ type: 'control_request', request_id: 'dsh-catalog', request: { subtype: 'initialize', hooks: {} } })}\n`)
    })
    catalogCache = { at: Date.now(), promise }
    return promise
  }

  function findPath(id) {
    const known = pathIndex.get(id)
    if (known !== undefined && existsSync(known)) return known
    transcriptFiles()
    const path = pathIndex.get(id)
    if (path === undefined) throw new Error(`claude: session ${id} not found under ${projectsDir}`)
    return path
  }

  function diskTasks(id) {
    const path = findPath(id)
    const stat = statSync(path)
    const key = `${stat.mtimeMs}:${stat.size}`
    const cached = tasksCache.get(path)
    if (cached !== undefined && cached.key === key) return cached.tasks
    const tasks = tasksFromRecords(tailRecords(path, MAX_TRANSCRIPT_BYTES).records)
    tasksCache.set(path, { key, tasks })
    return tasks
  }

  // Goal state only ever appends, so after the first tail scan each poll reads
  // the new bytes; the 8KB overlap keeps a record split by the read boundary.
  function watchedGoal(id) {
    const path = findPath(id)
    const stat = statSync(path)
    const previous = goalWatches.get(id)
    if (previous === undefined || previous.path !== path || stat.size < previous.size) {
      const start = Math.max(0, stat.size - MAX_TRANSCRIPT_BYTES)
      let text = readRange(path, start, stat.size - start)
      if (start > 0) {
        const cut = text.indexOf('\n')
        text = cut === -1 ? '' : text.slice(cut + 1)
      }
      const goal = goalOf(goalRecords(text))
      goalWatches.set(id, { path, size: stat.size, tail: text.slice(-8192), goal })
      return goal
    }
    if (stat.size === previous.size) return previous.goal
    const text = previous.tail + readRange(path, previous.size, stat.size - previous.size)
    const last = text.lastIndexOf('\n')
    const goal = goalOf(goalRecords(last === -1 ? '' : text.slice(0, last))) ?? previous.goal
    goalWatches.set(id, { path, size: stat.size, tail: text.slice(-8192), goal })
    return goal
  }

  function entryFor(sessionId) {
    if (sessionId === undefined) return undefined
    const entry = children.get(sessionId)
    return entry !== undefined && !entry.dead ? entry : undefined
  }

  function tasksOf(id) {
    const entry = entryFor(id)
    const live = entry === undefined ? [] : [...entry.tasks.values()]
    let disk
    try { disk = diskTasks(id) } catch { disk = [] }
    const merged = collapseTasks(mergeTasks(disk, live))
    const external = entry === undefined ? liveSessions().get(id) : undefined
    if (entry === undefined && external === undefined) {
      for (const task of merged) if (task.status === 'running') task.status = 'interrupted'
    }
    // Background shells belong to the CLI process that launched them: a task
    // older than the process now holding the session was orphaned by a restart
    // and will never report back.
    const ownerStart = entry?.startedAt ?? external?.startedAt
    if (ownerStart !== undefined) {
      for (const task of merged) {
        if (task.status !== 'running' || task.startedAt === undefined) continue
        if (task.startedAt >= ownerStart - 1000) continue
        task.status = 'interrupted'
        task.finishedAt ??= ownerStart
      }
    }
    for (const task of merged) if (task.status === 'running') settleFromOutput(task)
    return merged.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  }

  // A killed shell can leave an exit marker in its output file without ever emitting a notification.
  function settleFromOutput(task) {
    if (task.outputFile === undefined || !existsSync(task.outputFile)) return
    let tail
    try { tail = tailText(task.outputFile, 256).text.trimEnd() } catch { return }
    const exit = /\[exited with code (\d+)\]$/.exec(tail)
    const killed = /\[killed\]$/.exec(tail) ?? /\[exited with signal [^\]]+\]$/.exec(tail)
    if (exit === null && killed === null) return
    task.status = killed !== null ? 'killed' : (Number(exit[1]) === 0 ? 'completed' : 'failed')
    try { task.finishedAt = statSync(task.outputFile).mtimeMs } catch { task.finishedAt = Date.now() }
  }

  function dropEntry(entry) {
    entry.dead = true
    clearTimeout(entry.idleTimer)
    if (entry.sessionId !== undefined && children.get(entry.sessionId) === entry) children.delete(entry.sessionId)
    if (pendingEntry === entry) pendingEntry = undefined
    if (entry.child?.pid !== undefined) ownPids.delete(entry.child.pid)
  }

  function armIdle(entry) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => {
      for (const task of entry.tasks.values()) if (task.status === 'running') { armIdle(entry); return }
      entry.child.endInput()
      entry.child.kill()
    }, IDLE_CHILD_MS)
    entry.idleTimer.unref?.()
  }

  function settleTurn(entry, result) {
    const turn = entry.current
    if (turn === undefined || turn.settled) return
    turn.settled = true
    clearTimeout(turn.killTimer)
    entry.current = undefined
    turn.live.settle()
    turn.sink.finish(result)
    armIdle(entry)
  }

  function findTask(entry, id, toolUseId) {
    const own = entry.tasks.get(id)
    if (own !== undefined) return own
    for (const task of entry.tasks.values()) {
      if (toolUseId !== undefined && task.toolUseId === toolUseId) return task
      // task_updated frames carry only the CLI task id; alias it to the launch task instead of opening a phantom row.
      if (task.taskId === id) return task
    }
    return undefined
  }

  function upsertTask(entry, patch) {
    let task = findTask(entry, patch.id, patch.toolUseId)
    if (task === undefined) {
      task = { tokens: 0, toolUses: 0, durationMs: 0, ...patch }
      entry.tasks.set(task.id, task)
    } else {
      const clean = {}
      for (const [key, value] of Object.entries(patch)) if (value !== undefined) clean[key] = value
      if (clean.label === '') clean.label = task.label
      Object.assign(task, clean, { id: task.id, startedAt: task.startedAt ?? clean.startedAt })
    }
    return task
  }

  function notifyTask(entry, { taskId, toolUseId, status, summary, result, outputFile, usage, at }) {
    const patch = { status: normalizeTaskStatus(status), detail: summary, finishedAt: at, taskId }
    if (result !== undefined && result !== '') patch.result = result
    if (outputFile) patch.outputFile = outputFile
    if (usage !== undefined) {
      patch.tokens = usage.total_tokens ?? usage.subagent_tokens ?? 0
      patch.toolUses = usage.tool_uses ?? 0
      patch.durationMs = usage.duration_ms ?? 0
    }
    if (taskId !== undefined && entry.tasks.has(taskId)) upsertTask(entry, { id: taskId, ...patch })
    else if (toolUseId !== undefined) upsertTask(entry, { id: taskId ?? toolUseId, toolUseId, ...patch })
  }

  function onTaskFrame(entry, frame) {
    const at = Date.now()
    const base = { id: frame.task_id, taskId: frame.task_id, toolUseId: frame.tool_use_id }
    const known = findTask(entry, frame.task_id, frame.tool_use_id)
    // Agent frames carry a live placeholder description ("Running …"); the launch description is the stable name.
    const label = known?.label || frame.description || ''
    if (frame.subtype === 'task_started') {
      upsertTask(entry, {
        ...base,
        kind: frameKind(frame),
        label,
        subagentType: frame.subagent_type ?? '',
        background: frame.is_backgrounded === true || frame.awaited !== true,
        parentTaskId: frame.parent_task_id,
        status: 'running',
        startedAt: at,
      })
      return
    }
    if (frame.subtype === 'task_progress') {
      const usage = frame.usage ?? {}
      upsertTask(entry, {
        ...base,
        label,
        subagentType: frame.subagent_type ?? '',
        lastTool: frame.last_tool_name,
        progress: frame.summary,
        hasProgress: true,
        tokens: usage.total_tokens ?? 0,
        toolUses: usage.tool_uses ?? 0,
        durationMs: usage.duration_ms ?? 0,
      })
      return
    }
    if (frame.subtype === 'task_updated') {
      const patch = frame.patch ?? {}
      const update = { id: frame.task_id }
      if (patch.status !== undefined) update.status = normalizeTaskStatus(patch.status)
      if (patch.description !== undefined) update.label = patch.description
      // end_time is second-resolution; truncated it can land before the millisecond start clock.
      if (patch.end_time !== undefined) update.finishedAt = Math.max(epochMs(patch.end_time), known?.startedAt ?? 0)
      if (patch.error !== undefined) update.detail = String(patch.error)
      upsertTask(entry, update)
      return
    }
    if (frame.subtype === 'task_notification') {
      notifyTask(entry, {
        taskId: frame.task_id,
        toolUseId: frame.tool_use_id,
        status: frame.status ?? 'completed',
        summary: frame.summary ?? frame.reason,
        result: frame.result === undefined ? undefined : resultText(frame.result.content),
        outputFile: frame.output_file,
        usage: frame.usage,
        at,
      })
    }
  }

  function onToolUse(entry, block, at) {
    const kind = taskKindOf(block.name, block.input)
    if (kind === undefined) return
    const input = block.input ?? {}
    upsertTask(entry, {
      id: block.id,
      toolUseId: block.id,
      kind,
      label: input.description ?? (kind === 'bash' ? input.command ?? '' : ''),
      subagentType: input.subagent_type ?? '',
      background: kind === 'bash' || input.run_in_background === true,
      status: 'running',
      startedAt: at,
    })
  }

  function onToolResult(entry, block, at) {
    const text = resultText(block.content)
    for (const task of entry.tasks.values()) {
      if (task.toolUseId !== block.tool_use_id) continue
      const written = /Output is being written to: (\S+)/.exec(text)
      if (written !== null && task.outputFile === undefined) task.outputFile = written[1].replace(/\.$/, '')
      if (task.kind !== 'agent' || task.background || task.status !== 'running') continue
      task.status = block.is_error === true ? 'failed' : 'completed'
      task.finishedAt = at
      task.result = text
    }
  }

  function publishContext(turn, usage) {
    if (usage === undefined) return
    const prompt = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
    if (prompt === 0) return
    turn.sink.setContext?.({ contextTokens: claudeContextTokens(usage) })
  }

  function spawnEntry(request, command, args, key) {
    const entry = { child: undefined, key, meta: undefined, sessionId: request.sessionId, startedAt: Date.now(), current: undefined, tasks: new Map(), stops: new Map(), idleTimer: undefined, draining: false, dead: false }
    const respond = (requestId, response) => {
      entry.child.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })}\n`)
    }
    const onControlRequest = frame => {
      const req = frame.request ?? {}
      const turn = entry.current
      if (req.subtype === 'can_use_tool' && turn === undefined) {
        respond(frame.request_id, { behavior: 'deny', message: 'dsh: no active turn to approve this tool use.' })
        return
      }
      if (req.subtype === 'can_use_tool' && req.tool_name === 'AskUserQuestion') {
        turn.questions.set(frame.request_id, req.input ?? {})
        turn.sink.emit({
          id: `question:${frame.request_id}`,
          type: 'question',
          ts: Date.now(),
          requestId: frame.request_id,
          questions: (req.input?.questions ?? []).map(q => ({
            key: q.question,
            question: q.question,
            header: q.header,
            multiSelect: q.multiSelect === true,
            options: q.options ?? [],
          })),
          status: 'running',
        })
        return
      }
      if (req.subtype === 'can_use_tool') {
        const suggestions = Array.isArray(req.permission_suggestions) ? req.permission_suggestions : []
        turn.approvals.set(frame.request_id, { input: req.input, suggestions })
        turn.sink.emit({
          id: `approval:${frame.request_id}`,
          type: 'approval',
          ts: Date.now(),
          requestId: frame.request_id,
          name: req.tool_name,
          input: req.input,
          title: req.title ?? req.display_name,
          message: req.description,
          options: suggestions.length > 0 ? ['allow', 'allow_session', 'deny'] : ['allow', 'deny'],
          status: 'running',
        })
        return
      }
      if (req.subtype === 'request_user_dialog') {
        respond(frame.request_id, { behavior: 'cancelled' })
        return
      }
      entry.child.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: frame.request_id, error: `dsh does not host ${req.subtype}` } })}\n`)
    }
    entry.respond = respond
    entry.child = spawnLines({
      command,
      args,
      cwd: request.cwd,
      onLine: line => {
        const frame = parseJsonLine(line)
        if (frame === undefined) return
        if (frame.type === 'control_request') {
          onControlRequest(frame)
          return
        }
        if (frame.type === 'control_response') {
          const stop = entry.stops.get(frame.response?.request_id)
          if (stop !== undefined) {
            entry.stops.delete(frame.response.request_id)
            stop(frame.response?.subtype === 'success' ? undefined : String(frame.response?.error ?? 'request failed'), frame.response?.response)
          }
          return
        }
        if (frame.type === 'system') {
          if (frame.subtype === 'init') {
            entry.sessionId = frame.session_id
            entry.meta = { model: frame.model, cwd: frame.cwd, version: frame.claude_code_version, permissionMode: frame.permissionMode }
            if (pendingEntry === entry) pendingEntry = undefined
            children.set(frame.session_id, entry)
          } else if (frame.subtype === 'task_started' || frame.subtype === 'task_progress' || frame.subtype === 'task_updated' || frame.subtype === 'task_notification') {
            onTaskFrame(entry, frame)
          }
        }
        // Older CLIs send no task_progress; count the subagent's own frames instead.
        if (frame.type === 'assistant' && frame.parent_tool_use_id) {
          for (const task of entry.tasks.values()) {
            if (task.toolUseId !== frame.parent_tool_use_id || task.hasProgress) continue
            const usage = frame.message?.usage ?? {}
            task.tokens += (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)
            for (const block of frame.message?.content ?? []) if (block.type === 'tool_use') { task.toolUses += 1; task.lastTool = block.name }
          }
        }
        if (frame.type === 'result' && frame.modelUsage !== undefined) {
          const model = entry.meta?.model ?? Object.keys(frame.modelUsage)[0]
          const info = frame.modelUsage[model]
          if (model !== undefined && info?.contextWindow > 0 && modelCapacity.get(model) !== info.contextWindow) {
            modelCapacity.set(model, info.contextWindow)
            config.onCapacity?.(model, info.contextWindow)
          }
        }
        // Resume reports orphaned background tasks with a synthetic result before replaying the queued user message.
        if (frame.type === 'result' && frame.origin?.kind === 'task-notification') return
        const turn = entry.current
        // An interrupt's trailing frames belong to the aborted turn, even if
        // the user already started the next one on the same child.
        if (entry.draining) {
          if (frame.type === 'result') {
            entry.draining = false
            if (turn !== undefined && turn.cancelled) settleTurn(entry, { status: 'cancelled' })
          }
          return
        }
        if (turn === undefined) return
        if (frame.type === 'assistant' && !frame.parent_tool_use_id) {
          publishContext(turn, frame.message?.usage)
          for (const block of frame.message?.content ?? []) if (block.type === 'tool_use') onToolUse(entry, block, Date.now())
        }
        // Some gateways zero the usage on message_start, which is what the
        // assistant frame carries, and put the real usage on message_delta.
        if (frame.type === 'stream_event' && !frame.parent_tool_use_id && frame.event?.type === 'message_delta') {
          publishContext(turn, frame.event.usage)
        }
        if (frame.type === 'user' && !frame.parent_tool_use_id) {
          const content = frame.message?.content
          // Command replays (/goal) arrive as string content; they still consume the written message.
          const hasText = typeof content === 'string' ? content.trim() !== '' : Array.isArray(content) && content.some(block => block.type === 'text' || block.type === 'image')
          if (frame.isMeta !== true && frame.isCompactSummary !== true && hasText) turn.queued.shift()
          if (Array.isArray(content)) for (const block of content) if (block.type === 'tool_result') onToolResult(entry, block, Date.now())
        }
        turn.live.onFrame(frame)
        // Local slash commands (/compact) settle through a stdout record; the CLI sends no result frame for them.
        if (frame.type === 'user' && !frame.parent_tool_use_id && localCommandOf(frame) !== undefined) {
          turn.sink.emit({ id: randomUUID(), type: 'turn', ts: Date.now(), phase: 'end', reason: 'compact', manual: true })
          settleTurn(entry, { status: 'done', usage: { ...turn.usage } })
          return
        }
        if (frame.type === 'result') {
          const frameUsage = frame.usage ?? {}
          turn.usage.inputTokens += frameUsage.input_tokens ?? 0
          turn.usage.outputTokens += frameUsage.output_tokens ?? 0
          turn.usage.costUsd += frame.total_cost_usd ?? 0
          turn.usage.durationMs += frame.duration_ms ?? 0
          // Local commands (/rename, /model, …) answer with a marked result but never replay the written frame.
          if (frame.local_command !== undefined || localReply(frameUsage)) turn.queued.shift()
          if (frame.is_error === true || turn.queued.length === 0) {
            settleTurn(entry, {
              status: frame.is_error === true ? 'error' : 'done',
              error: frame.is_error === true ? String(frame.result ?? frame.subtype ?? 'error') : undefined,
              usage: { ...turn.usage },
            })
          }
        }
      },
      onExit: ({ code, signal }) => {
        dropEntry(entry)
        const turn = entry.current
        if (turn === undefined || turn.settled) return
        if (turn.live.result !== undefined && turn.queued.length === 0) {
          settleTurn(entry, { status: 'done', usage: { ...turn.usage } })
          return
        }
        const stderr = entry.child.stderr().trim()
        settleTurn(entry, { status: 'error', error: stderr !== '' ? stderr.slice(-2000) : `claude exited with ${signal ?? code} before completing the turn` })
      },
      onError: error => {
        settleTurn(entry, { status: 'error', error: messageOf(error) })
      },
    })
    if (entry.child.pid !== undefined) ownPids.add(entry.child.pid)
    return entry
  }

  function writeUser(entry, sessionId, message) {
    const content = message.text.trim() === '' ? [] : [{ type: 'text', text: message.text }]
    for (const image of message.images ?? []) {
      const stored = readUpload(image.id)
      content.push({ type: 'image', source: { type: 'base64', media_type: stored.mediaType, data: stored.bytes.toString('base64') } })
    }
    entry.current.queued.push(content)
    entry.child.write(`${JSON.stringify({ type: 'user', session_id: sessionId ?? '', message: { role: 'user', content }, parent_tool_use_id: null })}\n`)
  }

  function controlRequest(entry, request, requestId, timeoutMessage) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { entry.stops.delete(requestId); reject(new Error(timeoutMessage)) }, 30_000)
      timer.unref?.()
      entry.stops.set(requestId, (error, response) => { clearTimeout(timer); if (error !== undefined) reject(new Error(error)); else resolve(response) })
      entry.child.write(`${JSON.stringify({ type: 'control_request', request_id: requestId, request })}\n`)
    })
  }

  function mcpRequest(entry, request) {
    return controlRequest(entry, request, `dsh-mcp-${randomUUID()}`, 'claude: MCP request timed out')
  }

  function readSubagentMeta(path) {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'))
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
    } catch {
      return {}
    }
  }

  function subagentStatsOf(path) {
    let stat
    try { stat = statSync(path) } catch { return undefined }
    const key = `${stat.mtimeMs}:${stat.size}`
    const cached = subagentStatsCache.get(path)
    if (cached !== undefined && cached.key === key) return cached.stats
    let records
    let headRecords
    try {
      if (stat.size <= MAX_TRANSCRIPT_BYTES) {
        records = parseLines(readFileSync(path, 'utf8'))
        headRecords = records
      } else {
        records = tailRecords(path, MAX_TRANSCRIPT_BYTES).records
        headRecords = parseLines(readRange(path, 0, 64 * 1024), { dropLast: true })
      }
    } catch {
      return undefined
    }
    let tokens = 0
    let startedAt
    let lastTs
    let firstPrompt = ''
    for (const record of records) {
      if (record.type !== 'assistant') continue
      const usage = record.message?.usage
      if (usage === undefined) continue
      tokens += (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
    }
    for (const record of headRecords) {
      if (typeof record.timestamp === 'string') {
        const time = Date.parse(record.timestamp)
        if (Number.isFinite(time)) startedAt ??= time
      }
      if (firstPrompt === '' && record.type === 'user' && isClaudePrompt(record, true)) {
        const text = userTextOf(record.message).trim()
        if (text !== '') firstPrompt = text.split('\n')[0].slice(0, 80)
      }
    }
    for (const record of records) if (typeof record.timestamp === 'string') {
      const time = Date.parse(record.timestamp)
      if (Number.isFinite(time)) lastTs = Math.max(lastTs ?? 0, time)
    }
    const stats = {
      tokens,
      startedAt: startedAt ?? stat.birthtimeMs ?? stat.mtimeMs,
      updatedAt: Math.max(lastTs ?? 0, stat.mtimeMs),
      mtimeMs: stat.mtimeMs,
      firstPrompt,
    }
    subagentStatsCache.set(path, { key, stats })
    return stats
  }

  function subagentFilesOf(dir) {
    if (!existsSync(dir)) return new Map()
    const files = new Map()
    let names
    try { names = readdirSync(dir) } catch { return files }
    for (const name of names) {
      if (!name.startsWith('agent-')) continue
      if (name.endsWith('.jsonl')) {
        const id = name.slice('agent-'.length, -'.jsonl'.length)
        if (id === '' || id.includes('..')) continue
        const entry = files.get(id) ?? {}
        entry.path = join(dir, name)
        files.set(id, entry)
      } else if (name.endsWith('.meta.json')) {
        const id = name.slice('agent-'.length, -'.meta.json'.length)
        if (id === '' || id.includes('..')) continue
        const entry = files.get(id) ?? {}
        entry.metaPath = join(dir, name)
        files.set(id, entry)
      }
    }
    return files
  }

  function subagentDirOf(parentPath) {
    return join(parentPath.slice(0, -'.jsonl'.length), 'subagents')
  }

  function subagentEntryOf(id, filesEntry, parentSessionId, parentTasks, liveParent, now) {
    const meta = filesEntry.metaPath === undefined ? {} : readSubagentMeta(filesEntry.metaPath)
    const stats = filesEntry.path === undefined ? undefined : subagentStatsOf(filesEntry.path)
    const toolUseId = typeof meta.toolUseId === 'string' && meta.toolUseId !== '' ? meta.toolUseId : undefined
    const task = toolUseId === undefined ? undefined : parentTasks.find(entry => entry.kind === 'agent' && (entry.toolUseId === toolUseId || entry.id === toolUseId))
    const running = task?.status === 'running'
      || (meta.finished !== true && task === undefined && liveParent && stats !== undefined && now - stats.mtimeMs < 10_000)
    const activity = running ? 'running' : 'inactive'
    const lastTurnCompleted = !running && (meta.finished === true || task?.status === 'completed')
    const description = typeof meta.description === 'string' && meta.description.trim() !== '' ? meta.description.trim() : undefined
    const metaName = typeof meta.name === 'string' && meta.name.trim() !== '' ? meta.name.trim() : undefined
    const agentType = typeof meta.agentType === 'string' && meta.agentType.trim() !== '' ? meta.agentType.trim() : undefined
    const label = description || stats?.firstPrompt || metaName || agentType || id
    const startedAt = task?.startedAt ?? stats?.startedAt
    const finishedAt = running ? undefined : (task?.finishedAt ?? stats?.updatedAt ?? stats?.mtimeMs)
    return {
      id,
      parentId: typeof meta.parentAgentId === 'string' && meta.parentAgentId.trim() !== '' ? meta.parentAgentId.trim() : parentSessionId,
      label,
      ...(metaName !== undefined ? { name: metaName } : {}),
      mode: 'one-shot',
      activity,
      lastTurnCompleted,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      tokens: stats?.tokens ?? task?.tokens ?? 0,
      ...(agentType !== undefined ? { agentType } : {}),
      ...(typeof meta.model === 'string' && meta.model !== '' ? { model: meta.model } : {}),
      ...(toolUseId !== undefined ? { toolUseId } : {}),
    }
  }

  function subagentCatalogOf(parentSessionId) {
    const parentPath = findPath(parentSessionId)
    const files = subagentFilesOf(subagentDirOf(parentPath))
    if (files.size === 0) return []
    const parentTasks = tasksOf(parentSessionId)
    const liveParent = entryFor(parentSessionId) !== undefined || liveSessions().has(parentSessionId)
    const now = Date.now()
    const all = []
    for (const [id, filesEntry] of files) {
      if (filesEntry.path === undefined) continue
      all.push(subagentEntryOf(id, filesEntry, parentSessionId, parentTasks, liveParent, now))
    }
    const ids = new Set(all.map(entry => entry.id))
    for (const entry of all) {
      if (entry.parentId !== parentSessionId && !ids.has(entry.parentId)) entry.parentId = parentSessionId
    }
    const byParent = new Map()
    for (const entry of all) {
      const list = byParent.get(entry.parentId) ?? []
      list.push(entry)
      byParent.set(entry.parentId, list)
    }
    const out = []
    const seen = new Set()
    const visit = parentId => {
      const children = (byParent.get(parentId) ?? []).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id))
      for (const entry of children) {
        if (seen.has(entry.id)) continue
        seen.add(entry.id)
        out.push(entry)
        visit(entry.id)
      }
    }
    visit(parentSessionId)
    return out
  }

  function waitClosed(child, timeoutMs) {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, timeoutMs)
      child.closed.then(() => { clearTimeout(timer); resolve() })
    })
  }

  // MCP config is cwd/user/project scoped, not session specific: a query child
  // needs only the cwd, so it never resumes and never clashes with a live turn.
  async function withFreshChild(cwd, initRequest, fn) {
    const command = resolveCommand(commandName)
    if (command === undefined) throw new Error(`claude: "${commandName}" was not found on PATH`)
    const entry = { child: undefined, stops: new Map(), dead: false, trusted: false }
    entry.child = spawnLines({
      command,
      args: ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'],
      cwd,
      onLine: line => {
        const frame = parseJsonLine(line)
        if (frame?.type !== 'control_response') return
        const cb = entry.stops.get(frame.response?.request_id)
        if (cb === undefined) return
        entry.stops.delete(frame.response.request_id)
        cb(frame.response?.subtype === 'success' ? undefined : String(frame.response?.error ?? 'request failed'), frame.response?.response)
      },
      onExit: () => { entry.dead = true; if (entry.child?.pid !== undefined) ownPids.delete(entry.child.pid) },
      onError: () => {},
    })
    if (entry.child.pid !== undefined) ownPids.add(entry.child.pid)
    try {
      const init = await mcpRequest(entry, initRequest)
      return await fn(entry, init)
    } finally {
      entry.child.endInput()
      entry.child.kill()
      await waitClosed(entry.child, 5_000)
    }
  }

  async function withMcpChild(sessionId, cwd, fn) {
    const live = entryFor(sessionId)
    if (live !== undefined) return fn(live)
    return withFreshChild(cwd, initializeRequest(cwd), fn)
  }

  function spawnRenameCommand(command, sessionId, cwd, title) {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer
      let child
      const requestId = `dsh-rename-${randomUUID()}`
      const finish = error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child?.endInput()
        child?.kill()
        if (error === undefined) resolve()
        else reject(error)
      }
      child = spawnLines({
        command,
        args: ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', `--resume=${sessionId}`],
        cwd,
        onLine: line => {
          const frame = parseJsonLine(line)
          if (frame?.type !== 'control_response' || frame.response?.request_id !== requestId) return
          finish(frame.response?.subtype === 'success' ? undefined : new Error(String(frame.response?.error ?? 'rename failed')))
        },
        onExit: ({ code, signal }) => {
          if (child?.pid !== undefined) ownPids.delete(child.pid)
          const stderr = child?.stderr().trim() ?? ''
          finish(new Error(stderr !== '' ? stderr.slice(-2000) : `claude exited with ${signal ?? code} before the command finished`))
        },
        onError: error => { finish(error) },
      })
      if (child.pid !== undefined) ownPids.add(child.pid)
      timer = setTimeout(() => { finish(new Error('claude: command timed out')) }, 30_000)
      timer.unref?.()
      child.write(`${JSON.stringify({ type: 'control_request', request_id: `dsh-command-${randomUUID()}`, request: initializeRequest(cwd) })}\n`)
      child.write(`${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'rename_session', title } })}\n`)
    })
  }

  function mcpConfigPath() {
    for (const candidate of [join(home, '.claude.json'), join(homedir(), '.claude.json')]) if (existsSync(candidate)) return candidate
    return join(homedir(), '.claude.json')
  }

  function readJsonObject(path) {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'))
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
    } catch {
      return {}
    }
  }

  function realCwd(cwd) {
    try { return realpathSync(cwd) } catch { return cwd }
  }

  function workspaceTrusted(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return false
    const projects = readJsonObject(mcpConfigPath()).projects
    if (projects === null || typeof projects !== 'object') return false
    return [cwd, realCwd(cwd)].some(key => projects[key]?.hasTrustDialogAccepted === true)
  }

  function initializeRequest(cwd, extra = {}) {
    const request = { subtype: 'initialize', hooks: {}, ...extra }
    if (workspaceTrusted(cwd)) request.workspaceTrust = { accepted: true, directory: realCwd(cwd) }
    return request
  }

  function readMcpScope(cwd, scope) {
    if (scope === 'project') return readJsonObject(join(cwd, '.mcp.json')).mcpServers ?? {}
    const config = readJsonObject(mcpConfigPath())
    return scope === 'local' ? (config.projects?.[cwd]?.mcpServers ?? {}) : (config.mcpServers ?? {})
  }

  function normalizeMcpServers(rows) {
    return (Array.isArray(rows) ? rows : []).map(row => ({
      name: row.name,
      status: row.status ?? 'pending',
      source: row.source,
      error: row.error,
      tools: (Array.isArray(row.tools) ? row.tools : []).map(tool => ({ name: tool.name, readOnly: tool.annotations?.readOnly === true })),
    }))
  }

  function claudeSettingsFiles(cwd) {
    return [
      ['project', join(cwd, '.claude', 'settings.json')],
      ['local', join(cwd, '.claude', 'settings.local.json')],
      ['user', join(home, 'settings.json')],
    ]
  }

  function disabledMcpSources(cwd, name) {
    return claudeSettingsFiles(cwd)
      .filter(([, path]) => {
        const list = readJsonObject(path).disabledMcpjsonServers
        return Array.isArray(list) && list.includes(name)
      })
      .map(([source]) => source)
  }

  function reviewMcpServer(row, cwd, trusted, projectNames) {
    const isProject = row.source === 'project' || (row.source === undefined && projectNames.has(row.name))
    const base = {
      name: row.name,
      status: row.status ?? 'pending',
      source: row.source ?? (isProject ? 'project' : undefined),
      ...(row.error === undefined ? {} : { error: row.error }),
      tools: Array.isArray(row.tools) ? row.tools : [],
    }
    if (!isProject) return base
    const disabled = disabledMcpSources(cwd, row.name)
    const blockedBy = disabled.find(source => source !== 'local')
    if (blockedBy !== undefined || disabled.includes('local')) {
      return { ...base, project: true, status: 'disabled', approval: 'rejected', ...(blockedBy === undefined ? {} : { blockedBy }) }
    }
    if (!trusted) return { ...base, project: true, status: 'pending', approval: 'pending' }
    return { ...base, project: true, approval: 'approved' }
  }

  function normalizeClaudeHooks(response) {
    const hooks = (Array.isArray(response?.hooks) ? response.hooks : []).map(row => ({
      event: row.event ?? '',
      matcher: row.matcher ?? '',
      source: row.source ?? 'unknown',
      sourceLabel: row.sourceLabel ?? '',
      type: row.type ?? 'command',
      displayText: row.displayText ?? row.commandText ?? row.contentLabel ?? '',
      commandText: row.commandText ?? '',
      contentLabel: row.contentLabel ?? '',
    }))
    const policy = response?.policy ?? {}
    return {
      hooks,
      hookPolicy: {
        disabledByPolicy: policy.disabledByPolicy === true,
        managedOnly: policy.managedOnly === true,
        pluginOnly: policy.pluginOnly === true,
        allDisabled: policy.allDisabled === true,
      },
    }
  }

  function dropIdleEntry(sessionId) {
    const entry = entryFor(sessionId)
    if (entry === undefined || entry.current !== undefined) return
    for (const task of entry.tasks.values()) if (task.status === 'running') return
    entry.child.endInput()
    entry.child.kill()
    dropEntry(entry)
  }

  function hasRunningTasks(entry) {
    for (const task of entry.tasks.values()) if (task.status === 'running') return true
    return false
  }

  function writeLocalSettings(cwd, mutate) {
    const path = join(cwd, '.claude', 'settings.local.json')
    let config = {}
    if (existsSync(path)) {
      let parsed
      try { parsed = JSON.parse(readFileSync(path, 'utf8')) } catch (error) { throw new Error(`claude: cannot parse ${path}: ${messageOf(error)}`) }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`claude: ${path} must contain a JSON object`)
      config = parsed
    }
    mutate(config)
    mkdirSync(join(cwd, '.claude'), { recursive: true })
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`)
  }

  return {
    id: 'claude',
    label: 'Claude',
    permissionModes: PERMISSION_MODES,
    // Proven against the CLI: /goal, /compact and /rename parse from stream-json input; /plan reports unavailable in print mode.
    commands: ['goal', 'compact', 'rename'],
    reasoningEfforts: REASONING_EFFORTS,

    async detect() {
      const command = resolveCommand(commandName)
      if (command === undefined) return { available: false, command: commandName, error: `"${commandName}" was not found on PATH` }
      try {
        const version = versionOf(await capture(command, ['--version']))
        return { available: true, command, version }
      } catch (error) {
        return { available: false, command, error: messageOf(error) }
      }
    },

    async listSessions() {
      const live = liveSessions()
      const summaries = []
      for (const file of transcriptFiles()) {
        try {
          const info = live.get(file.id)
          const summary = summarizeFile(file, info === undefined ? undefined : { live: { ...info, status: info.status, waitingFor: info.waitingFor, entrypoint: info.entrypoint, kind: info.kind } })
          // Head and tail windows of a long transcript can hold nothing but hook attachments.
          if (summary.messageCount === 0 && summary.title === '') continue
          summaries.push(summary)
        } catch {
          // An unreadable transcript is skipped; the rest of the list still loads.
        }
      }
      return summaries
    },

    async listModels() {
      return (await probeCatalog()).models
    },

    async launchDefaults() {
      return (await probeCatalog()).defaults
    },

    async listCommands() {
      return (await probeCatalog()).commands
    },

    async readTranscript(id, page) {
      const path = findPath(id)
      if (page?.before !== undefined) return claudeOlderPage(path, page.before)
      if (page?.from !== undefined) return claudeRefreshPage(path, page.from)
      const live = liveSessions().get(id)
      const summary = summarizeFile({ path, id }, live === undefined ? undefined : { live })
      const tail = claudeTailPage(path)
      return {
        session: summary,
        events: tail.events,
        tasks: tasksOf(id),
        usage: claudeUsageOf(tail.window.entries.map(entry => entry.record), configuredWindow ?? modelCapacity.get(summary.model)),
        cursor: tail.cursor,
        hasEarlier: tail.hasEarlier,
      }
    },

    subagentCatalog(parentSessionId) {
      return subagentCatalogOf(parentSessionId)
    },

    readSubagentTranscript(parentSessionId, childId, page) {
      if (typeof childId !== 'string' || childId === '' || childId.includes('..')) throw new Error(`claude: unknown subagent ${childId}`)
      const parentPath = findPath(parentSessionId)
      const dir = subagentDirOf(parentPath)
      const path = join(dir, `agent-${childId}.jsonl`)
      if (!existsSync(path)) throw new Error(`claude: subagent ${childId} not found`)
      if (page?.before !== undefined) return claudeOlderPage(path, page.before, true)
      if (page?.from !== undefined) return claudeRefreshPage(path, page.from, true)
      const stat = statSync(path)
      const { head, tail, size } = headTail(path)
      const summary = summarizeClaude({ path, id: childId, head, tail, size, mtimeMs: stat.mtimeMs, includeSidechain: true })
      const subagents = subagentCatalogOf(parentSessionId)
      const listed = subagents.find(entry => entry.id === childId)
      const parentTasks = tasksOf(parentSessionId)
      const liveParent = entryFor(parentSessionId) !== undefined || liveSessions().has(parentSessionId)
      const subagent = listed ?? subagentEntryOf(childId, { path, metaPath: existsSync(join(dir, `agent-${childId}.meta.json`)) ? join(dir, `agent-${childId}.meta.json`) : undefined }, parentSessionId, parentTasks, liveParent, Date.now())
      const tailPage = claudeTailPage(path, true)
      const fullRecords = tailRecords(path, MAX_TRANSCRIPT_BYTES).records
      return {
        session: summary,
        events: tailPage.events,
        tasks: tasksFromRecords(fullRecords, { includeSidechain: true }),
        usage: claudeUsageOf(tailPage.window.entries.map(entry => entry.record), configuredWindow ?? modelCapacity.get(summary.model), { includeSidechain: true }),
        subagent,
        cursor: tailPage.cursor,
        hasEarlier: tailPage.hasEarlier,
      }
    },

    // The CLI writes attachments between the boundary and the summary it feeds
    // back to the model, so the summary is a few records down, not the next one.
    compactionSummary(id, boundaryId) {
      const { records } = tailRecords(findPath(id), MAX_TRANSCRIPT_BYTES)
      const at = records.findIndex(record => record.type === 'system' && record.subtype === 'compact_boundary' && record.uuid === boundaryId)
      if (at === -1) return null
      for (const record of records.slice(at + 1, at + 41)) {
        if (record.type !== 'user' || record.isCompactSummary !== true) continue
        const text = userTextOf(record.message)
        return text.trim() === '' ? null : text
      }
      return null
    },

    tasks(id) {
      return tasksOf(id)
    },

    getGoal(id) {
      return { goal: watchedGoal(id) }
    },

    heldSessions() {
      const out = new Set()
      for (const entry of children.values()) {
        if (entry.sessionId !== undefined && !entry.dead) out.add(entry.sessionId)
      }
      return [...out]
    },

    taskOutput(id, taskId) {
      const task = tasksOf(id).find(entry => entry.id === taskId)
      if (task === undefined) throw new Error(`claude: unknown task ${taskId}`)
      if (!task.outputFile || !existsSync(task.outputFile)) return { text: '', size: 0, hasEarlier: false, status: task.status }
      const { text, size, hasEarlier } = tailText(task.outputFile, MAX_TASK_OUTPUT_BYTES)
      return { text, size, hasEarlier, status: task.status }
    },

    stopTask(id, taskId) {
      const entry = entryFor(id)
      if (entry === undefined) { const error = new Error('claude: session has no live child'); error.code = 'not-live'; throw error }
      const task = findTask(entry, taskId, taskId)
      const cliId = task?.taskId ?? (task?.id !== task?.toolUseId ? task?.id : undefined)
      if (cliId === undefined) { const error = new Error(`claude: task ${taskId} has no CLI id yet`); error.code = 'not-ready'; throw error }
      return new Promise(resolve => {
        const requestId = `dsh-stop-${randomUUID()}`
        const timer = setTimeout(() => { entry.stops.delete(requestId); resolve('stop timed out') }, 10_000)
        timer.unref?.()
        entry.stops.set(requestId, error => { clearTimeout(timer); resolve(error) })
        entry.child.write(`${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'stop_task', task_id: cliId } })}\n`)
      })
    },

    async mcpStatus(id, cwd) {
      return withMcpChild(id, cwd, async entry => ({ servers: normalizeMcpServers((await mcpRequest(entry, { subtype: 'mcp_status' }))?.mcpServers) }))
    },

    async mcpReconnect(id, cwd, name) {
      return withMcpChild(id, cwd, entry => mcpRequest(entry, { subtype: 'mcp_reconnect', serverName: name }))
    },

    async mcpToggle(id, cwd, name, enabled) {
      return withMcpChild(id, cwd, entry => mcpRequest(entry, { subtype: 'mcp_toggle', serverName: name, enabled }))
    },

    // mcp_set_servers replaces the scope's operator set, so send current ± change.
    async mcpAdd(id, cwd, name, cfg, scope) {
      const servers = { ...readMcpScope(cwd, scope), [name]: cfg }
      return withMcpChild(id, cwd, entry => mcpRequest(entry, { subtype: 'mcp_set_servers', servers, hint: scope }))
    },

    async mcpRemove(id, cwd, name, scope) {
      const servers = { ...readMcpScope(cwd, scope) }
      delete servers[name]
      return withMcpChild(id, cwd, entry => mcpRequest(entry, { subtype: 'mcp_set_servers', servers, hint: scope }))
    },

    async auditStatus(id, cwd) {
      const trusted = workspaceTrusted(cwd)
      const projectNames = new Set(Object.keys(readJsonObject(join(cwd, '.mcp.json')).mcpServers ?? {}))
      const settle = promise => promise.then(value => ({ value }), error => ({ error: messageOf(error) }))
      const { mcpResult, hooksResult } = await withFreshChild(cwd, initializeRequest(cwd), async entry => {
        const [mcp, hooks] = await Promise.all([
          settle(mcpRequest(entry, { subtype: 'mcp_status' })),
          settle(mcpRequest(entry, { subtype: 'get_hooks_listing' })),
        ])
        return { mcpResult: mcp, hooksResult: hooks }
      })
      const rows = normalizeMcpServers(mcpResult.value?.mcpServers)
      const seen = new Set(rows.map(row => row.name))
      const servers = rows.map(row => reviewMcpServer(row, cwd, trusted, projectNames))
      for (const name of projectNames) {
        if (seen.has(name)) continue
        servers.push(reviewMcpServer({ name, source: 'project', tools: [] }, cwd, trusted, projectNames))
      }
      const hookData = hooksResult.error === undefined ? normalizeClaudeHooks(hooksResult.value) : { hooks: [], hookPolicy: null }
      return {
        trusted,
        mcpServers: servers,
        hooks: hookData.hooks,
        hookPolicy: hookData.hookPolicy,
        warnings: [],
        ...(mcpResult.error === undefined ? {} : { mcpError: mcpResult.error }),
        ...(hooksResult.error === undefined ? {} : { hookError: hooksResult.error }),
      }
    },

    async auditTrust(id, cwd) {
      const { init } = await withFreshChild(cwd, { subtype: 'initialize', hooks: {}, workspaceTrust: { accepted: true, directory: realCwd(cwd) } }, (entry, response) => ({ init: response }))
      if (init?.workspace_trust_recorded !== true) throw new Error('claude: workspace trust was not recorded')
      dropIdleEntry(id)
      return { trusted: true }
    },

    async auditMcp(id, cwd, name, approved) {
      if (typeof name !== 'string' || name === '') throw new Error('claude: a server name is required')
      writeLocalSettings(cwd, config => {
        const enabled = new Set(Array.isArray(config.enabledMcpjsonServers) ? config.enabledMcpjsonServers : [])
        const disabled = new Set(Array.isArray(config.disabledMcpjsonServers) ? config.disabledMcpjsonServers : [])
        if (approved === true) {
          disabled.delete(name)
          enabled.add(name)
        } else {
          enabled.delete(name)
          disabled.add(name)
        }
        if (enabled.size === 0) delete config.enabledMcpjsonServers
        else config.enabledMcpjsonServers = [...enabled]
        if (disabled.size === 0) delete config.disabledMcpjsonServers
        else config.disabledMcpjsonServers = [...disabled]
      })
      return { name, approved: approved === true }
    },

    async renameSession(id, title) {
      const name = title.trim()
      if (name === '') throw new Error('claude: a session name is required')
      const path = findPath(id)
      const live = liveSessions().get(id)
      if (live !== undefined) throw new Error(`claude: session is open in another Claude process (pid ${live.pid}); close it there before renaming here`)
      const entry = entryFor(id)
      if (entry !== undefined) {
        await controlRequest(entry, { subtype: 'rename_session', title: name }, `dsh-rename-${randomUUID()}`, 'claude: rename timed out')
      } else {
        const command = resolveCommand(commandName)
        if (command === undefined) throw new Error(`claude: "${commandName}" was not found on PATH`)
        const cwd = summarizeFile({ path, id }).cwd
        if (cwd === undefined) throw new Error(`claude: session ${id} has no working directory`)
        if (!existsSync(cwd)) throw new Error(`claude: working directory does not exist: ${cwd}`)
        await spawnRenameCommand(command, id, cwd, name)
      }
      summaryCache.delete(path)
      return { title: name }
    },

    async archiveThread(id) {
      writeArchive(id, true)
      return { archived: true }
    },

    async unarchiveThread(id) {
      writeArchive(id, false)
      return { unarchived: true }
    },

    async startTurn(request, sink) {
      const command = resolveCommand(commandName)
      if (command === undefined) throw new Error(`claude: "${commandName}" was not found on PATH`)
      if (!existsSync(request.cwd)) throw new Error(`claude: working directory does not exist: ${request.cwd}`)
      if (request.sessionId !== undefined) {
        const live = liveSessions().get(request.sessionId)
        if (live !== undefined) throw new Error(`claude: session is open in another Claude process (pid ${live.pid}); close it there before continuing here`)
        findPath(request.sessionId)
      }
      const key = optionKey(request.options)
      const trusted = workspaceTrusted(request.cwd)
      let entry = entryFor(request.sessionId)
      if (entry !== undefined && (entry.key !== key || (entry.trusted !== trusted && entry.current === undefined && !hasRunningTasks(entry)))) {
        entry.child.endInput()
        entry.child.kill()
        dropEntry(entry)
        entry = undefined
      }
      const turnKey = randomUUID().slice(0, 8)
      const turn = {
        sink,
        live: new ClaudeLive(sink, { turnKey }),
        approvals: new Map(),
        questions: new Map(),
        // Messages written but not yet replayed by the CLI: a result arriving
        // while one is still queued means the CLI will run it as another turn.
        queued: [],
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 },
        settled: false,
        killTimer: undefined,
      }
      if (entry === undefined) {
        const args = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages', '--permission-prompt-tool', 'stdio']
        if (request.sessionId !== undefined) args.push(`--resume=${request.sessionId}`)
        const mode = request.options?.permissionMode
        if (mode) {
          args.push('--permission-mode', mode)
          if (mode === 'bypassPermissions') args.push('--dangerously-skip-permissions')
        }
        if (request.options?.model) args.push('--model', request.options.model)
        if (request.options?.effort) args.push('--effort', request.options.effort)
        entry = spawnEntry(request, command, args, key)
        entry.trusted = trusted
        if (request.sessionId === undefined) pendingEntry = entry
        else children.set(request.sessionId, entry)
        entry.current = turn
        // Declaring the affordance makes interrupt spare background tasks; each task gets its own stop_task control.
        entry.child.write(`${JSON.stringify({ type: 'control_request', request_id: `dsh-init-${turnKey}`, request: initializeRequest(request.cwd, { capabilities: { perTaskStopAffordance: true } }) })}\n`)
      } else {
        clearTimeout(entry.idleTimer)
        entry.current = turn
        if (entry.meta !== undefined) sink.emit({ id: `${turnKey}:meta`, type: 'meta', ts: Date.now(), ...entry.meta })
      }
      turn.live.start(request.text, request.images)
      writeUser(entry, request.sessionId, request)

      return {
        steer: message => {
          if (turn.settled) { const error = new Error('claude: turn is not running'); error.code = 'not-live'; throw error }
          turn.live.steer(message.text, message.images)
          writeUser(entry, entry.sessionId, message)
        },
        cancel: () => {
          if (turn.settled) return
          turn.cancelled = true
          entry.draining = true
          entry.child.write(`${JSON.stringify({ type: 'control_request', request_id: `dsh-interrupt-${turnKey}`, request: { subtype: 'interrupt', spare_background_tasks: true } })}\n`)
          turn.killTimer ??= setTimeout(() => entry.child.kill(), 5_000)
          turn.killTimer.unref?.()
        },
        answer: (requestId, decision) => {
          const pending = turn.approvals.get(requestId)
          if (pending === undefined) return
          turn.approvals.delete(requestId)
          if (decision === 'deny') entry.respond(requestId, { behavior: 'deny', message: 'The user denied this tool use.' })
          else if (decision === 'allow_session') entry.respond(requestId, { behavior: 'allow', updatedInput: pending.input, updatedPermissions: pending.suggestions })
          else entry.respond(requestId, { behavior: 'allow', updatedInput: pending.input })
        },
        answerQuestion: (requestId, answers) => {
          const input = turn.questions.get(requestId)
          if (input === undefined) return
          turn.questions.delete(requestId)
          const map = {}
          for (const [i, q] of (input.questions ?? []).entries()) {
            const list = answers[i] ?? []
            map[q.question] = q.multiSelect === true ? list : (list[0] ?? '')
          }
          entry.respond(requestId, { behavior: 'allow', updatedInput: { ...input, answers: map } })
        },
        dispose: () => {
          clearTimeout(turn.killTimer)
          if (entry.current === turn) {
            if (!turn.settled) settleTurn(entry, { status: 'cancelled' })
            else entry.current = undefined
          }
        },
      }
    },

    closeSession(id) {
      const entry = entryFor(id)
      if (entry === undefined) return { closed: false }
      const turn = entry.current
      if (turn !== undefined && !turn.settled) settleTurn(entry, { status: 'cancelled' })
      entry.child.endInput()
      entry.child.kill()
      dropEntry(entry)
      return { closed: true }
    },

    dispose() {
      for (const entry of [...children.values(), ...(pendingEntry === undefined ? [] : [pendingEntry])]) {
        entry.child.endInput()
        entry.child.kill()
        dropEntry(entry)
      }
      children.clear()
      pendingEntry = undefined
    },
  }
}
