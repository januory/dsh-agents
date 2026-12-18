import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  HoverCard, HoverCardGroup, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular,
  IconChevronUpOutlineRegular, IconClockOutlineRegular, IconDatabaseOutlineRegular, IconRefreshOutlineRegular,
  StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { cx } from './cx.js'
import { TaskStatusIcon } from './Tasks.jsx'
import { flattenSubagents, describeSubagent, subagentActivityLabel, subagentCompleted, subagentDuration, subagentEntryName, subagentRowStatus, subagentRowTime, subagentStatusText, subagentTokens, formatSubagentDuration, formatSubagentExactDuration, formatSubagentTokens } from './subagents.js'
import { formatTaskDuration } from './task-labels.js'
import taskCss from './Tasks.module.css'
import css from './Subagents.module.css'

const PANEL_FOLD_LIMIT = 4
const PANEL_FOLD_THRESHOLD = 10
const PANEL_MIN_FOLD_HIDDEN = 2
const RELATIVE_TICK_MS = 30_000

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

function compareByLatest(left, right) {
  const leftAt = typeof left.time === 'number' ? left.time : undefined
  const rightAt = typeof right.time === 'number' ? right.time : undefined
  if (leftAt === rightAt) return 0
  if (leftAt === undefined) return 1
  if (rightAt === undefined) return -1
  return rightAt - leftAt
}

function panelItemsOf(rootId, entries, now, t) {
  const items = []
  for (const { entry, parentId, ancestors } of flattenSubagents(rootId, entries)) {
    const { primaryLabel, secondaryLabel, modeLabel } = describeSubagent(entry, t)
    const status = subagentRowStatus(entry)
    const activityLabel = subagentActivityLabel(entry, t)
    const statusText = subagentStatusText(entry, t)
    const tokens = subagentTokens(entry)
    const durationMs = status === 'running' ? undefined : subagentDuration(entry, now)
    const description = []
    if (secondaryLabel !== undefined) description.push(t('subagent.hover.name', { name: secondaryLabel }))
    if (ancestors.length > 0) description.push(t('subagent.hover.from', { path: ancestors.join(' / ') }))
    items.push({
      id: entry.id,
      entry,
      parentId,
      ancestors,
      primaryLabel,
      secondaryLabel,
      modeLabel,
      activityLabel,
      statusText,
      status,
      time: status === 'running' ? entry.startedAt : (entry.finishedAt ?? entry.startedAt),
      rowTime: subagentRowTime(entry, now, t),
      tokens,
      durationMs,
      description,
    })
  }
  return items
}

function SubagentDetails({ item, t }) {
  const facts = []
  if (item.tokens !== undefined) facts.push({ key: 'tokens', Icon: IconDatabaseOutlineRegular, label: formatSubagentTokens(item.tokens, t) })
  if (item.status !== 'running' && item.durationMs !== undefined) {
    facts.push({ key: 'duration', Icon: IconClockOutlineRegular, label: formatTaskDuration(item.durationMs, t) })
  }
  return (
    <div className={taskCss.details} data-subagent-details="">
      <div className={taskCss.detailTitle}>{item.primaryLabel}</div>
      <div className={taskCss.detailStatus} data-subagent-details-status="">
        <span className={taskCss.detailStatusIcon} aria-hidden="true"><TaskStatusIcon status={item.status} /></span>
        <span>{item.statusText}</span>
        {item.rowTime !== undefined && item.rowTime !== item.statusText && (
          <>
            <span className={taskCss.detailStatusSep} aria-hidden="true">·</span>
            <span className={taskCss.detailStatusTime}>{item.rowTime}</span>
          </>
        )}
      </div>
      {item.description.map((line, index) => <div key={index} className={taskCss.detailLine}>{line}</div>)}
      {facts.length > 0 && (
        <div className={taskCss.detailFacts}>
          {facts.map(({ key, Icon, label }) => (
            <span key={key} className={taskCss.detailFact} data-fact={key}>
              <span className={taskCss.detailFactIcon} aria-hidden="true"><Icon /></span>
              {label}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function SubagentRow({ item, t, current, onOpen, onOpenAside }) {
  const [onActions, setOnActions] = useState(false)
  const external = item.entry.mode === 'external'
  const interactive = !external
  const statusLabel = item.statusText
  const bodyContent = (
    <>
      <span className={taskCss.statusSlot} role="img" aria-label={statusLabel} data-activity-status-slot="">
        <TaskStatusIcon status={item.status} />
      </span>
      <span className={taskCss.text} data-activity-text="">{item.primaryLabel}</span>
      {item.rowTime !== undefined && <span className={taskCss.time} data-activity-time="">{item.rowTime}</span>}
    </>
  )
  const rowLine = (
    <div
      className={cx(taskCss.rowLine, interactive && taskCss.rowInteractive)}
      data-activity-row={item.id}
      data-subagent-row={item.id}
      data-activity-status={item.status}
      data-subagent-current={current ? '' : undefined}
    >
      {interactive
        ? (
          <button
            type="button"
            className={taskCss.rowBody}
            aria-label={statusLabel}
            onClick={() => { onOpen(item.entry) }}
          >
            {bodyContent}
          </button>
        )
        : <span className={taskCss.rowBody}>{bodyContent}</span>}
      {!external && (
        <span
          className={css.actions}
          data-activity-actions=""
          onPointerEnter={() => { setOnActions(true) }}
          onPointerLeave={() => { setOnActions(false) }}
        >
          <Tooltip label={t('subagent.open.sidebar')} delayMs={500} side="bottom" align="end" portal>
            <button
              type="button"
              aria-label={t('subagent.open.sidebar.aria', { label: item.primaryLabel })}
              data-subagent-open-aside=""
              onClick={event => {
                event.stopPropagation()
                onOpenAside(item.entry)
              }}
            >
              <IconChevronRightOutlineRegular size={14} />
            </button>
          </Tooltip>
        </span>
      )}
    </div>
  )
  return (
    <li className={taskCss.item} data-activity-item={item.id}>
      <HoverCard
        grouped
        side="start"
        gap={16}
        surface="theme"
        disabled={onActions}
        content={<SubagentDetails item={item} t={t} />}
        anchor={rowLine}
      />
    </li>
  )
}

export function SubagentsPanel({ entries, rootId, currentId, t, onOpen, onOpenAside }) {
  const [collapsed, setCollapsed] = useState(false)
  const [foldExpanded, setFoldExpanded] = useState(false)
  const titleId = useId()
  const [now, setNow] = useState(() => Date.now())
  const items = useMemo(() => panelItemsOf(rootId, entries, now, t), [rootId, entries, now, t])
  const ongoing = useMemo(() => items.filter(item => item.status === 'running').sort(compareByLatest), [items])
  const settled = useMemo(() => items.filter(item => item.status !== 'running').sort(compareByLatest), [items])
  const ordered = useMemo(() => [...ongoing, ...settled], [ongoing, settled])
  const defaultShown = Math.min(ongoing.length, PANEL_FOLD_LIMIT)
  const foldable = ordered.length > PANEL_FOLD_THRESHOLD && ordered.length - defaultShown >= PANEL_MIN_FOLD_HIDDEN
  const shown = foldable && !foldExpanded ? ordered.slice(0, defaultShown) : ordered
  const hasLiveTimer = shown.some(item => item.status === 'running' && item.time !== undefined)
  const hasRelativeTimer = !hasLiveTimer && shown.some(item => item.status === 'done' && item.time !== undefined)
  const tickMs = hasLiveTimer ? 1000 : hasRelativeTimer ? RELATIVE_TICK_MS : 0
  useEffect(() => {
    if (tickMs === 0) return
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, tickMs)
    return () => { clearInterval(timer) }
  }, [tickMs])
  useEffect(() => {
    if (foldable) return
    if (foldExpanded) setFoldExpanded(false)
  }, [foldable, foldExpanded])
  if (ordered.length === 0) return null
  const sectionTitle = t('subagent.section.title')
  const foldLabel = foldExpanded ? t('task.foldLess') : t('task.foldMore')
  return (
    <section className={taskCss.section} data-subagents-panel="" aria-labelledby={titleId} data-section-collapsed={collapsed ? '' : undefined}>
      <div className={taskCss.head}>
        <h2 id={titleId} className={taskCss.titleHeading}>
          <button type="button" className={taskCss.headToggle} data-section-collapse="" aria-expanded={!collapsed} onClick={() => setCollapsed(v => !v)}>
            <span className={taskCss.title}>{sectionTitle}</span>
          </button>
        </h2>
        <span className={taskCss.badges} data-activity-badges="">
          <span className={`${taskCss.badge} ${taskCss.badgeTotal}`} data-activity-badge="total">
            <span aria-hidden="true">{ordered.length}</span>
            <span className={taskCss.srOnly}>{t('task.badgeTotal', { n: ordered.length })}</span>
          </span>
        </span>
        <span className={taskCss.headFoldIcon} aria-hidden="true" data-section-fold-icon="">
          {collapsed ? <IconChevronRightOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
        </span>
      </div>
      <div className={taskCss.body} hidden={collapsed}>
        <HoverCardGroup>
          <ul className={taskCss.list}>
            {shown.map(item => (
              <SubagentRow
                key={item.id}
                item={item}
                t={t}
                current={item.id === currentId}
                onOpen={onOpen}
                onOpenAside={onOpenAside}
              />
            ))}
          </ul>
        </HoverCardGroup>
        {foldable && (
          <div className={taskCss.foldRow}>
            <button
              type="button"
              className={taskCss.foldButton}
              data-activity-fold=""
              aria-expanded={foldExpanded}
              aria-label={t('task.foldName', { label: foldLabel, section: sectionTitle })}
              onClick={() => setFoldExpanded(v => !v)}
            >
              <span className={taskCss.foldIcon} aria-hidden="true">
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

export function SubagentReadOnlyFrame({ reason, t }) {
  const oneShot = reason === 'one-shot'
  return (
    <div className={css.readonlyFrame} role="status" data-subagent-readonly="">
      <strong>{t(oneShot ? 'subagent.readonly.oneShot.title' : 'subagent.readonly.title')}</strong>
      <span>{t(oneShot ? 'subagent.readonly.oneShot.body' : 'subagent.readonly.unknown.body')}</span>
    </div>
  )
}

export function treeItems(root) {
  if (root === null || root === undefined) return []
  return Array.from(root.querySelectorAll('[role="treeitem"]:not([aria-disabled="true"])'))
}

function SubagentSwitcherIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M5.99951 12.7L8.95546 14.9478C9.40011 15.2859 9.62244 15.455 9.87526 15.488C9.95774 15.4988 10.0413 15.4988 10.1238 15.488C10.3766 15.455 10.5989 15.2859 11.0436 14.9478L13.9995 12.7" stroke="currentColor" strokeWidth="1.5" />
      <path d="M13.9995 7.7417L11.0436 5.49387C10.5989 5.15574 10.3766 4.98668 10.1238 4.95362C10.0413 4.94283 9.95775 4.94283 9.87527 4.95362C9.62245 4.98668 9.40012 5.15574 8.95547 5.49387L5.99952 7.7417" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

function CatalogRows({
  rootSessionId, parentSessionId, currentSessionId, byParent, baseEntries, level, expanded,
  openChild, openChildAside, toggleBranch, closeCatalog, refresh, t, now, state, error, isRoot,
}) {
  const entries = byParent.get(parentSessionId) ?? []
  const emptyLoading = isRoot && state === 'loading' && baseEntries.length === 0
  const reserveDisclosure = entries.some(entry => entry.mode !== 'external' && (byParent.get(entry.id)?.length ?? 0) > 0)
  return (
    <>
      {isRoot && state === 'idle' && entries.length === 0 && <div className={css.notice}>{t('subagent.load.idle')}</div>}
      {isRoot && emptyLoading && <div className={css.notice}>{t('subagent.loading.label')}</div>}
      {isRoot && state === 'error' && (
        <div className={css.noticeError} role="alert">
          <span>{error ?? t('subagent.load.error')}</span>
          <button type="button" className={css.refresh} onClick={() => { refresh(rootSessionId) }}>
            <IconRefreshOutlineRegular size={14} />
            {t('subagent.retry')}
          </button>
        </div>
      )}
      {entries.map(entry => {
        const external = entry.mode === 'external'
        const isCurrent = entry.id === currentSessionId
        const canExpand = !external && (byParent.get(entry.id)?.length ?? 0) > 0
        const isExpanded = canExpand && expanded.has(entry.id)
        const { primaryLabel, secondaryLabel, modeLabel } = describeSubagent(entry, t)
        const completed = subagentCompleted(entry)
        const activity = subagentActivityLabel(entry, t)
        const secondary = [secondaryLabel, modeLabel, activity].filter(value => value !== undefined).join(' · ')
        const tokens = subagentTokens(entry)
        const durationMs = subagentDuration(entry, now)
        const tokenMetric = tokens === undefined ? undefined : formatSubagentTokens(tokens, t)
        const durationMetric = durationMs === undefined
          ? undefined
          : { compact: formatSubagentDuration(durationMs, t), exact: formatSubagentExactDuration(durationMs, t) }
        const metrics = [tokenMetric, durationMetric?.exact].filter(value => value !== undefined).join(' · ')
        const dotState = entry.activity === 'running' ? 'ongoing' : completed ? 'done' : 'idle'
        const open = () => {
          if (external) return
          openChild(entry)
          closeCatalog()
        }
        const handleKey = event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            event.stopPropagation()
            open()
          } else if ((event.key === 'ArrowRight' && canExpand && !isExpanded) || (event.key === 'ArrowLeft' && isExpanded)) {
            event.preventDefault()
            event.stopPropagation()
            toggleBranch(entry.id)
          }
        }
        const toggle = event => {
          event.preventDefault()
          event.stopPropagation()
          toggleBranch(entry.id)
        }
        const row = (
          <div
            role="treeitem"
            tabIndex={external ? -1 : 0}
            aria-disabled={external || undefined}
            aria-level={level}
            aria-current={isCurrent || undefined}
            aria-label={[primaryLabel, secondary, metrics].filter(value => value !== '').join(' ')}
            {...canExpand ? { 'aria-expanded': isExpanded } : {}}
            className={css.treeRow}
            data-subagent-tree-row={entry.id}
            onClick={open}
            onKeyDown={handleKey}
          >
            {!canExpand
              ? reserveDisclosure && <span className={css.disclosureSpace} />
              : (
                <button
                  type="button"
                  tabIndex={-1}
                  className={cx(css.disclosure, isExpanded && css.disclosureOpen)}
                  aria-label={t(isExpanded ? 'subagent.branch.collapse' : 'subagent.branch.expand', { label: primaryLabel })}
                  onClick={toggle}
                >
                  <IconChevronRightOutlineRegular />
                </button>
              )}
            <div className={css.clickarea}>
              <span className={css.rowActivitySlot}>
                <StateDot state={dotState} />
              </span>
              <span className={css.content}>
                <span className={cx(css.label, isCurrent && css.currentLabel)}>{primaryLabel}</span>
                {secondaryLabel !== undefined && <span className={css.secondaryLabel}>{secondaryLabel}</span>}
              </span>
              {metrics !== '' && (
                <span className={css.metrics}>
                  {tokenMetric !== undefined && <span className={css.metricToken}>{tokenMetric}</span>}
                  {durationMetric !== undefined && <span className={css.metricDuration}>{durationMetric.compact}</span>}
                </span>
              )}
              {isCurrent
                ? (
                  <span className={cx(css.sidebarSpace, css.currentCheck)} aria-hidden="true" data-subagent-current="">
                    <IconCheckOutlineRegular size={16} />
                  </span>
                )
                : external ? <span className={css.sidebarSpace} /> : (
                  <Tooltip label={t('subagent.open.sidebar')} delayMs={500} side="bottom" align="end">
                    <button
                      type="button"
                      className={css.sidebarButton}
                      aria-label={t('subagent.open.sidebar.aria', { label: primaryLabel })}
                      data-subagent-tree-aside={entry.id}
                      onClick={event => {
                        event.preventDefault()
                        event.stopPropagation()
                        openChildAside(entry)
                        closeCatalog()
                      }}
                      onKeyDown={event => { event.stopPropagation() }}
                    >
                      <IconChevronRightOutlineRegular />
                    </button>
                  </Tooltip>
                )}
            </div>
          </div>
        )
        return (
          <div key={entry.id} className={css.node}>
            {row}
            {isExpanded && (
              <div role="group" className={css.children}>
                <CatalogRows
                  rootSessionId={rootSessionId}
                  parentSessionId={entry.id}
                  currentSessionId={currentSessionId}
                  byParent={byParent}
                  baseEntries={baseEntries}
                  level={level + 1}
                  expanded={expanded}
                  openChild={openChild}
                  openChildAside={openChildAside}
                  toggleBranch={toggleBranch}
                  closeCatalog={closeCatalog}
                  refresh={refresh}
                  t={t}
                  now={now}
                  state="ready"
                  error={null}
                  isRoot={false}
                />
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}

export function SubagentCatalogTree({
  rootSessionId, currentSessionId, entries, state, error, openChild, openChildAside, refresh, onOpened, focusFirst = false, t,
}) {
  const [expanded, setExpanded] = useState(() => new Set())
  const [now, setNow] = useState(() => Date.now())
  const treeRef = useRef(null)
  const byParent = useMemo(() => {
    const map = new Map()
    for (const entry of entries) {
      const parentId = typeof entry.parentId === 'string' && entry.parentId !== '' ? entry.parentId : rootSessionId
      let group = map.get(parentId)
      if (group === undefined) {
        group = []
        map.set(parentId, group)
      }
      group.push(entry)
    }
    return map
  }, [entries, rootSessionId])
  const running = entries.some(entry => entry.activity === 'running')
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => { setNow(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [running])
  useEffect(() => {
    if (!focusFirst) return
    const items = treeItems(treeRef.current)
    if (items.length > 0) items[0].focus()
  }, [focusFirst, entries.length])
  const closeBranch = useCallback(root => {
    const closing = new Set()
    const visit = parentSessionId => {
      if (closing.has(parentSessionId) || !expanded.has(parentSessionId)) return
      closing.add(parentSessionId)
      for (const entry of byParent.get(parentSessionId) ?? []) visit(entry.id)
    }
    visit(root)
    setExpanded(current => new Set([...current].filter(id => !closing.has(id))))
  }, [byParent, expanded])
  const toggleBranch = useCallback(childSessionId => {
    if (expanded.has(childSessionId)) {
      closeBranch(childSessionId)
      return
    }
    setExpanded(current => new Set(current).add(childSessionId))
  }, [closeBranch, expanded])
  const navigate = event => {
    const items = treeItems(event.currentTarget)
    const index = items.indexOf(document.activeElement)
    const focusAt = next => { items[(next + items.length) % items.length]?.focus() }
    if (items.length === 0) return
    if (event.key === 'Home') focusAt(0)
    else if (event.key === 'End') focusAt(items.length - 1)
    else if (event.key === 'ArrowDown') focusAt(index + 1)
    else if (event.key === 'ArrowUp') focusAt(index < 0 ? items.length - 1 : index - 1)
    else return
    event.preventDefault()
  }
  return (
    <div ref={treeRef} role="tree" aria-label={t('subagent.tree.aria')} onKeyDown={navigate} data-subagent-tree="">
      <CatalogRows
        rootSessionId={rootSessionId}
        parentSessionId={rootSessionId}
        currentSessionId={currentSessionId}
        byParent={byParent}
        baseEntries={entries}
        level={1}
        expanded={expanded}
        openChild={openChild}
        openChildAside={openChildAside}
        toggleBranch={toggleBranch}
        closeCatalog={onOpened}
        refresh={refresh}
        t={t}
        now={now}
        state={state}
        error={error}
        isRoot
      />
    </div>
  )
}

export function SubagentSwitcher({
  rootSessionId, currentSessionId, displayTitle, openTitle, entries, state, error, openChild, openChildAside, refresh, t,
}) {
  const [open, setOpen] = useState('closed')
  const rootRef = useRef(null)
  const triggerRef = useRef(null)
  const menuRef = useRef(null)
  const anchorName = `--dag-subagents-${useId().replace(/[^\w-]/g, '')}`
  const hoverTimer = useRef(undefined)
  const currentEntry = entries.find(entry => entry.id === currentSessionId)
  const title = currentEntry !== undefined ? currentEntry.label || subagentEntryName(currentEntry) : displayTitle
  const shown = open !== 'closed'
  const cancelHover = useCallback(() => {
    clearTimeout(hoverTimer.current)
    hoverTimer.current = undefined
  }, [])
  const close = useCallback((restoreFocus = false) => {
    cancelHover()
    setOpen('closed')
    if (restoreFocus) queueMicrotask(() => { triggerRef.current?.focus() })
  }, [cancelHover])
  useEffect(() => {
    if (!shown) return
    const closeOutside = event => {
      const target = event.target
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) close()
    }
    const dismiss = event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      close(menuRef.current?.contains(document.activeElement) === true)
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', dismiss)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', dismiss)
    }
  }, [shown, close])
  useEffect(() => cancelHover, [cancelHover])
  const hoverIn = pointerType => {
    if (pointerType === 'touch') return
    cancelHover()
    if (shown) return
    hoverTimer.current = setTimeout(() => { setOpen('hover') }, 150)
  }
  const hoverOut = useCallback(() => {
    cancelHover()
    if (open !== 'hover') return
    hoverTimer.current = setTimeout(() => { setOpen('closed') }, 120)
  }, [cancelHover, open])
  const menuKeyDown = useCallback(event => {
    if (event.target !== event.currentTarget) return
    const items = treeItems(event.currentTarget)
    const row = event.key === 'ArrowDown' || event.key === 'Home' ? items[0]
      : event.key === 'ArrowUp' || event.key === 'End' ? items.at(-1) : undefined
    if (row === undefined) return
    event.preventDefault()
    row.focus()
  }, [])
  const menuPointerEnter = useCallback(event => {
    if (event.pointerType !== 'touch') cancelHover()
  }, [cancelHover])
  const handleOpened = useCallback(() => { close() }, [close])
  const prepare = () => { if (typeof refresh === 'function') refresh() }
  return (
    <div className={cx(css.root, css.switcherRoot)} ref={rootRef} data-subagent-action="" onPointerLeave={hoverOut}>
      <button
        ref={triggerRef}
        style={{ anchorName }}
        type="button"
        className={cx(css.switcherTrigger, openTitle !== undefined && css.ancestorSwitcherTrigger)}
        aria-haspopup="dialog"
        aria-expanded={shown}
        aria-label={t('subagent.switcher.aria', { title })}
        data-subagent-switcher={currentSessionId}
        onPointerEnter={event => { hoverIn(event.pointerType) }}
        onClick={() => {
          cancelHover()
          if (openTitle !== undefined) {
            close()
            openTitle()
            return
          }
          setOpen('pinned')
          prepare()
          queueMicrotask(() => { menuRef.current?.focus() })
        }}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown') return
          event.preventDefault()
          const menu = menuRef.current
          if (shown && menu !== null) {
            (treeItems(menu)[0] ?? menu).focus()
            return
          }
          setOpen('keyboard')
          prepare()
        }}
      >
        <span className={css.switcherTitle}>{title}</span>
        <SubagentSwitcherIcon />
      </button>
      {shown && createPortal(
        <div
          ref={menuRef}
          className={css.menu}
          style={{ positionAnchor: anchorName }}
          role="dialog"
          tabIndex={-1}
          aria-label={t('subagent.tree.aria')}
          data-subagent-panel=""
          onKeyDown={menuKeyDown}
          onPointerEnter={menuPointerEnter}
          onPointerLeave={hoverOut}
        >
          <div className={css.menuBody}>
            <SubagentCatalogTree
              rootSessionId={rootSessionId}
              currentSessionId={currentSessionId}
              entries={entries}
              state={state}
              error={error}
              openChild={openChild}
              openChildAside={openChildAside}
              refresh={refresh}
              onOpened={handleOpened}
              focusFirst={open === 'keyboard'}
              t={t}
            />
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}

export function SubagentLineage({ rootId, rootTitle, currentId, entries, catalog, t, openRoot, openChild, openChildAside, refresh, displayTitle }) {
  const byId = useMemo(() => new Map(entries.map(entry => [entry.id, entry])), [entries])
  const chain = useMemo(() => {
    if (currentId === null || currentId === undefined || currentId === rootId) return []
    const out = []
    const visited = new Set()
    let id = currentId
    while (id !== undefined && id !== null && id !== rootId && !visited.has(id)) {
      visited.add(id)
      const entry = byId.get(id)
      if (entry === undefined) break
      out.push(entry)
      id = entry.parentId
    }
    out.reverse()
    return out
  }, [byId, currentId, rootId])
  if (currentId === null || currentId === undefined || currentId === rootId) return null
  const pieces = chain.length > 0 && chain[chain.length - 1].id === currentId
    ? chain
    : [...chain, { id: currentId, parentId: chain.length > 0 ? chain[chain.length - 1].id : rootId, label: displayTitle, mode: 'unknown', activity: 'inactive' }]
  return (
    <nav className={css.crumbs} aria-label={t('subagent.hierarchy')} data-subagent-lineage-root={rootId}>
      <span className={css.crumbSeg}>
        <button type="button" className={css.crumb} onClick={() => { openRoot() }}>{rootTitle}</button>
      </span>
      {pieces.map((entry, index) => {
        const last = index === pieces.length - 1
        const entryTitle = describeSubagent(entry, t).primaryLabel
        const parentId = index === 0 ? rootId : pieces[index - 1].id
        return (
          <span key={entry.id} className={css.crumbSeg}>
            <span className={css.crumbSep} aria-hidden="true">/</span>
            <SubagentSwitcher
              key={`switcher:${entry.id}`}
              rootSessionId={parentId}
              currentSessionId={entry.id}
              displayTitle={entryTitle}
              {...last ? {} : { openTitle: () => { openChild(entry) } }}
              entries={entries}
              state={catalog.state}
              error={catalog.error}
              openChild={openChild}
              openChildAside={openChildAside}
              refresh={refresh}
              t={t}
            />
          </span>
        )
      })}
    </nav>
  )
}
