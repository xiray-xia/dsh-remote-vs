import type { Context } from '@deepseek-ai/cordis';
import type { WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver';
import { type RemoteTimeouts } from './protocol.ts';
import type { RemoteStore } from './store.ts';
import type { RemotePool } from './pool.ts';
import type { RemoteWorlds } from './p2/worlds.ts';
import { TerminalSessionRegistry } from './terminal.ts';
import { ForwardManager } from './forward.ts';
import type { SessionChanges } from './changes/recorder.ts';
import { RemoteViewSettingsStore } from './view-settings.ts';
/**
 * Wrap one archive command in a remote-side deadline.
 *
 * The command is a single `tar` invocation with already-quoted operands
 * (`archive.ts` builders), so prefixing is syntactically safe and makes tar the
 * direct child of `timeout` — TERM (then KILL after 3 s) reaches tar itself, no
 * process-group id is needed (2026-10 audit, A16-1). Hosts without GNU `timeout`
 * (BSD/macOS) fall back to today's behaviour instead of failing the download.
 */
export declare function archiveCommandWithDeadline(command: string): string;
/**
 * Error for a failed archive stream.
 *
 * GNU `timeout` reports 124 when TERM sufficed and 137 when KILL was needed;
 * both mean "the remote budget ran out", which is more actionable than
 * `tar failed (124): no stderr`.
 */
export declare function archiveFailureMessage(exitCode: number | null | undefined, stderr: string): Error;
/**
 * The message for a finished compress/extract run, or undefined on success.
 *
 * These runs go through `pool.exec`, which enforces the budget ITSELF: on a
 * timeout it closes the channel and reports `timedOut: true` with a null exit
 * code. Feeding that into {@link archiveFailureMessage} would print
 * `tar failed (signal)` — the one reading that is both wrong and unactionable,
 * since the user's real problem is that the operation did not finish in time
 * (2026-12-02 review, SHOULD).
 */
export declare function archiveRunFailure(result: {
    success: boolean;
    exitCode: number | null;
    timedOut: boolean;
    stderr: string;
    error?: string;
}): string | undefined;
/**
 * The typed form of {@link archiveRunFailure}, for the wire.
 *
 * The string mapper cannot carry the one distinction the client is built
 * on: a budget that ran out (`timedOut`, or GNU `timeout`'s 124/137) must
 * answer `code: 'deadline'` so the browser keeps the chip green and the
 * editor editable, while every other tar failure stays a plain failure
 * (S-06). Routing through the string mapper first keeps the two forms'
 * wording in ONE place; the timeout shapes are exactly the ones that
 * mapper already renders as `archive timed out ...`.
 */
export declare function archiveRunError(result: {
    success: boolean;
    exitCode: number | null;
    timedOut: boolean;
    stderr: string;
    error?: string;
}): Error | undefined;
export interface RemoteRoutesDeps {
    store: RemoteStore;
    pool: RemotePool;
    worlds: RemoteWorlds;
    /** Host context (soft reads only: loader/settings for the routing route). */
    ctx: Context;
    /**
     * Effective timeouts, read per request so a `volatile()` config edit applies
     * live. Absent in tests and older wiring: the shared defaults then stand.
     */
    timeouts?: () => RemoteTimeouts;
    /** Session change ledger, when the host half mounted one. */
    changes?: SessionChanges;
    /**
     * Live local port forwards. Absent only in route-only probes (the gates build
     * `makeRoutes` with the minimum they need): the port routes then answer 503
     * instead of pretending the feature exists.
     */
    forwards?: ForwardManager;
    /**
     * Client view preferences. Absent in route-only probes, which then get a
     * store on the real path — its first touch is a read, so constructing one
     * costs nothing until a request actually asks.
     */
    viewSettings?: RemoteViewSettingsStore;
    /**
     * Session-domain workbench services (the「Agent 看板」/「事件检查」/「后台任务」
     * page). Both are HOST-side facades: they read the agent family and the
     * background jobs of the viewed session and never touch a remote host.
     *
     * Optional so a route-only probe (the gates build `makeRoutes` with the
     * minimum they need, and a profile may disable the page) answers 503
     * `unavailable` instead of pretending the feature exists.
     */
    workbench?: {
        fleet?: {
            fleet(sessionId: string | undefined): Promise<unknown>;
            message(sessionId: string | undefined, key: string): Promise<unknown>;
        };
        jobs?: {
            list(sessionId?: string): Promise<unknown>;
            output(sessionId: string | undefined, id: string): Promise<unknown>;
            kill(sessionId: string | undefined, id: string): Promise<unknown>;
        };
    };
}
export declare function makeRoutes(deps: RemoteRoutesDeps): {
    routes: WebRoute[];
    upgrade: WebUpgradeRoute;
    terminalSessions: TerminalSessionRegistry;
    /** Close the terminal upgrade server (plugin unload); idempotent. */
    close: () => void;
};
