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
import type { Context } from '@deepseek-ai/cordis';
import type { TasksFleetResult, TasksMessageResult } from '../protocol.ts';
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
    messageTotal?: number;
    /** Team tasks BEFORE the `MAX_TASKS` slice. */
    taskTotal?: number;
}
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
export declare class FleetService {
    private readonly ctx;
    private readonly folds;
    /** Detached sessions' observed facts, keyed by session id (never by role). */
    private readonly coldFacts;
    /** Detached members whose read is in flight (dedupes concurrent polls). */
    private readonly coldInflight;
    /** Detached members whose read failed, with the retry backoff window. */
    private readonly coldFailures;
    /**
     * Warnings produced by BACKGROUND cold reads, waiting for the next snapshot.
     *
     * A cold read finishes after the request that started it answered, so it
     * cannot report into that request's `warnings` (already serialized). Stashing
     * them here and draining on the next assemble() reports each failure exactly
     * once, in a snapshot a client actually receives.
     */
    private readonly coldWarnings;
    /** Descendant-catalog reads, every root recent enough to matter. */
    private readonly catalogCache;
    private readonly snapshots;
    private readonly inflight;
    /**
     * Per-session seq → event KIND table, for pricing the context-composition bar.
     *
     * Cached separately from {@link folds} because it answers a different question
     * (which event owns a surface node's seq) and is keyed by the log length, so it
     * can never serve a stale table: a grown log rebuilds it.
     */
    private readonly seqKinds;
    private readonly disposers;
    private disposed;
    /**
     * @param ctx - host plugin context.
     */
    constructor(ctx: Context);
    /** Drop every cache/subscription on plugin unload. */
    dispose(): void;
    /** The whole family of one session, ready for the formation view. */
    fleet(sessionId: string | undefined): Promise<FleetSnapshot>;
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
    message(sessionId: string | undefined, key: string): Promise<TasksMessageResult | undefined>;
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
    private eventsOf;
    /** Assemble one snapshot (no cache reads; the caller owns them). */
    private assemble;
    /** Keep the snapshot cache bounded (one entry per recently viewed session). */
    private boundSnapshots;
    /** Discover the session family: the root plus its whole subagent catalog. */
    private familyOf;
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
    private readMember;
    /** Kick one detached member's read (deduplicated) and cache its result. */
    private startColdRead;
    /** Hold one background read's warnings until a snapshot can report them. */
    private stashColdWarnings;
    /**
     * Move every stashed background warning into this snapshot's list.
     *
     * Draining (not reading) is what makes it appear exactly once: a background
     * read reports one failure, and repeating it on every 3 s poll would turn one
     * unreadable child into permanent noise.
     */
    private drainColdWarnings;
    /** Read a live family member. */
    private readLive;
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
    private readCold;
    /**
     * Turn one detached member's cached facts into its row.
     *
     * The identity fields (`depth`, `parentId`, `isRoot`, `role`, `completed`) come
     * from the member — never from the cached facts — so the same session can be
     * the fleet root on its own conversation and a child member of the lead's.
     */
    private coldRead;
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
    private foldFor;
    /** Extend a cached fold with one committed event (`session/event`). */
    private rememberEvent;
    /**
     * Price one live session's surface into the seven composition buckets.
     *
     * `contextBreakdown` owns the system/tools figures; the five message buckets
     * come from the token-meter surface, classified by the event each surface node
     * refers to. When the meter is unavailable the message total falls back to the
     * breakdown projection unchanged.
     */
    private partsOf;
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
    private eventAt;
    /**
     * Composition of a detached session when the reference fold is unavailable.
     *
     * Without `contextTimeline` a prepared session can still report DSH's own
     * `contextBreakdown`, which covers system and tool-definition tokens; the
     * message buckets cannot be priced without the surface, so they stay empty and
     * the bar shows the two prompt-side segments only.
     */
    private partsOfFromBreakdown;
    /** Narrowed live `Session` face for one id. */
    private liveSession;
    /** True when DSH reports a live turn for this session. */
    private agentRunning;
    /** Durable catalog of one session's whole subagent family. */
    private catalogDescendants;
    /**
     * Store one catalog answer (rows or a cached failure), keeping the map bounded.
     *
     * Delete-then-set so re-reading a family moves it to the end: the cache is a
     * plain FIFO, and without the delete a re-read root stays in its original slot
     * and gets evicted while stale entries survive.
     */
    private rememberCatalog;
}
