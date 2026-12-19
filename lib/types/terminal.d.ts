import type { WebSocket } from 'ws';
import type { RemotePool } from './pool.ts';
/** Construction options (the terminal gate drives the registry directly). */
export interface TerminalRegistryOptions {
    /**
     * Output coalescing window in ms; `0` sends every chunk as its own frame.
     *
     * The existing checks use `0` so their assertions stay synchronous; one
     * dedicated check drives a non-zero window to pin the coalescing itself.
     */
    coalesceMs?: number;
}
/**
 * The largest client frame accepted, in bytes.
 *
 * The only frame with a payload is `in` — keystrokes, and pastes, which the
 * client chunks to stay under this. The upgrade server (`routes.ts`) passes
 * this value as ws's `maxPayload`, so an oversized frame is refused before it
 * is buffered at all; the check in `hookSocket` is the second layer, and it is
 * what keeps such a frame from becoming a string plus an object graph in the
 * process that also runs the agent.
 */
export declare const TERMINAL_MAX_FRAME_BYTES: number;
/**
 * The reset a TRUNCATED pre-ready flush must append — or '' when none is due.
 *
 * The dial-window buffer is sticky-truncated at its bound: if the cut lands
 * inside a bracketed paste (its `ESC[201~` frame was dropped), flushing the
 * prefix alone would leave the shell in paste mode, swallowing every later
 * keystroke as paste text. Appending the end marker closes the block the
 * shell actually received. A paste the buffer already closed (more starts
 * than ends is false) gets no spurious marker.
 */
export declare function unterminatedBracketedPasteReset(text: string): string;
export declare class TerminalSessionRegistry {
    private readonly pool;
    private readonly options;
    private readonly sessions;
    constructor(pool: RemotePool, options?: TerminalRegistryOptions);
    /** The window this registry coalesces within (`0` = every chunk is a frame). */
    private get coalesceMs();
    /** Open a shell and attach the first socket. */
    open(ws: WebSocket, alias: string, cols: number, rows: number): Promise<string>;
    /**
     * Attach another socket to a live session; false when unknown/dead.
     *
     * The size in the URL is deliberately NOT applied here. It is the same
     * fixed 80x24 the view uses to open a shell, and re-applying it on every
     * reattach — which is what a page reload does — SHRANK a running shell:
     * SIGWINCH, and a full-screen program re-laying itself out at 80 columns,
     * until that tab became visible and refit. The session already has a size.
     * The socket sends a real `resize` frame as soon as it can measure itself
     * (`XTerm.pushSize`), which is the only place that knows how wide it is.
     *
     * The parameters stay because the upgrade handler owns the URL and passes
     * them on both paths; they matter to `open` (the PTY's initial size) only.
     */
    attach(ws: WebSocket, id: string, _cols: number, _rows: number): boolean;
    /** Close one session (kills the remote shell). */
    close(id: string): boolean;
    /** Close every session (plugin unload). */
    dispose(): void;
    list(): {
        id: string;
        alias: string;
        alive: boolean;
    }[];
    private hookSocket;
    /** Keep the shell for a while (reload can reattach), then close it for good. */
    private armReap;
    private cancelReap;
    /**
     * Queue one output chunk and schedule the coalesced frame.
     *
     * `coalesceMs === 0` broadcasts immediately (the checks rely on that
     * synchrony). A chunk that arrives after an idle gap is also sent at once —
     * that is the interactive echo path (a keystroke must not wait for the
     * window) — while a stream that keeps producing coalesces.
     */
    private queueOut;
    /** Send the buffered output as ONE `out` frame (no-op when empty). */
    private flushOut;
    private setPaused;
    private send;
    private broadcast;
    /**
     * Send one already-stringified `out` frame to ONE socket with accounting.
     *
     * Shared by `broadcast` and by the replay on `attach`; the byte count must be
     * counted once per socket so the session's brake reflects every socket's
     * backlog (see `Session.pending`).
     */
    private sendOutTo;
}
