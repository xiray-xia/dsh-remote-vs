/**
 * Agent board card of the workbench page (「Agent 看板」).
 *
 * Ported from this author's MIT formation view (its agent-graph component, the
 * layout half of its agent tree, plus its agent card and inspector strip) so the
 * top-down layered agent tree, the context-composition bars, the chips/legend
 * header and the inspector strip keep their exact markup and `lc-*` class names.
 * Only the data access is adapted to this plugin's `FleetModel`: that view's
 * UI-kit icons, its fleet data hook and its animated Tailwind utilities are
 * replaced by local equivalents, and node selection is owned by the caller.
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import { tOr } from '../i18n.ts'
import { avatarLabelOf, fmt, fmtDuration, initialsOf } from './format.ts'
import {
  LEAD_HUE,
  familyHue,
  modelLabelOf,
  type AgentForest,
  type AgentNode,
  type CommsAgent,
  type CommsRole,
  type FleetModel,
  type FleetTeam,
  type FleetTeamMember,
  type FleetTeamTask,
  type PartsPart,
} from './types.ts'

/** Height of one agent card in the normal layout, in px. */
export const AGENT_CARD_H = 116

/** Height of one agent card in the compact layout, in px. */
export const AGENT_CARD_COMPACT_H = 92

const SLOT_MAX = 276
const SLOT_MIN = 190
const CARD_GUTTER = 12
const LEVEL_H = AGENT_CARD_H + 64
const PAD_Y = 48

const STAGE_H = 560
const GRAPH_OVERSCAN = 320
const GRAPH_WINDOW_SEED = 60

const EMPTY_MEMBERS: readonly FleetTeamMember[] = []

const CATS: readonly { key: string; color: string; zh: string }[] = [
  { key: 'system', color: 'var(--color-indigo-500)', zh: '系统提示词' },
  { key: 'tools', color: 'var(--color-amber-500)', zh: '工具定义' },
  { key: 'user', color: 'var(--color-green-500)', zh: '用户消息' },
  { key: 'inject', color: 'var(--color-purple-500)', zh: '注入内容' },
  { key: 'skill', color: 'var(--color-orange-500)', zh: '技能注入' },
  { key: 'assistant', color: 'var(--color-blue-500)', zh: '助手消息' },
  { key: 'tool', color: 'var(--color-teal-500)', zh: '工具结果' },
]

interface AgentPoint {
  id: string
  x: number
  y: number
  depth: number
}

interface AgentLink {
  to: string
  running: boolean
  color: string
  x1: number
  y1: number
  x2: number
  y2: number
}

interface AgentLayout {
  width: number
  height: number
  cardW: number
  points: AgentPoint[]
  links: AgentLink[]
}

interface BarSeg {
  key: string
  color: string
  share: number
  free: boolean
}

/**
 * Lay out the agent forest as a top-down layered tree.
 *
 * A leaf takes the next free slot, an internal node sits at the mean of its
 * children's slots, and a family wider than the stage folds into packed bands
 * (one row per level) instead of overflowing horizontally.
 * @param forest - the agent tree to lay out.
 * @param stageWidth - measured content width of the stage (0 before measuring).
 * @param compact - compact card metrics; the pulse card always uses them.
 * @returns canvas size, card width, node points and parent links.
 */
export function layoutAgents(forest: AgentForest, stageWidth = 0, compact = false): AgentLayout {
  const cardH = compact ? AGENT_CARD_COMPACT_H : AGENT_CARD_H
  const slotMax = compact ? 232 : SLOT_MAX
  const slotMin = compact ? 160 : SLOT_MIN
  const gutter = compact ? 10 : CARD_GUTTER
  const levelH = compact ? cardH + 44 : LEVEL_H
  const padY = compact ? 32 : PAD_Y
  const childrenOf = new Map<string, AgentNode[]>()
  for (const node of forest.nodes) {
    if (node.parentId === undefined) continue
    const kids = childrenOf.get(node.parentId) ?? []
    kids.push(node)
    childrenOf.set(node.parentId, kids)
  }

  const slotOf = new Map<string, number>()
  /** Nodes on the current DFS path: a malformed cycle is cut instead of recursing. */
  const placing = new Set<string>()
  let leafSlots = 0
  const place = (node: AgentNode): number => {
    const known = slotOf.get(node.id)
    if (known !== undefined) return known
    if (placing.has(node.id)) return 0
    placing.add(node.id)
    const kids = childrenOf.get(node.id) ?? []
    if (kids.length === 0) {
      const slot = leafSlots
      leafSlots++
      placing.delete(node.id)
      slotOf.set(node.id, slot)
      return slot
    }
    let first = 0
    let last = 0
    kids.forEach((kid, index) => {
      const slot = place(kid)
      if (index === 0) first = slot
      last = slot
    })
    const slot = (first + last) / 2
    placing.delete(node.id)
    slotOf.set(node.id, slot)
    return slot
  }
  /**
   * Place EVERY root, then anything still unreachable.
   *
   * `place(forest.nodes[0])` alone gave every other root the default slot 0, so a
   * second root landed exactly half a slot from the node centred on top of the
   * leaves — two 47 %-overlapping cards at the same height (2026-12-01 field
   * report: a finished subagent that had been looked at as its own conversation
   * came back as a second root). Roots are `parentId`-less nodes and nodes whose
   * parent is not in this forest; the trailing sweep only matters for a cycle.
   */
  const nodeIds = new Set(forest.nodes.map(node => node.id))
  const roots = forest.nodes.filter(node => node.parentId === undefined || !nodeIds.has(node.parentId))
  for (const node of roots) place(node)
  for (const node of forest.nodes) place(node)

  /**
   * Column separation, so two cards can never share a column at one depth.
   *
   * Ordinary placing is already collision-free (one leaf slot per column, an
   * internal node at the mean of a disjoint child range); this pass only bites on
   * malformed shapes such as a parent cycle, where a cut edge can make two nodes
   * claim the same mean. `slotCount` then widens the canvas so nothing is clipped.
   */
  const levels = new Map<number, AgentNode[]>()
  for (const node of forest.nodes) {
    const level = levels.get(node.depth) ?? []
    level.push(node)
    levels.set(node.depth, level)
  }
  let slotCount = leafSlots
  for (const level of levels.values()) {
    const ordered = level
      .slice()
      .sort((left, right) => (slotOf.get(left.id) ?? 0) - (slotOf.get(right.id) ?? 0) || left.id.localeCompare(right.id))
    let last = Number.NEGATIVE_INFINITY
    for (const node of ordered) {
      let slot = slotOf.get(node.id) ?? 0
      if (slot - last < 1) slot = last === Number.NEGATIVE_INFINITY ? 0 : last + 1
      slotOf.set(node.id, slot)
      last = slot
      slotCount = Math.max(slotCount, Math.floor(slot) + 1)
    }
  }

  const perLevel = stageWidth > 0 ? Math.max(1, Math.floor(stageWidth / slotMin)) : 0

  if (perLevel > 0 && slotCount > perLevel) {
    const bandSlot = Math.min(slotMax, stageWidth / perLevel)
    const width = perLevel * bandSlot
    const points: AgentPoint[] = []
    /** Nodes already painted: a root and every descendant its recursion reached. */
    const emitted = new Set<string>()
    let row = 0
    const emitBand = (nodes: AgentNode[], depth: number): void => {
      const inset = (width - nodes.length * bandSlot) / 2
      nodes.forEach((node, i) => {
        points.push({ id: node.id, x: inset + (i + 0.5) * bandSlot, y: padY + row * levelH, depth })
        emitted.add(node.id)
      })
      row++
      let band: AgentNode[] = []
      const flush = (): void => {
        if (band.length === 0) return
        const packed = band
        band = []
        emitBand(packed, depth + 1)
      }
      for (const node of nodes) {
        const kids = childrenOf.get(node.id) ?? []
        for (let start = 0; start < kids.length; start += perLevel) {
          const group = kids.slice(start, start + perLevel)
          if (band.length + group.length > perLevel) flush()
          band.push(...group)
          if (band.length === perLevel) flush()
        }
      }
      flush()
    }
    // Every root gets its own band; an unreachable leftover (a malformed cycle)
    // gets one too instead of disappearing from the canvas.
    for (const root of roots) emitBand([root], 0)
    const leftovers = forest.nodes.filter(node => !emitted.has(node.id))
    if (leftovers.length > 0) emitBand(leftovers, leftovers[0]?.depth ?? 0)
    return {
      width,
      height: padY + (row - 1) * levelH + cardH + 24,
      cardW: bandSlot - gutter,
      points,
      links: linksOf(forest, points, cardH),
    }
  }

  const slot = stageWidth > 0 && slotCount > 1 ? Math.min(slotMax, stageWidth / slotCount) : slotMax
  const points: AgentPoint[] = forest.nodes.map(node => ({
    id: node.id,
    x: (slotOf.get(node.id) ?? 0) * slot + slot / 2,
    y: padY + node.depth * levelH,
    depth: node.depth,
  }))
  const maxDepth = points.reduce((max, point) => Math.max(max, point.depth), 0)
  return {
    width: slotCount * slot,
    height: padY + maxDepth * levelH + cardH + 24,
    cardW: slot - gutter,
    points,
    links: linksOf(forest, points, cardH),
  }
}

function linksOf(forest: AgentForest, points: AgentPoint[], cardH: number): AgentLink[] {
  const pointOf = new Map(points.map(point => [point.id, point]))
  const nodeOf = new Map(forest.nodes.map(node => [node.id, node]))
  const runningIds = new Set(forest.nodes.filter(node => node.running).map(node => node.id))
  const links: AgentLink[] = []
  for (const edge of forest.edges) {
    const from = pointOf.get(edge.from)
    const to = pointOf.get(edge.to)
    if (from === undefined || to === undefined) continue
    links.push({
      to: edge.to,
      running: runningIds.has(edge.to),
      color: familyHue(nodeOf.get(edge.to)?.family ?? 0),
      x1: from.x,
      y1: from.y + cardH,
      x2: to.x,
      y2: to.y,
    })
  }
  return links
}

function neighborhoodOf(forest: AgentForest, id: string | null): Set<string> | null {
  if (id === null) return null
  const related = new Set<string>([id])
  let found = false
  for (const node of forest.nodes) {
    if (node.id === id) {
      found = true
      if (node.parentId !== undefined) related.add(node.parentId)
    } else if (node.parentId === id) {
      related.add(node.id)
    }
  }
  return found ? related : null
}

function runningOnlyForestOf(forest: AgentForest): AgentForest {
  const parentOf = new Map(forest.nodes.map(node => [node.id, node.parentId]))
  const keep = new Set<string>()
  const keepChainOf = (id: string | undefined): void => {
    for (let cur = id; cur !== undefined && !keep.has(cur); cur = parentOf.get(cur)) keep.add(cur)
  }
  for (const node of forest.nodes) {
    if (node.running) keepChainOf(node.id)
  }
  keepChainOf(forest.nodes.find(node => node.isCurrent)?.id)
  return {
    nodes: forest.nodes.filter(node => keep.has(node.id)),
    edges: forest.edges.filter(edge => keep.has(edge.from) && keep.has(edge.to)),
    solo: forest.solo,
  }
}

function pressureColorOf(pct: number | null): string {
  if (pct === null) return 'var(--dsw-alias-border-l1)'
  if (pct >= 90) return 'var(--color-red-500)'
  if (pct >= 70) return 'var(--color-amber-500)'
  return 'var(--color-green-500)'
}

function barSegments(parts: readonly PartsPart[], pct: number | null, fallbackColor: string): BarSeg[] {
  const occ = pct === null ? 1 : Math.min(100, Math.max(0, pct)) / 100
  let total = 0
  for (const part of parts) total += part.value > 0 ? part.value : 0
  const segs: BarSeg[] = []
  let acc = 0
  if (total > 0) {
    for (const part of parts) {
      if (part.value <= 0) continue
      const share = (part.value / total) * occ
      if (share <= 0) continue
      segs.push({ key: part.key, color: part.color, share, free: false })
      acc += share
    }
  } else if (pct !== null && occ > 0) {
    segs.push({ key: 'fill', color: fallbackColor, share: occ, free: false })
    acc = occ
  }
  if (pct !== null && acc < 1) {
    segs.push({ key: 'free', color: '', share: 1 - acc, free: true })
  }
  return segs
}

function teamMemberOf(team: FleetTeam | null, sessionId: string): FleetTeamMember | null {
  if (team === null) return null
  for (const member of team.members) {
    if (member.id === sessionId) return member
  }
  return null
}

function teammateNameOf(team: FleetTeam | null, node: AgentNode): string | undefined {
  if (node.isCurrent) return undefined
  const member = teamMemberOf(team, node.id)
  if (member === null || member.role !== 'teammate') return undefined
  // The card already prints `node.label`; only add the duty line when the team
  // name differs, or the same text is rendered twice (once for screen readers).
  return member.name !== node.label ? member.name : undefined
}

function memberIdByName(team: FleetTeam | null, name: string | undefined): string | undefined {
  if (team === null || name === undefined) return undefined
  for (const member of team.members) {
    if (member.name === name) return member.id
  }
  const head = name.split('/')[0]
  if (head === '' || head === name) return undefined
  for (const member of team.members) {
    if (member.name === head) return member.id
  }
  return undefined
}

function taskOwnerIdOf(team: FleetTeam | null, task: FleetTeamTask): string | undefined {
  return task.ownerId ?? memberIdByName(team, task.ownerName)
}

function tasksOfOwnerId(team: FleetTeam | null, ownerId: string): FleetTeamTask[] {
  if (team === null) return []
  return team.tasks.filter(task => taskOwnerIdOf(team, task) === ownerId)
}

function hueOf(node: AgentNode, team: FleetTeam | null, members: readonly FleetTeamMember[]): string {
  const member = teamMemberOf(team, node.id)
  return member?.role === 'lead' ? LEAD_HUE
    : member !== null ? familyHue(members.indexOf(member))
      : node.isCurrent ? LEAD_HUE : familyHue(node.family)
}

function linkPath(x1: number, y1: number, x2: number, y2: number): string {
  const k = Math.min(96, Math.max(24, (y2 - y1) * 0.5))
  return `M ${x1} ${y1} C ${x1} ${y1 + k}, ${x2} ${y2 - k}, ${x2} ${y2}`
}

function memberStyle(hue: string): CSSProperties {
  return { '--lc-member-hue': hue } as CSSProperties
}

function fill(text: string, vars: Readonly<Record<string, string>>): string {
  let out = text
  for (const [key, value] of Object.entries(vars)) out = out.split(`{${key}}`).join(value)
  return out
}

function costTextOf(cost: number, currency: 'cny' | 'usd'): string {
  return (currency === 'cny' ? '¥' : '$') + cost.toFixed(2)
}

function catLabelOf(t: (key: string) => string, key: string): string {
  const entry = CATS.find(cat => cat.key === key)
  return tOr(t, `cat.${key}`, entry?.zh ?? key)
}

function roleLabelOf(agent: CommsAgent, t: (key: string) => string): string {
  if (agent.role === 'lead') return tOr(t, 'fleet.role.lead', '主控')
  if (agent.role === 'teammate') return tOr(t, 'fleet.role.teammate', '队友')
  if (agent.role === 'subagent') return tOr(t, 'fleet.role.subagent', '子 Agent')
  if (agent.role === 'agent') return tOr(t, 'fleet.role.agent', 'Agent')
  return tOr(t, 'fleet.role.other', '外部 Agent')
}

function avatarNameOf(name: string, role: CommsRole, t: (key: string) => string): string {
  return role === 'lead' ? tOr(t, 'fleet.role.lead', '主控') : name
}

function taskStatusLabelOf(t: (key: string) => string, status: FleetTeamTask['status']): string {
  if (status === 'completed') return tOr(t, 'fleet.task.completed', '已完成')
  if (status === 'in_progress') return tOr(t, 'fleet.task.in_progress', '进行中')
  return tOr(t, 'fleet.task.pending', '待处理')
}

function prefersReducedMotion(): boolean {
  try {
    return matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

interface ElementSize {
  width: number
  height: number
}

interface ScrollMetrics extends ElementSize {
  scrollTop: number
  measured: boolean
}

const EMPTY_SIZE: ElementSize = { width: 0, height: 0 }
const EMPTY_METRICS: ScrollMetrics = { width: 0, height: 0, scrollTop: 0, measured: false }

function pxOf(value: string): number {
  return Number.parseFloat(value) || 0
}

function useElementSize(ref: RefObject<HTMLElement | null>): ElementSize {
  const [size, setSize] = useState<ElementSize>(EMPTY_SIZE)
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return undefined
    const sync = (): void => {
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      const width = Math.round(rect.width - pxOf(style.paddingLeft) - pxOf(style.paddingRight))
      const height = Math.round(rect.height - pxOf(style.paddingTop) - pxOf(style.paddingBottom))
      setSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }))
    }
    sync()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    return () => { observer.disconnect() }
  }, [ref])
  return size
}

function useScrollMetrics(ref: RefObject<HTMLElement | null>): ScrollMetrics {
  const [metrics, setMetrics] = useState<ScrollMetrics>(EMPTY_METRICS)
  const frame = useRef(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return undefined
    const sync = (): void => {
      frame.current = 0
      setMetrics(prev => (
        prev.measured && prev.width === el.clientWidth && prev.height === el.clientHeight && prev.scrollTop === el.scrollTop
          ? prev
          : { width: el.clientWidth, height: el.clientHeight, scrollTop: el.scrollTop, measured: true }
      ))
    }
    const schedule = (): void => { if (frame.current === 0) frame.current = requestAnimationFrame(sync) }
    el.addEventListener('scroll', schedule, { passive: true })
    sync()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    observer?.observe(el)
    return () => {
      el.removeEventListener('scroll', schedule)
      if (frame.current !== 0) cancelAnimationFrame(frame.current)
      observer?.disconnect()
    }
  }, [ref])
  return metrics
}

function glyph(size: number, children: ReactNode): ReactElement {
  return (
    <svg
      width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    >
      {children}
    </svg>
  )
}

function IconAgentNetwork(props: { size?: number }): ReactElement {
  return glyph(props.size ?? 14, (
    <>
      <circle cx="8" cy="3.2" r="1.7" />
      <circle cx="3.4" cy="12.4" r="1.7" />
      <circle cx="12.6" cy="12.4" r="1.7" />
      <path d="M6.9 4.7 4.2 10.9M9.1 4.7l2.7 6.2M5.1 12.4h5.8" />
    </>
  ))
}

function IconChevronDown(props: { size?: number }): ReactElement {
  return glyph(props.size ?? 10, <path d="m4.2 6.4 3.8 3.8 3.8-3.8" />)
}

function IconChevronUp(props: { size?: number }): ReactElement {
  return glyph(props.size ?? 10, <path d="m4.2 9.6 3.8-3.8 3.8 3.8" />)
}

function StateDot(props: { state: 'ongoing' | 'done' | 'idle' | 'warning'; size?: number; className?: string }): ReactElement {
  const size = props.size ?? 11
  const color = props.state === 'ongoing' ? 'var(--dsw-alias-state-business-primary, var(--color-blue-500))'
    : props.state === 'done' ? 'var(--dsw-alias-state-success-primary, var(--color-green-500))'
      : props.state === 'warning' ? 'var(--color-amber-500)'
        : 'var(--dsw-alias-border-l4)'
  return (
    <svg
      className={props.className} width={size} height={size} viewBox="0 0 16 16" fill="none"
      aria-hidden="true" style={{ color, flex: 'none' }}
    >
      {props.state === 'ongoing' ? <circle cx="8" cy="8" r="6.6" stroke="currentColor" strokeOpacity="0.4" strokeWidth="1.4" /> : null}
      <circle cx="8" cy="8" r="4" fill="currentColor" />
    </svg>
  )
}

function AgentAvatar(props: { agent: CommsAgent; size?: 'sm' | 'md' | 'lg'; t: (key: string) => string }): ReactElement {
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

interface InspectorProps {
  node: AgentNode
  pinned: boolean
  team: FleetTeam | null
  continuable: boolean
  onSelect: (id: string | null) => void
  onOpen: (id: string) => void
  t: (key: string) => string
}

function AgentInspector(props: InspectorProps): ReactElement {
  const { node, team, t } = props
  const member = teamMemberOf(team, node.id)
  const owned = tasksOfOwnerId(team, node.id)

  const bits: string[] = []
  const head = node.head
  const windowText = head.window !== undefined ? ` / ${fmt(head.window)}` : ''
  const pct = head.pct !== null ? ` · ${head.pct}%` : ''
  bits.push(`${fmt(head.tokens)}${windowText}${pct}`)
  if (node.steps > 0) bits.push(fill(tOr(t, 'agents.steps', '{n} 步'), { n: String(node.steps) }))
  if (node.billed > 0) bits.push(fill(tOr(t, 'agents.billed', '累计计费 {n}'), { n: fmt(node.billed) }))
  if (node.durationMs !== undefined) bits.push(fmtDuration(node.durationMs))

  const parts = head.parts.filter(part => part.value > 0)
  let rawTotal = 0
  for (const part of parts) rawTotal += part.value

  const descriptorBits: string[] = []
  const modelLabel = modelLabelOf(node.model, node.reasoningEffort)
  if (modelLabel !== undefined) descriptorBits.push(modelLabel)

  return (
    <div className="lc-agents-inspector lc-inspector" data-pinned={props.pinned || undefined}>
      <div className="lc-inspector-head">
        {node.running || node.completed
          ? <StateDot state={node.running ? 'ongoing' : 'done'} size={11} className="lc-agent-state" />
          : null}
        <b className="lc-agents-inspector-name">{node.label}</b>
        {node.isCurrent ? <span className="lc-agents-badge">{tOr(t, 'agents.self', '当前')}</span> : null}
        {node.running ? <span className="lc-agents-badge lc-agents-badge-on">{tOr(t, 'agents.running', '运行中')}</span> : null}
        {node.subagent
          ? (
            <span className="lc-agents-badge">
              {props.continuable ? tOr(t, 'agents.continuable', '多轮') : tOr(t, 'agents.oneshot', '一次性')}
            </span>
          )
          : null}
        <span className="lc-inspector-actions">
          {props.pinned
            ? (
              <button type="button" className="lc-inspector-btn" onClick={() => { props.onSelect(null) }}>
                {tOr(t, 'fleet.unpin', '取消固定')}
              </button>
            )
            : null}
          {!node.isCurrent
            ? (
              <button type="button" className="lc-inspector-btn" onClick={() => { props.onOpen(node.id) }}>
                {tOr(t, 'fleet.open', '打开会话')}
              </button>
            )
            : null}
        </span>
      </div>

      <div className="lc-agents-inspector-stats">{bits.length > 0 ? bits.join(' · ') : '—'}</div>

      {parts.length > 0 ? (
        <div className="lc-agents-inspector-parts">
          {parts.map(part => (
            <span key={part.key} className="lc-agents-part">
              <i style={{ background: part.color }} />
              {catLabelOf(t, part.key)}
              <em>{`≈${fmt(part.value)} (${Math.round(part.value / rawTotal * 100)}%)`}</em>
            </span>
          ))}
        </div>
      ) : null}

      {member !== null || owned.length > 0 ? (
        <div className="lc-inspector-section">
          <div className="lc-inspector-caption">
            {member !== null
              ? tOr(t, 'fleet.membership', '团队身份')
              : tOr(t, 'fleet.pulse.tasks', '工作项')}
          </div>
          {member !== null ? (
            <div className="lc-inspector-member">
              <span className="lc-agents-badge lc-inspector-member-name">{member.name}</span>
              <span className="lc-agents-badge">
                {member.role === 'lead'
                  ? tOr(t, 'fleet.role.lead', '主控')
                  : tOr(t, 'fleet.role.teammate', '队友')}
              </span>
              {member.phase !== undefined && member.phase !== 'active'
                ? (
                  <span className={'lc-agents-badge' + (member.phase === 'failed' ? ' lc-agents-badge-err' : '')}>
                    {member.phase === 'failed'
                      ? tOr(t, 'fleet.phase.failed', '失败')
                      : tOr(t, 'fleet.phase.provisioning', '准备中')}
                  </span>
                )
                : null}
              {member.error !== undefined ? <span className="lc-inspector-error">{member.error}</span> : null}
            </div>
          ) : null}
          {owned.length > 0 ? (
            <ul className="lc-inspector-tasks">
              {owned.map(task => (
                <li key={task.id} className="lc-inspector-task">
                  <StateDot
                    state={task.status === 'completed' ? 'done' : task.status === 'in_progress' ? 'ongoing' : task.ready ? 'idle' : 'warning'}
                    size={8}
                  />
                  <span className="lc-inspector-task-subject" title={task.subject}>{task.subject}</span>
                  <span className="lc-agents-badge">{taskStatusLabelOf(t, task.status)}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {descriptorBits.length > 0 ? (
        <div className="lc-inspector-section">
          <div className="lc-inspector-caption">{tOr(t, 'fleet.config', '配置')}</div>
          <div className="lc-inspector-config">{descriptorBits.join(' · ')}</div>
        </div>
      ) : null}
    </div>
  )
}

interface CardProps {
  node: AgentNode
  x: number
  y: number
  width: number
  hue: string
  hovered: boolean
  on: boolean
  dimmed: boolean
  pinned: boolean
  onHover: (id: string | null) => void
  onSelect: (id: string) => void
  onKeySelect: (ev: KeyboardEvent<HTMLDivElement>) => void
  memberName?: string
  avatar: CommsAgent
  t: (key: string) => string
}

function AgentCard(props: CardProps): ReactElement {
  const { node, x, y, width, t } = props
  const pct = node.head.pct
  const segs = barSegments(node.head.parts, pct, pressureColorOf(pct))
  const metricBits: string[] = []
  if (node.billed > 0) metricBits.push(fmt(node.billed))
  if (node.cost !== undefined && node.cost > 0) metricBits.push(costTextOf(node.cost, node.currency ?? 'cny'))
  const meta: string[] = []
  if (node.durationMs !== undefined) meta.push(fmtDuration(node.durationMs))
  if (node.steps > 0) meta.push(fill(tOr(t, 'agents.steps', '{n} 步'), { n: String(node.steps) }))
  const cls = 'lc-agent-card'
    + (node.isCurrent ? ' lc-agent-self' : '')
    + (props.hovered ? ' lc-agent-hover' : '')
    + (props.on ? ' lc-agent-on' : '')
    + (props.dimmed ? ' lc-agent-dimmed' : '')
    + (props.pinned ? ' lc-agent-pinned' : '')
    + ' lc-agent-clickable'
  return (
    <div
      className={cls}
      style={{ left: x - width / 2, top: y, width, ...memberStyle(props.hue) } as CSSProperties}
      data-agent={node.id}
      role="button"
      tabIndex={0}
      aria-pressed={props.pinned}
      onClick={() => { props.onSelect(node.id) }}
      onKeyDown={props.onKeySelect}
      onMouseEnter={() => { props.onHover(node.id) }}
      onMouseLeave={() => { props.onHover(null) }}
      onFocus={() => { props.onHover(node.id) }}
      onBlur={() => { props.onHover(null) }}
    >
      <div className="lc-agent-card-head">
        <AgentAvatar agent={props.avatar} size="sm" t={t} />
        {node.running || node.completed
          ? <StateDot state={node.running ? 'ongoing' : 'done'} size={11} className="lc-agent-state" />
          : null}
        <div className="lc-agent-label" title={props.memberName ?? node.label}>{props.memberName ?? node.label}</div>
        {node.isCurrent ? <span className="lc-agents-badge lc-agent-self-badge">{tOr(t, 'agents.self', '当前')}</span> : null}
      </div>
      {props.memberName !== undefined ? <div className="lc-agent-duty" title={node.label}>{node.label}</div> : null}
      <div className="lc-agent-metric">
        <span className="lc-agent-tokens">{metricBits.length > 0 ? metricBits.join(' · ') : '—'}</span>
      </div>
      <div className="lc-agent-bar">
        {segs.filter(seg => !seg.free).map(seg => (
          <i
            key={seg.key}
            className="lc-agent-bar-seg"
            style={{ width: `${seg.share * 100}%`, background: seg.color }}
          />
        ))}
      </div>
      {meta.length > 0 || pct !== null ? (
        <div className="lc-agent-meta">
          <span className="lc-agent-meta-text">{meta.join(' · ')}</span>
          {pct !== null ? <span className="lc-agent-pct" style={{ color: pressureColorOf(pct) }}>{pct}%</span> : null}
        </div>
      ) : null}
    </div>
  )
}

/** Props of the fleet agent-network card. */
export interface FleetGraphProps {
  model: FleetModel
  t: (key: string) => string
  selectedAgentId: string | null
  onSelectAgent: (id: string | null) => void
  onOpenSession: (id: string) => void
}

/**
 * Render the agent network card of the fleet panel.
 * @param props - fleet snapshot model, copy table, selection and navigation callbacks.
 * @returns the card element.
 */
export function FleetGraph(props: FleetGraphProps): ReactElement {
  const { model, t } = props
  const forest = model.forest
  const team = model.team
  const members = team?.members ?? EMPTY_MEMBERS
  const selectedAgentId = props.selectedAgentId

  const [hoverId, setHoverId] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const [runningOnly, setRunningOnly] = useState(false)
  const familyKey = model.leadId ?? ''
  useEffect(() => {
    setShowAll(false)
    setRunningOnly(false)
  }, [familyKey])

  const viewForest = useMemo(
    () => (runningOnly ? runningOnlyForestOf(forest) : forest),
    [forest, runningOnly],
  )
  const litId = hoverId ?? selectedAgentId

  const stageRef = useRef<HTMLDivElement | null>(null)
  const stageSize = useElementSize(stageRef)
  const stageScroll = useScrollMetrics(stageRef)

  const layout = useMemo(
    () => layoutAgents(viewForest, stageSize.width, true),
    [viewForest, stageSize.width],
  )
  const cardHeight = AGENT_CARD_COMPACT_H
  const seededHeight = !stageScroll.measured && viewForest.nodes.length > GRAPH_WINDOW_SEED ? STAGE_H : 0
  const viewportHeight = stageScroll.height > 0 ? stageScroll.height : seededHeight
  const bandFrom = viewportHeight > 0 ? stageScroll.scrollTop - GRAPH_OVERSCAN : null
  const bandTo = viewportHeight > 0 ? stageScroll.scrollTop + viewportHeight + GRAPH_OVERSCAN : null

  const graph = useMemo(() => {
    const points = new Map(layout.points.map(point => [point.id, point]))
    const nodes = new Map(viewForest.nodes.map(node => [node.id, node]))
    const entries = viewForest.nodes.map(node => ({ node, hue: hueOf(node, team, members) }))
    const hues = new Map(entries.map(entry => [entry.node.id, entry.hue]))
    const visible = bandFrom === null || bandTo === null
      ? entries
      : entries.filter(({ node }) => {
        const point = points.get(node.id)
        return point !== undefined && point.y <= bandTo && point.y + cardHeight >= bandFrom
      })
    return {
      points,
      nodes,
      hues,
      visible,
      lit: neighborhoodOf(viewForest, litId),
      links: bandFrom === null || bandTo === null
        ? layout.links
        : layout.links.filter(link => (
          Math.min(link.y1, link.y2) - cardHeight <= bandTo && Math.max(link.y1, link.y2) >= bandFrom
        )),
    }
  }, [bandFrom, bandTo, cardHeight, viewForest, layout, litId, members, team])

  /**
   * 选中节点后，把它的卡片带进图形区域的可视范围。
   *
   * 两条硬约束（2026-11-25 用户报告"滚轮往下滑又被打回上面"）：
   *  1. **只滚 stage，不滚外层容器**。原实现用 `card.scrollIntoView()`，它会
   *     连带把最近的滚动祖先（`.dsb-fleet-root` 整页）一起滚到"把卡片居中"的
   *     位置 —— 用户往下读到详情时，轮询一到就被拽回去。
   *  2. **只在"选中的是另一个节点"时滚一次**。deps 里的 `graph` 每轮轮询都会
   *     变成新对象，原实现因此每 3 秒重跑一次滚动，等于持续和用户抢滚动条。
   *     这里用 ref 记住"已经为哪个 id 滚过"，轮询引起的重渲染不再触发。
   */
  const autoScrolledIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (selectedAgentId === null) {
      autoScrolledIdRef.current = null
      return
    }
    if (autoScrolledIdRef.current === selectedAgentId) return
    autoScrolledIdRef.current = selectedAgentId
    const point = graph.points.get(selectedAgentId)
    const el = stageRef.current
    if (point === undefined || el === null) return
    if (point.y < el.scrollTop || point.y + cardHeight > el.scrollTop + el.clientHeight) {
      el.scrollTo({ top: Math.max(0, point.y - 24), behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    }
  }, [cardHeight, graph, selectedAgentId])

  const tallFamily = layout.height > STAGE_H
  const overflowsStage = showAll || (tallFamily && layout.height > stageSize.height)
  const byId = graph.nodes
  const current: AgentNode | undefined = viewForest.nodes.find(node => node.isCurrent) ?? viewForest.nodes[0]
const pinnedNode = selectedAgentId !== null ? byId.get(selectedAgentId) : undefined
/**
 * Inspector target: the PINNED node only.
 *
 * Hover must never open the inspector: the column is 300 px wide, so mounting it
 * from a hover re-flows the stage, moves the card out from under the pointer,
 * clears the hover and mounts it again — an endless flicker (2026-11-20 field
 * report: "鼠标放当前的那个卡片会频繁的闪烁"). Hover keeps its highlight/dim
 * treatment (no layout change); a click pins the node and opens the detail.
 */
const inspected: AgentNode | undefined = pinnedNode
  const runningCount = forest.nodes.filter(node => node.running).length
  let totalTokens = 0
  for (const node of forest.nodes) totalTokens += node.head.tokens

  const lit = graph.lit

  const open = (id: string): void => {
    if (current !== undefined && id === current.id) return
    props.onOpenSession(id)
  }
  const select = props.onSelectAgent
  const keySelect = (id: string) => (ev: KeyboardEvent<HTMLDivElement>): void => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return
    ev.preventDefault()
    select(id)
  }
  // Delegation mode is the host's own truth for "can take a follow-up turn"
  // (`one-shot` children are not continuable, even when they belong to a team).
  const continuable = inspected !== undefined && model.agents.get(inspected.id)?.mode === 'continuable'

  return (
    <div className="lc-card lc-agents lc-agents-compact">
      <div className="lc-card-title">
        <span className="lc-card-title-text">
          <IconAgentNetwork size={14} />
          {tOr(t, 'agents.title', 'Agent 看板')}
        </span>
        <span className="lc-agents-tools">
          <span className="lc-card-sub">
            {tOr(t, 'agents.subSelect', '当前 Agent 与子 Agent 的实时上下文 · 点击节点高亮联动')}
          </span>
          <span className="lc-gran" role="group" aria-label={tOr(t, 'agents.filterLabel', '按状态筛选 Agent')}>
            <button
              type="button"
              className={'lc-gran-btn' + (!runningOnly ? ' lc-gran-on' : '')}
              aria-pressed={!runningOnly}
              onClick={() => { setRunningOnly(false) }}
            >
              {tOr(t, 'agents.filterAll', '全部')}<span className="lc-kind-n">{forest.nodes.length}</span>
            </button>
            <button
              type="button"
              className={'lc-gran-btn' + (runningOnly ? ' lc-gran-on' : '')}
              aria-pressed={runningOnly}
              onClick={() => { setRunningOnly(true) }}
            >
              {tOr(t, 'agents.filterRunning', '运行中')}<span className="lc-kind-n">{runningCount}</span>
            </button>
          </span>
        </span>
      </div>

      <div className="lc-agents-chips">
        <span className="lc-agents-chip">
          {fill(tOr(t, 'agents.chip.count', '{n} 个 Agent'), { n: String(forest.nodes.length) })}
        </span>
        <span className={'lc-agents-chip' + (runningCount > 0 ? ' lc-agents-chip-on' : '')}>
          {fill(tOr(t, 'agents.chip.running', '{n} 个运行中'), { n: String(runningCount) })}
        </span>
        {totalTokens > 0
          ? (
            <span className="lc-agents-chip">
              {fill(tOr(t, 'agents.chip.tokens', '上下文合计 {n}'), { n: fmt(totalTokens) })}
            </span>
          )
          : null}
        {team !== null
          ? (
            <span className="lc-agents-chip lc-agents-chip-team">
              {fill(tOr(t, 'fleet.teamChip', '团队 · {m} 成员 · {n} 任务'), {
                m: String(team.members.length),
                n: String(team.tasks.length),
              })}
            </span>
          )
          : null}
        {overflowsStage
          ? (
            <button
              type="button"
              className="lc-agents-chip lc-agents-toggle"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
              aria-expanded={showAll}
              onClick={() => { setShowAll(value => !value) }}
            >
              {showAll ? <IconChevronUp size={10} /> : <IconChevronDown size={10} />}
              {showAll ? tOr(t, 'agents.showLess', '收起') : tOr(t, 'agents.showAll', '展开全部')}
            </button>
          )
          : null}
      </div>

      <div className="lc-agents-legend">
        {CATS.map(cat => (
          <span key={cat.key} className="lc-agents-legend-item">
            <i style={{ background: cat.color }} />
            {catLabelOf(t, cat.key)}
          </span>
        ))}
        <span className="lc-agents-legend-item">
          <i className="lc-agents-legend-free" />
          {tOr(t, 'agents.legend.free', '空闲窗口')}
        </span>
        <span className="lc-agents-legend-item">
          <i className="lc-agents-legend-edge" />
          {tOr(t, 'agents.running', '运行中')}
        </span>
      </div>

      <div className="lc-agents-split">
        <div className="lc-agents-main">
          <div
            className={'lc-agents-stage' + (tallFamily ? ' lc-agents-stage-tall' : '') + (showAll ? ' lc-agents-stage-all' : '')}
            ref={stageRef}
          >
            <div
              className={'lc-agents-canvas' + (lit !== null ? ' lc-agents-focus' : '')}
              style={{ width: layout.width, height: layout.height }}
            >
              <svg
                className="lc-agents-links"
                width={layout.width}
                height={layout.height}
                viewBox={`0 0 ${layout.width} ${layout.height}`}
              >
                {graph.links.map((link) => {
                  const d = linkPath(link.x1, link.y1, link.x2, link.y2)
                  const parentId = graph.nodes.get(link.to)?.parentId
                  const on = lit !== null && parentId !== undefined && lit.has(link.to) && lit.has(parentId)
                  const color = graph.hues.get(link.to)
                  return (
                    <g key={link.to} className={on ? 'lc-agents-on' : undefined}>
                      <path
                        className={'lc-agents-link' + (link.running ? ' lc-agents-link-live' : '')}
                        d={d}
                        stroke={color}
                        strokeWidth={1.5}
                        fill="none"
                      />
                      {link.running
                        ? <path className="lc-agents-flow" d={d} stroke={color} strokeWidth={2} fill="none" />
                        : null}
                      <circle className="lc-agents-joint" cx={link.x1} cy={link.y1} r={2} fill={color} />
                      <circle className="lc-agents-joint" cx={link.x2} cy={link.y2} r={3} fill={color} />
                    </g>
                  )
                })}
              </svg>
              {graph.visible.map(({ node, hue }) => {
                const point = graph.points.get(node.id)
                if (point === undefined) return null
                const member = teamMemberOf(team, node.id)
                const role: CommsRole = member === null ? (node.isCurrent ? 'agent' : 'subagent') : member.role
                const avatarName = avatarNameOf(member === null ? node.label : member.name, role, t)
                return (
                  <AgentCard
                    key={node.id}
                    node={node}
                    x={point.x}
                    y={point.y}
                    width={layout.cardW}
                    hue={hue}
                    hovered={hoverId === node.id}
                    on={lit !== null && lit.has(node.id)}
                    dimmed={runningOnly && !node.running && !node.isCurrent}
                    pinned={selectedAgentId === node.id}
                    onHover={setHoverId}
                    onSelect={select}
                    onKeySelect={keySelect(node.id)}
                    memberName={teammateNameOf(team, node)}
                    avatar={{
                      id: node.id,
                      name: avatarName,
                      role,
                      self: node.isCurrent,
                      hue,
                      initials: model.agents.get(node.id)?.initials,
                    }}
                    t={t}
                  />
                )
              })}
            </div>
          </div>

          {forest.solo
            ? <div className="lc-empty lc-agents-solo">{tOr(t, 'agents.solo', '还没有子 Agent — 当 Agent 通过 subagent 工具委派任务时，协作网络会在这里展开')}</div>
            : runningOnly && runningCount === 0
              ? <div className="lc-empty lc-agents-solo">{tOr(t, 'agents.filterEmpty', '没有运行中的 Agent')}</div>
              : null}
        </div>

        {inspected !== undefined
          ? (
            <AgentInspector
              node={inspected}
              pinned={pinnedNode !== undefined}
              team={team}
              continuable={continuable}
              onSelect={select}
              onOpen={open}
              t={t}
            />
          )
          : null}
      </div>
    </div>
  )
}
