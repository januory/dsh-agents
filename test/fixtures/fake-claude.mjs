#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

if (process.argv.includes('--version')) {
  process.stdout.write('0.0.0-fake\n')
  process.exit(0)
}

const home = process.env.CLAUDE_CONFIG_DIR
const cwd = process.cwd()
const realCwd = (() => { try { return realpathSync(cwd) } catch { return cwd } })()
const resume = process.argv.find(a => a.startsWith('--resume='))?.slice('--resume='.length)
const modelAt = process.argv.indexOf('--model')
const model = modelAt === -1 ? 'fake-model' : process.argv[modelAt + 1]
const sessionId = resume ?? `fake-${randomUUID().slice(0, 8)}`
const dir = join(home, 'projects', cwd.replace(/[\\/:.]/g, '-'))
mkdirSync(dir, { recursive: true })
const transcript = join(dir, `${sessionId}.jsonl`)
const log = process.env.FAKE_SPAWN_LOG
if (log) appendFileSync(log, `spawn ${process.pid} ${resume ?? 'new'} ${model}\n`)
const bye = () => { if (log) appendFileSync(log, `exit ${process.pid}\n`); process.exit(0) }
process.on('SIGTERM', bye)
process.on('SIGINT', bye)

const out = frame => process.stdout.write(`${JSON.stringify(frame)}\n`)
const record = r => appendFileSync(transcript, `${JSON.stringify({ sessionId, cwd, version: '0.0.0-fake', timestamp: new Date().toISOString(), ...r })}\n`)
const textOf = content => content.filter(b => b.type === 'text').map(b => b.text).join('\n')
let pendingApproval
let hanging = false

function assistant(content) {
  const uuid = randomUUID()
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }
  record({ type: 'assistant', uuid, message: { role: 'assistant', model, content, usage } })
  out({ type: 'assistant', session_id: sessionId, uuid, message: { role: 'assistant', model, content, usage } })
}
function gatewayAssistant(text, usage) {
  const uuid = randomUUID()
  const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  record({ type: 'assistant', uuid, message: { role: 'assistant', model, content: [{ type: 'text', text }], usage } })
  out({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), event: { type: 'message_start', message: { id: `msg_${uuid}`, role: 'assistant', model, content: [], usage: zero } } })
  out({ type: 'assistant', session_id: sessionId, uuid, message: { role: 'assistant', model, content: [{ type: 'text', text }], usage: zero } })
  out({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage } })
}
function toolResult(id, text) {
  const content = [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }]
  record({ type: 'user', uuid: randomUUID(), message: { role: 'user', content } })
  out({ type: 'user', session_id: sessionId, message: { role: 'user', content } })
}
function result(text, isError = false) {
  out({ type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, result: text, duration_ms: 5, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { [model]: { contextWindow: 200000 } }, session_id: sessionId })
}
function notificationXml({ taskId, toolUseId, status, summary, outputFile, result: text, usage }) {
  return `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<output-file>${outputFile ?? ''}</output-file>\n<status>${status}</status>\n<summary>${summary}</summary>${text === undefined ? '' : `\n<result>${text}</result>`}${usage === undefined ? '' : `\n<usage>\n<subagent_tokens>${usage.total_tokens}</subagent_tokens>\n<tool_uses>${usage.tool_uses}</tool_uses>\n<duration_ms>${usage.duration_ms}</duration_ms>\n</usage>`}\n</task-notification>`
}

const pendingTasks = new Map()
const subagentUsage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }
function sidechainRecord(agentId, r) {
  return { sessionId, cwd, version: '0.0.0-fake', isSidechain: true, agentId, timestamp: new Date().toISOString(), ...r }
}
function writeSubagentFile(agentId, prompt, answer) {
  const subDir = join(dir, sessionId, 'subagents')
  mkdirSync(subDir, { recursive: true })
  const lines = [
    sidechainRecord(agentId, { type: 'user', uuid: randomUUID(), message: { role: 'user', content: prompt } }),
    sidechainRecord(agentId, { type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', model, content: [{ type: 'text', text: answer }], usage: subagentUsage } }),
  ]
  writeFileSync(join(subDir, `agent-${agentId}.jsonl`), lines.map(line => JSON.stringify(line)).join('\n') + '\n')
}
function writeSubagentMeta(agentId, meta) {
  const subDir = join(dir, sessionId, 'subagents')
  mkdirSync(subDir, { recursive: true })
  writeFileSync(join(subDir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'Explore', model, ...meta }))
}

const mcpConfigFile = join(home, '.claude.json')
const mcpLog = process.env.FAKE_MCP_LOG
const mcpSeed = { alpha: { type: 'stdio', command: 'echo', args: ['hi'] }, beta: { type: 'http', url: 'https://beta.example' } }
const mcpTools = { alpha: [{ name: 'read_file', annotations: { readOnly: true } }, { name: 'write_file', annotations: { readOnly: false } }], beta: [] }
const readHomeConfig = () => { try { const v = JSON.parse(readFileSync(mcpConfigFile, 'utf8')); return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {} } catch { return {} } }
const writeHomeConfig = config => writeFileSync(mcpConfigFile, JSON.stringify(config))
let mcpServers = (() => { try { return readHomeConfig().mcpServers ?? mcpSeed } catch { return mcpSeed } })()
const mcpDisabled = new Set()
const mcpReconnected = new Set()
let sessionTrusted = false
let hookPolicy = { disabledByPolicy: false, managedOnly: false, pluginOnly: false, allDisabled: false, policyHookCount: 0 }
const mcpStatusOf = name => mcpDisabled.has(name) ? 'disabled' : mcpReconnected.has(name) ? 'connected' : name === 'beta' ? 'failed' : 'connected'
function persistMcp() {
  const config = readHomeConfig()
  config.mcpServers = mcpServers
  writeHomeConfig(config)
}
const readSettings = path => { try { const v = JSON.parse(readFileSync(path, 'utf8')); return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {} } catch { return {} } }
const settingsPaths = () => [
  ['project', join(cwd, '.claude', 'settings.json'), 'Project settings (.claude/settings.json)'],
  ['local', join(cwd, '.claude', 'settings.local.json'), 'Local settings (.claude/settings.local.json)'],
  ['user', join(home, 'settings.json'), 'User settings (~/.claude/settings.json)'],
]
const projectMcpServers = () => readSettings(join(cwd, '.mcp.json')).mcpServers ?? {}
const disabledProjectMcp = name => settingsPaths().some(([, path]) => {
  const list = readSettings(path).disabledMcpjsonServers
  return Array.isArray(list) && list.includes(name)
})
function mcpRows() {
  const rows = Object.keys(mcpServers).filter(name => !disabledProjectMcp(name)).map(name => ({
    name,
    status: mcpStatusOf(name),
    source: 'user',
    ...(mcpStatusOf(name) === 'failed' ? { error: 'connection refused' } : {}),
    tools: mcpTools[name] ?? [],
  }))
  for (const name of Object.keys(projectMcpServers())) {
    if (name in mcpServers || disabledProjectMcp(name)) continue
    rows.push({
      name,
      status: sessionTrusted ? 'failed' : 'pending',
      source: 'project',
      ...(sessionTrusted ? { error: 'Connection closed' } : {}),
      tools: [],
    })
  }
  return rows
}
function hooksListing() {
  const hooks = []
  const counts = new Map()
  for (const [source, path, sourceLabel] of settingsPaths()) {
    const settings = readSettings(path)
    for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
      if (!Array.isArray(groups)) continue
      for (const group of groups) {
        for (const handler of Array.isArray(group?.hooks) ? group.hooks : []) {
          const command = handler?.command ?? ''
          counts.set(event, (counts.get(event) ?? 0) + 1)
          hooks.push({
            event,
            matcher: group?.matcher ?? '',
            source,
            sourceLabel,
            type: handler?.type ?? 'command',
            displayText: command,
            commandText: command,
            contentLabel: 'Command',
            editable: { matcher: group?.matcher, config: handler },
          })
        }
      }
    }
  }
  return {
    events: [...counts].map(([name, hookCount]) => ({ name, summary: name, supportsMatcher: true, hookCount })),
    hooks,
    eventCatalog: [],
    policy: hookPolicy,
    hasBuiltInGuard: false,
  }
}
persistMcp()

function settleTask(taskId, status) {
  const pending = pendingTasks.get(taskId)
  if (pending === undefined) return
  clearTimeout(pending.timer)
  pendingTasks.delete(taskId)
  const summary = `Background task ${taskId} ${status}`
  record({ type: 'queue-operation', operation: 'enqueue', content: notificationXml({ taskId, toolUseId: pending.toolId, status, summary, outputFile: pending.outputFile }) })
  out({ type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: pending.toolId, status, summary, output_file: pending.outputFile })
}

function background(text) {
  const agent = text === 'AGENT'
  const slow = text === 'SLOW'
  const toolId = agent ? 'toolu_ag' : slow ? 'toolu_slow' : 'toolu_bg'
  const taskId = agent ? 'taskag' : slow ? 'taskslow' : 'taskbg'
  const input = agent ? { description: 'list files', subagent_type: 'Explore', prompt: 'count files', run_in_background: true } : { command: slow ? 'sleep 30' : 'sleep 1; echo BG_DONE', description: slow ? 'slow probe' : 'bg probe', run_in_background: true }
  const outputFile = join(dir, `${taskId}.output`)
  assistant([{ type: 'tool_use', id: toolId, name: agent ? 'Agent' : 'Bash', input }])
  toolResult(toolId, `Background task started with ID: ${taskId}. Output is being written to: ${outputFile}.`)
  if (agent) {
    writeSubagentFile('ag1', 'count files', '3 files')
    writeSubagentMeta('ag1', { description: 'list files', toolUseId: toolId, spawnDepth: 1, finished: false, launchedWithDefaults: true, isBuiltIn: true })
    writeSubagentFile('ag1nested', 'nested check', 'nested ok')
    writeSubagentMeta('ag1nested', { parentAgentId: 'ag1', description: 'nested check', toolUseId: 'toolu_nested_ag', spawnDepth: 2, finished: true })
  }
  result(agent ? 'AGENT_STARTED' : 'STARTED')
  setTimeout(() => out({ type: 'system', subtype: 'task_started', task_id: taskId, tool_use_id: toolId, description: agent ? 'Running …' : input.description, subagent_type: agent ? 'Explore' : undefined, task_type: agent ? 'agent' : 'bash', is_backgrounded: true }), 100)
  setTimeout(() => out({ type: 'system', subtype: 'task_progress', task_id: taskId, tool_use_id: toolId, description: agent ? 'Running …' : input.description, subagent_type: agent ? 'Explore' : undefined, usage: { total_tokens: agent ? 1234 : 0, tool_uses: agent ? 3 : 1, duration_ms: 300 }, last_tool_name: agent ? 'Glob' : 'Bash' }), 250)
  const timer = setTimeout(() => {
    pendingTasks.delete(taskId)
    writeFileSync(outputFile, agent ? '3 files\n' : 'BG_DONE\n')
    if (agent) writeSubagentMeta('ag1', { description: 'list files', toolUseId: toolId, spawnDepth: 1, finished: true, launchedWithDefaults: true, isBuiltIn: true })
    const usage = agent ? { total_tokens: 1500, tool_uses: 4, duration_ms: 900 } : undefined
    const summary = agent ? 'Agent "list files" finished' : `Background command "${input.description}" completed (exit code 0)`
    const frame = { type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: toolId, status: 'completed', summary, output_file: outputFile, ...(agent ? { result: { content: [{ type: 'text', text: '3 files' }] }, usage } : {}) }
    record({ type: 'queue-operation', operation: 'enqueue', content: notificationXml({ taskId, toolUseId: toolId, status: 'completed', summary, outputFile, result: agent ? '3 files' : undefined, usage }) })
    out({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status: 'completed', end_time: Math.floor(Date.now() / 1000) } })
    out(frame)
  }, slow ? 5000 : 500)
  pendingTasks.set(taskId, { timer, toolId, outputFile })
}

function applyRename(name) {
  mkdirSync(join(dir, sessionId), { recursive: true })
  writeFileSync(join(dir, sessionId, 'custom-title.json'), JSON.stringify({ customTitle: name }))
  record({ type: 'custom-title', customTitle: name, uuid: randomUUID() })
  out({ type: 'system', subtype: 'session_title_changed', title: name, session_id: sessionId })
}

const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  let frame
  try { frame = JSON.parse(line) } catch { return }
  if (frame.type === 'control_request') {
    const req = frame.request ?? {}
    if (req.subtype === 'initialize') {
      let recorded = false
      if (req.workspaceTrust?.accepted === true) {
        sessionTrusted = true
        const dir = req.workspaceTrust.directory ?? cwd
        const config = readHomeConfig()
        config.projects = { ...(config.projects ?? {}), [dir]: { ...(config.projects?.[dir] ?? {}), hasTrustDialogAccepted: true } }
        writeHomeConfig(config)
        recorded = true
      }
      out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { models: [{ value: 'default', resolvedModel: 'fake-model', displayName: 'Default' }, { value: 'fake-model', resolvedModel: 'fake-model', displayName: 'Fake' }], commands: [{ name: 'compact', description: 'Free up context by summarizing the conversation', argumentHint: '<instructions>', builtin: true }, { name: 'run', description: 'Long skill description', menuDescription: 'Launch this project’s app', builtin: true }, { name: 'hyperframes:hyperframes', description: 'Plugin skill', aliases: ['hyperframes'] }, { name: 'hindsight-coding-agent', description: 'User skill (user)', source: 'user', descriptionEnding: ' (user)' }], current_permission_mode: 'default', ...(recorded ? { workspace_trust_recorded: true } : {}) } } })
      out({ type: 'system', subtype: 'init', session_id: sessionId, model, cwd, claude_code_version: '0.0.0-fake', permissionMode: 'default' })
    } else if (req.subtype === 'interrupt') {
      hanging = false
      if (req.spare_background_tasks !== true) for (const taskId of [...pendingTasks.keys()]) settleTask(taskId, 'killed')
      result('Interrupted by user', true)
    } else if (req.subtype === 'stop_task') {
      if (!pendingTasks.has(req.task_id)) {
        out({ type: 'control_response', response: { subtype: 'error', request_id: frame.request_id, error: 'unknown task' } })
        return
      }
      settleTask(req.task_id, 'killed')
      out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } })
    } else if (req.subtype === 'mcp_status') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { mcpServers: mcpRows() } } })
    } else if (req.subtype === 'get_hooks_listing') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: hooksListing() } })
    } else if (req.subtype === 'mcp_reconnect') {
      mcpReconnected.add(req.serverName)
      mcpDisabled.delete(req.serverName)
      out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } })
    } else if (req.subtype === 'mcp_toggle') {
      if (req.enabled === true) mcpDisabled.delete(req.serverName); else mcpDisabled.add(req.serverName)
      out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } })
    } else if (req.subtype === 'mcp_set_servers') {
      const next = req.servers ?? {}
      const added = Object.keys(next).filter(name => !(name in mcpServers))
      const removed = Object.keys(mcpServers).filter(name => !(name in next))
      mcpServers = { ...next }
      for (const name of removed) { mcpDisabled.delete(name); mcpReconnected.delete(name) }
      persistMcp()
      if (mcpLog) appendFileSync(mcpLog, `${JSON.stringify({ servers: next, hint: req.hint })}\n`)
      out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { added, removed, errors: [] } } })
    } else if (req.subtype === 'rename_session') {
      if (typeof req.title !== 'string' || req.title.trim() === '') {
        out({ type: 'control_response', response: { subtype: 'error', request_id: frame.request_id, error: 'rename_session: title must be non-empty' } })
        return
      }
      applyRename(req.title)
      out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } })
    } else {
      out({ type: 'control_response', response: { subtype: 'error', request_id: frame.request_id, error: 'unsupported' } })
    }
    return
  }
  if (frame.type === 'control_response') {
    if (pendingApproval !== undefined) {
      const allowed = frame.response?.response?.behavior === 'allow'
      pendingApproval = undefined
      assistant([{ type: 'text', text: allowed ? 'APPROVED' : 'DENIED' }])
      result(allowed ? 'APPROVED' : 'DENIED')
    }
    return
  }
  if (frame.type !== 'user') return
  const content = frame.message?.content ?? []
  const text = textOf(content)
  if (text.startsWith('/rename')) {
    const name = text.slice('/rename'.length).trim() || 'renamed'
    const uuid = randomUUID()
    const stdout = `<local-command-stdout>Session renamed to: ${name}</local-command-stdout>`
    mkdirSync(join(dir, sessionId), { recursive: true })
    record({ type: 'user', uuid: randomUUID(), isMeta: true, message: { role: 'user', content: '<local-command-caveat>run directly in Claude Code</local-command-caveat>' } })
    record({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: `<command-name>/rename</command-name>\n<command-args>${name}</command-args>` } })
    applyRename(name)
    record({ type: 'system', subtype: 'local_command', uuid, content: stdout, commandRun: { command: 'rename', args: name } })
    out({ type: 'assistant', session_id: sessionId, uuid, message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: `Session renamed to: ${name}` }], usage: { input_tokens: 0, output_tokens: 0 } }, local_command_source: stdout, local_command_run: { command: 'rename', args: name } })
    out({ type: 'result', subtype: 'success', is_error: false, result: `Session renamed to: ${name}`, local_command: 'rename', num_turns: 0, duration_ms: 5, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: { [model]: { contextWindow: 200000 } }, session_id: sessionId })
    return
  }
  if (text === 'RESUME_NOTIFICATION') {
    out({ type: 'system', subtype: 'task_notification', task_id: 'orphan', status: 'completed', summary: 'Orphaned background task completed', session_id: sessionId })
    out({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, duration_ms: 0, total_cost_usd: 12.5, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, origin: { kind: 'task-notification' }, session_id: sessionId })
    record({ type: 'user', uuid: randomUUID(), message: { role: 'user', content } })
    out({ type: 'user', session_id: sessionId, message: { role: 'user', content }, isReplay: true })
    setTimeout(() => { assistant([{ type: 'text', text: `echo:${text}` }]); result(`echo:${text}`) }, 100)
    return
  }
  record({ type: 'user', uuid: randomUUID(), message: { role: 'user', content } })
  out({ type: 'user', session_id: sessionId, message: { role: 'user', content }, isReplay: true })
  if (text === 'BG' || text === 'AGENT' || text === 'SLOW') { background(text); return }
  if (text === 'ASK') {
    pendingApproval = 'r1'
    out({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo hi' }, permission_suggestions: [] } })
    return
  }
  if (text === '/compact') {
    const command = '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>'
    record({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: command } })
    out({ type: 'user', session_id: sessionId, message: { role: 'user', content: command } })
    record({ type: 'system', subtype: 'compact_boundary', uuid: randomUUID(), compactMetadata: { trigger: 'manual' } })
    const stdout = '<local-command-stdout>Compacted </local-command-stdout>'
    record({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: stdout } })
    out({ type: 'user', session_id: sessionId, message: { role: 'user', content: stdout } })
    return
  }
  if (text === 'AUTOCOMPACT') {
    assistant([{ type: 'text', text: 'working' }])
    const boundary = randomUUID()
    out({ type: 'system', subtype: 'status', session_id: sessionId, uuid: randomUUID(), status: 'compacting' })
    setTimeout(() => {
      record({ type: 'system', subtype: 'compact_boundary', uuid: boundary, compactMetadata: { trigger: 'auto' } })
      out({ type: 'system', subtype: 'compact_boundary', session_id: sessionId, uuid: boundary, compact_metadata: { trigger: 'auto' } })
      const summary = 'This session is being continued from a previous conversation that ran out of context.\nIt notes the parser skips <local-command-stdout> records.'
      record({ type: 'user', uuid: randomUUID(), isCompactSummary: true, message: { role: 'user', content: summary } })
      out({ type: 'user', session_id: sessionId, isCompactSummary: true, message: { role: 'user', content: [{ type: 'text', text: summary }] } })
      out({ type: 'system', subtype: 'status', session_id: sessionId, uuid: randomUUID(), status: null, compact_result: 'success' })
      setTimeout(() => { assistant([{ type: 'text', text: 'AFTER_COMPACT' }]); result('AFTER_COMPACT') }, 150)
    }, 80)
    return
  }
  if (text === 'WRITE') {
    const toolId = 'toolu_write'
    const path = join(cwd, 'written.txt')
    const content = `${'a'.repeat(2048)}${'b'.repeat(2048)}`
    const input = { file_path: path, content }
    out({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), event: { type: 'message_start', message: { id: 'msg_write', role: 'assistant', model, content: [], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } })
    out({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolId, name: 'Write', input: {} } } })
    out({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: `{\"file_path\":${JSON.stringify(path)},\"content\":\"${'a'.repeat(2048)}` } } })
    setTimeout(() => {
      out({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: `${'b'.repeat(2048)}"}` } } })
      out({ type: 'stream_event', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), event: { type: 'content_block_stop', index: 0 } })
      assistant([{ type: 'tool_use', id: toolId, name: 'Write', input }])
      toolResult(toolId, 'File written')
      result('WRITE_OK')
    }, 80)
    return
  }
  if (text === '/missing-command') {
    out({ type: 'assistant', session_id: sessionId, message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "/missing-command isn't available in this environment." }], usage: { input_tokens: 0, output_tokens: 0 } } })
    out({ type: 'result', subtype: 'success', is_error: false, result: "/missing-command isn't available in this environment.", num_turns: 0, duration_ms: 1, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, session_id: sessionId })
    return
  }
  if (text.startsWith('/goal')) {
    const command = `<command-name>/goal</command-name>\n<command-args>${text.slice(5).trim()}</command-args>`
    record({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: command } })
    out({ type: 'user', session_id: sessionId, message: { role: 'user', content: command } })
    assistant([{ type: 'text', text: 'GOAL_OK' }])
    result('GOAL_OK')
    return
  }
  if (text === 'GATEWAY') {
    const usage = { input_tokens: 40, output_tokens: 30, cache_read_input_tokens: 700, cache_creation_input_tokens: 80 }
    gatewayAssistant('GATEWAY_OK', usage)
    result('GATEWAY_OK')
    return
  }
  if (text === 'HINDSIGHT') {
    const hookId = randomUUID()
    const toolUseID = randomUUID()
    const systemMessage = '\u001b[38;2;0;116;217mHindsight\u001b[0m · goal: recall\n  ↳ memory bank "fake"'
    const additionalContext = '<hindsight_pages>\nprobe memory\n</hindsight_pages>'
    record({ type: 'attachment', uuid: randomUUID(), attachment: { type: 'hook_success', hookName: 'UserPromptSubmit', hookEvent: 'UserPromptSubmit', toolUseID, content: '{}' } })
    record({ type: 'attachment', uuid: randomUUID(), attachment: { type: 'hook_system_message', hookName: 'UserPromptSubmit', hookEvent: 'UserPromptSubmit', toolUseID, content: systemMessage } })
    record({ type: 'attachment', uuid: randomUUID(), attachment: { type: 'hook_additional_context', hookName: 'UserPromptSubmit', hookEvent: 'UserPromptSubmit', toolUseID, content: [additionalContext] } })
    out({ type: 'system', subtype: 'hook_started', hook_id: hookId, hook_name: 'UserPromptSubmit', hook_event: 'UserPromptSubmit', uuid: randomUUID(), session_id: sessionId })
    out({ type: 'system', subtype: 'hook_response', hook_id: hookId, hook_name: 'UserPromptSubmit', hook_event: 'UserPromptSubmit', exit_code: 0, outcome: 'success', stdout: JSON.stringify({ systemMessage, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } }), uuid: randomUUID(), session_id: sessionId })
    assistant([{ type: 'text', text: 'HINDSIGHT_OK' }])
    result('HINDSIGHT_OK')
    return
  }
  if (text === 'HANG') { hanging = true; assistant([{ type: 'text', text: 'working' }]); return }
  if (hanging) return
  assistant([{ type: 'text', text: `echo:${text}` }])
  result(`echo:${text}`)
})
rl.on('close', bye)
