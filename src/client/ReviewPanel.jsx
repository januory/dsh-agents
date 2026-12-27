import { useCallback, useEffect, useState } from 'react'
import { Button, IconRefreshOutlineRegular, StateDot, Tag, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './ReviewPanel.module.css'

const MCP_STATUS = {
  connected: { tone: 'success', state: 'done' },
  failed: { tone: 'danger', state: 'error' },
  'needs-auth': { tone: 'warning', state: 'warning' },
  pending: { tone: 'neutral', state: 'ongoing' },
  disabled: { tone: 'quiet', state: 'idle' },
}

const APPROVAL = {
  approved: { tone: 'success', state: 'done' },
  pending: { tone: 'warning', state: 'warning' },
  rejected: { tone: 'danger', state: 'error' },
}

const HOOK_STATUS = {
  trusted: { tone: 'success', state: 'done' },
  untrusted: { tone: 'warning', state: 'warning' },
  modified: { tone: 'warning', state: 'warning' },
  managed: { tone: 'quiet', state: 'idle' },
  pending: { tone: 'neutral', state: 'idle' },
}

const SOURCES = new Set([
  'projectSettings', 'localSettings', 'userSettings', 'policySettings', 'flagSettings', 'pluginSettings',
  'plugins', 'builtin', 'system', 'user', 'project', 'mdm', 'sessionFlags', 'plugin',
  'cloudRequirements', 'cloudManagedConfig', 'legacyManagedConfigFile', 'legacyManagedConfigMdm', 'unknown',
])

function StatusTag({ meta, label }) {
  return (
    <span className={css.badge}>
      <StateDot state={meta.state} size={8} />
      <Tag tone={meta.tone}>{label}</Tag>
    </span>
  )
}

function sourceName(hook, t) {
  if (SOURCES.has(hook.source)) return t(`review.source.${hook.source}`)
  return hook.sourceLabel || hook.source || ''
}

function policyNotices(policy, t) {
  if (policy === null || policy === undefined) return []
  const keys = []
  if (policy.disabledByPolicy === true) keys.push('disabledByPolicy')
  if (policy.allDisabled === true) keys.push('allDisabled')
  if (policy.managedOnly === true) keys.push('managedOnly')
  if (policy.pluginOnly === true) keys.push('pluginOnly')
  return keys.map(key => t(`review.policy.${key}`))
}

function McpCard({ server, provider, trusted, busy, run, t }) {
  const status = MCP_STATUS[server.status] ?? MCP_STATUS.pending
  const approval = server.approval === undefined ? undefined : (APPROVAL[server.approval] ?? APPROVAL.pending)
  const showStatus = server.approval === undefined || server.approval === 'approved'
  const source = server.source === 'local' || server.source === 'user' || server.source === 'project' ? t(`mcp.group.${server.source}`) : ''
  const canApprove = provider === 'claude' && server.project === true && server.approval === 'rejected' && server.blockedBy === undefined
  const canReject = provider === 'claude' && server.project === true && (server.approval === 'approved' || server.approval === 'pending')
  return (
    <li className={css.card} data-review-mcp={server.name} data-review-approval={server.approval}>
      <div className={css.cardHead}>
        <span className={css.name}>{server.name}</span>
        <span className={css.tags}>
          {approval !== undefined && <StatusTag meta={approval} label={t(`review.approval.${server.approval}`)} />}
          {showStatus && server.status !== undefined && <StatusTag meta={status} label={t(`mcp.status.${server.status}`)} />}
        </span>
      </div>
      {(source !== '' || (server.tools?.length ?? 0) > 0) && (
        <div className={css.meta}>
          {source !== '' && <span>{source}</span>}
          {(server.tools?.length ?? 0) > 0 && <span>{t('mcp.tools', { n: server.tools.length })}</span>}
        </div>
      )}
      {server.blockedBy !== undefined && <p className={css.note}>{t(`review.blockedBy.${server.blockedBy}`)}</p>}
      {server.error !== undefined && <p className={css.cardError}>{server.error}</p>}
      {(canApprove || canReject) && (
        <div className={css.actions}>
          {canApprove && <Button variant="primary" size="sm" disabled={busy} onClick={() => void run('mcp', { name: server.name, approved: true })} data-review-mcp-action="approve">{t('review.approve')}</Button>}
          {canReject && <Button variant="outline" size="sm" className={css.danger} disabled={busy} onClick={() => void run('mcp', { name: server.name, approved: false })} data-review-mcp-action="reject">{t('review.reject')}</Button>}
        </div>
      )}
    </li>
  )
}

function HookCard({ hook, provider, trusted, busy, run, t }) {
  const source = sourceName(hook, t)
  const needsTrust = provider === 'claude' && trusted !== true && (hook.source === 'projectSettings' || hook.source === 'localSettings')
  const trustStatus = needsTrust ? 'pending' : hook.trustStatus
  const status = trustStatus === undefined ? undefined : (HOOK_STATUS[trustStatus] ?? HOOK_STATUS.pending)
  const canTrust = provider === 'codex' && hook.key !== undefined && hook.projectPreview !== true && hook.isManaged !== true && hook.trustStatus !== 'managed' && (hook.trustStatus === 'untrusted' || hook.trustStatus === 'modified')
  const canRevoke = provider === 'codex' && hook.key !== undefined && hook.projectPreview !== true && hook.isManaged !== true && hook.trustStatus === 'trusted'
  return (
    <li className={css.card} data-review-hook={hook.key ?? hook.event}>
      <div className={css.cardHead}>
        <span className={css.name}>{hook.event}</span>
        <span className={css.tags}>
          {hook.type !== undefined && <Tag tone="quiet">{hook.type}</Tag>}
          {status !== undefined && <StatusTag meta={status} label={t(`review.hookStatus.${trustStatus}`)} />}
          {hook.enabled === false && <Tag tone="quiet">{t('review.disabled')}</Tag>}
        </span>
      </div>
      <div className={css.meta}>
        {source !== '' && <span>{source}</span>}
        {hook.matcher !== undefined && hook.matcher !== '' && <span className={css.mono}>{t('review.matcher')}: {hook.matcher}</span>}
      </div>
      {hook.displayText !== undefined && hook.displayText !== '' && <code className={css.command}>{hook.displayText}</code>}
      {hook.sourcePath !== undefined && hook.sourcePath !== '' && <span className={css.path} title={hook.sourcePath}>{hook.sourcePath}</span>}
      {(canTrust || canRevoke) && (
        <div className={css.actions}>
          {canTrust && <Button variant="primary" size="sm" disabled={busy} onClick={() => void run('hook', { key: hook.key, trusted: true })} data-review-hook-action="trust">{t(hook.trustStatus === 'modified' ? 'review.retrustHook' : 'review.trustHook')}</Button>}
          {canRevoke && <Button variant="outline" size="sm" disabled={busy} onClick={() => void run('hook', { key: hook.key, trusted: false })} data-review-hook-action="revoke">{t('review.revokeHook')}</Button>}
        </div>
      )}
    </li>
  )
}

export function ReviewPanel({ provider, sessionId, cwd, audit, t }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const ready = sessionId !== undefined && typeof cwd === 'string' && cwd !== '' && typeof audit === 'function'

  const refresh = useCallback(async () => {
    if (!ready) return
    setLoading(true)
    setError(null)
    const answer = await audit(provider, sessionId, cwd, 'status')
    setLoading(false)
    if (answer.ok) {
      setData({
        trusted: answer.trusted === true,
        mcpServers: Array.isArray(answer.mcpServers) ? answer.mcpServers : [],
        hooks: Array.isArray(answer.hooks) ? answer.hooks : [],
        hookPolicy: answer.hookPolicy ?? null,
        warnings: Array.isArray(answer.warnings) ? answer.warnings : [],
        mcpError: answer.mcpError,
        hookError: answer.hookError,
      })
    } else setError(answer.error ?? 'error')
  }, [audit, provider, sessionId, cwd, ready])

  useEffect(() => { void refresh() }, [refresh])

  const run = async (op, payload) => {
    setBusy(true)
    setError(null)
    const answer = await audit(provider, sessionId, cwd, op, payload)
    setBusy(false)
    if (!answer.ok) { setError(answer.error ?? 'error'); return }
    await refresh()
  }

  if (!ready) return <p className={css.empty} data-review-empty>{t('review.noSession')}</p>

  const trusted = data?.trusted === true
  const providerLabel = provider === 'claude' ? 'claude' : 'codex'
  const notices = data === null ? [] : policyNotices(data.hookPolicy, t)
  const mcpServers = data?.mcpServers ?? []
  const hooks = data?.hooks ?? []

  return (
    <div className={css.root} data-review-view="review">
      <div className={css.toolbar}>
        <span className={css.heading}>{t('review.heading')}</span>
        <Tooltip label={t('review.refresh')} side="bottom" delayMs={500}>
          <button type="button" className={css.iconButton} aria-label={t('review.refresh')} disabled={loading} onClick={() => void refresh()} data-review-refresh>
            <IconRefreshOutlineRegular size={15} />
          </button>
        </Tooltip>
      </div>
      {error !== null && <p className={css.error} role="alert" data-review-error>{error}</p>}
      {data === null
        ? (loading ? <p className={css.empty} data-review-loading>{t('review.loading')}</p> : null)
        : (
          <>
            <section className={css.trust} data-review-trust={trusted ? 'trusted' : 'untrusted'}>
              <div className={css.trustHead}>
                <StateDot state={trusted ? 'done' : 'warning'} size={8} />
                <span className={css.trustTitle}>{t(trusted ? 'review.trusted' : 'review.untrusted')}</span>
              </div>
              <p className={css.trustHint}>{t(`review.${providerLabel}.${trusted ? 'hintTrusted' : 'hintUntrusted'}`)}</p>
              {!trusted && (
                <div className={css.actions}>
                  <Button variant="primary" size="sm" disabled={busy} onClick={() => void run('trust')} data-review-trust-action>
                    {t(providerLabel === 'claude' ? 'review.trustWorkspace' : 'review.trustProject')}
                  </Button>
                </div>
              )}
            </section>
            {data.warnings.map((warning, index) => <p key={`${index}:${warning}`} className={css.warning} data-review-warning>{warning}</p>)}
            {data.mcpError !== undefined && <p className={css.error} data-review-mcp-error>{data.mcpError}</p>}
            <section className={css.section} data-review-section="mcp">
              <div className={css.sectionHead}>
                <span>{t('review.section.mcp')}</span>
                <span className={css.count}>{mcpServers.length}</span>
              </div>
              {mcpServers.length === 0
                ? <p className={css.empty}>{t('review.mcpEmpty')}</p>
                : (
                  <ul className={css.list} data-review-mcp-list>
                    {mcpServers.map(server => (
                      <McpCard key={server.name} server={server} provider={provider} trusted={trusted} busy={busy} run={run} t={t} />
                    ))}
                  </ul>
                )}
            </section>
            {data.hookError !== undefined && <p className={css.error} data-review-hook-error>{data.hookError}</p>}
            <section className={css.section} data-review-section="hooks">
              <div className={css.sectionHead}>
                <span>{t('review.section.hooks')}</span>
                <span className={css.count}>{hooks.length}</span>
              </div>
              {notices.map(notice => <p key={notice} className={css.warning}>{notice}</p>)}
              {hooks.length === 0
                ? <p className={css.empty}>{t('review.hooksEmpty')}</p>
                : (
                  <ul className={css.list} data-review-hook-list>
                    {hooks.map((hook, index) => (
                      <HookCard key={hook.key ?? `${hook.event}:${index}`} hook={hook} provider={provider} trusted={trusted} busy={busy} run={run} t={t} />
                    ))}
                  </ul>
                )}
            </section>
          </>
        )}
    </div>
  )
}
