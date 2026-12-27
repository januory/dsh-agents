const COMMANDS = [
  { name: 'file', section: 'add', icon: 'paperclip', labelKey: 'palette.file', descKey: 'palette.file.desc', available: () => true },
  { name: 'goal', section: 'add', icon: 'goal', labelKey: 'palette.goal', descKey: 'palette.goal.desc', available: ({ provider }) => provider?.commands?.includes('goal') === true },
  { name: 'plan', section: 'add', icon: 'plan', labelKey: 'palette.plan', descKey: 'palette.plan.desc', available: ({ provider }) => provider?.commands?.includes('plan') === true },
  { name: 'compact', section: 'commands', icon: 'compact', labelKey: 'palette.compact', descKey: 'palette.compact.desc', available: ({ provider }) => provider?.commands?.includes('compact') === true },
  { name: 'rename', section: 'commands', icon: 'edit', labelKey: 'palette.rename', descKey: 'palette.rename.desc', available: ({ provider }) => provider?.commands?.includes('rename') === true },
  { name: 'model', section: 'commands', icon: 'settings', labelKey: 'palette.model', descKey: 'palette.model.desc', insert: '/model ', available: ({ provider }) => provider?.commands?.includes('model') === true },
  { name: 'permissions', section: 'commands', icon: 'sliders', labelKey: 'palette.permissions', descKey: 'palette.permissions.desc', insert: '/permissions ', available: ({ provider }) => provider?.commands?.includes('permissions') === true },
  { name: 'status', section: 'commands', icon: 'info', labelKey: 'palette.status', descKey: 'palette.status.desc', insert: '/status', available: ({ provider }) => provider?.commands?.includes('status') === true },
]

/** The CLI's own catalog, minus the rows that already have a dedicated action. */
export function commandRows({ provider, commands, t }) {
  const rows = COMMANDS.filter(entry => entry.available({ provider })).map(entry => ({
    name: entry.name,
    section: t(`palette.section.${entry.section}`),
    label: t(entry.labelKey),
    description: t(entry.descKey),
    icon: entry.icon,
    ...(entry.insert === undefined ? {} : { insert: entry.insert }),
  }))
  const seen = new Set(rows.map(row => row.name))
  for (const command of commands ?? []) {
    if (seen.has(command.name)) continue
    rows.push({
      name: `/${command.name}`,
      section: t('palette.section.commands'),
      label: `/${command.name}`,
      description: command.description ?? '',
      icon: 'code',
      insert: `/${command.name} `,
    })
  }
  return rows
}

const WORD = /[\p{L}\p{N}_]/u

/** dsh's '/' trigger rule: live at draft start, after whitespace or punctuation; dead inside words and URLs. */
export function detectSlash(draft, caret) {
  for (let i = caret - 1; i >= 0; i--) {
    const ch = draft[i]
    if (/\s/.test(ch)) return null
    if (ch !== '/') continue
    if (i === 0) return { start: i, end: caret, query: draft.slice(i + 1, caret) }
    const prev = draft[i - 1]
    if (/\s/.test(prev)) return { start: i, end: caret, query: draft.slice(i + 1, caret) }
    if (WORD.test(prev) || prev === '/') return null
    if (prev === ':' && i >= 2 && !/\s/.test(draft[i - 2])) return null
    return { start: i, end: caret, query: draft.slice(i + 1, caret) }
  }
  return null
}

export function hitKey(hit) {
  return `${hit.start}:${hit.end}:${hit.query}`
}

export function applyToken(draft, hit) {
  return { text: draft.slice(0, hit.start) + draft.slice(hit.end), caret: hit.start }
}

function subsequence(term, key) {
  let at = 0
  for (const ch of term) {
    at = key.indexOf(ch, at)
    if (at === -1) return false
    at += 1
  }
  return true
}

function termScore(term, key) {
  if (key.startsWith(term)) return 4 + term.length / key.length
  if (key.includes(term)) return 3 + term.length / key.length
  if (subsequence(term, key)) return 2 + term.length / key.length
  return 0
}

/** Empty query keeps the sectioned registry order; a typed query ranks flat over name and label only. */
export function filterRows(rows, query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return rows
  const scored = []
  rows.forEach((row, index) => {
    const keys = [row.name.toLowerCase(), row.label.toLowerCase()]
    let total = 0
    for (const term of terms) {
      const best = Math.max(...keys.map(key => termScore(term, key)))
      if (best === 0) return
      total += best
    }
    scored.push({ row, index, total })
  })
  scored.sort((a, b) => b.total - a.total || a.index - b.index)
  return scored.map(entry => entry.row)
}

/** The goal claim grammar: empty objective views, `clear` clears, anything else sets. */
export function goalClaim(text) {
  const match = /^\/(goal|目标)(?:[ \t]+([\s\S]*))?$/.exec(text)
  if (match === null) return null
  const objective = (match[2] ?? '').trim()
  if (objective === '') return { op: 'get', objective: '' }
  if (/^clear$/i.test(objective)) return { op: 'clear', objective: '' }
  return { op: 'set', objective }
}

export function goalPrefix() {
  return '/goal '
}

/** The CLIs only parse the English command; manual Chinese input is normalized. */
export function goalWire(text) {
  return text.replace(/^\/目标(?=\s|$)/, '/goal')
}

// Codex TUI commands with no app-server surface: the composer answers them
// with what the dsh counterpart is, instead of sending them to the model.
const TUI_ONLY = new Set([
  'presets', 'daybreak', 'ide', 'keymap', 'vim', 'setup-default-sandbox', 'experimental', 'approve',
  'memories', 'import', 'worktree', 'app', 'init', 'recap', 'plan', 'voice', 'raw', 'tui',
  'warnings', 'daemon', 'rc', 'remote', 'statusline', 'theme', 'pets', 'pet', 'feedback', 'test-approval',
  'debug-m-drop', 'debug-m-update',
])

/** Commands the composer runs for a CLI whose transport does not parse them itself. */
export function rpcCommand(text) {
  if (!text.startsWith('/')) return null
  const match = /^\/([^\s/]+)(?:[ \t]+([\s\S]*))?$/.exec(text)
  // No CLI command name carries a `/`, so a first token with one is a path the
  // user means to ask about — send it through as a plain message instead.
  if (match === null) return null
  const raw = match[1]
  const name = raw.toLowerCase()
  const args = (match[2] ?? '').trim()
  if (name === 'compact') return args === '' ? { op: 'compact' } : { op: 'unsupported', name: raw }
  if (name === 'rename' || name === 'title') return { op: 'rename', title: args }
  if (name === 'model') return { op: 'model', arg: args }
  if (name === 'permissions' || name === 'approvals') return { op: 'permissions', arg: args }
  if (name === 'status') return args === '' ? { op: 'status' } : { op: 'unsupported', name: raw }
  if (name === 'pwd' || name === 'cwd') return args === '' ? { op: 'pwd' } : { op: 'unsupported', name: raw }
  if (name === 'new' || name === 'clear') return args === '' ? { op: 'new' } : { op: 'unsupported', name: raw }
  if (name === 'review') return { op: 'review', target: args === '' ? { type: 'uncommittedChanges' } : { type: 'custom', instructions: args } }
  if (name === 'fork') return { op: 'fork' }
  if (name === 'side' || name === 'btw') return { op: 'fork', side: true }
  if (name === 'archive') return { op: 'archive' }
  if (name === 'delete') return { op: 'delete' }
  if (name === 'unarchive') return { op: 'unarchive' }
  if (name === 'skills') return { op: 'skills' }
  if (name === 'apps') return { op: 'apps' }
  if (name === 'plugins') return { op: 'plugins' }
  if (name === 'config' || name === 'debug-config') return { op: 'config' }
  if (name === 'usage') return { op: 'usage' }
  if (name === 'mcp') return { op: 'mcp' }
  if (name === 'hooks') return { op: 'hooks' }
  if (name === 'export') return { op: 'export' }
  if (name === 'diff') return { op: 'diff' }
  if (name === 'copy') return { op: 'copy' }
  if (name === 'ps') return { op: 'ps' }
  if (name === 'stop' || name === 'clean') return { op: 'stop' }
  if (name === 'logout') return { op: 'logout' }
  if (name === 'quit' || name === 'exit') return { op: 'quit' }
  if (name === 'rollout') return { op: 'rollout' }
  if (name === 'cd') return { op: 'cd', arg: args }
  if (name === 'mention') return { op: 'mention' }
  if (name === 'resume') return { op: 'resume', query: args }
  if (name === 'agents' || name === 'subagents') return { op: 'agents' }
  if (TUI_ONLY.has(name)) return { op: 'tui', name }
  return { op: 'unsupported', name: raw }
}
