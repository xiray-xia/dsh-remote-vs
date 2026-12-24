/**
 * Typed fetch wrapper over the /api/dsh-remote JSON API (full P0 surface).
 */
import { type GitBranch, type GitCommit, type GitShow, type GitStatus, type HelperAvailability, type ImportReport, type RemoteChangesDiff, type RemoteChangesSummary, type RemoteConnectionStatus, type RemoteDeployState, type RemoteExecResult, type RemoteFileEntry, type RemoteForwardRequest, type RemoteForwardState, type RemoteHostProxySetting, type RemoteHostSummary, type RemoteListenPortsResult, type RemoteProcessKillResult, type RemoteProcessesResult, type RemotePluginMeta, type RemotePoolStatsResult, type RemoteProbe, type RemoteProxySettingsPatch, type RemoteProxySettingsView, type RemoteRead, type RemoteRoutingStatus, type RemoteTimeouts, type RemoteTransferProgress, type RemoteTransferResult, type RemoteViewSettings, type RemoteWorkspaceBinding, type RemoteWriteConflict, type RemoteWriteResult } from '../protocol.ts';
export declare class RemoteApiError extends Error {
    readonly status: number;
    /**
     * The request failed because the SSH link did, not because the remote said no.
     *
     * Carried as a flag because the message can be REWRITTEN to a localized
     * sentence for repeat failures; classification must survive that rewrite so
     * callers (toast quieting, offline banners) keep treating it as transport.
     */
    transport?: boolean;
    /**
     * The operation ran out of its budget; the link itself was not proven bad.
     *
     * Set from the Host's `code: 'deadline'`. It keeps classification honest: one
     * slow request (a huge directory, an 8 MiB read on a thin link) must not flip
     * the chip to "connection error" or downgrade the editor to read-only, while
     * the operation still fails for the user with its readable reason.
     */
    deadline?: boolean;
    /**
     * The remote file moved on since the version this buffer was based on.
     *
     * Carried as DATA, not prose: the editor has to offer overwrite / reload /
     * see-the-difference, and that needs what is there now (`mtime`, `size`)
     * without another round trip. The status is 409 for exactly this case — a
     * plain 502 would read as "the host failed", which is the opposite of what
     * happened (the Host successfully protected the file).
     */
    conflict?: RemoteWriteConflict;
    /**
     * The Host's own words, kept when the message was rewritten for the user.
     *
     * Today only the loopback fence's `403 forbidden: loopback-only` takes this
     * path (see `loopbackFenceMessage`): the readable sentence explains what to do,
     * while this keeps the exact server string for diagnostics and logs.
     */
    detail?: string;
    constructor(status: number, message: string);
}
/**
 * Per-request scheduling options (the channel lives in `request-gate.ts`).
 *
 * Every call site that does NOT pass them keeps the pre-gate behaviour: a
 * foreground request that starts immediately and never waits.
 */
export interface RequestOptions {
    /**
     * Run this request on the BACKGROUND channel.
     *
     * Only repository-wide git walks use it (see `scm/actions.ts`): they can take
     * minutes on a large tree, and a workspace switch must not make the directory
     * listing queue behind them for a connection. Background requests start only
     * while no foreground request is in flight, one at a time.
     */
    background?: boolean;
    /**
     * Cancels the request: a queued background entry leaves the queue, and a
     * request that already started is aborted at the fetch.
     */
    signal?: AbortSignal;
    /**
     * Client-side deadline for THIS request, in milliseconds (audit S-10).
   *
     * Bounds the fetch itself, combined with `signal` (either one cancels).
     * Call sites whose SERVER budget is known and long (git commands, file
     * reads, archive runs, a helper push) pass their server budget PLUS the
     * pre-budget allowance here via `clientDeadlineForServerBudget`, so the
     * default foreground tier below never SHORTENS them. Absent means:
     * foreground requests get the path-tier default, while background requests
     * (the long git walks) keep waiting on the caller's signal alone — their
     * bound is the caller's own settle deadline.
     */
    timeoutMs?: number;
}
/**
 * Client deadline for a server-side budget that begins only after the pool
 * queued for a slot and (on a cold host) dialed. Exported so a client call
 * site that wraps a server budget itself uses the same arithmetic.
 *
 * @param serverBudgetMs - the budget the Host starts once the operation runs.
 * @param extraPreBudgetMs - operation-specific setup (setsid probe, SFTP open).
 */
export declare function clientDeadlineForServerBudget(serverBudgetMs: number, extraPreBudgetMs?: number): number;
/**
 * Client deadline for one exec: slot queue + cold dial + the one-time setsid
 * probe. Exported so the client's outer `withDeadline` guards (store /
 * EditorPane) use the same arithmetic as the `api.exec` call they wrap.
 */
export declare function execClientDeadlineMs(timeoutMs: number): number;
/**
 * Heartbeat interval of the exec-stream route (`: ping` SSE comments).
 * Mirrored here because the client cannot import the route constant.
 */
export declare const EXEC_STREAM_HEARTBEAT_MS = 15000;
/**
 * Client idle deadline for one streaming exec (audit D2-09).
 *
 * The route heartbeats every 15 s and the command itself carries the real
 * `timeoutMs` budget server-side, so an absolute client deadline derived
 * from that budget would either duplicate the server's (better-classified)
 * timeout or kill a legitimately long, live stream. What the client must
 * bound is SILENCE: no data and no heartbeat means the Host/socket is gone
 * (TCP half-open, wedged host loop) and no exit frame will ever arrive.
 * Six missed heartbeats (90 s) is generous against jitter yet finite;
 * the padded exec deadline caps it for tiny budgets.
 */
export declare function execStreamIdleTimeoutMs(timeoutMs: number): number;
/**
 * Client deadline for one SFTP operation: slot queue + cold dial + session
 * open. Exported for the outer `withDeadline` guards around file reads.
 */
export declare function sftpClientDeadlineMs(timeoutMs: number): number;
/**
 * Default client-side wait for one FOREGROUND request with no explicit budget
 * (audit S-10; arithmetic re-derived for S-14).
 *
 * The client deadline is a backstop, never the primary limit: the server's
 * own (better-classified) error must win, so each tier is the server budget
 * plus the pre-budget allowance above. Before this, a foreground fetch could
 * sit in `request-gate`'s foreground count for the whole SERVER budget and
 * starve every background git walk behind it — background work only pumps
 * while `foregroundCount === 0` — so a tier must still exist, just one that
 * cannot pre-empt a legitimate server budget:
 *
 * - exec without a caller budget: pool exec default 60 s → 180 s here;
 * - files: SFTP callback 60 s after its session open → 225 s
 *   (the editor READ path and file WRITE pass their own explicit budgets);
 * - changes: a diff can read worktree and then the HEAD side (2 × 60 s plus
 *   the 5 s watchdog) → 130 s base → 235 s here;
 * - everything else (status/hosts polls, local reads, bounded 15–50 s
 *   probes such as keygen/deployProbe): 180 s backstop for a cold dial + queue.
 *
 * Long user-initiated operations that are not on these paths (archive
 * compress/extract at a 600 s server budget, a helper push) pass an explicit
 * `timeoutMs` at their call sites below instead of inheriting a tier.
 */
export declare function foregroundDeadlineMs(path: string): number;
/** Query for one remote terminal socket. */
export interface TerminalSocketQuery {
    alias?: string;
    session?: string;
    cols: number;
    rows: number;
}
/**
 * Origin the remote terminal socket dials.
 *
 * `dsh web` serves the app from the Host itself, so `location` already names the
 * Host. DSH Desktop serves the app from `dsh-app://app` and forwards HTTP to its
 * own loopback Host, publishing that Host's origin as
 * `__DSH_TRANSPORT__.streamBaseUrl` (the shell also attaches the Host cookie to
 * `ws://127.0.0.1/*` handshakes). Prefer a published origin; without one keep
 * the page origin, which is exactly the pre-Desktop behaviour.
 */
export declare function terminalSocketBase(): string;
/** Absolute socket URL for one remote terminal, resolved against `base`. */
export declare function terminalSocketUrl(params: TerminalSocketQuery, base?: string): string;
/** Apply the Host-provided pair (clamped; a malformed answer keeps defaults). */
export declare function configureTimeouts(value: unknown): RemoteTimeouts;
/** Current per-git-command timeout in milliseconds. */
export declare function gitTimeoutMs(): number;
/** Current per-file-read timeout in milliseconds. */
export declare function fileReadTimeoutMs(): number;
/** Progress of one upload, in bytes as the browser reports them. */
export interface UploadProgress {
    loaded: number;
    total: number;
}
/**
 * Upload one file's bytes to an absolute remote path.
 *
 * XHR rather than `fetch`: only XHR reports UPLOAD progress, and a drag & drop
 * of a large file with no feedback is indistinguishable from a hang (the same
 * lesson the git timeouts taught). The body is the raw bytes — the host route
 * streams them into SFTP, so neither side buffers the whole file.
 *
 * @param options.alias - host alias.
 * @param options.path - absolute remote destination path.
 * @param options.blob - the file to send.
 * @param options.overwrite - replace an existing file (the route answers 409
 *   with `status === 409` otherwise, which the caller resolves per batch).
 * @param options.signal - cancels the transfer.
 * @param options.onProgress - called as the browser flushes body bytes.
 * @returns the byte count the host wrote.
 */
export declare function uploadFile(options: {
    alias: string;
    path: string;
    blob: Blob;
    overwrite?: boolean;
    signal?: AbortSignal;
    onProgress?: (progress: UploadProgress) => void;
}): Promise<{
    size: number;
}>;
export interface HostForm {
    alias: string;
    host: string;
    port: number;
    user: string;
    auth: {
        kind: 'key' | 'password';
        keyPath?: string;
        passphrase?: string;
        password?: string;
    };
    description?: string;
    tags?: string[];
    /**
     * How this host reaches the network (see `RemoteHostProxySetting`).
     *
     * Absent means "no opinion": a create then keeps the profile default, and an
     * update keeps whatever the host already had — which is what makes the field
     * backward compatible with a Host that never heard of it.
     */
    proxy?: RemoteHostProxySetting;
}
export interface PushReportView {
    alias: string;
    probe: RemoteProbe;
    action: 'pushed' | 'skipped-same' | 'failed';
    detail: string;
}
/** Record one landed remote write (see {@link remoteWriteSequence}). */
export declare function noteRemoteWrite(): void;
/** The counter a cached listing must match to still be considered fresh. */
export declare function remoteWriteSequence(): number;
/**
 * Does this remote command change the working tree?
 *
 * Exported so the gate can drive it directly: the SCM verbs do not pass through
 * `api.fileOp`, so this predicate is the only thing that makes discard/checkout/
 * stash invalidate the quick-open index at all.
 */
export declare function execChangesWorktree(command: string): boolean;
/**
 * Which HOST channel budget a command spends (see `api.exec`).
 *
 * The host keeps three budgets on the shared connection: the default exec one,
 * `network` for `git fetch/pull/push/sync` (they can hold a channel for the whole
 * 20-minute network timeout) and `git` for git commands — the reads
 * (`git status/diff/log` and the ledger's scans, 300 s by default) and the local
 * writes (commit / stage / discard / branch verbs). Both of those used to park an
 * exec slot for minutes, which is what starved the monitor, the process panel and
 * the agent tools.
 */
export type ExecLane = 'exec' | 'network' | 'git';
export declare const api: {
    getHosts: () => Promise<RemoteHostSummary[]>;
    createHost: (payload: HostForm) => Promise<RemoteHostSummary>;
    updateHost: (alias: string, patch: Partial<HostForm>) => Promise<RemoteHostSummary>;
    deleteHost: (alias: string) => Promise<{
        ok: boolean;
    }>;
    /**
     * Explicitly trust a changed host key after the user checked the new
     * fingerprint (S-01). The Host only accepts `changed` issues whose `now`
     * matches this fingerprint; corrupt/unreadable pins are refused there.
     */
    acceptHostKey: (alias: string, fingerprint: string) => Promise<{
        ok: boolean;
    }>;
    testHost: (alias: string, opts?: RequestOptions) => Promise<{
        ok: boolean;
        error?: string;
        durationMs: number;
    }>;
    /** Per-alias SSH connection health (Host pool's view; this is a local poll). */
    connectionStatus: () => Promise<RemoteConnectionStatus[]>;
    bootstrap: (alias: string) => Promise<{
        alias: string;
        keyPath: string;
        flipped: boolean;
        detail: string;
    }>;
    fileOp: {
        list: (alias: string, path: string) => Promise<RemoteFileEntry[]>;
        stat: (alias: string, path: string) => Promise<RemoteFileEntry>;
        read: (alias: string, path: string) => Promise<RemoteRead>;
        /**
         * Write one file, optionally guarded by the version it was based on.
         *
         * `guard` is the save-conflict lock: the Host refuses (409, `code:
         * 'conflict'`) when the remote file no longer matches, and the caller gets a
         * `RemoteApiError` carrying `conflict`. Omitting it keeps the old
         * unconditional write, which is what every programmatic caller wants.
         */
        write: (alias: string, path: string, content: string, guard?: {
            expectMtime?: number;
            expectSize?: number;
        }) => Promise<RemoteWriteResult>;
        mkdir: (alias: string, path: string) => Promise<{
            ok: boolean;
        }>;
        rm: (alias: string, path: string, recursive: boolean) => Promise<{
            ok: boolean;
        }>;
        rename: (alias: string, from: string, to: string) => Promise<{
            ok: boolean;
        }>;
    };
    /**
     * Compress a selection into one `.tar.gz`, on the remote host.
     *
     * The archive lands beside the selection and never replaces an existing file:
     * the host picks a free name (`x (1).tar.gz`) and answers with it, so the
     * caller never has to guess where the result went.
     */
    compress: (alias: string, paths: string[] | string) => Promise<{
        ok: true;
        archive: string;
    }>;
    /**
     * Extract one `.tar.gz` into a directory beside it.
     *
     * The host ALWAYS derives the destination from the archive name (see
     * `extractDirOf`), which keeps a foreign archive from scattering its members
     * over the current directory. `confirm` is sent only after the user agreed
     * to write into an existing REAL directory: the host re-inspects the
     * destination on that request too, answers 409 `confirm-required` without
     * the flag, and refuses a symlink outright.
     */
    extract: (alias: string, path: string, options?: {
        confirm?: boolean;
    }) => Promise<{
        ok: true;
        into: string;
    }>;
    /**
     * Where `extract` WOULD put this archive, without extracting it.
     *
     * The confirmation prompt has to name the real destination, and the client
     * cannot derive that itself without a second copy of the host's rules — which
     * drifts on edge names and asks about one directory while extracting into
     * another (2026-12-02 review, SHOULD).
     */
    extractTarget: (alias: string, path: string) => Promise<string>;
    /**
     * Copy a selection from the host being shown to a directory on ANOTHER host.
     *
     * The copy runs host-side, remote→remote: the files go straight from one SFTP
     * session to the other, so nothing transits this browser tab and no local disk
     * is involved. The reply names what landed, so a partial batch is reported as
     * a partial batch rather than as success.
     *
     * The route answers with an SSE stream (a cross-host copy of a real tree is a
     * minutes-long operation): `onProgress` receives the live file, byte count and
     * measured rate, and the promise settles on the final frame. Aborting
     * `signal` marks the copy cancelled host-side at its next chunk boundary.
     */
    transfer: (payload: {
        sourceAlias: string;
        targetAlias: string;
        into: string;
        sources: Array<{
            path: string;
            isDir: boolean;
        }>;
        overwrite?: boolean;
    }, handlers?: {
        onProgress?: (progress: RemoteTransferProgress) => void;
        signal?: AbortSignal;
    }) => Promise<RemoteTransferResult>;
    /**
     * One remote command (`/exec`), foreground unless `opts.background` asks for
     * the git channel. Reads the SCM panel builds stay foreground; the
     * repository-wide walks pass `{ background: true }` (see `scm/actions.ts`).
     *
     * `lane` picks the HOST's channel budget, and it is a separate argument on
     * purpose: `opts` is scheduling (request gate, abort) and never reaches the
     * body, while this one is a body field the pool reads. `'network'` is for
     * `git fetch/pull/push/sync` only — those can hold a channel for 20 minutes and
     * must not spend the slots every other command waits on. Omitted means the
     * shared exec budget, i.e. what all existing callers get.
     *
     * The same `timeoutMs` also bounds the CLIENT wait at that budget + the
     * pre-budget allowance (slot queue, cold dial, setsid probe) + margin (audit
     * S-10/S-14), unless `opts.timeoutMs` already says otherwise — a caller
     * that asked the Host for a long budget (a 300 s git walk, a 20-minute
     * network verb) must not be cut short by the default foreground tier, and a
     * unary abort must never group-kill a command the Host still budgets.
     * Background execs are exempt from the conversion: their client deadline
     * would start counting at ENQUEUE time, before the gate sends them, so a
     * busy foreground could get a queued walk killed by a budget it never
     * started spending.
     */
    exec: (alias: string, command: string, timeoutMs?: number, opts?: RequestOptions, lane?: ExecLane) => Promise<RemoteExecResult>;
    /**
     * Streaming exec: the network verbs' live log.
     *
     * The route answers as SSE frames; `onData` receives decoded text while the
     * command runs, and the promise settles on the `exit` frame. An aborted
     * `signal` cancels the remote process group on the host side (the route acts
     * on the closed response), so a cancel button can actually stop a push.
     *
     * `lane` marks the HOST budget exactly like `api.exec`'s fifth argument
     * (`'network'` for fetch/pull/push, `'git'` for git commands). It is a body
     * field, kept in this handlers bag because that bag IS the options object this
     * call already has (a fifth positional would read as `timeoutMs`). The older
     * `network: true` spelling is still accepted and means `lane: 'network'`, so a
     * caller written before the third budget keeps working.
     */
    execStream: (alias: string, command: string, timeoutMs: number, handlers: {
        onData?: (stream: "out" | "err", text: string) => void;
        signal?: AbortSignal;
        lane?: ExecLane;
        /** @deprecated use `lane: 'network'` */
        network?: boolean;
    }) => Promise<RemoteExecResult>;
    getWorkspaces: () => Promise<{
        workspaces: RemoteWorkspaceBinding[];
    } & RemoteRoutingStatus & RemotePluginMeta>;
    createWorkspace: (payload: {
        name: string;
        alias: string;
        remotePath: string;
        roots?: string[];
    }) => Promise<{
        workspace: RemoteWorkspaceBinding;
        aliasPath: string;
        aliasRoots?: Record<string, string>;
    }>;
    /** Materialize an unowned alias dir for a remote directory (Edit-workspace dialog flow). */
    materializeRoot: (alias: string, remotePath: string) => Promise<{
        aliasPath: string;
        dirName: string;
    }>;
    /** Replace a binding's root list (primary first and immutable). */
    updateWorkspaceRoots: (id: string, roots: string[]) => Promise<{
        workspace: RemoteWorkspaceBinding;
        aliasRoots?: Record<string, string>;
    }>;
    deleteWorkspace: (id: string) => Promise<{
        ok: boolean;
    }>;
    /**
     * Current working directory of one live session, for click resolution.
     *
     * A model quotes files relative to where it actually worked; the workspace
     * root alone misses that (see `remote-file-open-target.ts`). Unknown or
     * non-live sessions answer `undefined` and the caller keeps the root base.
     */
    sessionCwd: (sessionId: string) => Promise<{
        cwd?: string;
    }>;
    /**
     * What one live session changed on its remote host.
     *
     * `list` is cheap — the host already holds the ledger — so the dock polls it;
     * `diff` costs one remote git run per file, so it is fetched only when a file
     * is opened for review.
     */
    changes: {
        /**
         * @param force - `⟳` semantics: tracked scan now AND re-arm the slow new-file
         *   walk (expensive; a deliberate click).
         * @param trackedOnly - "user came back to the page": tracked files now, but the
         *   slow walk keeps its cadence/write-off (see `RemoteChangesListRequest`).
         */
        list: (sessionId: string, force?: boolean, repoSubdir?: string, trackedOnly?: boolean) => Promise<RemoteChangesSummary | null>;
        diff: (sessionId: string, path: string, repoSubdir?: string) => Promise<RemoteChangesDiff | null>;
        /**
         * The same comparison, but against one completed turn's close instead of
         * the session baseline (the panel's 「本轮」 scope).
         *
         * Answers `unavailable` / `stale` (with a reason) instead of hunks when the
         * host has no cached per-turn contents (or no longer retains the named
         * turn), or the file moved on after the turn — the client must fall back
         * to `diff` (session view) rather than paint lines that no longer exist.
         *
         * @param turn - absolute turn number to serve; omitted = the latest
         *   completed turn (an older host simply never sees the field).
         */
        turnDiff: (sessionId: string, path: string, repoSubdir?: string, turn?: number) => Promise<RemoteChangesDiff | null>;
    };
    setRoutingMode: (mode: "off" | "shadow" | "enforce") => Promise<"off" | "shadow" | "enforce">;
    getViewSettings: () => Promise<RemoteViewSettings>;
    /** Flat patch: unknown keys are ignored, unusable values keep the stored one. */
    setViewSettings: (patch: Partial<RemoteViewSettings>) => Promise<RemoteViewSettings>;
    /**
     * The default egress every `mode: 'inherit'` host follows.
     *
     * Answers the DEFAULTS on a fresh profile (`direct`), and a Host too old to
     * know the route answers 404 — callers treat that as "direct" and keep the
     * per-host form working (see `proxySummary`).
     */
    getProxySettings: () => Promise<RemoteProxySettingsView>;
    /**
     * Patch the default egress.
     *
     * `target: null` clears the stored endpoint; omitting it keeps the stored one
     * (so flipping to `direct` and back does not lose the address), and an empty
     * password keeps the stored secret — the browser never sees it.
     */
    patchProxySettings: (patch: RemoteProxySettingsPatch) => Promise<RemoteProxySettingsView>;
    deployStatus: (alias: string) => Promise<{
        deploy: RemoteDeployState;
        helpers: HelperAvailability[];
    }>;
    deployProbe: (alias: string) => Promise<RemoteProbe>;
    deployPush: (alias: string) => Promise<PushReportView>;
    importSshConfig: () => Promise<ImportReport>;
    importDshSsh: () => Promise<ImportReport>;
    terminalClose: (id: string) => Promise<{
        ok: boolean;
    }>;
    /**
     * Live forwards, narrowed to one host when an alias is given.
     *
     * A purely LOCAL read: the Host already holds the tunnels, so the panel can
     * poll this every few seconds without spending a single remote command.
     */
    forwards: (alias?: string) => Promise<RemoteForwardState[]>;
    /**
     * Open one forward.
     *
     * 400 = the request is not a valid rule, 409 = the local port is taken, 502 =
     * the tunnel could not be established (a refused `direct-tcpip` included) —
     * all three arrive as a `RemoteApiError` whose `message` is the Host's own
     * explanation, which is what the panel shows.
     */
    startForward: (request: RemoteForwardRequest) => Promise<RemoteForwardState>;
    /** Close one forward by its rule id. */
    stopForward: (id: string) => Promise<{
        ok: boolean;
    }>;
    /**
     * One bounded probe of the remote host's listening TCP sockets.
     *
     * Costs one remote exec, so the panel asks rarely; `tool: 'none' | 'unknown'`
     * is an honest "cannot enumerate" answer and must not be rendered as "none
     * found" (see `RemoteListenPortsResult`).
     */
    listenPorts: (alias: string) => Promise<RemoteListenPortsResult>;
    /** One bounded remote process table (per-host cache on the Host side). */
    processes: (alias: string, refresh?: boolean) => Promise<RemoteProcessesResult>;
    /** Signal one PID from the latest snapshot; the route rejects unknown PIDs. */
    killProcess: (alias: string, pid: number, signal: "TERM" | "KILL") => Promise<RemoteProcessKillResult>;
    /**
     * One host's live metrics sample.
     *
     * `refresh` bypasses the Host's few-second reuse window (manual refresh).
     * The route always answers one entry for `alias`; a host that disappeared
     * between the panel's host list and this call is a normal 404.
     */
    hostMetrics: (alias: string, refresh?: boolean) => Promise<import("../protocol.ts").RemoteHostMetrics>;
    /**
     * Live SSH pool shape of every host (connections, channels, slot occupancy).
     *
     * A purely LOCAL read of the Host's own pool — no remote command rides it, so
     * the monitor page can poll it while a section is open without spending a
     * channel. `undefined` means the Host does not know the route (404, an older
     * plugin): the caller degrades quietly instead of painting an error, the same
     * rule `proc.hostTooOld` follows for the process panel.
     */
    getPoolStats: () => Promise<RemotePoolStatsResult | undefined>;
    git: {
        status(alias: string, path: string): Promise<GitStatus>;
        log(alias: string, path: string, max: number, branch?: string, skip?: number): Promise<GitCommit[]>;
        branches(alias: string, path: string, current: string): Promise<GitBranch[]>;
        show(alias: string, path: string, ref: string): Promise<GitShow>;
    };
    terminalUrl: (params: TerminalSocketQuery) => string;
};
