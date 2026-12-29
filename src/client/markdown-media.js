const MEDIA_EXTENSIONS = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image',
  wav: 'audio', mp3: 'audio', m4a: 'audio', ogg: 'audio', oga: 'audio', opus: 'audio', flac: 'audio', aac: 'audio', weba: 'audio',
  mp4: 'video', m4v: 'video', mov: 'video', webm: 'video', ogv: 'video', mkv: 'video',
}

const MEDIA_ONLY = /^[\s·|,，、;；/()\-—–>▶•*_~]*$/
const REFERENCE = /(!?)\[([^\]\n]*)\]\(([^)\n]+)\)/g

function baseName(path) {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

function localMediaTarget(destination, cwd) {
  let raw = destination.trim()
  if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1).trim()
  const titled = /^(.*?)\s+["'][^"']*["']$/.exec(raw)
  if (titled !== null) raw = titled[1]
  if (raw.startsWith('file://')) {
    try {
      raw = decodeURIComponent(new URL(raw).pathname)
      if (/^\/[A-Za-z]:\//.test(raw)) raw = raw.slice(1)
    } catch {
      return undefined
    }
  } else {
    try { raw = decodeURIComponent(raw) } catch {}
  }
  const absolute = /^(?:\/(?!\/)|[A-Za-z]:[\\/])/.test(raw)
  const relative = /^\.{1,2}[\\/]/.test(raw)
  if (!absolute && !(relative && typeof cwd === 'string' && cwd !== '')) return undefined
  const extension = /\.([a-z0-9]+)$/i.exec(raw)?.[1]?.toLowerCase()
  const kind = MEDIA_EXTENSIONS[extension]
  if (kind === undefined) return undefined
  return { kind, path: raw }
}

function lineReferences(line, cwd) {
  const references = []
  let offset = 0
  let inCode = false
  let ticks = 0
  for (const part of line.split(/(`+)/)) {
    if (/^`+$/.test(part)) {
      if (!inCode) { inCode = true; ticks = part.length }
      else if (part.length >= ticks) { inCode = false; ticks = 0 }
      offset += part.length
      continue
    }
    if (!inCode) {
      const pattern = new RegExp(REFERENCE.source, 'g')
      let match
      while ((match = pattern.exec(part)) !== null) {
        const target = localMediaTarget(match[3], cwd)
        if (target === undefined) continue
        const name = baseName(target.path)
        references.push({
          start: offset + match.index,
          end: offset + match.index + match[0].length,
          kind: target.kind,
          path: target.path,
          name,
          label: match[2].trim() || name,
        })
      }
    }
    offset += part.length
  }
  return references
}

function mediaItem(reference) {
  return { kind: reference.kind, path: reference.path, name: reference.name, label: reference.label }
}

export function splitMediaMarkdown(text, cwd) {
  if (typeof text !== 'string' || text === '') return []
  const segments = []
  let markdown = ''
  const flush = () => {
    const cleaned = markdown.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '')
    if (cleaned.trim() !== '') segments.push({ type: 'markdown', text: cleaned })
    markdown = ''
  }
  let fence = null
  const lines = text.split('\n')
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      markdown += `${line}\n`
      if (fenceMatch !== null && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.length) fence = null
      continue
    }
    if (fenceMatch !== null) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length }
      markdown += `${line}\n`
      continue
    }
    const references = lineReferences(line, cwd)
    if (references.length === 0) {
      markdown += `${line}\n`
      continue
    }
    let rest = ''
    let previous = 0
    for (const reference of references) {
      rest += line.slice(previous, reference.start)
      previous = reference.end
    }
    rest += line.slice(previous)
    if (MEDIA_ONLY.test(rest)) {
      flush()
      segments.push({ type: 'media', items: references.map(mediaItem) })
      continue
    }
    let cursor = 0
    for (const reference of references) {
      markdown += line.slice(cursor, reference.start)
      flush()
      segments.push({ type: 'media', items: [mediaItem(reference)] })
      cursor = reference.end
    }
    markdown += `${line.slice(cursor)}\n`
  }
  flush()
  return segments
}
