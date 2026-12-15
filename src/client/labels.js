import { relativeTime } from '@deepseek-ai/dsh-client-ui-primitives'
import { ZH } from './locales.js'

export function markdownLabels(t) {
  return { code: { copyLabel: t('markdown.copy'), copiedLabel: t('markdown.copied') }, footnotes: t('markdown.footnotes') }
}

export function terminalLabels(t) {
  return {
    commandLine: n => t('tool.commandLine', { n }),
    signal: signal => t('tool.signal', { signal }),
    exitCode: code => t('tool.exitCode', { code }),
    noExitCode: t('tool.noExitCode'),
    running: t('tool.running'),
    failed: t('tool.error'),
    done: t('tool.done'),
    copy: t('copy'),
    copied: t('copied'),
    noOutput: t('tool.noOutput'),
    collapseAria: t('tool.collapseAria'),
    collapse: t('tool.collapse'),
    expandAria: n => t('tool.expandAria', { n }),
    expand: n => t('tool.expand', { n }),
  }
}

export function jsonLabels(t) {
  return {
    copyValue: t('json.copyValue'),
    copyJson: t('json.copyJson'),
    copyPath: t('json.copyPath'),
    copyPrettyJson: t('json.copyPrettyJson'),
    copyCompactJson: t('json.copyCompactJson'),
    copied: t('json.copied'),
    copyFailed: t('json.copyFailed'),
    collapseNode: t('json.collapseNode'),
    expandNode: t('json.expandNode'),
    copyButtonTitle: action => t('json.copyButtonTitle', { action }),
  }
}

export function timeLabel(at, now, t) {
  const { unit, n } = relativeTime(at, now)
  return unit === 'now' ? t('time.now') : t(`time.${unit}`, { n })
}

export function createdLabel(at, t) {
  const d = new Date(at)
  const pad = v => String(v).padStart(2, '0')
  const date = t('date.ymd', { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() })
  return t('hover.created', { time: `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}` })
}

export function basename(path) {
  if (typeof path !== 'string' || path === '') return ''
  const trimmed = path.replace(/[\\/]+$/, '')
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return at === -1 ? trimmed : trimmed.slice(at + 1)
}

export function modeLabel(mode, t) {
  if (mode === '') return t('options.default')
  return Object.hasOwn(ZH, `mode.${mode}`) ? t(`mode.${mode}`) : mode
}

export function modeDesc(mode, t) {
  const key = mode === '' ? 'mode.desc.default' : `mode.desc.${mode}`
  return Object.hasOwn(ZH, key) ? t(key) : ''
}

export function effortLabel(effort, t) {
  if (effort === '') return t('effort.default')
  return Object.hasOwn(ZH, `effort.${effort}`) ? t(`effort.${effort}`) : effort
}

export function goalStatusLabel(status, t) {
  return Object.hasOwn(ZH, `goal.status.${status}`) ? t(`goal.status.${status}`) : status
}

export function goalPhaseLabel(status, t) {
  return Object.hasOwn(ZH, `goal.phase.${status}`) ? t(`goal.phase.${status}`) : goalStatusLabel(status, t)
}

export function tokenCount(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

export function taskActivityStatus(task) {
  if (task.status === 'running') return 'running'
  if (task.status === 'completed') return 'done'
  if (task.status === 'failed') return 'failed'
  if (task.status === 'killed' || task.status === 'stopped' || task.status === 'interrupted') return 'canceled'
  if (task.status === 'blocked') return 'attention'
  return 'inactive'
}

export function formatTaskDuration(ms, t) {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000)
  const seconds = totalSeconds % 60
  const totalMinutes = Math.floor(totalSeconds / 60)
  const minutes = totalMinutes % 60
  const totalHours = Math.floor(totalMinutes / 60)
  const hours = totalHours % 24
  const days = Math.floor(totalHours / 24)
  if (days > 0) return t('task.duration.days', { days, hours })
  if (totalHours > 0) return t('task.duration.hours', { hours: totalHours, minutes })
  if (totalMinutes > 0) return t('task.duration.minutes', { minutes: totalMinutes, seconds })
  return t('task.duration.seconds', { seconds })
}

export function formatTaskRelative(at, now, t) {
  const { unit, n } = relativeTime(at, now)
  if (unit === 'now') return t('task.relative.now')
  if (unit === 'minutes') return t('task.relative.minutes', { n })
  if (unit === 'hours') return t('task.relative.hours', { n })
  if (unit === 'days') return t('task.relative.days', { n })
  if (unit === 'months') return t('task.relative.months', { n })
  return t('task.relative.years', { n })
}

export function taskRowTime(task, now, t) {
  const status = taskActivityStatus(task)
  if (status === 'running') return formatTaskDuration(now - (task.startedAt ?? now), t)
  if (status === 'done' || status === 'failed' || status === 'canceled') {
    return formatTaskRelative(task.finishedAt ?? task.startedAt ?? now, now, t)
  }
  return undefined
}

export function formatTaskTokens(tokens, t) {
  const value = Math.max(0, Math.round(tokens))
  const scaled = next => next >= 100 ? String(Math.round(next)) : String(Math.round(next * 10) / 10)
  let compact
  if (value < 1000) compact = String(value)
  else if (value < 1_000_000) compact = t('task.tokens.thousand', { value: scaled(value / 1000) })
  else compact = t('task.tokens.million', { value: scaled(value / 1_000_000) })
  return t('task.tokens.total', { value: compact })
}

export function taskCounters(task, now, t) {
  const parts = []
  if (task.tokens > 0) parts.push(formatTaskTokens(task.tokens, t))
  if (task.toolUses > 0) parts.push(t(task.toolUses === 1 ? 'task.tool' : 'task.tools', { n: task.toolUses }))
  if (task.startedAt !== undefined) {
    parts.push(formatTaskDuration((task.status === 'running' ? now : (task.finishedAt ?? now)) - task.startedAt, t))
  }
  return parts.join(' · ')
}

export function taskStatusLabel(task, t) {
  return Object.hasOwn(ZH, `task.status.${task.status}`) ? t(`task.status.${task.status}`) : task.status
}

export function formatRunDuration(ms, t) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = total % 60
  const parts = []
  if (hours > 0) parts.push({ text: String(hours), numeric: true }, { text: t('duration.hour'), numeric: false })
  if (total >= 60) parts.push({ text: String(minutes), numeric: true }, { text: t('duration.minute'), numeric: false })
  parts.push({ text: String(seconds), numeric: true }, { text: t('duration.second'), numeric: false })
  return parts
}

export function runDuration(ms, t) {
  return formatRunDuration(ms, t).map(part => part.text).join('')
}
