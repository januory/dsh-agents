import { isLive } from './live.js'

/**
 * The status a session row carries: the dot it leads with, and the label that
 * stands in for its update time. A session whose CLI process is still running
 * always leads with a dot, so an open-but-idle one stays tellable apart.
 * @param {object} row - a session summary
 * @param {object} [turn] - the turn this browser drives, when it belongs to this row
 * @param {object} [active] - live turn states keyed by session id
 * @param {(key: string) => string} t
 * @param {boolean} [selected] - whether this row is the session on screen; its own
 *   completion reminder stays hidden while it is being read, as dsh does
 * @returns {{ state: 'done'|'warning'|'ongoing'|'error'|'idle', label?: string, dot: boolean }}
 */
export function rowState(row, turn, active, t, selected = false) {
  if (turn !== undefined && turn.sessionId === row.id && isLive(turn.status)) {
    if (turn.status === 'awaiting') return { state: 'warning', label: t('row.awaiting'), dot: true }
    return { state: 'ongoing', label: t('row.running'), dot: true }
  }
  // A live turn driven here but not currently open: keep its dot current too.
  const own = active?.[row.id]
  if (own !== undefined) {
    if (own === 'awaiting') return { state: 'warning', label: t('row.awaiting'), dot: true }
    return { state: 'ongoing', label: t('row.running'), dot: true }
  }
  if (row.live !== undefined) {
    if (row.provider === 'claude') {
      if (row.live.status === 'waiting') return { state: 'warning', label: t('row.elsewhereWaiting'), dot: true }
      if (row.live.status === 'busy' || row.live.status === 'working') return { state: 'ongoing', label: t('row.elsewhere'), dot: true }
      return { state: 'idle', label: t('row.elsewhere'), dot: true }
    }
    if ((row.live.flags ?? []).includes('waitingOnApproval')) return { state: 'warning', label: t('row.awaiting'), dot: true }
    return { state: 'ongoing', label: t('row.elsewhere'), dot: true }
  }
  // A turn this plugin drove finished and the user has not opened since: lead with
  // the completion dot, below anything still running and above plain idle.
  if (row.unread === true && selected !== true) return { state: 'done', label: t('row.unread'), dot: true }
  // Both providers strip `live` for the processes they hold themselves, so the
  // held-but-idle case has to be read off `owned` instead.
  if (row.owned === true) return { state: 'idle', label: t('row.idle'), dot: true }
  return { state: 'idle', dot: false }
}