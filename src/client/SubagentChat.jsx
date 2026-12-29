import { useCallback, useEffect, useRef, useState } from 'react'
import { Transcript } from './Transcript.jsx'
import { SubagentReadOnlyFrame } from './Subagents.jsx'
import { mergePageEvents } from './transcript-pages.js'
import { subagentReadOnlyReason } from './subagents.js'
import css from './SubagentChat.module.css'

const POLL_MS = 1500

const EMPTY = {
  loading: true,
  error: null,
  events: [],
  index: {},
  tasks: [],
  usage: null,
  session: null,
  subagent: null,
  cursor: null,
  tailCursor: null,
  olderCount: 0,
  hasEarlier: false,
  historyPartial: false,
  olderLoading: false,
  olderError: null,
}

export function SubagentChat({ provider, rootId, childId, entry, mode, loadTranscript, policy, t }) {
  const [state, setState] = useState(EMPTY)
  const stateRef = useRef(state)
  stateRef.current = state
  const generationRef = useRef(0)
  const pollRef = useRef(0)
  const aliveRef = useRef(true)
  const scrollRef = useRef(null)
  const stickRef = useRef(true)

  const pull = useCallback(async (initial = false) => {
    const generation = generationRef.current
    if (!aliveRef.current || pollRef.current === generation) return
    const current = stateRef.current
    const from = !initial && current.olderCount > 0 && current.tailCursor !== null ? current.tailCursor : null
    pollRef.current = generation
    try {
      const answer = await loadTranscript(provider, rootId, childId, from === null ? undefined : { from })
      if (!aliveRef.current || generation !== generationRef.current) return
      if (!answer.ok) {
        if (stateRef.current.events.length === 0) {
          setState(prev => ({ ...prev, loading: false, error: answer.error ?? 'error' }))
        }
        return
      }
      if (from !== null) {
        if (!Array.isArray(answer.events)) return
        setState(prev => {
          const sameRegion = prev.tailCursor !== null
            && prev.tailCursor.offset === from.offset && prev.tailCursor.aligned === from.aligned
            && answer.cursor !== null && answer.cursor !== undefined
            && answer.cursor.offset === from.offset && answer.cursor.aligned === from.aligned
          if (sameRegion) {
            const merged = mergePageEvents(prev.events.slice(0, prev.olderCount), answer.events)
            return {
              ...prev,
              loading: false,
              error: null,
              events: merged.events,
              index: Object.fromEntries(merged.events.map((event, at) => [event.id, at])),
            }
          }
          return {
            ...prev,
            loading: false,
            error: null,
            events: answer.events,
            index: Object.fromEntries(answer.events.map((event, at) => [event.id, at])),
            cursor: answer.cursor ?? null,
            tailCursor: answer.cursor ?? null,
            olderCount: 0,
            hasEarlier: answer.hasEarlier === true,
            historyPartial: prev.historyPartial || answer.hasEarlier === true,
            olderLoading: false,
            olderError: null,
          }
        })
        return
      }
      const events = Array.isArray(answer.events) ? answer.events : []
      setState(prev => ({
        ...prev,
        loading: false,
        error: null,
        events,
        index: Object.fromEntries(events.map((event, at) => [event.id, at])),
        tasks: Array.isArray(answer.tasks) ? answer.tasks : prev.tasks,
        usage: answer.usage ?? prev.usage,
        session: answer.session ?? prev.session,
        subagent: answer.subagent !== undefined && answer.subagent !== null ? { ...(prev.subagent ?? {}), ...answer.subagent } : prev.subagent,
        cursor: answer.cursor ?? null,
        tailCursor: answer.cursor ?? null,
        olderCount: 0,
        hasEarlier: answer.hasEarlier === true,
        historyPartial: prev.historyPartial || answer.hasEarlier === true,
        olderLoading: false,
        olderError: null,
      }))
    } finally {
      if (pollRef.current === generation) pollRef.current = 0
    }
  }, [childId, loadTranscript, provider, rootId])

  useEffect(() => {
    generationRef.current += 1
    const generation = generationRef.current
    aliveRef.current = true
    pollRef.current = 0
    setState(EMPTY)
    stateRef.current = EMPTY
    void pull(true)
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void pull(false)
    }, POLL_MS)
    return () => {
      clearInterval(timer)
      if (generationRef.current !== generation) return
      aliveRef.current = false
      generationRef.current += 1
      pollRef.current = 0
    }
  }, [pull])

  const eventsLength = state.events.length
  useEffect(() => {
    const el = scrollRef.current
    if (el !== null && stickRef.current) el.scrollTop = el.scrollHeight
  }, [eventsLength])

  const loadEarlier = useCallback(async () => {
    const current = stateRef.current
    if (current.olderLoading || !current.hasEarlier || current.cursor === null) return
    const cursor = current.cursor
    const generation = generationRef.current
    setState(prev => ({ ...prev, olderLoading: true, olderError: null }))
    const answer = await loadTranscript(provider, rootId, childId, { before: cursor })
    if (!aliveRef.current || generation !== generationRef.current) return
    if (!answer.ok) {
      setState(prev => ({ ...prev, olderLoading: false, olderError: answer.error ?? 'error' }))
      return
    }
    setState(prev => {
      if (prev.cursor?.offset !== cursor.offset || prev.cursor?.aligned !== cursor.aligned) return prev
      const page = Array.isArray(answer.events) ? answer.events : []
      const merged = mergePageEvents(page, prev.events, prev.olderCount)
      const next = answer.cursor ?? null
      return {
        ...prev,
        events: merged.events,
        index: Object.fromEntries(merged.events.map((event, at) => [event.id, at])),
        olderCount: merged.olderCount,
        cursor: next !== null ? next : prev.cursor,
        hasEarlier: answer.hasEarlier === true && !(next !== null && next.offset === cursor.offset && next.aligned === cursor.aligned && page.length === 0),
        olderLoading: false,
        olderError: null,
      }
    })
  }, [childId, loadTranscript, provider, rootId])

  const base = state.subagent ?? { id: childId, mode: mode ?? 'unknown', activity: 'inactive' }
  const resolved = entry !== undefined && entry !== null ? { ...base, ...entry } : base
  const live = resolved.activity === 'running'
  return (
    <div className={css.root} data-subagent-chat={childId} data-sidebar-chat="">
      <div
        className={css.scroll}
        ref={scrollRef}
        onScroll={event => {
          const el = event.currentTarget
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        }}
      >
        <div className={css.view}>
          {state.loading && state.events.length === 0
            ? <div className={css.center}>{t('page.loading')}</div>
            : state.error !== null && state.events.length === 0
              ? (
                <div className={css.errorState} role="alert">
                  <span>{t('page.error', { error: state.error })}</span>
                  <button type="button" className={css.retry} onClick={() => { setState(prev => ({ ...prev, loading: true, error: null })); void pull(true) }}>{t('subagent.retry')}</button>
                </div>
              )
              : (
                <Transcript
                  events={state.events}
                  t={t}
                  tasks={state.tasks}
                  live={live}
                  policy={policy}
                  older={{ hasMore: state.hasEarlier, partial: state.historyPartial, loading: state.olderLoading, error: state.olderError }}
                  onLoadOlder={loadEarlier}
                  cwd={state.session?.cwd}
                />
              )}
        </div>
      </div>
      <div className={css.composer}>
        <SubagentReadOnlyFrame reason={subagentReadOnlyReason(resolved)} t={t} />
      </div>
    </div>
  )
}
