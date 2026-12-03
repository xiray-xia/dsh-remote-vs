/**
 * Agent network card of the fleet panel (「Agent 网络」).
 *
 * Ported from the reference implementation (dsh-context, Apache-2.0:
 * `src/client/components/agentGraph.tsx`, the layout half of
 * `src/client/agentTree.ts`, plus `commsAgent.tsx` and `agentInspector.tsx`) so
 * the top-down layered agent tree, the context-composition bars, the
 * chips/legend header and the inspector strip keep their exact markup and
 * `lc-*` class names. Only the data access is adapted to this plugin's
 * `FleetModel`: the reference's UI-kit icons, its fleet data hook and its
 * animated Tailwind utilities are replaced by local equivalents, and node
 * selection is owned by the caller.
 */
import { type ReactElement } from 'react';
import { type AgentForest, type FleetModel } from './types.ts';
/** Height of one agent card in the normal layout, in px. */
export declare const AGENT_CARD_H = 116;
/** Height of one agent card in the compact layout, in px. */
export declare const AGENT_CARD_COMPACT_H = 92;
interface AgentPoint {
    id: string;
    x: number;
    y: number;
    depth: number;
}
interface AgentLink {
    to: string;
    running: boolean;
    color: string;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
}
interface AgentLayout {
    width: number;
    height: number;
    cardW: number;
    points: AgentPoint[];
    links: AgentLink[];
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
export declare function layoutAgents(forest: AgentForest, stageWidth?: number, compact?: boolean): AgentLayout;
/** Props of the fleet agent-network card. */
export interface FleetGraphProps {
    model: FleetModel;
    t: (key: string) => string;
    selectedAgentId: string | null;
    onSelectAgent: (id: string | null) => void;
    onOpenSession: (id: string) => void;
    now: number;
}
/**
 * Render the agent network card of the fleet panel.
 * @param props - fleet snapshot model, copy table, selection and navigation callbacks.
 * @returns the card element.
 */
export declare function FleetGraph(props: FleetGraphProps): ReactElement;
export {};
