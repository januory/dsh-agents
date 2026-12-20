import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FOLLOW_THRESHOLD,
  TranscriptScroll,
  clampScrollTop,
  confirmHistoryStart,
  historyConsumptionMode,
  scrollMetrics,
} from '../src/client/transcript-scroll.js'

test('scroll metrics clamp to the real floor', () => {
  const element = { clientHeight: 400, scrollHeight: 1000, scrollTop: 150 }
  const metrics = scrollMetrics(element)
  assert.deepEqual(metrics, { top: 150, height: 400, floor: 600 })
  assert.equal(clampScrollTop(900, metrics), 600)
  assert.equal(clampScrollTop(-20, metrics), 0)
  assert.equal(clampScrollTop(300, metrics), 300)
  assert.equal(scrollMetrics({ clientHeight: 400, scrollHeight: 200, scrollTop: 0 }).floor, 0)
})

test('history start confirms only near the older edge within two viewports', () => {
  const scroller = {
    clientHeight: 400,
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }),
  }
  const edgeAt = bottom => ({ getBoundingClientRect: () => ({ top: bottom, bottom }) })
  assert.equal(confirmHistoryStart(scroller, edgeAt(0)), true)
  assert.equal(confirmHistoryStart(scroller, edgeAt(-800)), true)
  assert.equal(confirmHistoryStart(scroller, edgeAt(-801)), false)
  assert.equal(confirmHistoryStart(scroller, null), false)
  assert.equal(confirmHistoryStart({ ...scroller, clientHeight: 0 }, edgeAt(0)), false)
})

test('history consumption mode mirrors the active input and scroll owners', () => {
  const inner = {}
  const scroller = { scrollTop: 0 }
  const base = { scroller, touch: false, pointer: false, scrolling: new Set(), preserving: false, anchorSupported: true }
  assert.equal(historyConsumptionMode({ ...base, touch: true }), 'touch')
  assert.equal(historyConsumptionMode({ ...base, scrolling: new Set([inner]) }), 'inner-scroll')
  assert.equal(historyConsumptionMode({ ...base, scrolling: new Set([scroller, inner]) }), 'inner-scroll')
  assert.equal(historyConsumptionMode({ ...base, pointer: true }), 'pointer')
  assert.equal(historyConsumptionMode(base), 'prepend')
  assert.equal(historyConsumptionMode({ ...base, scroller: { scrollTop: 40 } }), 'preserve')
  assert.equal(historyConsumptionMode({ ...base, scrolling: new Set([scroller]) }), 'prepend')
  const scrolled = { scrollTop: 40 }
  assert.equal(historyConsumptionMode({ ...base, scroller: scrolled, scrolling: new Set([scrolled]) }), 'native')
  assert.equal(historyConsumptionMode({ ...base, scrolling: new Set([scroller]), preserving: true }), 'unavailable')
  assert.equal(historyConsumptionMode({ ...base, scrolling: new Set([scroller]), anchorSupported: false }), 'unavailable')
  assert.equal(FOLLOW_THRESHOLD, 25)
})

function scrollFixture() {
  const timers = new Map()
  let nextTimer = 1
  const frames = new Map()
  let nextFrame = 1
  const globals = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  }
  globalThis.setTimeout = callback => {
    const id = nextTimer++
    timers.set(id, callback)
    return id
  }
  globalThis.clearTimeout = id => { timers.delete(id) }
  globalThis.requestAnimationFrame = callback => {
    const id = nextFrame++
    frames.set(id, callback)
    return id
  }
  globalThis.cancelAnimationFrame = id => { frames.delete(id) }

  class FakeScroller extends EventTarget {
    constructor(document) {
      super()
      this.ownerDocument = document
      this.clientHeight = 400
      this.height = 1000
      this.top = 0
    }
    get scrollHeight() { return this.height }
    set scrollHeight(value) { this.height = value }
    get scrollTop() { return this.top }
    set scrollTop(value) { this.top = Math.max(0, Math.min(value, Math.max(0, this.height - this.clientHeight))) }
    getBoundingClientRect() { return { top: 0, bottom: this.clientHeight, left: 0, right: 500, width: 500, height: this.clientHeight } }
  }

  const document = new EventTarget()
  const scroller = new FakeScroller(document)
  const edge = { getBoundingClientRect: () => ({ top: -40, bottom: -20 }) }
  const row = {
    dataset: { dagAnchorKey: 'row-1' },
    top: 50,
    hidden: false,
    getBoundingClientRect() { return { top: this.top, bottom: this.top + 40, left: 0, right: 500, width: 500, height: 40 } },
    closest(selector) { return selector === '[hidden]' ? (this.hidden ? this : null) : null },
    matches(selector) { return selector === ':empty' && this.empty === true },
  }
  const list = {
    anchors: [row],
    contains(node) { return this.anchors.includes(node) },
    querySelector(selector) {
      if (selector.includes('paging-anchor')) return this.anchors.find(node => !node.hidden && node.empty !== true) ?? null
      return null
    },
    querySelectorAll(selector) {
      if (selector.includes('paging-anchor')) return this.anchors.filter(node => !node.hidden && node.empty !== true)
      if (selector === '[data-dag-anchor-key]') return this.anchors
      return []
    },
  }
  const transcript = {
    current: {
      key: 'claude:s1',
      childId: null,
      seq: 1,
      events: [{ id: 'row-1' }],
      hasEarlier: true,
      cursor: { offset: 100, aligned: true },
      historyStatus: 'idle',
    },
  }
  const calls = { load: 0, consume: 0, following: [], history: [] }
  const actions = {
    current: {
      loadEarlier: () => { calls.load++ },
      consumeEarlier: () => { calls.consume++; return true },
    },
  }
  const scroll = new TranscriptScroll({
    transcriptRef: transcript,
    actionsRef: actions,
    onFollowingChange: value => { calls.following.push(value) },
    onHistoryChange: (processing, inputHeld) => { calls.history.push([processing, inputHeld]) },
  })
  scroll.setScroller(scroller)
  scroll.setList(list)
  scroll.setHistoryEdge(edge)
  const runFrames = () => {
    while (frames.size > 0) {
      const next = frames.entries().next().value
      frames.delete(next[0])
      next[1](0)
    }
  }
  const runTimers = () => {
    while (timers.size > 0) {
      const next = timers.entries().next().value
      timers.delete(next[0])
      next[1]()
    }
  }
  const restore = () => {
    scroll.detach()
    Object.assign(globalThis, globals)
  }
  return { scroller, row, list, transcript, calls, scroll, runFrames, runTimers, document, restore }
}

test('auto paging loads after the reader settles, stages the page, and keeps the prepended row still', () => {
  const fixture = scrollFixture()
  try {
    const { scroller, row, transcript, calls, scroll, runFrames, runTimers } = fixture
    scroll.onContentCommitted()
    assert.equal(scroller.scrollTop, 600)
    scroller.scrollTop = 0
    scroller.dispatchEvent(new Event('scroll'))
    runTimers()
    assert.equal(calls.load, 0)
    runFrames()
    assert.equal(calls.load, 1)
    assert.deepEqual(calls.history.at(-1), [true, false])

    transcript.current = { ...transcript.current, historyStatus: 'pending' }
    scroll.onContentCommitted()
    runFrames()
    assert.equal(calls.consume, 1)
    assert.deepEqual(calls.history.at(-1), [false, false])

    row.top = 350
    scroller.scrollHeight = 1300
    transcript.current = { ...transcript.current, historyStatus: 'idle', hasEarlier: false }
    scroll.onContentCommitted()
    assert.equal(scroller.scrollTop, 300)
  } finally {
    fixture.restore()
  }
})

test('back to bottom cancels pending consumption when the page arrives', () => {
  const fixture = scrollFixture()
  try {
    const { scroller, transcript, calls, scroll, runFrames } = fixture
    scroll.onContentCommitted()
    scroller.scrollTop = 0
    scroll.requestEarlier()
    runFrames()
    assert.equal(calls.load, 1)
    transcript.current = { ...transcript.current, historyStatus: 'pending' }
    scroll.onContentCommitted()
    scroll.returnToBottom()
    runFrames()
    assert.equal(scroller.scrollTop, 600)
    assert.equal(calls.consume, 0)
    assert.deepEqual(calls.history.at(-1), [false, false])

    scroller.scrollHeight = 1300
    scroll.onContentCommitted()
    runFrames()
    assert.equal(calls.consume, 0)
    assert.equal(scroller.scrollTop, 900)
  } finally {
    fixture.restore()
  }
})

test('an automatic page arriving after the reader reaches the tail waits for a manual click', () => {
  const fixture = scrollFixture()
  try {
    const { scroller, transcript, calls, scroll, runFrames, runTimers } = fixture
    scroll.onContentCommitted()
    scroller.scrollTop = 0
    scroller.dispatchEvent(new Event('scroll'))
    runTimers()
    runFrames()
    assert.equal(calls.load, 1)

    scroller.scrollTop = 600
    scroller.dispatchEvent(new Event('scroll'))
    transcript.current = { ...transcript.current, historyStatus: 'pending' }
    scroll.onContentCommitted()
    runFrames()
    assert.equal(calls.consume, 0)
    assert.deepEqual(calls.history.at(-1), [false, false])

    scroll.requestEarlier()
    runFrames()
    assert.equal(calls.consume, 1)
  } finally {
    fixture.restore()
  }
})
