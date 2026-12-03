import { type TasksFleetResult, type TasksListResult, type TasksOutputResult, type WorkbenchMethod } from '../../protocol.ts';
/** Family/job snapshot refresh cadence while the page is visible. */
export declare const WORKBENCH_POLL_MS = 3000;
/** Expanded running job output refresh cadence. */
export declare const WORKBENCH_OUTPUT_POLL_MS = 2000;
/** Duration clock tick (running rows keep counting between polls). */
export declare const WORKBENCH_CLOCK_MS = 1000;
/** The page's three blocks, in display order. */
export type WorkbenchSection = 'board' | 'events' | 'jobs';
/** A workbench call that the host answered with `ok: false`. */
export declare class WorkbenchError extends Error {
    readonly status: number;
    /** Stable host code (`not-found`, `unavailable`, `bad-request`), when sent. */
    readonly code: string | undefined;
    constructor(status: number, message: string, code?: string);
}
/**
 * Call one workbench method.
 *
 * The route answers `{ok: true, result}` on success and its own error envelope
 * otherwise, so a failure is raised with the host's status AND code: the event
 * inspector needs to tell "this row aged out of the log window" (`not-found`,
 * keep the excerpt) apart from "the host is broken" (show the failure), and
 * `unavailable` (the page is not composed in this deployment) apart from both.
 */
export declare function callWorkbench<T>(method: WorkbenchMethod, sessionId: string | undefined, params?: Record<string, unknown>): Promise<T>;
/** Readable message from an unknown thrown value. */
export declare function workbenchMessageOf(caught: unknown): string;
/** State one workbench poll owns. */
export interface WorkbenchPoll {
    /** Newest family snapshot (undefined until the first answer). */
    fleet: TasksFleetResult | undefined;
    /** Newest job list (undefined until the first answer). */
    jobs: TasksListResult | undefined;
    /** Last failure of the poll itself, cleared by the next success. */
    error: string | undefined;
    /** True while a MANUAL refresh is in flight (the scheduled ones stay silent). */
    refreshing: boolean;
    /** Newest host clock of the family snapshot. */
    generatedAt: number | undefined;
    /** Manual refresh. */
    refresh: () => void;
}
/**
 * Poll the session family and the job list together.
 *
 * The two reads are independent (one can fail while the other succeeds), so
 * each failure is kept apart and one broken half does not blank the other.
 *
 * @param sessionId - the on-screen session (undefined before the shell mounts one).
 * @param active - true while the page is actually on screen and the tab visible.
 * @returns the newest answers, their error and a manual refresh.
 */
export declare function useWorkbenchPoll(sessionId: string | undefined, active: boolean): WorkbenchPoll;
/** Outcome of one full-body read, so the caller can say WHY it is not there. */
export type FullMessageRead = {
    ok: true;
    text: string;
    truncated: boolean;
}
/**
 * `not-found`: the row aged out of the host's log window (a normal ending).
 * `unavailable`: this host/profile does not serve the read at all.
 * `failed`: anything else.
 */
 | {
    ok: false;
    reason: 'not-found' | 'unavailable' | 'failed';
};
/**
 * Read one excerpted message's full body.
 *
 * The snapshot ships a capped excerpt per cross-agent message, so the event
 * inspector asks for the one body the user opened.
 *
 * The outcome is a TAG, not `undefined`: the inspector shows 「正在读取全文…」
 * while the read is out, so a bare `undefined` left that note on screen forever
 * and made its own failure copy unreachable. The reason also lets a row that
 * merely aged out say so, instead of reading as a broken host.
 */
export declare function readFullMessage(sessionId: string | undefined, key: string): Promise<FullMessageRead>;
/** Bounded output tail of one job (non-consuming; the model cursor is untouched). */
export declare function readJobOutput(sessionId: string | undefined, id: string): Promise<TasksOutputResult>;
/** Terminate one background job. Returns the host's honest outcome. */
export declare function killJob(sessionId: string | undefined, id: string): Promise<'requested' | 'already-finished'>;
