/**
 * Model vocabulary of the fleet (编队) view.
 *
 * The shapes mirror the reference project's client model layer (dsh-context,
 * Apache-2.0) so the ported panels keep their exact markup, while the data
 * itself comes from this plugin's own `tasks.fleet` RPC.
 */
import type { FleetCategoryKey, TasksFleetResult } from '../../protocol.ts';
/** One bucket of the context-composition bar. */
export interface PartsPart {
    key: string;
    color: string;
    value: number;
    label?: string;
}
/** Context occupancy of one agent (the number + bar + percentage triple). */
export interface Headline {
    tokens: number;
    window?: number;
    pct: number | null;
    parts: PartsPart[];
}
/** Avatar hue of the lead agent. */
export declare const LEAD_HUE = "var(--dsw-alias-state-business-primary, rgb(65, 118, 230))";
/** Stable per-family hue (golden-angle spread, same formula as the reference). */
export declare function familyHue(index: number): string;
/** `model (effort)` label. */
export declare function modelLabelOf(model: string | undefined, effort: string | undefined): string | undefined;
/** Who a comms participant is. */
export type CommsRole = 'lead' | 'teammate' | 'subagent' | 'agent' | 'other';
/** One comms participant (an avatar + a name + a hue). */
export interface CommsAgent {
    id: string;
    name: string;
    role: CommsRole;
    self: boolean;
    hue: string;
    initials?: string;
    description?: string;
}
/** The event panel's single-select kind filter. */
export type CommsKindFilter = 'all' | 'message' | 'report' | 'delegation';
/** How a settled subagent report ended. */
export type SettledVariant = 'finished' | 'finishedFinal' | 'stopped' | 'outOfRoom' | 'declined' | 'failed';
/** One message row merged from every session of the family. */
export interface CommsRow {
    key: string;
    to: string;
    seq: number;
    time: number;
    kind: 'relay' | 'mailbox' | 'settled';
    from?: string;
    fromName?: string;
    text: string;
    clipped?: boolean;
    summary?: string;
    report?: string;
    structured?: string;
    diagnostic?: string;
}
/** One delegation row merged from every session of the family. */
export interface FleetDelegationRow {
    key: string;
    from: string;
    to: string;
    seq: number;
    time: number;
    mode: 'one-shot' | 'continuable' | 'external' | 'unknown';
    label?: string;
}
/** What the graph and the lane labels render for one agent. */
export interface AgentNode {
    id: string;
    label: string;
    parentId?: string;
    depth: number;
    family: number;
    isCurrent: boolean;
    running: boolean;
    completed: boolean;
    subagent: boolean;
    updatedAt: number;
    model?: string;
    reasoningEffort?: string;
    /** Billed tokens across every bucket. */
    billed: number;
    cost?: number;
    currency?: 'cny' | 'usd';
    head: Headline;
    steps: number;
    durationMs?: number;
    description?: string;
}
/** The agent tree the graph lays out. */
export interface AgentForest {
    nodes: AgentNode[];
    edges: {
        from: string;
        to: string;
    }[];
    solo: boolean;
}
/** One team member (a continuable subagent bound to a name). */
export interface FleetTeamMember {
    id: string;
    name: string;
    role: 'lead' | 'teammate';
    phase: 'provisioning' | 'active' | 'failed';
    error?: string;
}
/** One shared task-board item. */
export interface FleetTeamTask {
    id: string;
    subject: string;
    description: string;
    status: 'pending' | 'in_progress' | 'completed';
    ownerId?: string;
    ownerName?: string;
    blockedBy: string[];
    writeScopes: string[];
    ready: boolean;
    warnings: string[];
}
/** The shared task board of one family. */
export interface FleetTeam {
    members: FleetTeamMember[];
    tasks: FleetTeamTask[];
    failure?: string;
}
/** One row of the collaboration work list (task board item or agent state). */
export type PulseWorkAgentState = 'running' | 'latest_complete' | 'idle';
export interface PulseWorkItem {
    key: string;
    id: string;
    kind: 'team' | 'agent';
    subject: string;
    status: 'pending' | 'in_progress' | 'completed' | 'idle' | 'latest_complete';
    ownerId?: string;
    ownerName?: string;
    ownerState?: PulseWorkAgentState;
    ownerModel?: string;
    description?: string;
    blockedBy: string[];
    writeScopes: string[];
    warnings: string[];
    ready: boolean;
}
/** Work items grouped under one owner heading. */
export interface PulseWorkGroup {
    key: string;
    ownerId?: string;
    ownerName?: string;
    items: PulseWorkItem[];
}
/** Which filter tab a work item belongs to. */
export type PulseWorkPhase = 'pending' | 'in_progress' | 'completed';
/** One timeline/event point: a message or a delegation. */
export interface PulseTimelineItem {
    kind: 'message' | 'delegation';
    key: string;
    time: number;
    from: string;
    to: string;
    row?: CommsRow;
    delegation?: FleetDelegationRow;
}
/** Lane geometry of the timeline waterfall. */
export interface PulseLaneInput {
    id: string;
    active: boolean;
}
/** A rendered lane→point arrow. */
export interface PulseLaneLink {
    from: string;
    to: string;
}
/** Everything the fleet panels need, built once per host snapshot. */
export interface FleetModel {
    snapshot: TasksFleetResult;
    forest: AgentForest;
    team: FleetTeam | null;
    agents: Map<string, CommsAgent>;
    nodes: Map<string, AgentNode>;
    messages: CommsRow[];
    delegations: FleetDelegationRow[];
    titles: Map<string, string>;
    attested: Map<string, string>;
    leadId?: string;
    totals: {
        agents: number;
        running: number;
        tasks: number;
        messages: number;
    };
    warnings: string[];
}
/** Re-exported so panels can name the wire type without a second import. */
export type { FleetCategoryKey, TasksFleetResult };
