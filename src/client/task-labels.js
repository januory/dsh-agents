export function relativeTime(at, now) {
  const MIN = 60_000
  const HOUR = 3_600_000
  const DAY = 86_400_000
  const diff = Math.max(0, now - at)
  if (diff < MIN) return { unit: 'now', n: 0 }
  if (diff < HOUR) return { unit: 'minutes', n: Math.floor(diff / MIN) }
  if (diff < DAY) return { unit: 'hours', n: Math.floor(diff / HOUR) }
  if (diff < 30 * DAY) return { unit: 'days', n: Math.floor(diff / DAY) }
  if (diff < 365 * DAY) return { unit: 'months', n: Math.floor(diff / (30 * DAY)) }
  return { unit: 'years', n: Math.floor(diff / (365 * DAY)) }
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
