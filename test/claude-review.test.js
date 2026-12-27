import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClaudeProvider } from '../src/providers/claude.js'
import { waitForChildrenExit } from './process-exit.mjs'

const fixture = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
chmodSync(fixture, 0o755)
const windows = process.platform === 'win32'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-claude-review-'))
  const home = join(dir, 'home')
  const cwd = join(dir, 'work')
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const command = windows ? join(dir, 'fake-claude.cmd') : fixture
  if (windows) writeFileSync(command, `@"${process.execPath}" "${fixture}" %*\r\n`)
  const log = join(dir, 'spawns.log')
  writeFileSync(log, '')
  const saved = { config: process.env.CLAUDE_CONFIG_DIR, log: process.env.FAKE_SPAWN_LOG }
  process.env.CLAUDE_CONFIG_DIR = home
  process.env.FAKE_SPAWN_LOG = log
  const provider = createClaudeProvider({ command, home })
  const writeJson = (path, value) => {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, JSON.stringify(value, null, 2))
  }
  return {
    dir, home, cwd, provider, writeJson,
    async cleanup() {
      provider.dispose()
      if (saved.config === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.config
      if (saved.log === undefined) delete process.env.FAKE_SPAWN_LOG; else process.env.FAKE_SPAWN_LOG = saved.log
      await waitForChildrenExit(log)
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}

test('claude auditStatus lists pending project MCP servers and all hook sources', async () => {
  const s = setup()
  try {
    s.writeJson(join(s.cwd, '.mcp.json'), { mcpServers: { demo: { type: 'stdio', command: 'echo', args: ['demo'] } } })
    s.writeJson(join(s.cwd, '.claude', 'settings.json'), { hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo project' }] }] } })
    s.writeJson(join(s.cwd, '.claude', 'settings.local.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo local' }] }] } })
    s.writeJson(join(s.home, 'settings.json'), { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo user' }] }] } })

    const status = await s.provider.auditStatus('review-session', s.cwd)
    assert.equal(status.trusted, false)
    assert.equal(status.hookPolicy.disabledByPolicy, false)

    const alpha = status.mcpServers.find(server => server.name === 'alpha')
    assert.equal(alpha.source, 'user')
    const demo = status.mcpServers.find(server => server.name === 'demo')
    assert.equal(demo.project, true)
    assert.equal(demo.source, 'project')
    assert.equal(demo.approval, 'pending')
    assert.equal(demo.status, 'pending')

    assert.deepEqual(status.hooks.map(hook => [hook.event, hook.source, hook.displayText]), [
      ['PostToolUse', 'project', 'echo project'],
      ['Stop', 'local', 'echo local'],
      ['PreToolUse', 'user', 'echo user'],
    ])
  } finally {
    await s.cleanup()
  }
})

test('auditTrust records workspace trust and auditMcp toggles local project approval', async () => {
  const s = setup()
  try {
    s.writeJson(join(s.cwd, '.mcp.json'), { mcpServers: { demo: { type: 'stdio', command: 'echo' } } })
    s.writeJson(join(s.home, '.claude.json'), { mcpServers: { alpha: { type: 'stdio', command: 'echo' } } })
    s.writeJson(join(s.cwd, '.claude', 'settings.local.json'), { theme: 'dark' })

    assert.deepEqual(await s.provider.auditTrust('review-session', s.cwd), { trusted: true })
    const config = JSON.parse(readFileSync(join(s.home, '.claude.json'), 'utf8'))
    assert.equal(config.projects[realpathSync(s.cwd)].hasTrustDialogAccepted, true)

    const trusted = await s.provider.auditStatus('review-session', s.cwd)
    assert.equal(trusted.trusted, true)
    const approved = trusted.mcpServers.find(server => server.name === 'demo')
    assert.equal(approved.approval, 'approved')
    assert.equal(approved.source, 'project')

    assert.deepEqual(await s.provider.auditMcp('review-session', s.cwd, 'demo', false), { name: 'demo', approved: false })
    const localPath = join(s.cwd, '.claude', 'settings.local.json')
    const rejectedSettings = JSON.parse(readFileSync(localPath, 'utf8'))
    assert.equal(rejectedSettings.theme, 'dark')
    assert.deepEqual(rejectedSettings.disabledMcpjsonServers, ['demo'])
    assert.equal(existsSync(join(s.cwd, '.claude', 'settings.local.json')), true)
    const rejected = await s.provider.auditStatus('review-session', s.cwd)
    const rejectedDemo = rejected.mcpServers.find(server => server.name === 'demo')
    assert.equal(rejectedDemo.approval, 'rejected')
    assert.equal(rejectedDemo.status, 'disabled')
    assert.equal(rejectedDemo.blockedBy, undefined)

    assert.deepEqual(await s.provider.auditMcp('review-session', s.cwd, 'demo', true), { name: 'demo', approved: true })
    const approvedSettings = JSON.parse(readFileSync(localPath, 'utf8'))
    assert.deepEqual(approvedSettings.enabledMcpjsonServers, ['demo'])
    assert.equal(approvedSettings.disabledMcpjsonServers, undefined)
    const restored = await s.provider.auditStatus('review-session', s.cwd)
    assert.equal(restored.mcpServers.find(server => server.name === 'demo').approval, 'approved')
  } finally {
    await s.cleanup()
  }
})

test('a user or project disabled project MCP server cannot be approved locally', async () => {
  const s = setup()
  try {
    s.writeJson(join(s.cwd, '.mcp.json'), { mcpServers: { demo: { type: 'stdio', command: 'echo' } } })
    s.writeJson(join(s.home, 'settings.json'), { disabledMcpjsonServers: ['demo'] })
    s.writeJson(join(s.home, '.claude.json'), { mcpServers: { alpha: { type: 'stdio', command: 'echo' } }, projects: { [realpathSync(s.cwd)]: { hasTrustDialogAccepted: true } } })

    const status = await s.provider.auditStatus('review-session', s.cwd)
    const demo = status.mcpServers.find(server => server.name === 'demo')
    assert.equal(demo.approval, 'rejected')
    assert.equal(demo.status, 'disabled')
    assert.equal(demo.blockedBy, 'user')
  } finally {
    await s.cleanup()
  }
})
