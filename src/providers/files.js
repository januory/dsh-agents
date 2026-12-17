import { closeSync, openSync, readSync, statSync } from 'node:fs'

export function parseLines(text, { dropFirst = false, dropLast = false } = {}) {
  const lines = text.split('\n')
  if (dropFirst) lines.shift()
  if (dropLast) lines.pop()
  const records = []
  for (const line of lines) {
    if (line.trim() === '') continue
    try {
      records.push(JSON.parse(line))
    } catch {
      // A torn tail line from a concurrent writer is not a record.
    }
  }
  return records
}

function readBytes(path, start, length) {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, start + read)
      if (n === 0) break
      read += n
    }
    return read === length ? buffer : buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

export function readRange(path, start, length) {
  return readBytes(path, start, length).toString('utf8')
}

/**
 * First and last records of a JSONL file without loading the whole file.
 * @param {string} path
 * @param {{ headBytes?: number, tailBytes?: number }} [limits]
 */
export function headTail(path, { headBytes = 16 * 1024, tailBytes = 64 * 1024 } = {}) {
  const size = statSync(path).size
  if (size <= headBytes + tailBytes) {
    const records = parseLines(readRange(path, 0, size))
    return { head: records, tail: [], size }
  }
  const head = parseLines(readRange(path, 0, headBytes), { dropLast: true })
  const tail = parseLines(readRange(path, size - tailBytes, tailBytes), { dropFirst: true })
  return { head, tail, size }
}

/**
 * Last records of a JSONL file, bounded by bytes.
 * @param {string} path
 * @param {number} maxBytes
 * @returns {{ records: object[], size: number, hasEarlier: boolean }}
 */
export function tailRecords(path, maxBytes) {
  const size = statSync(path).size
  if (size <= maxBytes) return { records: parseLines(readRange(path, 0, size)), size, hasEarlier: false }
  return { records: parseLines(readRange(path, size - maxBytes, maxBytes), { dropFirst: true }), size, hasEarlier: true }
}

/**
 * Complete JSONL records ending at byte `end`, starting no earlier than
 * `maxBytes` before it, with each record's byte offset. A window that begins
 * mid-line drops that partial line, widening once if the line is that long.
 * @param {string} path
 * @param {{ end?: number, maxBytes: number }} options
 * @returns {{ entries: { record: object, start: number }[], start: number, end: number, size: number }}
 */
export function readJsonlWindow(path, { end, maxBytes }) {
  const size = statSync(path).size
  const stop = Math.max(0, Math.min(end ?? size, size))
  if (stop === 0) return { entries: [], start: 0, end: 0, size }
  let length = Math.min(maxBytes, stop)
  let start = stop - length
  let buffer = Buffer.alloc(0)
  for (;;) {
    buffer = readBytes(path, start, length)
    if (start === 0) break
    if (readBytes(path, start - 1, 1)[0] === 0x0a) break
    const cut = buffer.indexOf(0x0a)
    if (cut !== -1 && start + cut + 1 < stop) {
      start += cut + 1
      buffer = buffer.subarray(cut + 1)
      break
    }
    length = Math.min(stop, length * 2)
    start = stop - length
  }
  const entries = []
  let offset = start
  for (const line of buffer.toString('utf8').split('\n')) {
    const lineStart = offset
    offset += Buffer.byteLength(line) + 1
    if (line.trim() === '') continue
    try {
      entries.push({ record: JSON.parse(line), start: lineStart })
    } catch {
      // A torn line at the read boundary is not a record.
    }
  }
  return { entries, start, end: stop, size }
}

/**
 * Last bytes of a plain-text file (a background task's output log).
 * @param {string} path
 * @param {number} maxBytes
 * @returns {{ text: string, size: number, hasEarlier: boolean }}
 */
export function tailText(path, maxBytes) {
  const size = statSync(path).size
  if (size <= maxBytes) return { text: readRange(path, 0, size), size, hasEarlier: false }
  const text = readRange(path, size - maxBytes, maxBytes)
  const cut = text.indexOf('\n')
  return { text: cut === -1 ? text : text.slice(cut + 1), size, hasEarlier: true }
}
