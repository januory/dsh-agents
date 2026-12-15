import { useId } from 'react'
import {
  IconAgentsOutlineRegular, IconFlatListOutlineRegular, IconTerminalOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { cx } from './cx.js'
import css from './SessionPanelToggle.module.css'

function Collapse({ shown, className, children }) {
  return (
    <span className={cx(css.collapse, className)} data-collapsed={shown ? undefined : ''} aria-hidden="true">
      <span>{children}</span>
    </span>
  )
}

export function SessionPanelToggle({ open, agents, jobs, panelId, buttonRef, onToggle, t }) {
  const parts = [
    { id: 'subagents', title: t('task.subagents'), count: agents, icon: <IconAgentsOutlineRegular size={16} /> },
    { id: 'jobs', title: t('task.title'), count: jobs, icon: <IconTerminalOutlineRegular size={16} /> },
  ]
  const running = parts.filter(part => part.count !== 0)
  const hasRunning = running.length > 0
  const summarized = hasRunning && !open
  const label = t(open ? 'task.toggleHide' : 'task.toggleShow')
  const nameId = useId()
  const islandId = useId()
  const buttonId = useId()
  return (
    <Tooltip label={label} side="bottom" delayMs={500}>
      <button
        type="button"
        ref={buttonRef}
        id={buttonId}
        className={css.trigger}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-labelledby={summarized ? `${nameId} ${islandId}` : nameId}
        data-session-panel-toggle=""
        data-running={hasRunning ? '' : undefined}
        onClick={onToggle}
      >
        <Collapse shown={!summarized} className={css.glyph}>
          <IconFlatListOutlineRegular size={16} />
        </Collapse>
        {parts.map(part => {
          const shownCount = part.count > 0 ? part.count : undefined
          return (
            <Collapse key={part.id} shown={summarized && part.count !== 0} className={css.part}>
              <span className={css.icon}>{part.icon}</span>
              <Collapse shown={running.every(other => other.id === part.id)} className={css.title}>{part.title}</Collapse>
              <span className={css.count} style={{ '--digits': shownCount === undefined ? 0 : String(shownCount).length }}>
                {shownCount !== undefined && <span key={shownCount}>{shownCount}</span>}
              </span>
            </Collapse>
          )
        })}
        <span id={nameId} className={css.name}>{t('task.panelName')}</span>
        {summarized && (
          <span id={islandId} className={css.name}>
            {running.map(part => t('task.islandPart', { title: part.title, count: part.count })).join(t('task.islandSeparator'))}
          </span>
        )}
        <span className={css.glow} aria-hidden="true">
          <span className={css.track} data-active={hasRunning ? '' : undefined} />
        </span>
      </button>
    </Tooltip>
  )
}
