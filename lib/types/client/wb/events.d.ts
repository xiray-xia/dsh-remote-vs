/**
 * 「事件检查」panel of the fleet view: the cross-agent event stream plus its
 * detail inspector.
 *
 * A faithful port of the reference implementation (dsh-context, Apache-2.0):
 * `components/pulseEvents.tsx` (kind filter, search, stream + inspector layout),
 * `components/commsEvent.tsx` (one event row and the inspector body) and the
 * reference's resolver helpers. The reference's rich-text kit, detail fetcher and
 * row windowing are replaced by plain text and full rendering; icons are local
 * inline SVGs because this plugin's client bundle may not import UI primitives.
 */
import { type CSSProperties, type ReactElement, type ReactNode } from 'react';
import type { CommsAgent, CommsKindFilter, CommsRow, FleetDelegationRow, FleetModel, PulseTimelineItem, SettledVariant } from './types.ts';
/** Translate function handed to the fleet panels. */
type TFn = (key: string) => string;
/** Colour tone of a settled report (`lc-comms-tone-*`). */
type SettledTone = 'done' | 'warning' | 'error' | 'idle';
/** Colour tone of a settled variant. */
export declare function settledToneOf(variant: SettledVariant | null): SettledTone;
/** Role label of one participant. */
export declare function roleLabelOf(agent: CommsAgent, t: TFn): string;
/** Role label of one participant, blank when it would repeat its name. */
export declare function roleTextOf(agent: CommsAgent, t: TFn): string;
/** From/to hue pair of one channel (the `--lc-ch-a`/`--lc-ch-b` custom props). */
export declare function channelStyle(a: string, b: string): CSSProperties;
/** One participant avatar (initials on an agent-hued disc). */
export declare function AgentAvatar(props: {
    agent: CommsAgent;
    size?: 'sm' | 'md' | 'lg';
    t: TFn;
}): ReactElement;
/**
 * Stand-in participant for a party the model has no agent for.
 *
 * Named parties (`@name:`) and attested/titled sessions keep their name; the
 * rest fall back to the unknown-agent copy with a short session id.
 */
export declare function fallbackAgentOf(party: string, titles: ReadonlyMap<string, string>, attested: ReadonlyMap<string, string>, t: TFn): CommsAgent;
/** Participant resolver of one family (`model.agents` first, then a fallback). */
export declare function agentResolverOf(agents: ReadonlyMap<string, CommsAgent>, titles: ReadonlyMap<string, string>, attested: ReadonlyMap<string, string>, t: TFn): (party: string) => CommsAgent;
/** Merge message rows and delegation facts into one newest-first event list. */
export declare function pulseEventItemsOf(rows: readonly CommsRow[], delegations: readonly FleetDelegationRow[]): PulseTimelineItem[];
/** Kind-filter bucket of one event. */
export declare function pulseEventGroupOf(item: PulseTimelineItem): Exclude<CommsKindFilter, 'all'>;
/** Searchable texts of one event (its labels, not the resolved agent names). */
export declare function pulseEventMatchesOf(item: PulseTimelineItem): readonly (string | undefined)[];
/** One message row of the event stream. */
export interface CommsEventProps {
    row: CommsRow;
    agentOf: (party: string) => CommsAgent;
    open: boolean;
    onToggle: () => void;
    children?: ReactNode;
    t: TFn;
}
/** One message row of the event stream. */
export declare function CommsEvent(props: CommsEventProps): ReactElement;
/** One delegation row of the event stream. */
export interface DelegationEventProps {
    delegation: FleetDelegationRow;
    agentOf: (party: string) => CommsAgent;
    preview: string;
    open: boolean;
    onToggle: () => void;
    children?: ReactNode;
    t: TFn;
}
/** One delegation row of the event stream. */
export declare function DelegationEvent(props: DelegationEventProps): ReactElement;
/** Inspector body of one message row. */
export interface CommsEventDetailProps {
    row: CommsRow;
    agentOf: (party: string) => CommsAgent;
    pinnedId: string | null;
    onSelect: (id: string | null) => void;
    onOpen: (id: string) => void;
    onClose: () => void;
    t: TFn;
    /** Fetch the full body of this row (see {@link FleetEventsProps.readFullMessage}). */
    readFullMessage?: ((key: string) => Promise<{
        text: string;
        truncated: boolean;
    } | undefined>) | undefined;
}
/** Inspector body of one message row: participants, outcome, body and extras. */
export declare function CommsEventDetail(props: CommsEventDetailProps): ReactElement;
/** Inspector body of one delegation row. */
export interface PulseDelegationDetailProps {
    delegation: FleetDelegationRow;
    agentOf: (party: string) => CommsAgent;
    pinnedId: string | null;
    onSelect: (id: string | null) => void;
    onOpen: (id: string) => void;
    onClose: () => void;
    t: TFn;
}
/** Inspector body of one delegation row: route, duty, mode and actions. */
export declare function PulseDelegationDetail(props: PulseDelegationDetailProps): ReactElement;
/** The active agent filter, shown in the toolbar as a clearable pill. */
export declare function PulseSelectionPill(props: {
    agent: CommsAgent;
    onClear: () => void;
    t: TFn;
}): ReactElement;
/** Props of the 「事件检查」panel. */
export interface FleetEventsProps {
    model: FleetModel;
    t: (key: string) => string;
    selectedKey: string | null;
    onSelectEvent: (key: string | null) => void;
    selectedAgentId: string | null;
    onSelectAgent: (id: string | null) => void;
    onOpenSession: (id: string) => void;
    now: number;
    /**
     * Read the FULL body behind one excerpted row.
     *
     * The snapshot deliberately carries only {@link FLEET_MESSAGE_TEXT_MAX} chars
     * per message (a whole family's traffic is ~215 KB in the worst measured case
     * and must not ride along with the 3 s poll), so the inspector asks for the
     * one body the user opened. Absent = the panel keeps showing the excerpt.
     */
    readFullMessage?: (key: string) => Promise<{
        text: string;
        truncated: boolean;
    } | undefined>;
}
/**
 * 「事件检查」panel: the cross-agent event stream on the left, its detail on the right.
 *
 * Filtering runs in two stages exactly like the reference: the agent filter scopes
 * the event list (and the tab counters), then the kind filter and the search box
 * narrow what the stream shows. The first visible event is inspected when nothing
 * is selected yet.
 */
export declare function FleetEvents(props: FleetEventsProps): ReactElement;
export {};
