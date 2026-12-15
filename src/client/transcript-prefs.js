import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { DEFAULT_TRANSCRIPT_VIEW_MODE, presentationPolicyFor, resolveTranscriptPolicy } from './transcript-policy.js'

const DEFAULT_DESKTOP_MODE = 'standard'

/**
 * Live copy of dsh's `ui-chat` work-details preferences. Falls back to the
 * web/desktop defaults until the settings form arrives or when it is absent.
 */
export class TranscriptPrefs {
  constructor(defaultMode = 'dshDesktop' in globalThis ? DEFAULT_DESKTOP_MODE : DEFAULT_TRANSCRIPT_VIEW_MODE) {
    this.defaultMode = defaultMode
    this.form = undefined
    this.unsubscribe = undefined
    this.key = `${defaultMode}|completion|all`
    this.policy = createSnapshotStore(presentationPolicyFor(defaultMode))
  }

  attach(form) {
    this.detach()
    if (form === undefined || form === null) return
    this.form = form
    this.adopt()
    this.unsubscribe = form.subscribe(() => this.adopt())
  }

  detach() {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.form = undefined
  }

  adopt() {
    const section = this.form?.getSnapshot()?.value
    if (section === undefined) return
    const next = resolveTranscriptPolicy(section, this.defaultMode)
    const key = `${next.mode}|${next.collapseTiming}|${next.foldedReplies}`
    if (key === this.key) return
    this.key = key
    this.policy.set(next)
  }
}
