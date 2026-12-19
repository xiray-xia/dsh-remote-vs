import type { Duplex } from 'node:stream';
import { type ClientChannel, type SFTPWrapper } from 'ssh2';
import { type RemoteStore } from './store.ts';
import { DeadlineError } from './timeouts.ts';
import type { RemoteConnectionStatus, RemoteExecResult, RemoteHostKeyIssue, RemoteHostPoolStats } from './protocol.ts';
/**
 * The budget-out type lives in `timeouts.ts` (both halves need it); re-exported
 * here because existing callers and the browse gate import it from the pool.
 */
export { DeadlineError };
/**
 * Default per-stream output cap (stdout/stderr each); overflow truncates with
 * a marker. A caller that legitimately needs more raises it for that ONE call
 * through {@link ExecOptions.maxOutputBytes} (the session-change ledger's
 * base64 reads do — see `readPaths` in `changes/recorder.ts`).
 */
export declare const OUTPUT_CAP: number;
/**
 * Whether `error` is a transport-level failure worth showing as a link problem.
 *
 * The texts live in ONE place (`CONNECTION_ERROR_RE` in protocol.ts, audit
 * S-12): the browser applies the same classification locally, and the two
 * halves disagreeing about one message is how a healthy host gets painted
 * red — or a dead link gets missed.
 */
export declare function isConnectionFailure(error: unknown): boolean;
export interface ExecOptions {
    timeoutMs?: number;
    /**
     * Per-stream cap on the accumulated `stdout`/`stderr`, in characters. Omitted
     * (or invalid/zero) means {@link OUTPUT_CAP} (2 MiB). A caller whose command
     * legitimately returns more — the session-change ledger ships file bytes as
     * base64 at 4/3 their size — raises it for THAT call only. Overflow still
     * ends with the ordinary truncation marker, now naming the cap that cut it.
     */
    maxOutputBytes?: number;
    /**
     * Live sink for the command's output (the streaming network verbs). Called
     * with already-decoded text so a multi-byte character split across ssh2
     * chunks is never mangled; the accumulated `stdout`/`stderr` on the result
     * keep the same bytes.
     */
    onData?: (stream: 'out' | 'err', text: string) => void;
    /**
     * Receives a cancel handle BEFORE any wait (slot queue, setsid probe, cold
     * dial) and again when the channel-level handle is installed. Consumers must
     * accept repeated registrations: keep the latest handle and latch the actual
     * abort so it runs once.
     */
    onCancel?: (cancel: () => void) => void;
    /**
     * Internal: send the line exactly as given — no session wrapper, and no group
     * kill when it times out. Only the two commands the pool sends on its own
     * behalf (the setsid probe and the group kill) use it; wrapping those would
     * recurse into the machinery that dispatched them.
     */
    bare?: boolean;
    /**
     * Which channel budget this command spends. Omitted means the shared exec
     * budget — every caller that predates the split keeps that behaviour.
     *
     * `'network'` is for `git fetch/pull/push/sync`: those can hold a channel for
     * the whole network timeout (20 minutes by default), so they get
     * {@link NET_CHANNEL_LIMIT} slots of their own instead of eating the exec slots
     * the rest of the app (status polls, monitor, agent tools) depends on.
     *
     * `'git'` is for GIT COMMANDS — the repository reads (`git status/diff/log`, the
     * session ledger's scans) AND the local writes the SCM panel runs (`commit`,
     * `stage`, `discard`, branch verbs, `merge`): a big tree's `git status` is
     * allowed 300 s, so these get {@link GIT_CHANNEL_LIMIT} slots — otherwise one
     * slow command parks an exec slot for minutes and the monitor/process panel/
     * agent tools queue behind it.
     *
     * `'monitor'` is the host-metrics sampler: it rides the DEDICATED monitor
     * connection (with a fallback to the shared one) so a timer-driven probe never
     * queues behind agent commands, and it spends the monitor's own single slot
     * budget (one of its two slots) rather than one of the four exec slots. A sample
     * that falls back spends the SHARED exec budget instead — the budget follows the
     * connection that actually runs the probe.
      */
    lane?: 'exec' | 'network' | 'git' | 'monitor';
}
export interface ShellOptions {
    cols?: number;
    rows?: number;
}
/**
 * The transport one configured route hands to an ssh2 dial (see `openRoutedSocket`).
 *
 * `sock` is absent for a direct route, where ssh2 dials the target itself. When it
 * IS present ssh2 must be given `{ sock }` and NOT `host`/`port`: supplying both
 * lets ssh2 choose between "dial this host myself" and "ride the tunnel", and the
 * choice is an implementation detail, not a feature.
 *
 * `release` is idempotent and is the OWNER's to call — a proxy socket has to be
 * destroyed and a jump-host tunnel has to close its channel and give the jump
 * host's hold back, or the next dial finds a pinned connection.
 */
export interface RoutedDial {
    sock?: Duplex;
    release: () => void;
}
export interface SftpOptions {
    /**
     * Wall-clock cap for the callback body. `0` disables it for an operation that
     * is bounded by progress instead (a bulk upload: see putFile); a fixed wall
     * clock there only turns a healthy transfer on a slow link into a timeout.
     * Omitted means the per-operation default. The session-open deadline applies
     * either way, so a server that never answers cannot pin the connection.
     */
    timeoutMs?: number;
}
export declare class RemotePool {
    private readonly store;
    private readonly conns;
    /**
     * Dedicated connections for PTY shells (one per alias).
     *
     * Why a SECOND connection instead of a channel on the shared one: ssh2
     * multiplexes channels over ONE TCP connection, and SSH has no per-channel
     * priority or flow control. A large SFTP transfer / git output on that
     * connection therefore delays everything else on it — including the echo of a
     * keystroke — which is exactly the "typing stutters when something else is
     * moving data" report. A terminal gets its own connection, so its bytes never
     * queue behind browse/exec traffic, and shells stop consuming the shared
     * connection's channel budget as well.
     *
     * Cost: one extra SSH handshake per alias the first time a terminal opens,
     * plus one held TCP connection per host with a terminal. `shell()` falls back
     * to the shared connection if this one cannot be established at all, so a host
     * that refuses extra connections still gets a working terminal.
     */
    private readonly shellConns;
    /**
     * Dedicated connections for `ssh -L` port forwards (one per alias).
     *
     * The other half of the same argument: a forwarded channel carries arbitrary
     * TCP (a database, an SSH tunnel, a whole browser page), so it is long-lived
     * and can move a lot of data. Multiplexed onto the shared connection it would
     * queue ahead of exec/SFTP channels (SSH has no per-channel priority), and a
     * remote service that stalls would hold the window `git status` needs. A
     * terminal already gets its own connection (`shellConns`); forward traffic gets
     * its own for exactly the same reason.
     *
     * Cost: one extra handshake per alias that actually receives a forwarded
     * connection, plus one held TCP connection while any of its forward channels is
     * open (the 30-minute idle eviction applies once the last one closes).
     * `forwardOut` falls back to the shared connection when this one cannot be
     * established (e.g. the server refuses extra connections), so a forward never
     * stops working because of it — it only loses the isolation.
     */
    private readonly forwardConns;
    /**
     * Dedicated connections for FILE operations (one per alias).
     *
     * The third instance of the same argument. Browse/read/write/upload/download
     * used to ride the shared connection, which meant a `git status` burst or a
     * long exec could sit in front of a directory refresh (SSH offers no
     * per-channel priority), AND that the shared link's channel budget was shared
     * with file I/O: a few in-flight git/search commands and the explorer could not
     * open a channel at all. A file operation is exactly the traffic a user is
     * watching (a folder must open, a save must land), so it gets its own
     * connection and its own channel budget (`sftpSlots`).
     *
     * Cost: one extra handshake per alias that touches files, plus one held TCP
     * connection while any of its channels is open (the 30-minute idle eviction
     * applies once the last one ends). `acquireSftp` falls back to the
     * shared connection when this one cannot be established — a host that refuses
     * extra connections still serves files, it only loses the isolation.
     */
    private readonly sftpConns;
    /** Aliases whose dedicated-SFTP downgrade was already logged (once per alias). */
    private readonly sftpFallbackNoted;
    /** alias -> timestamp until which the dedicated SFTP connection is skipped. */
    private readonly sftpBlocked;
    /**
     * Aliases whose file operations are DOWNGRADED right now (sticky until a
     * dedicated connection succeeds again or the host is edited).
     *
     * Purely diagnostic: `stats()` reports it so the monitor page can say "these
     * files are riding the shared connection" instead of leaving the user to
     * wonder why a browse refresh still queues behind git.
     */
    private readonly sftpFallback;
    /** Aliases whose dedicated-forward downgrade was already logged (once per alias). */
    private readonly forwardFallbackNoted;
    /** alias -> timestamp until which the dedicated forward connection is skipped. */
    private readonly forwardBlocked;
    /**
     * Dedicated connections for the MONITOR probe (one per alias).
     *
     * The fourth instance of the same argument (PTY / forward / SFTP), with one twist
     * that decides its shape: monitoring is the only caller driven by a CLOCK, so it
     * is the one whose failure mode is visible as "the panel says the host is busy
     * while I am looking at it". The shared connection's exec budget (4) is spent by
     * agent tools and the process panel; a 5 s sampler queued behind four long execs
     * reports that as its own state. A dedicated connection gives the probe its own
     * channel budget and its own TCP window, and — unlike a monitor table on the
     * shared connection — it does not have to take a slot away from exec: the shared
     * link's 9+1 ceiling is untouched, this link has its own `MaxSessions`.
     *
     * Cost: one extra handshake per alias the first time its monitor samples, plus
     * one held TCP connection while the panel is visible (the 30-minute idle
     * eviction applies once the last probe ends). A server that refuses the extra
     * link is not a failure: `acquireMonitor` falls back to the shared connection,
     * exactly like the other dedicated lanes.
     */
    private readonly monitorConns;
    /** Aliases whose dedicated-monitor downgrade was already logged (once per alias). */
    private readonly monitorFallbackNoted;
    /** alias -> timestamp until which the dedicated monitor connection is skipped. */
    private readonly monitorBlocked;
    /**
     * Aliases whose monitor samples ride the SHARED connection right now.
     *
     * Diagnostic, like `sftpFallback`: the numbers still work, the isolation is
     * gone. `stats()` reports it so the monitor page can say why its own samples
     * are competing with agent commands again instead of leaving the user to
     * wonder why a 5 s timer sometimes arrives 30 s late.
     */
    private readonly monitorFallback;
    /**
     * Dedicated connections for the SUBPROCESS runtime (one per alias).
     *
     * The fifth instance of the same argument (PTY / forward / SFTP / monitor), and
     * the one with the clearest victim: `execChannel` is the pool's only LONG-LIVED
     * exec channel. An agent bash process or a streaming archive download holds its
     * channel until the command ends, so while it rode the shared connection it also
     * held one of the four exec slots — four background shells and every short
     * command queued 30 s behind them. Their own connection gives these channels
     * their own `MaxSessions` and their own budget, and leaves the shared 9+1
     * ledger for the short commands it was sized for.
     *
     * Cost: one extra handshake per alias the first time the agent runs a shell,
     * plus one held TCP connection while any subprocess channel is open (the
     * 30-minute idle eviction applies once the last one closes). A server that
     * refuses the extra link is not a failure: `acquireProc` falls back to the
     * shared connection and the channel spends the shared exec budget again.
     */
    private readonly procConns;
    /** Aliases whose dedicated-subprocess downgrade was already logged (once per alias). */
    private readonly procFallbackNoted;
    /** alias -> timestamp until which the dedicated subprocess connection is skipped. */
    private readonly procBlocked;
    /**
     * Aliases whose subprocess channels ride the SHARED connection right now.
     *
     * Diagnostic, like `sftpFallback`: the shells still work, they just compete with
     * short commands again. `stats()` reports it so the monitor page can explain a
     * queue instead of leaving the user to guess.
     */
    private readonly procFallback;
    /**
     * How many channels of one alias are CURRENTLY borrowing a shared exec slot
     * because the dedicated budget was full (capped at {@link PROC_OVERFLOW_LIMIT}).
     *
     * A counter, not a set: two overflow channels can be open at once, and the
     * third must queue on the dedicated table instead of eating the last shared
     * slots the short commands need.
     */
    private readonly procBorrowed;
    /**
     * Per-alias "the host entry changed" counter, bumped by `drop()`.
     *
     * A monitor dial that is in flight when the host is edited/removed must not
     * write its verdicts (`monitorBlocked` / `monitorFallbackNoted`) back into a
     * host that no longer exists: `drop()` just cleared them, and the "refused"
     * story would be false for the NEXT host under the same alias. The generation
     * captured before the dial is compared on failure.
     */
    private readonly dropGenerations;
    /**
     * TOFU fingerprints (alias -> sha256 base64): seeded from the store's
     * persisted `hostFingerprints` at construction, extended whenever a dial
     * presents an unrecorded key (and persisted back through the store).
     */
    private readonly hostKeys;
    /**
     * Latest host-key refusal per alias, read by the hosts route to show was/now
     * and to gate the explicit trust (`POST /api/dsh-remote/hostkey`).
     *
     * Cleared when the key matches, a first-use key is recorded, or `forget` runs
     * (host edited/removed). A corrupt/unreadable pin stays fail-closed (S-03):
     * it is recorded for the UI but can never be accepted, only repaired.
     */
    private readonly keyIssues;
    /** Per-alias `setsid --wait` capability, probed once (see supportsSetsid). */
    private readonly setsidProbes;
    /**
     * Channel slots of the SHARED connection (see acquireSlot), and of the
     * dedicated SFTP connection.
     *
     * Two tables because the budget is per connection (`MaxSessions` counts
     * channels on one link): a fallback SFTP operation counts against the shared
     * table — the connection it really rides — and never against both.
     */
    private readonly slots;
    private readonly sftpSlots;
    /**
     * Channel budget of the NETWORK verbs (see {@link NET_CHANNEL_LIMIT}).
     *
     * A third table on the SHARED connection: unlike the SFTP lane this is not about
     * isolating bytes, it is about isolating TIME. A `git push` holds its channel
     * for minutes, and the failure mode it caused — a full exec table, so every
     * status refresh answered "host is busy" after 30 s — came from the two kinds
     * sharing one ceiling.
     */
    private readonly netSlots;
    /**
     * Channel budget of the GIT COMMANDS (see {@link GIT_CHANNEL_LIMIT}).
     *
     * A fourth table on the SHARED connection, for the same reason as the network
     * one — hold TIME, not traffic: a `git status` on a big tree may run for
     * minutes, and a git command must not be the reason a monitor sample or an agent
     * tool waits.
     */
    private readonly gitSlots;
    /**
     * Channel budget of the MONITOR connection (see {@link MONITOR_CHANNEL_LIMIT}).
     *
     * On its OWN connection, unlike the network/git tables: the shared connection's
     * ceiling is `MaxSessions` 10 and its 9+1 budget is deliberately full, so a
     * monitor table there would have to take a slot from exec. The dedicated
     * connection has its own allowance; this table only bounds the probe itself.
     */
    private readonly monitorSlots;
    /**
     * Channel budget of the SUBPROCESS connection (see {@link PROC_CHANNEL_LIMIT}).
     *
     * On its own connection: these are long-lived channels, and the shared
     * connection's four exec slots are exactly what they must stop occupying.
     * A channel that fell back spends the shared table instead, never both.
     */
    private readonly procSlots;
    /**
     * Control (bare) lanes keyed by the connection map they bound (see
     * `acquireControl`): the shared connection keeps 9 counted + 1 control, the
     * dedicated subprocess connection 8 + 2. A WeakMap because the connection maps
     * are stable objects owned by this pool.
     */
    private readonly controlGates;
    /**
     * Holds that outlived their `Pooled` entry (evicted by `drop` or a link close
     * while an operation was in flight), keyed by connection map + alias in the
     * order the entries were evicted. `releaseIn` drains these BEFORE it touches
     * the current entry, so an old holder's `finally` cannot decrement a successor
     * connection's hold count (which used to arm a 30-minute idle timer under a
     * live user). The retired entries are garbage once their count reaches zero.
     */
    private readonly retiredHolds;
    /** Per-alias BROWSE SFTP session (see withBrowseSftp). */
    private readonly browsed;
    /** Per-alias connection health for the browser's status chip (see status). */
    private readonly health;
    constructor(store: RemoteStore);
    /** Drop one pooled connection (call after host update/delete). */
    drop(alias: string): void;
    /** Close every pooled connection. */
    dispose(): void;
    /**
     * Forget one alias's connection HEALTH (host edited/removed), not just its
     * connection.
     *
     * `drop` is also the idle eviction path, so it must keep the health record
     * (idle-closed is not an error). Only a host mutation discards what the pool
     * learned about that alias.
     */
    forget(alias: string): void;
    /** The latest host-key refusal recorded for one alias, if any (audit S-01). */
    hostKeyIssue(alias: string): RemoteHostKeyIssue | undefined;
    /** Every recorded host-key refusal, keyed by alias (a copy, safe to serialize). */
    hostKeyIssues(): Record<string, RemoteHostKeyIssue>;
    /**
     * The ssh2 `hostVerifier` every dial of `alias` shares (pool and helper RPC).
     *
     * Semantics: an unrecorded fingerprint is recorded (memory + store) and
     * accepted (TOFU); the recorded one is accepted; a DIFFERENT one is refused
     * — ssh2 aborts the handshake on `false` — and logged with both fingerprints
     * and the alias. One implementation for both transports is the point: the
     * helper dial must not be able to accept a key the pool would refuse (or
     * vice versa) for the same alias.
     *
     * The verifier is bound to the endpoint generation it was created for: an
     * in-flight handshake for the OLD host must not record the old host's key as
     * the NEW endpoint's pin after the host was edited (`store.update` clears the
     * pin, `pool.forget` bumps the generation and drops the in-memory copy). Such
     * a verifier answers `false` (ssh2 aborts the stale handshake) and writes
     * nothing — neither memory nor store. The endpoint snapshot also catches a
     * store edit made without `pool.forget` (a sibling process sharing the store).
     *
     * Fail closed (S-03, SEC-S-3): "no pin" and "cannot read the pin" are NOT the
     * same thing. A store read error, or a pinned record `loadDoc` could not
     * trust, refuses the handshake instead of falling through to first-use — a
     * changed key must never be accepted because the pin was unreadable/corrupt.
     *
     * Every refusal is recorded on the pool (`keyIssues`) as a
     * `RemoteHostKeyIssue` so the hosts route can show was/now and the user can
     * explicitly trust the new key (S-01); a corrupt/unreadable pin is recorded
     * for guidance only and never becomes actionable. A matching key, a first-use
     * recording or `forget` clears the pending issue.
     *
     * Every verdict re-reads the store pin first (D2-08): `store.hostFingerprint`
     * re-reads the shared file, so a sibling process's re-pin wins over this
     * pool's memory copy — memory-first refused the sibling's just-trusted key
     * forever, and the trust route then 409-staled against an issue whose `was`
     * this pool could never move (a refresh-proof dead loop).
     */
    hostVerifierFor(alias: string): (key: Buffer) => boolean;
    /**
     * The destination identity a verifier is created for: the same fields
     * `store.update` treats as "a new identity claim" (host, port). A per-host
     * proxy/jump change reroutes the SAME destination, so it keeps the pin and
     * does not make an in-flight verifier stale (audit S-04).
     */
    private endpointSnapshot;
    /**
     * A verifier may only judge/record while its endpoint generation and
     * destination are current. If the destination was unreadable when the verifier
     * was built, the only allowed state is "still unreadable": the verifier then
     * classifies the pin and refuses via the endpoint-undefined branch (fail closed).
     */
    private verifierStillCurrent;
    /**
     * The store's pinned fingerprint for one alias, WITHOUT conflating the two
     * "no usable pin" cases: `absent` (first use — TOFU may record) and
     * `unreadable` (fail closed, never record). See `hostVerifierFor` (S-03).
     */
    private readStoredFingerprint;
    /** Best-effort store path for the operator-facing log line (never throws). */
    private storePathForLog;
    /** Persist a first-seen fingerprint; a failed write degrades to in-memory TOFU. */
    private persistFingerprint;
    /**
     * Per-alias connection health for the browser's status indicator.
     *
     * Read-only and dial-free: it reports what the pool already knows, so the
     * indicator's poll never creates a connection as a side effect.
     */
    status(): RemoteConnectionStatus[];
    /**
     * Live pool shape per host: connections, channels, and channel-budget
     * occupancy (see `RemoteHostPoolStats`).
     *
     * Same contract as `status()`: read-only and dial-free, so the monitor's poll
     * reports what the pool already knows instead of creating work. Answers every
     * alias the store knows PLUS every alias the pool holds something for — a host
     * removed from the store still has a connection for a moment, and a page that
     * shows connections must not hide exactly those.
     */
    stats(): RemoteHostPoolStats[];
    /** One lane of one host: dialed or not, its open channels, its pinned rounds. */
    private laneOf;
    /** One channel budget, as reported (a budget nobody touched is empty, not absent). */
    private slotsOf;
    /**
     * The egress of the alias' LIVE connection, whichever class owns it.
     *
     * All six classes open through the same resolved route, so the first one that
     * is up answers for the alias; the shared connection is preferred because it is
     * the one exec/browse (the surface the chip describes) rides.
     */
    private liveEgress;
    /**
     * The route the stored configuration resolves to, for an alias with NO live
     * connection. Pure observation, and absorbed: a dangling jump chain or a
     * half-configured proxy makes `resolveProxy` throw, and a status poll must
     * answer "the stored route is broken, here is why" instead of failing — the
     * chip still has to render, and a 500 would hide the reason it exists to show.
     */
    private configuredEgress;
    /** Record a successful dial or transport-level operation. */
    private markOk;
    /** Record a connection-level failure the status chip should show. */
    private markError;
    /**
     * Record one operation's failure, EXCEPT when the budget simply ran out.
     *
     * A deadline means "this request did not answer in time", not "the link is
     * down": the connection can be perfectly healthy and merely slow (a huge
     * directory, an 8 MiB read on a thin link, a cold filesystem). Painting the
     * chip red used to flip the editor to read-only and block saving — a false
     * alarm with a real cost. Real transport failures still arrive as transport
     * errors (`close`, `No response from server`, a channel open failure), and
     * those keep marking; the operation itself still fails either way.
     */
    private noteOpFailure;
    /**
     * Probe one connection and record the outcome for the status indicator.
     *
     * "Test" must PROVE the link, not report that a pooled Client object exists:
     * the old version answered ok without any traffic, so a retry against a
     * half-open link painted the host green until the next real request failed.
     *
     * It must also NOT disturb the pool: this is what host settings' "test" and
     * the chip's retry run, and the host being tested is often the one the user is
     * working on (a terminal open, a transfer running). So a live connection gets
     * a real round trip on itself (a trivial bare command under the control
     * deadline), and only a COLD alias dials. Tearing the connection down instead
     * would end every channel on it, including the terminal that the user opened
     * to debug the flaky host.
     */
    test(alias: string): Promise<{
        ok: boolean;
        banner?: string;
        error?: string;
        durationMs: number;
    }>;
    /**
     * Run one non-interactive command.
     *
     * The command needs a channel slot: a burst of SCM or search calls is exactly
     * how a host runs past `MaxSessions`, where the surplus channels fail instead
     * of queueing. The pool's own housekeeping (`bare`: the setsid probe and the
     * group kill) stays outside the counted budgets — a kill that waits behind
     * user traffic would be a worse bug than the one it fixes — but takes the
     * connection's bounded control lane instead (see `runBare`).
     *
     * `opts.lane` picks the budget: network verbs (`git fetch/pull/push/sync`) have
     * their own small one, so a 20-minute push cannot starve the exec slots.
     * Acquisition and release use the SAME grant object — a mismatch would leak a
     * slot on one budget and double-count on the other, and (after `drop`) release
     * a successor generation's row.
     */
    exec(alias: string, command: string, opts?: ExecOptions): Promise<RemoteExecResult>;
    /**
     * Run one `bare` control command through the connection's bounded control
     * lane (see {@link SHARED_CONTROL_LIMIT}).
     *
     * Every bare `conn.exec` goes through here: the setsid probe (non-blocking,
     * `tryAcquireControl`), the group kill, `execControl`, and the caller-supplied
     * bare probe (`test`). The lane is bounded per connection so a burst of
     * simultaneous timeouts cannot open more bare channels than the server's
     * remaining `MaxSessions` allowance; a kill that finds the lane busy queues
     * (bounded by {@link CONTROL_WAIT_MS}) and a probe simply stands down.
     *
     * A lane timeout is returned as a result with `error` (callers decide whether
     * to retry or report); this method never throws for it — so the kill path can
     * always observe the failure instead of losing it in a floating promise.
     */
    private runBare;
    /**
     * Take one connection's control lane, run `fn`, and give the lane back however
     * `fn` ends.
     *
     * `execControl` uses this directly (instead of `runBare`) so it can tell the
     * two "no lane" stories apart: {@link ControlLaneBusyError} means "the lane
     * stayed wedged — try the other connection's reserved lane", while any other
     * error means the host changed under the queued kill (that pgid belongs to the
     * old host and must never be re-sent down the successor's link).
     */
    private withControlLane;
    /**
     * Deliver one group signal over the connection's control lane.
     *
     * Not `void runExec(...).catch(() => undefined)` any more: a refused channel
     * open comes back as `result.error` (the promise RESOLVES), so that form
     * discarded the failure and the remote process group kept running with no
     * trace. Here a failed attempt is retried once (unless the host was edited
     * meanwhile — the old pgid belongs to the old host) and, if it still does not
     * land, reported via console.warn. A plain non-zero exit is reported too: the
     * signal ran but may not have reached a live group (ESRCH/EPERM).
     */
    private signalGroup;
    /** The channel budget an exec spends, by lane (see `ExecOptions.lane`). */
    private execBudget;
    /**
     * Run one MONITOR probe: its own channel slot, its own connection when the host
     * accepts one, the shared connection otherwise.
     *
     * The channel slot follows the connection the sample ACTUALLY rides (the same
     * rule `withSftp` follows with `laneSlots`): the dedicated connection's own
     * budget when the host accepted one, the SHARED exec table when it fell back.
     * Charging a fallback sample to the monitor table would put a real channel on
     * the shared link without a slot behind it, and the shared connection's 9+1
     * ceiling (`MaxSessions` 10) would stop bounding anything.
     *
     * Health: a fallback sample reports the shared link's outcome (it IS that link);
     * a sample on the dedicated connection does not touch the chip — the same
     * `quiet` rule `forwardOut` follows, because the chip answers "is the shared
     * link healthy", not "is the extra connection up".
     */
    private execMonitor;
    /**
     * The connection a monitor sample should ride: the dedicated one, else the
     * shared one (recorded as the fallback).
     *
     * Same three-part shape as the PTY/forward/SFTP precedents, for the same
     * reasons: `quiet` on the dial (a refused OPTIMIZATION says nothing about the
     * shared link), a short own budget ({@link MONITOR_DEDICATED_BUDGET_MS}) so a
     * refused extra connection cannot delay the sample past its poll interval, and a
     * cooldown ({@link MONITOR_DEDICATED_BLOCK_MS}) so the next poll does not pay the
     * same budget again. A success or `drop()` clears the cooldown.
     */
    private acquireMonitor;
    /**
     * Is this alias's dedicated monitor connection in its short cooldown?
     *
     * Expired entries are dropped eagerly so the map cannot grow per alias forever.
     */
    private monitorCoolingDown;
    /** Park the dedicated monitor connection for one alias and log the downgrade, once. */
    private blockMonitor;
    /** The exec body, run while the caller already holds a channel slot. */
    private runExec;
    /** Open an interactive PTY shell. The caller owns the channel lifecycle. */
    shell(alias: string, opts?: ShellOptions): Promise<ClientChannel>;
    /**
     * The connection a SUBPROCESS channel should ride: the dedicated one, else the
     * shared one (recorded as the fallback).
     *
     * Same three-part shape as the monitor/forward/SFTP precedents: `quiet` on the
     * dial (a refused OPTIMIZATION says nothing about the shared link), its own
     * short budget ({@link PROC_DEDICATED_BUDGET_MS}) so an agent bash spawn never
     * waits out the 45 s connect watchdog for the extra link, and a cooldown
     * ({@link PROC_DEDICATED_BLOCK_MS}) so the next spawn does not pay it again. A
     * pooled dedicated connection is reused even inside the cooldown (an abandoned
     * dial may have succeeded after its deadline), and a success / `drop()` clears
     * the cooldown.
     */
    private acquireProc;
    /** Is this alias's dedicated subprocess connection in its short cooldown? */
    private procCoolingDown;
    /** Park the dedicated subprocess connection for one alias and log the downgrade, once. */
    private blockProc;
    /**
     * Reserve one overflow slot BEFORE any `await`.
     *
     * The cap must be checked and taken atomically: three `execChannel` calls racing
     * into a full dedicated budget all read the same counter, and if the increment
     * happens after `acquire()`/`tryAcquireSlot()` they all pass the check — the
     * exact "four borrowed slots fill the shared table" shape the cap exists to
     * prevent. The caller rolls the reservation back if the channel does not open.
     *
     * Returns the host generation it was reserved in (undefined = cap reached).
     * `drop()` resets the counter for the NEXT host generation, so a release must
     * present the generation it reserved: an old overflow channel's release must
     * not decrement the new host's borrow count.
     */
    private reserveBorrow;
    /**
     * Give one overflow reservation back, only if it belongs to the current host
     * generation (idempotent by the caller's own guards).
     */
    private releaseBorrow;
    /**
     * Open one exec channel. The caller owns the channel lifecycle.
     *
     * These are the pool's LONG-LIVED channels: the subprocess runtime opens one for
     * every agent bash process (`p2/ssh-proc.ts`) and the archive download opens one
     * for a whole streaming transfer (`routes.ts`). They ride the DEDICATED
     * subprocess connection and spend its own budget, so four background shells can
     * no longer occupy the four shared exec slots that short commands poll on. A
     * channel that fell back spends the SHARED exec table instead — the budget
     * follows the connection the channel really rides, so the 9+1 ledger stays true
     * (`MaxSessions` counts channels per connection).
     *
     * OVERFLOW: the shell seam carries no foreground/background label — DSH starts
     * both through the same `ctx.shell.execute` — so the pool cannot reserve the
     * ninth channel for a foreground command. Instead, when the eight dedicated
     * slots are all held, a new channel borrows ONE shared exec slot WITHOUT
     * queueing (same accounting as a fallback channel), up to
     * {@link PROC_OVERFLOW_LIMIT} channels at once. That is what keeps a foreground
     * command runnable while eight background jobs are busy; the remaining shared
     * slots stay free for the short commands the lane split exists for. A channel
     * past the borrow cap (or with the shared table full too) waits on the dedicated
     * table, whose busy message names the long-lived channels.
     */
    execChannel(alias: string, command: string): Promise<ClientChannel>;
    /**
     * Run a CONTROL command for a long-lived subprocess channel (today: the group
     * kill on cancel).
     *
     * It rides the SAME connection the channel rides — the dedicated subprocess one
     * when it is open, else the shared one — and stays outside every counted channel
     * budget. The dedicated connection deliberately keeps two of its `MaxSessions`
     * slots free for exactly this (see {@link PROC_CHANNEL_LIMIT}), and on the shared
     * connection the reserved `bare` slot is the equivalent. Both are enforced by
     * the bounded control lane (`runBare`): a kill that queued behind a full counted
     * budget was the original defect, and a kill storm must not walk past
     * `MaxSessions` either. A kill that finds the control lane busy queues for it
     * instead of being refused; if it still cannot land, `reportControl` says so
     * (the subprocess runtime ignores this promise's value, so silence would be a
     * lost cancel).
     *
     * It never dials the DEDICATED connection: if that link is not pooled (the
     * channel fell back, or it was idle-evicted) the control command rides the
     * shared connection's `bare` slot. The shared fallback below CAN dial the shared
     * connection when it is not open yet (a pure-agent host has only the dedicated
     * link up) — that dial is bounded by the normal connect watchdog, and a cancel
     * that waits for a dial is still strictly better than a cancel that never
     * reaches the remote process.
     *
     * FALLBACK: the dedicated link has two spare `MaxSessions` slots for these
     * channels, but "usually fits" is not "always fits". Two shapes can cost the
     * kill: a channel-open failure or a link blip (a CONNECTION-level failure), and
     * a proc control lane that stays wedged for `CONTROL_WAIT_MS` (both spare slots
     * held by long controls — the wait is bounded, so returning the failure would
     * mean the cancel never landed). A cancel that cannot reach the remote process
     * is worse than a cancel that rides the wrong connection, so BOTH shapes retry
     * ONCE on the shared connection's reserved control slot. That slot is its own
     * bound (shared: 9 counted + 1 control = 10) and it is the same host/ssh
     * session tree, so `kill -- -<pgid>` is just as valid there. A plain command
     * failure (kill's own non-zero exit) is returned as-is: retrying it would just
     * send the same signal twice. A host edit while queued is neither shape: it
     * reports instead of retrying, because the pgid belongs to the old host.
     */
    execControl(alias: string, command: string, opts?: {
        timeoutMs?: number;
    }): Promise<RemoteExecResult>;
    /**
     * Record a control command that did not succeed.
     *
     * `execControl`'s caller in `p2/ssh-proc.ts` fires it as `void ...catch(() =>
     * undefined)` and ignores the resolved value, so a refused channel-open or a
     * control-lane timeout used to vanish. The result is returned unchanged; this
     * only makes the failure visible. Transport errors, timeouts and a non-zero
     * `kill` exit (ESRCH/EPERM) are all reported.
     */
    private reportControl;
    /**
     * Open one direct-tcpip channel to a TCP target reachable FROM the remote
     * host (`ssh -L` semantics). The caller owns the channel lifecycle.
     *
     * Deliberately NOT routed through `acquireSlot`: that table bounds the pool's
     * own request channels (exec / SFTP) and its ceiling leaves room for the
     * long-lived channels the pool does not count (PTY terminals, the subprocess
     * runtime, the helper). A local forward is the same kind of long-lived
     * channel, so the port panel keeps its own per-alias budget instead.
     *
     * A channel-open failure is NOT a connection failure: sshd answers
     * "administratively prohibited" when forwarding is forbidden and "connect
     * failed" when the remote port is closed — both on a perfectly healthy link,
     * and painting the connection chip red for either would send the user to
     * debug their network. Real transport failures still arrive through the
     * pooled connection's own close/error events.
     */
    forwardOut(alias: string, dstHost: string, dstPort: number, srcPort?: number, opts?: {
        dedicated?: boolean;
    }): Promise<{
        channel: ClientChannel;
        dedicated: boolean;
    }>;
    /**
     * Is this alias's dedicated forward connection in its short cooldown?
     *
     * Expired entries are dropped eagerly so the map cannot grow per alias forever.
     */
    private forwardCoolingDown;
    /** Park the dedicated connection for one alias and log the downgrade, once. */
    private blockForward;
    /** Log one alias's forward downgrade to the shared connection, once. */
    private noteForwardFallback;
    /** Run one callback with a fresh SFTP session (closed afterwards). */
    withSftp<T>(alias: string, fn: (sftp: SFTPWrapper) => Promise<T>, opts?: SftpOptions): Promise<T>;
    /**
     * Run one bulk-transfer callback with a dedicated SFTP session, plus extra
     * channel windows on demand (`addChannel`).
     *
     * Why extra channels: ssh2 (Channel.js `MAX_WINDOW`) and OpenSSH cap ONE SSH
     * channel's window at 2 MiB, so a single channel can never hold 8 MiB of READs
     * in flight however much concurrency the caller asks for; the rest queue
     * client-side. Each extra session is another 2 MiB window. Measured against a
     * real host (96 MiB file, 256 KiB chunks, same total concurrency):
     * 1 channel 28.6 MiB/s, 2 channels 46.1, 4 channels 51.3 — two channels take
     * most of the gain, four cost twice the channels for little more. Uploads
     * showed no such gain (server-side write bound: 46.0 → 50.4 MiB/s), so only
     * downloads spread out.
     *
     * `addChannel` is best-effort and late on purpose: a small download must not
     * pay for a second channel, so the caller opens one only after it has the
     * size. It never queues for a channel slot (a 30 s wait would stall a body that
     * is already streaming) and a late call after the callback settled is a no-op.
     * Every session opened here is closed, and every slot/hold released, when the
     * callback settles — including a partially successful `addChannel`.
     *
     * There is no wall-clock deadline of its own: streaming is progress-bounded by
     * the caller, and the caller also bounds the one-shot SFTP calls it makes
     * around the stream (metadata phase, optional channel opens), because nothing
     * there produces progress to watch.
     */
    withTransferSftp<T>(alias: string, fn: (sftp: SFTPWrapper, addChannel: () => Promise<SFTPWrapper | undefined>) => Promise<T>): Promise<T>;
    /**
     * Run one callback on this alias's long-lived BROWSE SFTP session.
     *
     * Why: every list/stat/read used to open its own SFTP session, which is a
     * whole channel-open round trip BEFORE the operation's own round trip. A single
     * folder open is one list plus a stat per entry the explorer probes, and the
     * panel's revision refresh re-lists every open directory, so that open/close
     * churn sat directly on the click-to-pixels path. The session is shared by
     * every browse request for the alias; ssh2 multiplexes concurrent requests
     * over one channel by packet id (the same request map fastGet/fastPut use).
     *
     * Only read-only browse operations use it (`RemoteFiles.list/stat/read`):
     * writes, uploads and downloads keep their own short-lived session, so a
     * mutation never inherits a channel that a previous request may have left in
     * an odd state.
     *
     * The session holds one channel slot and one connection hold while it exists,
     * which is what a per-request session took too, so peak channel usage against
     * the server's MaxSessions does not change. The trade-off is that the slot
     * stays PARKED for up to `BROWSE_IDLE_MS` after the last request: the extras a
     * bulk transfer asks for use `tryAcquireSlot`, so they never wait on it.
     */
    withBrowseSftp<T>(alias: string, fn: (sftp: SFTPWrapper) => Promise<T>, opts?: SftpOptions): Promise<T>;
    /** Upload one local file to an absolute remote path (parallel fastPut). */
    putFile(alias: string, localPath: string, remotePath: string): Promise<void>;
    /**
     * Open one SFTP session under its own deadline.
     *
     * ssh2 has no channel-open timeout: a server that never answers leaves this
     * promise pending forever, which pins the connection's hold count and blocks
     * idle re-arming (the "SSH looks dead" symptom) while the HTTP request hangs.
     *
     * The deadline is spelled out here instead of wrapped around the promise
     * because the ANSWER can arrive after it: `conn.sftp`'s callback is the only
     * place that can still see the session, and a late one would otherwise leak a
     * server-side channel that no slot or hold accounts for (the caller has long
     * returned its own and moved on).
     *
     * `alias`/`map` name the connection the session rides, so the channel it holds
     * is counted on the right lane (see `countChannel`).
     */
    private openSession;
    /**
     * Take the browse channel for one operation (open it on first use).
     *
     * The returned lease counts as one in-flight operation; the caller's `finally`
     * calls touchBrowse(). An open failure takes neither a slot nor a hold, so a
     * failed host does not leave the pool's accounting skewed.
     */
    private leaseBrowse;
    /**
     * Open the browse session: a channel slot + a connection hold + the SFTP
     * session itself, all released together by evictBrowse().
     *
     * The lane is chosen HERE, once per session, and recorded on the state: the
     * eviction path must give the slot and the hold back to the connection that
     * actually served the session (dedicated SFTP, or the shared fallback).
     */
    private openBrowse;
    /** One completed browse operation: idle-close the channel when it is unused. */
    private touchBrowse;
    /**
     * Close the browse session and give its slot and hold back. Idempotent; every
     * way the session can end (idle, open failure, channel close, connection drop)
     * goes through here so the accounting cannot drift.
     *
     * `expected` ties the eviction to ONE session object: a timer or a channel
     * `close` event that fires after the state was already replaced must not close
     * its successor. Callers that end the connection (drop/dispose) omit it.
     */
    private evictBrowse;
    private browseState;
    /**
     * Take one channel slot for `alias` on the budget `slots` names, waiting FIFO
     * when the limit is reached. The wait is bounded: waiting forever behind a peer
     * that never finishes is worse than a readable error naming the cause.
     *
     * `slots` defaults to the SHARED connection's exec budget — the table every
     * caller meant before the lanes existed; dedicated-lane callers pass theirs.
     *
     * Returns a {@link SlotGrant} bound to the exact `Slots` object the slot came
     * from; the caller MUST release that grant (not look the row up by alias), so
     * a `drop()` + redial in between cannot make an old holder decrement or hand a
     * slot to the successor generation's table.
     *
     * `signal` is the exec route's M-06 cancel handle: an abort marks the waiter
     * as taken, splices it out of the FIFO and rejects immediately instead of
     * sitting out CHANNEL_WAIT_MS. The grant/handover path is unchanged and every
     * existing caller simply omits it.
     */
    private acquireSlot;
    /**
     * The ceiling and the wording of one budget.
     *
     * The TABLE is the budget's identity: a caller that hands in a table gets that
     * budget's own ceiling AND its own nouns, so a full network lane says "2
     * network operations already hold channels" and a full git lane says "2 git
     * commands already hold channels" instead of borrowing the exec sentence — a
     * user reading "5 operations" about a two-slot lane would go looking for
     * operations that do not exist. A new budget is described here, once.
     */
    private budgetOf;
    /**
     * Take one channel slot only if one is free RIGHT NOW; never queue.
     *
     * Optional work (a bulk transfer's second channel) must not wait behind
     * `CHANNEL_WAIT_MS` of other operations: a "best effort" extra channel that
     * delays the body of an already-streaming download by 30 s is worse than the
     * one channel the transfer would have used anyway. A queued waiter also blocks
     * the attempt on purpose — it has been waiting longer, and stealing its slot
     * would just move the wait.
     *
     * Returns the grant the caller must pass back to `releaseSlot` (undefined when
     * nothing was taken).
     */
    private tryAcquireSlot;
    /** Reject every queued slot waiter of one alias (called by `drop`). */
    private rejectSlotWaiters;
    /**
     * Give a slot back to the budget it was granted from, handing it straight to
     * that row's longest waiter.
     *
     * Identity, not alias lookup: after `drop()` the alias' row has been replaced
     * (or is absent) and the grant's `state` is the ORPHANED old row. Decrementing
     * that old row is correct (its in-flight channels are ending with the old
     * connection) and it must never `shift` a waiter off the successor's row or
     * delete the successor's row. The map cleanup only fires when the map still
     * points at the same object — an old row that reaches zero simply disappears
     * with its last reference.
     */
    private releaseSlot;
    private slotState;
    /** The control-lane ceiling for one connection class (see {@link SHARED_CONTROL_LIMIT}). */
    private controlLimit;
    /** The control-lane row for (connection map, alias). */
    private controlState;
    /**
     * Take one control-lane slot without waiting; undefined when the lane is busy.
     * Used by the setsid probe: a probe is an optimization and must not queue a
     * user operation behind a kill window — when the lane is busy it stands down
     * (false, not cached) and the command runs unwrapped until the next exec.
     */
    private tryAcquireControl;
    /**
     * Take one control-lane slot, queueing FIFO for it when the lane is full.
     * Used by group kills / execControl: these must never be refused, so they wait
     * up to {@link CONTROL_WAIT_MS} rather than open a channel past `MaxSessions`.
     */
    private acquireControl;
    /** Hand a control-lane slot to the longest-queued kill, or give it back. */
    private releaseControl;
    /** Reject every queued control waiter of one alias and forget its lane row (called by `drop`). */
    private rejectControlWaiters;
    /**
     * Whether this alias offers a util-linux-style `setsid --wait` — the only
     * shape that both detaches the command into its own session AND reports its
     * exit code (p2/ssh-proc.ts:7-21 learned that plain `setsid` double-forks and
     * the channel then reports the wrapper's exit 0, which would turn every exit
     * fact into fiction). The probe also verifies status propagation, so a broken
     * setsid fails it instead of quietly corrupting exit codes.
     *
     * Probed once per alias: the probe is a whole extra channel, and exec is the
     * hot path (SCM polling, search, agent tools). A remote without a compatible
     * setsid keeps the pre-existing behaviour, where a timeout can only close the
     * channel, and says so in the log.
     *
     * The capability is a property of the HOST, not of one link, so the probe may
     * ride any pooled connection: a monitor sample probes over its own dedicated
     * connection instead of waking the shared one (otherwise "monitoring only"
     * would still dial a second connection per host on the first sample).
     *
     * Only SUCCESS is remembered. A failed probe means "this host has no
     * setsid OR this one call did not get through", and folding the second case
     * into the first would be permanent: a single transient blip — a dropped
     * connection, a 15 s probe timeout on a slow link — would silently switch the
     * alias to the unwrapped path for the rest of the process, i.e. quietly
     * disable the kill this wrapper exists to perform. Every other backoff in
     * this codebase retries rather than blacklisting; so does this one now.
     */
    private supportsSetsid;
    /** The one-shot `setsid` probe, under the control lane (non-blocking). */
    private probeSetsid;
    /** Hold the connection against idle eviction (balanced by release). */
    private hold;
    private holdIn;
    private release;
    /**
     * Count one SSH channel that is now open on a pooled connection, and give the
     * number back when the channel closes.
     *
     * `held` is NOT this number (see `Pooled.channels`): a jump tunnel pins the
     * jump host twice for its single channel, and `stats()` reports both, so the
     * monitor page never prints a hold count as a channel count. The close listener
     * mutates the entry OBJECT it was registered on, so a channel that outlives its
     * entry cannot decrement the counter of a successor entry.
     *
     * The entry is looked up when the channel is COUNTED, so a session that answers
     * pathologically late (after `drop()` and a fresh dial) is charged to the
     * successor entry and given back when it closes. Accepted: the window needs a
     * reply that outlives a host edit, the number is diagnostic, and the pair is
     * still symmetric (one increment, one decrement).
     */
    private countChannel;
    /**
     * Give one connection hold back.
     *
     * Holds are attributed to the OLDEST outstanding entry of this (map, alias),
     * not blindly to `map.get(alias)`: `drop()` and a link close evict a `Pooled`
     * entry while operations still hold it, and a successor entry for the same
     * alias starts at zero. Retired entries stay on a small ledger until their
     * holds drain (see `evictFrom`), so an old holder's release decrements the old
     * entry (or an older one), never the successor's count — a successor's hold
     * can only be decremented by a release after every older hold is gone, so it
     * can never be undercounted (and idle-evicted while a user still holds it).
     */
    private releaseIn;
    /** Arm the 30-minute idle eviction for an entry with no live holds. */
    private armIdle;
    /** Remember an entry evicted while operations still held it (see `releaseIn`). */
    private rememberRetiredHold;
    /** The oldest retired entry of this (map, alias) that still has an outstanding hold. */
    private oldestRetiredHold;
    /** Remove a drained retired entry from the ledger. */
    private dropRetiredHold;
    private acquire;
    /** `acquire` for the dedicated PTY connection map. */
    private acquireShell;
    /**
     * `acquire` for the dedicated port-forward connection map.
     *
     * `quiet`: a dedicated forward connection is an OPTIMIZATION. If the server
     * refuses it (MaxStartups, `MaxSessions`, a per-source limit) the forward still
     * works over the shared connection, so the shared link is healthy — painting
     * the connection chip red here would send the user to debug a network that is
     * fine (and `forwardOut` reports the rule's own error separately).
     *
     * The dial also gets its OWN short budget ({@link FORWARD_DEDICATED_BUDGET_MS}):
     * a server that silently drops the extra connection would otherwise make every
     * forward channel wait the full connect watchdog before falling back. The
     * abandoned dial keeps running — if it eventually succeeds the connection is
     * pooled and the next channel uses it; its failure is already handled inside
     * `acquireIn`.
     */
    private acquireForward;
    /**
     * Take the connection a FILE operation should ride: the dedicated SFTP one,
     * else the shared one (recorded as the fallback).
     *
     * Same three-part shape as the PTY/forward precedents, for the same reasons:
     *
     * 1. `quiet` on the dial — a dedicated connection is an optional isolation, so
     *    the server refusing it (MaxStartups, a per-user limit) says nothing about
     *    the shared link and must not paint the connection chip red.
     * 2. A short own budget ({@link SFTP_DEDICATED_BUDGET_MS}) — browsing is one
     *    request per folder, so waiting out the 45 s connect watchdog before falling
     *    back would freeze the explorer. The abandoned dial keeps running: if it
     *    eventually succeeds the connection is pooled and the next request uses it.
     * 3. A cooldown ({@link SFTP_DEDICATED_BLOCK_MS}) — without it every browse
     *    request would pay that budget again. A success or `drop()` clears it.
     *
     * The shared fallback's own dial failure is NOT quiet (it is a real link
     * failure and `acquire` reports it as one).
     */
    private acquireSftp;
    /** The pooled map behind a lane: the dedicated SFTP connection, or the shared one. */
    private laneConns;
    /** The channel budget behind a lane: each connection has its own `MaxSessions`. */
    private laneSlots;
    /**
     * Is this alias's dedicated SFTP connection in its short cooldown?
     *
     * Expired entries are dropped eagerly so the map cannot grow per alias forever.
     */
    private sftpCoolingDown;
    /** Park the dedicated SFTP connection for one alias and log the downgrade, once. */
    private blockSftp;
    /** Log one alias's file-operation downgrade to the shared connection, once. */
    private noteSftpFallback;
    private acquireIn;
    /** Evict ONE alias from ONE map (host removal drops both maps explicitly). */
    private evictFrom;
    /**
     * The ssh2 client factory.
     *
     * A seam, not a preference: `dial` is the only place that has to react to
     * "connect emitted close but never error", and a fake client is the only way a
     * self-check can produce that shape without a real server. Production never
     * overrides it.
     */
    private makeClient;
    /**
     * Open the transport `alias`'s configured route requires, WITHOUT dialing SSH.
     *
     * This is the part of {@link dial} that turns a `ResolvedProxy` decision into a
     * socket: nothing for a direct route, a tunnel socket for a proxy, and a
     * `direct-tcpip` channel riding the jump host's pooled connection for a jump.
     * Extracted so a SECOND ssh2 dialer — p2's helper transport, which owns its own
     * `Client` — takes exactly the same route instead of a bare direct connection
     * (otherwise a host reachable only through a proxy or jump host answers exec and
     * SFTP but fails every file/Git fast path).
     *
     * `route` may be passed in when the caller has already resolved it and needs the
     * decision for its own purposes (`dial` reports the egress it settled on): the
     * default resolves it from the store.
     *
     * The returned `release` is IDEMPOTENT and belongs to the caller: it tears down
     * the tunnel (destroys the proxy socket / closes the channel and gives the jump
     * host's hold back). It must be called exactly once by whoever owns the socket —
     * on failure, on close, and on dispose. A direct route has nothing to release,
     * so it gets a no-op.
     */
    private openRoute;
    /**
     * The routed transport for `alias`, for a caller that dials its OWN ssh2 client.
     *
     * Same decision, same error layering (`proxy auth failed: …`, `jump host "x"
     * failed: …`), same socket as a pooled connection would ride — p2's helper
     * transport uses this so "reachable only through the jump host" stops meaning
     * "exec works, files do not".
     *
     * **The caller owns the result**: when `sock` is set, ssh2 must be given `{ sock }`
     * and NOT `host`/`port` (both together let ssh2 choose between dialing the target
     * itself and riding the tunnel). `release` must be called exactly once — on
     * failure, on the connection's close, and on dispose — or the jump host's hold
     * leaks and the proxy socket stays open.
     */
    openRoutedSocket(alias: string): Promise<RoutedDial>;
    /**
     * Open one SSH connection, through whatever route the store resolves.
     *
     * Three routes, and only the first is the pre-proxy code path:
     * - `direct`: unchanged (`host` / `port` in the connect config);
     * - `proxy`: the proxy module builds the tunnel and ssh2 rides the returned
     *   socket (`sock`), so `host`/`port` are deliberately omitted (ssh2 ignores
     *   them when `sock` is present);
     * - `jump`: the tunnel is a `direct-tcpip` channel on the JUMP host's pooled
     *   connection, held for as long as the client lives. Its close/error handlers
     *   close that channel and give the hold back — a leak here would pin the jump
     *   host's connection forever.
     *
     * Every failure is a DIAL failure, so it keeps the existing `markError`
     * semantics; only the message is layered, so the user can tell which hop broke:
     * `proxy auth failed: …`, `proxy refused: …`, `jump host "x" failed: …`.
     *
     * `report` receives the route this dial ACTUALLY settled on, once and only on
     * success — a caller that asked "did this go through the jump host?" must not
     * be answered from a configuration that may have changed since. It is a
     * callback rather than a wider return type so the seam keeps returning the
     * `Client` the existing callers (and gates) hand around.
     */
    private dial;
}
/**
 * Append to a capped stream: keep at most `cap` characters and, once the
 * stream passes it, end with a marker naming that cap. The default is the
 * historical 2 MiB {@link OUTPUT_CAP}; callers raise it per exec via
 * {@link ExecOptions.maxOutputBytes}.
 */
export declare function appendCapped(current: string, chunk: string, cap?: number): string;
