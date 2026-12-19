import { useEffect, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './VscodePanel.module.css'

const ENDPOINT_ROUTE = '/__vscode__/endpoint'

async function requestEndpoint(folder, signal) {
  const response = await fetch(ENDPOINT_ROUTE, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder, origin: window.location.origin }),
    signal,
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    const error = new Error(detail.slice(0, 200) || `HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  const { url, token } = await response.json()
  return `${url}?tkn=${encodeURIComponent(token)}`
}

export function VscodePanel({ cwd, t }) {
  const folder = typeof cwd === 'string' ? cwd : ''
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState({ phase: folder === '' ? 'nofolder' : 'starting' })

  useEffect(() => {
    if (folder === '') {
      setState({ phase: 'nofolder' })
      return undefined
    }
    const controller = new AbortController()
    setState({ phase: 'starting' })
    requestEndpoint(folder, controller.signal).then(
      src => { if (!controller.signal.aborted) setState({ phase: 'ready', src }) },
      error => {
        if (controller.signal.aborted) return
        setState({ phase: 'failed', message: String(error?.message ?? error), status: error?.status })
      },
    )
    return () => controller.abort()
  }, [folder, attempt])

  if (state.phase === 'ready') {
    return (
      <div className={css.root} data-vscode data-vscode-state="ready">
        <iframe className={css.frame} src={state.src} title="VS Code" allow="clipboard-read; clipboard-write" data-vscode-frame />
      </div>
    )
  }

  if (state.phase === 'failed') {
    return (
      <div className={css.root} data-vscode data-vscode-state="failed">
        <div className={css.state}>
          <strong>{t('vscode.failed')}</strong>
          {(state.status === 404 || state.status === 405) && <span className={css.hint}>{t('vscode.missingHost')}</span>}
          <code className={css.error} data-vscode-error>{state.message}</code>
          <Button variant="outline" size="small" onClick={() => setAttempt(value => value + 1)} data-vscode-retry>{t('vscode.retry')}</Button>
        </div>
      </div>
    )
  }

  if (state.phase === 'nofolder') {
    return (
      <div className={css.root} data-vscode data-vscode-state="nofolder">
        <div className={css.state}>
          <strong>{t('vscode.noFolder')}</strong>
          <span className={css.hint}>{t('vscode.noFolderHint')}</span>
        </div>
      </div>
    )
  }

  return (
    <div className={css.root} data-vscode data-vscode-state="starting">
      <div className={css.state}>
        <strong>{t('vscode.starting')}</strong>
        <span className={css.hint}>{t('vscode.opening', { cwd: folder })}</span>
      </div>
    </div>
  )
}
