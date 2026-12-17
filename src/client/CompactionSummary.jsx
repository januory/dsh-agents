import { useEffect, useState } from 'react'
import { MarkdownText, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import { markdownLabels } from './labels.js'
import css from './CompactionSummary.module.css'

/** dsh SummaryPreview: the checkpoint a compaction wrote for the model, as a Markdown document. */
export function CompactionSummary({ provider, sessionId, boundaryId, summary, t }) {
  const [state, setState] = useState(null)
  useEffect(() => {
    let live = true
    setState(null)
    void summary(provider, sessionId, boundaryId).then(answer => {
      if (live) setState(answer)
    })
    return () => { live = false }
  }, [provider, sessionId, boundaryId, summary])
  if (state === null) {
    return (
      <section className={css.body} aria-label={t('sidebar.tab.compaction')}>
        <TextShimmer active className={css.statusLine}>{t('compaction.loading')}</TextShimmer>
      </section>
    )
  }
  if (state.ok !== true) {
    return (
      <section className={css.body} aria-label={t('sidebar.tab.compaction')}>
        <p className={css.statusLine} role="alert">{state.error === 'notFound' ? t('compaction.notFound') : t('compaction.unavailable')}</p>
      </section>
    )
  }
  return (
    <section className={css.body} aria-label={t('sidebar.tab.compaction')} data-compaction-preview>
      <div className={css.document} data-document-markdown>
        <MarkdownText text={state.markdown} labels={markdownLabels(t)} />
      </div>
    </section>
  )
}
