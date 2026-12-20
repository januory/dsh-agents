export const FOLLOW_THRESHOLD = 25
const SAMPLE_MS = 500
const SCROLL_QUIET_MS = 120

export function scrollMetrics(element) {
  const height = element.clientHeight
  return { top: element.scrollTop, height, floor: Math.max(0, element.scrollHeight - height) }
}

export function clampScrollTop(target, metrics) {
  return Math.max(0, Math.min(metrics.floor, target))
}

export function supportsScrollAnchor() {
  return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('overflow-anchor', 'auto')
}

export function confirmHistoryStart(scroller, edge) {
  if (scroller === null || edge === null || scroller.clientHeight <= 0) return false
  const distance = scroller.getBoundingClientRect().top - edge.getBoundingClientRect().bottom
  return distance <= scroller.clientHeight * 2
}

export function historyConsumptionMode({ scroller, touch, pointer, scrolling, preserving, anchorSupported }) {
  if (touch) return 'touch'
  if (scrolling.size > 0 && (scrolling.size !== 1 || !scrolling.has(scroller))) return 'inner-scroll'
  if (pointer) return 'pointer'
  if (scrolling.size === 0) return scroller.scrollTop <= 0.5 ? 'prepend' : 'preserve'
  if (preserving || !anchorSupported) return 'unavailable'
  return scroller.scrollTop <= 0.5 ? 'prepend' : 'native'
}

export class TranscriptScroll {
  constructor({ transcriptRef, actionsRef, onFollowingChange, onHistoryChange }) {
    this.transcriptRef = transcriptRef
    this.actionsRef = actionsRef
    this.onFollowingChange = onFollowingChange
    this.onHistoryChange = onHistoryChange
    this.scroller = null
    this.list = null
    this.historyEdge = null
    this.following = true
    this.readingPending = false
    this.sampleTimer = null
    this.quietTimer = null
    this.historyFrame = null
    this.historyIntent = 'none'
    this.historyRequested = false
    this.historyScrolling = new Set()
    this.historyTouch = false
    this.historyPointer = false
    this.emittedIntent = 'none'
    this.emittedInputHeld = false
    this.paging = null
    this.pendingApply = null
    this.programmaticTop = null
    this.programmaticInner = null
    this.contentKey = null
    this.disposed = false

    this.onScroll = event => this.handleScroll(event)
    this.onScrollEnd = event => this.handleScrollEnd(event)
    this.onPointerDown = () => {
      this.historyPointer = true
      this.publishHistoryState()
      this.requestHistoryCheck()
    }
    this.onTouchStart = () => {
      this.historyTouch = true
      this.publishHistoryState()
      this.requestHistoryCheck()
    }
    this.onPointerRelease = event => {
      if (event.type === 'pointerup' || event.type === 'pointercancel') this.historyPointer = false
      if (event.type === 'touchend' || event.type === 'touchcancel') {
        this.historyTouch = 'touches' in event && event.touches.length > 0
      }
      this.publishHistoryState()
      this.requestHistoryCheck()
    }
    this.setScroller = this.setScroller.bind(this)
    this.setList = this.setList.bind(this)
    this.setHistoryEdge = this.setHistoryEdge.bind(this)
    this.requestEarlier = this.requestEarlier.bind(this)
    this.returnToBottom = this.returnToBottom.bind(this)
  }

  setScroller(node) {
    if (node === this.scroller) return
    this.releaseScroller()
    this.scroller = node
    if (node === null || this.disposed) return
    this.contentKey = null
    this.hasScrollEnd = 'onscrollend' in node
    node.addEventListener('scroll', this.onScroll, { passive: true, capture: true })
    node.addEventListener('scrollend', this.onScrollEnd, { passive: true, capture: true })
    node.addEventListener('pointerdown', this.onPointerDown, { passive: true, capture: true })
    node.addEventListener('touchstart', this.onTouchStart, { passive: true, capture: true })
    const doc = node.ownerDocument
    for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) {
      doc.addEventListener(type, this.onPointerRelease, true)
    }
  }

  setList(node) {
    this.list = node
  }

  setHistoryEdge(node) {
    this.historyEdge = node
  }

  releaseScroller() {
    const scroller = this.scroller
    this.cancelSample()
    this.cancelQuiet()
    if (this.historyFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.historyFrame)
    this.historyFrame = null
    if (scroller === null) return
    scroller.removeEventListener('scroll', this.onScroll, true)
    scroller.removeEventListener('scrollend', this.onScrollEnd, true)
    scroller.removeEventListener('pointerdown', this.onPointerDown, true)
    scroller.removeEventListener('touchstart', this.onTouchStart, true)
    const doc = scroller.ownerDocument
    for (const type of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) {
      doc.removeEventListener(type, this.onPointerRelease, true)
    }
    this.historyScrolling.clear()
    this.historyTouch = false
    this.historyPointer = false
    this.publishHistoryState()
    this.programmaticTop = null
    this.programmaticInner = null
    this.paging = null
    this.pendingApply = null
  }

  detach() {
    this.disposed = true
    this.releaseScroller()
    this.scroller = null
    this.list = null
    this.historyEdge = null
  }

  setFollowing(value) {
    if (this.following === value) return
    this.following = value
    this.onFollowingChange(value)
  }

  setHistoryIntent(intent) {
    if (this.historyIntent === intent) return
    this.historyIntent = intent
    this.publishHistoryState()
  }

  publishHistoryState() {
    const inputHeld = this.historyTouch || this.historyPointer
    if (this.emittedIntent === this.historyIntent && this.emittedInputHeld === inputHeld) return
    this.emittedIntent = this.historyIntent
    this.emittedInputHeld = inputHeld
    this.onHistoryChange(this.historyIntent !== 'none', inputHeld)
  }

  cancelSample() {
    if (this.sampleTimer !== null) clearTimeout(this.sampleTimer)
    this.sampleTimer = null
    this.readingPending = false
  }

  scheduleSample() {
    this.readingPending = true
    if (this.sampleTimer !== null) return
    this.sampleTimer = setTimeout(() => {
      this.sampleTimer = null
      this.flushSample()
    }, SAMPLE_MS)
  }

  flushSample() {
    if (this.sampleTimer !== null) clearTimeout(this.sampleTimer)
    this.sampleTimer = null
    this.readingPending = false
    if (this.scroller === null) return
    const metrics = scrollMetrics(this.scroller)
    this.setFollowing(metrics.floor - metrics.top <= FOLLOW_THRESHOLD)
    this.requestHistoryCheck()
  }

  cancelQuiet() {
    if (this.quietTimer !== null) clearTimeout(this.quietTimer)
    this.quietTimer = null
  }

  scheduleQuiet() {
    if (this.quietTimer !== null) clearTimeout(this.quietTimer)
    this.quietTimer = setTimeout(() => {
      this.quietTimer = null
      this.historyScrolling.clear()
      this.programmaticInner = null
      const status = this.transcriptRef.current.historyStatus
      if (status === 'pending' || this.historyIntent === 'manual') this.requestHistoryCheck()
    }, SCROLL_QUIET_MS)
  }

  handleScroll(event) {
    const scroller = this.scroller
    if (scroller === null) return
    const target = event.target
    if (target === scroller) {
      if (this.programmaticTop !== null) {
        const same = Math.abs(scroller.scrollTop - this.programmaticTop) <= 0.5
        this.programmaticTop = null
        if (same) return
      }
      this.historyScrolling.add(scroller)
      if (this.hasScrollEnd !== true) this.scheduleQuiet()
      const metrics = scrollMetrics(scroller)
      if (Math.abs(metrics.floor - metrics.top) <= 1) {
        this.cancelSample()
        this.setFollowing(true)
        this.requestHistoryCheck()
        return
      }
      this.scheduleSample()
      return
    }
    if (target?.hasAttribute?.('data-step-process-body') === true) {
      if (this.programmaticInner !== null && this.programmaticInner.el === target
        && Math.abs(target.scrollTop - this.programmaticInner.top) <= 0.5) {
        this.programmaticInner = null
        return
      }
      this.programmaticInner = null
      this.historyScrolling.add(target)
      if (this.hasScrollEnd !== true) this.scheduleQuiet()
    }
  }

  handleScrollEnd(event) {
    const target = event.target
    if (target !== null) this.historyScrolling.delete(target)
    if (target === this.scroller) this.flushSample()
    else this.requestHistoryCheck()
  }

  writeOuter(target) {
    const scroller = this.scroller
    if (scroller === null) return
    scroller.scrollTop = target
    this.programmaticTop = scroller.scrollTop
  }

  returnToBottom() {
    this.cancelSample()
    if (this.historyFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.historyFrame)
    this.historyFrame = null
    this.pendingApply = null
    this.paging = null
    this.setHistoryIntent('none')
    this.setFollowing(true)
    const scroller = this.scroller
    if (scroller === null) return
    this.writeOuter(scrollMetrics(scroller).floor)
  }

  requestEarlier() {
    const transcript = this.transcriptRef.current
    if (!transcript.hasEarlier || transcript.cursor === null) return
    this.cancelSample()
    this.setFollowing(false)
    this.setHistoryIntent('manual')
    if (transcript.historyStatus === 'error') {
      this.historyRequested = true
      this.loadOlder()
    } else this.requestHistoryCheck()
  }

  loadOlder() {
    const result = this.actionsRef.current.loadEarlier()
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      result.catch(() => {
        this.historyRequested = false
        this.setHistoryIntent('none')
      })
    }
  }

  requestHistoryCheck() {
    if (this.disposed) return
    const transcript = this.transcriptRef.current
    if (transcript.historyStatus === 'error') return
    if (this.historyIntent === 'none' && (transcript.historyStatus !== 'idle' || !transcript.hasEarlier || this.following)) return
    if (this.historyFrame !== null) return
    if (typeof requestAnimationFrame !== 'function') {
      this.checkHistory()
      return
    }
    this.historyFrame = requestAnimationFrame(() => {
      this.historyFrame = null
      this.checkHistory()
    })
  }

  checkHistory() {
    if (this.disposed) return
    const transcript = this.transcriptRef.current
    if (transcript.historyStatus === 'error') return
    const scroller = this.scroller
    if (scroller === null) return
    if (transcript.historyStatus === 'pending') {
      if (this.historyIntent === 'none') return
      if (this.following && this.historyIntent === 'auto') {
        this.setHistoryIntent('none')
        return
      }
      if (this.historyIntent === 'manual') {
        this.beginManualPaging()
        this.setFollowing(false)
        this.consumeHistory('preserve')
        return
      }
      this.cancelSample()
      this.setFollowing(false)
      const mode = historyConsumptionMode({
        scroller,
        touch: this.historyTouch,
        pointer: this.historyPointer,
        scrolling: this.historyScrolling,
        preserving: this.paging !== null,
        anchorSupported: supportsScrollAnchor(),
      })
      if (mode === 'touch' || mode === 'inner-scroll') return
      if (mode === 'pointer' || mode === 'unavailable') {
        this.setHistoryIntent('none')
        return
      }
      const hasRows = transcript.events.length > 0
      if (mode === 'prepend') {
        if (!this.beginPaging() && hasRows) {
          this.setHistoryIntent('none')
          return
        }
      } else if (mode === 'preserve') {
        if (!this.beginPreserving()) this.beginPaging()
        if (this.paging === null && hasRows) {
          this.setHistoryIntent('none')
          return
        }
      }
      if (mode === 'preserve') this.setFollowing(false)
      this.consumeHistory(mode)
      return
    }
    if (transcript.historyStatus !== 'idle' || this.historyRequested) return
    if (!transcript.hasEarlier || transcript.cursor === null) return
    if (this.historyIntent !== 'manual' && (this.following || !confirmHistoryStart(scroller, this.historyEdge))) return
    if (this.historyIntent === 'none') this.setHistoryIntent('auto')
    this.historyRequested = true
    this.loadOlder()
  }

  consumeHistory(mode) {
    const anchor = mode === 'native' ? null : this.paging
    this.paging = null
    this.pendingApply = anchor
    this.historyRequested = true
    this.cancelSample()
    this.setFollowing(false)
    let consumed = false
    try {
      consumed = this.actionsRef.current.consumeEarlier()
    } catch {
      consumed = false
    }
    if (!consumed) {
      this.pendingApply = null
      this.historyRequested = false
      return
    }
    this.setHistoryIntent('none')
  }

  beginManualPaging() {
    const scroller = this.scroller
    if (scroller === null) return false
    if (scroller.scrollTop <= 0.5) return this.beginPaging()
    if (this.beginPreserving()) return true
    return this.beginPaging()
  }

  beginPaging() {
    if (this.list === null) return false
    const row = this.list.querySelector('[data-dag-paging-anchor]:not(:empty):not([hidden])')
    if (row === null || row.closest('[hidden]') !== null) return false
    return this.retain(row)
  }

  beginPreserving() {
    const row = this.captureRow()
    return row === null ? false : this.retain(row)
  }

  captureRow() {
    const scroller = this.scroller
    const list = this.list
    if (scroller === null || list === null) return null
    const viewport = scroller.getBoundingClientRect()
    let anchor = null
    const doc = scroller.ownerDocument ?? (typeof document === 'undefined' ? null : document)
    if (typeof doc?.elementsFromPoint === 'function' && viewport.height > 0) {
      const content = list.getBoundingClientRect()
      const left = Math.max(viewport.left, content.left)
      const right = Math.min(viewport.right, content.right)
      const x = left + Math.max(0, right - left) / 2
      for (const element of doc.elementsFromPoint(x, viewport.top + 1)) {
        const row = element.closest('[data-dag-paging-anchor]')
        if (row !== null && list.contains(row) && row.closest('[hidden]') === null) {
          anchor = row
          break
        }
      }
    }
    if (anchor === null) {
      const rows = list.querySelectorAll('[data-dag-paging-anchor]:not(:empty):not([hidden])')
      let low = 0
      let high = rows.length
      while (low < high) {
        const middle = (low + high) >>> 1
        if (rows[middle].getBoundingClientRect().bottom > viewport.top) high = middle
        else low = middle + 1
      }
      let row = rows[low]
      while (row !== undefined && row.closest('[hidden]') !== null) row = rows[++low]
      if (row !== undefined && row.getBoundingClientRect().top >= viewport.bottom) row = undefined
      if (row === undefined) row = rows[0] ?? null
      anchor = row
    }
    return anchor
  }

  retain(row) {
    const paging = this.measurePaging(row)
    if (paging === null) return false
    this.paging = paging
    return true
  }

  measurePaging(row, position, previousGroup) {
    const scroller = this.scroller
    if (scroller === null) return null
    const top = row.getBoundingClientRect().top
    const body = row.closest('[data-step-process-body]')
    const content = body?.querySelector('[data-step-process-content]')
    const group = body === null || content == null ? null : {
      body,
      content,
      top: previousGroup?.top ?? top - body.getBoundingClientRect().top,
    }
    return {
      row,
      key: row.dataset.dagAnchorKey,
      group,
      anchorTop: position?.anchorTop ?? top - scroller.getBoundingClientRect().top,
      scrollTop: position?.scrollTop ?? scroller.scrollTop,
    }
  }

  resolvePaging(paging) {
    if (paging === null || this.scroller === null || this.list === null) return null
    let current = paging
    if (!this.list.contains(current.row)) {
      if (current.key === undefined) return null
      let replacement = null
      for (const row of this.list.querySelectorAll('[data-dag-anchor-key]')) {
        if (row.dataset.dagAnchorKey !== current.key) continue
        if (row.closest('[hidden]') !== null || row.matches(':empty')) continue
        replacement = row
        break
      }
      if (replacement === null) return null
      current = this.measurePaging(replacement, current, current.group)
      if (current === null) return null
    }
    if (current.row.closest('[hidden]') !== null || current.row.matches(':empty')) return null
    return current
  }

  applyPaging(paging) {
    const scroller = this.scroller
    if (scroller === null) return
    const { row, group, anchorTop } = paging
    if (group !== null && group.body.contains(row)) {
      const top = row.getBoundingClientRect().top - group.body.getBoundingClientRect().top
      const metrics = scrollMetrics(group.body)
      const target = clampScrollTop(metrics.top + top - group.top, metrics)
      if (Math.abs(metrics.top - target) > 0.5) {
        group.body.scrollTop = target
        this.programmaticInner = { el: group.body, top: group.body.scrollTop }
      }
    }
    const metrics = scrollMetrics(scroller)
    const top = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    const target = clampScrollTop(metrics.top + top - anchorTop, metrics)
    if (Math.abs(metrics.top - target) > 0.5) this.writeOuter(target)
  }

  onContentCommitted() {
    const scroller = this.scroller
    const transcript = this.transcriptRef.current
    const key = `${transcript.key}:${transcript.childId ?? ''}:${transcript.seq}`
    if (this.contentKey !== key) {
      this.contentKey = key
      this.cancelSample()
      this.cancelQuiet()
      if (this.historyFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.historyFrame)
      this.historyFrame = null
      this.paging = null
      this.pendingApply = null
      this.setHistoryIntent('none')
      this.historyRequested = false
      this.historyScrolling.clear()
      this.historyTouch = false
      this.historyPointer = false
      this.publishHistoryState()
      this.programmaticTop = null
      this.programmaticInner = null
      this.following = true
      this.onFollowingChange(true)
    }
    if (scroller === null) return
    if (this.pendingApply !== null) {
      const paging = this.resolvePaging(this.pendingApply)
      this.pendingApply = null
      if (paging !== null) this.applyPaging(paging)
    } else if (this.following && !this.readingPending) {
      const floor = scrollMetrics(scroller).floor
      if (Math.abs(scroller.scrollTop - floor) > 0.5) this.writeOuter(floor)
    }
    this.historyRequested = false
    if (transcript.historyStatus === 'error' || !transcript.hasEarlier) this.setHistoryIntent('none')
    this.requestHistoryCheck()
  }
}
