/**
 * @typedef {object} SessionSummary
 * @property {string} provider
 * @property {string} id
 * @property {string} title
 * @property {string} [cwd]
 * @property {string} [gitBranch]
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} messageCount
 * @property {string} [model]
 * @property {boolean} [archived] - the CLI's own archive state
 * @property {string} [path] - native transcript file, when the CLI keeps one
 *
 * @typedef {object} TranscriptCursor - boundary between transcript pages; `aligned` means a record there opens a turn.
 * @property {number|string} offset
 * @property {boolean} aligned
 * @property {string|null} [token] - opaque provider page token
 * @property {number} [base] - fallback timestamp for pages without one
 *
 * @typedef {object} TurnEvent - normalized, provider-independent transcript item.
 * @property {string} id - stable across streaming updates of the same item
 * @property {number} [seq] - assigned by the turn manager for live events
 * @property {number} ts
 * @property {'user'|'assistant'|'thinking'|'tool'|'turn'|'turn-start'|'turn-end'|'error'|'approval'|'question'|'notice'|'context'|'meta'} type
 * @property {string} [text]
 * @property {boolean} [done]
 * @property {string} [name] - tool name
 * @property {unknown} [input] - tool input
 * @property {string} [output]
 * @property {string} [hookEvent] - hook lifecycle event that produced a notice or context
 * @property {string} [hookName] - hook name that produced a notice or context
 * @property {'running'|'done'|'error'} [status]
 * @property {boolean} [isError]
 * @property {'start'|'end'} [phase]
 * @property {string} [reason]
 * @property {string} [turnId] - owning provider turn on boundary events
 * @property {number} [startedAt] - turn start time in ms on turn-start
 * @property {number} [endedAt] - turn end time in ms on turn-end
 * @property {'completed'|'interrupted'|'failed'} [status] - provider turn status on turn-end
 * @property {object} [usage]
 * @property {string} [requestId] - approval request identity
 * @property {string[]} [options] - approval decisions the CLI accepts
 * @property {object[]} [questions] - question prompts with selectable options
 * @property {boolean} [async] - the question accepts a normal message instead of a live answer
 * @property {string[][]} [answers] - answers a resolved question received
 * @property {string} [decision]
 * @property {string} [message]
 * @property {string} [model]
 * @property {string} [cwd]
 *
 * @typedef {object} TurnSink
 * @property {(event: TurnEvent) => void} emit
 * @property {(sessionId: string) => void} setSession
 * @property {(result: { status: 'done'|'error'|'cancelled', error?: string, usage?: object }) => void} finish
 *
 * @typedef {object} TurnHandle
 * @property {(request: TurnRequest) => void | Promise<void>} [steer] - feed a message into the running turn; throw with code 'not-live' when it ended
 * @property {() => void} cancel
 * @property {(requestId: string, decision: string) => void} answer
 * @property {(requestId: string, answers: string[][]) => void} [answerQuestion]
 * @property {() => void} dispose
 *
 * @typedef {object} TurnRequest
 * @property {string} [sessionId] - omit to start a new session
 * @property {string} cwd
 * @property {string} text - may be empty when images are attached
 * @property {{ id: string, mediaType: string }[]} [images] - pasted images already stored by the host's upload route
 * @property {object} [options] - provider-native launch options chosen by the user
 *
 * @typedef {object} AgentCliProvider
 * @property {string} id
 * @property {string} label
 * @property {() => Promise<{ available: boolean, command: string, version?: string, error?: string }>} detect
 * @property {() => Promise<SessionSummary[]>} listSessions
 * @property {(sessionId: string, page?: { before?: TranscriptCursor, from?: TranscriptCursor }) => Promise<{ session?: SessionSummary, events: TurnEvent[], tasks?: object[], usage?: object, cursor?: TranscriptCursor, hasEarlier?: boolean }>} readTranscript
 * @property {(sessionId: string, boundaryId: string) => Promise<string | null>} [compactionSummary] - the summary a compaction boundary wrote for the model
 * @property {(request: TurnRequest, sink: TurnSink) => Promise<TurnHandle>} startTurn
 * @property {() => Promise<{ id: string, label: string, description?: string, efforts?: string[], defaultEffort?: string, isDefault?: boolean }[]>} [listModels]
 * @property {() => Promise<{ model?: string, permissionMode?: string, effort?: string }>} [launchDefaults]
 * @property {() => Promise<{ name: string, description?: string, hint?: string }[]>} [listCommands] - native commands the CLI reports for this transport
 * @property {readonly string[]} [permissionModes]
 * @property {readonly string[]} [permissionAliases] - older mode ids still accepted from saved settings
 * @property {readonly string[]} [reasoningEfforts] - CLI-wide effort levels when models do not advertise their own
 * @property {readonly string[]} [commands] - slash commands the CLI accepts from this transport
 * @property {(sessionId: string, sink: TurnSink) => Promise<TurnHandle>} [compact]
 * @property {(sessionId: string, objective: string, sink: TurnSink) => Promise<TurnHandle>} [setGoal]
 * @property {(sessionId: string) => Promise<{ goal: object | null }>} [getGoal]
 * @property {(sessionId: string) => Promise<{ cleared: boolean }>} [clearGoal]
 * @property {(sessionId: string) => object[] | Promise<object[]>} [tasks]
 * @property {(sessionId: string) => Promise<SubagentEntry[]>} [subagentCatalog] - reachable descendant subagents in pre-order
 * @property {(parentSessionId: string, childId: string, page?: { before?: TranscriptCursor, from?: TranscriptCursor }) => Promise<{ session: SessionSummary, events: TurnEvent[], tasks?: object[], usage?: object, subagent?: SubagentEntry, cursor?: TranscriptCursor, hasEarlier?: boolean }>} [readSubagentTranscript]
 * @property {() => string[]} [heldSessions] - session ids whose CLI process this plugin started and still holds
 * @property {(sessionId: string) => { closed: boolean } | Promise<{ closed: boolean }>} [closeSession]
 * @property {(sessionId: string, title: string) => Promise<{ title: string }>} [renameSession] - apply the CLI's native session name
 * @property {(sessionId: string) => Promise<{ archived: boolean }>} [archiveThread] - apply the CLI's native archive state
 * @property {(sessionId: string) => Promise<{ unarchived: boolean }>} [unarchiveThread] - clear the CLI's native archive state
 * @property {(sessionId: string, cwd: string) => Promise<{ servers: McpServer[] }>} [mcpStatus]
 * @property {(sessionId: string, cwd: string, name: string) => Promise<unknown>} [mcpReconnect]
 * @property {(sessionId: string, cwd: string, name: string, enabled: boolean) => Promise<unknown>} [mcpToggle]
 * @property {(sessionId: string, cwd: string, name: string, cfg: object, scope: string) => Promise<unknown>} [mcpAdd]
 * @property {(sessionId: string, cwd: string, name: string, scope: string) => Promise<unknown>} [mcpRemove]
 * @property {(sessionId: string, cwd: string) => Promise<AuditStatus>} [auditStatus]
 * @property {(sessionId: string, cwd: string) => Promise<{ trusted: boolean }>} [auditTrust]
 * @property {(sessionId: string, cwd: string, name: string, approved: boolean) => Promise<{ name: string, approved: boolean }>} [auditMcp]
 * @property {(sessionId: string, cwd: string, key: string, trusted: boolean) => Promise<{ key: string, trusted: boolean }>} [auditHook]
 */

/**
 * @typedef {object} SubagentEntry
 * @property {string} id
 * @property {string} parentId
 * @property {string} label
 * @property {string} [name]
 * @property {'one-shot'|'continuable'|'unknown'} mode
 * @property {'running'|'inactive'} activity
 * @property {boolean} [lastTurnCompleted]
 * @property {number} [startedAt]
 * @property {number} [finishedAt]
 * @property {number} [tokens]
 * @property {string} [agentType]
 * @property {string} [model]
 * @property {string} [cwd]
 */

/**
 * @typedef {object} McpServer
 * @property {string} name
 * @property {'connected'|'failed'|'needs-auth'|'pending'|'disabled'} status
 * @property {string} [source]
 * @property {string} [error]
 * @property {{ name: string, readOnly: boolean }[]} tools
 * @property {boolean} [project]
 * @property {'approved'|'pending'|'rejected'} [approval]
 * @property {'user'|'project'} [blockedBy]
 *
 * @typedef {object} AuditStatus
 * @property {boolean} trusted
 * @property {McpServer[]} mcpServers
 * @property {object[]} hooks
 * @property {object|null} hookPolicy
 * @property {string[]} warnings
 * @property {string} [mcpError]
 * @property {string} [hookError]
 */

const REQUIRED_METHODS = ['detect', 'listSessions', 'readTranscript', 'startTurn']

/**
 * Live registry of agent CLI providers. Built-in providers register here the
 * same way a future bundle would register another CLI.
 */
export class AgentCliRegistry {
  #providers = new Map()

  /**
   * @param {AgentCliProvider} provider
   * @returns {() => void} disposer
   */
  register(provider) {
    if (!provider || typeof provider.id !== 'string' || provider.id === '' || typeof provider.label !== 'string') {
      throw new Error('agent-cli: a provider needs a non-empty id and label')
    }
    for (const method of REQUIRED_METHODS) {
      if (typeof provider[method] !== 'function') throw new Error(`agent-cli: provider "${provider.id}" lacks ${method}()`)
    }
    if (this.#providers.has(provider.id)) throw new Error(`agent-cli: provider "${provider.id}" is already registered`)
    this.#providers.set(provider.id, provider)
    return () => { this.#providers.delete(provider.id) }
  }

  /** @returns {AgentCliProvider[]} */
  list() {
    return [...this.#providers.values()]
  }

  /**
   * @param {string} id
   * @returns {AgentCliProvider}
   */
  get(id) {
    const provider = this.#providers.get(id)
    if (provider === undefined) throw new Error(`agent-cli: unknown provider "${id}"`)
    return provider
  }
}
