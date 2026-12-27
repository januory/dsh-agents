import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCodexProvider } from '../src/providers/codex.js'
import { waitForChildrenExit } from './process-exit.mjs'

const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))
chmodSync(fixture, 0o755)
const windows = process.platform === 'win32'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-codex-review-'))
  const home = join(dir, 'codex')
  const cwd = join(dir, 'work')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(cwd, '.codex'), { recursive: true })
  const command = windows ? join(dir, 'fake-codex.cmd') : fixture
  if (windows) writeFileSync(command, `@"${process.execPath}" "${fixture}" %*\r\n`)
  const log = join(dir, 'requests.log')
  writeFileSync(log, '')
  const saved = process.env.FAKE_CODEX_LOG
  process.env.FAKE_CODEX_LOG = log
  const provider = createCodexProvider({ command, home })
  return {
    dir, home, cwd, provider,
    requests: () => readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)),
    async cleanup() {
      provider.dispose()
      if (saved === undefined) delete process.env.FAKE_CODEX_LOG; else process.env.FAKE_CODEX_LOG = saved
      await waitForChildrenExit(log)
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}

function writeProjectFiles(s) {
  writeFileSync(join(s.cwd, '.codex', 'config.toml'), [
    '[mcp_servers.demo]',
    'command = "echo"',
    '',
    '[mcp_servers.off]',
    'command = "echo"',
    'enabled = false',
    '',
  ].join('\n'))
  writeFileSync(join(s.cwd, '.codex', 'hooks.json'), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo project' }] }] },
  }))
  writeFileSync(join(s.home, 'hooks.json'), JSON.stringify({
    hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'echo user' }] }] },
  }))
}

test('codex auditStatus previews untrusted project MCP servers and hooks', async () => {
  const s = setup()
  try {
    writeProjectFiles(s)
    const status = await s.provider.auditStatus('th1', s.cwd)
    assert.equal(status.trusted, false)
    assert.equal(status.hookPolicy, null)

    const demo = status.mcpServers.find(server => server.name === 'demo')
    assert.equal(demo.source, 'project')
    assert.equal(demo.project, true)
    assert.equal(demo.approval, 'pending')
    assert.equal(demo.status, 'pending')
    const off = status.mcpServers.find(server => server.name === 'off')
    assert.equal(off.approval, 'pending')

    const user = status.hooks.find(hook => hook.source === 'user')
    assert.equal(user.event, 'postToolUse')
    assert.equal(user.trustStatus, 'untrusted')
    assert.equal(user.command, 'echo user')
    const project = status.hooks.find(hook => hook.source === 'project')
    assert.equal(project.event, 'preToolUse')
    assert.equal(project.trustStatus, 'pending')
    assert.equal(project.projectPreview, true)
    assert.equal(project.command, 'echo project')
  } finally {
    await s.cleanup()
  }
})

test('auditTrust persists project trust and project MCP/hooks become reviewable', async () => {
  const s = setup()
  try {
    writeProjectFiles(s)
    assert.deepEqual(await s.provider.auditTrust('th1', s.cwd), { trusted: true })
    const write = s.requests().find(request => request.method === 'config/value/write')
    assert.equal(write.params.keyPath, `projects.${JSON.stringify(s.cwd)}.trust_level`)
    assert.equal(write.params.value, 'trusted')
    const config = readFileSync(join(s.home, 'config.toml'), 'utf8')
    assert.match(config, /\[projects\..*\]/)
    assert.match(config, /trust_level = "trusted"/)

    const status = await s.provider.auditStatus('th1', s.cwd)
    assert.equal(status.trusted, true)
    const demo = status.mcpServers.find(server => server.name === 'demo')
    assert.equal(demo.approval, 'approved')
    assert.equal(demo.source, 'project')
    const off = status.mcpServers.find(server => server.name === 'off')
    assert.equal(off.approval, 'rejected')
    assert.equal(off.status, 'disabled')
    assert.equal(off.blockedBy, 'project')
    const projectHook = status.hooks.find(hook => hook.source === 'project')
    assert.ok(projectHook.key)
    assert.equal(projectHook.trustStatus, 'untrusted')
    assert.equal(projectHook.projectPreview, undefined)
  } finally {
    await s.cleanup()
  }
})

test('auditHook writes and revokes a hook trusted hash, and detects modified hooks', async () => {
  const s = setup()
  try {
    writeProjectFiles(s)
    await s.provider.auditTrust('th1', s.cwd)
    const before = await s.provider.auditStatus('th1', s.cwd)
    const hook = before.hooks.find(row => row.source === 'project')
    assert.ok(hook.key)
    assert.match(hook.currentHash, /^sha256:/)

    assert.deepEqual(await s.provider.auditHook('th1', s.cwd, hook.key, true), { key: hook.key, trusted: true })
    const write = s.requests().filter(request => request.method === 'config/value/write').at(-1)
    assert.equal(write.params.keyPath, `hooks.state.${JSON.stringify(hook.key)}.trusted_hash`)
    assert.equal(write.params.value, hook.currentHash)
    const trustedConfig = readFileSync(join(s.home, 'config.toml'), 'utf8')
    assert.match(trustedConfig, /\[hooks\.state\.".*"\]/)
    assert.match(trustedConfig, /trusted_hash = "sha256:/)

    const trusted = await s.provider.auditStatus('th1', s.cwd)
    assert.equal(trusted.hooks.find(row => row.key === hook.key).trustStatus, 'trusted')

    writeFileSync(join(s.cwd, '.codex', 'hooks.json'), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo changed' }] }] },
    }))
    const modified = await s.provider.auditStatus('th1', s.cwd)
    assert.equal(modified.hooks.find(row => row.source === 'project').trustStatus, 'modified')

    assert.deepEqual(await s.provider.auditHook('th1', s.cwd, hook.key, false), { key: hook.key, trusted: false })
    const revoke = s.requests().filter(request => request.method === 'config/value/write').at(-1)
    assert.equal(revoke.params.value, null)
    const revoked = await s.provider.auditStatus('th1', s.cwd)
    assert.equal(revoked.hooks.find(row => row.key === hook.key).trustStatus, 'untrusted')
  } finally {
    await s.cleanup()
  }
})

test('auditHook rejects unknown hooks', async () => {
  const s = setup()
  try {
    writeProjectFiles(s)
    await assert.rejects(
      () => s.provider.auditHook('th1', s.cwd, 'missing-key', true),
      /hook not found/,
    )
  } finally {
    await s.cleanup()
  }
})
