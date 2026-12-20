import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { TranscriptScroll } from './transcript-scroll.js'

export function useTranscriptScroll({ transcript, contentToken, loadEarlier, consumeEarlier }) {
  const [followingTail, setFollowingTail] = useState(true)
  const [historyState, setHistoryState] = useState({ processing: false, inputHeld: false })
  const transcriptRef = useRef(transcript)
  transcriptRef.current = transcript
  const actionsRef = useRef({ loadEarlier, consumeEarlier })
  actionsRef.current = { loadEarlier, consumeEarlier }
  const [scroll] = useState(() => new TranscriptScroll({
    transcriptRef,
    actionsRef,
    onFollowingChange: setFollowingTail,
    onHistoryChange: (processing, inputHeld) => {
      setHistoryState(prev => (prev.processing === processing && prev.inputHeld === inputHeld ? prev : { processing, inputHeld }))
    },
  }))
  useLayoutEffect(() => {
    scroll.onContentCommitted()
  }, [
    scroll,
    contentToken,
    transcript.events,
    transcript.historyStatus,
    transcript.key,
    transcript.childId,
    transcript.seq,
    transcript.olderLoading,
    transcript.hasEarlier,
    transcript.historyPartial,
  ])
  useEffect(() => () => scroll.detach(), [scroll])
  return {
    scrollRef: scroll.setScroller,
    listRef: scroll.setList,
    historyRef: scroll.setHistoryEdge,
    atTail: followingTail,
    historyProcessing: historyState.processing,
    historyInputHeld: historyState.inputHeld,
    requestEarlier: scroll.requestEarlier,
    returnToBottom: scroll.returnToBottom,
  }
}
