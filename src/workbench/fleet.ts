/**
 * Workbench (工作台) fleet data for the remote plugin's「Agent 看板」and
 *「事件检查」panels: one session family — the viewed session, its delegated
 * subagents and the shared Agent Teams task board — folded into the shape the
 * panels render.
 *
 * Ported from this author's MIT formation view, minus its price book: this
 * plugin shows no money figure (the large-currency concern the reference view
 * solved with a models.dev catalogue is deliberately out of scope here),
 * so `cost`/`currency` stay unset on every row and the panels render no figure.
 *
 * DATA SOURCES (dsh 0.3.0-alpha.1, verified against the shipped sources):
 *
 * - `ctx.sessions.get(id)` (`SessionStore`): the live `Session` object, or
 *   `undefined` for a session that is no longer attached. `snapshot()` and
 *   `measure()` both need that object, so a cold family member is read through
 *   `ctx.sessionQuery.observeSession(id, {projectionMode:'all'})` exactly once.
 *
 * - `ctx.sessionProjections.getProjections(session, keys)` — synchronous, incremental
 *   per-session folds: `tokenUsage` (four disjoint buckets), `contextPressure`
 *   (`pressureTokens`/`projectedTokens`/`contextWindow`), `contextBreakdown`
 *   (system/tools/message tokens), `sessionStats` (turns, steps, llmMs, toolMs),
 *   `modelSelection` (newest route + reasoning effort), `title`, and `agentTeam`
 *   (the Agent Teams task board: subject/status/owner/blockedBy/writeScopes).
 *
 * - `ctx.subagents.listDescendants(rootId)` — the durable catalog of the whole
 *   subagent family with `id`, `parentId`, `depth`, `mode`, `name`/`label`.
 *
 * - `ctx.agents.get(id)?.status` — DSH's own `'idle' | 'running'` turn truth.
 *
 * - `ctx.on('session/event', (session, event) => …)` — incremental feed for the
 *   per-session comms fold (cross-agent messages, delegation facts). Reading the
 *   whole log for every poll would copy thousands of events per tick, so each
 *   session's log is folded once and then extended by these events.
 *
 * EVERY service read is soft: `ctx.get(name)` returns `unknown`, values are
 * narrowed structurally, and a partial composition degrades to fewer rows
 * instead of failing the RPC. Money cost is deliberately absent: this plugin
 * ships no price book, so the protocol field stays unset and the UI renders no
 * figure.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {
  FleetAgentInfo,
  FleetCategoryKey,
  FleetContext,
  FleetDelegationRow,
  FleetMessageRow,
  FleetTaskInfo,
  FleetUsage,
  TasksFleetResult,
  TasksMessageResult,
} from '../protocol.ts'
import { FLEET_MESSAGE_TEXT_MAX } from '../protocol.ts'

/**
 * `tasks.fleet` result plus the pre-cap list totals the workbench UI reads.
 *
 * Additive and optional on the wire: an older host omits them and the client
 * falls back to the loaded lengths. They are declared beside the producer
 * (instead of `protocol.ts`) so this batch stays inside the workbench files;
 * fold them into `TasksFleetResult` when the wire contract next changes.
 */
export interface FleetSnapshot extends TasksFleetResult {
  /** Messages across the family BEFORE every cap (per-session fold and `MAX_MESSAGES`). */
  messageTotal?: number
  /** Team tasks BEFORE the `MAX_TASKS` slice. */
  taskTotal?: number
}

/** How long one assembled snapshot is served from memory. */
const SNAPSHOT_TTL_MS = 1500

/** Hard caps: the panel renders a bounded family, not an unbounded dump. */
const MAX_AGENTS = 40
const MAX_MESSAGES = 400
const MAX_TASKS = 200
const MAX_MESSAGES_PER_SESSION = 60

/**
 * How many sessions' event folds are retained.
 *
 * Same ceiling as the cold-facts cache: a long-lived host meets one session per
 * conversation, and every fold holds up to {@link MAX_MESSAGES_PER_SESSION}
 * message excerpts, so an uncapped map grows with the user's history. An evicted
 * fold is simply re-seeded from its log on next use (see `foldFor`).
 */
const MAX_FOLDS = 64

/**
 * Hard ceiling of an ON-DEMAND full message read.
 *
 * The snapshot excerpt is {@link FLEET_MESSAGE_TEXT_MAX} (800) because a family
 * poll must stay light; this ceiling only bounds one body the user explicitly
 * opened. Measured 2026-12-03: the longest recorded cross-agent message is
 * 36 196 chars, so 48 K clears every real message while still refusing a
 * pathological one.
 */
const MESSAGE_FULL_TEXT_MAX = 48_000

/** Budget for one cold session read (the route awaits it). */
const COLD_READ_TIMEOUT_MS = 5000

/** Deadline for the descendant catalog read. */
const CATALOG_TIMEOUT_MS = 4000

/** How long a failed cold session read is skipped before it is retried. */
const COLD_FAILURE_BACKOFF_MS = 60_000

/**
 * Lifetime of one descendant-catalog read.
 *
 * `subagents.listDescendants` walks the catalog (one observation per child),
 * which measured several hundred milliseconds — too much for a 3 s poll. The
 * family only changes when a child is spawned, and that event clears the cache.
 *
 * A FAILED read is cached for this same window (with its warning), because the
 * read sits on the request path: without it, a catalog that keeps timing out
 * would burn its whole 4 s deadline on every poll and delay every snapshot.
 */
const CATALOG_CACHE_MS = 5_000

/** Projection keys this service reads; absent keys simply yield no value. */
const PROJECTION_KEYS = [
  'tokenUsage',
  'contextPressure',
  'contextBreakdown',
  'sessionStats',
  'modelSelection',
  'title',
  'agentTeam',
  'subagentCatalog',
  'contextTimeline',
] as const

// ---------------------------------------------------------------------------
// structural service views
// ---------------------------------------------------------------------------

/** One narrowed session header. */
interface SessionHeaderLike {
  id: string
  parentSession?: string
  origin?: string
  createdAt?: number
  cwd?: string
}

/** The live `Session` face this service touches. */
interface LiveSessionLike {
  header: SessionHeaderLike
  id?: string
}

/** `SessionStore` face. */
interface SessionsServiceLike {
  get?: (id: string) => unknown
  list?: () => unknown
}

/** `AgentRegistry` face. */
interface AgentsServiceLike {
  get?: (id: string) => unknown
}

/** `SubagentRuntime` face. */
interface SubagentsServiceLike {
  listDescendants?: (rootSessionId: string, signal?: AbortSignal) => Promise<unknown>
}

/**
 * `ctx.sessionProjections` face. `getProjections` is the 0.3.0 read face;
 * `snapshot` is its deprecated predecessor, kept as a fallback. A stopped
 * unit reports through the snapshot's `meta`/`error` instead of throwing
 * (0.3.0), so the prefix values here simply degrade like an absent key.
 */
interface ProjectionsServiceLike {
  getProjections?: (session: unknown, keys?: readonly string[]) => unknown
  snapshot?: (session: unknown, keys?: readonly string[]) => unknown
}

/**
 * `ctx.sessionQuery` face (cold reads only).
 *
 * `observeSession` is the ONE cold read face DSH still offers (dsh 0.2.3-alpha.3:
 * `inspectSession` was removed in 0.2.3-alpha.1, so a call to it is simply
 * absent and every cold member stayed unreadable). `projectionMode: 'all'` is
 * the only mode that computes projections for a prepared Session.
 */
interface SessionQueryLike {
  observeSession?: (
    id: string,
    options?: { signal?: AbortSignal; projectionMode?: 'all' | 'none' },
  ) => Promise<unknown>
}

/** `ctx.tokenMeter` face (surface pricing for the composition bar). */
interface TokenMeterLike {
  measure?: (session: unknown) => unknown
}

/** One catalog entry distilled. */
interface CatalogRow {
  id: string
  parentId: string
  depth: number
  mode?: 'one-shot' | 'continuable' | 'external' | 'unknown'
  label?: string
  name?: string
  running: boolean
}

/** One family member while the snapshot is assembled. */
interface FamilyMember {
  id: string
  parentId?: string
  depth: number
  isRoot: boolean
  mode?: 'one-shot' | 'continuable' | 'external' | 'unknown'
  label?: string
  name?: string
  createdAt?: number
}

/** One folded session log: the cross-agent traffic plus identity facts. */
interface SessionFold {
  /** Number of OWN events folded so far (index into the log after the inherited prefix). */
  count: number
  /** Last folded seq (-1 for an empty log). */
  cursor: number
  messages: FleetMessageRow[]
  /** Messages dropped by the per-session cap (`shift()`ed out of `messages`). */
  droppedMessages: number
  delegations: FleetDelegationRow[]
  firstTime?: number
  lastTime?: number
  /** Newest `request/header` / `model/selection` route seen in the log. */
  model?: string
  modelProvider?: string
  effort?: string
  /** `subagent/descriptor` facts (children record their own identity). */
  descriptorLabel?: string
  descriptorDescription?: string
  descriptorProvider?: string
  descriptorModel?: string
  descriptorEffort?: string
  /** `team/member` names keyed by member session id. */
  memberNames: Map<string, string>
  memberDescriptions: Map<string, string>
}

/** One family member's derived read: the row plus the comms it contributes. */
interface MemberRead {
  agent: FleetAgentInfo
  messages: FleetMessageRow[]
  /** Messages this member dropped at the per-session cap (see `SessionFold`). */
  droppedMessages: number
  delegations: FleetDelegationRow[]
  memberNames: Map<string, string>
  memberDescriptions: Map<string, string>
}

/**
 * One detached session's OBSERVED facts, cached for the process life.
 *
 * Everything here is role-independent: the same session is the fleet root while
 * its own conversation is on screen and a child member of the lead's family
 * afterwards. Caching the derived `FleetAgentInfo` instead (the 2026-12-01 field
* report) baked the FIRST role into the row — a session first read as a root came
* back with `depth: 0 / isSelf true / no parentId` inside the lead's family, which
 * the graph laid out as a second root overlapping the lead.
 */
interface ColdFacts {
  header?: SessionHeaderLike
  /** Projection cut at the observed log position. */
  snapshot: unknown
  /** Folded log: comms, delegation edges, member names and the newest route. */
  fold: SessionFold
}

/**
 * The reference plugin's own fold, read from the `contextTimeline` projection.
 *
 * When the reference plugin is part of the composition this projection carries
 * the exact per-category context composition, the route and the context window.
 * It is a SOFT dependency: a host without the projection simply gets the
 * composition from the token meter instead.
 */
interface TimelineHeadLike {
  current?: Record<string, number>
  contextWindow?: number
  model?: string
  provider?: string
  reasoningEffort?: string
}

// ---------------------------------------------------------------------------
// narrowing helpers
// ---------------------------------------------------------------------------

/** Narrow one object-shaped value. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Narrow one non-empty string. */
function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Narrow one finite number. */
function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Soft-read one host service. */
function readService<T>(ctx: Context, name: string): T | undefined {
  try {
    const value: unknown = ctx.get(name)
    return value === undefined || value === null ? undefined : value as T
  } catch {
    return undefined
  }
}

/** Concatenate the text blocks of an event content array. */
function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    const text = asRecord(block)?.text
    if (typeof text === 'string') out += text
  }
  return out
}

/** Text blocks of one content array, kept separate (a settled notice has four roles). */
function textBlocksOfContent(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const blocks: string[] = []
  for (const block of content) {
    const text = asRecord(block)?.text
    if (typeof text === 'string' && text !== '') blocks.push(text)
  }
  return blocks
}

/** Run one cold read under a hard wall-clock deadline. */
function withDeadline<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error(`cold read timed out after ${ms}ms`))
    }, ms)
  })
  const call = Promise.resolve().then(() => run(controller.signal))
  return Promise.race([call, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

// ---------------------------------------------------------------------------
// event folding
// ---------------------------------------------------------------------------

/** Envelope prefix of a relayed agent message. */
const RELAY_PREFIX = /^(?:Agent \S+ sent a message: |Team message from ([^:\n]{1,64}):\s*)/
/** Envelope prefix of a team mailbox message. */
const MAILBOX_PREFIX = /^Team message \S+ from ([^:]{1,64}):\s*/
/** Clip with an ellipsis, reporting whether it cut. */
function clip(text: string, max: number): { text: string; cut: boolean } {
  return text.length > max ? { text: text.slice(0, max) + '…', cut: true } : { text, cut: false }
}

/**
 * Role markers of the runtime-owned `subagent-settled` notice.
 *
 * `dsh-subagent/src/continuation-messages.ts` writes the summary first, then
 * either `Its closing message:` + the child's final text blocks, or one of two
 * fixed sentences, then `Structured result: <json>`, then the diagnostic. The
 * host used to concatenate them into one string, so the closing text was only
 * visible through the 800-char excerpt path — and not at all for a short notice
 * (`summary` existed, so the inspector blanked the body).
 */
const SETTLED_CLOSING_MARKER = 'Its closing message:'
const SETTLED_NO_CLOSING = 'It left no closing message.'
const SETTLED_OMITTED = 'It sent you a message just before finishing, so its closing message is omitted.'
const SETTLED_STRUCTURED_PREFIX = 'Structured result: '

/** The two diagnostic tails the runtime appends after a settled child's output. */
function isSettledDiagnostic(text: string): boolean {
  return text.startsWith('Subagent failure (code:') || text === 'The user stopped this subagent.'
}

/** The four fields of one settled notice, split back out of its content blocks. */
interface SettledFields {
  summary?: string
  report?: string
  structured?: string
  diagnostic?: string
  text: string
}

/**
 * Split one settled notice into summary / closing report / structured / diagnostic.
 *
 * `report` is the closing message (or the runtime's "no closing message" /
 * "closing message is omitted" sentence); it is what the inspector renders as
 * the body and what the excerpt/full-read path carries. Unrecognised content
 * (older hosts, hand-built notices) falls back to every non-summary text block
 * so nothing is lost.
 */
function settledFieldsOf(source: Record<string, unknown> | undefined, content: unknown): SettledFields {
  const summary = typeof source?.summary === 'string' ? source.summary.trim() : ''
  const blocks = textBlocksOfContent(content)
  let rest = blocks.slice()
  // The first block is the one-line summary the runtime wrote. `source.summary`
  // is the bounded copy (it may end in `…`), so compare on its visible head.
  if (rest.length > 0 && summary !== '') {
    const head = summary.endsWith('…') ? summary.slice(0, -1) : summary
    const first = rest[0]!.trim()
    if (first === summary || (head !== '' && first.startsWith(head))) rest.shift()
  }
  let structured: string | undefined
  let diagnostic: string | undefined
  const structuredAt = rest.findIndex(block => block.startsWith(SETTLED_STRUCTURED_PREFIX))
  if (structuredAt >= 0) {
    const raw = rest[structuredAt]!.slice(SETTLED_STRUCTURED_PREFIX.length).trim()
    if (raw !== '') structured = raw
    const trailing = rest.slice(structuredAt + 1).join('\n').trim()
    if (trailing !== '') diagnostic = trailing
    rest = rest.slice(0, structuredAt)
  }
  let report: string | undefined
  if (rest.length > 0) {
    const first = rest[0]!.trim()
    if (first === SETTLED_CLOSING_MARKER) {
      let body = rest.slice(1)
      // Without a structured block the runtime still appends its diagnosis last.
      if (structured === undefined && body.length > 1 && isSettledDiagnostic(body[body.length - 1]!.trim())) {
        diagnostic = body[body.length - 1]!.trim()
        body = body.slice(0, -1)
      }
      const joined = body.join('\n').trim()
      if (joined !== '') report = joined
    } else if (first === SETTLED_NO_CLOSING || first === SETTLED_OMITTED) {
      report = first
      if (structured === undefined && rest.length > 1) {
        const trailing = rest.slice(1).join('\n').trim()
        if (trailing !== '') diagnostic = trailing
      }
    } else {
      const joined = rest.join('\n').trim()
      if (joined !== '') report = joined
    }
  }
  if (report === undefined) {
    // Unrecognised/historical content: keep what is not the summary as the body.
    const fallback = blocks.join('\n').trim()
    if (fallback !== '') report = fallback
  }
  return {
    ...(summary !== '' ? { summary } : {}),
    ...(report !== undefined ? { report } : {}),
    ...(structured !== undefined ? { structured } : {}),
    ...(diagnostic !== undefined ? { diagnostic } : {}),
    text: report ?? summary,
  }
}

/**
 * Split a row key back into the parts {@link messageOf} composed it from.
 *
 * The key is `<to>:<seq>:<time>:<kind>`. Session ids carry no colon, and the
 * last three segments are fixed-shape numbers plus a kind, so parsing from the
 * RIGHT keeps an id with an unexpected separator intact.
 */
function partsOfKey(key: string): { to: string; seq: number; time: number; kind: string } | undefined {
  const segments = key.split(':')
  if (segments.length < 4) return undefined
  const kind = segments[segments.length - 1]
  const time = Number(segments[segments.length - 2])
  const seq = Number(segments[segments.length - 3])
  const to = segments.slice(0, segments.length - 3).join(':')
  if (to === '' || !Number.isFinite(seq) || !Number.isFinite(time) || kind === undefined) return undefined
  return { to, seq, time, kind }
}

/** Newest-first ordering used by the merged message list. */
function compareMessages(a: FleetMessageRow, b: FleetMessageRow): number {
  return (b.time - a.time) || (a.key < b.key ? -1 : 1)
}

/** One `user/message` event's comms row, when it is cross-agent traffic. */
function messageOf(seq: number, time: number, data: Record<string, unknown>, to: string): FleetMessageRow | null {
  const source = asRecord(data.source)
  const kind = source?.kind
  let row: FleetMessageRow | null = null
  if (kind === 'agent-message' || kind === 'team-message') {
    const raw = textOfContent(data.content)
    const prefix = kind === 'team-message' ? MAILBOX_PREFIX : RELAY_PREFIX
    const framed = prefix.exec(raw)
    const text = raw.replace(prefix, '')
    if (text.trim() === '') return null
    row = {
      key: `${to}:${seq}:${time}:${kind === 'agent-message' ? 'relay' : 'mailbox'}`,
      to,
      seq,
      time,
      kind: kind === 'agent-message' ? 'relay' : 'mailbox',
      text,
    }
    const from = kind === 'agent-message' ? source?.senderSessionId : source?.senderId
    if (typeof from === 'string' && from !== '') row.from = from
    const fromName = typeof source?.senderName === 'string' && source.senderName !== ''
      ? source.senderName
      : framed?.[1]
    if (fromName !== undefined && fromName !== '') row.fromName = fromName
  } else if (kind === 'subagent-settled') {
    const fields = settledFieldsOf(source, data.content)
    if (fields.text.trim() === '') return null
    row = {
      key: `${to}:${seq}:${time}:settled`,
      to,
      seq,
      time,
      kind: 'settled',
      text: fields.text,
      ...(fields.summary !== undefined ? { summary: fields.summary } : {}),
      ...(fields.report !== undefined ? { report: fields.report } : {}),
      ...(fields.structured !== undefined ? { structured: fields.structured } : {}),
      ...(fields.diagnostic !== undefined ? { diagnostic: fields.diagnostic } : {}),
    }
    const from = source?.senderSessionId
    if (typeof from === 'string' && from !== '') row.from = from
  }
  if (row === null) return null
  return row
}

/** One delegation fact from a `subagent/catalog` event. */
function delegationOf(seq: number, from: string, data: Record<string, unknown>): FleetDelegationRow | null {
  const childId = asString(data.childId)
  const childCreatedAt = asFiniteNumber(data.childCreatedAt)
  if (childId === undefined || childCreatedAt === undefined) return null
  const mode = data.mode
  if (mode !== 'one-shot' && mode !== 'continuable' && mode !== 'external' && mode !== 'unknown') return null
  if (mode === 'continuable' && asString(data.label) === undefined) return null
  const label = asString(data.label)
  return {
    key: `${from}:${seq}:${childId}`,
    from,
    to: childId,
    seq,
    time: childCreatedAt,
    mode,
    ...(label !== undefined ? { label } : {}),
  }
}

/** An empty fold for one session. */
function emptyFold(): SessionFold {
  return {
    count: 0,
    cursor: -1,
    messages: [],
    droppedMessages: 0,
    delegations: [],
    memberNames: new Map(),
    memberDescriptions: new Map(),
  }
}

/**
 * Fold ONE session event into its fold.
 *
 * Only facts the panels render are extracted: cross-agent messages, delegation
 * edges, member names, the newest route, and the first/last event time.
 */
function foldEvent(fold: SessionFold, entry: unknown, sessionId: string): void {
  const event = asRecord(entry)
  if (event === undefined) return
  const type = event.type
  if (typeof type !== 'string') return
  const seq = asFiniteNumber(event.seq) ?? 0
  const time = asFiniteNumber(event.time) ?? 0
  fold.cursor = seq
  if (time > 0) {
    if (fold.firstTime === undefined || time < fold.firstTime) fold.firstTime = time
    if (fold.lastTime === undefined || time > fold.lastTime) fold.lastTime = time
  }
  const data = asRecord(event.data)
  if (data === undefined) return
  switch (type) {
    case 'user/message': {
      const row = messageOf(seq, time, data, sessionId)
      if (row !== null) {
        // The fold carries EXCERPTS only (see FleetMessageRow.clipped); the
        // full body is re-read on demand by `message()`. Keeping the full text
        // in every live fold would hold a family's whole traffic in memory.
        const cut = clip(row.text, FLEET_MESSAGE_TEXT_MAX)
        row.text = cut.text
        if (cut.cut) row.clipped = true
        // A settled row's closing message, structured result and diagnostic ride
        // the same poll, so they share the same excerpt ceiling as the body.
        for (const field of ['report', 'structured', 'diagnostic'] as const) {
          const value = row[field]
          if (value === undefined) continue
          const clipped = clip(value, FLEET_MESSAGE_TEXT_MAX)
          row[field] = clipped.text
          if (clipped.cut) row.clipped = true
        }
        fold.messages.push(row)
        if (fold.messages.length > MAX_MESSAGES_PER_SESSION) {
          fold.messages.shift()
          fold.droppedMessages += 1
        }
      }
      return
    }
    case 'subagent/catalog': {
      const row = delegationOf(seq, sessionId, data)
      if (row !== null && !fold.delegations.some(existing => existing.to === row.to)) fold.delegations.push(row)
      return
    }
    case 'subagent/descriptor': {
      fold.descriptorLabel = asString(data.label) ?? fold.descriptorLabel
      fold.descriptorDescription = asString(data.description) ?? fold.descriptorDescription
      fold.descriptorProvider = asString(data.agentProvider) ?? asString(data.provider) ?? fold.descriptorProvider
      fold.descriptorModel = asString(data.agentModel) ?? fold.descriptorModel
      fold.descriptorEffort = asString(data.agentReasoningEffort) ?? fold.descriptorEffort
      return
    }
    case 'team/member': {
      const member = asRecord(data.member)
      const id = asString(member?.id)
      const name = asString(member?.name)
      if (id === undefined || name === undefined) return
      fold.memberNames.set(id, name)
      const description = asString(member?.description)
      if (description !== undefined) fold.memberDescriptions.set(id, description)
      // An active team member is a delegation edge even when its catalog event
      // is absent (historical Team builds): count it once, like the reference.
      if (member?.phase === 'active' && id !== asString(data.teamId) && !fold.delegations.some(row => row.to === id)) {
        fold.delegations.push({
          key: `${sessionId}:${seq}:${id}`,
          from: sessionId,
          to: id,
          seq,
          time,
          mode: 'continuable',
          ...(description !== undefined ? { label: description } : {}),
        })
      }
      return
    }
    case 'request/header': {
      const header = asRecord(data.header)
      const config = asRecord(header?.config)
      fold.modelProvider = asString(config?.provider) ?? fold.modelProvider
      fold.model = asString(config?.model) ?? fold.model
      fold.effort = asString(config?.reasoningEffort) ?? fold.effort
      return
    }
    case 'model/selection': {
      fold.modelProvider = asString(data.provider) ?? fold.modelProvider
      fold.model = asString(data.model) ?? fold.model
      fold.effort = asString(data.reasoningEffort) ?? fold.effort
      return
    }
    default:
      return
  }
}

/** Apply a batch of events to one session's fold. */
function foldEvents(fold: SessionFold, events: readonly unknown[], sessionId: string, from = 0): void {
  const start = Math.min(Math.max(0, from), events.length)
  for (let index = start; index < events.length; index += 1) foldEvent(fold, events[index], sessionId)
  fold.count = events.length - start
}

// ---------------------------------------------------------------------------
// projection narrowing
// ---------------------------------------------------------------------------

/** Read one projection value out of a snapshot. */
function projectionValue(snapshot: unknown, key: string): unknown {
  return asRecord(asRecord(snapshot)?.values)?.[key]
}

/** Token usage of one session. */
function usageOf(value: unknown): FleetUsage {
  const record = asRecord(value)
  const uncached = asFiniteNumber(record?.uncachedInputTokens) ?? 0
  const output = asFiniteNumber(record?.outputTokens) ?? 0
  const cacheRead = asFiniteNumber(record?.cacheReadTokens) ?? 0
  const cacheWrite = asFiniteNumber(record?.cacheWriteTokens) ?? 0
  return {
    uncachedInputTokens: uncached,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    total: uncached + output + cacheRead + cacheWrite,
  }
}

/**
 * Context occupancy of one session.
 * @param pressureValue - `contextPressure` projection value.
 * @param parts - composition buckets, already resolved (reference fold or meter).
 * @param windowHint - context window from the reference fold, when it reported one.
 */
function contextOf(
  pressureValue: unknown,
  parts: Record<FleetCategoryKey, number>,
  windowHint?: number,
): FleetContext {
  const pressure = asRecord(pressureValue)
  const projected = asFiniteNumber(pressure?.projectedTokens)
  const sampled = asFiniteNumber(pressure?.pressureTokens)
  const used = projected ?? sampled ?? 0
  const window = asFiniteNumber(pressure?.contextWindow) ?? windowHint
  const pct = window !== undefined && window > 0 ? Math.min(100, Math.round((used / window) * 1000) / 10) : null
  return {
    used,
    ...(window !== undefined ? { window } : {}),
    pct,
    parts,
  }
}

/** `modelSelection` → `{ provider, model, effort }`. */
function selectionOf(value: unknown): { provider?: string; model?: string; effort?: string } {
  const record = asRecord(value)
  // D9-N3: rc.4 wire `next` (= pending ?? lastUsed) is the CURRENT effective
  // selection, so it wins over `lastUsed`; `pending` is the older spelling.
  const face = asRecord(record?.next) ?? asRecord(record?.lastUsed) ?? asRecord(record?.pending)
  if (face === undefined) return {}
  return {
    ...(asString(face.provider) !== undefined ? { provider: asString(face.provider) } : {}),
    ...(asString(face.model) !== undefined ? { model: asString(face.model) } : {}),
    ...(asString(face.reasoningEffort) !== undefined ? { effort: asString(face.reasoningEffort) } : {}),
  }
}

/** `sessionStats` → steps/turns/busy time. */
function statsOf(value: unknown): { steps: number; turns: number; busyMs?: number } {
  const record = asRecord(value)
  const steps = asFiniteNumber(record?.steps) ?? 0
  const turns = asFiniteNumber(record?.turns) ?? 0
  const llmMs = asFiniteNumber(record?.llmMs) ?? 0
  const toolMs = asFiniteNumber(record?.toolMs) ?? 0
  return { steps, turns, ...(llmMs + toolMs > 0 ? { busyMs: llmMs + toolMs } : {}) }
}

/** `agentTeam` projection → the task board rows. */
function tasksOf(value: unknown): { enabled: boolean; tasks: FleetTaskInfo[]; failure?: string } {
  const record = asRecord(value)
  if (record === undefined) return { enabled: false, tasks: [] }
  const enabled = record.enabled !== false
  const failure = asString(record.failure)
  const tasks: FleetTaskInfo[] = []
  if (Array.isArray(record.tasks)) {
    for (const entry of record.tasks) {
      const task = asRecord(entry)
      if (task === undefined) continue
      const id = asString(task.id)
      const subject = asString(task.subject)
      const status = task.status
      if (id === undefined || subject === undefined) continue
      if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') continue
      const strings = (raw: unknown): string[] =>
        Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string' && item !== '') : []
      tasks.push({
        id,
        revision: asFiniteNumber(task.revision) ?? 0,
        subject,
        description: asString(task.description) ?? '',
        status,
        ...(asString(task.ownerId) !== undefined ? { ownerId: asString(task.ownerId) } : {}),
        ...(asString(task.ownerName) !== undefined ? { ownerName: asString(task.ownerName) } : {}),
        blockedBy: strings(task.blockedBy),
        writeScopes: strings(task.writeScopes),
        ready: task.ready === true,
        warnings: strings(task.writeScopeWarnings),
      })
    }
  }
  return { enabled, tasks, ...(failure !== undefined ? { failure } : {}) }
}

/** `contextTimeline` (reference fold) → the head fields this service uses. */
function timelineHeadOf(value: unknown): TimelineHeadLike | null {
  const head = asRecord(value)
  if (head === undefined) return null
  const current = asRecord(head.current)
  return {
    ...(current === undefined ? {} : { current: current as Record<string, number> }),
    ...(asFiniteNumber(head.contextWindow) !== undefined ? { contextWindow: asFiniteNumber(head.contextWindow) } : {}),
    ...(asString(head.model) !== undefined ? { model: asString(head.model) } : {}),
    ...(asString(head.provider) !== undefined ? { provider: asString(head.provider) } : {}),
    ...(asString(head.reasoningEffort) !== undefined ? { reasoningEffort: asString(head.reasoningEffort) } : {}),
  }
}

/** Composition buckets from the reference fold's `current` record. */
function partsOfHead(head: TimelineHeadLike | null): Record<FleetCategoryKey, number> | null {
  const current = head?.current
  if (current === undefined) return null
  const bucket = (key: string): number => {
    const value = current[key]
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  }
  return {
    system: bucket('system'),
    tools: bucket('tools'),
    user: bucket('user'),
    inject: bucket('inject'),
    skill: bucket('skill'),
    assistant: bucket('assistant'),
    tool: bucket('tool'),
  }
}

/** The live `Session` face's event readers (dsh 0.3.0-rc.2). */
interface SessionEventsFace {
  /** Whole committed log, fork-inherited prefix included. */
  snapshotEvents?: () => readonly unknown[]
  /** Only the events this session owns (everything after the inherited prefix). */
  ownEvents?: () => readonly unknown[]
  /** Legacy/plain-object log used by the unit harness. */
  events?: readonly unknown[]
  /** Number of leading events inherited from the fork parent. */
  inheritedEventCount?: unknown
}

/** Validated fork-inherited event count of a live session (0 when unknown). */
function inheritedEventCountOf(face: SessionEventsFace): number {
  const value = asFiniteNumber(face.inheritedEventCount)
  return value !== undefined && value >= 0 ? Math.floor(value) : 0
}

/**
 * This session's OWN committed events (the fork-inherited prefix removed).
 *
 * A `subagent_fork` child's log starts with the parent's events (`snapshotEvents()`
 * includes them, and `SessionObservation.events` is the whole log too). Folding
 * that prefix under the CHILD's id used to duplicate the parent's cross-agent
 * messages and catalog events as if the child had sent them. `Session.ownEvents()`
 * is the host's cut (it delegates to `snapshotEvents(inheritedEventCount)`); when
 * a host/plain fake has no `ownEvents`, slice by `inheritedEventCount` instead.
 */
function eventsOfSession(session: unknown): readonly unknown[] | undefined {
  const face = session as SessionEventsFace | null
  if (face === null || face === undefined) return undefined
  try {
    if (typeof face.ownEvents === 'function') {
      const own = face.ownEvents()
      if (Array.isArray(own)) return own
    }
  } catch {
    // Fall through to the range read; a failed ownEvents() must not blank the panel.
  }
  const inherited = inheritedEventCountOf(face)
  try {
    if (typeof face.snapshotEvents === 'function') {
      const all = face.snapshotEvents()
      return Array.isArray(all) ? all.slice(inherited) : undefined
    }
  } catch {
    return undefined
  }
  return Array.isArray(face.events) ? face.events.slice(inherited) : undefined
}

/**
 * The WHOLE committed log of one live session (fork prefix included).
 *
 * Only context pricing reads this: a fork child's token-meter surface includes
 * the inherited events, so their `seq → kind` lookup must see the full log even
 * though the comms fold only sees own events.
 */
function fullEventsOfSession(session: unknown): readonly unknown[] | undefined {
  const face = session as SessionEventsFace | null
  if (face === null || face === undefined) return undefined
  try {
    if (typeof face.snapshotEvents === 'function') {
      const all = face.snapshotEvents()
      if (Array.isArray(all)) return all
    }
  } catch {
    return undefined
  }
  return Array.isArray(face.events) ? face.events : undefined
}

/**
 * Distill one `sessionQuery.observeSession` lease into the facts the fold needs.
 *
 * A `SessionObservation` carries the immutable header, the exact event log and
 * — under `projectionMode:'all'` — the projection cut, all at ONE log position,
 * so the three readings cannot disagree. A lease without that shape yields
 * `null` instead of a half-filled agent row.
 */
interface DistilledObservation {
  header?: SessionHeaderLike
  /** The WHOLE observed log; callers cut the inherited prefix with `inheritedEventCount`. */
  events: readonly unknown[]
  /** Exact fork-inherited prefix length of {@link events} (clamped to its length). */
  inheritedEventCount: number
  snapshot: unknown
}

function distillObservation(value: unknown): DistilledObservation | null {
  const record = asRecord(value)
  if (record === undefined) return null
  const header = asRecord(record.header)
  const events = Array.isArray(record.events) ? record.events as readonly unknown[] : undefined
  const headerId = asString(header?.id)
  if (header === undefined || headerId === undefined || events === undefined) return null
  const inheritedRaw = asFiniteNumber(record.inheritedEventCount)
  return {
    header: narrowHeader(header, headerId),
    events,
    inheritedEventCount: inheritedRaw !== undefined && inheritedRaw >= 0
      ? Math.min(Math.floor(inheritedRaw), events.length)
      : 0,
    // `ProjectionSnapshot` ({asOfSeq, values}); absent when the host registered
    // no client-visible unit, which leaves every projection value undefined.
    snapshot: record.projections,
  }
}

/** Narrow one `SessionHeader` to the identity fields this service reads. */
function narrowHeader(header: Record<string, unknown>, id: string): SessionHeaderLike {
  const parentSession = asString(header.parentSession)
  const origin = asString(header.origin)
  const createdAt = asFiniteNumber(header.createdAt)
  const cwd = asString(header.cwd)
  return {
    id,
    ...(parentSession === undefined ? {} : { parentSession }),
    ...(origin === undefined ? {} : { origin }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(cwd === undefined ? {} : { cwd }),
  }
}

/**
 * Release one observation lease.
 *
 * `SessionObservation` is disposable through `Symbol.dispose`; a lease is
 * otherwise pinned in the query cache for the process life. Releasing must never
 * turn a readable snapshot into a failure, so every shape and throw is swallowed.
 */
function releaseObservation(value: unknown): void {
  if (value === null || value === undefined) return
  try {
    const release = (value as { [Symbol.dispose]?: unknown })[Symbol.dispose]
    if (typeof release === 'function') (release as () => void).call(value)
  } catch {
    // A failed release is not a read failure.
  }
}

// ---------------------------------------------------------------------------
// the service
// ---------------------------------------------------------------------------

/**
 * Fleet snapshot facade (host singleton, created once per plugin mount).
 *
 * The service keeps three caches, each bounded:
 * - `folds` — one incremental event fold per family session (seeded from the
 *   live log once, then grown by `session/event`);
 * - `cold` — derived results for sessions that are no longer attached, read
 *   once through `sessionQuery.observeSession`;
 * - `snapshots` — the assembled answer, served for {@link SNAPSHOT_TTL_MS}.
 */
export class FleetService {
  private readonly folds = new Map<string, SessionFold>()
  /** Detached sessions' observed facts, keyed by session id (never by role). */
  private readonly coldFacts = new Map<string, ColdFacts>()
  /** Detached members whose read is in flight (dedupes concurrent polls). */
  private readonly coldInflight = new Map<string, Promise<void>>()
  /** Detached members whose read failed, with the retry backoff window. */
  private readonly coldFailures = new Map<string, number>()
  /**
   * Warnings produced by BACKGROUND cold reads, waiting for the next snapshot.
   *
   * A cold read finishes after the request that started it answered, so it
   * cannot report into that request's `warnings` (already serialized). Stashing
   * them here and draining on the next assemble() reports each failure exactly
   * once, in a snapshot a client actually receives.
   */
  private readonly coldWarnings = new Map<string, string[]>()
  /** Descendant-catalog reads, every root recent enough to matter. */
  private readonly catalogCache = new Map<string, { at: number; rows: CatalogRow[]; failure?: string }>()
  private readonly snapshots = new Map<string, { at: number; value: FleetSnapshot }>()
  private readonly inflight = new Map<string, Promise<FleetSnapshot>>()
  /**
   * Per-session seq → event KIND table, for pricing the context-composition bar.
   *
   * Cached separately from {@link folds} because it answers a different question
   * (which event owns a surface node's seq) and is keyed by the log length, so it
   * can never serve a stale table: a grown log rebuilds it.
   */
  private readonly seqKinds = new Map<string, { length: number; kinds: Map<number, { type: string; data?: unknown }> }>()
  private readonly disposers: Array<() => void> = []
  private disposed = false

  /**
   * @param ctx - host plugin context.
   */
  constructor(private readonly ctx: Context) {
    // Live event feed: extend a session's fold without re-reading its log.
    const on = (this.ctx as unknown as {
      on?: (event: string, handler: (session: unknown, event: unknown) => void) => unknown
    }).on
    if (typeof on === 'function') {
      try {
        const disposer = on.call(this.ctx, 'session/event', (session: unknown, event: unknown) => {
          this.rememberEvent(session, event)
        })
        if (typeof disposer === 'function') this.disposers.push(disposer as () => void)
      } catch {
        // No event bus in this composition: cold-seeded folds still work.
      }
    }
  }

  /** Drop every cache/subscription on plugin unload. */
  dispose(): void {
    this.disposed = true
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // An event-bus teardown race must not block plugin unload.
      }
    }
    this.folds.clear()
    this.coldFacts.clear()
    this.coldInflight.clear()
    this.coldFailures.clear()
    this.coldWarnings.clear()
    this.catalogCache.clear()
    this.snapshots.clear()
    this.inflight.clear()
    this.seqKinds.clear()
  }

  /** The whole family of one session, ready for the formation view. */
  async fleet(sessionId: string | undefined): Promise<FleetSnapshot> {
    const started = Date.now()
    const empty: FleetSnapshot = {
      rootId: sessionId ?? '',
      generatedAt: started,
      agents: [],
      messages: [],
      delegations: [],
      tasks: [],
      teamEnabled: false,
      truncated: false,
      warnings: [],
      readMs: 0,
    }
    if (this.disposed || sessionId === undefined || sessionId === '') return empty
    const cached = this.snapshots.get(sessionId)
    if (cached !== undefined && started - cached.at < SNAPSHOT_TTL_MS) return cached.value
    const running = this.inflight.get(sessionId)
    if (running !== undefined) return running
    const pending = this.assemble(sessionId, started).finally(() => {
      if (this.inflight.get(sessionId) === pending) this.inflight.delete(sessionId)
    })
    this.inflight.set(sessionId, pending)
    return pending
  }

  /**
   * The FULL text of one cross-agent message the family snapshot excerpted.
   *
   * The snapshot ships {@link FLEET_MESSAGE_TEXT_MAX} chars per row (a family's
   * whole traffic is ~215 KB in the worst measured case, which must not ride
   * along with a 3 s poll), so the event inspector asks for the one body the
   * user opened. The row key names the RECEIVING session, so the log that holds
   * the message is known without searching the family.
   *
   * @param sessionId - the viewed (lead) session; the family scope.
   * @param key - the `FleetMessageRow.key` to expand.
   * @returns the full body, or undefined when the row cannot be re-read.
   */
  async message(sessionId: string | undefined, key: string): Promise<TasksMessageResult | undefined> {
    if (this.disposed) return undefined
    const parts = partsOfKey(key)
    if (parts === undefined) return undefined
    // The key came from the client: it must name a session INSIDE this family,
    // or a crafted key would read any session's log through this route.
    const family = await this.familyOf(sessionId ?? '', [])
    if (!family.some(member => member.id === parts.to)) return undefined
    const events = await this.eventsOf(parts.to)
    if (events === undefined) return undefined
    for (const entry of events) {
      const event = asRecord(entry)
      if (event === undefined || event.type !== 'user/message') continue
      if (asFiniteNumber(event.seq) !== parts.seq) continue
      const data = asRecord(event.data)
      if (data === undefined) continue
      // Reuse the snapshot's own parser so the expanded body is EXACTLY the text
      // the excerpt was cut from (same envelope stripping, same trimming).
      const row = messageOf(parts.seq, asFiniteNumber(event.time) ?? parts.time, data, parts.to)
      if (row === null || row.key !== key) continue
      const cut = clip(row.text, MESSAGE_FULL_TEXT_MAX)
      return { key, text: cut.text, truncated: cut.cut }
    }
    return undefined
  }

  /**
   * Every committed event OWNED by one family member, live or cold.
   *
   * A live session answers from its in-memory log. A detached one is observed
   * afresh (`projectionMode: 'none'`: the snapshot already carries projections,
   * this read only needs the log) — the cached {@link ColdFacts} keeps the
   * FOLDED result, not the raw events, so it cannot answer this question.
   * A fork child's inherited prefix is excluded on both paths (it belongs to
   * the parent): `message()` must only resolve rows of the child's own fold.
   */
  private async eventsOf(sessionId: string): Promise<readonly unknown[] | undefined> {
    const live = this.liveSession(sessionId)
    if (live !== null) {
      const events = eventsOfSession(live)
      if (events !== undefined) return events
    }
    const query = readService<SessionQueryLike>(this.ctx, 'sessionQuery')
    const observe = query?.observeSession
    if (typeof observe !== 'function') return undefined
    let observation: unknown
    try {
      observation = await withDeadline(
        signal => observe.call(query, sessionId, { signal, projectionMode: 'none' }),
        COLD_READ_TIMEOUT_MS,
      )
      const read = distillObservation(observation)
      // Only own events: a fork child's log starts with the parent's prefix, and
      // `message()` must not be able to resolve (or expand) a ghost row from it.
      return read === null ? undefined : read.events.slice(read.inheritedEventCount)
    } catch {
      return undefined
    } finally {
      releaseObservation(observation)
    }
  }

  /** Assemble one snapshot (no cache reads; the caller owns them). */
  private async assemble(sessionId: string, started: number): Promise<FleetSnapshot> {
    const warnings: string[] = []
    const members = await this.familyOf(sessionId, warnings)
    const agents: FleetAgentInfo[] = []
    const messages: FleetMessageRow[] = []
    let droppedMessages = 0
    const delegations: FleetDelegationRow[] = []
    /** Session id → display name proven by team members or catalog. */
    const names = new Map<string, string>()
    const descriptions = new Map<string, string>()
    let teamEnabled = false
    let tasks: FleetTaskInfo[] = []
    let teamFailure: string | undefined

    for (const member of members.slice(0, MAX_AGENTS)) {
      if (this.disposed) break
      const read = await this.readMember(member)
      if (read === null) continue
      agents.push(read.agent)
      for (const message of read.messages) messages.push(message)
      droppedMessages += read.droppedMessages
      for (const delegation of read.delegations) {
        if (!delegations.some(existing => existing.key === delegation.key)) delegations.push(delegation)
      }
      for (const [id, name] of read.memberNames) names.set(id, name)
      for (const [id, description] of read.memberDescriptions) descriptions.set(id, description)
      if (member.isRoot) {
        teamEnabled = read.teamEnabled
        tasks = read.tasks
        teamFailure = read.teamFailure
      }
      // A catalog name is weaker than a team member name; never overwrite one.
      if (member.name !== undefined && !names.has(member.id)) names.set(member.id, member.name)
      if (member.label !== undefined && !descriptions.has(member.id)) descriptions.set(member.id, member.label)
    }

    // The real total counts what the per-session fold already dropped, not
    // just what survived into `messages`: otherwise a >60-message session
    // looks complete (total == loaded, truncated false, oldest rows gone).
    const loadedMessages = messages.length
    const messageTotal = loadedMessages + droppedMessages
    const taskTotal = tasks.length
    const truncatedGlobalMessages = loadedMessages > MAX_MESSAGES
    const truncatedMessages = truncatedGlobalMessages || droppedMessages > 0
    const truncatedTasks = taskTotal > MAX_TASKS
    const truncatedAgents = members.length > MAX_AGENTS
    if (truncatedAgents) warnings.push(`family truncated to ${MAX_AGENTS} agents`)
    // Messages and tasks used to be dropped silently: the client could not tell
    // a capped list from a complete one. Name the cap (and the real total) in the
    // warnings; `messageTotal`/`taskTotal` below let the UI say how many are missing.
    if (droppedMessages > 0) {
      warnings.push(`messages truncated by per-session cap: ${droppedMessages} dropped (${loadedMessages} loaded of ${messageTotal})`)
    }
    if (truncatedGlobalMessages) warnings.push(`messages truncated to ${MAX_MESSAGES} of ${messageTotal}`)
    if (truncatedTasks) warnings.push(`tasks truncated to ${MAX_TASKS} of ${taskTotal}`)
    if (teamFailure !== undefined) warnings.push(`team board: ${teamFailure}`)
    // Background cold reads from EARLIER polls report here (exactly once): their
    // own request is long gone by the time they finish.
    this.drainColdWarnings(warnings)

    // Names/labels are resolved last so every row sees the whole family.
    for (const agent of agents) {
      const name = names.get(agent.id)
      if (name !== undefined) {
        agent.label = name
        agent.labelSource = 'name'
      }
      const description = descriptions.get(agent.id)
      if (description !== undefined && description !== name) agent.description = description
    }

    messages.sort(compareMessages)
    delegations.sort((a, b) => a.time - b.time)

    // Per-agent traffic counters (computed once over the merged rows).
    for (const agent of agents) {
      let messageCount = 0
      for (const row of messages) {
        if (row.from === agent.id || row.to === agent.id) messageCount += 1
      }
      let delegationCount = 0
      for (const row of delegations) {
        if (row.from === agent.id || row.to === agent.id) delegationCount += 1
      }
      let taskCount = 0
      for (const task of tasks) {
        if (task.ownerId === agent.id) taskCount += 1
      }
      agent.counts = { messages: messageCount, delegations: delegationCount, tasks: taskCount }
    }

    const snapshot: FleetSnapshot = {
      rootId: sessionId,
      generatedAt: Date.now(),
      agents,
      messages: truncatedMessages ? messages.slice(0, MAX_MESSAGES) : messages,
      delegations,
      tasks: truncatedTasks ? tasks.slice(0, MAX_TASKS) : tasks,
      teamEnabled,
      truncated: truncatedMessages || truncatedTasks || truncatedAgents,
      warnings,
      messageTotal,
      taskTotal,
      readMs: Date.now() - started,
    }
    this.snapshots.set(sessionId, { at: Date.now(), value: snapshot })
    this.boundSnapshots()
    return snapshot
  }

  /** Keep the snapshot cache bounded (one entry per recently viewed session). */
  private boundSnapshots(): void {
    while (this.snapshots.size > 8) {
      const oldest = this.snapshots.keys().next()
      if (oldest.done === true) return
      this.snapshots.delete(oldest.value)
    }
  }

  /** Discover the session family: the root plus its whole subagent catalog. */
  private async familyOf(rootId: string, warnings: string[]): Promise<FamilyMember[]> {
    const members = new Map<string, FamilyMember>()
    const root = this.liveSession(rootId)
    members.set(rootId, {
      id: rootId,
      depth: 0,
      isRoot: true,
      ...(root?.header.createdAt !== undefined ? { createdAt: root.header.createdAt } : {}),
    })
    for (const entry of await this.catalogDescendants(rootId, warnings)) {
      const existing = members.get(entry.id)
      if (existing !== undefined) continue
      members.set(entry.id, {
        id: entry.id,
        parentId: entry.parentId,
        depth: entry.depth,
        isRoot: false,
        ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
        ...(entry.label !== undefined ? { label: entry.label } : {}),
        ...(entry.name !== undefined ? { name: entry.name } : {}),
      })
    }
    return [...members.values()].sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id))
  }

  /**
   * Read one family member.
   *
   * A live session is read from the projection snapshot (cheap, incremental)
   * plus its retained event fold; a detached one is read once through the cold
   * session query and cached for the process life.
   *
   * A detached member whose read has not finished yet is SKIPPED for this
   * snapshot and filled in by a later poll: preparing a cold session is the
   * expensive part (log read + replay, ~1 s each), and blocking the first paint
   * on a six-child family measured 6 s (2026-11-20). The read starts in the
   * background here, so the next 3 s poll already carries the row.
   */
  private async readMember(
    member: FamilyMember,
  ): Promise<(MemberRead & { teamEnabled: boolean; tasks: FleetTaskInfo[]; teamFailure?: string }) | null> {
    const live = this.liveSession(member.id)
    if (live !== null) {
      // A live session answers from the live face; its cold facts (if any) are
      // stale by definition once an Agent is attached again.
      this.coldFacts.delete(member.id)
      return this.readLive(member, live)
    }
    const facts = this.coldFacts.get(member.id)
    if (facts !== undefined) {
      // The row is derived from THIS member, so the same session renders as the
      // root of its own fleet and as a child of the lead's (see ColdFacts).
      return { ...this.coldRead(member, facts), teamEnabled: false, tasks: [] }
    }
    this.startColdRead(member)
    return null
  }

  /** Kick one detached member's read (deduplicated) and cache its result. */
  private startColdRead(member: FamilyMember): void {
    if (this.coldInflight.has(member.id)) return
    const failedAt = this.coldFailures.get(member.id)
    if (failedAt !== undefined) {
      if (Date.now() - failedAt < COLD_FAILURE_BACKOFF_MS) return
      this.coldFailures.delete(member.id)
    }
    // The read finishes AFTER this request answered, so its warnings must not go
    // into that request's warnings array: it is already serialized into the
    // cached snapshot, and appending to it later both mutates a published object
    // and describes a failure no client ever sees. Collect them into the pending
    // entry instead; the NEXT snapshot picks them up (see `drainColdWarnings`).
    const collected: string[] = []
    const pending = this.readCold(member, collected)
      .then((facts) => {
        if (facts === null) {
          this.coldFailures.set(member.id, Date.now())
          this.stashColdWarnings(member.id, collected)
          return
        }
        this.coldFacts.set(member.id, facts)
        this.coldFailures.delete(member.id)
        while (this.coldFacts.size > 64) {
          const oldest = this.coldFacts.keys().next()
          if (oldest.done === true) break
          this.coldFacts.delete(oldest.value)
        }
      })
      .catch(() => {
        this.coldFailures.set(member.id, Date.now())
        this.stashColdWarnings(member.id, collected)
      })
      .finally(() => {
        this.coldInflight.delete(member.id)
      })
    this.coldInflight.set(member.id, pending)
  }

  /** Hold one background read's warnings until a snapshot can report them. */
  private stashColdWarnings(memberId: string, warnings: readonly string[]): void {
    if (warnings.length === 0) return
    const known = this.coldWarnings.get(memberId) ?? []
    this.coldWarnings.set(memberId, [...known, ...warnings])
    while (this.coldWarnings.size > 64) {
      const oldest = this.coldWarnings.keys().next()
      if (oldest.done === true) break
      this.coldWarnings.delete(oldest.value)
    }
  }

  /**
   * Move every stashed background warning into this snapshot's list.
   *
   * Draining (not reading) is what makes it appear exactly once: a background
   * read reports one failure, and repeating it on every 3 s poll would turn one
   * unreadable child into permanent noise.
   */
  private drainColdWarnings(warnings: string[]): void {
    if (this.coldWarnings.size === 0) return
    for (const [memberId, rows] of this.coldWarnings) {
      for (const row of rows) warnings.push(`${shortId(memberId)}: ${row}`)
    }
    this.coldWarnings.clear()
  }

  /** Read a live family member. */
  private readLive(
    member: FamilyMember,
    session: LiveSessionLike,
  ): MemberRead & { teamEnabled: boolean; tasks: FleetTaskInfo[]; teamFailure?: string } {
    const projections = readService<ProjectionsServiceLike>(this.ctx, 'sessionProjections')
    const snapshot = projections?.getProjections?.(session, PROJECTION_KEYS)
      ?? projections?.snapshot?.(session, PROJECTION_KEYS)
    const usage = usageOf(projectionValue(snapshot, 'tokenUsage'))
    const stats = statsOf(projectionValue(snapshot, 'sessionStats'))
    const selection = selectionOf(projectionValue(snapshot, 'modelSelection'))
    const title = asString(projectionValue(snapshot, 'title'))
    const head = timelineHeadOf(projectionValue(snapshot, 'contextTimeline'))
    const fold = this.foldFor(member.id, session)
    const parts = partsOfHead(head) ?? this.partsOf(member.id, session, projectionValue(snapshot, 'contextBreakdown'))
    const context = contextOf(
      projectionValue(snapshot, 'contextPressure'),
      parts,
      head?.contextWindow,
    )
    const provider = selection.provider ?? head?.provider ?? fold.modelProvider
    const model = selection.model ?? head?.model ?? fold.model
    const effort = selection.effort ?? head?.reasoningEffort ?? fold.effort
    const team = member.isRoot ? tasksOf(projectionValue(snapshot, 'agentTeam')) : { enabled: false, tasks: [] as FleetTaskInfo[] }
    const running = this.agentRunning(member.id)
    const created = session.header.createdAt ?? member.createdAt
    const updatedAt = fold.lastTime ?? created ?? Date.now()
    const label = member.name ?? member.label ?? title ?? shortId(member.id)
    const labelSource = member.name !== undefined ? 'name' : member.label !== undefined ? 'label' : title !== undefined ? 'title' : 'id'
    const agent: FleetAgentInfo = {
      id: member.id,
      ...(member.parentId !== undefined ? { parentId: member.parentId } : {}),
      depth: member.depth,
      label,
      labelSource,
      role: member.isRoot ? 'lead' : 'teammate',
      isSelf: member.isRoot,
      subagent: !member.isRoot,
      running,
      completed: !running && !member.isRoot,
      ...(member.mode !== undefined ? { mode: member.mode } : {}),
      ...(provider !== undefined ? { provider, modelProvider: provider } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      ...(created !== undefined ? { createdAt: created } : {}),
      updatedAt,
      usage,
      steps: stats.steps,
      turns: stats.turns,
      ...(stats.busyMs !== undefined ? { busyMs: stats.busyMs } : {}),
      ...(fold.firstTime !== undefined && fold.lastTime !== undefined
        ? { durationMs: Math.max(0, fold.lastTime - fold.firstTime) }
        : {}),
      context,
      counts: { messages: 0, delegations: 0, tasks: 0 },
    }
    return {
      agent,
      messages: fold.messages.slice(),
      droppedMessages: fold.droppedMessages,
      delegations: fold.delegations.slice(),
      memberNames: fold.memberNames,
      memberDescriptions: fold.memberDescriptions,
      teamEnabled: team.enabled,
      tasks: team.tasks,
      ...(team.failure !== undefined ? { teamFailure: team.failure } : {}),
    }
  }

  /**
   * Observe a detached session once and cache what is role-independent about it.
   *
   * Uses `sessionQuery.observeSession(id, {projectionMode:'all'})`: the ONE cold
   * read DSH still offers (the narrower `inspectSession` that computed only the
   * projections this service reads was removed in dsh 0.2.3-alpha.1). `'all'`
   * folds every registered client-visible unit, so this read is the expensive
   * part of a family snapshot — the caller starts it in the background and only
   * a later poll carries the row. The log is folded here as well, so neither the
   * events nor the expensive projections are read again; only {@link coldRead}
   * turns the facts into a row. A failure is retried after
   * {@link COLD_FAILURE_BACKOFF_MS}, and the observation lease is always
   * released, even when narrowing it fails.
   */
  private async readCold(
    member: FamilyMember,
    warnings: string[],
  ): Promise<ColdFacts | null> {
    const query = readService<SessionQueryLike>(this.ctx, 'sessionQuery')
    const observe = query?.observeSession
    if (typeof observe !== 'function') {
      warnings.push(`no session query: ${shortId(member.id)} unreadable`)
      return null
    }
    let read: DistilledObservation | null = null
    let observation: unknown
    try {
      observation = await withDeadline(
        signal => observe.call(query, member.id, { signal, projectionMode: 'all' }),
        COLD_READ_TIMEOUT_MS,
      )
      read = distillObservation(observation)
    } catch (error) {
      warnings.push(`cold read failed for ${shortId(member.id)}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    } finally {
      releaseObservation(observation)
    }
    if (read === null) return null
    const fold = emptyFold()
    // `SessionObservation.events` is the WHOLE log (inherited fork prefix
    // included); fold only what this member owns, exactly like the live path.
    foldEvents(fold, read.events, member.id, read.inheritedEventCount)
    return {
      ...(read.header === undefined ? {} : { header: read.header }),
      snapshot: read.snapshot,
      fold,
    }
  }

  /**
   * Turn one detached member's cached facts into its row.
   *
   * The identity fields (`depth`, `parentId`, `isRoot`, `role`, `completed`) come
   * from the member — never from the cached facts — so the same session can be
   * the fleet root on its own conversation and a child member of the lead's.
   */
  private coldRead(member: FamilyMember, facts: ColdFacts): MemberRead {
    const { snapshot, fold } = facts
    const usage = usageOf(projectionValue(snapshot, 'tokenUsage'))
    const stats = statsOf(projectionValue(snapshot, 'sessionStats'))
    const selection = selectionOf(projectionValue(snapshot, 'modelSelection'))
    const title = asString(projectionValue(snapshot, 'title'))
    const breakdown = projectionValue(snapshot, 'contextBreakdown')
    const head = timelineHeadOf(projectionValue(snapshot, 'contextTimeline'))
    const parts = partsOfHead(head) ?? this.partsOfFromBreakdown(breakdown)
    const context = contextOf(
      projectionValue(snapshot, 'contextPressure'),
      parts,
      head?.contextWindow,
    )
    const provider = selection.provider ?? head?.provider ?? fold.descriptorProvider ?? fold.modelProvider
    const model = selection.model ?? head?.model ?? fold.descriptorModel ?? fold.model
    const effort = selection.effort ?? head?.reasoningEffort ?? fold.descriptorEffort ?? fold.effort
    const header = facts.header
    const created = header?.createdAt ?? member.createdAt
    const label = member.name ?? fold.descriptorLabel ?? member.label ?? title ?? shortId(member.id)
    const labelSource = member.name !== undefined
      ? 'name'
      : fold.descriptorLabel !== undefined ? 'label' : member.label !== undefined ? 'label' : title !== undefined ? 'title' : 'id'
    const agent: FleetAgentInfo = {
      id: member.id,
      ...(member.parentId !== undefined ? { parentId: member.parentId } : {}),
      depth: member.depth,
      label,
      labelSource,
      role: member.isRoot ? 'lead' : 'teammate',
      isSelf: member.isRoot,
      subagent: !member.isRoot,
      running: false,
      completed: !member.isRoot,
      ...(member.mode !== undefined ? { mode: member.mode } : {}),
      ...(provider !== undefined ? { provider, modelProvider: provider } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      ...(created !== undefined ? { createdAt: created } : {}),
      updatedAt: fold.lastTime ?? created ?? 0,
      usage,
      steps: stats.steps,
      turns: stats.turns,
      ...(stats.busyMs !== undefined ? { busyMs: stats.busyMs } : {}),
      ...(fold.firstTime !== undefined && fold.lastTime !== undefined
        ? { durationMs: Math.max(0, fold.lastTime - fold.firstTime) }
        : {}),
      context,
      counts: { messages: 0, delegations: 0, tasks: 0 },
    }
    return {
      agent,
      messages: fold.messages.slice(),
      droppedMessages: fold.droppedMessages,
      delegations: fold.delegations.slice(),
      memberNames: fold.memberNames,
      memberDescriptions: fold.memberDescriptions,
    }
  }

  /**
   * The retained fold of one live session, re-seeded from its log when stale.
   *
   * A fold is seeded once and then grown by `session/event`, which is what keeps
   * a 3 s poll from re-reading a whole log every tick. That optimisation has two
   * ways to go wrong, and this method answers both:
   *
   * 1. **The feed can drop an event.** `session/event` dispatch has per-listener
   *    containment: one throwing handler silently loses that event for this
   *    listener, and a fold that never re-reads would then be short forever. So
   *    the retained fold is CHECKED against the live log (length + last seq) and
   *    re-seeded when they disagree — which is what `count`/`cursor` are for.
   * 2. **The map can grow without bound.** A long-lived host sees one session per
   *    conversation, and each fold holds up to 60 excerpts. The cap matches the
   *    cold-facts cache; the oldest fold simply gets re-seeded on its next use.
   */
  private foldFor(sessionId: string, session: LiveSessionLike): SessionFold {
    const events = eventsOfSession(session)
    const known = this.folds.get(sessionId)
    if (known !== undefined && events !== undefined) {
      const last = asRecord(events[events.length - 1])
      const cursor = asFiniteNumber(last?.seq) ?? -1
      if (known.count === events.length && known.cursor === cursor) return known
    }
    const fold = emptyFold()
    if (Array.isArray(events)) foldEvents(fold, events, sessionId)
    // Re-inserting moves the key to the end: FIFO eviction then drops the
    // sessions nobody has looked at, not the one on screen.
    this.folds.delete(sessionId)
    this.folds.set(sessionId, fold)
    while (this.folds.size > MAX_FOLDS) {
      const oldest = this.folds.keys().next()
      if (oldest.done === true) break
      this.folds.delete(oldest.value)
    }
    return fold
  }

  /** Extend a cached fold with one committed event (`session/event`). */
  private rememberEvent(session: unknown, event: unknown): void {
    if (this.disposed) return
    const id = asString(asRecord(session)?.header === undefined
      ? asRecord(session)?.id
      : asRecord(asRecord(session)?.header)?.id)
    const sessionId = id ?? asString(asRecord(event)?.sessionId)
    if (sessionId === undefined) return
    // A new delegation edge changes the family: let the next poll re-read the
    // descendant catalog instead of serving it from the 5 s cache.
    if (asString(asRecord(event)?.type) === 'subagent/catalog') this.catalogCache.clear()
    const fold = this.folds.get(sessionId)
    // Unknown sessions are seeded by the next snapshot; an unseen fold must not
    // start mid-log (its earlier messages would be missing).
    if (fold === undefined) return
    foldEvent(fold, event, sessionId)
    fold.count += 1
  }

  // -------------------------------------------------------------------------
  // context composition
  // -------------------------------------------------------------------------

  /**
   * Price one live session's surface into the seven composition buckets.
   *
   * `contextBreakdown` owns the system/tools figures; the five message buckets
   * come from the token-meter surface, classified by the event each surface node
   * refers to. When the meter is unavailable the message total falls back to the
   * breakdown projection unchanged.
   */
  private partsOf(
    sessionId: string,
    session: LiveSessionLike,
    breakdownValue: unknown,
  ): Record<FleetCategoryKey, number> {
    const empty = emptyParts()
    const breakdown = asRecord(breakdownValue)
    if (breakdown !== undefined) {
      empty.system = asFiniteNumber(breakdown.systemTokens) ?? 0
      empty.tools = asFiniteNumber(breakdown.toolsTokens) ?? 0
    }
    const meter = readService<TokenMeterLike>(this.ctx, 'tokenMeter')
    const measure = meter?.measure
    if (typeof measure !== 'function') return empty
    let measured: unknown
    try {
      measured = measure.call(meter, session)
    } catch {
      return empty
    }
    const nodes = asRecord(measured)?.nodes
    if (!Array.isArray(nodes)) return empty
    // The surface nodes name the events they price by DURABLE SEQ, so the
    // classification needs a seq → kind lookup. Building it here is fine (it is
    // one pass over the nodes that actually carry tokens); it is the per-EVENT
    // index of the whole log that must not be rebuilt per agent.
    const buckets = emptyParts()
    buckets.system = empty.system
    buckets.tools = empty.tools
    let messageTotal = 0
    const messageBuckets: Record<Exclude<FleetCategoryKey, 'system' | 'tools'>, number> = {
      user: 0, inject: 0, skill: 0, assistant: 0, tool: 0,
    }
    for (const node of nodes) {
      const record = asRecord(node)
      const tokens = asFiniteNumber(record?.tokens) ?? 0
      if (tokens <= 0) continue
      const seq = asFiniteNumber(record?.seq)
      const event = seq === undefined ? undefined : this.eventAt(session, sessionId, seq)
      const category = categoryOf(event)
      if (category === 'system' || category === 'tools') continue
      messageBuckets[category] += tokens
      messageTotal += tokens
    }
    const breakdownMessage = asFiniteNumber(breakdown?.messageTokens)
    if (breakdownMessage !== undefined && messageTotal > 0) {
      const scale = breakdownMessage / messageTotal
      for (const key of Object.keys(messageBuckets) as Array<keyof typeof messageBuckets>) {
        buckets[key] = Math.round(messageBuckets[key] * scale)
      }
    } else {
      for (const key of Object.keys(messageBuckets) as Array<keyof typeof messageBuckets>) {
        buckets[key] = messageBuckets[key]
      }
    }
    return buckets
  }

  /**
   * The event behind one durable seq, for pricing its surface node.
   *
   * The seq → kind table is cached per session (keyed by the log LENGTH, so a
   * grown log rebuilds it and an unchanged one is free). Without the cache this
   * walked the whole log once per agent per snapshot, which on a 40-agent family
   * is tens of thousands of map writes every tick — and the 1.5 s snapshot TTL
   * guarantees the client's 3 s poll always recomputes.
   *
   * Only the KIND is retained, not the event: that is all `categoryOf` reads, and
   * keeping the events themselves would defeat the point of the cache.
   */
  private eventAt(session: LiveSessionLike, sessionId: string, seq: number): { type: string; data?: unknown } | undefined {
    // Context pricing needs the inherited prefix too: a fork child's surface
    // nodes point at the parent's seqs. Only the comms fold is own-events-only.
    const events = fullEventsOfSession(session)
    if (!Array.isArray(events)) return undefined
    const cached = this.seqKinds.get(sessionId)
    let kinds: Map<number, { type: string; data?: unknown }>
    if (cached !== undefined && cached.length === events.length) {
      kinds = cached.kinds
    } else {
      kinds = new Map()
      for (const event of events) {
        const record = asRecord(event)
        const eventSeq = asFiniteNumber(record?.seq)
        const type = asString(record?.type)
        // `categoryOf` needs the type plus (for user/message) the source kind.
        if (eventSeq === undefined || type === undefined) continue
        kinds.set(eventSeq, { type, data: record?.data })
      }
      this.seqKinds.delete(sessionId)
      this.seqKinds.set(sessionId, { length: events.length, kinds })
      while (this.seqKinds.size > MAX_FOLDS) {
        const oldest = this.seqKinds.keys().next()
        if (oldest.done === true) break
        this.seqKinds.delete(oldest.value)
      }
    }
    return kinds.get(seq)
  }

  /**
   * Composition of a detached session when the reference fold is unavailable.
   *
   * Without `contextTimeline` a prepared session can still report DSH's own
   * `contextBreakdown`, which covers system and tool-definition tokens; the
   * message buckets cannot be priced without the surface, so they stay empty and
   * the bar shows the two prompt-side segments only.
   */
  private partsOfFromBreakdown(breakdownValue: unknown): Record<FleetCategoryKey, number> {
    const buckets = emptyParts()
    const breakdown = asRecord(breakdownValue)
    if (breakdown === undefined) return buckets
    buckets.system = asFiniteNumber(breakdown.systemTokens) ?? 0
    buckets.tools = asFiniteNumber(breakdown.toolsTokens) ?? 0
    return buckets
  }

  // -------------------------------------------------------------------------
  // service reads
  // -------------------------------------------------------------------------

  /** Narrowed live `Session` face for one id. */
  private liveSession(id: string): LiveSessionLike | null {
    const sessions = readService<SessionsServiceLike>(this.ctx, 'sessions')
    const get = sessions?.get
    if (typeof get !== 'function') return null
    try {
      const value = get.call(sessions, id)
      const record = asRecord(value)
      if (record === undefined) return null
      const header = asRecord(record.header)
      const headerId = asString(header?.id)
      if (headerId === undefined) return null
      return value as LiveSessionLike
    } catch {
      return null
    }
  }

  /** True when DSH reports a live turn for this session. */
  private agentRunning(id: string): boolean {
    const agents = readService<AgentsServiceLike>(this.ctx, 'agents')
    const get = agents?.get
    if (typeof get !== 'function') return false
    try {
      const face = asRecord(get.call(agents, id))
      if (face === undefined) return false
      if (asString(face.status) === 'running') return true
      const session = asRecord(face.session)
      const runtime = asRecord(face.runtime)
      return asString(session?.status) === 'running' || asString(runtime?.status) === 'running'
    } catch {
      return false
    }
  }

  /** Durable catalog of one session's whole subagent family. */
  private async catalogDescendants(rootId: string, warnings: string[]): Promise<CatalogRow[]> {
    const cached = this.catalogCache.get(rootId)
    if (cached !== undefined && Date.now() - cached.at < CATALOG_CACHE_MS) {
      // A retained failure replays its warning too, or the panel would show the
      // truncated family with no explanation on the ticks that hit the cache.
      if (cached.failure !== undefined) warnings.push(cached.failure)
      return cached.rows
    }
    const service = readService<SubagentsServiceLike>(this.ctx, 'subagents')
    const list = service?.listDescendants
    if (service === undefined || typeof list !== 'function') return []
    try {
      const value = await withDeadline(signal => list.call(service, rootId, signal), CATALOG_TIMEOUT_MS)
      if (!Array.isArray(value)) return []
      const rows: CatalogRow[] = []
      for (const entry of value) {
        const record = asRecord(entry)
        if (record === undefined) continue
        // A diagnostic entry is a SOFT failure the host reports instead of a
        // child (corrupt / unavailable / unsupported catalog). It carries the
        // reason the family is incomplete, so it belongs in `warnings` — not
        // silently dropped, which made a truncated family look like a complete
        // one with fewer agents.
        if (record.kind !== 'child') {
          const reason = asString(record.reason) ?? asString(record.message) ?? asString(record.kind)
          if (reason !== undefined) warnings.push(`subagent catalog: ${reason}`)
          continue
        }
        const id = asString(record.id)
        const parentId = asString(record.parentId)
        // One malformed row must not truncate its SIBLINGS: skip it and keep
        // reading (returning here used to drop every later child).
        if (id === undefined || parentId === undefined) continue
        const mode = record.mode
        rows.push({
          id,
          parentId,
          depth: asFiniteNumber(record.depth) ?? 1,
          ...(mode === 'one-shot' || mode === 'continuable' || mode === 'external' || mode === 'unknown'
            ? { mode }
            : {}),
          ...(asString(record.label) !== undefined ? { label: asString(record.label) } : {}),
          ...(asString(record.name) !== undefined ? { name: asString(record.name) } : {}),
          running: asString(record.activity) === 'running',
        })
      }
      this.rememberCatalog(rootId, { at: Date.now(), rows })
      return rows
    } catch (error) {
      const failure = `subagent catalog unavailable: ${error instanceof Error ? error.message : String(error)}`
      warnings.push(failure)
      // Cache the FAILURE for a short window too: the catalog read is on the
      // request path (familyOf awaits it), so a persistently slow/failing
      // `listDescendants` would otherwise pay its whole 4 s deadline on EVERY 3 s
      // poll and starve the snapshot. Matches the cold-read failure backoff in
      // spirit, with a shorter window because the family changes often.
      this.rememberCatalog(rootId, { at: Date.now(), rows: [], failure })
      return []
    }
  }

  /**
   * Store one catalog answer (rows or a cached failure), keeping the map bounded.
   *
   * Delete-then-set so re-reading a family moves it to the end: the cache is a
   * plain FIFO, and without the delete a re-read root stays in its original slot
   * and gets evicted while stale entries survive.
   */
  private rememberCatalog(rootId: string, value: { at: number; rows: CatalogRow[]; failure?: string }): void {
    this.catalogCache.delete(rootId)
    this.catalogCache.set(rootId, value)
    while (this.catalogCache.size > 8) {
      const oldest = this.catalogCache.keys().next()
      if (oldest.done === true) break
      this.catalogCache.delete(oldest.value)
    }
  }
}

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

/** An empty composition record. */
function emptyParts(): Record<FleetCategoryKey, number> {
  return { system: 0, tools: 0, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0 }
}

/** Classify one surface event into the composition buckets. */
function categoryOf(event: unknown): FleetCategoryKey {
  const record = asRecord(event)
  const type = asString(record?.type)
  if (type === 'system/message') return 'system'
  if (type === 'assistant/message' || type === 'assistant/attempt') return 'assistant'
  if (type === 'tool/result' || type === 'tool/call') return 'tool'
  if (type === 'developer/message') return 'inject'
  if (type === 'user/message') {
    const kind = asString(asRecord(asRecord(record?.data)?.source)?.kind)
    if (kind === 'skill-invocation' || kind === 'skill-catalog') return 'skill'
    if (kind === 'user' || kind === 'retry') return 'user'
    return 'inject'
  }
  if (type === 'request/header') return 'tools'
  return 'inject'
}

/** Short session id for a label fallback. */
function shortId(id: string): string {
  return id.length > 12 ? id.slice(0, 8) + '…' : id
}
