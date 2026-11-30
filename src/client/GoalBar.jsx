import { useEffect, useState } from 'react'
import {
  IconCheckOutlineRegular, IconCloseOutlineRegular, IconEditOutlineRegular, IconGoalOutlineRegular, IconTrashOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { goalPhaseLabel } from './labels.js'
import css from './GoalBar.module.css'

/**
 * The goal indicator docked above the composer, mirroring dsh ui-goal: phase
 * label, truncated objective and edit/clear actions; a complete goal shows
 * nothing.
 */
export function GoalBar({ goal, t, onEdit, onClear }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => {
    setEditing(false)
    setError(null)
  }, [goal?.objective, goal?.status])

  if (goal === null || goal === undefined || goal.status === 'complete') return null

  const run = async action => {
    if (pending) return
    setPending(true)
    setError(null)
    try {
      const answer = await action()
      if (answer?.ok === false) setError(t('goal.failed', { error: answer.error ?? '' }))
      return answer
    } finally {
      setPending(false)
    }
  }

  const save = async () => {
    const objective = draft.trim()
    if (objective === '') return
    const answer = await run(() => onEdit(objective))
    if (answer?.ok !== false) setEditing(false)
  }

  if (editing) {
    return (
      <div className={css.dock} data-goal-bar>
        <div className={`${css.bar} ${css.editBar}`}>
          <span className={css.goalGlyph}><IconGoalOutlineRegular size={14} /></span>
          <input
            className={css.input}
            value={draft}
            aria-label={t('goal.objective.aria')}
            autoFocus
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void save() }
              else if (event.key === 'Escape') setEditing(false)
            }}
          />
          {error !== null && <span className={css.error} role="alert">{error}</span>}
          <div className={css.actions}>
            <Tooltip portal label={t('goal.save')} side="bottom" delayMs={500}>
              <button type="button" className={css.iconBtn} disabled={pending || draft.trim() === ''} aria-label={t('goal.save')} onClick={() => { void save() }}>
                <IconCheckOutlineRegular size={14} />
              </button>
            </Tooltip>
            <Tooltip portal label={t('goal.cancel')} side="bottom" delayMs={500}>
              <button type="button" className={css.iconBtn} disabled={pending} aria-label={t('goal.cancel')} onClick={() => setEditing(false)}>
                <IconCloseOutlineRegular size={14} />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={css.dock} data-goal-bar>
      <div className={css.bar} aria-label={t('goal.bar.aria')}>
        <span className={css.goalGlyph}><IconGoalOutlineRegular size={14} /></span>
        <span className={css.label}>{goalPhaseLabel(goal.status, t)}</span>
        <span className={css.objective} title={goal.objective}>{goal.objective}</span>
        {error !== null && <span className={css.error} role="alert">{error}</span>}
        <div className={css.actions}>
          <Tooltip portal label={t('goal.edit')} side="bottom" delayMs={500}>
            <button type="button" className={css.iconBtn} disabled={pending} aria-label={t('goal.edit')} onClick={() => { setDraft(goal.objective); setEditing(true) }}>
              <IconEditOutlineRegular size={14} />
            </button>
          </Tooltip>
          <Tooltip portal label={t('goal.clearAction')} side="bottom" delayMs={500}>
            <button type="button" className={css.iconBtn} disabled={pending} aria-label={t('goal.clearAction')} onClick={() => { void run(onClear) }}>
              <IconTrashOutlineRegular size={14} />
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  )
}