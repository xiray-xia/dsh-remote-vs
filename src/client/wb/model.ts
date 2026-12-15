/**
 * Snapshot → view model.
 *
 * `tasks.fleet` returns plain rows; every panel wants the same derived
 * vocabulary (an agent tree with per-node headline figures, comms participants
 * with stable avatar hues, a team task board). Building it here once per poll
 * keeps each panel dumb and keeps the derivations in one reviewable place.
 */
import type { TasksFleetResult } from '../../protocol.ts'
import {
  LEAD_HUE,
  familyHue,
  modelLabelOf,
  type AgentForest,
  type AgentNode,
  type CommsAgent,
  type CommsRow,
  type FleetCategoryKey,
  type FleetDelegationRow,
  type FleetModel,
  type FleetSnapshot,
  type FleetTeam,
  type FleetTeamMember,
  type FleetTeamTask,
  type Headline,
  type PartsPart,
} from './types.ts'
import { avatarLabelsOf, fromPartyOf, initialsOf } from './format.ts'

/** Composition buckets in bar order, with the reference's colour palette. */
export const PARTS_ORDER: readonly { key: FleetCategoryKey; color: string }[] = [
  { key: 'system', color: 'var(--color-indigo-500)' },
  { key: 'tools', color: 'var(--color-amber-500)' },
  { key: 'user', color: 'var(--color-green-500)' },
  { key: 'inject', color: 'var(--color-purple-500)' },
  { key: 'skill', color: 'var(--color-orange-500)' },
  { key: 'assistant', color: 'var(--color-blue-500)' },
  { key: 'tool', color: 'var(--color-teal-500)' },
]

/** Colour of one composition bucket. */
export function partColorOf(key: string): string {
  return PARTS_ORDER.find(entry => entry.key === key)?.color ?? 'var(--dsw-alias-border-l2)'
}

/** Composition parts of one agent, in bar order. */
export function partsOf(snapshot: TasksFleetResult, id: string): PartsPart[] {
  const agent = snapshot.agents.find(entry => entry.id === id)
  const parts = agent?.context.parts
  return PARTS_ORDER.map(entry => ({
    key: entry.key,
    color: entry.color,
    value: parts === undefined ? 0 : parts[entry.key] ?? 0,
  }))
}

/** Headline triple of one agent. */
export function headOf(snapshot: TasksFleetResult, id: string): Headline {
  const agent = snapshot.agents.find(entry => entry.id === id)
  if (agent === undefined) return { tokens: 0, pct: null, parts: PARTS_ORDER.map(entry => ({ ...entry, value: 0 })) }
  return {
    tokens: agent.context.used,
    ...(agent.context.window === undefined ? {} : { window: agent.context.window }),
    pct: agent.context.pct,
    parts: PARTS_ORDER.map(entry => ({
      key: entry.key,
      color: entry.color,
      value: agent.context.parts[entry.key] ?? 0,
    })),
  }
}

/** Build one graph node from a snapshot row. */
function nodeOf(snapshot: TasksFleetResult, agent: TasksFleetResult['agents'][number], index: number): AgentNode {
  return {
    id: agent.id,
    label: agent.label,
    ...(agent.parentId === undefined ? {} : { parentId: agent.parentId }),
    depth: agent.depth,
    family: index,
    isCurrent: agent.isSelf,
    running: agent.running,
    completed: agent.completed,
    subagent: agent.subagent,
    updatedAt: agent.updatedAt,
    ...(agent.model === undefined ? {} : { model: agent.model }),
    ...(agent.reasoningEffort === undefined ? {} : { reasoningEffort: agent.reasoningEffort }),
    billed: agent.usage.total,
    ...(agent.cost === undefined ? {} : { cost: agent.cost }),
    ...(agent.currency === undefined ? {} : { currency: agent.currency }),
    head: headOf(snapshot, agent.id),
    steps: agent.steps,
    ...(agent.durationMs === undefined ? {} : { durationMs: agent.durationMs }),
    ...(agent.description === undefined ? {} : { description: agent.description }),
  }
}

/** The agent tree the graph lays out. */
export function forestOf(snapshot: TasksFleetResult): AgentForest {
  const nodes = snapshot.agents.map((agent, index) => nodeOf(snapshot, agent, index))
  const ids = new Set(nodes.map(node => node.id))
  const edges = nodes
    .filter(node => node.parentId !== undefined && ids.has(node.parentId))
    .map(node => ({ from: node.parentId as string, to: node.id }))
  return { nodes, edges, solo: nodes.length <= 1 }
}

/** The task board of the family, or null when the session has none. */
export function teamOf(snapshot: TasksFleetResult): FleetTeam | null {
  if (!snapshot.teamEnabled && snapshot.tasks.length === 0) return null
  const members: FleetTeamMember[] = []
  for (const agent of snapshot.agents) {
    const role = agent.role === 'lead' ? 'lead' : 'teammate'
    // DSH 0.3.0-rc.2's `agentTeam` projection carries only `enabled` + tasks:
    // the real roster is the Lead plus the continuable entries of the subagent
    // catalog ("new teammates are continuable entries in the Lead's subagent
    // catalog"). Listing every agent here invented teammates for one-shot
    // subagents and inflated the team chip; a member's phase is not known, so
    // none is invented either.
    if (role === 'teammate' && agent.mode !== 'continuable') continue
    members.push({ id: agent.id, name: agent.label, role })
  }
  const tasks: FleetTeamTask[] = snapshot.tasks.map(task => ({
    id: task.id,
    subject: task.subject,
    description: task.description,
    status: task.status,
    ...(task.ownerId === undefined ? {} : { ownerId: task.ownerId }),
    ...(task.ownerName === undefined ? {} : { ownerName: task.ownerName }),
    blockedBy: task.blockedBy,
    writeScopes: task.writeScopes,
    ready: task.ready,
    warnings: task.warnings,
  }))
  return { members, tasks }
}

/** Comms participants of the family (names, roles, hues, initials). */
export function commsAgentsOf(snapshot: TasksFleetResult): Map<string, CommsAgent> {
  const map = new Map<string, CommsAgent>()
  const lead = snapshot.agents.find(agent => agent.isSelf) ?? snapshot.agents.find(agent => agent.role === 'lead')
  snapshot.agents.forEach((agent, index) => {
    const role: CommsAgent['role'] = agent.isSelf
      ? 'agent'
      : agent.role === 'lead'
        ? 'lead'
        : agent.mode === 'continuable' ? 'teammate' : 'subagent'
    map.set(agent.id, {
      id: agent.id,
      name: agent.isSelf && role === 'agent' ? agent.label : agent.label,
      role,
      self: agent.isSelf,
      hue: agent.isSelf || agent.id === lead?.id ? LEAD_HUE : familyHue(index),
      ...(agent.description === undefined ? {} : { description: agent.description }),
      ...(agent.mode === undefined ? {} : { mode: agent.mode }),
    })
  })
  const labels = avatarLabelsOf(map.values())
  for (const agent of map.values()) agent.initials = labels.get(agent.id) ?? initialsOf(agent.name)
  return map
}

/** Names attested by message envelopes (`from` id → the name it used). */
export function attestedNamesOf(messages: readonly CommsRow[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const row of messages) {
    if (row.from !== undefined && row.fromName !== undefined && !names.has(row.from)) {
      names.set(row.from, row.fromName)
    }
  }
  return names
}

/** Build the whole view model from one host snapshot. */
export function fleetModelOf(snapshot: FleetSnapshot): FleetModel {
  const forest = forestOf(snapshot)
  const team = teamOf(snapshot)
  const agents = commsAgentsOf(snapshot)
  const messages: CommsRow[] = snapshot.messages.map(row => ({ ...row }))
  const delegations: FleetDelegationRow[] = snapshot.delegations.map(row => ({ ...row }))
  const titles = new Map(snapshot.agents.map(agent => [agent.id, agent.label]))
  const attested = attestedNamesOf(messages)
  const nodes = new Map(forest.nodes.map(node => [node.id, node]))
  // Host totals (optional, older hosts omit them) — never the loaded length. A
  // truncated list must not report itself as complete (`hidden` used to be
  // loaded - loaded = 0 forever).
  const messageTotal = snapshot.messageTotal ?? messages.length
  const totals = {
    agents: snapshot.agents.length,
    running: snapshot.agents.filter(agent => agent.running).length,
    tasks: snapshot.taskTotal ?? snapshot.tasks.length,
    messages: messageTotal,
    hiddenMessages: Math.max(0, messageTotal - messages.length),
  }
  const leadId = snapshot.agents.find(agent => agent.isSelf)?.id ?? snapshot.agents[0]?.id
  return {
    snapshot,
    forest,
    team,
    agents,
    nodes,
    messages,
    delegations,
    titles,
    attested,
    ...(leadId === undefined ? {} : { leadId }),
    totals,
    warnings: snapshot.warnings,
  }
}

/** Resolve a participant, with a readable fallback for unknown parties. */
export function agentResolverOf(
  model: FleetModel,
  t: (key: string) => string,
): (party: string) => CommsAgent {
  return (party) => {
    const known = model.agents.get(party)
    if (known !== undefined) return known
    const named = party.startsWith('@name:') ? party.slice('@name:'.length) : undefined
    if (named !== undefined) return { id: party, name: named, role: 'other', self: false, hue: 'var(--dsw-alias-label-secondary)' }
    const attested = model.attested.get(party)
    if (attested !== undefined) return { id: party, name: attested, role: 'other', self: false, hue: 'var(--dsw-alias-label-secondary)' }
    const title = model.titles.get(party)
    if (title !== undefined) {
      return {
        id: party,
        name: title,
        role: 'other',
        self: false,
        hue: 'var(--dsw-alias-label-secondary)',
        description: party,
      }
    }
    const short = party.length > 12 ? party.slice(0, 8) + '…' : party
    return {
      id: party,
      name: party === '@unknown' ? t('fleet.comms.unknown') : `${t('fleet.comms.agentId')} ${short}`,
      role: 'other',
      self: false,
      hue: 'var(--dsw-alias-label-secondary)',
    }
  }
}

/** Display label of one node (model + effort if known, else the description). */
export function nodeSubtitleOf(node: AgentNode | undefined): string | undefined {
  if (node === undefined) return undefined
  const model = modelLabelOf(node.model, node.reasoningEffort)
  if (model !== undefined) return model
  return node.description
}

/** Party id of one message's sender (`@name:` when only a name is known). */
export { fromPartyOf }
