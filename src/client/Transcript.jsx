import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  Button, CodeBlock, DisclosureRow, IconAgentsOutlineRegular, IconApiOutlineRegular, IconBrowseOutlineRegular, IconCheckOutlineMedium, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular,
  IconChevronRightOutlineRegular, IconCloseOutlineMedium, IconCodeOutlineMedium, IconCodeOutlineRegular, IconContextInjectionOutlineRegular, IconEditOutlineMedium, IconEditOutlineRegular,
  IconFilesDiffOutlineMedium, IconGlobeOutlineMedium, IconGlobeOutlineRegular, IconPlanOutlineRegular, IconQuestionOutlineRegular, IconSearchOutlineMedium, IconSearchOutlineRegular,
  IconSparkleRegular, IconThinkOutlineMedium, IconThinkOutlineRegular, IconWarningOutlineMedium, JsonTree, MarkdownText, StateDot, Tag, TerminalBlock, TextShimmer, Tooltip, UserMessageBubble,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { cx } from './cx.js'
import { SourceIcon, sourceColor } from './SourceIcon.jsx'
import { basename, formatRunDuration, jsonLabels, markdownLabels, messageClock, runDuration, taskStatusLabel, terminalLabels } from './labels.js'
import { ImageViewer } from './ImageViewer.jsx'
import { splitMediaMarkdown } from './markdown-media.js'
import { attachmentUrl, localMediaUrl, mediaKind } from './uploads.js'
import { buildTranscript, processTitle, thinkingTitle } from './transcript-groups.js'
import { questionAnswerValues } from './question-answers.js'
import { presentationPolicyFor } from './transcript-policy.js'
import css from './Transcript.module.css'

function startOfLocalDay(at) {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function msUntilNextLocalMidnight(at) {
  const next = new Date(at)
  next.setHours(24, 0, 0, 0)
  return Math.max(next.getTime() - at, 1)
}

function useCalendarDay() {
  const [day, setDay] = useState(() => startOfLocalDay(Date.now()))
  useEffect(() => {
    let timer
    const arm = () => {
      const now = Date.now()
      setDay(startOfLocalDay(now))
      timer = setTimeout(arm, msUntilNextLocalMidnight(now))
    }
    timer = setTimeout(arm, msUntilNextLocalMidnight(Date.now()))
    return () => { clearTimeout(timer) }
  }, [])
  return day
}

const TOOL_ICONS = {
  bash: IconCodeOutlineMedium,
  read: IconFilesDiffOutlineMedium,
  edit: IconEditOutlineMedium,
  search: IconSearchOutlineMedium,
  web: IconGlobeOutlineMedium,
}

function toolKind(name) {
  const n = (name ?? '').toLowerCase()
  if (n === 'bash' || n.includes('shell') || n.includes('exec') || n === 'powershell') return 'bash'
  if (n === 'read' || n === 'viewimage' || n.includes('read')) return 'read'
  if (n === 'edit' || n === 'write' || n === 'multiedit' || n.includes('patch') || n.includes('notebook')) return 'edit'
  if (n === 'grep' || n === 'glob' || n.includes('search') && !n.includes('web')) return 'search'
  if (n.includes('web') || n.includes('fetch') || n.includes('browser')) return 'web'
  return 'other'
}

function langOf(path) {
  const ext = basename(path).split('.').pop()?.toLowerCase() ?? ''
  const map = { ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', mjs: 'javascript', py: 'python', rs: 'rust', go: 'go', rb: 'ruby', java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cs: 'csharp', sh: 'bash', zsh: 'bash', json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', md: 'markdown', css: 'css', scss: 'scss', html: 'html', vue: 'vue', svelte: 'svelte', sql: 'sql', lua: 'lua', php: 'php', xml: 'xml', ini: 'ini', txt: 'text' }
  return map[ext] ?? (ext || undefined)
}

function toolSummary(event) {
  const input = event.input ?? {}
  const kind = toolKind(event.name)
  if (kind === 'bash') return typeof input.command === 'string' ? input.command : event.name
  if (kind === 'read' || kind === 'edit') {
    const change = Array.isArray(event.structured?.changes) ? event.structured.changes[0] : undefined
    const raw = Array.isArray(input.changes) ? input.changes[0] : undefined
    return basename(input.file_path ?? input.path ?? input.filePath ?? change?.path ?? raw?.path ?? '') || event.name
  }
  if (kind === 'search') return String(input.pattern ?? input.query ?? input.path ?? event.name)
  if (kind === 'web') return String(input.url ?? input.query ?? event.name)
  if (event.name === 'TodoWrite') return 'Todo'
  if (event.name === 'Agent' || event.name === 'Task') return String(input.description ?? input.subagent_type ?? event.name)
  return event.name ?? ''
}

function patchToDiff(patch, path) {
  const lines = [`--- a/${path}`, `+++ b/${path}`]
  for (const hunk of patch) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`)
    for (const line of hunk.lines ?? []) lines.push(line)
  }
  return lines.join('\n')
}

function diffTextOf(event) {
  const input = event.input ?? {}
  const structured = event.structured ?? {}
  const path = input.file_path ?? structured.filePath ?? ''
  if (Array.isArray(structured.structuredPatch) && structured.structuredPatch.length > 0) return patchToDiff(structured.structuredPatch, path)
  if (Array.isArray(structured.changes)) {
    return structured.changes.map(change => {
      const diff = change.diff ?? ''
      if (diff.startsWith('---') || diff.includes('@@')) {
        return diff.startsWith('---') ? diff : `--- a/${change.path}\n+++ b/${change.path}\n${diff}`
      }
      const type = typeof change.kind === 'string' ? change.kind : change.kind?.type
      const body = diff === '' ? '' : diff.endsWith('\n') ? diff.slice(0, -1) : diff
      const lines = body === '' ? [] : body.split('\n')
      if (type === 'add') return `--- /dev/null\n+++ b/${change.path}${lines.length === 0 ? '' : `\n${lines.map(line => `+${line}`).join('\n')}`}`
      if (type === 'delete') return `--- a/${change.path}\n+++ /dev/null${lines.length === 0 ? '' : `\n${lines.map(line => `-${line}`).join('\n')}`}`
      return `--- a/${change.path}\n+++ b/${change.path}\n${diff}`
    }).join('\n')
  }
  if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    return [`--- a/${path}`, `+++ b/${path}`, ...input.old_string.split('\n').map(l => `-${l}`), ...input.new_string.split('\n').map(l => `+${l}`)].join('\n')
  }
  if (typeof input.content === 'string') return input.content
  return ''
}

// dsh's lone-image rule: long edge 240px, aspect clamped to [0.25, 4], never upscaled.
function singleFit({ width, height }) {
  const natural = width / height
  const ratio = Math.min(4, Math.max(0.25, natural))
  const box = ratio >= 1 ? { width: 240, height: 240 / ratio } : { width: 240 * ratio, height: 240 }
  const scale = Math.min(1, width / box.width, height / box.height)
  return {
    width: Math.max(1, Math.round(box.width * scale)),
    height: Math.max(1, Math.round(box.height * scale)),
    objectPosition: natural < 0.25 ? 'center top' : natural > 4 ? 'left center' : 'center',
  }
}

function UserImage({ id, single, t }) {
  const src = attachmentUrl(id)
  const [size, setSize] = useState(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const fit = single ? (size === null ? { width: 240, height: 240, objectPosition: 'center' } : singleFit(size)) : null
  return (
    <>
      <button
        type="button"
        className={css.imageFrame}
        style={fit === null ? undefined : { width: fit.width, height: fit.height }}
        title={t('image.openOriginal')}
        aria-label={t('image.openOriginal')}
        disabled={failed}
        onClick={() => setOpen(true)}
      >
        {failed ? <span className={css.imageFailed}>{t('image.loadFailed')}</span>
          : <img src={src} alt={t('image.label')} style={fit === null ? undefined : { objectPosition: fit.objectPosition }} onLoad={event => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} onError={() => setFailed(true)} />}
      </button>
      {open && <ImageViewer src={src} alt={t('image.original')} labels={{ dialog: t('image.preview'), close: t('image.closePreview') }} onClose={() => setOpen(false)} />}
    </>
  )
}

function MediaPlayer({ media, t }) {
  const kind = mediaKind(media.mediaType) ?? media.kind
  const src = media.src ?? attachmentUrl(media.id)
  const [failed, setFailed] = useState(false)
  if (kind !== 'audio' && kind !== 'video') return null
  const label = media.label || t(kind === 'video' ? 'media.video' : 'media.audio')
  return (
    <figure className={cx(css.mediaCard, kind === 'audio' ? css.audioCard : css.videoCard)}>
      {failed
        ? <span className={css.mediaFailed}>{t('media.loadFailed')}</span>
        : kind === 'audio'
          ? <audio className={css.audioPlayer} controls preload="metadata" src={src} aria-label={label} onError={() => setFailed(true)} />
          : <video className={css.videoPlayer} controls playsInline preload="metadata" src={src} aria-label={label} onError={() => setFailed(true)} />}
      {media.label ? <figcaption className={css.mediaCaption}>{media.label}</figcaption> : null}
    </figure>
  )
}

function LocalMarkdownMedia({ item, cwd, t }) {
  const src = localMediaUrl(item.path, cwd)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  if (item.kind === 'image') {
    return (
      <>
        <button
          type="button"
          className={css.mediaImageFrame}
          title={t('image.openOriginal')}
          aria-label={item.label || t('image.openOriginal')}
          disabled={failed}
          onClick={() => setOpen(true)}
        >
          {failed
            ? <span className={css.mediaFailed}>{t('image.loadFailed')}</span>
            : <img src={src} alt={item.label || t('image.label')} loading="lazy" onError={() => setFailed(true)} />}
        </button>
        {open && <ImageViewer src={src} alt={item.label || t('image.original')} labels={{ dialog: t('image.preview'), close: t('image.closePreview') }} onClose={() => setOpen(false)} />}
      </>
    )
  }
  return <MediaPlayer media={{ ...item, mediaType: item.kind, src }} t={t} />
}

const UserItem = memo(function UserItem({ event, t, clockNow }) {
  const images = event.images ?? []
  const media = event.media ?? []
  const time = Number.isFinite(event.ts) ? event.ts : undefined
  return (
    <div className={css.userRow}>
      <div className={css.userStack}>
        {images.length > 0 && (
          <div className={css.userImages}>
            {images.map(image => <UserImage key={image.id} id={image.id} single={images.length === 1} t={t} />)}
          </div>
        )}
        {media.length > 0 && (
          <div className={css.userMedia}>
            {media.map((item, index) => <MediaPlayer key={mediaKey(item, index)} media={item} t={t} />)}
          </div>
        )}
        {event.imageCount > 0 && <div className={css.userImages}><Tag tone="quiet">{t('image.count', { n: event.imageCount })}</Tag></div>}
        {event.mediaCount > 0 && <div className={css.userImages}><Tag tone="quiet">{t('media.count', { n: event.mediaCount })}</Tag></div>}
        {(event.text ?? '') !== '' && <UserMessageBubble className={css.userBubble}>{event.text}</UserMessageBubble>}
      </div>
      {time !== undefined && (
        <div className={css.userActions}>
          <time className={css.userTime} dateTime={new Date(time).toISOString()}>{messageClock(time, t, clockNow)}</time>
        </div>
      )}
    </div>
  )
})

function mediaKey(item, index) {
  return item.id ?? `${item.path ?? item.mediaType ?? 'media'}:${index}`
}

const AssistantItem = memo(function AssistantItem({ event, t, cwd }) {
  const text = event.text ?? ''
  const labels = markdownLabels(t)
  const segments = splitMediaMarkdown(text, cwd)
  if (!segments.some(segment => segment.type === 'media')) {
    return (
      <div className={cx(css.assistantRow, event.commentary && css.commentary)}>
        <MarkdownText text={text} streaming={event.done === false} labels={labels} />
      </div>
    )
  }
  return (
    <div className={cx(css.assistantRow, event.commentary && css.commentary)}>
      {segments.map((segment, index) => segment.type === 'markdown'
        ? <MarkdownText key={`md:${index}`} text={segment.text} streaming={event.done === false} labels={labels} />
        : (
          <div key={`media:${index}`} className={css.assistantMedia}>
            {segment.items.map((item, itemIndex) => (
              <LocalMarkdownMedia key={`${item.path}:${itemIndex}`} item={item} cwd={cwd} t={t} />
            ))}
          </div>
        ))}
    </div>
  )
})

function firstLine(text) {
  const newline = text.indexOf('\n')
  return newline === -1 ? text : text.slice(0, newline)
}

function latestCompletedParagraphFirstLine(text) {
  let summary = ''
  let paragraphStart = 0
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g
  while (true) {
    const nextParagraph = separator.exec(text)
    const paragraphEnd = nextParagraph === null ? text.length : nextParagraph.index + nextParagraph[0].indexOf('\n')
    const newline = text.indexOf('\n', paragraphStart)
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim()
      if (candidate !== '') summary = candidate
    }
    if (nextParagraph === null) return summary
    paragraphStart = nextParagraph.index + nextParagraph[0].length
  }
}

const ThinkingItem = memo(function ThinkingItem({ event, t, preview }) {
  const running = event.done === false
  const [manual, setManual] = useState(null)
  const block = useRef(event.id)
  if (block.current !== event.id) {
    block.current = event.id
    setManual(null)
  }
  const open = manual ?? false
  const text = event.text ?? ''
  const summary = (running ? latestCompletedParagraphFirstLine(text) : firstLine(text)).replaceAll('**', '')
  const showPreview = !open && summary !== '' && (running || preview)
  return (
    <div className={css.reasonRoot} data-expanded={open || undefined}>
      {running && <span className={css.visuallyHidden}>{t('tool.running')}</span>}
      <DisclosureRow
        icon={<IconThinkOutlineMedium size={14} />}
        title={t('thinking.title')}
        open={open}
        expandable
        expandOnRowClick
        running={running}
        onToggle={() => setManual(!open)}
        className={css.disclosure}
        collapsedContent={showPreview ? (
          <>
            <span className={css.reasonSeparator} aria-hidden />
            <span className={css.reasonSummary} data-streaming={running || undefined}>
              <span className={css.reasonSummaryText}>{summary}</span>
            </span>
          </>
        ) : undefined}
      >
        <div className={css.disclosureContent}>
          <MarkdownText text={text} streaming={running} variant="compact" labels={markdownLabels(t)} />
        </div>
      </DisclosureRow>
    </div>
  )
})

const NoticeItem = memo(function NoticeItem({ event }) {
  return <div className={css.noticeRow}>{event.text}</div>
})

function contextMeta(event) {
  const hook = typeof event.hookName === 'string' && event.hookName.trim() !== ''
    ? event.hookName.trim()
    : typeof event.hookEvent === 'string' ? event.hookEvent.trim() : ''
  if (/<hindsight_[a-z_]+>/i.test(event.text ?? '')) return { producer: 'Hindsight', summary: hook === 'Hindsight' ? '' : hook }
  return { producer: hook, summary: '' }
}

const ContextItem = memo(function ContextItem({ event, t }) {
  const [open, setOpen] = useState(false)
  const { producer, summary } = contextMeta(event)
  const collapsedContent = producer === '' && summary === '' ? undefined : (
    <>
      {producer !== '' && (
        <>
          <span className={css.contextSep} aria-hidden />
          <span className={css.contextSource}>{producer}</span>
        </>
      )}
      {summary !== '' && (
        <>
          <span className={css.contextSep} aria-hidden />
          <span className={css.contextSummary}>{summary}</span>
        </>
      )}
    </>
  )
  return (
    <DisclosureRow
      className={css.contextRoot}
      icon={<IconContextInjectionOutlineRegular size={14} />}
      chevronClassName={css.contextChevron}
      title={t('message.contextInjection')}
      collapsedContent={collapsedContent}
      keepContentWhenOpen
      open={open}
      expandable
      expandOnRowClick
      onToggle={() => setOpen(!open)}
    >
      <div className={css.contextBody} data-context-injection-body>
        <pre className={css.contextText}>{event.text}</pre>
      </div>
    </DisclosureRow>
  )
})

const ToolItem = memo(function ToolItem({ event, t, task }) {
  const [manual, setManual] = useState(null)
  const kind = toolKind(event.name)
  const Icon = TOOL_ICONS[kind] ?? IconCodeOutlineMedium
  const running = event.status === 'running'
  const failed = event.status === 'error' || event.isError === true
  const summary = toolSummary(event)
  const input = event.input ?? {}
  const size = !failed && typeof event.contentBytes === 'number'
    ? t('tool.contentSize', { kilobytes: Math.ceil(event.contentBytes / 1024) })
    : undefined
  const background = kind === 'bash' && (task?.background === true || input.run_in_background === true)
  const output = event.output ?? (typeof event.inputText === 'string' ? event.inputText : '')
  const diff = kind === 'edit' ? diffTextOf(event) : ''
  const images = event.images ?? []
  const media = event.media ?? []
  const hasMedia = images.length > 0 || media.length > 0
  // Image reads open so the preview is visible; a manual toggle wins.
  const open = manual ?? hasMedia
  const thumbs = hasMedia ? (
    <div className={css.toolMedia}>
      {images.length > 0 && (
        <div className={css.toolImages}>
          {images.map(image => <UserImage key={image.id} id={image.id} single={images.length === 1} t={t} />)}
        </div>
      )}
      {media.map((item, index) => <MediaPlayer key={mediaKey(item, index)} media={item} t={t} />)}
    </div>
  ) : null
  let body
  if (kind === 'bash') {
    body = <TerminalBlock command={String(input.command ?? '')} cwd={typeof input.cwd === 'string' ? input.cwd : undefined} output={output} exitCode={event.exitCode} running={running} background={background} labels={terminalLabels(t)} maxLines={12} />
  } else if (diff !== '') {
    body = <CodeBlock code={diff} lang={kind === 'edit' && typeof input.content === 'string' && !event.structured ? langOf(input.file_path) : 'diff'} diff={!(typeof input.content === 'string' && !event.structured)} copyLabel={t('copy')} copiedLabel={t('copied')} />
  } else if (kind === 'read' && output !== '' && !hasMedia) {
    body = <CodeBlock code={output} lang={langOf(input.file_path ?? input.path)} lineNumbers copyLabel={t('copy')} copiedLabel={t('copied')} />
  } else {
    body = (
      <div className={css.genericTool}>
        {input !== null && typeof input === 'object' && Object.keys(input).length > 0 && <JsonTree data={input} label={t('tool.input')} labels={jsonLabels(t)} collapsedStringLines={4} />}
        {output !== '' && !hasMedia && <CodeBlock code={output} copyLabel={t('copy')} copiedLabel={t('copied')} />}
        {output === '' && !hasMedia && !running && <div className={css.muted}>{t('tool.noOutput')}</div>}
      </div>
    )
  }
  return (
    <DisclosureRow
      icon={<Icon size={14} />}
      title={summary}
      collapsedContent={size === undefined ? undefined : (
        <>
          <span className={css.toolSep} aria-hidden />
          <span className={css.toolSize}>{size}</span>
        </>
      )}
      open={open}
      expandable
      expandOnRowClick
      running={running}
      onToggle={() => setManual(!open)}
      className={cx(css.disclosure, failed && css.failed)}
      rowClassName={css.toolRow}
      titleClassName={kind === 'bash' ? css.mono : undefined}
      headerAccessory={task !== undefined ? <Tag tone={task.status === 'failed' ? 'danger' : task.status === 'running' || task.status === 'completed' ? 'quiet' : 'warning'}>{taskStatusLabel(task, t)}</Tag>
        : failed ? <Tag tone="danger">{t('tool.error')}</Tag> : event.exitCode !== undefined && event.exitCode !== 0 ? <Tag tone="warning">{t('tool.exitCode', { code: event.exitCode })}</Tag> : undefined}
    >
      <div className={css.disclosureContent}>{thumbs}{body}</div>
    </DisclosureRow>
  )
})

const ApprovalItem = memo(function ApprovalItem({ event, t, onAnswer }) {
  const pending = event.status === 'running'
  const input = event.input ?? {}
  const preview = typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2)
  const decisionLabel = event.decision === 'deny' ? t('approval.denied') : event.decision === 'allow_session' ? t('approval.approvedSession') : t('approval.approved')
  return (
    <div className={cx(css.approval, !pending && css.approvalResolved)} role={pending ? 'alertdialog' : undefined} aria-label={t('approval.title', { name: event.name ?? '' })}>
      <div className={css.approvalHead}>
        <IconWarningOutlineMedium size={14} />
        <span className={css.approvalTitle}>{t('approval.title', { name: event.name ?? '' })}</span>
        {!pending && <Tag tone={event.decision === 'deny' ? 'danger' : 'success'}>{decisionLabel}</Tag>}
      </div>
      {event.message && <div className={css.approvalReason}>{event.message}</div>}
      <pre className={css.approvalPreview}>{preview}</pre>
      {pending && (
        <div className={css.approvalActions}>
          <Button variant="primary" size="sm" icon={<IconCheckOutlineMedium size={14} />} onClick={() => onAnswer(event.requestId, 'allow')}>{t('approval.allow')}</Button>
          {(event.options ?? []).includes('allow_session') && <Button variant="outline" size="sm" onClick={() => onAnswer(event.requestId, 'allow_session')}>{t('approval.allowSession')}</Button>}
          <Button variant="outline" size="sm" className={css.danger} icon={<IconCloseOutlineMedium size={14} />} onClick={() => onAnswer(event.requestId, 'deny')}>{t('approval.deny')}</Button>
        </div>
      )}
    </div>
  )
})

function ErrorItem({ event }) {
  return (
    <div className={css.errorRow}>
      <IconWarningOutlineMedium size={14} />
      <span>{event.message}</span>
    </div>
  )
}

function TurnErrorItem({ message }) {
  return (
    <div className={cx(css.status, css.statusError)} role="status">
      <StateDot state="error" />
      <span className={css.statusText}>{message}</span>
    </div>
  )
}

/** dsh CommandStatusRow: automatic compaction while it runs or after it failed. */
function CompactProgress({ event, t }) {
  const error = event.status === 'error'
  const summary = error
    ? (typeof event.error === 'string' && event.error.trim() !== '' ? event.error : t('turn.compact.failed'))
    : t('turn.compact.running')
  return (
    <div className={css.compactRow} data-state={event.status} data-compaction-progress>
      {!error && <span className={css.visuallyHidden}>{t('row.running')}</span>}
      <div className={css.compactProgress}>
        <span className={css.compactLeading} aria-hidden>
          <span className={css.compactContextIcon}><IconApiOutlineRegular /></span>
        </span>
        <span className={css.compactTitle}>{t('turn.compact.command')}</span>
        <span className={css.compactSep} aria-hidden />
        <span className={css.compactSummary} data-error={error || undefined}>
          {error ? summary : <TextShimmer active>{summary}</TextShimmer>}
        </span>
      </div>
    </div>
  )
}

/** dsh CompactionItem: a row that opens the checkpoint summary in the sidebar. */
function CompactItem({ event, t, onOpenCompaction }) {
  return (
    <div className={css.compactRow}>
      <Tooltip label={t('turn.compact.open')} side="top" portal delayMs={200}>
        <button type="button" className={css.compactButton} onClick={() => onOpenCompaction(event.id)}>
          <span className={css.compactLeading} aria-hidden>
            <span className={css.compactContextIcon}><IconApiOutlineRegular /></span>
            <span className={css.compactOpenIcon}><IconChevronRightOutlineRegular /></span>
          </span>
          <span className={css.compactTitle}>{event.manual === true ? t('turn.compact.command') : t('turn.compact')}</span>
          <span className={css.compactSep} aria-hidden />
          <span className={css.compactSummary}>{t('turn.compact.landed')}</span>
        </button>
      </Tooltip>
    </div>
  )
}

/** dsh QuestionReplyView: the answered batch rests in a user bubble, question above answer. */
function QuestionReply({ event, sent, t }) {
  const questions = event.questions ?? []
  const answers = event.async === true ? sent ?? [] : event.answers ?? []
  return (
    <div className={css.userRow}>
      <div className={css.userStack}>
        <UserMessageBubble className={css.questionReply} role="group" aria-label={t('question.title')}>
          <dl className={css.questionReplyList}>
            {questions.map((q, i) => {
              const values = questionAnswerValues(answers[i])
              return (
                <div key={q.key ?? i}>
                  <dt className={css.questionReplyQuestion}>
                    {q.header && q.header !== q.question && <span className={css.questionReplyHeader}>{q.header}</span>}
                    <span>{q.question}</span>
                  </dt>
                  <dd className={css.questionReplyAnswer}>{values.length === 0 ? t('question.skipped') : values.join(', ')}</dd>
                </div>
              )
            })}
          </dl>
        </UserMessageBubble>
      </div>
    </div>
  )
}

const QuestionItem = memo(function QuestionItem({ event, t, onQuestion, onChoice }) {
  const questions = event.questions ?? []
  const [sent, setSent] = useState(null)
  const pending = event.async === true ? sent === null : event.status === 'running'
  const [selected, setSelected] = useState(() => questions.map(() => []))
  const [custom, setCustom] = useState(() => questions.map(() => ''))
  const answersFor = i => {
    const text = custom[i].trim()
    if (text !== '') return questions[i].multiSelect ? [...selected[i], text] : [text]
    return selected[i]
  }
  const complete = questions.every((q, i) => answersFor(i).length > 0)
  const toggle = (i, label) => {
    setSelected(prev => prev.map((list, j) => {
      if (j !== i) return list
      if (questions[i].multiSelect) return list.includes(label) ? list.filter(x => x !== label) : [...list, label]
      return list.includes(label) ? [] : [label]
    }))
    if (!questions[i].multiSelect) setCustom(prev => prev.map((c, j) => (j === i ? '' : c)))
  }
  const submit = async answers => {
    if (event.async !== true) { onQuestion(event.requestId, answers); return }
    const text = answers.map(list => list.join(', ')).filter(answer => answer !== '').join('\n')
    if (text.trim() === '' || onChoice === undefined) return
    const answer = await onChoice(text)
    if (answer?.ok === false) return
    setSent(answers)
  }
  if (!pending) return <QuestionReply event={event} sent={sent} t={t} />
  return (
    <div className={css.question} role="alertdialog" aria-label={t('question.title')}>
      {questions.map((q, i) => (
        <div key={q.key ?? i} className={css.questionBlock}>
          {q.header && <div className={css.questionEyebrow}>{q.header}</div>}
          <div className={css.questionTitle}>{q.question}</div>
          <div className={css.questionOptions}>
            {(q.options ?? []).map((opt, oi) => {
              const on = selected[i].includes(opt.label)
              return (
                <div key={opt.label} className={cx(css.questionOptionRow, on && css.questionOptionSelected)}>
                  <button type="button" className={css.questionOption} onClick={() => toggle(i, opt.label)}>
                    {q.multiSelect
                      ? <span className={cx(css.questionCheckbox, on && css.questionCheckboxChecked)} aria-hidden>{on && <IconCheckOutlineMedium size={12} />}</span>
                      : <span className={css.questionNumber} aria-hidden>{oi + 1}</span>}
                    <span className={css.questionCopy}>
                      <span className={css.questionLabel}>{opt.label}</span>
                      {opt.description && <span className={css.questionDesc}>{opt.description}</span>}
                    </span>
                  </button>
                </div>
              )
            })}
            <div className={cx(css.questionOptionRow, css.questionCustomRow, custom[i].trim() !== '' && css.questionOptionSelected)}>
              <span className={cx(css.questionCheckbox, custom[i].trim() !== '' && css.questionCheckboxChecked)} aria-hidden>{custom[i].trim() !== '' && <IconCheckOutlineMedium size={12} />}</span>
              <input
                className={css.questionCustom}
                value={custom[i]}
                placeholder={t('question.other')}
                aria-label={t('question.other')}
                onChange={e => {
                  const v = e.target.value
                  setCustom(prev => prev.map((c, j) => (j === i ? v : c)))
                  if (!questions[i].multiSelect && v.trim() !== '') setSelected(prev => prev.map((list, j) => (j === i ? [] : list)))
                }}
              />
            </div>
          </div>
        </div>
      ))}
      <div className={css.questionFooter}>
        <Button variant="primary" size="sm" disabled={!complete} onClick={() => submit(questions.map((q, i) => answersFor(i)))}>{t('question.submit')}</Button>
        {event.async !== true && <Button variant="outline" size="sm" onClick={() => submit(questions.map(() => []))}>{t('question.skip')}</Button>}
      </div>
    </div>
  )
})

export function TranscriptItem({ event, t, task, policy, onAnswer, onQuestion, onChoice, onOpenCompaction, clockNow, cwd }) {
  switch (event.type) {
    case 'user': return <UserItem event={event} t={t} clockNow={clockNow} />
    case 'assistant': return <AssistantItem event={event} t={t} cwd={cwd} />
    case 'thinking': return <ThinkingItem event={event} t={t} preview={policy?.settledReasoningPreview === true} />
    case 'notice': return <NoticeItem event={event} />
    case 'context': return <ContextItem event={event} t={t} />
    case 'tool': return <ToolItem event={event} t={t} task={task} />
    case 'approval': return <ApprovalItem event={event} t={t} onAnswer={onAnswer} />
    case 'question': return <QuestionItem event={event} t={t} onQuestion={onQuestion} onChoice={onChoice} />
    case 'error': return event.turnError === true ? <TurnErrorItem message={event.message} /> : <ErrorItem event={event} />
    case 'turn': return event.reason === 'compact' ? <CompactItem event={event} t={t} onOpenCompaction={onOpenCompaction} /> : null
    case 'compaction': return <CompactProgress event={event} t={t} />
    default: return null
  }
}

function flowKind(event) {
  if (event.type === 'turn' || event.type === 'compaction') return 'compact'
  return event.type
}

const PROCESS_ICONS = {
  thinking: <IconThinkOutlineRegular />,
  read: <IconBrowseOutlineRegular size={14} />,
  readImage: <IconBrowseOutlineRegular size={14} />,
  search: <IconSearchOutlineRegular size={14} />,
  edit: <IconEditOutlineRegular size={14} />,
  write: <IconEditOutlineRegular size={14} />,
  commands: <IconApiOutlineRegular />,
  code: <IconCodeOutlineRegular size={14} />,
  webSearch: <IconGlobeOutlineRegular />,
  webFetch: <IconBrowseOutlineRegular size={14} />,
  subagents: <IconAgentsOutlineRegular size={14} />,
  plan: <IconPlanOutlineRegular />,
  questions: <IconQuestionOutlineRegular />,
  tools: <IconSparkleRegular size={14} />,
  context: <IconContextInjectionOutlineRegular size={14} />,
}

function sameLiveTitle(left, right) {
  return left.activity === right.activity && left.detail === right.detail && left.thinking === right.thinking
}

function useStableLiveTitle(desired, active) {
  const [displayed, setDisplayed] = useState(desired)
  const displayedRef = useRef(displayed)
  const desiredRef = useRef(desired)
  const atRef = useRef(Date.now())
  useEffect(() => {
    desiredRef.current = desired
    if (!active || sameLiveTitle(displayedRef.current, desired)) return
    const remaining = 150 - (Date.now() - atRef.current)
    const commit = () => {
      const next = desiredRef.current
      displayedRef.current = next
      atRef.current = Date.now()
      setDisplayed(next)
    }
    if (remaining <= 0) {
      commit()
      return
    }
    const timer = setTimeout(commit, remaining)
    return () => clearTimeout(timer)
  }, [active, desired.activity, desired.detail, desired.thinking])
  return active ? displayed : desired
}

const ProcessGroupHeader = memo(function ProcessGroupHeader({ group, open, bodyId, onToggle, t, policy }) {
  const closed = group.closed
  const desired = {
    activity: group.summary.running ?? 'thinking',
    detail: group.summary.runningDetail ?? '',
    thinking: closed || group.summary.running !== undefined ? '' : thinkingTitle(group.summary, t),
  }
  const live = useStableLiveTitle(desired, !closed)
  const label = closed
    ? processTitle(group.summary, t)
    : live.activity === 'thinking'
      ? (live.thinking !== '' ? live.thinking : thinkingTitle(group.summary, t))
      : t(`message.stepProcess.${live.activity}`)
  const detail = !closed && policy.liveProcessDetail ? live.detail : ''
  const title = detail === '' ? label : `${label}${t('message.turnProcess.separator')}${detail}`
  const activity = closed ? group.summary.counts[0]?.kind ?? 'thinking' : live.activity
  return (
    <button
      type="button"
      className={css.groupTitle}
      aria-expanded={open}
      aria-controls={bodyId}
      data-process-activity={activity}
      onClick={event => {
        event.currentTarget.focus()
        onToggle()
      }}
    >
      <span className={css.groupLeading} aria-hidden="true">
        <span className={css.groupIcon}>{PROCESS_ICONS[activity] ?? PROCESS_ICONS.tools}</span>
        <span className={css.groupChevron}>{open ? <IconChevronUpOutlineRegular /> : <IconChevronDownOutlineRegular />}</span>
      </span>
      <TextShimmer active={!closed}>
        <TextShimmer className={css.groupLabel}>{title}</TextShimmer>
      </TextShimmer>
    </button>
  )
})

function ProcessGroup({ group, open, onToggle, t, policy, renderEvent }) {
  const bodyId = useId()
  const bodyRef = useRef(null)
  const contentRef = useRef(null)
  const followRef = useRef(false)
  const openedRef = useRef(false)
  const [edges, setEdges] = useState({ up: false, down: false })
  const sync = () => {
    const body = bodyRef.current
    if (body === null) return
    const up = body.scrollTop > 1
    const down = body.scrollTop < body.scrollHeight - body.clientHeight - 1
    setEdges(prev => (prev.up === up && prev.down === down ? prev : { up, down }))
  }
  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!open || body === null) {
      openedRef.current = false
      followRef.current = false
      return
    }
    if (!openedRef.current) {
      openedRef.current = true
      if (group.closed) {
        body.scrollTop = 0
        followRef.current = false
      } else {
        body.scrollTop = body.scrollHeight
        followRef.current = true
      }
    } else if (followRef.current) {
      body.scrollTop = body.scrollHeight
    }
    sync()
  }, [open, group.closed, group.events.length])
  useEffect(() => {
    if (!open || bodyRef.current === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const body = bodyRef.current
      if (body === null) return
      if (followRef.current) body.scrollTop = body.scrollHeight
      sync()
    })
    observer.observe(bodyRef.current)
    if (contentRef.current !== null) observer.observe(contentRef.current)
    return () => observer.disconnect()
  }, [open])
  const onScroll = () => {
    const body = bodyRef.current
    if (body === null) return
    followRef.current = body.scrollHeight - body.scrollTop - body.clientHeight < 2
    sync()
  }
  const bodyClass = cx(css.groupBody, edges.up && css.groupFadeTop, edges.down && css.groupFadeBottom)
  return (
    <div className={css.groupRoot} data-step-process>
      <ProcessGroupHeader group={group} open={open} bodyId={bodyId} onToggle={onToggle} t={t} policy={policy} />
      {open && (
        <div ref={bodyRef} id={bodyId} className={bodyClass} data-step-process-body onScroll={onScroll}>
          <div ref={contentRef} className={css.groupContent} data-step-process-content>
            {group.events.map(event => (
              <div key={event.id} className={css.flowItem} data-dag-flow={flowKind(event)} data-dag-paging-anchor="" data-dag-anchor-key={event.id}>
                {renderEvent(event)}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function TurnProcessControl({ turn, open, canCollapse, onToggle, t }) {
  const stopped = turn.status === 'stopped'
  const failed = turn.status === 'failed'
  const duration = turn.durationMs === undefined || stopped || failed ? undefined : formatRunDuration(turn.durationMs, t)
  const label = stopped
    ? t('message.stopped')
    : failed
      ? t('message.turnProcess.failed')
      : duration === undefined ? t('message.turnProcess.worked') : t('message.turnProcess.took')
  const announcement = stopped ? t('message.stopped') : failed ? t('message.turnProcess.failed') : t('message.turnProcess.worked')
  return (
    <>
      <span className={css.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">{announcement}</span>
      <button
        type="button"
        className={css.turnProcess}
        data-open={open || undefined}
        data-turn-process={turn.id}
        disabled={!canCollapse}
        aria-expanded={turn.hasContent ? open : undefined}
        onClick={event => {
          event.currentTarget.focus()
          onToggle()
        }}
      >
        <span className={css.turnProcessLabel}>
          {label}
          {duration?.map((part, index) => (
            <span key={index} className={part.numeric ? css.durationNumber : undefined}>{part.text}</span>
          ))}
        </span>
        {canCollapse && <IconChevronDownOutlineRegular className={css.turnProcessChevron} />}
      </button>
    </>
  )
}

export function Transcript({ events, t, tasks, live, policy, onAnswer, onQuestion, onChoice, onOpenCompaction, older, onLoadOlder, historyRef, cwd }) {
  const byTool = new Map()
  for (const task of tasks ?? []) if (task.toolUseId !== undefined) byTool.set(task.toolUseId, task)
  const resolved = policy ?? presentationPolicyFor('detailed')
  const { turns } = buildTranscript(events, { policy: resolved, live: live === true })
  const [manualTurns, setManualTurns] = useState({})
  const [manualGroups, setManualGroups] = useState({})
  const clockNow = useCalendarDay()
  const renderItem = event => (
    <TranscriptItem event={event} t={t} task={byTool.get(event.id)} policy={resolved} onAnswer={onAnswer} onQuestion={onQuestion} onChoice={onChoice} onOpenCompaction={onOpenCompaction} clockNow={clockNow} cwd={cwd} />
  )
  const views = turns.map(turn => {
    const foldable = resolved.foldCompletedTurns && turn.closed && turn.session !== true && turn.preamble !== true
    const canCollapse = foldable && turn.hasContent && !turn.alwaysOpen
    const stored = manualTurns[turn.key]
    const open = !foldable || turn.alwaysOpen || !turn.hasContent ? true : (stored ?? turn.deferred)
    return {
      turn,
      foldable,
      canCollapse,
      open,
      collapsed: canCollapse && !open,
      grouped: turn.preamble !== true && (resolved.stepGrouping === 'collapsed'
        || (resolved.stepGrouping === 'history' && turn.closed && !turn.deferred)),
    }
  })
  const collapsedSignature = views.filter(view => view.collapsed).map(view => view.turn.key).join('\u0000')
  useEffect(() => {
    const hidden = new Set(views.filter(view => view.collapsed)
      .flatMap(view => view.turn.entries.filter(entry => entry.kind === 'process').map(entry => entry.key)))
    if (hidden.size === 0) return
    setManualGroups(prev => {
      let changed = false
      const next = {}
      for (const [key, value] of Object.entries(prev)) {
        if (hidden.has(key)) changed = true
        else next[key] = value
      }
      return changed ? next : prev
    })
  }, [collapsedSignature])
  const rows = []
  for (const { turn, open, canCollapse, collapsed, grouped } of views) {
    const toggleTurn = () => {
      setManualTurns(prev => ({ ...prev, [turn.key]: !open }))
      if (!open) return
      const keys = new Set(turn.entries.filter(entry => entry.kind === 'process').map(entry => entry.key))
      setManualGroups(prev => {
        let changed = false
        const next = {}
        for (const [key, value] of Object.entries(prev)) {
          if (keys.has(key)) changed = true
          else next[key] = value
        }
        return changed ? next : prev
      })
    }
    const showControl = turn.closed && !turn.session && turn.preamble !== true
    for (let index = 0; index <= turn.entries.length; index++) {
      if (showControl && index === turn.openingCount) {
        rows.push(
          <div key={`${turn.key}:control`} className={css.flowItem} data-dag-flow="turnprocess">
            <TurnProcessControl turn={turn} open={open} canCollapse={canCollapse} onToggle={toggleTurn} t={t} />
          </div>,
        )
      }
      if (index === turn.entries.length) break
      const entry = turn.entries[index]
      if (collapsed && entry.foldable) continue
      const afterControl = showControl && index === turn.openingCount
      if (entry.kind === 'process') {
        if (grouped) {
          const groupOpen = manualGroups[entry.key] ?? false
          rows.push(
            <div
              key={entry.key}
              className={css.flowItem}
              data-dag-flow="group"
              data-dag-anchor-key={entry.key}
              data-dag-paging-anchor={groupOpen ? undefined : ''}
              {...(afterControl ? { 'data-dag-after-control': '' } : {})}
            >
              <ProcessGroup
                group={entry}
                open={groupOpen}
                t={t}
                policy={resolved}
                renderEvent={renderItem}
                onToggle={() => setManualGroups(prev => ({ ...prev, [entry.key]: !groupOpen }))}
              />
            </div>,
          )
        } else {
          entry.events.forEach((event, memberIndex) => {
            rows.push(
              <div
                key={event.id}
                className={css.flowItem}
                data-dag-flow={flowKind(event)}
                data-dag-paging-anchor=""
                data-dag-anchor-key={event.id}
                {...(afterControl && memberIndex === 0 ? { 'data-dag-after-control': '' } : {})}
              >
                {renderItem(event)}
              </div>,
            )
          })
        }
        continue
      }
      rows.push(
        <div key={entry.key} className={css.flowItem} data-dag-flow={flowKind(entry.event)} data-dag-paging-anchor="" data-dag-anchor-key={entry.key} {...(afterControl ? { 'data-dag-after-control': '' } : {})}>
          {renderItem(entry.event)}
        </div>,
      )
    }
  }
  const olderState = older === undefined || !(older.hasMore || older.partial) ? null
    : !older.hasMore ? 'start'
      : older.loading ? 'loading'
        : older.error !== null && older.error !== undefined ? 'error'
          : older.inputHeld ? 'more'
            : older.processing ? 'processing' : 'more'
  return (
    <div className={css.transcript}>
      {olderState !== null && (
        <div className={css.older} data-dag-history={olderState} ref={historyRef}>
          <button type="button" disabled={!older.hasMore} onClick={onLoadOlder}>
            {([
              ['more', t('page.loadOlder')],
              ['loading', t('page.loadingOlder')],
              ['processing', t('page.processingOlder')],
              ['error', t('page.retryOlder')],
              ['start', t('page.historyStart')],
            ]).map(([state, label]) => (
              <span key={state} aria-hidden={state !== olderState} className={state === olderState ? undefined : css.historyHidden}>{label}</span>
            ))}
          </button>
        </div>
      )}
      {rows}
    </div>
  )
}

export function TurnStatus({ turn, name, source, t }) {
  const live = turn !== null && (turn.status === 'running' || turn.status === 'starting')
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!live) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [live, turn?.startedAt])
  if (turn === null) return null
  if (live) {
    const duration = runDuration(Math.max(1000, now - (turn.startedAt ?? now)), t)
    return (
      <div className={cx(css.status, css.statusLive)} style={{ '--dag-status-color': sourceColor(source) }}>
        <SourceIcon source={source} size={14} />
        <TextShimmer active className={css.statusText}>{turn.compaction === true ? t('turn.compact.running') : t('status.workingFor', { name, duration })}</TextShimmer>
      </div>
    )
  }
  if (turn.status === 'awaiting') return <div className={css.status}><StateDot state="warning" /><span>{t('row.awaiting')}</span></div>
  if (turn.status === 'error') return <div className={cx(css.status, css.statusError)}><StateDot state="error" /><span className={css.statusText}>{turn.error ?? t('turn.error')}</span></div>
  if (turn.status === 'cancelled') return <div className={css.status}><StateDot state="idle" /><span>{t('turn.cancelled')}</span></div>
  return null
}
