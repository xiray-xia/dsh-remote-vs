/**
 * Task-manager data for the sidebar: the background jobs DSH itself owns.
 *
 * DATA SOURCES (dsh 0.2.2-rc.5, verified against the shipped sources):
 *
 * - `ctx.jobs` (`@deepseek-ai/dsh-jobs` `JobRegistry`):
 *     `list(caller?: SessionId): JobView[]`          caller-owned + unowned
 *     `readAt(id, from, caller?): JobOutputRead`     NON-consuming ring read
 *     `kill(id, caller?, reason?): 'requested' | 'already-finished'`
 *   `JobView`: id, kind, label, owner?, status
 *   ('running' | 'stopping' | 'completed' | 'killed' | 'failed'), progress?,
 *   detail?, startedAt, finishedAt?, output { total, earliest, spillPaths? }.
 *   This file NEVER calls `read()`: that one consumes the model's cursor.
 *
 * - `ctx.sessions` (`SessionStore.list(): Session[]`); `Session.header.id` — the
 *   live session ids a `list()` union walks (the registry alone only sees
 *   unowned jobs).
 *
 * EVERY service read here is SOFT: `ctx.get(name)` returns `unknown`, the value
 * is narrowed structurally, and a partial composition degrades to an empty
 * answer instead of failing the RPC. This code cannot be exercised outside a
 * live DSH host, so nothing is trusted on types alone.
 *
 * The delegated-subagent topology is NOT read here: the fleet view owns the
 * session family (with its own catalog, projections and event fold), and the
 * old subagent tab was removed on 2026-11-20.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { TasksListResult, TasksOutputResult } from '../protocol.ts';
/**
 * Task-manager facade (host singleton, created once per plugin mount).
 *
 * Header-only rows on purpose: reading one tail per row on every poll was pure
 * waste while no view rendered a per-row preview (removed 2026-11-04). Full
 * output stays on demand through {@link output}.
 */
export declare class TaskService {
    private readonly ctx;
    constructor(ctx: Context);
    /** Drop caches on plugin unload (the registry itself owns no state here). */
    dispose(): void;
    /** Current background jobs visible to a session (or every live session). */
    list(sessionId?: string): Promise<TasksListResult>;
    /** Bounded output tail of one job (non-consuming; the model cursor is untouched). */
    output(sessionId: string | undefined, id: string): Promise<TasksOutputResult>;
    /**
     * Terminate one background job (the registry owns the actual cancellation).
     *
     * Idempotent: the registry answers `already-finished` for a job that settled
     * first, which is a normal outcome here — the caller asked for the end state
     * and the end state already holds.
     */
    kill(sessionId: string | undefined, id: string): Promise<'requested' | 'already-finished'>;
    /**
     * Background jobs visible to a session (or every live session when unscoped).
     *
     * The row cap is applied AFTER sorting — capping first could drop a running job
     * sitting behind hundreds of settled registry records.
     */
    private listJobs;
    /**
     * Read the output ring at an absolute offset.
     *
     * `readAt` fences owned jobs by caller; an unowned job has no owner to fence,
     * so a session caller is legal there — but a stricter implementation may still
     * refuse a caller it cannot match. Retry without one for unowned jobs only.
     */
    private readOutput;
    /** `JobRegistry.list` with the caller fence translated into "no rows". */
    private safeListJobs;
    /** Resolve a job the given session can see, or fail with a stable code. */
    private visibleJob;
    /** Live session ids (empty when the session store is not mounted). */
    private liveSessions;
}
