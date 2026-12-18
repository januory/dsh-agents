import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  HoverCard, HoverCardGroup, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconChevronUpOutlineRegular,
  IconClockOutlineRegular, IconDatabaseOutlineRegular, IconFolderCloseRegular, IconStopFillRegular, StateDot, TerminalBlock,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { cx } from './cx.js'
import {
  formatTaskDuration, formatTaskTokens, taskActivityStatus, taskCounters, taskRowTime, taskStatusLabel, terminalLabels,
} from './labels.js'
import css from './Tasks.module.css'

const FOLD_LIMIT = 4
const MIN_FOLD_HIDDEN = 2
const PANEL_FOLD_THRESHOLD = 10
const STOP_ARM_TOUCH_MS = 4_000
const STOP_FAILED_MS = 4_000
const RELATIVE_TICK_MS = 30_000
const HOVER_COMMAND_MAX_CHARS = 200
const RING_RADIUS = 6.333
const STROKE_WIDTH = 1.333
const ATTENTION_PATH = [
  'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1Z',
  'M8 4.05a.75.75 0 0 1 .75.75v3.6a.75.75 0 0 1-1.5 0V4.8a.75.75 0 0 1 .75-.75Z',
  'M8 10.32a.88.88 0 1 1 0 1.76.88.88 0 0 1 0-1.76Z',
].join('')
const ACTIVE_TIER = { attention: 0, running: 1, waiting: 2, done: 3, failed: 3, canceled: 3, inactive: 3 }
const PATH_ROOT = /^(?:[/\\]|[A-Za-z]:[/\\])$/

function isWindowsStylePath(value) {
  return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith('\\\\')
}

function abbreviateHomePath(path, home) {
  if (home === undefined || home === '') return path
  if (isWindowsStylePath(path) || isWindowsStylePath(home)) return path
  const root = home.replace(/\/+$/, '')
  if (root === '' || root === '/') return path
  if (path.replace(/\/+$/, '') === root) return '~'
  if (path.startsWith(`${root}/`)) return `~${path.slice(root.length)}`
  return path
}

function pathPartsOf(path) {
  const trimmed = path.replace(/[/\\]+$/, '')
  if (trimmed === '') return { directory: '', name: path }
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1
  return { directory: trimmed.slice(0, cut), name: trimmed.slice(cut) }
}

function useNow(active, interval = 1000) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), interval)
    return () => clearInterval(timer)
  }, [active, interval])
  return now
}

function useCanHover() {
  const [canHover, setCanHover] = useState(() => typeof window !== 'undefined' && window.matchMedia('(hover: hover)').matches)
  useEffect(() => {
    const query = window.matchMedia('(hover: hover)')
    const update = () => setCanHover(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return canHover
}

export function isRunning(task) {
  return task.status === 'running'
}

function isStoppable(task) {
  return isRunning(task) && (task.taskId !== undefined || task.id !== task.toolUseId)
}

function isActiveStatus(status) {
  return status === 'attention' || status === 'running' || status === 'waiting'
}

function hasStoppedTime(status) {
  return status === 'done' || status === 'failed' || status === 'canceled'
}

function kindLabel(task, t) {
  if (task.kind === 'agent') return task.subagentType || t('task.agent')
  if (task.kind === 'bash') return t('task.shell')
  return t('task.task')
}

function taskTime(task) {
  return isRunning(task) ? task.startedAt : (task.finishedAt ?? task.startedAt)
}

function compareByLatest(left, right) {
  const leftAt = taskTime(left)
  const rightAt = taskTime(right)
  if (leftAt === rightAt) return 0
  if (leftAt === undefined) return 1
  if (rightAt === undefined) return -1
  return rightAt - leftAt
}

function compareActive(left, right) {
  const leftTier = ACTIVE_TIER[taskActivityStatus(left)]
  const rightTier = ACTIVE_TIER[taskActivityStatus(right)]
  if (leftTier !== rightTier) return leftTier - rightTier
  return compareByLatest(left, right)
}

export function TaskStatusIcon({ status, size = 14 }) {
  if (status === 'running') return <StateDot state="ongoing" size={size} />
  if (status === 'attention') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={css.statusGlyph} data-activity-icon="attention" aria-hidden="true">
        <path fillRule="evenodd" clipRule="evenodd" fill="currentColor" d={ATTENTION_PATH} />
      </svg>
    )
  }
  let inner
  if (status === 'waiting') {
    inner = <path d="M8 4.75V8.15L10.35 9.55" stroke="currentColor" strokeWidth={STROKE_WIDTH} strokeLinecap="round" strokeLinejoin="round" />
  } else if (status === 'done') {
    inner = <path d="M5.25 8.15L7.1 10L10.95 6.15" stroke="currentColor" strokeWidth={STROKE_WIDTH} strokeLinecap="round" strokeLinejoin="round" />
  } else if (status === 'failed') {
    inner = <path d="M5.75 5.75L10.25 10.25M10.25 5.75L5.75 10.25" stroke="currentColor" strokeWidth={STROKE_WIDTH} strokeLinecap="round" />
  } else if (status === 'canceled') {
    inner = <path d="M5.4 5.4L10.6 10.6" stroke="currentColor" strokeWidth={STROKE_WIDTH} strokeLinecap="round" />
  } else {
    inner = <path d="M5.35 8H10.65" stroke="currentColor" strokeWidth={STROKE_WIDTH} strokeLinecap="round" />
  }
  const icon = status === 'waiting' || status === 'done' || status === 'failed' || status === 'canceled' ? status : 'inactive'
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={css.statusGlyph} data-activity-icon={icon} aria-hidden="true">
      <circle cx="8" cy="8" r={RING_RADIUS} stroke="currentColor" strokeWidth={STROKE_WIDTH} />
      {inner}
    </svg>
  )
}

function TaskFacts({ task, now, t }) {
  const counters = taskCounters(task, now, t)
  return (
    <div className={css.facts}>
      <div className={css.factTitle}>{task.label || kindLabel(task, t)}</div>
      <div className={css.factLine}>{kindLabel(task, t)} · {t(task.background ? 'task.background' : 'task.foreground')}</div>
      <div className={css.factLine}>
        <span className={css.factStatus}><TaskStatusIcon status={taskActivityStatus(task)} /></span>
        {taskStatusLabel(task, t)}{counters !== '' && ` · ${counters}`}
      </div>
      {task.detail !== undefined && task.detail !== '' && <div className={css.factLine}>{task.detail}</div>}
    </div>
  )
}

/**
 * Running subagents beside the launch options, in the VSCode extension's
 * focus-row shape: a blinking dot, a pulsing label and live counters.
 */
export function AgentChips({ tasks, t }) {
  const agents = tasks.filter(task => task.kind === 'agent' && isRunning(task))
  const now = useNow(agents.length > 0)
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState(null)
  const rootRef = useRef(null)
  const panelRef = useRef(null)
  useLayoutEffect(() => {
    if (!open) { setPos(null); return }
    const rect = rootRef.current?.getBoundingClientRect()
    const panel = panelRef.current
    if (rect === undefined || panel == null) return
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 12))
    setPos({ left, bottom: window.innerHeight - rect.top + 8 })
  }, [open])
  useEffect(() => {
    if (!open) return
    const onDown = event => {
      if (rootRef.current?.contains(event.target) === true || panelRef.current?.contains(event.target) === true) return
      setOpen(false)
    }
    const onKey = event => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  useEffect(() => { if (agents.length === 0 && open) setOpen(false) }, [agents.length, open])
  if (agents.length === 0) return null
  return (
    <span ref={rootRef} className={css.chips} data-task-chips="">
      <button type="button" className={css.agentChip} data-task-chip="" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span className={css.blinkDot} aria-hidden />
        <span className={css.agentLabel}>{t('task.agentCount', { n: agents.length })}</span>
        <IconChevronDownOutlineRegular size={14} className={cx(css.chevron, open && css.chevronOpen)} />
      </button>
      {open && createPortal(
        <div ref={panelRef} className={css.agentPanel} role="dialog" aria-label={t('task.agentCount', { n: agents.length })} style={{ left: pos?.left ?? 0, bottom: pos?.bottom ?? 0, visibility: pos === null ? 'hidden' : undefined }}>
          {agents.map(task => <TaskFacts key={task.id} task={task} now={now} t={t} />)}
        </div>,
        document.body,
      )}
    </span>
  )
}

function TaskOutput({ task, t, loadOutput }) {
  const [view, setView] = useState({ text: '', gap: false, error: null })
  const live = isRunning(task)
  const bash = task.kind === 'bash'
  useEffect(() => {
    // An agent's output file is its raw JSONL transcript; its reply arrives in the notification result.
    if (!bash) return
    let alive = true
    const pull = async () => {
      const answer = await loadOutput(task.id)
      if (!alive) return
      if (answer.ok) setView({ text: answer.text ?? '', gap: answer.hasEarlier === true, error: null })
      else setView(current => ({ ...current, error: answer.error }))
    }
    void pull()
    if (!live) return () => { alive = false }
    const timer = setInterval(() => { void pull() }, 1000)
    return () => { alive = false; clearInterval(timer) }
  }, [task.id, live, loadOutput, bash])
  const text = bash ? view.text : (task.result ?? '')
  return (
    <div className={css.panel} data-task-output={task.id}>
      {view.gap && <div className={css.notice}>{t('task.output.gap')}</div>}
      {view.error !== null && <div className={cx(css.notice, css.noticeError)}>{t('task.output.error', { error: view.error })}</div>}
      {bash
        ? <TerminalBlock command={task.label} output={view.text} running={live} runStateDot={false} maxLines={Number.POSITIVE_INFINITY} copyText={task.label} labels={terminalLabels(t)} />
        : text !== '' ? <pre className={css.result}>{text}</pre> : <div className={css.notice}>{t('task.output.empty')}</div>}
    </div>
  )
}

function taskElapsed(task, now) {
  if (task.startedAt === undefined) return undefined
  const end = isRunning(task) ? now : (task.finishedAt ?? task.startedAt)
  return Math.max(0, end - task.startedAt)
}

function truncateCommand(text) {
  if (text.length <= HOVER_COMMAND_MAX_CHARS) return text
  return `${text.slice(0, HOVER_COMMAND_MAX_CHARS)}…`
}

function TaskDetails({ task, now, stopping, t }) {
  const status = taskActivityStatus(task)
  const label = task.label || kindLabel(task, t)
  const statusLabel = stopping ? t('task.stopping') : taskStatusLabel(task, t)
  const rowTime = taskRowTime(task, now, t)
  const lines = []
  if (task.kind !== 'bash' && label !== '') lines.push(label)
  if (task.detail !== undefined && task.detail !== '' && task.detail !== label) lines.push(task.detail)
  const facts = []
  if (task.tokens > 0) facts.push({ key: 'tokens', Icon: IconDatabaseOutlineRegular, label: formatTaskTokens(task.tokens, t) })
  if (hasStoppedTime(status)) {
    const elapsed = taskElapsed(task, now)
    if (elapsed !== undefined) facts.push({ key: 'duration', Icon: IconClockOutlineRegular, label: formatTaskDuration(elapsed, t) })
  }
  return (
    <div className={css.details} data-task-details="">
      <div className={css.detailTitle}>{kindLabel(task, t)}</div>
      <div className={css.detailStatus} data-task-details-status="">
        <span className={css.detailStatusIcon} aria-hidden="true"><TaskStatusIcon status={status} /></span>
        <span>{statusLabel}</span>
        {rowTime !== undefined && rowTime !== statusLabel && (
          <>
            <span className={css.detailStatusSep} aria-hidden="true">·</span>
            <span className={css.detailStatusTime}>{rowTime}</span>
          </>
        )}
      </div>
      {lines.map((line, index) => <div key={index} className={css.detailLine}>{line}</div>)}
      {task.kind === 'bash' && label !== '' && (
        <div className={css.detailBody}>
          <code className={css.hoverCommand} data-task-hover-command="">{truncateCommand(label)}</code>
        </div>
      )}
      {facts.length > 0 && (
        <div className={css.detailFacts}>
          {facts.map(({ key, Icon, label: factLabel }) => (
            <span key={key} className={css.detailFact} data-fact={key}>
              <span className={css.detailFactIcon} aria-hidden="true"><Icon /></span>
              {factLabel}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function TaskRow({ task, now, t, expanded, onToggle, loadOutput, stop, stopping, onDisarmStop, canHover }) {
  const status = taskActivityStatus(task)
  const rowTime = stopping ? t('task.stopping') : taskRowTime(task, now, t)
  const statusLabel = stopping ? t('task.stopping') : taskStatusLabel(task, t)
  const stopState = stop?.state ?? 'idle'
  const label = task.label || kindLabel(task, t)
  const stopTitle = stopState === 'armed' ? t('task.stopConfirm') : stopState === 'failed' ? t('task.stopFailed') : t('task.stop')
  const stopAria = stopState === 'armed' || stopState === 'failed' ? stopTitle : t('task.stopAria', { label })
  const stopActive = stop !== undefined && stopState !== 'idle'
  const stopButtonRef = useRef(null)
  const [onStopButton, setOnStopButton] = useState(false)
  const summaryId = useId()
  const handleRowPointerLeave = event => {
    if (canHover && event.pointerType !== 'touch') {
      onDisarmStop(task.id)
      if (stopButtonRef.current !== null && document.activeElement === stopButtonRef.current) stopButtonRef.current.blur()
    }
  }
  let stopContent = <IconStopFillRegular size={12} />
  if (stopState === 'armed') stopContent = <span className={css.stopLabel}>{t('task.stop')}</span>
  else if (stopState === 'failed') stopContent = <span className={css.stopLabel}>{t('task.stopFailed')}</span>
  const rowLine = (
    <div
      className={cx(css.rowLine, css.rowInteractive)}
      data-task-row={task.id}
      data-activity-row={task.id}
      data-activity-status={status}
      data-activity-stopping={stopping ? 'true' : undefined}
      data-expanded={expanded ? 'true' : undefined}
      data-stop-capable={stop === undefined ? undefined : 'true'}
      data-stop-active={stopActive ? 'true' : undefined}
      onPointerLeave={handleRowPointerLeave}
    >
      <button
        type="button"
        className={css.rowBody}
        aria-expanded={expanded}
        aria-describedby={summaryId}
        onClick={onToggle}
      >
        <span className={css.statusSlot} role="img" aria-label={statusLabel} data-activity-status-slot="">
          <TaskStatusIcon status={status} />
        </span>
        <span className={css.text} data-task-label="" data-activity-text="">{label}</span>
        {rowTime !== undefined && <span className={css.time} data-activity-time="">{rowTime}</span>}
      </button>
      <span id={summaryId} className={css.srOnly}>{`${kindLabel(task, t)} · ${statusLabel}`}</span>
      {stop !== undefined && (
        <Tooltip label={stopTitle} side="bottom" align="end" delayMs={500} portal>
          <button
            ref={stopButtonRef}
            type="button"
            className={cx(css.stop, stopState === 'armed' && css.stopArmed, stopState === 'failed' && css.stopFailed)}
            data-stop-state={stopState}
            aria-label={stopAria}
            onPointerEnter={() => { setOnStopButton(true) }}
            onPointerLeave={() => { setOnStopButton(false) }}
            onBlur={() => { if (canHover) onDisarmStop(task.id) }}
            onClick={() => {
              if (stopState === 'armed') setOnStopButton(false)
              stop.onPress()
            }}
          >
            {stopContent}
          </button>
        </Tooltip>
      )}
      <span className={css.chevron} aria-hidden="true" data-activity-action="expand">
        <IconChevronDownOutlineRegular size={14} className={expanded ? css.chevronOpen : undefined} />
      </span>
    </div>
  )
  return (
    <li className={css.item} data-activity-item={task.id}>
      <HoverCard
        grouped
        side="end"
        gap={16}
        surface="theme"
        disabled={expanded || (onStopButton && stop !== undefined)}
        content={<TaskDetails task={task} now={now} stopping={stopping} t={t} />}
        anchor={rowLine}
      />
      {expanded && (
        <div className={css.content} data-activity-content={task.id}>
          <TaskOutput task={task} t={t} loadOutput={loadOutput} />
        </div>
      )}
    </li>
  )
}

export function EnvironmentSection({ cwd, home, t }) {
  const [collapsed, setCollapsed] = useState(false)
  const titleId = useId()
  if (cwd === undefined || cwd === '') return null
  const shown = abbreviateHomePath(cwd, home)
  const { directory, name } = pathPartsOf(shown)
  const parent = PATH_ROOT.test(directory) ? directory : directory.replace(/[/\\]+$/, '')
  return (
    <section className={css.section} data-tasks-environment="" aria-labelledby={titleId} data-section-collapsed={collapsed ? '' : undefined}>
      <div className={css.head}>
        <h2 id={titleId} className={css.titleHeading}>
          <button type="button" className={css.headToggle} data-section-collapse="" aria-expanded={!collapsed} onClick={() => setCollapsed(v => !v)}>
            <span className={css.title}>{t('task.environment')}</span>
          </button>
        </h2>
        <span className={css.headFoldIcon} aria-hidden="true" data-section-fold-icon="">
          {collapsed ? <IconChevronRightOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
        </span>
      </div>
      <div className={css.body} hidden={collapsed}>
        <div className={css.envRow} data-session-panel-row="" data-session-panel-project="">
          <span className={css.envBody} data-row-part="body">
            <span className={css.envIcon} data-row-part="icon" aria-hidden="true"><IconFolderCloseRegular size={16} /></span>
            <span className={css.envContent} data-row-part="content">
              <Tooltip label={`${t('task.workingFolder')}\n${shown}`} side="left" delayMs={500}>
                <span className={css.folder} tabIndex={0}>
                  <span className={css.folderName}>{name}</span>
                  {parent !== '' && <span className={css.folderParent}>{parent}</span>}
                </span>
              </Tooltip>
            </span>
          </span>
        </div>
      </div>
    </section>
  )
}

/**
 * Background tasks in dsh's session-panel activity shape: a collapsible section
 * with a total badge, unified rows with status glyphs, relative or elapsed
 * times, hover-revealed two-press stop, hover details, and expandable output.
 */
export function TasksPanel({ tasks, t, loadOutput, stopTask }) {
  const [expandedId, setExpandedId] = useState(undefined)
  const [collapsed, setCollapsed] = useState(false)
  const [foldExpanded, setFoldExpanded] = useState(false)
  const [stopPhase, setStopPhase] = useState(undefined)
  const [stopping, setStopping] = useState(() => new Set())
  const canHover = useCanHover()
  const titleId = useId()
  const ongoing = []
  const settled = []
  for (const task of tasks) {
    if (isActiveStatus(taskActivityStatus(task))) ongoing.push(task)
    else settled.push(task)
  }
  ongoing.sort(compareActive)
  settled.sort(compareByLatest)
  const ordered = [...ongoing, ...settled]
  const defaultShown = Math.min(ongoing.length, FOLD_LIMIT)
  const foldable = ordered.length > PANEL_FOLD_THRESHOLD && ordered.length - defaultShown >= MIN_FOLD_HIDDEN
  const shown = foldable && !foldExpanded ? ordered.slice(0, defaultShown) : ordered
  const [now, setNow] = useState(() => Date.now())
  const hasLiveTimer = shown.some(task => isRunning(task) && task.startedAt !== undefined)
  const hasRelativeTimer = !hasLiveTimer && shown.some(task => hasStoppedTime(taskActivityStatus(task)) && taskTime(task) !== undefined)
  const tickMs = hasLiveTimer ? 1000 : hasRelativeTimer ? RELATIVE_TICK_MS : 0
  useEffect(() => {
    if (tickMs === 0) return
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, tickMs)
    return () => { clearInterval(timer) }
  }, [tickMs])
  useEffect(() => {
    if (stopPhase === undefined) return
    if (stopPhase.state === 'armed' && canHover) return
    const delay = stopPhase.state === 'armed' ? STOP_ARM_TOUCH_MS : STOP_FAILED_MS
    const timer = setTimeout(() => { setStopPhase(undefined) }, delay)
    return () => clearTimeout(timer)
  }, [canHover, stopPhase])
  useEffect(() => {
    setStopPhase(current => current !== undefined && !tasks.some(task => task.id === current.key && isStoppable(task)) ? undefined : current)
    setStopping(current => {
      let stale = false
      for (const id of current) {
        if (!tasks.some(task => task.id === id && isRunning(task))) { stale = true; break }
      }
      if (!stale) return current
      return new Set([...current].filter(id => tasks.some(task => task.id === id && isRunning(task))))
    })
  }, [tasks])
  if (tasks.length === 0) return null
  const disarmStop = key => {
    setStopPhase(current => current?.key === key && current.state === 'armed' ? undefined : current)
  }
  const removeStopping = key => {
    setStopping(current => {
      if (!current.has(key)) return current
      const next = new Set(current)
      next.delete(key)
      return next
    })
  }
  const pressStop = task => {
    if (stopPhase?.key !== task.id || stopPhase.state !== 'armed') {
      setStopPhase({ key: task.id, state: 'armed' })
      return
    }
    setStopPhase(undefined)
    setStopping(current => new Set([...current, task.id]))
    let outcome
    try {
      outcome = stopTask(task.id)
    } catch {
      removeStopping(task.id)
      setStopPhase({ key: task.id, state: 'failed' })
      return
    }
    Promise.resolve(outcome).then(answer => {
      if (answer?.ok === true && answer?.error === undefined) return
      removeStopping(task.id)
      setStopPhase({ key: task.id, state: 'failed' })
    }, () => {
      removeStopping(task.id)
      setStopPhase({ key: task.id, state: 'failed' })
    })
  }
  const row = task => {
    const live = isRunning(task)
    const taskStopping = live && stopping.has(task.id)
    const stoppable = live && (task.taskId !== undefined || task.id !== task.toolUseId)
    const stop = !taskStopping && stoppable
      ? {
        state: stopPhase?.key === task.id ? stopPhase.state : 'idle',
        onPress: () => pressStop(task),
      }
      : undefined
    return (
      <TaskRow
        key={task.id}
        task={task}
        now={now}
        t={t}
        expanded={expandedId === task.id}
        onToggle={() => setExpandedId(current => current === task.id ? undefined : task.id)}
        loadOutput={loadOutput}
        stop={stop}
        stopping={taskStopping}
        onDisarmStop={disarmStop}
        canHover={canHover}
      />
    )
  }
  const sectionTitle = t('task.title')
  const foldLabel = foldExpanded ? t('task.foldLess') : t('task.foldMore')
  return (
    <section className={css.section} data-tasks-panel="" aria-labelledby={titleId} data-section-collapsed={collapsed ? '' : undefined}>
        <div className={css.head}>
          <h2 id={titleId} className={css.titleHeading}>
            <button type="button" className={css.headToggle} data-section-collapse="" aria-expanded={!collapsed} onClick={() => setCollapsed(v => !v)}>
              <span className={css.title}>{sectionTitle}</span>
            </button>
          </h2>
          <span className={css.badges} data-activity-badges="">
            <span className={`${css.badge} ${css.badgeTotal}`} data-activity-badge="total">
              <span aria-hidden="true">{ordered.length}</span>
              <span className={css.srOnly}>{t('task.badgeTotal', { n: ordered.length })}</span>
            </span>
          </span>
          <span className={css.headFoldIcon} aria-hidden="true" data-section-fold-icon="">
            {collapsed ? <IconChevronRightOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
          </span>
        </div>
        <div className={css.body} hidden={collapsed}>
          <HoverCardGroup>
            {shown.length > 0 && <ul className={css.list}>{shown.map(row)}</ul>}
          </HoverCardGroup>
          {foldable && (
            <div className={css.foldRow}>
              <button
                type="button"
                className={css.foldButton}
                data-activity-fold=""
                aria-expanded={foldExpanded}
                aria-label={t('task.foldName', { label: foldLabel, section: sectionTitle })}
                onClick={() => setFoldExpanded(v => !v)}
              >
                <span className={css.foldIcon} aria-hidden="true">
                  {foldExpanded ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
                </span>
                <span>{foldLabel}</span>
              </button>
            </div>
          )}
        </div>
    </section>
  )
}

