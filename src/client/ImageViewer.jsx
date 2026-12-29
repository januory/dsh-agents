import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './ImageViewer.module.css'

const MIN_SCALE = 1
const MAX_SCALE = 5
const TAP_SLOP = 6
const DOUBLE_TAP_MS = 300
const DOUBLE_TAP_DISTANCE = 30

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function panBounds(image, viewport, scale) {
  if (image === null || viewport === null) return { x: 0, y: 0 }
  const width = viewport.clientWidth
  const height = viewport.clientHeight
  return {
    x: Math.max(0, (image.offsetWidth * scale - width) / 2),
    y: Math.max(0, (image.offsetHeight * scale - height) / 2),
  }
}

function clampTransform(next, image, viewport) {
  const bounds = panBounds(image, viewport, next.scale)
  return {
    scale: next.scale,
    x: clamp(next.x, -bounds.x, bounds.x),
    y: clamp(next.y, -bounds.y, bounds.y),
  }
}

export function ImageViewer({ src, alt, labels, onClose }) {
  const closeRef = useRef(null)
  const restoreRef = useRef(null)
  const viewportRef = useRef(null)
  const imageRef = useRef(null)
  const pointers = useRef(new Map())
  const drag = useRef(null)
  const pinch = useRef(null)
  const lastTap = useRef({ time: 0, x: 0, y: 0 })
  const [transform, setTransform] = useState({ scale: 1, x: 0, y: 0 })
  const transformRef = useRef(transform)
  transformRef.current = transform

  const update = next => {
    const clamped = clampTransform(next, imageRef.current, viewportRef.current)
    transformRef.current = clamped
    setTransform(clamped)
    return clamped
  }

  const zoomAt = (scale, clientX, clientY) => {
    const viewport = viewportRef.current
    if (viewport === null) return
    const rect = viewport.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
    const current = transformRef.current
    const ratio = scale / current.scale
    update({
      scale,
      x: clientX - centerX - (clientX - centerX - current.x) * ratio,
      y: clientY - centerY - (clientY - centerY - current.y) * ratio,
    })
  }

  useEffect(() => {
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    const onKeyDown = event => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') { event.stopPropagation(); onClose() }
      if (event.key === 'Tab') { event.preventDefault(); closeRef.current?.focus() }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      restoreRef.current?.focus()
    }
  }, [onClose])

  useEffect(() => {
    const viewport = viewportRef.current
    if (viewport === null) return
    const onWheel = event => {
      event.preventDefault()
      const current = transformRef.current
      const next = clamp(current.scale * (event.deltaY < 0 ? 1.2 : 1 / 1.2), MIN_SCALE, MAX_SCALE)
      zoomAt(next, event.clientX, event.clientY)
    }
    viewport.addEventListener('wheel', onWheel, { passive: false })
    return () => { viewport.removeEventListener('wheel', onWheel) }
  })

  const onPointerDown = event => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const viewport = viewportRef.current
    if (viewport === null) return
    try { viewport.setPointerCapture(event.pointerId) } catch {}
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pointers.current.size === 1) {
      drag.current = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        x: transformRef.current.x,
        y: transformRef.current.y,
        moved: false,
        outside: event.target === viewport,
      }
      pinch.current = null
    } else if (pointers.current.size === 2) {
      const [first, second] = [...pointers.current.values()]
      const rect = viewport.getBoundingClientRect()
      drag.current = null
      pinch.current = {
        distance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
        midX: (first.x + second.x) / 2,
        midY: (first.y + second.y) / 2,
        centerX: rect.left + rect.width / 2,
        centerY: rect.top + rect.height / 2,
        scale: transformRef.current.scale,
        x: transformRef.current.x,
        y: transformRef.current.y,
      }
    }
  }

  const onPointerMove = event => {
    if (!pointers.current.has(event.pointerId)) return
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pointers.current.size >= 2 && pinch.current !== null) {
      const [first, second] = [...pointers.current.values()]
      const midX = (first.x + second.x) / 2
      const midY = (first.y + second.y) / 2
      const distance = Math.hypot(second.x - first.x, second.y - first.y)
      const gesture = pinch.current
      const scale = clamp(gesture.scale * (distance / gesture.distance), MIN_SCALE, MAX_SCALE)
      const ratio = scale / gesture.scale
      update({
        scale,
        x: midX - gesture.centerX - (gesture.midX - gesture.centerX - gesture.x) * ratio,
        y: midY - gesture.centerY - (gesture.midY - gesture.centerY - gesture.y) * ratio,
      })
      return
    }
    const active = drag.current
    if (active === null || active.id !== event.pointerId) return
    const dx = event.clientX - active.startX
    const dy = event.clientY - active.startY
    if (!active.moved && Math.hypot(dx, dy) > TAP_SLOP) active.moved = true
    if (active.moved && transformRef.current.scale > 1) {
      update({ scale: transformRef.current.scale, x: active.x + dx, y: active.y + dy })
    }
  }

  const finishPointer = event => {
    if (!pointers.current.has(event.pointerId)) return
    pointers.current.delete(event.pointerId)
    if (pinch.current !== null) {
      if (pointers.current.size < 2) {
        pinch.current = null
        const remaining = [...pointers.current.entries()][0]
        if (remaining !== undefined) {
          const [id, point] = remaining
          const current = transformRef.current
          drag.current = { id, startX: point.x, startY: point.y, x: current.x, y: current.y, moved: true, outside: false }
        }
      }
      return
    }
    const active = drag.current
    if (active !== null && active.id === event.pointerId) {
      drag.current = null
      if (active.moved) return
      if (active.outside) { onClose(); return }
      const now = Date.now()
      const previous = lastTap.current
      const isDouble = now - previous.time <= DOUBLE_TAP_MS && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) <= DOUBLE_TAP_DISTANCE
      if (isDouble) {
        lastTap.current = { time: 0, x: 0, y: 0 }
        const current = transformRef.current
        if (current.scale > 1.01) update({ scale: 1, x: 0, y: 0 })
        else zoomAt(2, event.clientX, event.clientY)
      } else {
        lastTap.current = { time: now, x: event.clientX, y: event.clientY }
      }
    }
  }

  const onPointerUp = event => {
    finishPointer(event)
    try { viewportRef.current?.releasePointerCapture(event.pointerId) } catch {}
  }

  const zoomed = transform.scale > 1.01

  return createPortal(
    <div className={css.backdrop} role="dialog" aria-modal="true" aria-label={labels.dialog}>
      <div className={css.stage}>
        <div className={css.mask} aria-hidden="true" />
        <div
          ref={viewportRef}
          className={css.viewport}
          data-zoomed={zoomed ? '' : undefined}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={event => {
            pointers.current.delete(event.pointerId)
            if (pointers.current.size < 2) {
              pinch.current = null
              drag.current = null
            }
          }}
        >
          <img
            ref={imageRef}
            className={css.image}
            src={src}
            alt={alt}
            draggable={false}
            style={{ transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})` }}
            onDragStart={event => event.preventDefault()}
          />
        </div>
        <button ref={closeRef} type="button" className={css.close} aria-label={labels.close} onClick={onClose}>
          <IconCloseOutlineRegular size={16} />
        </button>
      </div>
    </div>,
    document.body,
  )
}
