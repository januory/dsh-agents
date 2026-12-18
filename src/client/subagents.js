import { formatTaskDuration, formatTaskRelative } from './task-labels.js'

function splitDuration(ms) {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000)
  const totalMinutes = Math.floor(totalSeconds / 60)
  const totalHours = Math.floor(totalMinutes / 60)
  return {
    seconds: totalSeconds % 60,
    minutes: totalMinutes % 60,
    hours: totalHours % 24,
    days: Math.floor(totalHours / 24),
    totalMinutes,
    totalHours,
  }
}

export function formatSubagentDuration(ms, t) {
  const { seconds, minutes, hours, days, totalMinutes, totalHours } = splitDuration(ms)
  if (days >= 365) {
    const years = Math.floor(days / 365)
    const months = Math.floor((days % 365) / 30)
    return months === 0
      ? t('subagent.duration.years', { years })
      : t('subagent.duration.yearsMonths', { years, months })
  }
  if (days >= 30) {
    const months = Math.floor(days / 30)
    const remainingDays = days % 30
    return remainingDays === 0
      ? t('subagent.duration.months', { months })
      : t('subagent.duration.monthsDays', { months, days: remainingDays })
  }
  if (days > 0) {
    return hours === 0
      ? t('subagent.duration.days', { days })
      : t('subagent.duration.daysHours', { days, hours })
  }
  if (totalHours > 0) {
    return t('subagent.duration.hours', {
      hours: totalHours,
      minutes: String(minutes).padStart(2, '0'),
      seconds: String(seconds).padStart(2, '0'),
    })
  }
  if (totalMinutes > 0) {
    return t('subagent.duration.minutes', {
      minutes: totalMinutes,
      seconds: String(seconds).padStart(2, '0'),
    })
  }
  return t('subagent.duration.seconds', { seconds })
}

export function formatSubagentExactDuration(ms, t) {
  const { seconds, minutes, hours, days } = splitDuration(ms)
  return days === 0
    ? formatSubagentDuration(ms, t)
    : t('subagent.duration.exactDays', {
      days,
      hours: String(hours).padStart(2, '0'),
      minutes: String(minutes).padStart(2, '0'),
      seconds: String(seconds).padStart(2, '0'),
    })
}

export function formatSubagentTokens(value, t) {
  const scaled = next => next >= 100 ? String(Math.round(next)) : String(Math.round(next * 10) / 10)
  if (value < 1000) return t('subagent.tokens.total', { value: String(value) })
  if (value < 1_000_000) return t('subagent.tokens.total', { value: t('subagent.tokens.thousand', { value: scaled(value / 1000) }) })
  return t('subagent.tokens.total', { value: t('subagent.tokens.million', { value: scaled(value / 1_000_000) }) })
}

export function subagentEntryName(entry) {
  return entry.mode === 'continuable' || entry.mode === 'external' ? entry.name ?? entry.id : entry.id
}

export function subagentModeLabel(entry, t) {
  if (entry.mode === 'external') return t('subagent.mode.external')
  if (entry.mode === 'unknown' || entry.mode === undefined || entry.mode === null) return t('subagent.mode.unknown')
  if (entry.mode === 'one-shot') return t('subagent.mode.oneShot')
  return t('subagent.mode.continuable')
}

export function describeSubagent(entry, t) {
  const description = entry.label || undefined
  const name = subagentEntryName(entry)
  return {
    primaryLabel: description || name,
    secondaryLabel: description ? name : undefined,
    modeLabel: subagentModeLabel(entry, t),
  }
}

export function subagentCompleted(entry) {
  return entry.mode !== 'external' && entry.activity !== 'running' && entry.lastTurnCompleted === true
}

export function subagentRowStatus(entry) {
  if (entry.mode === 'external') return 'inactive'
  if (entry.activity === 'running') return 'running'
  return subagentCompleted(entry) ? 'done' : 'inactive'
}

export function subagentActivityLabel(entry, t) {
  if (entry.mode === 'external') return undefined
  if (entry.activity === 'running') return t('subagent.activity.running')
  if (subagentCompleted(entry)) return t('subagent.activity.completed')
  return t('subagent.activity.inactive')
}

export function subagentStatusText(entry, t) {
  return [subagentActivityLabel(entry, t), subagentModeLabel(entry, t)]
    .filter(value => value !== undefined)
    .join(' · ')
}

export function subagentDuration(entry, now) {
  if (entry.startedAt === undefined) return undefined
  if (entry.activity === 'running') return Math.max(0, now - entry.startedAt)
  if (entry.finishedAt === undefined) return undefined
  return Math.max(0, entry.finishedAt - entry.startedAt)
}

export function subagentTokens(entry) {
  if (entry.mode === 'external') return undefined
  return typeof entry.tokens === 'number' && Number.isFinite(entry.tokens) ? entry.tokens : undefined
}

export function subagentRowTime(entry, now, t) {
  const status = subagentRowStatus(entry)
  if (status === 'running') return entry.startedAt === undefined ? undefined : formatTaskDuration(Math.max(0, now - entry.startedAt), t)
  if (status === 'done') {
    const at = entry.finishedAt ?? entry.startedAt
    return at === undefined ? undefined : formatTaskRelative(at, now, t)
  }
  return undefined
}

export function subagentReadOnlyReason(entry) {
  return entry?.mode === 'one-shot' ? 'one-shot' : 'unknown'
}

export function buildSubagentForest(rootId, entries) {
  const list = Array.isArray(entries) ? entries.filter(entry => entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id !== '') : []
  const byId = new Map()
  for (const entry of list) if (!byId.has(entry.id)) byId.set(entry.id, entry)
  const childrenOf = new Map()
  const add = (parentId, entry) => {
    let group = childrenOf.get(parentId)
    if (group === undefined) {
      group = []
      childrenOf.set(parentId, group)
    }
    group.push(entry)
  }
  for (const entry of byId.values()) {
    const rawParent = typeof entry.parentId === 'string' && entry.parentId !== '' && entry.parentId !== entry.id ? entry.parentId : rootId
    const parentId = rawParent === rootId || byId.has(rawParent) ? rawParent : rootId
    add(parentId, entry)
  }
  if (!childrenOf.has(rootId)) childrenOf.set(rootId, [])
  return { byId, childrenOf }
}

export function flattenSubagents(rootId, entries) {
  const { childrenOf } = buildSubagentForest(rootId, entries)
  const out = []
  const visited = new Set([rootId])
  const visit = (parentId, ancestors) => {
    for (const entry of childrenOf.get(parentId) ?? []) {
      if (visited.has(entry.id)) continue
      visited.add(entry.id)
      out.push({ entry, parentId, ancestors: [...ancestors] })
      if (entry.mode === 'external') continue
      const primary = entry.label || subagentEntryName(entry)
      const ancestorLabel = entry.mode === 'continuable' && entry.name !== undefined ? entry.name : primary
      visit(entry.id, [...ancestors, ancestorLabel])
    }
  }
  visit(rootId, [])
  return out
}

export function subagentLineage(rootId, currentId, entries) {
  if (currentId === null || currentId === undefined || currentId === rootId) return []
  const { byId } = buildSubagentForest(rootId, entries)
  const chain = []
  const visited = new Set()
  let id = currentId
  while (id !== undefined && id !== null && id !== rootId && !visited.has(id)) {
    visited.add(id)
    const entry = byId.get(id)
    if (entry === undefined) break
    chain.push(entry)
    id = entry.parentId
  }
  chain.reverse()
  return chain
}

export function subagentDirectChildren(rootId, entries, parentId, currentId) {
  const { childrenOf } = buildSubagentForest(rootId, entries)
  if (parentId === undefined || parentId === null) return []
  return childrenOf.get(parentId) ?? []
}

export function subagentSubtree(rootId, entries) {
  if (!Array.isArray(entries) || rootId === null || rootId === undefined) return []
  const byId = new Map()
  for (const entry of entries) if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string') byId.set(entry.id, entry)
  return entries.filter(entry => {
    if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string') return false
    const visited = new Set()
    let id = entry.parentId
    while (id !== null && id !== undefined && id !== rootId && !visited.has(id)) {
      visited.add(id)
      const parent = byId.get(id)
      if (parent === undefined) return false
      id = parent.parentId
    }
    return id === rootId
  })
}
