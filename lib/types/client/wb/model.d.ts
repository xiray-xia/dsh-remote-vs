/**
 * Snapshot → view model.
 *
 * `tasks.fleet` returns plain rows; every panel wants the same derived
 * vocabulary (an agent tree with per-node headline figures, comms participants
 * with stable avatar hues, a team task board). Building it here once per poll
 * keeps each panel dumb and keeps the derivations in one reviewable place.
 */
import type { TasksFleetResult } from '../../protocol.ts';
import { type AgentForest, type AgentNode, type CommsAgent, type CommsRow, type FleetCategoryKey, type FleetModel, type FleetSnapshot, type FleetTeam, type Headline, type PartsPart } from './types.ts';
import { fromPartyOf } from './format.ts';
/** Composition buckets in bar order, with the reference's colour palette. */
export declare const PARTS_ORDER: readonly {
    key: FleetCategoryKey;
    color: string;
}[];
/** Colour of one composition bucket. */
export declare function partColorOf(key: string): string;
/** Composition parts of one agent, in bar order. */
export declare function partsOf(snapshot: TasksFleetResult, id: string): PartsPart[];
/** Headline triple of one agent. */
export declare function headOf(snapshot: TasksFleetResult, id: string): Headline;
/** The agent tree the graph lays out. */
export declare function forestOf(snapshot: TasksFleetResult): AgentForest;
/** The task board of the family, or null when the session has none. */
export declare function teamOf(snapshot: TasksFleetResult): FleetTeam | null;
/** Comms participants of the family (names, roles, hues, initials). */
export declare function commsAgentsOf(snapshot: TasksFleetResult): Map<string, CommsAgent>;
/** Names attested by message envelopes (`from` id → the name it used). */
export declare function attestedNamesOf(messages: readonly CommsRow[]): Map<string, string>;
/** Build the whole view model from one host snapshot. */
export declare function fleetModelOf(snapshot: FleetSnapshot): FleetModel;
/** Resolve a participant, with a readable fallback for unknown parties. */
export declare function agentResolverOf(model: FleetModel, t: (key: string) => string): (party: string) => CommsAgent;
/** Display label of one node (model + effort if known, else the description). */
export declare function nodeSubtitleOf(node: AgentNode | undefined): string | undefined;
/** Party id of one message's sender (`@name:` when only a name is known). */
export { fromPartyOf };
