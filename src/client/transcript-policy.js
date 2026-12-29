export const TRANSCRIPT_VIEW_MODES = ['compact', 'standard', 'detailed', 'verbose']
export const COLLAPSE_TIMINGS = ['completion', 'next-input']
export const FOLDED_REPLIES = ['all', 'final']
export const DEFAULT_TRANSCRIPT_VIEW_MODE = 'detailed'
export const DEFAULT_AGENT_TRANSCRIPT_VIEW_MODE = 'standard'
export const DEFAULT_COLLAPSE_TIMING = 'completion'
export const DEFAULT_FOLDED_REPLIES = 'all'

const POLICIES = {
  compact: {
    mode: 'compact',
    foldCompletedTurns: true,
    stepGrouping: 'collapsed',
    liveProcessDetail: false,
    settledReasoningPreview: false,
    programCallsOpen: false,
  },
  standard: {
    mode: 'standard',
    foldCompletedTurns: true,
    stepGrouping: 'collapsed',
    liveProcessDetail: true,
    settledReasoningPreview: true,
    programCallsOpen: false,
  },
  detailed: {
    mode: 'detailed',
    foldCompletedTurns: true,
    stepGrouping: 'history',
    liveProcessDetail: true,
    settledReasoningPreview: true,
    programCallsOpen: false,
  },
  verbose: {
    mode: 'verbose',
    foldCompletedTurns: false,
    stepGrouping: 'none',
    liveProcessDetail: false,
    settledReasoningPreview: true,
    programCallsOpen: true,
  },
}

const cache = new Map()

/**
 * @param {string} mode
 * @param {string} [collapseTiming]
 * @param {string} [foldedReplies]
 * @returns {{ mode: string, collapseTiming: string, foldedReplies: string, foldCompletedTurns: boolean, stepGrouping: string, liveProcessDetail: boolean, settledReasoningPreview: boolean, programCallsOpen: boolean }}
 */
export function presentationPolicyFor(
  mode,
  collapseTiming = DEFAULT_COLLAPSE_TIMING,
  foldedReplies = DEFAULT_FOLDED_REPLIES,
) {
  const base = POLICIES[mode] ?? POLICIES[DEFAULT_TRANSCRIPT_VIEW_MODE]
  const timing = COLLAPSE_TIMINGS.includes(collapseTiming) ? collapseTiming : DEFAULT_COLLAPSE_TIMING
  const replies = FOLDED_REPLIES.includes(foldedReplies) ? foldedReplies : DEFAULT_FOLDED_REPLIES
  const key = `${base.mode}|${timing}|${replies}`
  let policy = cache.get(key)
  if (policy === undefined) {
    policy = Object.freeze({ ...base, collapseTiming: timing, foldedReplies: replies })
    cache.set(key, policy)
  }
  return policy
}

/**
 * Read dsh's `ui-chat` settings section the same way the shipped Chat client does.
 * @param {object | undefined} section
 * @param {string} [defaultMode]
 * @returns {ReturnType<typeof presentationPolicyFor>}
 */
export function resolveTranscriptPolicy(section, defaultMode = DEFAULT_TRANSCRIPT_VIEW_MODE) {
  const saved = section?.transcriptView
  const mode = saved === 'normal' || saved === 'expanded'
    ? 'detailed'
    : TRANSCRIPT_VIEW_MODES.includes(saved) ? saved : defaultMode
  const collapseTiming = COLLAPSE_TIMINGS.includes(section?.collapseTiming)
    ? section.collapseTiming
    : DEFAULT_COLLAPSE_TIMING
  const foldedReplies = FOLDED_REPLIES.includes(section?.foldedReplies)
    ? section.foldedReplies
    : DEFAULT_FOLDED_REPLIES
  return presentationPolicyFor(mode, collapseTiming, foldedReplies)
}
