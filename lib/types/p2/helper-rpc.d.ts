/**
 * Helper RPC over an ssh2 exec channel: the Windows-native transport for the
 * official helper wire protocol. Speaks stdio RPC (SshRpcPeer + official
 * schemas) to the deployed `dsh-ssh-helper` binary — no OpenSSH CLI, no POSIX
 * gates. One connection per host alias; heartbeats keep the helper lease alive.
 */
import { Client } from 'ssh2';
import { type TLSSocket } from 'node:tls';
import { type SshStreamEndpoint } from '@deepseek-ai/dsh-ssh/schemas';
import { z } from 'zod';
import type { RemoteHostEntry } from '../protocol.ts';
import type { RoutedDial } from '../pool.ts';
export interface RpcDialOpts {
    entry: RemoteHostEntry;
    /** Absolute remote path of the helper executable. */
    helperPath: string;
    /** Expected sha256 of the helper binary (verified at hello). */
    helperHash: string;
    /** Remote default workspace for the hello handshake. */
    workspace: string;
    leaseMs?: number;
    /**
     * The HOST's routed transport for this alias (proxy tunnel / jump-host channel),
     * optional so a caller without a pool still dials directly.
     *
     * Without it this transport is a BARE direct connection: a host reachable only
     * through a proxy or jump host would answer exec/SFTP (the pool honours the
     * route) and fail every file/Git fast path — the "some features work, some do
     * not" report. The pool supplies it via `openRoutedSocket`; the returned
     * `release` is called here (once) on failure, close, reconnect and dispose.
     */
    openSocket?: () => Promise<RoutedDial>;
    /**
     * ssh2 host-key verifier for this alias, owned by the pool
     * (`RemotePool.hostVerifierFor`): first-seen keys are recorded (and
     * persisted), a changed key is REFUSED. REQUIRED, not optional: without it
     * ssh2 accepts any host key, and this dial carries the stored
     * password/key — a caller that cannot supply the pool's verifier must say
     * so explicitly (its own verifier), never silently go unverified.
     */
    hostVerifier: (key: Buffer) => boolean;
    /**
     * The ssh2 client factory.
     *
     * A seam, not a preference — the same one `RemotePool.makeClient` has: the only
     * way a self-check can observe what this transport hands ssh2 (`{sock}` with no
     * `host`/`port` for a routed dial, the reverse for a direct one) without a real
     * server. Production never overrides it.
     */
    makeClient?: () => Client;
}
export interface RpcHello {
    protocol: number;
    kind: string;
    hash: string;
    platform: string;
    nodeVersion: string;
    /** Root the helper creates its per-process stream endpoints under. */
    root: string;
    /** Remote default workspace the helper resolved at hello. */
    workspace: string;
    /** Remote executable that runs the helper (and its embedded PTC worker). */
    executable: string;
    /** Present only when the client supplied a PTC bootstrap script. */
    bootstrapHash?: string;
}
/**
 * Close each resource, ignoring failures — and keeping going.
 *
 * Teardown runs while an error is already unwinding: one resource that throws on
 * close must not stop the NEXT one from being released (that skipped socket is
 * exactly the leak this exists to prevent). Exported so the gate can drive the
 * real behaviour with fake resources; there is no transport to stub locally.
 */
export declare function closeQuietly(resources: ReadonlyArray<{
    close?: () => void;
    end?: () => void;
}>): void;
export declare class RpcConnection {
    private readonly opts;
    private conn;
    private channel;
    private peer;
    private readyPromise;
    private heartbeat;
    private dead;
    private disposed;
    /** Verified hello facts; retained for PTC worker/stream consumers. */
    private helloInfo;
    /** Forwarded stream sockets (raw SSH channels and their TLS wrappers). */
    private readonly streams;
    /**
     * Aborted by `dispose()` only. Every wait of a live handshake races this, so
     * a dispose during a dial (SSH ready, exec or hello) settles at once instead
     * of waiting out a deadline; `teardownTransport()` then closes whatever
     * transport already exists (the dialing Client included).
     */
    private readonly disposeAbort;
    /**
     * Transport generation, bumped by every teardown.
     *
     * ssh2 does not close synchronously: `Channel.close()` is a PROTOCOL message
     * and `Client.end()`'s socket 'close' arrives later. Those late
     * 'close'/'error' events used to call `invalidate()` after `reconnect()` had
     * already cleared `dead`, marking the BRAND-NEW dial dead: `open()` then
     * released the fresh transport and the retry rejected with the OLD
     * transport's error (probe T6 measured exactly this — a close 5 ms late, a
     * new dial 20 ms). Every transport callback therefore captures the generation
     * it was created under and compares it before acting; a teardown invalidates
     * every callback of the transport it releases, without removing listeners
     * (ssh2 offers no per-callback unsubscribe that would survive a destroy).
     */
    private generation;
    /**
     * The helper's own error output, kept so its reason survives.
     *
     * Nothing read this stream before, so a helper that died on startup took its
     * explanation with it and the caller only ever saw "channel closed". Reading
     * it also removes a real hazard: an undrained stderr pipe blocks the child
     * once its buffer fills. The tail is bounded because a chatty helper must not
     * grow host memory.
     */
    private stderrTail;
    /**
     * Teardown of the ROUTED transport this attempt rides (proxy socket / jump-host
     * tunnel), or undefined for a direct dial.
     *
     * It lives on the instance because the release has to outlive the handshake: the
     * tunnel must stay open exactly as long as the SSH connection rides it, so the
     * call belongs in `teardownTransport` (dispose, reconnect, failed open) rather
     * than in the dial promise. The pool's release is idempotent, so calling it from
     * a failure path AND from the teardown is safe.
     */
    private releaseRoute;
    /** Per-connection in-flight caps by request lifetime; see MAX_SHORT_IN_FLIGHT. */
    private readonly gate;
    private readonly longWaitGate;
    constructor(opts: RpcDialOpts);
    /** True while the channel is open and no fatal error occurred. */
    get alive(): boolean;
    /** Whatever the helper last wrote to stderr — empty when it said nothing. */
    get diagnostics(): string;
    /** Verified hello facts, or undefined until the handshake finishes. */
    get info(): RpcHello | undefined;
    /**
     * How many helper calls are in flight right now.
     *
     * Read-only diagnostics for the monitor: the helper caps itself at its own
     * gate, so a saturated helper shows up as a number here instead of looking
     * like an idle connection. It is NOT a queue — a call waits inside its
     * (short or long) gate before it counts, so this number never exceeds the
     * summed ceilings. Control requests bypass both gates and are not counted.
     */
    get inFlight(): number;
    get ready(): Promise<RpcHello>;
    /**
     * Send one helper operation (mirrors SshConnection.request for fs-ssh).
     *
     * `wait` is the official long-observation mode: the ordinary 30 s stall
     * deadline is skipped and only the caller's signal bounds the call. PTC's
     * `process.done`/`process.wait` may legitimately last minutes. Long waits
     * queue on the dedicated long gate (S-32) instead of the short-request
     * gate, and control methods (`process.terminate`) bypass both gates — the
     * peer bounds them in their own bucket, so they stay deliverable while the
     * ordinary budgets are full.
     */
    request<T>(method: string, params: unknown, schema: z.ZodType<T>, signal?: AbortSignal, wait?: boolean): Promise<T>;
    /**
     * Open one authenticated helper process stream.
     *
     * The helper creates a private Unix socket per PTY/pipe-capability pair and
     * expects the client to connect a TLS-PSK channel before it starts the
     * process. This transport uses ssh2's `direct-streamlocal@openssh.com`
     * forwarding (no OpenSSH CLI, keeping the Windows-native design); the
     * helper-side socket authentication is the same PSK handshake the official
     * `dsh-ssh` client performs.
     *
     * @param endpoint - helper-issued path and 256-bit capability.
     * @param signal - cancellation of forwarding and TLS authentication.
     * @returns an authenticated, paused duplex stream.
     */
    connectStream(endpoint: SshStreamEndpoint, signal?: AbortSignal): Promise<TLSSocket>;
    /** Race one request against the stall deadline. */
    private withDeadline;
    /**
     * Await one handshake step under the connection lifetime and, when
     * `deadlineAt` is given, the shared handshake deadline.
     *
     * Resolves/rejects exactly once and clears both the timer and the abort
     * listener on every outcome: an abandoned handshake must not keep the Host
     * event loop alive for the rest of its budget. `dispose()` rejects at once
     * even though the dialing step itself has no cancellation hook.
     */
    private waitForHandshake;
    /**
     * Dial again under the same identity.
     *
     * The `ssh` provider handed to fs-ssh captures THIS object, so replacing the
     * instance would strand every view holding it; re-opening in place keeps those
     * closures valid while giving the retry a fresh channel.
     */
    private reconnect;
    dispose(): Promise<void>;
    private peerReady;
    /**
     * Release the current transport, whatever state it is in.
     *
     * Shared by `reconnect()`, a failed `open()` and `dispose()` because all three
     * carry the same obligation: afterwards no ssh session, channel or heartbeat may
     * survive. A half-open transport is a real leak — the socket lives until the
     * remote's keepalive gives up, and the next attempt opens a SECOND session.
     * `stderrTail` is cleared too: it describes the connection being torn down, and
     * keeping it would attribute the NEXT failure to the previous transport's error
     * output.
     *
     * The generation bump comes FIRST: the close calls below can emit their events
     * synchronously, and anything this transport has queued must already count as
     * stale by then.
     */
    private teardownTransport;
    private open;
    /** The part of {@link open} that runs once the socket object exists. */
    private dialAndHello;
    /**
     * Mark the connection dead AND release its transport.
     *
     * Closing the peer alone was not enough: `SshRpcPeer.close()` destroys the
     * exec streams, and ssh2's `Channel.destroy()` does not end the `Client` that
     * carries them — so the session stayed open (30s keepalive and all) while its
     * owner had already written it off as dead. One leaked socket per invalidation,
     * until the process exits. `teardownTransport()` is the only path that ends the
     * Client, so an invalidated connection goes through it too; that is safe to
     * repeat because each field is cleared as it is closed and `closeQuietly`
     * ignores a second close — a later `dispose()`, `reconnect()` or failed
     * `open()` teardown therefore finds nothing left to release.
     *
     * Ordering is deliberate: the peer is closed FIRST so in-flight requests reject
     * with THIS error (the teardown's own close would raise a generic
     * "channel closed" instead), and `stderrTail` is captured BEFORE the teardown,
     * which clears it — otherwise `diagnostics` in the dial path would always
     * report "the helper wrote nothing to stderr".
     *
     * Only an ESTABLISHED transport is released here. While `open()` is still
     * dialing, `conn` is alive and `channel`/`peer` are not: this method is driven
     * by those handles' own events and has nothing to release yet. A `dispose()`
     * during a dial goes through the lifetime abort (see `dispose()`), and
     * `open()` releases its attempt once it has a definitive outcome.
     */
    private invalidate;
}
