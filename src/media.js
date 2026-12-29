import { createReadStream, statSync } from 'node:fs'
import { Readable } from 'node:stream'

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'",
}

export function parseRange(header, size) {
  if (typeof header !== 'string') return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null) return null
  const [, startText, endText] = match
  if (startText === '' && endText === '') return null
  if (startText === '') {
    const suffix = Number(endText)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { unsatisfiable: true }
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(startText)
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return { unsatisfiable: true }
  const end = endText === '' ? size - 1 : Math.min(Number(endText), size - 1)
  if (!Number.isSafeInteger(end) || end < start) return { unsatisfiable: true }
  return { start, end }
}

export function serveMedia(request, file, mediaType, { cacheControl = 'private, max-age=0, must-revalidate' } = {}) {
  let info
  try {
    info = statSync(file)
  } catch {
    return new Response(request.method === 'HEAD' ? null : 'not found', { status: 404, headers: BASE_HEADERS })
  }
  if (!info.isFile()) return new Response(request.method === 'HEAD' ? null : 'not a regular file', { status: 403, headers: BASE_HEADERS })
  const size = info.size
  const range = parseRange(request.headers.get('range'), size)
  if (range?.unsatisfiable === true) {
    return new Response(null, {
      status: 416,
      headers: { ...BASE_HEADERS, 'Content-Range': `bytes */${size}`, 'Cache-Control': cacheControl },
    })
  }
  const headers = {
    ...BASE_HEADERS,
    'Content-Type': mediaType,
    'Accept-Ranges': 'bytes',
    'Last-Modified': info.mtime.toUTCString(),
    'Cache-Control': cacheControl,
  }
  if (range !== null) {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`
    headers['Content-Length'] = String(range.end - range.start + 1)
    if (request.method === 'HEAD') return new Response(null, { status: 206, headers })
    return new Response(Readable.toWeb(createReadStream(file, { start: range.start, end: range.end })), { status: 206, headers })
  }
  headers['Content-Length'] = String(size)
  if (request.method === 'HEAD' || size === 0) return new Response(null, { status: 200, headers })
  return new Response(Readable.toWeb(createReadStream(file)), { status: 200, headers })
}
