import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { IconChevronDownOutlineRegular, IconFlatListOutlineRegular, Tag, Tooltip, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { cx } from './cx.js'
import { SourceIcon } from './SourceIcon.jsx'
import { Composer } from './Composer.jsx'
import { Transcript, TurnStatus } from './Transcript.jsx'
import { TasksPanel } from './Tasks.jsx'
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
  return ref
}

/**
 * The centre-column page for a foreign CLI session: transcript on top, the
 * composer below. It is a root main panel, so it carries no dsh session.
 */
export function ConversationPage(props) {
  const { t, renderFactorySlot, useAgentView, useAgentTranscript, useAgentProviders, useAgentSessions, useAgentSettings, useAgentModels, useAgentSidebar, usePickerDirectoryFlow, send, cancel, answer, answerQuestion, loadTaskOutput, clearTasks, stopTask, showEarlier, open, setSource, setLaunch, addWorkspace, compact, goal, goalGet, mcp, rename, review, command, resumeSession, closeSession, refreshModels, sidebar } = props
  const source = useAgentView(s => s.source)
  const transcript = useAgentTranscript(s => s)
  const providers = useAgentProviders(s => s.list)
  const bucket = useAgentSessions(s => s.byProvider[source])
  const defaults = useAgentSettings(s => s.providers[source])
  const models = useAgentModels(s => s.byProvider[source])
  const session = transcript.session
  // Each session carries its own model and mode; an empty pick keeps the provider default.
  const chosen = useAgentView(s => s.launch[source]?.[session?.id ?? ''])
  const launch = { permissionMode: chosen?.permissionMode || defaults?.permissionMode || '', model: chosen?.model || defaults?.model || '', effort: chosen?.effort || defaults?.effort || '' }
  const provider = providers.find(p => p.id === source)
  const name = provider?.label ?? source
  const isNew = session === null && !transcript.loading
  const busy = transcript.sending || (transcript.turn !== null && isLive(transcript.turn.status))
  const workspaces = useMemo(() => workspaceOptions(bucket), [bucket?.list, bucket?.workspaces])
  const last = transcript.events[transcript.events.length - 1]
  const scrollRef = useStickToBottom(`${transcript.key}:${transcript.events.length}:${last?.text?.length ?? 0}:${last?.output?.length ?? 0}`)
  const [overlay, setOverlay] = useState(null)
  const [atTail, setAtTail] = useState(true)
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
    if (goalSessionId === undefined) { setGoalState(null); return }
    void goalGet(source, goalSessionId).then(answer => {
      if (version !== goalVersion.current) return
      if (answer?.ok !== true) return
      const next = answer.goal ?? null
      setGoalState(current => {
        if (next === null) return current === null ? current : null
        return current !== null && current.objective === next.objective && current.status === next.status ? current : next
      })
    })
  }, [goalGet, source, goalSessionId])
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
  const runningTasks = tasks.filter(task => task.status === 'running').length
  const blank = isNew && transcript.events.length === 0 && !transcript.sending && transcript.error === null
  const sessionKey = `${source}:${session?.id ?? 'new'}`
  const panelShown = tasks.length > 0 && overlay === sessionKey
  const togglePanel = () => setOverlay(current => current === sessionKey ? null : sessionKey)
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
      const toggle = toggleRef.current
      if (toggle === null) return
      const left = toggle.getBoundingClientRect().left - conversation.getBoundingClientRect().left
      conversation.style.setProperty('--dag-panel-left', `${Math.max(8, Math.min(left, conversation.clientWidth - 368))}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(conversation)
    observer.observe(seat)
    return () => observer.disconnect()
  }, [blank, source, overlay, transcript.key])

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
            <div className={css.heading}>
              <div className={css.title} title={title}>{title}</div>
              {session?.live !== undefined && <Tag tone="warning" className={css.liveTag}>{t('row.elsewhere')}</Tag>}
            </div>
            {tasks.length > 0 && (
              <Tooltip label={t(panelShown ? 'task.hidePanel' : 'task.showPanel')} side="bottom" delayMs={400}>
                <button type="button" ref={toggleRef} className={css.headerJobs} aria-expanded={panelShown} aria-label={t('task.headerCount', { n: tasks.length })} onClick={togglePanel}>
                  {runningTasks > 0
                    ? (
                      <svg className={css.jobsSpinner} viewBox="0 0 16 16" width="12" height="12" aria-hidden>
                        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="2" />
                        <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                      </svg>
                    )
                    : <IconFlatListOutlineRegular size={12} />}
                  <span>{t('task.headerCount', { n: tasks.length })}</span>
                </button>
              </Tooltip>
            )}
          </div>
          <div className={css.headerCorner}>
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
              setAtTail(el.scrollHeight - el.scrollTop - el.clientHeight < (seatRef.current?.offsetHeight ?? 0) + 48)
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
                      : transcript.events.length === 0 ? (
                        <div className={css.hero}>
                          <SourceIcon source={source} size={28} />
                          <div className={css.heroTitle}>{t('row.untitled')}</div>
                        </div>
                      ) : (
                        <>
                          {session?.hasEarlier && <div className={css.truncated}>{t('page.truncated')}</div>}
                          <Transcript events={transcript.events} limit={transcript.historyLimit} t={t} tasks={transcript.tasks ?? []} live={transcript.turn !== null && isLive(transcript.turn.status)} onAnswer={answer} onQuestion={answerQuestion} onChoice={text => send(source, { sessionId: session?.id, text, options: launch })} onEarlier={showEarlier} />
                        </>
                      )}
                  {transcript.turn !== null && transcript.turn.status !== 'done' && (
                    <div className={css.statusRow}><TurnStatus turn={transcript.turn} name={name} source={source} t={t} /></div>
                  )}
                </div>
                <div className={css.composerSeat} ref={seatRef}>
                  {sendError !== undefined && !transcript.loading && <div className={css.sendError} role="alert">{sendError}</div>}
                  {composer}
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
            <aside className={css.panel} ref={panelRef} aria-label={t('task.title')}>
              <TasksPanel key={sessionKey} tasks={tasks} t={t} loadOutput={loadTaskOutput} onClear={clearTasks} stopTask={stopTask} />
            </aside>
          )}
        </div>
      </div>
      </div>
      <div className={css.rightbar}>
        <RightSidebar sessionKey={sessionKey} useSidebar={useAgentSidebar} actions={sidebar} t={t} provider={source} sessionId={session?.id} cwd={transcript.cwd ?? session?.cwd} mcp={mcp} />
      </div>
    </div>
  )
}
