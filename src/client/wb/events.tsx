/**
 * 「事件检查」panel of the fleet view: the cross-agent event stream plus its
 * detail inspector.
 *
 * A faithful port of this author's MIT formation view: the event panel (kind
 * filter, search, stream + inspector layout), the event row with its inspector
 * body, and the resolver helpers. That view's rich-text kit, detail fetcher and
 * row windowing are replaced by plain text and full rendering; icons are local
 * inline SVGs because this plugin's client bundle may not import UI primitives.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { tOr } from '../i18n.ts'
import type { FullMessageRead } from './data.ts'
import {
  avatarLabelOf,
  fmtDateTime,
  fmtTime,
  fromPartyOf,
  initialsOf,
  kindGroupOf,
  nameOfParty,
  previewOf,
  settledVariantOf,
  UNKNOWN_PARTY,
} from './format.ts'
import type {
  CommsAgent,
  CommsKindFilter,
  CommsRole,
  CommsRow,
  FleetDelegationRow,
  FleetModel,
  PulseTimelineItem,
  SettledVariant,
} from './types.ts'

/** Translate function handed to the fleet panels. */
type TFn = (key: string) => string

/** Colour tone of a settled report (`lc-comms-tone-*`). */
type SettledTone = 'done' | 'warning' | 'error' | 'idle'

/** Hue of a participant the model cannot resolve. */
const NEUTRAL_HUE = 'var(--dsw-alias-label-secondary)'

const EVENT_KINDS = ['all', 'message', 'report', 'delegation'] as const

const KIND_TAB_LABEL: Record<CommsKindFilter, string> = {
  all: '全部',
  message: '消息',
  report: '回报',
  delegation: '委派',
}

const ROW_KIND_LABEL: Record<CommsRow['kind'], string> = {
  relay: '私信',
  mailbox: '邮箱',
  settled: '回报',
}

const SETTLED_LABEL: Record<SettledVariant, string> = {
  finished: '完成了任务，等待新指令',
  finishedFinal: '已完成（一次性，无法追问）',
  stopped: '被中断，未完成',
  outOfRoom: '上下文耗尽，未完成',
  declined: '拒绝了任务',
  failed: '执行失败',
}

const SETTLED_SHORT_LABEL: Record<SettledVariant, string> = {
  finished: '完成',
  finishedFinal: '完成 · 一次性',
  stopped: '中断',
  outOfRoom: '上下文耗尽',
  declined: '拒绝',
  failed: '失败',
}

const MODE_LABEL: Record<FleetDelegationRow['mode'], string> = {
  'one-shot': '一次性',
  continuable: '可持续',
  external: '外部执行',
  unknown: '未知模式',
}

const DELEGATION_LABEL = '子 Agent 委派'

const ROLE_LABEL: Record<CommsRole, string> = {
  lead: '主控',
  teammate: '队友',
  subagent: '子 Agent',
  agent: 'Agent',
  other: '外部 Agent',
}

/** Replace `{name}` placeholders of one translated string. */
function fill(text: string, values: Readonly<Record<string, string | number>>): string {
  return text.replace(/\{(\w+)\}/g, (match: string, name: string): string => {
    const value = values[name]
    return value === undefined ? match : String(value)
  })
}

/** Translate one key, falling back to the reference copy, then fill placeholders. */
function text(t: TFn, key: string, fallback: string, values?: Readonly<Record<string, string | number>>): string {
  const value = tOr(t, key, fallback)
  return values === undefined ? value : fill(value, values)
}

// ---------------------------------------------------------------- inline icons

function glyph(size: number, children: ReactNode): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

function IconSend(props: { size?: number }): ReactElement {
  return glyph(props.size ?? 14, (
    <>
      <path d="M13.9 2.1 2.1 6.8l4.7 2.1 2.1 4.7Z" />
      <path d="M13.9 2.1 6.8 8.9" />
    </>
  ))
}

function IconChevronDown(props: { size?: number }): ReactElement {
  return glyph(props.size ?? 12, <path d="M3.4 6.1 8 10.5l4.6-4.4" />)
}

function IconChevronUp(props: { size?: number }): ReactElement {
  return glyph(props.size ?? 12, <path d="M3.4 9.9 8 5.5l4.6 4.4" />)
}

function IconClose(props: { size?: number }): ReactElement {
  return glyph(props.size ?? 11, <path d="M4 4l8 8M12 4l-8 8" />)
}

function IconRightUp(props: { size?: number }): ReactElement {
  return glyph(props.size ?? 11, (
    <>
      <path d="M9.7 2.4h3.9v3.9" />
      <path d="M13.6 2.4 8.2 7.8" />
      <path d="M12.2 9.8v2.4a1.2 1.2 0 0 1-1.2 1.2H3.8a1.2 1.2 0 0 1-1.2-1.2V4.9a1.2 1.2 0 0 1 1.2-1.2h2.5" />
    </>
  ))
}

/** Colour dot of one settled tone (`StateDot` of the reference kit). */
function StateDot(props: { size: number }): ReactElement {
  return (
    <i
      aria-hidden="true"
      style={{
        display: 'inline-block',
        flex: 'none',
        width: props.size,
        height: props.size,
        borderRadius: '50%',
        background: 'var(--lc-kind)',
      }}
    />
  )
}

// -------------------------------------------------------------- model helpers

/** Colour tone of a settled variant. */
export function settledToneOf(variant: SettledVariant | null): SettledTone {
  if (variant === 'finished' || variant === 'finishedFinal') return 'done'
  if (variant === 'failed') return 'error'
  if (variant === 'stopped' || variant === 'outOfRoom' || variant === 'declined') return 'warning'
  return 'idle'
}

/** Role label of one participant. */
export function roleLabelOf(agent: CommsAgent, t: TFn): string {
  return text(t, `fleet.role.${agent.role}`, ROLE_LABEL[agent.role])
}

/** Role label of one participant, blank when it would repeat its name. */
export function roleTextOf(agent: CommsAgent, t: TFn): string {
  const label = roleLabelOf(agent, t)
  return label === agent.name ? '' : label
}

/** From/to hue pair of one channel (the `--lc-ch-a`/`--lc-ch-b` custom props). */
export function channelStyle(a: string, b: string): CSSProperties {
  return { '--lc-ch-a': a, '--lc-ch-b': b } as CSSProperties
}

/** One participant avatar (initials on an agent-hued disc). */
export function AgentAvatar(props: { agent: CommsAgent; size?: 'sm' | 'md' | 'lg'; t: TFn }): ReactElement {
  const size = props.size ?? 'sm'
  const label = avatarLabelOf(props.agent.initials ?? initialsOf(props.agent.name))
  const modifier = label.lines.length > 1 ? ' lc-comms-avatar-stack' : label.condensed ? ' lc-comms-avatar-condensed' : ''
  return (
    <span
      className={`lc-comms-avatar lc-comms-avatar-${size}${props.agent.self ? ' lc-comms-avatar-self' : ''}${modifier}`}
      style={{ '--lc-comms-hue': props.agent.hue } as CSSProperties}
      title={`${props.agent.name} · ${roleLabelOf(props.agent, props.t)}`}
      aria-hidden="true"
    >
      {label.lines.map((line, index) => (
        <span key={index} className={'lc-comms-avatar-text' + (index > 0 ? ' lc-comms-avatar-num' : '')}>{line}</span>
      ))}
    </span>
  )
}

function shortIdOf(id: string): string {
  return id.length > 12 ? id.slice(0, 8) + '…' : id
}

/**
 * Stand-in participant for a party the model has no agent for.
 *
 * Named parties (`@name:`) and attested/titled sessions keep their name; the
 * rest fall back to the unknown-agent copy with a short session id.
 */
export function fallbackAgentOf(
  party: string,
  titles: ReadonlyMap<string, string>,
  attested: ReadonlyMap<string, string>,
  t: TFn,
): CommsAgent {
  const named = nameOfParty(party)
  if (named !== undefined) return { id: party, name: named, role: 'other', self: false, hue: NEUTRAL_HUE }
  const known = attested.get(party)
  if (known !== undefined) return { id: party, name: known, role: 'other', self: false, hue: NEUTRAL_HUE }
  const title = titles.get(party)
  if (title !== undefined) {
    return { id: party, name: title, role: 'other', self: false, hue: NEUTRAL_HUE, description: party }
  }
  return {
    id: party,
    name: party === UNKNOWN_PARTY
      ? text(t, 'fleet.comms.unknown', '未知 Agent')
      : text(t, 'fleet.comms.agentId', 'Agent {id}', { id: shortIdOf(party) }),
    role: 'other',
    self: false,
    hue: NEUTRAL_HUE,
  }
}

/** Participant resolver of one family (`model.agents` first, then a fallback). */
export function agentResolverOf(
  agents: ReadonlyMap<string, CommsAgent>,
  titles: ReadonlyMap<string, string>,
  attested: ReadonlyMap<string, string>,
  t: TFn,
): (party: string) => CommsAgent {
  return party => agents.get(party) ?? fallbackAgentOf(party, titles, attested, t)
}

/** Merge message rows and delegation facts into one newest-first event list. */
export function pulseEventItemsOf(
  rows: readonly CommsRow[],
  delegations: readonly FleetDelegationRow[],
): PulseTimelineItem[] {
  const items: PulseTimelineItem[] = [
    ...rows.map(row => ({
      kind: 'message' as const,
      key: row.key,
      time: row.time,
      from: fromPartyOf(row),
      to: row.to,
      row,
    })),
    ...delegations.map(delegation => ({
      kind: 'delegation' as const,
      key: delegation.key,
      time: delegation.time,
      from: delegation.from,
      to: delegation.to,
      delegation,
    })),
  ]
  return items.sort((a, b) => (b.time - a.time) || (a.key < b.key ? -1 : 1))
}

/** Kind-filter bucket of one event. */
export function pulseEventGroupOf(item: PulseTimelineItem): Exclude<CommsKindFilter, 'all'> {
  if (item.kind === 'delegation') return 'delegation'
  return item.row === undefined ? 'message' : kindGroupOf(item.row)
}

/** Searchable texts of one event (its labels, not the resolved agent names). */
export function pulseEventMatchesOf(item: PulseTimelineItem): readonly (string | undefined)[] {
  if (item.kind === 'delegation') return [item.delegation?.label]
  return [item.row?.text, item.row?.summary, item.row?.report, item.row?.structured, item.row?.diagnostic]
}

function pulseEventRowsOf(items: readonly PulseTimelineItem[]): CommsRow[] {
  const rows: CommsRow[] = []
  for (const item of items) {
    if (item.row !== undefined && item.kind === 'message') rows.push(item.row)
  }
  return rows
}

function includesAgent(row: CommsRow, id: string): boolean {
  return fromPartyOf(row) === id || row.to === id
}

/**
 * DOM id of one row's detail panel.
 *
 * The key is <session>:<seq>:<time>:<kind>, so a naive "strip non-word chars"
 * collapses /b and :b into the same id and ria-controls then points two
 * rows at one panel. A short hash of the ORIGINAL key keeps the id readable while
 * staying collision-free for the ids this table actually produces.
 */
function detailIdOf(key: string): string {
  let hash = 0
  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) | 0
  }
  const readable = key.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40)
  return `lc-comms-detail-${readable}-${(hash >>> 0).toString(36)}`
}

/** Row summary of a settled report (`summary`, then its text). */
function settledSummaryOf(row: CommsRow): string | undefined {
  return row.kind === 'settled' ? row.summary ?? row.text : undefined
}

/**
 * Body text of one settled notice.
 *
 * A current host splits the runtime notice into `report` (the closing message,
 * or the "no closing message"/"omitted" sentence), `structured` and `diagnostic`.
 * An older host only ships the whole `text`; fall back to that text with the
 * already-displayed summary line removed. A short notice used to get an EMPTY
 * body because the mere presence of `summary` blanked it — only clipped
 * (`text > 800`) notices got their full text back through the reader.
 */
export function settledBodyOf(row: CommsRow, summary: string | undefined): string {
  if (row.kind !== 'settled') return row.text
  if (row.report !== undefined && row.report !== '') return row.report
  const text = row.text
  if (summary === undefined || summary === '' || !text.startsWith(summary)) return text
  const rest = text.slice(summary.length).trim()
  return rest !== '' ? rest : text
}

// -------------------------------------------------------------------- the row

interface CommsEventFrameProps {
  from: CommsAgent
  to: CommsAgent
  time: number
  kindClass: string
  dataKind: string
  detailKey: string
  arrow: string
  kind: ReactNode
  preview: ReactNode
  open: boolean
  onToggle: () => void
  children?: ReactNode
  t: TFn
}

function CommsEventFrame(props: CommsEventFrameProps): ReactElement {
  const { from, to, t } = props
  const fromRole = roleTextOf(from, t)
  const toRole = roleTextOf(to, t)
  return (
    <li
      className={'lc-comms-event ' + props.kindClass + (props.open ? ' lc-comms-event-open' : '')}
      style={channelStyle(from.hue, to.hue)}
      data-comms-key={props.detailKey}
      data-kind={props.dataKind}
    >
      <button
        type="button"
        className="lc-comms-hit"
        aria-expanded={props.open}
        aria-controls={detailIdOf(props.detailKey)}
        onClick={props.onToggle}
      >
        <span className="lc-comms-event-head">
          <time className="lc-comms-time">{fmtTime(props.time)}</time>
          <span className="lc-comms-flow">
            <span className="lc-comms-party">
              <AgentAvatar agent={from} t={t} />
              <span className="lc-comms-party-name" title={from.name}>{from.name}</span>
              {fromRole !== '' ? <span className="lc-comms-role">{fromRole}</span> : null}
            </span>
            <span className="lc-comms-arrow" aria-hidden="true">{props.arrow}</span>
            <span className="lc-comms-party">
              <AgentAvatar agent={to} t={t} />
              <span className="lc-comms-party-name" title={to.name}>{to.name}</span>
              {toRole !== '' ? <span className="lc-comms-role">{toRole}</span> : null}
            </span>
          </span>
          <span className="lc-comms-kind">{props.kind}</span>
          <span className="lc-comms-chev" aria-hidden="true">
            {props.open ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
          </span>
        </span>
        <span className="lc-comms-preview">{props.preview}</span>
      </button>
      {props.open ? props.children : null}
    </li>
  )
}

/** One message row of the event stream. */
export interface CommsEventProps {
  row: CommsRow
  agentOf: (party: string) => CommsAgent
  open: boolean
  onToggle: () => void
  children?: ReactNode
  t: TFn
}

/** One message row of the event stream. */
export function CommsEvent(props: CommsEventProps): ReactElement {
  const { row, t } = props
  const from = props.agentOf(fromPartyOf(row))
  const to = props.agentOf(row.to)
  const summary = settledSummaryOf(row)
  const variant = summary !== undefined ? settledVariantOf(summary) : null
  const tone = settledToneOf(variant)
  const short = variant !== null ? text(t, `fleet.settledShort.${variant}`, SETTLED_SHORT_LABEL[variant]) : summary ?? ''
  const preview = row.kind === 'settled'
    ? row.report !== undefined ? previewOf(row.report) : ''
    : previewOf(row.text)
  const kindClass = `lc-comms-kind-${row.kind}` + (variant !== null ? ` lc-comms-tone-${tone}` : '')
  return (
    <CommsEventFrame
      from={from}
      to={to}
      time={row.time}
      kindClass={kindClass}
      dataKind={row.kind}
      detailKey={row.key}
      arrow={row.kind === 'settled' ? '⇢' : '→'}
      kind={(
        <>
          {variant !== null ? <StateDot size={8} /> : null}
          {variant !== null
            ? text(t, `fleet.settledShort.${variant}`, SETTLED_SHORT_LABEL[variant])
            : text(t, `fleet.kind.${row.kind}`, ROW_KIND_LABEL[row.kind])}
        </>
      )}
      preview={(
        <>
          {row.kind === 'settled' && preview === ''
            ? <span className={`lc-comms-outcome lc-comms-tone-${tone}`}>{short}</span>
            : null}
          {preview !== '' ? <span className="lc-comms-preview-text">{preview}</span> : null}
        </>
      )}
      open={props.open}
      onToggle={props.onToggle}
      t={t}
    >
      {props.children}
    </CommsEventFrame>
  )
}

/** One delegation row of the event stream. */
export interface DelegationEventProps {
  delegation: FleetDelegationRow
  agentOf: (party: string) => CommsAgent
  preview: string
  open: boolean
  onToggle: () => void
  children?: ReactNode
  t: TFn
}

/** One delegation row of the event stream. */
export function DelegationEvent(props: DelegationEventProps): ReactElement {
  const { delegation, t } = props
  return (
    <CommsEventFrame
      from={props.agentOf(delegation.from)}
      to={props.agentOf(delegation.to)}
      time={delegation.time}
      kindClass="lc-comms-kind-delegation"
      dataKind="delegation"
      detailKey={delegation.key}
      arrow="→"
      kind={text(t, 'fleet.pulse.delegation', DELEGATION_LABEL)}
      preview={props.preview !== '' ? <span className="lc-comms-preview-text">{props.preview}</span> : null}
      open={props.open}
      onToggle={props.onToggle}
      t={t}
    >
      {props.children}
    </CommsEventFrame>
  )
}

// ------------------------------------------------------------ the inspector

/** Inspector body of one message row. */
export interface CommsEventDetailProps {
  row: CommsRow
  agentOf: (party: string) => CommsAgent
  pinnedId: string | null
  onSelect: (id: string | null) => void
  onOpen: (id: string) => void
  onClose: () => void
  t: TFn
  /** Fetch the full body of this row (see {@link FleetEventsProps.readFullMessage}). */
  readFullMessage?: ((key: string) => Promise<FullMessageRead>) | undefined
}

/** Inspector body of one message row: participants, outcome, body and extras. */
export function CommsEventDetail(props: CommsEventDetailProps): ReactElement {
  const { row, t } = props
  const from = props.agentOf(fromPartyOf(row))
  const to = props.agentOf(row.to)
  const resolvedSummary = row.summary
  const resolvedVariant = resolvedSummary !== undefined ? settledVariantOf(resolvedSummary) : null
  const resolvedTone = settledToneOf(resolvedVariant)
  const body = settledBodyOf(row, resolvedSummary)
  const structured = row.structured
  const diagnostic = row.diagnostic
  const excerptOnly = row.clipped === true
  /**
   * The full body, once the host has answered for THIS row.
   *
   * The snapshot only ships an excerpt (see {@link FleetEventsProps.readFullMessage}),
   * so opening an excerpted row is exactly when the rest is worth a round-trip.
   * State is tagged with the key it belongs to: the inspector is re-used as the
   * user clicks through rows, and an untagged answer would paint one row's body
   * onto the next one.
   */
  const [full, setFull] = useState<{ key: string; text: string; truncated: boolean } | undefined>(undefined)
  /**
   * Why this row's body is not expanded.
   *
   * `'wired'` is the sentinel for "no reader in this build"; a key is a real
   * failure for that row. The distinction matters because the note must stop
   * saying 「正在读取全文…」 the moment the read settles — a bare "no answer"
   * used to leave the loading copy on screen forever.
   */
  const [fullFailed, setFullFailed] = useState<{ key: string; reason: 'unwired' | 'not-found' | 'unavailable' | 'failed' } | undefined>(undefined)
  useEffect(() => {
    setFull(undefined)
    setFullFailed(undefined)
    if (!excerptOnly) return
    if (props.readFullMessage === undefined) {
      // No reader wired (an older host): say so instead of claiming an
      // expansion that can never happen.
      setFullFailed({ key: row.key, reason: 'unwired' })
      return
    }
    let cancelled = false
    void props.readFullMessage(row.key)
      .then((answer) => {
        if (cancelled) return
        if (answer.ok) {
          setFull({ key: row.key, text: answer.text, truncated: answer.truncated })
          return
        }
        // The excerpt is still on screen, so a failed expansion is a hint, not
        // an error state: say the body could not be read, keep the excerpt.
        setFullFailed({ key: row.key, reason: answer.reason })
      })
      .catch(() => {
        if (!cancelled) setFullFailed({ key: row.key, reason: 'failed' })
      })
    return () => { cancelled = true }
  }, [excerptOnly, props.readFullMessage, row.key])

  const expanded = full !== undefined && full.key === row.key
  const bodyText = expanded ? full.text : body
  // Only claim "excerpt" while the excerpt is what is actually rendered.
  const failureNote = fullFailed !== undefined && fullFailed.key === row.key ? fullFailed.reason : undefined
  const loadingNote = excerptOnly && !expanded
    ? failureNote === undefined
      ? text(t, 'fleet.comms.detail.excerptLoading', '正在读取全文…')
      : failureNote === 'unwired'
        ? text(t, 'fleet.comms.detail.excerptUnwired', '仅显示摘录（本版宿主不支持读取全文）')
        : failureNote === 'not-found'
          ? text(t, 'fleet.comms.detail.excerptExpired', '仅显示摘录（这条消息已不在宿主日志窗口内）')
          : failureNote === 'unavailable'
            ? text(t, 'fleet.comms.detail.excerptDisabled', '仅显示摘录（此部署未启用全文读取）')
            : text(t, 'fleet.comms.detail.excerptUnavailable', '仅显示摘录（全文读取失败）')
    : null
  const people = from.id === to.id ? [from] : [from, to]
  const kindClass = `lc-comms-kind-${row.kind}` + (resolvedVariant !== null ? ` lc-comms-tone-${resolvedTone}` : '')
  const bodyLabel = text(t, 'fleet.comms.detail.body', '正文')

  return (
    <div
      className={`lc-comms-detail ${kindClass}`}
      id={detailIdOf(row.key)}
      style={channelStyle(from.hue, to.hue)}
    >
      <div className="lc-comms-detail-meta">
        <span className="lc-agents-badge">{text(t, `fleet.kind.${row.kind}`, ROW_KIND_LABEL[row.kind])}</span>
        <span className="lc-comms-detail-time">{fmtDateTime(row.time)}</span>
        <span className="lc-comms-detail-log" title={text(t, 'fleet.comms.detail.originTip', '跨 Agent 消息记录在接收方会话日志中，序号用于定位')}>
          {text(t, 'fleet.comms.detail.log', '记录于 {name} 的会话日志', { name: to.name })}
        </span>
        <span className="lc-comms-detail-seq">{text(t, 'fleet.comms.detail.seq', '序号 {n}', { n: row.seq })}</span>
        <span className="lc-comms-detail-actions">
          <button
            type="button"
            className="lc-inspector-btn lc-comms-detail-close"
            title={text(t, 'fleet.collapse', '收起')}
            aria-label={text(t, 'fleet.collapse', '收起')}
            onClick={props.onClose}
          >
            <IconClose size={11} />
          </button>
        </span>
      </div>

      <section className="lc-comms-detail-section lc-comms-participants">
        <div className="lc-comms-detail-caption">{text(t, 'fleet.comms.detail.participants', '参与者')}</div>
        <div className={'lc-comms-people' + (from.id === to.id ? ' lc-comms-people-self' : '')}>
          {people.map((person, index) => {
            const role = roleTextOf(person, t)
            const party = index === 0 ? 'from' : 'to'
            const pinnable = !person.self && person.role !== 'other'
            return (
              <div className={`lc-comms-person lc-comms-party-${party}`} data-party={party} key={person.id}>
                <AgentAvatar agent={person} size="lg" t={t} />
                <div className="lc-comms-person-main">
                  <div className="lc-comms-person-direction">
                    {text(
                      t,
                      `fleet.comms.detail.${party === 'from' ? 'sender' : 'recipient'}`,
                      party === 'from' ? '发送方' : '接收方',
                    )}
                  </div>
                  <div className="lc-comms-person-name">
                    <b>{person.name}</b>
                    {role !== '' ? <span className="lc-agents-badge">{role}</span> : null}
                    {person.self ? <span className="lc-agents-badge">{text(t, 'agents.self', '当前')}</span> : null}
                  </div>
                  {person.description !== undefined && person.description !== '' ? (
                    <div className="lc-comms-person-desc" title={person.description}>{person.description}</div>
                  ) : null}
                </div>
                <span className="lc-comms-person-actions">
                  {pinnable ? (
                    <button
                      type="button"
                      className={'lc-inspector-btn' + (props.pinnedId === person.id ? ' lc-comms-person-pin-on' : '')}
                      title={props.pinnedId === person.id
                        ? text(t, 'fleet.comms.detail.unfilter', '取消筛选')
                        : text(t, 'fleet.comms.detail.filter', '只看该 Agent')}
                      onClick={() => { props.onSelect(props.pinnedId === person.id ? null : person.id) }}
                    >
                      {props.pinnedId === person.id
                        ? text(t, 'fleet.comms.detail.unfilter', '取消筛选')
                        : text(t, 'fleet.comms.detail.filter', '只看该 Agent')}
                    </button>
                  ) : null}
                  {pinnable ? (
                    // "在侧边栏打开" is pointless here — this view already lives in
                    // the sidebar — so the inspector keeps only the real action:
                    // open the session in the center column.
                    <button
                      type="button"
                      className="lc-inspector-btn"
                      title={text(t, 'fleet.open', '打开')}
                      aria-label={text(t, 'fleet.open', '打开')}
                      onClick={() => { props.onOpen(person.id) }}
                    >
                      <IconRightUp size={11} />
                    </button>
                  ) : null}
                </span>
              </div>
            )
          })}
        </div>
      </section>

      {row.kind === 'settled' ? (
        <div className="lc-comms-detail-note">
          {text(t, 'fleet.comms.detail.settledNote', '运行时生成的结算记录，不是子 Agent 的直接消息')}
        </div>
      ) : null}

      {resolvedVariant !== null ? (
        <div className={`lc-comms-outcome lc-comms-tone-${resolvedTone}`}>
          <StateDot size={10} />
          <b>{text(t, `fleet.settled.${resolvedVariant}`, SETTLED_LABEL[resolvedVariant])}</b>
        </div>
      ) : resolvedSummary !== undefined ? (
        <div className="lc-comms-outcome">{resolvedSummary}</div>
      ) : null}

      {loadingNote !== null ? <div className="lc-comms-detail-loading">{loadingNote}</div> : null}
      {expanded && full.truncated
        ? <div className="lc-comms-detail-loading">
          {text(t, 'fleet.comms.detail.bodyTruncated', '这条消息过长，正文已按上限截断')}
        </div>
        : null}

      <div className="lc-comms-detail-body" aria-label={bodyLabel}>
        {bodyText !== ''
          ? <div style={{ whiteSpace: 'pre-wrap' }}>{bodyText}</div>
          : <div className="lc-comms-detail-empty">
            {text(
              t,
              row.kind === 'settled' ? 'fleet.comms.detail.noReport' : 'fleet.comms.detail.noBody',
              row.kind === 'settled' ? '这条结算记录没有附带完成报告' : '这条消息没有正文',
            )}
          </div>}
      </div>

      {structured !== undefined ? (
        <section className="lc-comms-detail-section">
          <div className="lc-comms-detail-caption">{text(t, 'fleet.comms.detail.structured', '结构化结果')}</div>
          <div className="lc-comms-detail-body">
            <div style={{ whiteSpace: 'pre-wrap' }}>{structured}</div>
          </div>
        </section>
      ) : null}

      {diagnostic !== undefined ? (
        <section className="lc-comms-detail-section">
          <div className="lc-comms-detail-caption">{text(t, 'fleet.comms.detail.diagnostic', '诊断信息')}</div>
          <pre className="lc-comms-detail-diagnostic">{diagnostic}</pre>
        </section>
      ) : null}
    </div>
  )
}

/** Inspector body of one delegation row. */
export interface PulseDelegationDetailProps {
  delegation: FleetDelegationRow
  agentOf: (party: string) => CommsAgent
  pinnedId: string | null
  onSelect: (id: string | null) => void
  onOpen: (id: string) => void
  onClose: () => void
  t: TFn
}

/** Inspector body of one delegation row: route, duty, mode and actions. */
export function PulseDelegationDetail(props: PulseDelegationDetailProps): ReactElement {
  const { delegation, t } = props
  const from = props.agentOf(delegation.from)
  const to = props.agentOf(delegation.to)
  return (
    <div
      className="lc-comms-detail lc-pulse-delegation-detail"
      // The row that opened this panel points at it with `aria-controls`; without
      // the matching id a screen reader following that reference finds nothing
      // (the message detail already carries one).
      id={detailIdOf(delegation.key)}
      style={channelStyle(from.hue, to.hue)}
    >
      <div className="lc-comms-detail-meta">
        <span className="lc-agents-badge">{text(t, 'fleet.pulse.delegation', DELEGATION_LABEL)}</span>
        <span className="lc-comms-detail-time">{fmtDateTime(delegation.time)}</span>
        <span className="lc-comms-detail-seq">{text(t, 'fleet.comms.detail.seq', '序号 {n}', { n: delegation.seq })}</span>
        <span className="lc-comms-detail-actions">
          <button
            type="button"
            className="lc-inspector-btn lc-comms-detail-close"
            aria-label={text(t, 'fleet.collapse', '收起')}
            onClick={props.onClose}
          >
            ×
          </button>
        </span>
      </div>
      <div className="lc-comms-detail-note">
        {text(t, 'fleet.pulse.delegationNote', '来自父会话日志的创建与首次委派记录，不计入消息数。')}
      </div>
      <div className="lc-pulse-delegation-route">
        <span><AgentAvatar agent={from} size="lg" t={t} /><b>{from.name}</b></span>
        <i>→</i>
        <span><AgentAvatar agent={to} size="lg" t={t} /><b>{to.name}</b></span>
      </div>
      {delegation.label !== undefined ? (
        <section className="lc-comms-detail-section">
          <div className="lc-comms-detail-caption">{text(t, 'fleet.pulse.delegationDuty', '委派职责')}</div>
          <div className="lc-pulse-delegation-label">{delegation.label}</div>
        </section>
      ) : null}
      <section className="lc-comms-detail-section">
        <div className="lc-comms-detail-caption">{text(t, 'fleet.pulse.delegationMode', '执行模式')}</div>
        <div>{text(t, `fleet.pulse.mode.${delegation.mode}`, MODE_LABEL[delegation.mode])}</div>
      </section>
      <div className="lc-pulse-delegation-actions">
        <button
          type="button"
          className="lc-inspector-btn"
          onClick={() => { props.onSelect(props.pinnedId === to.id ? null : to.id) }}
        >
          {props.pinnedId === to.id
            ? text(t, 'fleet.comms.detail.unfilter', '取消筛选')
            : text(t, 'fleet.comms.detail.filter', '只看该 Agent')}
        </button>
        {delegation.mode !== 'external' ? (
          <button
            type="button"
            className="lc-inspector-btn"
            aria-label={text(t, 'fleet.open', '打开')}
            onClick={() => { props.onOpen(to.id) }}
          >
            <IconRightUp size={11} />
          </button>
        ) : null}
      </div>
    </div>
  )
}

/** The active agent filter, shown in the toolbar as a clearable pill. */
export function PulseSelectionPill(props: { agent: CommsAgent; onClear: () => void; t: TFn }): ReactElement {
  const { agent, t } = props
  const label = text(t, 'fleet.pulse.clearSelection', '清除 {name} 筛选', { name: agent.name })
  return (
    <button
      type="button"
      className="lc-pulse-selection"
      aria-label={label}
      title={label}
      onClick={props.onClear}
    >
      <AgentAvatar agent={agent} size="sm" t={t} />
      <span className="lc-pulse-selection-label" title={agent.name}>
        <span className="lc-pulse-selection-prefix">{text(t, 'fleet.pulse.selectedPrefix', '正在筛选')}</span>
        <span className="lc-pulse-selection-name">{agent.name}</span>
      </span>
      <b aria-hidden="true">×</b>
    </button>
  )
}

/** Search box with the reference's clear button inside `.lc-searchbox`. */
function SearchBox(props: { value: string; placeholder: string; clearLabel: string; onChange: (value: string) => void }): ReactElement {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const filled = props.value !== ''
  return (
    <span className={'lc-searchbox' + (filled ? ' lc-searchbox-on' : '')}>
      <input
        ref={inputRef}
        type="search"
        className="lc-fleet-search lc-pulse-search"
        value={props.value}
        placeholder={props.placeholder}
        aria-label={props.placeholder}
        onChange={(ev) => { props.onChange(ev.target.value) }}
        onKeyDown={(ev) => {
          if (ev.key !== 'Escape' || ev.nativeEvent.isComposing || ev.nativeEvent.keyCode === 229 || props.value === '') return
          ev.preventDefault()
          ev.stopPropagation()
          props.onChange('')
        }}
      />
      {filled ? (
        <button
          type="button"
          className="lc-searchbox-x"
          title={props.clearLabel}
          aria-label={props.clearLabel}
          onMouseDown={(ev) => { ev.preventDefault() }}
          onClick={() => { props.onChange(''); inputRef.current?.focus() }}
        >
          <IconClose size={10} />
        </button>
      ) : null}
    </span>
  )
}

/** Props of the 「事件检查」panel. */
export interface FleetEventsProps {
  model: FleetModel
  t: (key: string) => string
  selectedKey: string | null
  onSelectEvent: (key: string | null) => void
  selectedAgentId: string | null
  onSelectAgent: (id: string | null) => void
  onOpenSession: (id: string) => void
  /**
   * Read the FULL body behind one excerpted row.
   *
   * The snapshot deliberately carries only {@link FLEET_MESSAGE_TEXT_MAX} chars
   * per message (a whole family's traffic is ~215 KB in the worst measured case
   * and must not ride along with the 3 s poll), so the inspector asks for the
   * one body the user opened. Absent = the panel keeps showing the excerpt.
   */
  readFullMessage?: (key: string) => Promise<FullMessageRead>
}

/**
 * 「事件检查」panel: the cross-agent event stream on the left, its detail on the right.
 *
 * Filtering runs in two stages exactly like the reference: the agent filter scopes
 * the event list (and the tab counters), then the kind filter and the search box
 * narrow what the stream shows. The first visible event is inspected when nothing
 * is selected yet.
 */
export function FleetEvents(props: FleetEventsProps): ReactElement {
  const t = props.t
  const [kind, setKind] = useState<CommsKindFilter>('all')
  const [query, setQuery] = useState('')
  const inspectorRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLUListElement | null>(null)

  const agentOf = useMemo(
    () => agentResolverOf(props.model.agents, props.model.titles, props.model.attested, t),
    [props.model.agents, props.model.attested, props.model.titles, t],
  )

  const scopedEvents = useMemo(() => {
    const agentId = props.selectedAgentId
    const rows = agentId === null
      ? props.model.messages
      : props.model.messages.filter(row => includesAgent(row, agentId))
    const delegations = agentId === null
      ? props.model.delegations
      : props.model.delegations.filter(item => item.from === agentId || item.to === agentId)
    return pulseEventItemsOf(rows, delegations)
  }, [props.model.delegations, props.model.messages, props.selectedAgentId])

  const events = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return scopedEvents.filter((item) => {
      if (kind !== 'all' && pulseEventGroupOf(item) !== kind) return false
      if (needle === '') return true
      const from = agentOf(item.from)
      const to = agentOf(item.to)
      return [...pulseEventMatchesOf(item), from.name, to.name]
        .some(value => value !== undefined && value.toLowerCase().includes(needle))
    })
  }, [agentOf, kind, query, scopedEvents])

  const counts: Record<CommsKindFilter, number> = {
    all: scopedEvents.length,
    message: 0,
    report: 0,
    delegation: 0,
  }
  for (const item of scopedEvents) counts[pulseEventGroupOf(item)] += 1

  const scopedMessages = pulseEventRowsOf(scopedEvents)
  const clipped = scopedMessages.filter(row => row.clipped === true).length
  // The host reports the family total next to the loaded rows (see
  // `FleetModel.totals`), so the model owns the difference; the agent filter
  // scopes the list, so a filtered view does not claim family-wide hidden rows.
  const hidden = props.selectedAgentId === null ? props.model.totals.hiddenMessages : 0

  const selectedItem = props.selectedKey === null
    ? undefined
    : events.find(item => item.key === props.selectedKey)
  const shown = selectedItem ?? (events.length > 0 ? events[0] : undefined)
  const shownRow = shown !== undefined && shown.kind === 'message' ? shown.row : undefined
  const shownDelegation = shown !== undefined && shown.kind === 'delegation' ? shown.delegation : undefined
  const shownKey = shown?.key ?? null

  useEffect(() => {
    if (props.selectedKey === null) return
    const list = listRef.current
    if (list === null) return
    const row = Array.from(list.querySelectorAll<HTMLElement>('[data-comms-key]'))
      .find(entry => entry.dataset.commsKey === props.selectedKey)
    row?.scrollIntoView({ block: 'nearest' })
  }, [events, props.selectedKey])

  useEffect(() => {
    if (props.selectedKey === null) return
    inspectorRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [props.selectedKey])

  const filteredText = text(
    t,
    'fleet.comms.filtered',
    '显示 {n}/{total}',
    { n: events.length, total: scopedEvents.length },
  )
  const closeDetail = (): void => { props.onSelectEvent(null) }
  const toggle = (key: string): void => { props.onSelectEvent(props.selectedKey === key ? null : key) }

  return (
    <section className="lc-card lc-pulse-events">
      <div className="lc-card-title">
        <span className="lc-card-title-text"><IconSend size={14} />{text(t, 'fleet.pulse.events', '事件检查')}</span>
        <span className="lc-card-sub">{filteredText}</span>
      </div>
      <div className="lc-fleet-toolbar lc-pulse-event-tools">
        <div className="lc-fleet-filters" role="group" aria-label={text(t, 'fleet.comms.kindGroup', '事件类型')}>
          {EVENT_KINDS.map(entry => (
            <button
              key={entry}
              type="button"
              className={'lc-gran-btn' + (kind === entry ? ' lc-gran-on' : '')}
              aria-pressed={kind === entry}
              onClick={() => { setKind(entry) }}
            >
              {text(t, `fleet.comms.kind.${entry}`, KIND_TAB_LABEL[entry])}<span className="lc-kind-n">{counts[entry]}</span>
            </button>
          ))}
        </div>
        <SearchBox
          value={query}
          placeholder={text(t, 'fleet.comms.search', '搜索事件…')}
          clearLabel={text(t, 'field.clear', '清除输入')}
          onChange={setQuery}
        />
        {props.selectedAgentId !== null ? (
          <PulseSelectionPill
            agent={agentOf(props.selectedAgentId)}
            onClear={() => { props.onSelectAgent(null) }}
            t={t}
          />
        ) : null}
      </div>
      <div className="lc-pulse-event-layout">
        <div className="lc-pulse-event-stream">
          {events.length === 0 ? (
            <div className="lc-empty">
              {scopedEvents.length === 0
                ? text(t, 'fleet.comms.empty', '这个编队还没有跨 Agent 事件')
                : text(t, 'fleet.comms.noMatch', '没有匹配的事件')}
            </div>
          ) : null}
          <ul
            className="lc-comms-list lc-pulse-event-list"
            ref={listRef}
            hidden={events.length === 0}
            aria-label={text(t, 'fleet.messages', '通讯')}
          >
            {events.map((item) => {
              if (item.kind === 'delegation') {
                const delegation = item.delegation
                if (delegation === undefined) return null
                return (
                  <DelegationEvent
                    key={item.key}
                    delegation={delegation}
                    agentOf={agentOf}
                    preview={previewOf(delegation.label ?? '')}
                    open={shownKey === item.key}
                    onToggle={() => { toggle(item.key) }}
                    t={t}
                  />
                )
              }
              const row = item.row
              if (row === undefined) return null
              return (
                <CommsEvent
                  key={item.key}
                  row={row}
                  agentOf={agentOf}
                  open={shownKey === item.key}
                  onToggle={() => { toggle(item.key) }}
                  t={t}
                />
              )
            })}
          </ul>
        </div>
        <div className="lc-pulse-inspector" ref={inspectorRef}>
          {shownDelegation !== undefined ? (
            <PulseDelegationDetail
              key={shownDelegation.key}
              delegation={shownDelegation}
              agentOf={agentOf}
              pinnedId={props.selectedAgentId}
              onSelect={props.onSelectAgent}
              onOpen={props.onOpenSession}
              onClose={closeDetail}
              t={t}
            />
          ) : shownRow !== undefined ? (
            <CommsEventDetail
              key={shownRow.key}
              row={shownRow}
              agentOf={agentOf}
              pinnedId={props.selectedAgentId}
              onSelect={props.onSelectAgent}
              onOpen={props.onOpenSession}
              onClose={closeDetail}
              t={t}
              readFullMessage={props.readFullMessage}
            />
          ) : (
            <div className="lc-pulse-inspector-empty">
              {text(t, 'fleet.pulse.selectEvent', '选择时间线节点或事件，查看完整记录。')}
            </div>
          )}
        </div>
      </div>
      {events.length < scopedEvents.length || clipped > 0 || hidden > 0 ? (
        <div className="lc-comms-notes">
          {events.length < scopedEvents.length ? <span>{filteredText}</span> : null}
          {clipped > 0
            ? <span>
              {props.readFullMessage === undefined
                // No reader wired (an older host): never promise an expansion
                // this build cannot perform.
                ? text(t, 'fleet.comms.clippedPlain', '{n} 条为摘录（全文不可读）', { n: clipped })
                : text(t, 'fleet.comms.clipped', '{n} 条为摘录 — 展开可读取全文', { n: clipped })}
            </span>
            : null}
          {hidden > 0 ? <span>{text(t, 'fleet.comms.hidden', '另有 {n} 条较早消息未载入', { n: hidden })}</span> : null}
        </div>
      ) : null}
    </section>
  )
}
