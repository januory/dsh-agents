import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button, HoverCard, IconChevronRightOutlineMedium, IconCloseOutlineMedium, IconEllipsisOutlineMedium,
  IconFolderCloseRegular, IconNewChatOutlineRegular, IconProjectAddOutlineRegular, IconRefreshOutlineMedium, IconSearchOutlineMedium, IconSlidersTwoOutlineMedium,
  MarqueeText, Menu, Modal, StateDot, Tooltip, useRowDragPreview, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { cx } from './cx.js'
import { DirectoryFlow } from './DirectoryFlow.jsx'
import { SourceIcon } from './SourceIcon.jsx'
import { SourceHeaderSelect } from './SourceHeaderSelect.jsx'
import { createdLabel, timeLabel, workspaceName } from './labels.js'
import { rowState } from './row-state.js'
import css from './SessionList.module.css'

const PAGE = 5
const EMPTY_NAMES = {}

function matches(row, query, workspace) {
  const q = query.trim().toLowerCase()
  if (q === '') return true
  return row.title.toLowerCase().includes(q) || (row.cwd ?? '').toLowerCase().includes(q) || row.id.toLowerCase().includes(q)
    || (typeof workspace === 'string' && workspace.toLowerCase().includes(q))
}

function groupRows(rows, workspaces, query, order, names) {
  const groups = new Map()
  for (const row of rows) {
    const key = row.cwd ?? ''
    if (!groups.has(key)) groups.set(key, { key, label: workspaceName(key, names), rows: [], pinned: false, addedAt: 0 })
    groups.get(key).rows.push(row)
  }
  const q = query.trim().toLowerCase()
  for (const workspace of workspaces) {
    const label = workspaceName(workspace.path, names)
    const existing = groups.get(workspace.path)
    if (existing !== undefined) {
      existing.pinned = true
      existing.addedAt = workspace.addedAt
    } else if (q === '' || workspace.path.toLowerCase().includes(q) || label.toLowerCase().includes(q)) {
      groups.set(workspace.path, { key: workspace.path, label, rows: [], pinned: true, addedAt: workspace.addedAt })
    }
  }
  const recency = group => Math.max(group.rows[0]?.updatedAt ?? 0, group.addedAt)
  const rank = new Map(order.map((key, index) => [key, index]))
  // A dragged order wins; directories it does not name yet (a first session in
  // a new directory) follow it, most recent first.
  return [...groups.values()].sort((a, b) => {
    const left = rank.get(a.key)
    const right = rank.get(b.key)
    if (left !== undefined && right !== undefined) return left - right
    if (left !== undefined) return -1
    if (right !== undefined) return 1
    return recency(b) - recency(a)
  })
}

/**
 * Reorder the groups by dragging a workspace row onto another group, as dsh's
 * workspace rows do: the browser's own drag, an offscreen copy of the row as
 * its image, and a marker on the half of the group the pointer is over. A
 * release outside every group still commits the last marker.
 * @returns the dragged key, the marker, and the handlers for a row and its group.
 */
function useWorkspaceDrag(groups, onReorder) {
  const preview = useRowDragPreview(css.dragPreview)
  const [drag, setDrag] = useState(null)
  const committed = useRef(false)
  const active = drag !== null
  useEffect(() => {
    if (!active) return
    const accept = event => {
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
    }
    const acceptDrop = event => event.preventDefault()
    document.addEventListener('dragover', accept)
    document.addEventListener('drop', acceptDrop)
    return () => {
      document.removeEventListener('dragover', accept)
      document.removeEventListener('drop', acceptDrop)
    }
  }, [active])
  const commit = over => {
    if (committed.current || drag === null || over === null) return
    committed.current = true
    setDrag(null)
    const keys = groups.map(group => group.key).filter(key => key !== drag.key)
    const index = keys.indexOf(over.key)
    if (index === -1) return
    keys.splice(over.half === 'before' ? index : index + 1, 0, drag.key)
    if (keys.some((key, position) => key !== groups[position].key)) onReorder(keys)
  }
  const halfOf = event => {
    const rect = event.currentTarget.getBoundingClientRect()
    return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
  }
  return {
    dragged: drag?.key,
    over: drag?.over,
    row: key => ({
      draggable: groups.length > 1,
      onDragStart: event => {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', key)
        committed.current = false
        setDrag({ key, over: null })
        preview.start(event)
      },
      onDragEnd: () => { if (preview.clear()) commit(drag?.over ?? null) },
    }),
    group: key => ({
      onDragOver: event => {
        if (drag === null) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'move'
        const half = halfOf(event)
        // Over its own group a row has nowhere else to land, so it shows no marker.
        setDrag(current => current === null ? current : { ...current, over: current.key === key ? null : { key, half } })
      },
      onDrop: event => {
        if (drag === null) return
        event.preventDefault()
        event.stopPropagation()
        commit({ key, half: halfOf(event) })
      },
    }),
  }
}

function SessionRow({ row, selected, now, turn, active, t, onOpen, onMenu, menuOpen }) {
  const title = row.title || t('row.untitled')
  const status = rowState(row, turn, active, t, selected)
  const titleRef = useRef(null)
  const body = (
    <div
      className={cx(css.sessionRow, selected && css.selected, menuOpen && css.menuOpen, row.archived && css.archived)}
      role="treeitem"
      aria-selected={selected}
      tabIndex={0}
      data-row-key={`agent:${row.provider}:${row.id}`}
      data-owned={row.owned || undefined}
      onClick={() => onOpen(row.id)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        onOpen(row.id)
      }}
    >
      <span className={css.slot}>{status.dot && <StateDot state={status.state} />}</span>
      <MarqueeText ref={titleRef} className={css.title}>{title}</MarqueeText>
      <span className={css.rowResting}>
        <span className={css.time}>{status.label ?? timeLabel(row.updatedAt, now, t)}</span>
      </span>
      <span className={css.rowActions} onClick={event => event.stopPropagation()}>
        <Tooltip label={t('row.menu', { name: title })} delayMs={400} side="bottom">
          <button type="button" className={css.iconButton} aria-label={t('row.menu', { name: title })} aria-haspopup="menu" onClick={event => onMenu(row, event.currentTarget)}>
            <IconEllipsisOutlineMedium size={14} />
          </button>
        </Tooltip>
      </span>
    </div>
  )
  return (
    <HoverCard
      anchor={body}
      openDelayMs={800}
      grouped
      disabled={menuOpen}
      copyText={row.title || undefined}
      copyLabel={t('copy')}
      copiedLabel={t('hover.copied')}
      content={(
        <div className={css.hoverContent}>
          <div className={css.hoverTitle}>{title}</div>
          {row.cwd && <div className={css.hoverPath}>{row.cwd}</div>}
          <div className={css.hoverMeta}>{createdLabel(row.createdAt, t)}</div>
          {row.gitBranch && <div className={css.hoverMeta}>{t('hover.branch', { branch: row.gitBranch })}</div>}
          {row.model && <div className={css.hoverMeta}>{t('hover.model', { model: row.model })}</div>}
          {status.label && <div className={css.hoverMeta}>{status.label}</div>}
        </div>
      )}
    />
  )
}

function Group({ group, expanded, visible, t, onToggle, onMore, onLess, onNew, onMenu, menuOpen, renderRow, drag }) {
  const shown = group.rows.slice(0, visible)
  const rest = group.rows.length - shown.length
  const label = group.label || t('list.ungrouped')
  return (
    <div className={cx(css.group, drag.over?.key === group.key && css[drag.over.half === 'before' ? 'dropBefore' : 'dropAfter'])} role="group" {...drag.group(group.key)}>
      <div className={cx(css.projectRow, menuOpen && css.menuOpen)} role="treeitem" aria-expanded={expanded} tabIndex={0} onClick={onToggle} {...drag.row(group.key)} onKeyDown={event => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        onToggle()
      }}>
        <span className={css.slot}>
          <IconFolderCloseRegular size={16} className={css.folder} />
          <IconChevronRightOutlineMedium size={12} className={cx(css.chevron, css.arrow, expanded && css.arrowOpen)} />
        </span>
        <span className={css.projectText}><span className={css.title}>{label}</span></span>
        <span className={css.rowResting}><span className={css.time}>{group.rows.length}</span></span>
        {group.key !== '' && (
          <span className={css.rowActions} onClick={event => event.stopPropagation()}>
            <Tooltip label={t('group.menu', { name: label })} delayMs={400} side="bottom">
              <button type="button" className={css.iconButton} aria-label={t('group.menu', { name: label })} aria-haspopup="menu" onClick={event => onMenu(group, event.currentTarget)}>
                <IconEllipsisOutlineMedium size={14} />
              </button>
            </Tooltip>
            <Tooltip label={t('group.new', { name: label })} delayMs={400} side="bottom">
              <button type="button" className={css.iconButton} aria-label={t('group.new', { name: label })} onClick={() => onNew(group)}>
                <IconNewChatOutlineRegular size={14} />
              </button>
            </Tooltip>
          </span>
        )}
      </div>
      {expanded && (
        <div className={css.groupBody} style={{ '--dag-indent': '12px' }}>
          {shown.map(renderRow)}
          {rest > 0 && <button type="button" className={css.more} onClick={onMore}>{t('list.showMore', { n: rest })}</button>}
          {visible > PAGE && <button type="button" className={css.more} onClick={onLess}>{t('list.showLess')}</button>}
        </div>
      )}
    </div>
  )
}

/**
 * The sidebar browsing region for a foreign agent CLI: same row geometry as
 * the dsh session list, grouped by project, with search, archive and rename.
 * New sessions come from the shipped New-session button or a workspace row's
 * new-chat action; the header's add action pins a directory as a workspace.
 */
export function SessionList(props) {
  const { wide, expandSidebar, useSectionScroller, t } = props
  const { renderFactorySlot, useAgentView, useAgentProviders, useAgentSessions, useAgentTranscript, useSidebarDirectoryFlow, open, setSource, setQuery, toggleGroup, setGroupBy, setShowArchived, refresh, rename, archive, closeSession, addWorkspace, removeWorkspace, reorderWorkspaces, renameWorkspace } = props
  const view = useAgentView(s => s)
  const source = view.source
  const providers = useAgentProviders(s => s)
  const bucket = useAgentSessions(s => s.byProvider[source])
  const transcript = useAgentTranscript(s => ({ key: s.key, turn: s.turn, provider: s.provider }))
  const { bindScrollerRef } = useSectionScroller()
  const [searchOpen, setSearchOpen] = useState(false)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [menu, setMenu] = useState(null)
  const [renameTarget, setRenameTarget] = useState(null)
  const [renameText, setRenameText] = useState('')
  const [renameBusy, setRenameBusy] = useState(false)
  const [renameError, setRenameError] = useState(null)
  const renameComposing = useRef(false)
  const [workspaceRename, setWorkspaceRename] = useState(null)
  const [workspaceRenameText, setWorkspaceRenameText] = useState('')
  const [workspaceRenameBusy, setWorkspaceRenameBusy] = useState(false)
  const [workspaceRenameError, setWorkspaceRenameError] = useState(null)
  const workspaceRenameComposing = useRef(false)
  const [visible, setVisible] = useState({})
  const [notice, setNotice] = useState(null)
  const [flowOpen, setFlowOpen] = useState(false)
  const [adopting, setAdopting] = useState(false)
  const flowAvailable = useSidebarDirectoryFlow(occupied => occupied)
  const pickBusy = flowOpen || adopting
  useEffect(() => {
    if (flowOpen && !flowAvailable) setFlowOpen(false)
  }, [flowOpen, flowAvailable])
  const menuAnchorRef = useRef(null)
  const searchInput = useRef(null)
  const now = Date.now()
  const provider = providers.list.find(p => p.id === source)
  const workspaceNames = bucket?.workspaceNames ?? EMPTY_NAMES
  const rows = useMemo(() => (bucket?.list ?? []).filter(row => (view.showArchived || !row.archived) && matches(row, view.query, workspaceName(row.cwd ?? '', workspaceNames))), [bucket?.list, workspaceNames, view.showArchived, view.query])
  const groups = useMemo(() => groupRows(rows, bucket?.workspaces ?? [], view.query, bucket?.workspaceOrder ?? [], workspaceNames), [rows, bucket?.workspaces, bucket?.workspaceOrder, workspaceNames, view.query])
  const workspaceTitles = useMemo(() => {
    const entries = new Map()
    for (const row of bucket?.list ?? []) {
      if (typeof row.cwd === 'string' && row.cwd !== '') entries.set(row.cwd, workspaceName(row.cwd, workspaceNames))
    }
    for (const workspace of bucket?.workspaces ?? []) entries.set(workspace.path, workspaceName(workspace.path, workspaceNames))
    return [...entries.entries()]
  }, [bucket?.list, bucket?.workspaces, workspaceNames])
  const workspaceRenameTrimmed = workspaceRenameText.trim()
  const workspaceRenameDuplicate = workspaceRename !== null && workspaceRenameTrimmed !== ''
    && workspaceTitles.some(([key, label]) => key !== workspaceRename.key && label === workspaceRenameTrimmed)
  const workspaceRenameBlocked = workspaceRenameBusy || workspaceRename === null || workspaceRenameTrimmed === ''
    || workspaceRenameTrimmed === workspaceRename.label || workspaceRenameDuplicate
  const drag = useWorkspaceDrag(groups, paths => { void reorderWorkspaces(source, paths) })
  const selectedId = view.selected[source]
  const turn = transcript.provider === source && transcript.turn !== null ? { ...transcript.turn, sessionId: transcript.key?.slice(source.length + 1) } : undefined
  const name = provider?.label ?? source

  const renderRow = row => (
    <SessionRow
      key={row.id}
      row={row}
      now={now}
      turn={turn}
      active={bucket?.active}
      t={t}
      selected={row.id === selectedId}
      menuOpen={menu?.kind === 'session' && menu.row.id === row.id}
      onOpen={id => open(source, id)}
      onMenu={(target, anchor) => {
        menuAnchorRef.current = anchor
        setMenu({ kind: 'session', row: target })
      }}
    />
  )

  const openMenu = (target, anchor) => {
    menuAnchorRef.current = anchor
    setMenu(target)
  }

  const menuItems = menu === null ? [] : menu.kind === 'session' ? [
    { id: 'rename', label: t('row.rename') },
    { id: 'archive', label: menu.row.archived ? t('row.unarchive') : t('row.archive') },
    // Only a process this plugin started can be closed; a terminal session is the user's own.
    ...(menu.row.owned ? [{ id: 'closeProcess', label: t('row.closeProcess'), icon: <IconCloseOutlineMedium size={14} /> }] : []),
    { type: 'separator', id: 'sep' },
    { id: 'copyId', label: t('row.copyId') },
    ...(menu.row.cwd ? [{ id: 'copyPath', label: t('row.copyPath') }] : []),
  ] : [
    { id: 'rename', label: t('group.rename') },
    { id: 'copyPath', label: t('row.copyPath') },
    ...(menu.group.pinned && menu.group.rows.length === 0 ? [{ type: 'separator', id: 'sep' }, { id: 'removeWorkspace', label: t('group.remove'), icon: <IconCloseOutlineMedium size={14} /> }] : []),
  ]

  const optionItems = [
    { type: 'label', id: 'group', text: t('view.group') },
    { id: 'group:project', label: t('view.group.project') },
    { id: 'group:flat', label: t('view.group.flat') },
    { type: 'separator', id: 'sep' },
    { id: 'archived', label: t('view.archived') },
    { id: 'refresh', label: t('view.refresh'), icon: <IconRefreshOutlineMedium size={14} /> },
  ]

  const pickWorkspace = () => {
    if (pickBusy || !flowAvailable) return
    setNotice(null)
    setFlowOpen(true)
  }
  const flowOwner = {
    open: flowOpen,
    busy: adopting,
    onPicked: path => {
      setAdopting(true)
      void addWorkspace(source, path).then(answer => {
        setFlowOpen(false)
        if (!answer.ok) setNotice(t('error.workspace', { error: answer.error }))
      }).catch(error => {
        setFlowOpen(false)
        setNotice(t('error.workspace', { error: error instanceof Error ? error.message : String(error) }))
      }).finally(() => setAdopting(false))
    },
    onCancel: () => setFlowOpen(false),
    onError: message => {
      setFlowOpen(false)
      setNotice(t('error.workspace', { error: message }))
    },
  }

  const closeRename = () => {
    if (!renameBusy) setRenameTarget(null)
  }
  const confirmRename = () => {
    const trimmed = renameText.trim()
    if (renameBusy || trimmed === '' || renameTarget === null) return
    setRenameBusy(true)
    setRenameError(null)
    void rename(renameTarget.provider, renameTarget.id, trimmed).then(answer => {
      setRenameBusy(false)
      if (answer.ok) setRenameTarget(null)
      else setRenameError(answer.error)
    })
  }
  const startWorkspaceRename = group => {
    const label = group.label || workspaceName(group.key, workspaceNames)
    setWorkspaceRename({ key: group.key, label })
    setWorkspaceRenameText(label)
    setWorkspaceRenameBusy(false)
    setWorkspaceRenameError(null)
  }
  const closeWorkspaceRename = () => {
    if (!workspaceRenameBusy) setWorkspaceRename(null)
  }
  const confirmWorkspaceRename = () => {
    if (workspaceRenameBlocked || workspaceRename === null) return
    const target = workspaceRename
    const trimmed = workspaceRenameTrimmed
    setWorkspaceRenameBusy(true)
    setWorkspaceRenameError(null)
    void renameWorkspace(source, target.key, trimmed).then(answer => {
      setWorkspaceRenameBusy(false)
      if (answer.ok) {
        setWorkspaceRename(null)
        return
      }
      setWorkspaceRenameError(answer.code === 'name-conflict' ? t('rename.workspace.duplicate', { name: trimmed }) : answer.error)
    }).catch(error => {
      setWorkspaceRenameBusy(false)
      setWorkspaceRenameError(error instanceof Error ? error.message : String(error))
    })
  }

  if (!wide) {
    return (
      <div className={cx(css.root, css.rail)}>
        <Tooltip label={t(`section.${source}`)} side="right" delayMs={400}>
          <button type="button" className={css.railButton} aria-label={t(`section.${source}`)} onClick={expandSidebar}>
            <SourceIcon source={source} size={18} />
          </button>
        </Tooltip>
      </div>
    )
  }

  const searching = searchOpen || view.query !== ''
  return (
    <div className={css.root}>
      <div className={css.sectionHeader}>
        {!searching && <SourceHeaderSelect t={t} useAgentView={useAgentView} setSource={setSource} />}
        <div className={cx(css.search, searching && css.searchExpanded)}>
          <button
            type="button"
            className={css.searchButton}
            aria-label={t('search.aria')}
            onClick={() => {
              setSearchOpen(true)
              requestAnimationFrame(() => searchInput.current?.focus())
            }}
          >
            <IconSearchOutlineMedium size={14} />
          </button>
          <input
            ref={searchInput}
            className={css.searchInput}
            value={view.query}
            placeholder={t('search.placeholder')}
            aria-label={t('search.aria')}
            onChange={event => setQuery(event.target.value)}
            onBlur={() => { if (view.query === '') setSearchOpen(false) }}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                setQuery('')
                setSearchOpen(false)
                event.currentTarget.blur()
              }
            }}
          />
          {view.query !== '' && (
            <button type="button" className={css.clearButton} aria-label={t('search.clear')} onClick={() => setQuery('')}>
              <IconCloseOutlineMedium size={12} />
            </button>
          )}
        </div>
        {!searching && (
          <div className={css.headerActions}>
            <Menu
              open={optionsOpen}
              onClose={() => setOptionsOpen(false)}
              items={optionItems}
              selectedIds={view.groupBy === 'flat' ? ['group:flat', ...(view.showArchived ? ['archived'] : [])] : ['group:project', ...(view.showArchived ? ['archived'] : [])]}
              selection="check"
              align="end"
              side="bottom"
              portal
              dense
              listClassName={css.optionsMenu}
              onSelect={id => {
                if (id === 'refresh') {
                  setOptionsOpen(false)
                  refresh(source)
                  return
                }
                if (id === 'archived') setShowArchived(!view.showArchived)
                else if (id.startsWith('group:')) setGroupBy(id.slice('group:'.length))
              }}
              anchor={(
                <Tooltip label={t('view.aria')} delayMs={400} side="bottom" portal>
                  <button type="button" className={css.iconButton} aria-label={t('view.aria')} aria-haspopup="menu" aria-expanded={optionsOpen} onClick={() => setOptionsOpen(v => !v)}>
                    <IconSlidersTwoOutlineMedium size={16} />
                  </button>
                </Tooltip>
              )}
            />
            {flowAvailable && (
              <Tooltip label={t('workspace.add')} delayMs={400} side="bottom">
                <button type="button" className={css.iconButton} aria-label={t('workspace.add')} aria-busy={pickBusy} disabled={pickBusy} onClick={pickWorkspace}>
                  <IconProjectAddOutlineRegular size={16} />
                </button>
              </Tooltip>
            )}
          </div>
        )}
        <DirectoryFlow renderFactorySlot={renderFactorySlot} {...flowOwner} />
      </div>
      <div className={css.listArea} ref={bindScrollerRef}>
        <div className={css.treeBody} role="tree" aria-label={t(`section.${source}`)}>
          {notice !== null && (
            <div className={css.notice} role="alert">
              <div>{notice}</div>
              <button type="button" className={css.more} onClick={() => setNotice(null)}>{t('notice.dismiss')}</button>
            </div>
          )}
          {provider !== undefined && !provider.available && (
            <div className={css.notice}>
              <div>{t('list.unavailable', { name, error: provider.error ?? '' })}</div>
              <div className={css.noticeHint}>{t('list.install')}</div>
              <button type="button" className={css.more} onClick={() => refresh(source)}>{t('view.refresh')}</button>
            </div>
          )}
          {provider !== undefined && !provider.available ? null
            : bucket === undefined || (!bucket.loaded && bucket.loading) ? <div className={css.notice}>{t('list.loading')}</div>
              : bucket.error !== null ? <div className={css.notice}>{t('list.unavailable', { name, error: bucket.error })}</div>
              : rows.length === 0 && groups.length === 0 ? (
                <div className={css.notice}>
                  <div>{view.query !== '' ? t('list.noMatch') : t('list.empty', { name })}</div>
                  {view.query === '' && <div className={css.noticeHint}>{t('list.emptyHint')}</div>}
                </div>
              ) : view.query !== '' || view.groupBy === 'flat' ? rows.map(renderRow)
                : groups.map(group => (
                  <Group
                    key={group.key}
                    group={group}
                    t={t}
                    expanded={view.expanded[group.key] ?? true}
                    visible={visible[group.key] ?? PAGE}
                    menuOpen={menu?.kind === 'group' && menu.group.key === group.key}
                    drag={drag}
                    onToggle={() => toggleGroup(group.key)}
                    onMore={() => setVisible(v => ({ ...v, [group.key]: (v[group.key] ?? PAGE) + PAGE }))}
                    onLess={() => setVisible(v => ({ ...v, [group.key]: PAGE }))}
                    onNew={target => open(source, null, { cwd: target.key })}
                    onMenu={(target, anchor) => openMenu({ kind: 'group', group: target }, anchor)}
                    renderRow={renderRow}
                  />
                ))}
        </div>
      </div>
      <Menu
        open={menu !== null}
        anchor={null}
        anchorRef={menuAnchorRef}
        portal
        items={menuItems}
        align="end"
        side="bottom"
        onSelect={id => {
          const target = menu
          setMenu(null)
          if (target.kind === 'group') {
            if (id === 'rename') startWorkspaceRename(target.group)
            else if (id === 'copyPath') void writeClipboard(target.group.key)
            else if (id === 'removeWorkspace') void removeWorkspace(source, target.group.key)
            return
          }
          const row = target.row
          if (id === 'rename') {
            setRenameTarget(row)
            setRenameText(row.title || '')
            setRenameError(null)
          } else if (id === 'archive') void archive(row.provider, row.id, row.cwd, !row.archived)
          else if (id === 'closeProcess') void closeSession(row.provider, row.id)
          else if (id === 'copyId') void writeClipboard(row.id)
          else if (id === 'copyPath') void writeClipboard(row.cwd ?? '')
        }}
        onClose={() => setMenu(null)}
      />
      <Modal
        open={renameTarget !== null}
        onClose={closeRename}
        title={t('rename.title')}
        closeLabel={t('notice.dismiss')}
        footer={(
          <>
            <Button variant="outline" disabled={renameBusy} onClick={closeRename}>{t('rename.cancel')}</Button>
            <Button variant="primary" disabled={renameBusy || renameText.trim() === ''} onClick={confirmRename}>{t('rename.save')}</Button>
          </>
        )}
      >
        <input
          className={css.renameInput}
          value={renameText}
          aria-label={t('rename.field')}
          data-modal-autofocus
          disabled={renameBusy}
          onFocus={event => event.target.select()}
          onChange={event => { setRenameText(event.target.value); setRenameError(null) }}
          onCompositionStart={() => { renameComposing.current = true }}
          onCompositionEnd={() => { renameComposing.current = false }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !renameComposing.current) {
              event.preventDefault()
              confirmRename()
            }
          }}
        />
        {renameError !== null && <div className={css.renameError} role="alert">{renameError}</div>}
      </Modal>
      <Modal
        open={workspaceRename !== null}
        onClose={closeWorkspaceRename}
        title={t('rename.workspace.title')}
        closeLabel={t('notice.dismiss')}
        footer={(
          <>
            <Button variant="outline" disabled={workspaceRenameBusy} onClick={closeWorkspaceRename}>{t('rename.cancel')}</Button>
            <Button variant="primary" disabled={workspaceRenameBlocked} onClick={confirmWorkspaceRename}>{t('rename.save')}</Button>
          </>
        )}
      >
        <input
          className={css.renameInput}
          value={workspaceRenameText}
          aria-label={t('rename.workspace.field')}
          data-modal-autofocus
          disabled={workspaceRenameBusy}
          onFocus={event => event.target.select()}
          onChange={event => { setWorkspaceRenameText(event.target.value); setWorkspaceRenameError(null) }}
          onCompositionStart={() => { workspaceRenameComposing.current = true }}
          onCompositionEnd={() => { workspaceRenameComposing.current = false }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !workspaceRenameComposing.current) {
              event.preventDefault()
              confirmWorkspaceRename()
            }
          }}
        />
        {workspaceRenameDuplicate && <div className={css.renameError} role="alert">{t('rename.workspace.duplicate', { name: workspaceRenameTrimmed })}</div>}
        {workspaceRenameError !== null && <div className={css.renameError} role="alert">{workspaceRenameError}</div>}
      </Modal>
    </div>
  )
}
