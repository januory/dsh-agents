#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

const log = process.env.FAKE_CODEX_LOG
if (log) appendFileSync(log, `spawn ${process.pid} ${process.argv[2] ?? ''}\n`)
const bye = () => {
  if (log) appendFileSync(log, `exit ${process.pid}\n`)
  process.exit(0)
}
process.on('SIGTERM', bye)
process.on('SIGINT', bye)
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.0.0-fake\n')
  process.exit(0)
}

const threads = new Map()
const loaded = new Set()
const subscribed = new Set()
let goal = null
const codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')
const projectTrust = new Map()
const hookTrust = new Map()
const readJson = path => { try { const value = JSON.parse(readFileSync(path, 'utf8')); return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {} } catch { return {} } }
const splitKeyPath = path => {
  const parts = []
  let current = ''
  for (let i = 0; i < path.length; i++) {
    const ch = path[i]
    if (ch === '"') {
      let end = i + 1
      while (end < path.length && path[end] !== '"') end += path[end] === '\\' ? 2 : 1
      current += path.slice(i, end + 1)
      i = end
    } else if (ch === '.') {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current)
  return parts.map(part => part.startsWith('"') ? JSON.parse(part) : part)
}
const persistCodexConfig = () => {
  mkdirSync(codexHome, { recursive: true })
  const lines = ['model = "fake-codex"']
  for (const [cwd, trusted] of projectTrust) {
    if (!trusted) continue
    lines.push('', `[projects.${JSON.stringify(cwd)}]`, 'trust_level = "trusted"')
  }
  for (const [key, hash] of hookTrust) {
    if (hash === null) continue
    lines.push('', `[hooks.state.${JSON.stringify(key)}]`, `trusted_hash = ${JSON.stringify(hash)}`)
  }
  writeFileSync(join(codexHome, 'config.toml'), `${lines.join('\n')}\n`)
}
const parseProjectConfig = cwd => {
  const path = join(cwd, '.codex', 'config.toml')
  if (!existsSync(path)) return {}
  const servers = {}
  let current = null
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim()
    const section = line.match(/^\[mcp_servers\.(.+)\]$/)
    if (section !== null) {
      const name = section[1].startsWith('"') ? JSON.parse(section[1]) : section[1]
      servers[name] = servers[name] ?? {}
      current = servers[name]
      continue
    }
    if (line.startsWith('[') && line.endsWith(']')) { current = null; continue }
    if (current === null) continue
    if (/^enabled\s*=\s*false$/.test(line)) current.enabled = false
    else if (/^enabled\s*=\s*true$/.test(line)) current.enabled = true
  }
  return servers
}
const isTrusted = cwd => projectTrust.get(cwd) === true || projectTrust.get((() => { try { return realpathSync(cwd) } catch { return cwd } })()) === true
const hooksFromFile = (cwd, path, source) => {
  if (!existsSync(path)) return []
  const data = readJson(path)
  const hooks = []
  for (const [eventLabel, entries] of Object.entries(data.hooks ?? {})) {
    if (!Array.isArray(entries)) continue
    const snake = eventLabel.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
    entries.forEach((entry, entryIndex) => {
      (Array.isArray(entry?.hooks) ? entry.hooks : []).forEach((handler, hookIndex) => {
        const type = handler?.type ?? 'command'
        const key = `${path}:${snake}:${entryIndex}:${hookIndex}`
        const command = type === 'command' ? (handler?.command ?? '') : undefined
        const server = type === 'mcpTool' ? handler?.server : undefined
        const tool = type === 'mcpTool' ? handler?.tool : undefined
        const currentHash = `sha256:${createHash('sha256').update(JSON.stringify({ eventLabel, matcher: entry?.matcher ?? null, type, command, server, tool })).digest('hex')}`
        const trustedHash = hookTrust.get(key)
        const trustStatus = trustedHash === undefined || trustedHash === null ? 'untrusted' : trustedHash === currentHash ? 'trusted' : 'modified'
        hooks.push({
          key,
          eventName: `${eventLabel[0].toLowerCase()}${eventLabel.slice(1)}`,
          handlerType: type,
          ...(command === undefined ? {} : { command }),
          ...(server === undefined ? {} : { server }),
          ...(tool === undefined ? {} : { tool }),
          matcher: entry?.matcher ?? null,
          sourcePath: path,
          source,
          displayOrder: hookIndex,
          enabled: handler?.enabled !== false,
          isManaged: false,
          currentHash,
          trustStatus,
        })
      })
    })
  }
  return hooks
}
const hooksFor = cwd => {
  const hooks = [...hooksFromFile(cwd, join(codexHome, 'hooks.json'), 'user')]
  if (isTrusted(cwd)) hooks.push(...hooksFromFile(cwd, join(cwd, '.codex', 'hooks.json'), 'project'))
  return hooks
}
const out = frame => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)
const reply = (id, result) => out({ id, result })
const notify = (method, params) => out({ method, params })
const now = () => Math.floor(Date.now() / 1000)
const textOf = input => (input ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n')

const pageOf = (rows, params, defaultDirection, keyOf = row => row.id) => {
  const direction = params.sortDirection ?? defaultDirection
  const ordered = direction === 'desc' ? [...rows].reverse() : rows
  const anchor = typeof params.cursor === 'string' && params.cursor.startsWith('after:') ? decodeURIComponent(params.cursor.slice(6)) : null
  const at = anchor === null ? -1 : ordered.findIndex(row => keyOf(row) === anchor)
  const offset = anchor === null ? 0 : at === -1 ? ordered.length : at + 1
  const limit = Number.isInteger(params.limit) && params.limit > 0 ? params.limit : ordered.length
  const data = ordered.slice(offset, offset + limit)
  const next = offset + data.length
  return { data, nextCursor: next < ordered.length && data.length > 0 ? `after:${encodeURIComponent(keyOf(data.at(-1)))}` : null }
}

const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  let frame
  try { frame = JSON.parse(line) } catch { return }
  const { id, method, params = {} } = frame
  if (method === undefined) return
  if (log) appendFileSync(log, `${JSON.stringify({ method, params })}\n`)
  switch (method) {
    case 'initialize':
      reply(id, { userAgent: 'fake-codex/0.0.0' })
      return
    case 'initialized':
      return
    case 'account/read':
      reply(id, { account: { type: 'chatgpt', email: 'fake@example.com', planType: 'plus' }, requiresOpenaiAuth: false })
      return
    case 'model/list':
      reply(id, { data: [{ model: 'fake-codex', displayName: 'Fake Codex', hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }], defaultReasoningEffort: 'medium' }], nextCursor: null })
      return
    case 'thread/list': {
      const sourceOf = thread => typeof thread.source === 'string' ? thread.source : thread.source?.custom
      const descendantsOf = ancestorId => {
        const out = []
        for (const thread of threads.values()) {
          let current = thread
          const seen = new Set()
          while (current.parentThreadId) {
            if (seen.has(current.parentThreadId)) break
            seen.add(current.parentThreadId)
            if (current.parentThreadId === ancestorId) { out.push(thread); break }
            current = threads.get(current.parentThreadId)
            if (current === undefined) break
          }
        }
        return out
      }
      let data = [...threads.values()]
      if (params.ancestorThreadId !== undefined) data = descendantsOf(params.ancestorThreadId)
      else if (params.parentThreadId !== undefined) data = data.filter(thread => thread.parentThreadId === params.parentThreadId)
      if (Array.isArray(params.sourceKinds) && params.sourceKinds.length > 0) data = data.filter(thread => params.sourceKinds.includes(sourceOf(thread)))
      if (params.archived === true) data = data.filter(thread => thread.archived === true)
      else if (params.archived === false) data = data.filter(thread => thread.archived !== true)
      reply(id, { data, nextCursor: null })
      return
    }
    case 'thread/start':
    case 'thread/resume': {
      const thread = threads.get(params.threadId) ?? { id: params.threadId ?? `fake-${randomUUID().slice(0, 8)}`, createdAt: now(), preview: '', status: { type: 'idle' }, source: 'cli', historyMode: 'native', items: [] }
      Object.assign(thread, { cwd: params.cwd ?? thread.cwd, model: params.model ?? thread.model ?? 'fake-codex', updatedAt: now() })
      threads.set(thread.id, thread)
      loaded.add(thread.id)
      reply(id, { thread })
      if (method === 'thread/resume' && thread.liveTurn && !subscribed.has(thread.id)) {
        subscribed.add(thread.id)
        const live = thread.liveTurn
        notify('item/started', { threadId: thread.id, turnId: live.id, item: { ...live.item }, startedAtMs: live.item.startedAtMs })
        setTimeout(() => {
          if (thread.liveTurn !== live) return
          notify('item/commandExecution/outputDelta', { threadId: thread.id, turnId: live.id, itemId: live.item.id, delta: live.output })
        }, 40)
      }
      return
    }
    case 'turn/start': {
      const thread = threads.get(params.threadId)
      const text = textOf(params.input)
      if (text === 'REASONING') {
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        const itemId = `rs-${randomUUID().slice(0, 8)}`
        const startedAtMs = Date.now()
        const reasoning = { type: 'reasoning', id: itemId, summary: [], content: [], startedAtMs }
        thread.items.push({ type: 'userMessage', id: `${itemId}-u`, content: params.input }, reasoning)
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress' } })
          notify('item/started', { threadId: thread.id, turnId, item: { type: 'reasoning', id: itemId, summary: [], content: [] }, startedAtMs })
          notify('item/reasoning/summaryTextDelta', { threadId: thread.id, turnId, itemId, summaryIndex: 0, delta: '**Inspecting** ' })
          notify('item/reasoning/summaryTextDelta', { threadId: thread.id, turnId, itemId, summaryIndex: 0, delta: 'the build' })
        }, 20)
        setTimeout(() => {
          notify('item/completed', { threadId: thread.id, turnId, item: reasoning, completedAtMs: Date.now() })
          notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
        }, 80)
        return
      }
      if (text === 'PAGED') {
        const suffix = randomUUID().slice(0, 6)
        const base = now()
        thread.turns = Array.from({ length: 15 }, (_, index) => ({
          id: `paged-${suffix}-${index}`,
          status: 'completed',
          startedAt: base + index,
          completedAt: base + index,
          items: [
            { type: 'userMessage', id: `paged-${suffix}-u-${index}`, content: [{ type: 'text', text: `question ${index}` }] },
            { type: 'agentMessage', id: `paged-${suffix}-a-${index}`, text: `answer ${index}` },
          ],
        }))
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress' } })
          notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
        }, 20)
        return
      }
      if (text === 'APPEND_TURN' && Array.isArray(thread.turns)) {
        const suffix = randomUUID().slice(0, 6)
        const stamp = now()
        thread.turns.push({
          id: `appended-${suffix}`,
          status: 'completed',
          startedAt: stamp,
          completedAt: stamp,
          items: [
            { type: 'userMessage', id: `appended-${suffix}-u`, content: params.input },
            { type: 'agentMessage', id: `appended-${suffix}-a`, text: 'appended answer' },
          ],
        })
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress' } })
          notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
        }, 20)
        return
      }
      if (text === 'AUDIO_MEDIA') {
        const suffix = randomUUID().slice(0, 6)
        const stamp = now()
        const wav = Buffer.alloc(120)
        wav.write('RIFF', 0)
        wav.writeUInt32LE(112, 4)
        wav.write('WAVE', 8)
        wav.write('data', 36)
        wav.writeUInt32LE(76, 40)
        for (let i = 44; i < wav.length; i += 1) wav[i] = i
        const b64 = wav.toString('base64')
        const truncated = `${b64.slice(0, 64)}\n... command output truncated for persistence ...\n${b64.slice(-64)}`
        const dir = join(codexHome, 'sessions', '2025', '01')
        const file = join(dir, `rollout-2025-01-01T00-00-00-${thread.id}.jsonl`)
        mkdirSync(dir, { recursive: true })
        writeFileSync(file, `${JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', id: `ctco-${suffix}`, output: [{ type: 'input_audio', audio_url: `data:audio/wav;base64,${b64}` }] } })}\n`)
        thread.path = file
        thread.turns = [{
          id: `audio-${suffix}`,
          status: 'completed',
          startedAt: stamp,
          completedAt: stamp,
          items: [
            { type: 'userMessage', id: `audio-u-${suffix}`, content: params.input },
            { type: 'commandExecution', id: `audio-cmd-${suffix}`, command: 'ffmpeg -i in.wav out.wav && openssl base64 -A -in out.wav', cwd: thread.cwd, status: 'completed', aggregatedOutput: truncated, exitCode: 0, durationMs: 10, startedAtMs: Date.now(), completedAtMs: Date.now() },
          ],
        }]
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress' } })
          notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
        }, 20)
        return
      }
      if (text === 'OLD_TASK') {
        const stamp = now()
        const startedAtMs = Date.now() - 1000
        thread.turns = [
          {
            id: 'old-turn-0',
            status: 'completed',
            startedAt: stamp,
            completedAt: stamp,
            items: [{ type: 'commandExecution', id: 'old-shell', command: 'sleep 99', source: 'unifiedExecStartup', status: 'inProgress', startedAtMs }],
          },
          {
            id: 'old-turn-1',
            status: 'completed',
            startedAt: stamp + 1,
            completedAt: stamp + 1,
            items: [{ type: 'agentMessage', id: 'old-a1', text: 'first' }],
          },
          {
            id: 'old-turn-2',
            status: 'completed',
            startedAt: stamp + 2,
            completedAt: stamp + 2,
            items: [{ type: 'agentMessage', id: 'old-a2', text: 'second' }],
          },
        ]
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress' } })
          notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
        }, 20)
        return
      }
      if (text === 'SETTLE_OLD_TASK') {
        const shell = thread.turns?.find(turn => turn.id === 'old-turn-0')?.items?.find(item => item.id === 'old-shell')
        if (shell !== undefined) {
          shell.status = 'completed'
          shell.completedAtMs = Date.now()
        }
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress' } })
          notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
        }, 20)
        return
      }
      if (text === 'TASKS') {
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        const agent = { type: 'collabAgentToolCall', id: 'ca1', tool: 'Explore', prompt: 'count files', status: 'inProgress' }
        const shell = { type: 'commandExecution', id: 'ce1', command: 'sleep 30', source: 'unifiedExecStartup', status: 'inProgress', processId: 'p1' }
        thread.items.push({ type: 'userMessage', id: 'u1', content: params.input }, agent, shell)
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId } })
          notify('item/started', { threadId: thread.id, item: agent })
          notify('item/started', { threadId: thread.id, item: shell })
        }, 20)
        setTimeout(() => {
          agent.status = 'completed'
          shell.status = 'completed'
          shell.durationMs = 300
          notify('item/completed', { threadId: thread.id, item: agent })
          notify('item/completed', { threadId: thread.id, item: shell })
          notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
        }, 400)
        return
      }
      if (text === 'SUBAGENT') {
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        const childId = `child-${randomUUID().slice(0, 6)}`
        const nestedId = `nested-${randomUUID().slice(0, 6)}`
        const child = {
          id: childId, parentThreadId: thread.id, createdAt: now(), updatedAt: now(), preview: 'inspect repo',
          status: { type: 'active' }, source: 'subAgent', historyMode: 'native', model: 'fake-codex', cwd: thread.cwd,
          canAcceptDirectInput: null,
          items: [{ type: 'userMessage', id: 'sub-u1', content: [{ type: 'text', text: 'inspect repo' }] }, { type: 'agentMessage', id: 'sub-a1', text: 'child done' }],
        }
        const nested = {
          id: nestedId, parentThreadId: childId, createdAt: now() + 1, updatedAt: now() + 1, preview: 'nested task',
          status: { type: 'idle' }, source: 'subAgent', historyMode: 'native', model: 'fake-codex', cwd: thread.cwd,
          agentNickname: 'scout', agentRole: 'Explore', canAcceptDirectInput: false,
          items: [{ type: 'userMessage', id: 'nest-u1', content: [{ type: 'text', text: 'nested task' }] }, { type: 'agentMessage', id: 'nest-a1', text: 'nested done' }],
        }
        threads.set(childId, child)
        threads.set(nestedId, nested)
        const agent = { type: 'collabAgentToolCall', id: 'ca-sub', tool: 'spawn_agent', prompt: 'inspect repo', receiverThreadIds: [childId], agentsStates: { [childId]: { status: 'inProgress' } }, status: 'inProgress' }
        const user = { type: 'userMessage', id: 'u-sub', content: params.input }
        thread.items.push(user, agent)
        thread.updatedAt = now()
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress' } })
          notify('item/started', { threadId: thread.id, item: agent })
        }, 20)
        setTimeout(() => {
          agent.status = 'completed'
          agent.agentsStates = { [childId]: { status: 'completed' } }
          agent.completedAtMs = Date.now()
          child.status = { type: 'idle' }
          child.updatedAt = now()
          const activity = { type: 'subAgentActivity', id: 'sa-sub', kind: 'completed', agentPath: 'spawn_agent', agentThreadId: childId, model: 'fake-codex', completedAtMs: Date.now() }
          thread.items.push(activity)
          notify('item/completed', { threadId: thread.id, item: agent })
          notify('item/completed', { threadId: thread.id, item: activity })
          notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
        }, 300)
        return
      }
      if (text === 'SUBAGENT_LIVE') {
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        const childId = `live-child-${randomUUID().slice(0, 6)}`
        const liveTurnId = `live-turn-${randomUUID().slice(0, 6)}`
        const startedAtMs = Date.now()
        const live = {
          id: liveTurnId,
          status: 'inProgress',
          startedAt: now(),
          startedAtMs,
          output: 'running\n',
          durationMs: 2000,
          item: { type: 'commandExecution', id: 'live-ce1', command: 'sleep 20', cwd: thread.cwd, source: 'unifiedExecStartup', status: 'inProgress', processId: 'live-proc', startedAtMs },
        }
        const child = {
          id: childId, parentThreadId: thread.id, createdAt: now(), updatedAt: now(), preview: 'live subagent',
          status: { type: 'active' }, source: 'subAgent', historyMode: 'native', model: 'fake-codex', cwd: thread.cwd,
          canAcceptDirectInput: false,
          items: [],
          liveTurn: live,
        }
        threads.set(childId, child)
        const agent = { type: 'collabAgentToolCall', id: 'ca-live', tool: 'spawn_agent', prompt: 'live subagent', receiverThreadIds: [childId], agentsStates: { [childId]: { status: 'inProgress' } }, status: 'inProgress', startedAtMs }
        thread.items.push({ type: 'userMessage', id: `${turnId}-u`, content: params.input }, agent)
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress' } })
          notify('item/started', { threadId: thread.id, item: agent })
        }, 20)
        setTimeout(() => {
          agent.status = 'completed'
          agent.completedAtMs = Date.now()
          notify('item/completed', { threadId: thread.id, item: agent })
          notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed', completedAt: now() } })
        }, 80)
        setTimeout(() => {
          const current = child.liveTurn
          if (current === undefined) return
          const completedAtMs = Date.now()
          const completedItem = { ...current.item, status: 'completed', aggregatedOutput: `${current.output}done\n`, exitCode: 0, durationMs: current.durationMs, completedAtMs }
          child.items.push({ type: 'userMessage', id: 'live-u1', content: [{ type: 'text', text: 'live subagent' }] }, completedItem)
          child.turns = [{ id: current.id, status: 'completed', startedAt: current.startedAt, completedAt: now(), durationMs: current.durationMs, items: child.items }]
          child.liveTurn = undefined
          child.status = { type: 'idle' }
          child.updatedAt = now()
          if (subscribed.has(childId)) {
            notify('item/completed', { threadId: childId, turnId: current.id, item: completedItem, completedAtMs })
            notify('thread/status/changed', { threadId: childId, status: { type: 'idle' } })
            notify('turn/completed', { threadId: childId, turn: { id: current.id, status: 'completed', startedAt: current.startedAt, completedAt: now(), durationMs: current.durationMs } })
          }
        }, 2000)
        return
      }
      if (text === 'HANG') {
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        const item = { type: 'commandExecution', id: 'hang1', command: 'sleep 999', source: 'unifiedExecStartup', status: 'inProgress', processId: 'ph' }
        thread.items.push({ type: 'userMessage', id: 'uh', content: params.input }, item)
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId } })
          notify('item/started', { threadId: thread.id, item })
        }, 20)
        return
      }
      if (text === 'WRITE') {
        const turnId = `turn-${randomUUID().slice(0, 8)}`
        const itemId = 'file-1'
        const path = join(thread.cwd ?? '/tmp', 'written.ts')
        const firstChanges = [{ path, kind: { type: 'update', move_path: null }, diff: `@@ -1 +1 @@\n+${'x'.repeat(2048)}` }]
        const secondChanges = [{ path, kind: { type: 'update', move_path: null }, diff: `@@ -1 +1 @@\n+${'x'.repeat(2048)}\n+${'y'.repeat(2048)}` }]
        const item = { type: 'fileChange', id: itemId, status: 'inProgress', changes: [] }
        thread.items.push({ type: 'userMessage', id: 'u-write', content: params.input }, item)
        reply(id, { turn: { id: turnId, status: 'inProgress' } })
        setTimeout(() => {
          notify('turn/started', { threadId: thread.id, turn: { id: turnId, status: 'inProgress' } })
          notify('item/started', { threadId: thread.id, turnId, item })
        }, 20)
        setTimeout(() => {
          notify('item/fileChange/patchUpdated', { threadId: thread.id, turnId, itemId, changes: firstChanges })
        }, 70)
        setTimeout(() => {
          notify('item/fileChange/patchUpdated', { threadId: thread.id, turnId, itemId, changes: secondChanges })
        }, 120)
        setTimeout(() => {
          const completed = { type: 'fileChange', id: itemId, status: 'completed', changes: secondChanges }
          thread.items.push({ type: 'agentMessage', id: 'a-write', text: 'WRITE_OK' })
          notify('item/completed', { threadId: thread.id, turnId, item: completed })
          notify('item/started', { threadId: thread.id, turnId, item: { type: 'agentMessage', id: 'a-write', text: '' } })
          notify('item/completed', { threadId: thread.id, turnId, item: { type: 'agentMessage', id: 'a-write', text: 'WRITE_OK' } })
          notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
        }, 180)
        return
      }
      const answer = `echo:${text}`
      const turnId = `turn-${randomUUID().slice(0, 8)}`
      const itemId = `msg-${randomUUID().slice(0, 8)}`
      thread.items.push({ type: 'userMessage', id: `${itemId}-u`, content: params.input }, { type: 'agentMessage', id: itemId, text: answer })
      thread.preview = thread.preview || text
      thread.updatedAt = now()
      reply(id, { turn: { id: turnId, status: 'inProgress' } })
      setTimeout(() => {
        notify('turn/started', { threadId: thread.id, turn: { id: turnId } })
        notify('item/started', { threadId: thread.id, item: { type: 'agentMessage', id: itemId, text: '' } })
        notify('item/agentMessage/delta', { threadId: thread.id, itemId, delta: answer })
        notify('item/completed', { threadId: thread.id, item: { type: 'agentMessage', id: itemId, text: answer } })
        notify('thread/tokenUsage/updated', { threadId: thread.id, tokenUsage: { total: { inputTokens: 20, cachedInputTokens: 5, outputTokens: 7, cacheWriteInputTokens: 0 }, last: { inputTokens: 20, outputTokens: 7, totalTokens: 27 }, modelContextWindow: 128_000 } })
        notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed' } })
      }, 20)
      return
    }
    case 'review/start':
      reply(id, { reviewThreadId: params.threadId, turn: { id: 't-review', status: 'inProgress' } })
      setTimeout(() => {
        notify('turn/started', { threadId: params.threadId, turn: { id: 't-review', status: 'inProgress' } })
        notify('item/completed', { threadId: params.threadId, item: { type: 'agentMessage', id: 'r1', text: 'REVIEW_OK' } })
        notify('turn/completed', { threadId: params.threadId, turn: { id: 't-review', status: 'completed' } })
      }, 50)
      return
    case 'thread/fork': {
      const thread = { id: `fork-${randomUUID().slice(0, 8)}`, createdAt: now(), preview: '', status: { type: 'idle' }, source: 'cli', historyMode: 'native', items: [], cwd: threads.get(params.threadId)?.cwd ?? '/tmp', model: 'fake-codex' }
      threads.set(thread.id, thread)
      reply(id, { thread, cwd: thread.cwd, model: thread.model })
      return
    }
    case 'thread/archive': {
      const thread = threads.get(params.threadId)
      if (thread !== undefined) thread.archived = true
      reply(id, {})
      return
    }
    case 'thread/unarchive': {
      const thread = threads.get(params.threadId)
      if (thread !== undefined) thread.archived = false
      reply(id, {})
      return
    }
    case 'thread/delete': {
      threads.delete(params.threadId)
      loaded.delete(params.threadId)
      reply(id, {})
      return
    }
    case 'thread/name/set': {
      const thread = threads.get(params.threadId)
      if (thread === undefined) {
        out({ id, error: { code: -32602, message: 'thread not found' } })
        return
      }
      thread.name = params.name
      thread.updatedAt = now()
      reply(id, {})
      notify('thread/name/updated', { threadId: thread.id, threadName: params.name })
      return
    }
    case 'skills/list':
      reply(id, { data: [{ cwd: params.cwds?.[0] ?? '/tmp', errors: [], skills: [{ name: 'commit', description: 'Write commit messages', enabled: true, path: '/skills/commit', scope: 'user' }] }] })
      return
    case 'app/list':
      reply(id, { data: [{ id: 'app1', name: 'App One', description: 'First app' }], nextCursor: null })
      return
    case 'plugin/list':
      reply(id, { marketplaces: [{ name: 'local', plugins: [{ id: 'p1', name: 'plugin-one', installed: true, interface: { displayName: 'Plugin One', shortDescription: 'Does things' } }] }] })
      return
    case 'config/read': {
      const layers = []
      if (params.includeLayers === true && typeof params.cwd === 'string') {
        layers.push({ name: { type: 'project' }, config: { mcp_servers: parseProjectConfig(params.cwd) }, disabledReason: isTrusted(params.cwd) ? null : 'untrusted' })
      }
      const projects = {}
      for (const [cwd, trusted] of projectTrust) if (trusted) projects[cwd] = { trust_level: 'trusted' }
      reply(id, {
        config: { model: 'fake-codex', approval_policy: 'on-request', sandbox_mode: 'workspace-write', model_reasoning_effort: 'high', projects },
        origins: {},
        ...(params.includeLayers === true ? { layers } : {}),
      })
      return
    }
    case 'config/value/write': {
      const parts = splitKeyPath(params.keyPath ?? '')
      if (parts.length === 3 && parts[0] === 'projects' && parts[2] === 'trust_level') {
        const trusted = params.value === 'trusted'
        projectTrust.set(parts[1], trusted)
      } else if (parts.length === 4 && parts[0] === 'hooks' && parts[1] === 'state' && parts[3] === 'trusted_hash') {
        hookTrust.set(parts[2], typeof params.value === 'string' ? params.value : null)
      } else {
        out({ id, error: { code: -32602, message: `unsupported key path ${params.keyPath}` } })
        return
      }
      persistCodexConfig()
      reply(id, { status: 'ok' })
      return
    }
    case 'hooks/list':
      reply(id, {
        data: (Array.isArray(params.cwds) ? params.cwds : []).map(cwd => ({ cwd, hooks: hooksFor(cwd), warnings: [], errors: [] })),
      })
      return
    case 'account/usage/read':
      reply(id, { summary: { lifetimeTokens: 1234 }, threadUsage: { threadId: params.threadId, estimatedUsageCreditsMicros: 5, groups: [] } })
      return
    case 'account/logout':
      reply(id, {})
      return
    case 'thread/goal/get':
      reply(id, { goal })
      return
    case 'thread/goal/clear':
      goal = null
      reply(id, { cleared: true })
      return
    case 'thread/goal/set':
      goal = { threadId: params.threadId, objective: params.objective, status: 'active', tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 }
      reply(id, { goal })
      setTimeout(() => {
        notify('turn/started', { threadId: params.threadId, turn: { id: 't-goal', status: 'inProgress' } })
        notify('item/completed', { threadId: params.threadId, item: { type: 'agentMessage', id: 'g1', text: 'GOAL_OK' } })
        notify('turn/completed', { threadId: params.threadId, turn: { id: 't-goal', status: 'completed' } })
      }, 50)
      return
    case 'thread/compact/start': {
      const item = { type: 'contextCompaction', id: 'c1' }
      threads.get(params.threadId)?.items.push(item)
      reply(id, {})
      setTimeout(() => {
        notify('turn/started', { threadId: params.threadId, turn: { id: 't-compact', status: 'inProgress' } })
        notify('item/started', { threadId: params.threadId, item })
      }, 20)
      setTimeout(() => {
        notify('item/completed', { threadId: params.threadId, item })
        notify('turn/completed', { threadId: params.threadId, turn: { id: 't-compact', status: 'completed' } })
      }, 60)
      return
    }
    case 'turn/interrupt':
      reply(id, {})
      notify('turn/completed', { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted' } })
      return
    case 'thread/unsubscribe':
      loaded.delete(params.threadId)
      reply(id, {})
      return
    case 'thread/read': {
      const thread = threads.get(params.threadId)
      if (thread === undefined) {
        out({ id, error: { code: -32600, message: `thread not loaded: ${params.threadId}` } })
        return
      }
      reply(id, { thread })
      return
    }
    case 'thread/turns/list': {
      const thread = threads.get(params.threadId)
      if (thread === undefined) {
        out({ id, error: { code: -32600, message: `thread not loaded: ${params.threadId}` } })
        return
      }
      let rows
      if (thread?.liveTurn) {
        const live = thread.liveTurn
        rows = [{ id: live.id, status: live.status, startedAt: live.startedAt, items: [] }]
      } else if (Array.isArray(thread?.turns)) {
        rows = thread.turns
      } else {
        rows = [{ id: `turn:${thread?.id ?? params.threadId}`, items: thread?.items ?? [] }]
      }
      const page = pageOf(rows, params, 'desc')
      reply(id, { data: page.data, nextCursor: page.nextCursor })
      return
    }
    case 'thread/items/list': {
      const thread = threads.get(params.threadId)
      if (thread === undefined) {
        out({ id, error: { code: -32600, message: `thread not loaded: ${params.threadId}` } })
        return
      }
      let rows
      if (thread?.liveTurn) {
        const live = thread.liveTurn
        rows = [{ id: live.id, items: live.item === undefined ? [] : [live.item] }]
      } else if (Array.isArray(thread?.turns)) {
        rows = thread.turns
      } else {
        rows = [{ id: `turn:${thread?.id ?? params.threadId}`, items: thread?.items ?? [] }]
      }
      if (params.turnId !== undefined && params.turnId !== null) rows = rows.filter(turn => turn.id === params.turnId)
      const entries = rows.flatMap(turn => (turn.items ?? []).map(item => ({
        turnId: turn.id,
        item,
        ...(item.startedAtMs === undefined ? {} : { startedAtMs: item.startedAtMs }),
        ...(item.completedAtMs === undefined ? {} : { completedAtMs: item.completedAtMs }),
      })))
      const page = pageOf(entries, params, 'asc', entry => `${entry.turnId}:${entry.item?.id ?? ''}`)
      reply(id, { data: page.data, nextCursor: page.nextCursor })
      return
    }
    case 'mcpServerStatus/list': {
      if (typeof params.threadId === 'string' && !loaded.has(params.threadId)) {
        out({ id, error: { code: -32600, message: `thread not found: ${params.threadId}` } })
        return
      }
      const data = [
        { name: 'alpha', runtimeStatus: 'connected', tools: { read_file: { name: 'read_file', annotations: { readOnlyHint: true } }, write_file: { name: 'write_file', annotations: { readOnlyHint: false } } } },
        { name: 'beta', runtimeStatus: 'authenticationRequired', tools: {} },
        { name: 'gamma', runtimeStatus: 'disabled', tools: {} },
      ]
      for (const [cwd, trusted] of projectTrust) {
        if (!trusted) continue
        for (const [name, cfg] of Object.entries(parseProjectConfig(cwd))) {
          if (data.some(server => server.name === name)) continue
          data.push({ name, runtimeStatus: cfg.enabled === false ? 'disabled' : 'connected', tools: {} })
        }
      }
      reply(id, { data, nextCursor: null })
      return
    }
    default:
      if (id !== undefined) out({ id, error: { code: -32601, message: `unknown method ${method}` } })
  }
})
rl.on('close', bye)
