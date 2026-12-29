import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { extname, join } from 'node:path'
import { harnessHome } from './store.js'

const MIB = 1024 * 1024
const LIMITS = { image: 20 * MIB, audio: 64 * MIB, video: 512 * MIB }
const RETENTION_MS = 24 * 60 * 60 * 1000
const CACHE_LIMIT = 512
const TYPES = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['audio/wav', '.wav'],
  ['audio/mpeg', '.mp3'],
  ['audio/mp4', '.m4a'],
  ['audio/ogg', '.ogg'],
  ['audio/webm', '.weba'],
  ['audio/flac', '.flac'],
  ['audio/aac', '.aac'],
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['video/ogg', '.ogv'],
  ['video/quicktime', '.mov'],
  ['video/x-m4v', '.m4v'],
  ['video/x-matroska', '.mkv'],
])
const ALIASES = new Map([
  ['image/jpg', 'image/jpeg'],
  ['image/pjpeg', 'image/jpeg'],
  ['audio/x-wav', 'audio/wav'],
  ['audio/wave', 'audio/wav'],
  ['audio/vnd.wave', 'audio/wav'],
  ['audio/mp3', 'audio/mpeg'],
  ['audio/x-mp3', 'audio/mpeg'],
  ['audio/x-m4a', 'audio/mp4'],
  ['audio/x-aac', 'audio/aac'],
  ['audio/opus', 'audio/ogg'],
])
const EXT_TYPES = new Map()
for (const [type, ext] of TYPES) if (!EXT_TYPES.has(ext.slice(1))) EXT_TYPES.set(ext.slice(1), type)
const ID_PATTERN = new RegExp(`^[0-9a-f-]{36}\\.(${[...EXT_TYPES.keys()].join('|')})$`)
const storedCache = new Map()

function normalizeMediaType(mediaType) {
  const lower = String(mediaType ?? '').split(';')[0].trim().toLowerCase()
  return ALIASES.get(lower) ?? lower
}

function cacheKey(type, ...parts) {
  return `${uploadsDir()}:${type}:${parts.join(':')}`
}

function cacheStore(key, value) {
  if (storedCache.size >= CACHE_LIMIT) {
    const oldest = storedCache.keys().next().value
    if (oldest !== undefined) storedCache.delete(oldest)
  }
  storedCache.set(key, value)
}

function cacheRead(key) {
  const hit = storedCache.get(key)
  if (hit === undefined) return undefined
  if (existsSync(join(uploadsDir(), hit.id))) return hit
  storedCache.delete(key)
  return undefined
}

export function uploadsDir() {
  return join(harnessHome(), 'agent-cli', 'uploads')
}

export function mediaKind(mediaType) {
  const type = normalizeMediaType(mediaType)
  if (!TYPES.has(type)) return undefined
  return type.slice(0, type.indexOf('/'))
}

export function mediaTypeOfPath(path) {
  if (typeof path !== 'string' || path === '') return undefined
  return EXT_TYPES.get(extname(path).slice(1).toLowerCase())
}

export function uploadPath(id) {
  return ID_PATTERN.test(id) ? join(uploadsDir(), id) : null
}

export function mediaTypeOf(id) {
  const match = /\.([^./]+)$/.exec(String(id ?? ''))
  return match === null ? 'application/octet-stream' : EXT_TYPES.get(match[1].toLowerCase()) ?? 'application/octet-stream'
}

/** Store one uploaded or extracted media blob; prunes uploads nobody sent within a day. */
export function saveUpload(mediaType, bytes) {
  const type = normalizeMediaType(mediaType)
  const ext = TYPES.get(type)
  if (ext === undefined) throw new Error(`unsupported media type: ${mediaType}`)
  const kind = mediaKind(type)
  if (bytes.byteLength === 0 || bytes.byteLength > LIMITS[kind]) throw new Error(`${kind} size out of range: ${bytes.byteLength}`)
  const dir = uploadsDir()
  mkdirSync(dir, { recursive: true })
  const cutoff = Date.now() - RETENTION_MS
  for (const name of readdirSync(dir)) {
    if (!ID_PATTERN.test(name)) continue
    const file = join(dir, name)
    try {
      if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true })
    } catch {}
  }
  const id = `${randomUUID()}${ext}`
  writeFileSync(join(dir, id), bytes)
  return id
}

export function saveDataUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('data:')) return undefined
  const comma = url.indexOf(',')
  if (comma === -1) return undefined
  const header = url.slice(5, comma)
  const data = url.slice(comma + 1)
  const [rawType, ...params] = header.split(';')
  if (!params.some(param => param.toLowerCase() === 'base64') || data === '') return undefined
  const mediaType = normalizeMediaType(rawType)
  if (!TYPES.has(mediaType)) return undefined
  const key = cacheKey(mediaType, createHash('sha1').update(data).digest('hex'))
  const hit = cacheRead(key)
  if (hit !== undefined) return hit
  try {
    const value = { id: saveUpload(mediaType, Buffer.from(data, 'base64')), mediaType }
    cacheStore(key, value)
    return value
  } catch {
    return undefined
  }
}

export function saveLocalMedia(path) {
  if (typeof path !== 'string' || path === '') return undefined
  const mediaType = mediaTypeOfPath(path)
  const kind = mediaKind(mediaType)
  if (kind === undefined) return undefined
  let info
  try {
    info = statSync(path)
    if (!info.isFile() || info.size === 0 || info.size > LIMITS[kind]) return undefined
  } catch {
    return undefined
  }
  const key = cacheKey(mediaType, path, info.size, info.mtimeMs)
  const hit = cacheRead(key)
  if (hit !== undefined) return hit
  try {
    const value = { id: saveUpload(mediaType, readFileSync(path)), mediaType }
    cacheStore(key, value)
    return value
  } catch {
    return undefined
  }
}

export function readUpload(id) {
  const file = uploadPath(id)
  if (file === null || !existsSync(file)) throw new Error(`unknown attachment: ${id}`)
  return { path: file, mediaType: mediaTypeOf(id), bytes: readFileSync(file) }
}
