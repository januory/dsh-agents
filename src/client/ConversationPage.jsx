import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { IconChevronDownOutlineRegular, Tag, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { cx } from './cx.js'
import { SourceIcon } from './SourceIcon.jsx'
import { Composer } from './Composer.jsx'
import { Transcript, TurnStatus } from './Transcript.jsx'
import { EnvironmentSection, TasksPanel } from './Tasks.jsx'
import { SessionPanelToggle } from './SessionPanelToggle.jsx'
import { taskActivityStatus } from './labels.js'
import { SubagentLineage, SubagentReadOnlyFrame, SubagentsPanel } from './Subagents.jsx'
import { describeSubagent, subagentReadOnlyReason, subagentSubtree } from './subagents.js'
import { RightSidebar } from './RightSidebar.jsx'
import { SidebarExpandButton } from './SidebarExpandButton.jsx'
import { isLive, workspaceOptions } from './controller.js'
import { browserTitle, productTitleOf } from './document-title.js'
import { SIDEBAR_AUTO_FULLSCREEN, clampWidth } from './sidebar.js'
import css from './ConversationPage.module.css'

function useStickToBottom(dep) {
  const ref = useRef(null)
  const stick = useRef(true)
  useEffect(() => {
    const el = ref.current
    if (el === null) return
    const onScroll = () => { stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48 }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])
  useEffect(() => {
    const el = ref.current
    if (el !== null && stick.current) el.scrollTop = el.scrollHeight
  }, [dep])
  return [ref, stick]
}

function latestTurnErrorRendered(events, turn) {
  if (turn?.status !== 'error') return false
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.type !== 'turn-end') continue
    if (typeof event.error !== 'string' || event.error.trim() === '') return false
    if (!Number.isFinite(turn.startedAt)) return false
    const endedAt = Number.isFinite(event.endedAt) ? event.endedAt : event.ts
    if (!Number.isFinite(endedAt)) return false
    return endedAt >= turn.startedAt - 2000
  }
  return false
}

/**
 * The centre-column page for a foreign CLI session: transcript on top, the
 * composer below. It is a root main panel, so it carries no dsh session.
 */
export function ConversationPage(props) {
  const { t, renderFactorySlot, useAgentView, useAgentTranscript, useAgentTranscriptPolicy, useAgentVscode, useAgentHost, useAgentProviders, useAgentSessions, useAgentSettings, useAgentModels, useAgentSidebar, usePickerDirectoryFlow, send, cancel, answer, answerQuestion, loadTaskOutput, stopTask, loadEarlier, open, openSubagent, loadSubagentTranscript, refreshSubagents, setSource, setLaunch, addWorkspace, compact, goal, goalGet, mcp, compactionSummary, rename, review, command, resumeSession, closeSession, refreshModels, sidebar } = props
  const source = useAgentView(s => s.source)
  const transcript = useAgentTranscript(s => s)
  const transcriptPolicy = useAgentTranscriptPolicy(s => s)
  const vscodeAvailable = useAgentVscode(s => s.available)
  const home = useAgentHost(s => s?.home)
  const panelId = useId()
  const providers = useAgentProviders(s => s.list)
  const bucket = useAgentSessions(s => s.byProvider[source])
  const defaults = useAgentSettings(s => s.providers[source])
  const models = useAgentModels(s => s.byProvider[source])
  const session = transcript.session
  const isChild = transcript.childId !== null && transcript.childId !== undefined
  const rootId = transcript.rootId ?? session?.id ?? null
  const subagents = transcript.subagents ?? []
  const panelEntries = useMemo(
    () => isChild ? subagentSubtree(transcript.childId, subagents) : subagents,
    [isChild, transcript.childId, subagents],
  )
  const lineageEntries = useMemo(() => {
    if (!isChild || transcript.child === null || transcript.child === undefined) return subagents
    if (subagents.some(entry => entry.id === transcript.childId)) return subagents
    return [...subagents, transcript.child]
  }, [isChild, subagents, transcript.child, transcript.childId])
  const currentChildEntry = isChild
    ? (lineageEntries.find(entry => entry.id === transcript.childId) ?? transcript.child ?? { id: transcript.childId, mode: 'unknown', activity: 'inactive' })
    : null
  const catalog = useMemo(() => ({
    state: transcript.subagentsError !== null ? 'error' : transcript.subagentsLoaded ? 'ready' : transcript.subagentsLoading ? 'loading' : 'idle',
    error: transcript.subagentsError,
  }), [transcript.subagentsError, transcript.subagentsLoaded, transcript.subagentsLoading])
  // Each session carries its own model and mode; an empty pick keeps the provider default.
  const chosen = useAgentView(s => s.launch[source]?.[session?.id ?? ''])
  const launch = { permissionMode: chosen?.permissionMode || defaults?.permissionMode || '', model: chosen?.model || defaults?.model || '', effort: chosen?.effort || defaults?.effort || '' }
  const provider = providers.find(p => p.id === source)
  const name = provider?.label ?? source
  const isNew = session === null && !transcript.loading && !isChild
  const busy = transcript.sending || (transcript.turn !== null && isLive(transcript.turn.status))
  const workspaces = useMemo(() => workspaceOptions(bucket), [bucket?.list, bucket?.workspaces])
  const last = transcript.events[transcript.events.length - 1]
  const turnErrorRendered = latestTurnErrorRendered(transcript.events, transcript.turn)
  const [scrollRef, stickRef] = useStickToBottom(`${transcript.key}:${transcript.childId ?? ''}:${transcript.events.length}:${last?.text?.length ?? 0}:${last?.output?.length ?? 0}`)
  const [overlay, setOverlay] = useState(null)
  const [newCwd, setNewCwd] = useState('')
  const [atTail, setAtTail] = useState(true)
  const earlierAnchor = useRef(null)
  const earlierActive = useRef(false)
  const requestEarlier = () => {
    if (earlierActive.current) return
    const el = scrollRef.current
    if (el === null || !transcript.hasEarlier || transcript.cursor === null) return
    earlierActive.current = true
    stickRef.current = false
    earlierAnchor.current = { top: el.scrollTop, height: el.scrollHeight }
    void Promise.resolve(loadEarlier()).finally(() => { earlierActive.current = false })
  }
  useLayoutEffect(() => {
    const anchor = earlierAnchor.current
    if (anchor === null || transcript.olderLoading) return
    earlierAnchor.current = null
    const el = scrollRef.current
    if (el === null) return
    const delta = el.scrollHeight - anchor.height
    if (delta !== 0) el.scrollTop = anchor.top + delta
  }, [transcript.events, transcript.olderLoading])
  useEffect(() => {
    if (!isNew) setNewCwd('')
  }, [isNew, source, session?.id])
  // dsh writes the tab title for its own conversation, so take it over only
  // while a foreign session is open and hand it back the moment we let go.
  const baseTitle = useRef('')
  const ownTitle = useRef(null)
  useEffect(() => {
    // dsh's own title effect runs before this one mounts, so what is already
    // there is the product title it falls back to.
    baseTitle.current = productTitleOf(document.title)
    return () => { if (document.title === ownTitle.current) document.title = baseTitle.current }
  }, [])
  useEffect(() => {
    const next = browserTitle({ source, title: session?.title, base: baseTitle.current })
    if (next === null) {
      if (document.title === ownTitle.current) document.title = baseTitle.current
      ownTitle.current = null
      return
    }
    ownTitle.current = next
    document.title = next
  }, [source, session?.title])
  const [goalState, setGoalState] = useState(null)
  const goalVersion = useRef(0)
  const goalSessionId = session?.id
  const refreshGoal = useCallback(() => {
    const version = ++goalVersion.current
    if (goalSessionId === undefined || isChild) { setGoalState(null); return }
    void goalGet(source, goalSessionId).then(answer => {
      if (version !== goalVersion.current) return
      if (answer?.ok !== true) return
      const next = answer.goal ?? null
      setGoalState(current => {
        if (next === null) return current === null ? current : null
        return current !== null && current.objective === next.objective && current.status === next.status ? current : next
      })
    })
  }, [goalGet, source, goalSessionId, isChild])
  useEffect(() => { refreshGoal() }, [refreshGoal])
  const turnStatus = transcript.turn?.status
  useEffect(() => {
    if (turnStatus === undefined || !isLive(turnStatus)) refreshGoal()
  }, [turnStatus, refreshGoal])
  const turnLive = turnStatus !== undefined && isLive(turnStatus)
  const tailing = transcript.tailing === true
  useEffect(() => {
    if (!turnLive && !tailing) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') refreshGoal()
    }, turnLive ? 3000 : 1500)
    return () => clearInterval(timer)
  }, [turnLive, tailing, refreshGoal])
  const conversationRef = useRef(null)
  const seatRef = useRef(null)
  const panelRef = useRef(null)
  const toggleRef = useRef(null)
  const tasks = transcript.tasks ?? []
  const backgroundTasks = useMemo(() => tasks.filter(task => task.kind !== 'agent'), [tasks])
  const activeTasks = tasks.filter(task => {
    const status = taskActivityStatus(task)
    return status === 'running' || status === 'attention'
  })
  const activeAgentTasks = activeTasks.filter(task => task.kind === 'agent').length
  const activeJobs = activeTasks.filter(task => task.kind !== 'agent').length
  const runningSubagents = panelEntries.filter(entry => entry.activity === 'running').length
  const activeAgents = Math.max(activeAgentTasks, runningSubagents)
  const sessionCwd = transcript.cwd || session?.cwd || undefined
  const panelCwd = sessionCwd ?? (isNew ? newCwd || undefined : undefined)
  const hasSubagentsPanel = panelEntries.length > 0
  const hasPanel = hasSubagentsPanel || backgroundTasks.length > 0 || panelCwd !== undefined
  const blank = !isChild && isNew && transcript.events.length === 0 && !transcript.sending && transcript.error === null
  const sessionKey = `${source}:${transcript.rootId ?? session?.id ?? 'new'}`
  const rootRow = rootId === null ? undefined : bucket?.list?.find(item => item.id === rootId)
  const rootTitle = rootRow?.title || transcript.rootTitle || t('row.untitled')
  const childTitle = isChild ? describeSubagent(currentChildEntry, t).primaryLabel : ''
  const panelViewId = isChild ? transcript.childId : rootId
  const refreshCatalog = useCallback(() => { void refreshSubagents() }, [refreshSubagents])
  const openSubagentMain = useCallback(entry => {
    setOverlay(null)
    void Promise.resolve(openSubagent(source, entry))
  }, [openSubagent, source])
  const openSubagentAside = useCallback(entry => {
    setOverlay(null)
    sidebar.openKind(sessionKey, 'subagentchat', {
      id: entry.id,
      parentId: entry.parentId ?? rootId,
      mode: entry.mode,
      label: describeSubagent(entry, t).primaryLabel,
    }, window.innerWidth)
    sidebar.setExpanded(sessionKey, true, window.innerWidth)
  }, [rootId, sessionKey, sidebar, t])
  const panelShown = hasPanel && overlay === sessionKey
  const togglePanel = () => setOverlay(current => current === sessionKey ? null : sessionKey)
  const openCompaction = boundaryId => {
    sidebar.openKind(sessionKey, 'compaction', { id: boundaryId }, window.innerWidth)
    sidebar.setExpanded(sessionKey, true, window.innerWidth)
  }
  const sidebarSurface = useAgentSidebar(s => s.bySession[sessionKey])
  const sidebarExpanded = sidebarSurface?.expanded ?? false
  const sidebarWidth = sidebarSurface?.width ?? 0
  const [viewport, setViewport] = useState(() => window.innerWidth)
  useEffect(() => {
    const onResize = () => setViewport(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const sidebarTrack = sidebarExpanded && viewport >= SIDEBAR_AUTO_FULLSCREEN ? clampWidth(sidebarWidth, viewport) : 0

  useEffect(() => {
    const conversation = conversationRef.current
    const seat = seatRef.current
    if (conversation === null || seat === null) return
    const measure = () => {
      conversation.style.setProperty('--dag-composer-height', `${seat.getBoundingClientRect().height}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(conversation)
    observer.observe(seat)
    return () => observer.disconnect()
  }, [blank, source, overlay, transcript.key, transcript.childId])

  useEffect(() => {
    const onKey = event => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && (event.key === 'B' || event.key === 'b')) {
        event.preventDefault()
        sidebar.toggleExpanded(sessionKey, window.innerWidth)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [sessionKey, sidebar])

  useEffect(() => {
    if (overlay === null) return
    const onPointerDown = event => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (panelRef.current?.contains(target) === true || toggleRef.current?.contains(target) === true || target.closest('[role="menu"]') !== null) return
      setOverlay(null)
    }
    const onKeyDown = event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="menu"]') !== null) return
      setOverlay(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [overlay])

  if (source === 'dsh') return null

  let disabledReason
  if (provider !== undefined && !provider.available) disabledReason = t('list.unavailable', { name, error: provider.error ?? '' })
  else if (provider?.authenticated === false) disabledReason = t('auth.login', { command: provider.id })
  else if (session?.live !== undefined && !busy) {
    disabledReason = session.live.pid !== undefined ? t('composer.elsewhere', { name, pid: session.live.pid }) : t('composer.elsewhereNoPid', { name })
  }
  const sendError = transcript.error === null ? undefined
    : transcript.error === 'no-cwd' ? t('error.noCwd')
      : transcript.error === 'busy' ? t('error.busy')
        : t('error.send', { error: transcript.error })

  const title = session === null ? t('page.new', { name }) : (session.title || t('row.untitled'))
  const draftKey = `${source}:${session?.id ?? 'new'}`
  const composer = (
    <Composer
      key={draftKey}
      draftKey={draftKey}
      t={t}
      name={name}
      provider={provider}
      session={session}
      isNew={isNew}
      hero={blank}
      busy={busy}
      sending={transcript.sending}
      disabledReason={disabledReason}
      launch={launch}
      tasks={transcript.tasks ?? []}
      usage={transcript.usage ?? null}
      models={models}
      workspaces={workspaces}
      workspaceNames={bucket?.workspaceNames}
      initialCwd={transcript.cwd}
      newNonce={transcript.newNonce}
      renderFactorySlot={renderFactorySlot}
      useDirectoryFlow={usePickerDirectoryFlow}
      addWorkspace={addWorkspace}
      onLaunch={patch => setLaunch(source, session?.id, patch)}
      onCompact={() => compact(source, session?.id)}
      onGoal={(op, objective) => goal(source, session?.id, op, objective)}
      onGoalChanged={refreshGoal}
      onRename={rename}
      onCwdChange={setNewCwd}
      onNew={() => open(source, null, { cwd: transcript.cwd ?? session?.cwd })}
      onReview={target => review(source, session?.id, transcript.cwd ?? session?.cwd, target)}
      onCommand={(providerId, op, arg) => command(providerId, session?.id, transcript.cwd ?? session?.cwd, op, arg)}
      onResume={query => resumeSession(source, query)}
      onCopyLast={() => {
        const last = [...transcript.events].reverse().find(event => event.type === 'assistant' && typeof event.text === 'string' && event.text !== '')
        if (last === undefined) return false
        void writeClipboard(last.text)
        return true
      }}
      onStopTask={taskId => stopTask(taskId)}
      onQuit={() => session?.id === undefined ? { closed: false } : closeSession(source, session.id)}
      onRefreshModels={() => refreshModels(source)}
      goal={goalState}
      onStop={() => { void cancel() }}
      onSend={request => send(source, { sessionId: session?.id, ...request })}
    />
  )
  return (
    <div className={css.page} data-dag-drawer={viewport < SIDEBAR_AUTO_FULLSCREEN || undefined} style={{ '--dag-sidebar-track': `${sidebarTrack}px` }}>
      <div className={css.main}>
      <header className={css.header}>
        <SourceIcon source={source} size={16} className={css.mark} />
        <div className={css.titleRow}>
          <div className={css.titleCluster}>
            {isChild ? (
              <SubagentLineage
                rootId={rootId}
                rootTitle={rootTitle}
                currentId={transcript.childId}
                entries={lineageEntries}
                catalog={catalog}
                t={t}
                openRoot={() => { open(source, rootId) }}
                openChild={openSubagentMain}
                openChildAside={openSubagentAside}
                refresh={refreshCatalog}
                displayTitle={childTitle}
              />
            ) : (
              <div className={css.heading}>
                <div className={css.title} title={title}>{title}</div>
                {session?.live !== undefined && <Tag tone="warning" className={css.liveTag}>{t('row.elsewhere')}</Tag>}
              </div>
            )}
          </div>
          <div className={css.headerCorner}>
            {hasPanel && (
              <SessionPanelToggle
                open={panelShown}
                agents={activeAgents}
                jobs={activeJobs}
                panelId={panelId}
                buttonRef={toggleRef}
                onToggle={togglePanel}
                t={t}
              />
            )}
            <SidebarExpandButton expanded={sidebarExpanded} onExpand={() => sidebar.setExpanded(sessionKey, true, window.innerWidth)} t={t} />
          </div>
        </div>
      </header>
      <div className={css.frame}>
        <div className={css.conversation} ref={conversationRef}>
          <div
            className={css.body}
            ref={scrollRef}
            onScroll={e => {
              const el = e.currentTarget
              const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < (seatRef.current?.offsetHeight ?? 0) + 48
              setAtTail(nearBottom)
              if (!nearBottom && transcript.hasEarlier && !transcript.olderLoading && transcript.olderError === null && el.scrollTop <= el.clientHeight * 2) requestEarlier()
            }}
          >
            {blank ? (
              <div className={css.hero}>
                <SourceIcon source={source} size={28} />
                <div className={css.heroTitle}>{t('page.new', { name })}</div>
                <div className={css.heroComposer}>{composer}</div>
              </div>
            ) : (
              <>
                <div className={css.view}>
                  {transcript.loading ? <div className={css.center}>{t('page.loading')}</div>
                    : transcript.error !== null && transcript.events.length === 0 ? <div className={cx(css.center, css.error)}>{t('page.error', { error: transcript.error })}</div>
                      : transcript.events.length === 0 && !transcript.hasEarlier ? (
                        <div className={css.hero}>
                          <SourceIcon source={source} size={28} />
                          <div className={css.heroTitle}>{isChild ? childTitle : t('row.untitled')}</div>
                        </div>
                      ) : (
                        <Transcript
                          key={`${transcript.key}:${transcript.childId ?? ''}`}
                          events={transcript.events}
                          t={t}
                          tasks={transcript.tasks ?? []}
                          live={isChild ? transcript.child?.activity === 'running' : transcript.turn !== null && isLive(transcript.turn.status)}
                          policy={transcriptPolicy}
                          onAnswer={isChild ? undefined : answer}
                          onQuestion={isChild ? undefined : answerQuestion}
                          onChoice={isChild ? undefined : text => send(source, { sessionId: session?.id, text, options: launch })}
                          onOpenCompaction={isChild ? undefined : openCompaction}
                          older={{ hasMore: transcript.hasEarlier, partial: transcript.historyPartial, loading: transcript.olderLoading, error: transcript.olderError }}
                          onLoadOlder={requestEarlier}
                        />
                      )}
                  {!isChild && transcript.turn !== null && transcript.turn.status !== 'done' && !turnErrorRendered && (
                    <div className={css.statusRow}><TurnStatus turn={transcript.turn} name={name} source={source} t={t} /></div>
                  )}
                </div>
                <div className={css.composerSeat} ref={seatRef}>
                  {!isChild && sendError !== undefined && !transcript.loading && <div className={css.sendError} role="alert">{sendError}</div>}
                  {isChild ? <SubagentReadOnlyFrame reason={subagentReadOnlyReason(currentChildEntry)} t={t} /> : composer}
                </div>
                {!atTail && (
                  <button
                    type="button"
                    className={css.toBottom}
                    style={{ bottom: (seatRef.current?.offsetHeight ?? 120) + 16 }}
                    aria-label={t('page.toBottom')}
                    onClick={() => {
                      const el = scrollRef.current
                      if (el !== null) el.scrollTop = el.scrollHeight
                      setAtTail(true)
                    }}
                  >
                    <IconChevronDownOutlineRegular size={16} />
                  </button>
                )}
              </>
            )}
          </div>
          {panelShown && (
            <aside className={css.panel} id={panelId} ref={panelRef} aria-label={t('task.panelName')} data-session-panel="">
              <EnvironmentSection cwd={panelCwd} home={home} t={t} />
              {hasSubagentsPanel && (
                <SubagentsPanel
                  key={`${sessionKey}:${transcript.childId ?? 'root'}:subagents`}
                  entries={panelEntries}
                  rootId={panelViewId}
                  currentId={isChild ? undefined : transcript.childId}
                  t={t}
                  onOpen={openSubagentMain}
                  onOpenAside={openSubagentAside}
                />
              )}
              {backgroundTasks.length > 0 && (
                <TasksPanel
                  key={`${sessionKey}:${transcript.childId ?? 'root'}:tasks`}
                  tasks={backgroundTasks}
                  t={t}
                  loadOutput={loadTaskOutput}
                  stopTask={stopTask}
                />
              )}
            </aside>
          )}
        </div>
      </div>
      </div>
      <div className={css.rightbar}>
        <RightSidebar
          sessionKey={sessionKey}
          useSidebar={useAgentSidebar}
          actions={sidebar}
          t={t}
          provider={source}
          sessionId={rootId ?? session?.id}
          cwd={rootRow?.cwd ?? transcript.cwd ?? session?.cwd}
          mcp={mcp}
          compactionSummary={compactionSummary}
          rootId={rootId}
          subagents={lineageEntries}
          loadSubagentTranscript={loadSubagentTranscript}
          transcriptPolicy={transcriptPolicy}
          vscodeAvailable={vscodeAvailable}
        />
      </div>
    </div>
  )
}
