/**
 * Wire contract between the host half (routes.ts) and the browser half
 * (client/api.ts). Pure types + path constants only — imported by both
 * halves, bundled into each, no runtime identity to share. The one exception
 * is {@link CONNECTION_ERROR_RE}: a pure regex constant both halves must apply
 * identically, so it lives here rather than in two drifting copies.
 */
/** API route table (all loopback-only). */
export declare const REMOTE_API: {
    readonly hosts: "/api/dsh-remote/hosts";
    /**
     * Explicit trust for a CHANGED host key (audit S-01).
     *
     * `GET /hosts` reports a pending `hostKeyIssue`; this POST accepts it only
     * with `{alias, accept: true, fingerprint}` where `fingerprint` is the exact
     * `now` value the verifier refused, the stored pin is still the recorded
     * `was`, and the host still targets the recorded endpoint. It PINS `now`
     * directly (no first-use window in which an old or third key could win the
     * race); no other request changes a pin.
     */
    readonly hostKey: "/api/dsh-remote/hostkey";
    readonly test: "/api/dsh-remote/test";
    /** Per-alias SSH connection health for the client's status indicator. */
    readonly status: "/api/dsh-remote/status";
    readonly keygen: "/api/dsh-remote/keygen";
    readonly exec: "/api/dsh-remote/exec";
    /** Streaming exec (server-sent events) for the long network verbs. */
    readonly execStream: "/api/dsh-remote/exec-stream";
    readonly files: "/api/dsh-remote/files";
    /** Streaming binary upload: raw request body, host and path in the query. */
    readonly upload: "/api/dsh-remote/upload";
    /** Streaming binary download: raw response body, host and path in the query. */
    readonly download: "/api/dsh-remote/download";
    /** Streaming directory download: a remote `tar -czf -` of the directory. */
    readonly downloadDir: "/api/dsh-remote/download-dir";
    /**
     * Streaming multi-selection download: ONE POSTed remote tar.
     *
     * The selection rides in the JSON body (`{alias, paths}`), never in the
     * query: 100 entries with ~140-char paths built a ~17 KB request line that
     * Node's default `maxHeaderSize` refused with 431 before the route ran
     * (audit S-13). The URL therefore stays bare whatever the paths are.
     */
    readonly downloadMany: "/api/dsh-remote/download-many";
    /**
     * Short-lived link for a multi-selection archive when the browser has no
     * save-file picker (N2).
     *
     * POST `{alias, paths}` validates the selection in a bounded JSON body and
     * answers `{ticket, url, expiresInMs}`; GET `?ticket=...` on this same path
     * streams the archive. That keeps the request line short (S-13) while still
     * giving the anchor-click fallback a GET URL it can hand to the browser for
     * bodies too large to buffer in the tab (audit follow-up N2).
     */
    readonly downloadManyTicket: "/api/dsh-remote/download-many-ticket";
    /** Cross-host transfer: copy a selection from one host to another's directory. */
    readonly transfer: "/api/dsh-remote/transfer";
    /** Compress a selection into a `.tar.gz`, or extract one, on the remote host. */
    readonly archive: "/api/dsh-remote/archive";
    readonly workspaces: "/api/dsh-remote/workspaces";
    /** Materialize an unowned alias dir for the native Edit-workspace dialog flow. */
    readonly materializeRoot: "/api/dsh-remote/materialize-root";
    readonly deploy: "/api/dsh-remote/deploy";
    readonly importSshConfig: "/api/dsh-remote/import-ssh-config";
    readonly importDshSsh: "/api/dsh-remote/import-dsh-ssh";
    readonly terminal: "/api/dsh-remote/terminal";
    readonly terminalClose: "/api/dsh-remote/terminal-close";
    readonly routing: "/api/dsh-remote/routing";
    /** Client view preferences (auto-open the remote page + its width share). */
    readonly viewSettings: "/api/dsh-remote/view-settings";
    /** Profile-wide proxy default (per-host overrides live on the host rows). */
    readonly proxySettings: "/api/dsh-remote/proxy-settings";
    /** Live SSH pool shape per host: connections, channels, slot occupancy. */
    readonly connections: "/api/dsh-remote/connections";
    /** Current working directory of one live session (click resolution helper). */
    readonly sessionCwd: "/api/dsh-remote/session-cwd";
    /** What one live session changed on its remote host (the review panel). */
    readonly changes: "/api/dsh-remote/changes";
    /** Local TCP forwards (`ssh -L` semantics) for the port panel. */
    readonly forwards: "/api/dsh-remote/forwards";
    /** Remote listening TCP sockets for the port panel (one bounded probe). */
    readonly listenPorts: "/api/dsh-remote/listen-ports";
    /** Live system metrics for the monitor panel (one bounded probe per host). */
    readonly metrics: "/api/dsh-remote/metrics";
    /** One bounded process table for the monitor page, plus TERM/KILL actions. */
    readonly processes: "/api/dsh-remote/processes";
    /**
     * The workbench family/session RPC (one POST, method in the body).
     *
     * Everything under it is SESSION-domain, not host-domain: the agent family of
     * the viewed session and the background jobs it owns. None of it reads the
     * remote host, so it works for a remote session exactly like for a local one —
     * the page binds no workspace and never opens SSH.
     */
    readonly workbench: "/api/dsh-remote/workbench";
};
/** Methods the {@link REMOTE_API.workbench} route answers. */
export type WorkbenchMethod = 'workbench.fleet' | 'workbench.message' | 'workbench.jobs' | 'workbench.jobsOutput' | 'workbench.jobsKill';
/**
 * Most entries one multi-selection download may archive.
 *
 * The selection rides in the POST body (see {@link RemoteDownloadManyRequest}),
 * so this bounds the archive members; the body itself is capped host-side
 * (413 past the cap), which keeps the whole request bounded without putting
 * the paths on the request line. A larger selection should download its
 * folder instead.
 */
export declare const MAX_SELECTION_DOWNLOAD = 100;
/** Body of the multi-selection download POST: the host plus every selected path. */
export interface RemoteDownloadManyRequest {
    alias: string;
    /** Absolute remote paths, at most {@link MAX_SELECTION_DOWNLOAD} of them. */
    paths: string[];
}
/** Answer of the multi-selection ticket POST: a short-lived GET link for one archive. */
export interface RemoteDownloadTicket {
    /** Opaque random token; also embedded in {@link url}. */
    ticket: string;
    /** Same-origin GET URL that streams the selected archive. */
    url: string;
    /** How long the link stays redeemable from now. */
    expiresInMs: number;
}
/** Suggested/attachment file name for one multi-selection archive. */
export declare function selectionDownloadName(count: number): string;
/**
 * `code` the archive route's 409 carries when `extract` targets an EXISTING
 * REAL directory and the request did not confirm it (`confirm: true`).
 *
 * The client shows its confirmation box and retries with the flag; the route
 * inspects the destination again on that second request. A symlink or any
 * other existing type is refused with the same status but no such code.
 */
export declare const EXTRACT_CONFIRM_REQUIRED = "confirm-required";
/** Authentication flavors a host entry may carry (P0: direct only, no jump/agent). */
export type RemoteAuthKind = 'key' | 'password';
/**
 * How one host reaches the network.
 *
 * Two levels exist on purpose: a profile-wide default (`RemoteProxySettingsView`)
 * and a per-host override. `inherit` is the default state of every existing
 * host, and the default default is `direct`, so an upgrade changes nothing.
 */
export type RemoteProxyMode = 'inherit' | 'direct' | 'proxy' | 'jump';
/** One stored proxy endpoint (secrets included: host-side only). */
export interface RemoteProxySetting {
    kind: 'http' | 'socks5';
    /** Proxy hostname or IP. */
    host: string;
    /** Proxy port. */
    port: number;
    /** Basic auth (http) / user+password (socks5). */
    username?: string;
    password?: string;
}
/** A host's proxy decision, as stored. */
export interface RemoteHostProxySetting {
    mode: RemoteProxyMode;
    /** The endpoint for `mode: 'proxy'`. */
    proxy?: RemoteProxySetting;
    /** The jump host for `mode: 'jump'` — an alias of another stored host. */
    jump?: {
        viaAlias: string;
    };
}
/** Secret-free proxy endpoint for the browser. */
export interface RemoteProxyTargetView {
    kind: 'http' | 'socks5';
    host: string;
    port: number;
    username?: string;
    /** True when a password is stored (never echoed back). */
    hasPassword: boolean;
}
/** Secret-free proxy decision of one host. */
export interface RemoteHostProxyView {
    mode: RemoteProxyMode;
    target?: RemoteProxyTargetView;
    /** Alias of the jump host, for `mode: 'jump'`. */
    jumpVia?: string;
    /**
     * Why this setting cannot be used, when it cannot.
     *
     * A jump host that names itself, a chain longer than one hop, or a jump host
     * that is itself reached through a jump is refused at dial time; saying so in
     * the host's own row beats a generic "connection failed".
     */
    problem?: string;
}
/** Profile-wide proxy default (the "upper" of the two levels). */
export interface RemoteProxySettingsView {
    defaultMode: 'direct' | 'proxy';
    target?: RemoteProxyTargetView;
}
/** Patch shape for the profile-wide proxy default. */
export interface RemoteProxySettingsPatch {
    defaultMode?: 'direct' | 'proxy';
    /** `null` clears the stored endpoint; omitted keeps it. */
    target?: RemoteProxySetting | null;
}
/** One stored host entry (the $DSH_HOME/dsh-remote.json store shape). */
export interface RemoteHostEntry {
    /** Stable, user-chosen identifier used by every operation. */
    alias: string;
    /** Hostname or IP of the target. */
    host: string;
    /** SSH port (default 22). */
    port: number;
    /** Login user. */
    user: string;
    /** Authentication. */
    auth: {
        kind: RemoteAuthKind;
        /** Absolute path to the private key for 'key' auth. */
        keyPath?: string;
        /** Passphrase for an encrypted key. */
        passphrase?: string;
        /** Password for 'password' auth. */
        password?: string;
    };
    /** Free-form note. */
    description?: string;
    /** Free-form tags. */
    tags: string[];
    /** How this host is reached (absent = `inherit`). */
    proxy?: RemoteHostProxySetting;
    /** Last deploy pipeline outcome for this host. */
    deploy?: RemoteDeployState | undefined;
    createdAt: number;
    updatedAt: number;
}
/** The destination (host/port) a changed-key refusal was observed against. */
export interface RemoteHostKeyEndpoint {
    host: string;
    port: number;
}
/**
 * Why the last dial of one host was refused on its host key (audit S-01).
 *
 * `changed` is actionable: the server presented `now` while the pinned key was
 * `was`, and the user may explicitly trust `now` through {@link REMOTE_API.hostKey}
 * after checking it. `endpoint` is the destination the refusal was recorded for:
 * an accept only succeeds while the stored pin is still `was` AND the host still
 * targets that same endpoint, and it PINS `now` immediately (no first-use window
 * in which the old key or a third key could be accepted first).
 * `corrupt` / `unreadable` are the S-03 fail-closed pin states — the pin cannot
 * be judged, so no key is trusted and there is nothing to accept; the store or
 * the host entry has to be repaired.
 */
export type RemoteHostKeyIssue = {
    kind: 'changed';
    was: string;
    now: string;
    at: number;
    endpoint: RemoteHostKeyEndpoint;
} | {
    kind: 'corrupt';
    at: number;
} | {
    kind: 'unreadable';
    at: number;
};
/** Public (secret-free) projection of an entry, safe for the browser/agent. */
export interface RemoteHostSummary {
    alias: string;
    host: string;
    port: number;
    user: string;
    auth: RemoteAuthKind;
    /** Whether the key path exists on this machine (key auth only). */
    keyReady: boolean;
    /** True when the entry was bootstrapped by this plugin (managed keypair). */
    managedKey: boolean;
    description?: string;
    tags: string[];
    /** Secret-free proxy decision; always present (mode `inherit` when unset). */
    proxy: RemoteHostProxyView;
    /**
     * Last host-key refusal recorded by the pool for this alias. Present only on
     * `GET /hosts`; the UI turns it into a red row hint with a trust action.
     */
    hostKeyIssue?: RemoteHostKeyIssue;
    deploy?: RemoteDeployState | undefined;
    createdAt: number;
    updatedAt: number;
}
/** One remote directory bound into a workspace. `roots[0]` is the primary. */
export interface RemoteRootRef {
    /** Stable id within the binding (`main` for the primary root). */
    id: string;
    /** Absolute POSIX path on the remote host. */
    path: string;
}
/** One remote workspace binding: a host plus one or more remote directories. */
export interface RemoteWorkspaceBinding {
    /** Stable id ( cuid-ish ). */
    id: string;
    /** Display name. */
    name: string;
    /** Host alias this workspace lives on. */
    alias: string;
    /**
     * Mirror of `roots[0].path` (the primary root), kept so a 0.44.x binary
     * reading this store still routes the primary root. Never set it
     * independently of `roots`.
     */
    remotePath: string;
    /** Ordered remote roots; the first is the primary and cannot change. */
    roots: RemoteRootRef[];
    createdAt: number;
}
/** P2 routing status (Phase 4 workspaces GET extension). */
export interface RemoteRoutingStatus {
    /** Live kill-switch position. */
    mode: 'off' | 'shadow' | 'enforce';
    /** Binding id -> materialized local alias dir of the primary root. */
    aliasPaths: Record<string, string>;
    /** Binding id -> root id -> materialized local alias dir. */
    aliasRoots: Record<string, Record<string, string>>;
    /** Removed alias dirs that fail closed (history kept). */
    tombstones: string[];
}
/**
 * Client view preferences: what the RIGHT PANEL does when this plugin opens it.
 *
 * Host-persisted rather than browser-local on purpose: the same user drives the
 * Web GUI and the Desktop shell, and these describe how the plugin behaves on
 * both. They are per PROFILE, not per workspace.
 */
export interface RemoteViewSettings {
    /**
     * Open this plugin's right-panel page when a session that the plugin considers
     * REMOTE first appears on screen (once per session per page load). Default off:
     * the panel is the user's space unless they asked for this.
     */
    autoOpenRemoteWorkspace: boolean;
    /**
     * Share of the frame width the right panel takes when this plugin opens it.
     * Bounded by {@link REMOTE_VIEW_WIDTH_MIN} … {@link REMOTE_VIEW_WIDTH_MAX}.
     */
    remoteWorkspaceWidthRatio: number;
}
/** The answers a fresh profile gets before anything is saved. */
export declare const REMOTE_VIEW_SETTINGS_DEFAULTS: RemoteViewSettings;
/** Narrowest useful share of the frame width (a smaller panel hides its tools). */
export declare const REMOTE_VIEW_WIDTH_MIN = 0.2;
/** Widest share the column itself allows (DSH caps the column at 70 %). */
export declare const REMOTE_VIEW_WIDTH_MAX = 0.7;
/**
 * Clamp one width share into the allowed band.
 *
 * Pure and shared by both halves: the Host validates what it stores, and the
 * browser clamps what it applies (an older Host may omit or round the field).
 */
export declare function clampViewWidthRatio(value: number): number;
/** Plugin identity (workspaces GET extension for the Settings display). */
export interface RemotePluginMeta {
    /** Version from the shipped package.json ('unknown' when unreadable). */
    version: string;
    /**
     * Effective per-operation timeouts, in milliseconds. Served so the browser
     * can apply the same numbers the Host enforces; an older Host omits it and
     * the client keeps its own (identical) defaults.
     */
    timeouts?: RemoteTimeouts;
}
/** One timeout per kind of remote round trip. */
export interface RemoteTimeouts {
    /** One git command (status/log/branches/diff over the exec route). */
    gitMs: number;
    /** One SFTP file read (editor, diff sides, document preview). */
    readMs: number;
}
/**
 * Where one SSH connection ACTUALLY left this machine.
 *
 * The user's question ("did this really go through the jump host?") cannot be
 * answered by the stored configuration: a host can be configured for a jump host
 * while a connection established BEFORE that edit is still serving. So the pool
 * reports the route of the connection it is holding, and the browser shows it on
 * the connection chip.
 *
 * `detail` is the hop itself (the target `host:port`, the proxy `host:port`, or
 * the jump host alias) and NOT a formatted sentence: the wording is UI copy and
 * therefore belongs to the localized client.
 */
export interface EgressInfo {
    kind: 'direct' | 'proxy' | 'jump';
    /** The hop: the target endpoint, the proxy endpoint, or the jump host alias. */
    detail: string;
    /** Jump route only: the alias of the host whose connection carries the tunnel. */
    viaAlias?: string;
    /** Proxy route only: whether this host or the profile default chose the proxy. */
    source?: 'host' | 'default';
    /** Proxy route only: the protocol, so the UI can name it (HTTP / SOCKS5). */
    proxyKind?: 'http' | 'socks5';
    /**
     * Set only on a CONFIGURED route whose resolution failed (a jump host that is
     * gone, a self-jump, a half-configured proxy): the reason, so the chip can say
     * why the route cannot work instead of silently reading as healthy.
     */
    problem?: string;
}
/**
 * Connection health for one host alias, as the Host's pool sees it.
 *
 * The browser never talks SSH itself, so it cannot know whether the link is up;
 * this is the Host's answer. `idle` is NOT an error: a pooled connection is
 * closed after 30 idle minutes, and the next operation dials again. `error`
 * means the last connection-level event failed (dial error, unexpected close,
 * or a transport-class operation failure) — the next operation will retry.
 */
export interface RemoteConnectionStatus {
    alias: string;
    state: 'ok' | 'error' | 'idle';
    /** A pooled SSH connection is open right now (not a health promise on its own). */
    open: boolean;
    /** Last successful dial / transport-level operation, epoch ms. */
    okAt?: number;
    /** Last connection-level failure, epoch ms. */
    errorAt?: number;
    /** Human-readable failure the client can show in the status chip. */
    error?: string;
    /**
     * The route the connection this pool HOLDS was actually opened through.
     * Present only while such a connection exists: it is evidence about a live
     * link, not about the current configuration.
     */
    egress?: EgressInfo;
    /**
     * The route the stored configuration resolves to, for an alias with no live
     * connection (what the NEXT connection would use, and the honest answer while
     * nothing is dialed). Carries `problem` when the configuration is unusable.
     */
    configured?: EgressInfo;
}
/**
 * Transport-level failure texts, shared by BOTH halves (audit S-12).
 *
 * One pattern on purpose: the Host (`pool.ts`) decides whether an operation
 * failure paints the alias red, and the browser (`client/connection.ts`)
 * applies the same rule locally to turn a failure into an immediate indicator
 * update. Two near-identical copies drifted independently; a message the two
 * halves classify differently either hides a dead link on one side or paints
 * a business error red on the other. Deliberately about the TRANSPORT, not
 * about the remote's answer: a missing file, a rejected password prompt or a
 * non-zero git exit are business outcomes. `timed out` is in here because a
 * handshake/channel deadline means the link (or the server behind it) is not
 * answering — note the CLIENT side still honours its `deadline` flag first
 * (see `isConnectionFailure` there), so an operation budget that merely ran
 * out is not classified as transport by the text alone.
 */
export declare const CONNECTION_ERROR_RE: RegExp;
/** One pool connection kind: whether it is dialed, and how many channels ride it. */
export interface RemotePoolLane {
    /**
     * The connection is fully dialed. A dial still in flight is NOT open (the pool
     * creates its bookkeeping entry before the Client exists), and every lane is
     * always present: a kind that is not dialed reports `false` here with zero
     * channels and zero rounds, so "not in use" is a value, not a missing field.
     */
    open: boolean;
    /** Channels currently open on this connection (exec sessions, SFTP sessions, PTY, tunnels). */
    channels: number;
    /** Rounds currently pinned to it (an operation in flight keeps the connection alive). */
    held: number;
}
/** Channel-slot occupancy of one budget: what is running and what is waiting behind it. */
export interface RemotePoolSlots {
    /** Operations holding a channel right now. */
    active: number;
    /** Operations queued for one (they fail after a bounded wait). */
    queued: number;
    /** How many may run at once. */
    limit: number;
}
/**
 * Live SSH pool shape of one host.
 *
 * Read-only diagnostics for the monitor page: "why is this slow" is usually one
 * of three answers — too few connections (everything shares one TCP), the channel
 * budget is full, or a queue has built up behind a stalled operation. Each is a
 * number here, so the page can show the answer instead of a hunch.
 */
export interface RemoteHostPoolStats {
    alias: string;
    /** The six connection classes the pool can hold for one host. */
    connections: {
        /** Everything that is not isolated: exec, git, helper, agent tools, short commands. */
        shared: RemotePoolLane;
        /** Interactive terminals (their own connection). */
        pty: RemotePoolLane;
        /** Local port forwards (their own connection). */
        forward: RemotePoolLane;
        /** File operations: browse, read, write, upload, download (their own connection). */
        sftp: RemotePoolLane;
        /**
         * Host-metrics sampling (its own connection, with a fallback to the shared one).
         *
         * Optional like `helper`: a Host that predates the dedicated monitor connection
         * omits the key rather than reporting a closed lane it never had. When present,
         * `channels` is the sample probe in flight and `held` pins the connection for
         * the duration of that probe.
         */
        monitor?: RemotePoolLane;
        /**
         * Agent subprocess channels: one per agent bash process, plus a streaming
         * archive download (its own connection).
         *
         * Optional like `monitor`: a Host that predates the dedicated subprocess
         * connection omits the key rather than reporting a closed lane it never had.
         * This is the lane that used to spend the shared four exec slots for the
         * whole life of every background shell.
         */
        proc?: RemotePoolLane;
        /**
         * The SSH helper (p2 transport: the file/Git fast path).
         *
         * Optional because the helper dials from `p2/worlds.ts`, not from the pool: a
         * Host that cannot report it (or has no helper deployed) omits the key rather
         * than claiming "closed". When present, `channels` is the helper's own session
         * and `held` counts the RPC calls in flight — a helper that is saturated shows
         * up here instead of looking like an idle connection.
         */
        helper?: RemotePoolLane;
    };
    /** Channel budget of the shared connection (exec sessions, plus SFTP that fell back). */
    slots: RemotePoolSlots;
    /** Channel budget of the dedicated SFTP connection (absent while it is not used). */
    sftpSlots?: RemotePoolSlots;
    /**
     * Channel budget of the NETWORK-verb lane (git fetch/pull/push/sync).
     *
     * These verbs can hold a channel for the whole network timeout (20 minutes by
     * default), so they get their own small budget instead of eating the shared
     * exec slots. Absent while no network verb is running and none is queued.
     */
    netSlots?: RemotePoolSlots;
    /**
     * Channel budget of the GIT-COMMAND lane (git status / diff / log, the session
     * ledger's own scans, and the SCM panel's local writes such as commit / stage).
     *
       * A repository-wide `git status` is the longest single command the plugin runs
       * outside the network verbs (300 s by default, 30 min at the ceiling) and it
       * shares the connection with the process panel and agent tools. Its own budget
       * keeps a slow command from spending the exec slots those poll on.
     * Absent while no git command is running and none is queued.
     */
    gitSlots?: RemotePoolSlots;
    /**
     * Channel budget of the MONITOR connection.
     *
     * Two slots, on its own connection: the steady probe plus the replacement of a
     * probe whose promise was forgotten by a host edit (the sampler's single-flight
     * means a third never happens in practice, so the budget is non-blocking). The
     * dedicated link has its own `MaxSessions` instead of the shared connection's
     * 9+1 ceiling. A sample that FELL BACK to the shared connection spends the
     * shared exec budget instead and this key is absent — the budget follows the
     * connection the sample really rides (same rule as `sftpSlots` on a fallback).
     * Absent while no monitor sample is running on the dedicated link.
     */
    monitorSlots?: RemotePoolSlots;
    /**
     * Channel budget of the SUBPROCESS connection.
     *
     * Eight long-lived channels on their own connection (an agent bash process or a
     * streaming archive download each hold one until the command ends). A channel
     * that FELL BACK to the shared connection spends the shared exec budget instead
     * and this key is absent — the budget follows the connection that really runs.
     */
    procSlots?: RemotePoolSlots;
    /** Route the shared connection was opened through, when it is open. */
    egress?: EgressInfo;
    /**
     * File operations are riding the SHARED connection right now, because the host
     * refused one of its own.
     *
     * Sticky until a dedicated connection succeeds again or the host is edited. It
     * is diagnostic, not an error: the files still work, they just lost the
     * isolation (and a browse refresh can queue behind exec again), which is
     * exactly the thing a user staring at the monitor page cannot see otherwise.
     */
    sftpFallback?: boolean;
    /**
     * Monitor samples are riding the SHARED connection right now, because the host
     * refused the dedicated one.
     *
     * Diagnostic, not an error: sampling still works, it just lost the isolation
     * (a probe can queue behind agent commands again). Sticky until a dedicated
     * connection succeeds or the host is edited.
     */
    monitorFallback?: boolean;
    /**
     * Subprocess channels are riding the SHARED connection right now, because the
     * host refused their dedicated one.
     *
     * Diagnostic, not an error: the shells still work, they just hold shared exec
     * slots again (the pre-lane behaviour), so short commands can queue behind them.
     */
    procFallback?: boolean;
}
/** Response of {@link REMOTE_API.connections}. */
export interface RemotePoolStatsResult {
    hosts: RemoteHostPoolStats[];
}
/** Remote OS probe outcome. */
export interface RemoteProbe {
    alias: string;
    ok: boolean;
    /** Raw `uname -m` (x86_64 / aarch64 / ...). */
    arch: string;
    /** Mapped helper platform (linux-x64 / linux-arm64 / macos-x64 / macos-arm64 / unknown). */
    platform: string;
    /** `uname -s`. */
    os: string;
    /** glibc version when detectable (linux). */
    libc?: string | undefined;
    /** Remote node version when installed (`node --version`), else undefined. */
    node?: string | undefined;
    /** Remote home directory. */
    home?: string | undefined;
    durationMs: number;
    error?: string | undefined;
}
/** Helper provider kinds the deploy pipeline knows. */
export type HelperKind = 'executable' | 'node-script';
/** Availability of one helper provider. */
export interface HelperAvailability {
    kind: HelperKind;
    available: boolean;
    reason: string;
    /** Locally cached builds (executable only). */
    cached?: {
        version: string;
        platform: string;
    }[];
}
/** Last deploy pipeline outcome stored per host. */
export interface RemoteDeployState {
    status: 'ok' | 'skipped-same' | 'failed' | 'not-deployed';
    /** What was pushed (P0: probe-bundle marker; P1: helper kind+version). */
    artifact: string;
    /** sha256 of the installed artifact manifest. */
    manifestHash?: string | undefined;
    detail?: string | undefined;
    /** Remote $HOME observed at push time (locates the install without re-probing). */
    home?: string | undefined;
    /** Installed helper identity (P1+ artifacts). */
    helper?: {
        kind: HelperKind;
        version: string;
        sha256: string;
        platform?: string;
    } | undefined;
    at: number;
}
/** Remote manifest installed at ~/.dsh-helpers/manifest.json. */
export interface RemoteManifest {
    version: 1;
    artifact: string;
    manifestHash: string;
    helper?: {
        kind: HelperKind;
        version: string;
        sha256: string;
        platform?: string;
    } | undefined;
    installedAt: number;
}
/** One remote directory row (SFTP). */
export interface RemoteFileEntry {
    name: string;
    /** Absolute POSIX path. */
    path: string;
    isDir: boolean;
    size: number;
    /** mtime in ms. */
    mtime: number;
    /** POSIX mode bits. */
    mode: number;
    isSymlink: boolean;
}
/** Result of one remote file read (SFTP window). */
export interface RemoteRead {
    /** File size in bytes. */
    size: number;
    /**
     * Modification time in ms — the optimistic-lock baseline for a save.
     *
     * Read with the bytes in the same SFTP round trip, so the pair describes ONE
     * version of the file. The editor stores it and sends it back on save; the
     * Host refuses the write when the remote file has a different mtime, because
     * that means someone else (an agent through the transparent route, a
     * terminal, another editor) wrote it after this buffer was loaded and
     * accepting the save would destroy their work without a word.
     */
    mtime: number;
    /** True when the content is not UTF-8 text (base64 holds the bytes). */
    binary: boolean;
    text?: string | undefined;
    base64?: string | undefined;
    /** True when size exceeded READ_CAP (content holds the first window). */
    truncated: boolean;
}
/** Result of one remote file write, including the version it left behind. */
export interface RemoteWriteResult {
    /** Bytes written. */
    size: number;
    /**
     * mtime of the NEW content in ms: the baseline for the next save.
     *
     * `null` when the post-write stat could not be read. The save still SUCCEEDED
     * (the bytes are in place), so this is not an error — it only means the next
     * save has no baseline to check and must go through unguarded. Saying so is
     * the whole point: a fabricated timestamp would make every later save of that
     * tab conflict with itself.
     */
    mtime: number | null;
}
/**
 * What one cross-host transfer did.
 *
 * `failed` is a list of formatted `path: reason` strings rather than a count:
 * a batch that copied 300 of 400 files must be able to say WHICH 100 did not
 * make it, and the client shows them verbatim.
 */
export interface RemoteTransferResult {
    /**
     * True when nothing FAILED.
     *
     * A skipped name (the destination already had it and overwrite was declined)
     * is not a failure — it is the answer the user gave. Look at `skipped` for
     * that, and at `failed` for the paths that really did not make it.
     */
    ok: boolean;
    /** Files copied in full. */
    files: number;
    /** Destination directories created (or already present). */
    dirs: number;
    /** Bytes copied across the batch. */
    bytes: number;
    /** Per-path failures/refusals, already formatted. */
    failed: string[];
    /** Files left untouched because the name was taken and overwrite was refused. */
    skipped: number;
    /** The paths those files would have written; used for the overwrite prompt. */
    skippedPaths: string[];
    /**
     * Symlinks copied as their target's CONTENT, each as `link -> target`.
     *
     * A cross-host transfer dereferences file symlinks (never descending into a
     * linked directory), so a link pointing outside the selected tree moves that
     * outside file's bytes to the destination. This list is the audit trail:
     * what arrived may not be what the link's own path suggests. Only links
     * actually COPIED are listed. Optional because an older Host does not send
     * it (the server's `TransferResult` always carries it).
     */
    dereferencedLinks?: string[];
}
/**
 * One progress frame of a running cross-host transfer.
 *
 * `bytes`/`bytesPlanned` give the bar its fill, `rate` is measured over a short
 * window (a whole-transfer average would report the handshake at the start and
 * the tail of one file at the end, never the current speed), and `current` names
 * the file on the wire so a slow copy is visibly working on something.
 */
export interface RemoteTransferProgress {
    t: 'progress';
    files: number;
    filesPlanned: number;
    dirs: number;
    bytes: number;
    bytesPlanned: number;
    /** Bytes per second, measured over the last few seconds. */
    rate: number;
    current: string;
}
/**
 * The remote file changed since the baseline the caller saved against.
 *
 * Deliberately its own shape (not a generic failure): the client has to offer
 * "overwrite / reload / see the difference" instead of showing a red toast and
 * dropping the user's edit. `mtime` and `size` describe what is there NOW, so
 * the client can say "the file changed at … and is N bytes" without another
 * round trip; both are null when the file is gone (an external delete is a
 * conflict too — saving towards it would recreate a file someone removed).
 */
export interface RemoteWriteConflict {
    mtime: number | null;
    size: number | null;
}
/** Result of one non-interactive command execution. */
export interface RemoteExecResult {
    success: boolean;
    /** Remote exit code, or null when the channel died without one. */
    exitCode: number | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    /** Wall-clock duration of the round trip in ms. */
    durationMs: number;
    /** Connection error message when the command never ran. */
    error?: string | undefined;
}
/**
 * One server-sent event of the streaming exec route.
 *
 * Used by the long network verbs (fetch / pull / push / sync) so the live git
 * output can be shown while the command is still running; the unary exec route
 * keeps serving everything that only needs the result.
 */
export type ExecStreamEvent = {
    t: 'out';
    d: string;
} | {
    t: 'err';
    d: string;
} | {
    t: 'exit';
    success: boolean;
    exitCode: number | null;
    timedOut: boolean;
    durationMs: number;
    error?: string;
};
/** Client -> server terminal frames (JSON text). */
export type TerminalClientFrame = {
    t: 'in';
    d: string;
} | {
    t: 'resize';
    cols: number;
    rows: number;
};
/** Server -> client terminal frames (JSON text). */
export type TerminalServerFrame = {
    t: 'ready';
    id: string;
} | {
    t: 'out';
    d: string;
} | {
    t: 'exit';
    code: number | null;
} | {
    t: 'error';
    message: string;
};
/** Import outcome (ssh_config / dsh-ssh.json). */
export interface ImportReport {
    imported: string[];
    skipped: {
        alias: string;
        reason: string;
    }[];
}
/** One parsed commit for the git graph. */
export interface GitCommit {
    hash: string;
    parents: string[];
    author: string;
    email: string;
    /** Author date, unix seconds. */
    date: number;
    /** Raw ref list, e.g. ["HEAD -> main", "origin/main", "tag: v1.2"]. */
    refs: string[];
    subject: string;
}
/** One changed file in git status. */
export interface GitStatusFile {
    path: string;
    /** Staged (index) status char. */
    staged: string;
    /** Unstaged (worktree) status char. */
    unstaged: string;
}
/** Parsed git status. */
export interface GitStatus {
    branch: string;
    detached: boolean;
    ahead: number;
    behind: number;
    staged: GitStatusFile[];
    unstaged: GitStatusFile[];
    untracked: string[];
    truncated: boolean;
}
/** One local branch. */
export interface GitBranch {
    name: string;
    short: string;
    upstream: string;
    /** True when this is the current HEAD. */
    head: boolean;
    /** True for a remote-tracking branch (`refs/remotes/...`). */
    remote?: boolean;
}
/** One path row of the detailed (NUL-separated) porcelain status. */
export interface GitPathStatus {
    /** Repo-relative path (the destination for renames). */
    path: string;
    /** Staged (index) status column. */
    x: string;
    /** Unstaged (worktree) status column. */
    y: string;
    /** Rename/copy source. */
    origPath?: string;
}
/** Detailed status: every entry plus the ignored half (drives tree greying). */
export interface GitStatusDetail {
    entries: GitPathStatus[];
    /** Ignored paths, as `git status --ignored=matching` reports them. */
    ignored: string[];
    /** True when the byte cap cut the listing short. */
    truncated: boolean;
}
/** One configured remote URL. */
export interface GitRemote {
    name: string;
    url: string;
    kind: 'fetch' | 'push';
}
/** One stash entry. */
export interface GitStash {
    /** `stash@{0}`. */
    ref: string;
    message: string;
    /** Unix seconds. */
    date: number;
}
/** One file row of a commit (`--name-status`). */
export interface GitCommitFile {
    /** Single letter (`R`/`C` for renames/copies); the similarity score is dropped. */
    status: string;
    path: string;
    origPath?: string;
}
/** One hunk of a unified diff, with a ready-to-apply patch body. */
export interface UnifiedHunk {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    /** Text after the `@@` marker. */
    heading: string;
    /** Raw hunk lines (leading ' ', '-', '+', '\'). */
    lines: string[];
    /** File header + hunk header + lines: exactly what `git apply` needs. */
    patch: string;
}
/** One file block of a unified diff. */
export interface UnifiedDiffFile {
    /** Destination path (source path for deletions). */
    path: string;
    oldPath: string;
    status: 'M' | 'A' | 'D' | 'R' | 'C' | 'U';
    binary: boolean;
    hunks: UnifiedHunk[];
}
/** One file the session changed, as the review panel lists it. */
export interface RemoteChangedFile {
    /** Remote absolute POSIX path — the editor opens exactly this. */
    path: string;
    /** Path relative to the session root (what the row shows), '' for an external file. */
    display: string;
    added: number;
    deleted: number;
    /** Git reported the pair as binary (`-` in --numstat). */
    binary?: true;
    /**
     * Too large to compare line by line, so the counts are unknown (0/0).
     *
     * The row still earns its place: time and size proved it moved since the
     * session baseline. Clicking it opens the file, but no hunks can be painted.
     */
    oversized?: true;
    /** Change kind from --name-status; undefined when git gave none. */
    status?: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';
    /**
     * What "undo this file" may do, decided by the HOST (the client never guesses).
     *
     * - `patch`: a real reverse patch exists — reverting restores the session
     *   baseline in one `git apply -R`.
     * - `delete`: the file is a whole-file CREATION git has a copy of (a tracked
     *   addition), so the only reverse is deleting it. Recoverable from the index,
     *   but still a destructive write, so the client must confirm it.
     * - absent: nothing can be undone — an UNTRACKED creation (git holds no copy),
     *   a binary, or a file whose bytes were withheld by the size caps.
     */
    revert?: 'patch' | 'delete';
}
/**
 * The most recent COMPLETED turn, as the review panel switches to it — the
 * DEFAULT selection of the bounded per-turn history (see
 * {@link SessionTurnSummary} / {@link RemoteChangesSummary.turns}).
 *
 * "This turn" is answered from the ledger's own turn boundaries: the host keeps
 * every listed path's text at each turn close and compares the next close
 * against it. The host retains a BOUNDED history of completed turns (the most
 * recent five, further trimmed by a patch-byte budget — eviction drops the
 * oldest first), so the panel can switch between them; anything older is gone
 * and a `turnDiff` for it answers `unavailable`. This is a short review
 * window, not a time machine: the frozen comparisons are only honoured while
 * the file on disk still matches the turn's close (the `stale` verdict).
 */
export interface RemoteChangesTurnView {
    /** Turn number the delta describes (0 = no turn has closed yet). */
    turn: number;
    /** Files this turn changed, with THIS TURN's counts (not the session total). */
    files: RemoteChangedFile[];
    added: number;
    deleted: number;
    /** Wall-clock ms when the delta was computed. */
    at: number;
    /**
     * Whether the per-file hunks behind `turnDiff` are cached.
     *
     * `false` = the turn's contents were too large for the memory budget (or the
     * file cap made attribution unreliable): the counts above are still real, but
     * clicking a row cannot paint hunks or revert. Honest degradation — the
     * alternative would be comparing the next turn against a half-updated
     * snapshot and attributing old changes to it.
     */
    cached: boolean;
    /** Why `cached` is false (shown to the user, never swallowed). */
    reason?: string;
    /**
     * This view is INCOMPLETE — and it is not "a prefix of a longer list".
     *
     * Three ways rows go missing:
     * - the file cap cut the list (`files` is the first N of the scanned paths);
     * - the previous turn's snapshot was cut by that cap, or a previous side was
     *   withheld (binary / over the read cap), so a path that cannot be compared is
     *   DROPPED instead of being guessed as a whole-file creation;
     * - the previous turn's slow scan never landed before this turn closed, so a
     *   file missing from that snapshot cannot be proven new either.
     *
     * A partial view must say so: "these rows are what this turn provably changed",
     * not "this is everything the turn changed".
     */
    truncated?: true;
    /**
     * The turn's slow scan (`git ls-files --others`) has not landed yet.
     *
     * The same turn is REBUILT when it does (`correctTurn`), so this list may still
     * grow — it is never relabelled as the next turn. When a newer turn closes
     * first, the view stops waiting and `truncated` records that it never caught
     * up.
     */
    pending?: true;
}
/**
 * One COMPLETED turn in the bounded per-turn history (newest first on the wire).
 *
 * The selector in the panel header is built from these: `turn` is the absolute
 * turn number a `turnDiff` request names, `endedAt` is when that turn's delta
 * was frozen, and `fileCount`/`added`/`deleted` describe its rows without
 * fetching anything. `files` carries the turn's frozen rows themselves (the
 * same shape as {@link RemoteChangesTurnView.files}) so switching turns never
 * needs a second op; hunks still come from `turnDiff` per file.
 *
 * Only the most recent five completed turns are retained (plus a patch-byte
 * budget that evicts the oldest first); a turn absent here is gone for the
 * rest of the session. The newest entry duplicates `turnView`'s summary data
 * on purpose: older clients keep reading `turnView` exactly as before.
 */
export interface SessionTurnSummary {
    /** Absolute turn number this entry describes. */
    turn: number;
    /** Wall-clock ms when this turn's delta was computed (its close). */
    endedAt: number;
    /** How many files the turn changed (`files.length`). */
    fileCount: number;
    /** The turn's frozen rows (this turn's counts, not the session total). */
    files: RemoteChangedFile[];
    added: number;
    deleted: number;
    /** Whether per-file hunks behind `turnDiff` are cached (see the turn view). */
    cached: boolean;
    /** Why `cached` is false, when it is. */
    reason?: string;
    /** The turn's row list is incomplete (see `RemoteChangesTurnView.truncated`). */
    truncated?: true;
}
/**
 * Body of `op: 'list'` on the changes route (the request half of
 * {@link RemoteChangesSummary}).
 *
 * The two refresh intents are separated because they cost very different things
 * on the remote:
 * - {@link RemoteChangesListRequest.force} (`⟳`) — tracked scan NOW and re-arm the
 *   slow `git ls-files --others` walk (clears its write-off). Deliberate click.
 * - {@link RemoteChangesListRequest.trackedOnly} — "the user came back to the
 *   page": tracked files now, but the slow walk keeps its cadence and its
 *   written-off verdict. Focus events repeat every few seconds; re-arming an 11s
 *   (cold: minutes) walk on each one would multiply the remote load.
 */
export interface RemoteChangesListRequest {
    op: 'list';
    sessionId: string;
    force?: true;
    trackedOnly?: true;
    /** Repository directory from the Source Control panel ('' = the session root). */
    repoSubdir?: string;
}
/**
 * What one session changed on its remote host since the session's baseline.
 *
 * The baseline is the content of every file git already reported as dirty when
 * the ledger first looked, so the list answers "what did this session touch"
 * rather than "what is uncommitted" — the difference matters when the working
 * tree already carried user edits before the session started.
 */
export interface RemoteChangesSummary {
    /** Remote host alias the session is routed to. */
    alias: string;
    /** Remote absolute root the `display` paths are relative to. */
    root: string;
    /** Highest turn recorded (0 while only the baseline exists). */
    turn: number;
    files: RemoteChangedFile[];
    added: number;
    deleted: number;
    /** Wall-clock ms when this summary was last recomputed. */
    at: number;
    /**
     * More files than the cap: `files` is truncated and so are `added` / `deleted`.
     *
     * The totals are summed from the rows that made it into `files` (the cost of
     * counting the rest is a read per path), which is why the panel says "N files
     * changed" about a subset and must not present the counts as whole-tree
     * totals.
     */
    truncated?: true;
    /**
     * Directory names the new-file scan was told to skip (build output, caches).
     *
     * Present only when the exclusion ran, and listed rather than merely applied:
     * a file the user expected to see must never be missing without a reason. The
     * SCM panel stays the surface that shows every path.
     */
    excludedDirs?: string[];
    /** A scan is running right now (the slow one counts); the list will refresh. */
    pending: boolean;
    /** Why this session has no ledger (local session, no git, timeout, …). */
    unavailable?: string;
    /**
     * The last completed turn's delta, when the host computed one.
     *
     * Optional on purpose: an older host (or a session with no closed turn yet)
     * omits it and the panel stays on the session-cumulative view it has always
     * shown. A client that does not know the field ignores it.
     */
    turnView?: RemoteChangesTurnView;
    /**
     * The bounded history of completed turns, newest first — the newest entry is
     * the same turn `turnView` describes.
     *
     * Optional for the same reason as `turnView`: an older host (or a session
     * with no closed turn yet) omits it and the panel shows only the latest
     * turn. `turnDiff` accepts a `turn` naming one of these; a number that is
     * not retained answers `unavailable` instead of guessing.
     */
    turns?: SessionTurnSummary[];
}
/** One file's whole-session comparison, ready for editor decorations. */
export interface RemoteChangesDiff {
    /**
     * `unavailable` / `stale` belong to the per-turn comparison only.
     *
     * - `unavailable`: the host has no cached per-turn hunks for this session
     *   (memory budget, file cap, or no completed turn) — `reason` says which;
     * - `stale`: the file changed after the turn closed, so the cached comparison
     *   no longer describes what is on disk; the client falls back to the
     *   session-cumulative view instead of painting wrong lines.
     *
     * The whole-session `diff` never returns them, so a client that switches on
     * the old three kinds keeps working unchanged.
     */
    kind: 'text' | 'binary' | 'missing' | 'unavailable' | 'stale';
    /** Remote absolute POSIX path. */
    path: string;
    display: string;
    /** Text hunks (empty for binary/missing). */
    hunks: UnifiedHunk[];
    /**
     * The WHOLE file as one reverse-applicable patch (`git apply -R`).
     *
     * One write instead of one per hunk, which is what "revert everything this
     * session did to this file" needs. Empty when the reverse is not expressible
     * as a patch (see `RemoteChangedFile.revert`), which is the fail-closed answer
     * the client must not try to build itself.
     */
    patch?: string;
    /** File status at turn end (A/M/D/…), when git reported one. */
    status?: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';
    /** The diff was cut at the byte cap: `hunks` is a prefix. */
    truncated?: true;
    /** For `unavailable` / `stale`: what happened, in words the panel can show. */
    reason?: string;
}
/** One row of the side-by-side diff projection. */
export interface DiffRow {
    id: number;
    /** Left (before) text; '' when the row has no left counterpart. */
    old: string;
    /** Right (after) text; '' when the row has no right counterpart. */
    new: string;
    oldNum: number | null;
    newNum: number | null;
    /** False when the row does not exist on the right side at all. */
    inNew: boolean;
    oldDel: boolean;
    newAdd: boolean;
    /** Index into the model's hunk list, or -1 outside every hunk. */
    hunk: number;
}
/** One hunk as the view needs it (numbers + the patch to stage/revert). */
export interface DiffHunkView {
    index: number;
    oldStart: number;
    newStart: number;
    oldCount: number;
    newCount: number;
    heading: string;
    /** Row index of the hunk's first changed line. */
    startRow: number;
    patch: string;
}
/** The full side-by-side model for one file. */
export interface DiffModel {
    rows: DiffRow[];
    hunks: DiffHunkView[];
    /** True when git reported a binary diff (no rows). */
    binary: boolean;
    /** True when the two sides are byte-identical. */
    empty: boolean;
}
/** Commit detail. */
export interface GitShow {
    hash: string;
    subject: string;
    body: string;
    stat: string;
}
/**
 * One request to forward a local TCP port to a target reachable from the
 * remote host — the port panel's manual rule and its one-click "forward this
 * discovered port" button both send exactly this shape.
 *
 * The local listener is ALWAYS bound to 127.0.0.1 (never 0.0.0.0): a forward is
 * `ssh -L`, so anything the user's machine can reach through it is what ssh -L
 * grants — exposing it on the LAN is not part of this feature.
 */
export interface RemoteForwardRequest {
    /** Host alias the tunnel runs through. */
    alias: string;
    /** Target address AS THE REMOTE HOST RESOLVES IT (`127.0.0.1` by default). */
    remoteHost: string;
    /** Target port on that address. */
    remotePort: number;
    /**
     * Requested local port, or 0/omitted to let the OS assign one.
     *
     * The panel asks for 0 by default: picking a fixed port invites EADDRINUSE
     * from whatever else the developer runs locally.
     */
    localPort?: number;
}
/** One live local forward, as the port panel renders it. */
export interface RemoteForwardState {
    /** Stable rule id (`alias|remoteHost|remotePort|localPort-as-requested`). */
    id: string;
    alias: string;
    remoteHost: string;
    remotePort: number;
    /** The port actually bound (resolved when the request asked for 0). */
    localPort: number;
    /** URL to copy / open; loopback HTTP is the overwhelmingly common case. */
    localUrl: string;
    /** `error` means the last connection attempt failed; the listener is alive. */
    state: 'listening' | 'error';
    /** Currently open TCP connections through this rule. */
    connections: number;
    /** Cumulative bytes in each direction (diagnostic, not a quota). */
    bytesIn: number;
    bytesOut: number;
    /** Last connect/bind failure, human-readable. */
    lastError?: string;
    /**
     * Which SSH connection the last successful channel used.
     *
     * `dedicated` = the host's own port-forward connection (the normal case);
     * `shared` = the server refused the extra connection, so the channel rode the
     * shared one (the forward still works, only the isolation is lost). Absent
     * until a connection has succeeded at least once — older hosts omit it too, so
     * a client must treat it as optional.
     */
    transport?: 'dedicated' | 'shared';
    startedAt: number;
}
/** One listening TCP socket on the remote host. */
export interface RemoteListenPort {
    /** Bind address exactly as the remote tool printed it (`0.0.0.0`, `::`, `*`, `127.0.0.1`). */
    addr: string;
    port: number;
    /** Process name when the remote tool revealed it (usually only own processes). */
    process?: string;
}
/**
 * The remote listening-port probe's answer.
 *
 * `tool` says what actually ran: `none` means the host has neither `ss` nor
 * `netstat` (an honest "cannot enumerate", not "no ports"), and `unknown`
 * means the probe did not answer at all. The panel must render those as an
 * explanation, never as an empty list.
 */
export interface RemoteListenPortsResult {
    tool: 'ss' | 'netstat' | 'none' | 'unknown';
    ports: RemoteListenPort[];
    /** Why the probe could not be used, when it could not. */
    error?: string;
}
/** One row of the remote process table. */
export interface RemoteProcess {
    pid: number;
    /** Parent PID; 0 on a BSD `ps aux` table that does not print it. */
    ppid: number;
    user: string;
    cpuPercent: number;
    memPercent: number;
    /** Elapsed seconds when the probe can provide them; null on BSD `ps aux`. */
    elapsedSeconds: number | null;
    command: string;
}
/**
 * The remote process probe's answer.
 *
 * `tool: 'none' | 'unknown'` means "cannot enumerate", never "no processes";
 * the monitor page must explain that instead of rendering an empty table.
 */
export interface RemoteProcessesResult {
    tool: 'gnu' | 'bsd' | 'none' | 'unknown';
    processes: RemoteProcess[];
    truncated: boolean;
    error?: string;
}
/** Result of one TERM/KILL request (the route validates the PID first). */
export interface RemoteProcessKillResult {
    ok: boolean;
    pid: number;
    signal: 'TERM' | 'KILL';
    /** Remote error text when the signal was refused. */
    error?: string;
}
/**
 * How one host metrics sample ended.
 *
 * `ok` = the probe answered and at least one metric was readable; `unknown` =
 * the command ran but could not be trusted (timeout, missing markers, a host
 * that is not Linux); `error` = the command never produced a usable answer
 * (transport failure). `null` fields inside an `ok` sample mean "this host does
 * not expose that metric" — the UI must render them as unknown, never as zero.
 */
export type RemoteMetricsState = 'ok' | 'unknown' | 'error';
/**
 * One host's live system metrics, sampled by the Host over the existing SSH
 * channel (a single bounded POSIX probe; no helper and no Python on the remote).
 *
 * `cpuPercent`, `netRxBps` and `netTxBps` are deltas over the previous sample:
 * the first sample has them null on purpose (a made-up 0% would be a lie). The
 * Host caches a sample for a few seconds, so a poll storm costs one channel.
 */
export interface RemoteHostMetrics {
    alias: string;
    state: RemoteMetricsState;
    /** Why the state is not `ok`; never empty then. */
    reason?: string;
    /** Host clock when the sample was taken (epoch ms). */
    sampledAt: number;
    /** `uname -srm` (`Linux 6.1.0 x86_64`), or null when unreadable. */
    kernel: string | null;
    cpuCores: number | null;
    cpuModel: string | null;
    ip: string | null;
    /** `/etc/os-release` PRETTY_NAME (`Debian GNU/Linux 12 (bookworm)`), when present. */
    distro: string | null;
    /** Host name from `/proc/sys/kernel/hostname`, when readable. */
    hostname: string | null;
    uptimeSeconds: number | null;
    load1: number | null;
    load5: number | null;
    load15: number | null;
    /** Busy CPU over the previous sample, 0–100. */
    cpuPercent: number | null;
    memUsedBytes: number | null;
    memTotalBytes: number | null;
    memPercent: number | null;
    /**
     * Swap usage.
     *
     * A host WITHOUT swap answers `0` for both (a real zero, shown as "no swap");
     * a host whose `/proc/meminfo` cannot be read answers null ("unknown"). The two
     * must never be collapsed: 0 % used on a host that has no swap is a different
     * statement from "we could not read it".
     */
    swapUsedBytes: number | null;
    swapTotalBytes: number | null;
    swapPercent: number | null;
    diskUsedBytes: number | null;
    diskTotalBytes: number | null;
    diskPercent: number | null;
    /** The first thermal zone in °C when the host exposes one (many VMs do not). */
    temperatureC: number | null;
    /** Receive/transmit bytes per second since the previous sample. */
    netRxBps: number | null;
    netTxBps: number | null;
    /**
     * Cumulative received/transmitted bytes SINCE BOOT (the same non-loopback
     * counter pair the rate is derived from). Deliberately not called "monthly":
     * the plugin keeps no baseline and must not claim a billing-period number.
     */
    netRxBytes: number | null;
    netTxBytes: number | null;
    /**
     * Processes the login user can see in the current PID namespace (a container
     * sees its own; a `hidepid=1/2` mount reports fewer — that is the visibility
     * rule, not a missing measurement).
     */
    procCount: number | null;
    /** Threads, from `/proc/loadavg`'s `runnable/total` pair (kernel threads included). */
    threadCount: number | null;
    /**
     * TCP sockets in use, IPv4 + IPv6 summed (`sockstat` + `sockstat6`).
     *
     * NOT `ss -t | wc -l`: the kernel's `inuse` counts every allocated socket
     * (listening included), while `ss` lists non-listening sockets only by default.
     */
    tcpCount: number | null;
    /** UDP sockets in use, IPv4 + IPv6 summed (`sockstat` + `sockstat6`). */
    udpCount: number | null;
}
/** The monitor route's answer (`alias` omitted = every configured host). */
export interface RemoteMetricsResult {
    hosts: RemoteHostMetrics[];
}
/**
 * One background job row.
 *
 * Deliberately header-only: a row never carries output. The host used to read a
 * 2 000-character preview per row on every list poll although no view rendered
 * it (removed 2026-11-04); full output is fetched on demand through
 * {@link TasksOutputResult}.
 */
export interface JobInfo {
    id: string;
    kind: string;
    title: string;
    status: 'running' | 'done' | 'failed' | 'killed' | 'unknown';
    exitCode?: number | null;
    startedAt?: number;
    endedAt?: number;
}
/** `tasks.list` result. */
export interface TasksListResult {
    /** Rows after "running first, newest next" sorting; capped at the host row limit. */
    jobs: JobInfo[];
    /**
     * True when the job list was capped: the rows keep the most relevant ones
     * (running first, then newest). Absent or false means the list is complete.
     * The host always sends the flag (false included) so a client can show
     * "list truncated" without guessing.
     */
    truncated?: boolean;
}
/** `tasks.output` result: bounded output tail of one job. */
export interface TasksOutputResult {
    text: string;
    truncated: boolean;
}
/**
 * Answer of `tasks.kill`.
 *
 * `requested` means the host asked the job's owner to stop; `already-finished`
 * means the job had already settled (a normal answer, not an error) — the UI
 * must not report "terminated" in that case (review 2026-11-04, F14).
 */
export interface TasksKillResult {
    ok: boolean;
    outcome: 'requested' | 'already-finished';
}
/**
 * Characters of one cross-agent message that a family snapshot carries.
 *
 * Lives here (not in the host-only `local/fleet.ts`) because the client needs
 * it too: it decides whether a body is worth a `tasks.message` round-trip.
 * The host also keeps a far larger CEILING for that on-demand read, so the two
 * numbers answer different questions and must not be collapsed into one.
 */
export declare const FLEET_MESSAGE_TEXT_MAX = 800;
/**
 * One bucket of the "what is in the context window" composition bar.
 *
 * The keys mirror the reference implementation's categories so the ported UI can
 * keep one colour palette: `system` / `tools` come from DSH's own
 * `contextBreakdown` projection, the five message buckets are classified from
 * the token-meter surface per event kind.
 */
export type FleetCategoryKey = 'system' | 'tools' | 'user' | 'inject' | 'skill' | 'assistant' | 'tool';
/** How one agent session is named (the label carries a different provenance). */
export type FleetLabelSource = 'name' | 'label' | 'title' | 'preset' | 'id';
/** Token accounting of one agent (disjoint provider buckets, like DSH's). */
export interface FleetUsage {
    uncachedInputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /** Sum of every bucket — the "billed tokens" figure the lane card shows. */
    total: number;
}
/** Context-window occupancy and composition of one agent. */
export interface FleetContext {
    /** Prompt size the next request would carry (provider-anchored when possible). */
    used: number;
    /** Route capacity, absent when the adapter never advertised one. */
    window?: number;
    /** `used / window` in percent with one decimal, `null` without a window. */
    pct: number | null;
    /** Composition by category, in raw tokens (not scaled to `used`). */
    parts: Record<FleetCategoryKey, number>;
}
/** One agent (session) in the formation. */
export interface FleetAgentInfo {
    /** Session id. */
    id: string;
    parentId?: string;
    /** 0 for the lead (the viewed session), 1+ for its descendants. */
    depth: number;
    /** Display name: team member name, subagent label, title or a short id. */
    label: string;
    labelSource: FleetLabelSource;
    description?: string;
    /** `lead` = the viewed session. */
    role: 'lead' | 'teammate';
    /** True for the session the sidebar is looking at. */
    isSelf: boolean;
    subagent: boolean;
    running: boolean;
    /** True when the child finished and has no live run. */
    completed: boolean;
    /** Delegation mode reported by the catalog (`continuable` = team member). */
    mode?: 'one-shot' | 'continuable' | 'external' | 'unknown';
    provider?: string;
    /** Model id of the newest selection/request. */
    model?: string;
    /** Provider id that served the model. */
    modelProvider?: string;
    reasoningEffort?: string;
    createdAt?: number;
    updatedAt: number;
    usage: FleetUsage;
    /**
     * Money cost, only when the host could price every bucket. DSH itself ships no
     * price book, so this stays absent unless the deployment provides one.
     */
    cost?: number;
    currency?: 'cny' | 'usd';
    /** Closed steps (`step/end` count) — DSH's own step definition. */
    steps: number;
    turns: number;
    /** Wall time the model and the tools were busy (sum, may overlap). */
    busyMs?: number;
    /** Wall time from the first to the last observed event. */
    durationMs?: number;
    context: FleetContext;
    /** Cross-agent traffic touching this agent. */
    counts: {
        messages: number;
        delegations: number;
        tasks: number;
    };
}
/** One cross-agent message as the timeline/event panels need it. */
export interface FleetMessageRow {
    /** Stable row key: `<to>:<seq>:<time>:<kind>`. */
    key: string;
    /** Receiving session id. */
    to: string;
    seq: number;
    time: number;
    kind: 'relay' | 'mailbox' | 'settled';
    /** Sending session id when the envelope named one. */
    from?: string;
    fromName?: string;
    text: string;
    /**
     * True when `text` is an EXCERPT of the recorded message.
     *
     * A family snapshot carries every cross-agent message of the window, so the
     * text is capped ({@link FLEET_MESSAGE_TEXT_MAX} chars on the host): measured
     * 2026-12-03, 767 of 930 real messages exceed that cap and the whole text of
     * the worst family is ~215 KB — far too much to ship on every 3 s poll. The
     * full body is read on demand through {@link TasksMessageResult}.
     */
    clipped?: boolean;
    summary?: string;
    report?: string;
    structured?: string;
    diagnostic?: string;
}
/** One delegation fact (a child session was started by its parent). */
export interface FleetDelegationRow {
    /** Stable row key: `<from>:<seq>:<to>`. */
    key: string;
    from: string;
    to: string;
    seq: number;
    time: number;
    mode: 'one-shot' | 'continuable' | 'external' | 'unknown';
    label?: string;
}
/** One shared task-board item (DSH Agent Teams `agentTeam` projection). */
export interface FleetTaskInfo {
    id: string;
    revision: number;
    subject: string;
    description: string;
    status: 'pending' | 'in_progress' | 'completed';
    ownerId?: string;
    ownerName?: string;
    blockedBy: string[];
    writeScopes: string[];
    /** True when every blocker is completed (DSH's own readiness rule). */
    ready: boolean;
    warnings: string[];
}
/** `tasks.fleet` result: one session family, ready for the formation UI. */
export interface TasksFleetResult {
    /** The viewed session id (the lead). */
    rootId: string;
    generatedAt: number;
    agents: FleetAgentInfo[];
    messages: FleetMessageRow[];
    delegations: FleetDelegationRow[];
    tasks: FleetTaskInfo[];
    /** False when the session has no Agent Teams board. */
    teamEnabled: boolean;
    /** True when any list hit a host-side cap (including the per-session message fold). */
    truncated: boolean;
    /**
     * Pre-cap number of messages, including any dropped by the per-session
     * fold cap before the family merge; omitted by older hosts (client falls
     * back to length).
     */
    messageTotal?: number;
    /** Pre-cap number of background task rows; omitted by older hosts. */
    taskTotal?: number;
    /** Soft failures (a session whose log could not be read, etc.). */
    warnings: string[];
    /** Host-side wall time spent assembling this snapshot. */
    readMs: number;
}
/**
 * `tasks.message` result: the FULL body of one cross-agent message.
 *
 * The family snapshot ships a capped excerpt per row (see
 * {@link FleetMessageRow.clipped}) because a whole family's worth of text is far
 * too much for a 3 s poll. The event inspector asks for the one body the user
 * actually opened, so the promise the UI makes (展开可读取全文) is kept without
 * inflating every poll.
 */
export interface TasksMessageResult {
    /** The row key the caller asked for (echoed for request/answer matching). */
    key: string;
    /** Full recorded text, still bounded by the host's hard ceiling. */
    text: string;
    /** True when even the full read hit that ceiling (pathological message). */
    truncated: boolean;
}
