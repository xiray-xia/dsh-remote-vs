/**
 * Remote PTC worker process over the helper's `process.*` API and authenticated
 * control streams.
 *
 * The Node PTC runtime calls `subprocess.spawn` synchronously and expects a
 * duplex `control` immediately; helper `process.prepare/start` is asynchronous
 * and needs at least two round trips plus three authenticated stream channels.
 * This module returns a real handle synchronously (buffered control/stdio) and
 * fills it from the helper in the background. Every failure destroys the local
 * streams and rejects `done`, so the runtime reports `worker-exit` instead of
 * hanging on a dead control channel.
 */
import { Duplex, PassThrough } from 'node:stream';
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
import type { RemoteWorlds, WorldRoute } from './worlds.ts';
/** Launch marker substituted with the per-host helper executable at spawn. */
export declare const PTC_WORKER_PLACEHOLDER = "dsh-remote-vs-ptc-worker";
/**
 * One remote PTC worker process.
 *
 * Implements the subset of {@link SubprocessHandle} the Node PTC runtime uses,
 * plus `waitForExit` for the service contract. stdout/stderr are PassThrough
 * buffers so the runtime can attach listeners before the helper has even
 * prepared the process.
 */
export declare class PtcRemoteProcess implements SubprocessHandle {
    private readonly worlds;
    private readonly alias;
    private readonly route;
    private readonly spec;
    readonly stdin: undefined;
    readonly stdout: PassThrough;
    readonly stderr: PassThrough;
    private readonly controlDuplex;
    readonly control: Duplex;
    readonly collected: {};
    readonly done: Promise<SubprocessOutcome>;
    private readonly outcome;
    private readonly setupAbort;
    /** Authenticated remote streams opened for this worker (failed-run cleanup). */
    private readonly remoteStreams;
    /**
     * Resolves true once `process.start` succeeded, or false when startup
     * failed/settled before a process existed. Never rejects: `waitForExit`
     * observes an empty managed range for a worker that never started, rather
     * than propagating the startup error into the runtime's cleanup path.
     */
    private readonly startState;
    /** Cancels waits in flight when `terminate()` fires (S-32); see waitForExit. */
    private readonly exitWaitCancels;
    private readonly waitForExitTimeoutMs;
    private conn;
    private processId;
    private hasStarted;
    private terminated;
    private settled;
    constructor(worlds: RemoteWorlds, alias: string, route: Extract<WorldRoute, {
        kind: 'remote';
    }>, spec: SubprocessSpawnSpec, opts?: {
        waitForExitTimeoutMs?: number;
    });
    terminate(): void;
    waitForExit(signal?: AbortSignal): Promise<boolean>;
    /**
     * Wait for startup to either produce a process or settle empty, respecting
     * the caller's observation bound. Returns undefined when the signal aborted
     * first.
     */
    private waitForStart;
    private fail;
    private resolve;
    private run;
}
/** Start one PTC worker handle for a remote route; the helper link is dialed lazily. */
export declare function spawnPtcProcess(worlds: RemoteWorlds, alias: string, route: Extract<WorldRoute, {
    kind: 'remote';
}>, spec: SubprocessSpawnSpec, opts?: {
    waitForExitTimeoutMs?: number;
}): PtcRemoteProcess;
