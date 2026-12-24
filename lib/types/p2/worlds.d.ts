import { AsyncLocalStorage } from 'node:async_hooks';
import { Context } from '@deepseek-ai/cordis';
import type { FileSystem } from '@deepseek-ai/dsh-fs';
import type { ConfinedArgv, SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { type RemoteStore } from '../store.ts';
import type { RemotePool } from '../pool.ts';
import type { RemoteWorkspaceBinding } from '../protocol.ts';
import { RpcConnection, type RpcDialOpts } from './helper-rpc.ts';
import { SshProcRuntime } from './ssh-proc.ts';
export type RoutingMode = 'off' | 'shadow' | 'enforce';
export type WorldRoute = {
    kind: 'local';
} | {
    kind: 'remote';
    id: string;
    alias: string;
    aliasPath: string;
    remotePath: string;
    rootId: string;
};
/**
 * The binding a Remote-PTC run was resolved to, carried from resolve() to the
 * spawn seam (and to nested tool calls) of that same run. Several bindings
 * may mount the SAME remote root (three workspaces rooted at `/opt` on
 * three hosts): the alias spelling identifies the binding uniquely at
 * resolve time, but by spawn time only the remote spelling (`/opt`) remains,
 * which is ambiguous between them and would otherwise stay local by design
 * (see aliasFor). The runtime sets this around remoteRuntime.run(); routing
 * consults it when the bound binding itself covers the directory as a
 * candidate — breaking a tied longest set, or preferring the run's own root
 * over a longer nested binding under it. It never applies to a path the
 * bound binding does not cover. Empty outside Remote-PTC runs. Two boundaries: the
 * tie-break is reachable only where containsRemote is (win32 hosts; on
 * other hosts the candidate set is always empty), and async work detached
 * from inside a run keeps the binding for its lifetime — inherent to ALS
 * capture, accepted because a detached task outliving its run is already
 * outside the routing contract.
 */
export declare const ptcBindingContext: AsyncLocalStorage<{
    kind: "remote";
    id: string;
    alias: string;
    aliasPath: string;
    remotePath: string;
    rootId: string;
}>;
export declare class TombstonedError extends Error {
    readonly aliasPath: string;
    constructor(aliasPath: string);
}
declare module '@deepseek-ai/cordis' {
    interface Context {
        remoteWorlds: RemoteWorlds;
    }
}
export interface WorldsDeps {
    store: RemoteStore;
    pool: RemotePool;
    /** Live kill-switch (volatile config ref). */
    mode: () => RoutingMode;
    /**
     * Host platform, defaulting to `process.platform`.
     *
     * A seam for the routing gates, not a runtime switch: the path rules for a
     * non-Windows Host cannot be exercised on a Windows maintenance machine
     * otherwise. Production never sets it.
     */
    platform?: NodeJS.Platform;
    /**
     * The ssh2 client factory handed to `RpcConnection` (same seam as its own
     * `makeClient`): lets the lifecycle gate drive a handshake that never answers
     * `hello`/`exec` without a real remote. Production never sets it.
     */
    makeClient?: RpcDialOpts['makeClient'];
}
/**
 * One PTC helper connection and its worker coordinates.
 *
 * PTC deliberately rides its OWN helper connection (and its own new helper
 * build) instead of the fs/sandbox connection: worker control streams are
 * long-lived, and existing Remote sessions must keep their helper path and
 * request budget unchanged.
 */
export interface PtcLink {
    readonly conn: RpcConnection;
    /** Installed helper executable on the remote host (worker launch argv[0]). */
    readonly workerPath: string;
    /** Remote helper build coordinates, for diagnostics and tests. */
    readonly helperPath: string;
    readonly helperHash: string;
    readonly home: string;
    readonly version: string;
    readonly platform: string;
}
/**
 * Untyped service read, the read half of {@link provideRaw}: the sibling names
 * the routers read (`localFs`, `localSpillStore`, …) have no Context key in
 * compositions without the official service, so the cast lives here once
 * instead of in every router's getter pair. The caller asserts the shape,
 * exactly as the inline casts did.
 */
export declare function serviceOf<T>(ctx: Context, name: string): T;
/** True for drive-letter and UNC absolutes (never remote-meaningful). */
export declare function isWindowsAbsolute(path: string): boolean;
export declare class RemoteWorlds {
    private readonly ctx;
    private readonly deps;
    private readonly rpcs;
    /**
     * Per-alias PTC helper connections. Kept separate from `rpcs` on purpose:
     * the PTC link runs the new helper build and owns control streams/process
     * handles, while ordinary fs/sandbox callers stay on the existing link.
     */
    private readonly ptcLinks;
    /** The cancel token of each installed PTC dial, including waiters sharing it. */
    private readonly ptcDialAttempts;
    /**
     * Aliases whose helper connection is still being dialed.
     *
     * `rpcs` holds the PROMISE, so a caller that awaits it waits for the whole
     * dial (up to `CONNECT_READY_TIMEOUT_MS`, 45 s through a proxy or a jump host).
     * The monitor polls `helperLane` every few seconds and must never inherit that
     * wait — the route is read-only and would report the previous sample for the
     * whole dial, or hold the client's single-flight guard. A name in this set is
     * therefore "cannot say yet", which the client already renders as no row.
     */
    private readonly dialingRpc;
    private readonly fsViews;
    /**
     * Dials currently in flight, so a host edit/delete can cancel them (dispose
     * their handshaking connections) without awaiting a promise that may never
     * settle. See {@link DialAttempt}.
     */
    private readonly dialAttempts;
    /**
     * Native Workspace registration id -> alias dir, refreshed by every
     * `syncWorkspaces()`. DSH reports a sidebar workspace deletion by its own id,
     * which carries no path, so this is the only way back to the binding.
     */
    /** Native workspace id -> owning binding id (legacy builds stored the main path; forgetNativeWorkspace tolerates both). */
    private readonly nativeWorkspaces;
    /** Loose-root refusal keys already warned about this process (log-spam guard). */
    private readonly adoptionRefusals;
    private readonly fsReady;
    private readonly procs;
    /** Consecutive dial failures per alias; while the cooldown is set, no dial is attempted. */
    private readonly dialFailures;
    /**
     * PTC helper dial failures are tracked separately: a failed PTC helper
     * cannot cool down or otherwise affect the ordinary Remote helper lane.
     */
    private readonly ptcDialFailures;
    private readonly platform;
    constructor(ctx: Context, deps: WorldsDeps);
    get mode(): RoutingMode;
    aliasPathFor(bindingId: string, rootId?: string): string;
    /**
     * Materialize an unowned alias dir for one remote directory and record
     * the loose-root sidecar. Used by the native Edit-workspace dialog flow:
     * the occupant hands the returned path back to the host dialog, the dialog
     * saves it into the workspace environment, and the next syncWorkspaces
     * adopts it into the owning binding (see adoptLooseRoots). Throws on an
     * unknown alias or a non-absolute remote path.
     */
    materializeLooseRoot(alias: string, remotePath: string): {
        dirName: string;
        aliasPath: string;
    };
    /** Roots of one binding by id (empty when the binding is gone). */
    bindingRootsById(bindingId: string): {
        id: string;
        path: string;
        aliasPath: string;
    }[];
    /** Every root of one binding with its alias dir (primary first). */
    rootsOf(binding: RemoteWorkspaceBinding): {
        id: string;
        path: string;
        aliasPath: string;
    }[];
    /** Compare paths with platform semantics (case-insensitive on Windows). */
    private same;
    /** Path equality up to host spelling: resolved, then platform-semantic. */
    private samePath;
    /** True when child is at/inside parent (boundary-aware). */
    private contains;
    /** Public containment check for routers (alias mapping without decisions). */
    underAlias(aliasPath: string, path: string): boolean;
    /**
     * Containment that also accepts the directory itself.
     *
     * `contains` excludes equality, so a session whose cwd IS the workspace root
     * matched nothing and fell back to the local world — the same class of miss as
     * the remote-form one below, and just as invisible.
     */
    private containsOrIs;
    /**
     * The remote SPELLING of a binding's directory, e.g. `/opt`.
     *
     * A spawned session can arrive with the remote form instead of the local alias
     * path. `routeDir` then matched nothing and EVERYTHING fell back to the Host —
     * `read`/`write`/`glob`/`grep` and even `subprocess` (which routes on the same
     * `routeDir(cwd)`), so a write to `/tmp/x` silently landed in `C:\tmp\x` and a
     * spawn of `bash` died with ENOENT on Windows. Both spellings have to name the
     * same world.
     *
     * Windows-only on purpose: on a Linux Host a genuinely local `/home/...` would
     * otherwise be mistaken for a binding's remote directory. The non-Windows Host
     * therefore never commits a remote spelling as a session path —
     * `toSessionPath` always returns the unique alias spelling there, so the next
     * `routeDir` does not need this recognition. See {@link underRemoteRoot} for
     * containment of a path already known to belong to one remote world.
     */
    private containsRemote;
    /**
     * Remote-path containment (POSIX spelling), independent of the Host platform.
     *
     * For a path already known to belong to one binding's remote world — that
     * binding's own fs view output, or a session path derived from it — the
     * spelling is remote data, not a Host path. `containsRemote` stays
     * platform-gated because it answers the different question "may this arbitrary
     * cwd/path be a remote spelling?", where a Linux Host cannot tell `/home/a`
     * from a local directory.
     */
    private underRemoteRoot;
    private aliasFor;
    private tombstoneFor;
    /** Route one directory (a session cwd): local, remote, or tombstone-throw. */
    routeDir(dir: string | undefined): WorldRoute;
    /**
     * Route one call and apply the live kill switch, exactly as the routers'
     * `effective()` does.
     *
     * A consumer that decides on the RAW route and then hands its result to a
     * routed provider disagrees with that provider in the two degraded modes:
     * under `off`/`shadow` the router spawns locally, so a remote-spelled
     * wrapper would be executed on the Host. Anything that produces something
     * the routers consume must therefore ask this question, not `routeDir`.
     *
     * @param dir - the directory the call belongs to (a session cwd).
     * @param what - shadow-mode log label.
     * @returns the world the call actually runs in.
     * @throws {TombstonedError} a tombstoned cwd always fails closed.
     */
    world(dir: string | undefined, what: string): WorldRoute;
    /**
     * Route a (path, cwd) pair. Tombstoned cwd throws first (fail-closed dead
     * sessions, regardless of path spelling); otherwise alias-contained paths
     * stay remote (alias dirs are Windows-spelled but remote-meaningful), while
     * other Windows absolutes are local-unambiguous — a non-alias Windows path
     * can never name a remote file, so it routes local even from a remote
     * session (tool seam spillPaths live on the Host by contract and the model
     * reads them back from remote sessions; 2026-10-13). Relative paths and
     * POSIX absolutes follow the session world.
     */
    routePath(path: string, cwd?: string): WorldRoute;
    /** Route by owner session id (spill): unknown sessions stay local. */
    sessionWorld(sessionId: SessionId): WorldRoute;
    /** Map a local alias path to its remote absolute path. */
    toRemotePath(route: Extract<WorldRoute, {
        kind: 'remote';
    }>, localAbsPath: string): string;
    /** True when a remote-spelling path sits at/inside one binding's remote root. */
    private underRemoteBase;
    /**
     * The spelling a remote target has to be COMMITTED as when a session path is
     * derived from it.
     *
     * `workingDirectory.set` stores `fs.processPath(target)` (the working-directory
     * service canonicalizes through it), and the remote fs view answers the remote
     * absolute path. That is the right spelling for display and for remote
     * processes, but it is not always a spelling the router can route BACK: two
     * bindings may share one remote root (two aliases both mounted at `/home`), and
     * `/home` is then deliberately ambiguous and resolves local. A spawned child
     * session inherits exactly that committed spelling — so every subagent of a
     * remote session in one of those workspaces silently ran on the Host (and a
     * re-`ensure()` could not repair it: the restored value is the same `/home`
     * again, so no corrective event is ever appended).
     *
     * The alias spelling is unique per binding by construction, so it is the only
     * spelling that always routes back. Keep the remote spelling wherever it is
     * already unambiguous (every uniquely-mapped workspace stays byte-identical);
     * switch to the alias spelling only where the remote one cannot answer.
     * Paths outside the binding root keep the remote spelling — they name no alias
     * location and are only reached through a session cwd that already routes.
     *
     * On a NON-Windows Host the alias spelling is used for EVERY in-root path:
     * `routeDir` cannot recognise a remote-spelled cwd there (a POSIX Host cannot
     * tell `/srv/app` from a local directory, so `containsRemote` stays
     * Windows-only), and committing one would silently move the session — and any
     * subagent inheriting its cwd — onto the Host. The alias is unique per
     * binding and always routes back; the cost is that workingDirectory/display
     * shows the alias path instead of the remote absolute on those Hosts.
     */
    toSessionPath(route: Extract<WorldRoute, {
        kind: 'remote';
    }>, remoteAbsPath: string): string;
    /** One binding's remote root, without a trailing slash (except `/` itself). */
    private remoteRoot;
    /** Inverse of {@link toRemotePath}: the alias spelling of a remote path. */
    toAliasPath(route: Extract<WorldRoute, {
        kind: 'remote';
    }>, remoteAbsPath: string): string;
    /**
     * Express a sandbox policy's workspace root in the remote world.
     *
     * The helper validates `workspaceRoot` as an absolute POSIX path
     * (`dsh-ssh/lib/schemas.js`), so anything Windows-spelled has to be converted
     * or the write dies with a zod error that names the field but not the caller's
     * mistake. Three cases, and the last one is why this is a fallback rather than
     * a conditional rewrite:
     *
     * - under the alias directory  -> map through the alias arithmetic
     * - already a remote path      -> use it as-is
     * - anything else (a Windows-spelled root that is neither) -> fall back to the
     *   remote workspace base. Refusing is strictly worse: the operation is legal,
     *   only the policy spelling is not, and `remotePolicy` already fences the same
     *   way for the child's own service policy.
     */
    rewritePolicy<T extends {
        workspaceRoot?: string;
        additionalWritableRoots?: readonly string[];
    }>(policy: T | undefined, route: WorldRoute): T | undefined;
    /** The pre-multi-root workspaceRoot rewrite, verbatim (undefined = no root to rewrite). */
    private rewriteWorkspaceRootValue;
    /**
     * Spell `additionalWritableRoots` in REMOTE paths, one entry at a time:
     * an alias-dir spelling maps through its OWNING root (multi-root
     * bindings carry several alias dirs; the route only names one of them),
     * an already-POSIX spelling passes through, and a local spelling under
     * no root alias dir is dropped with a once-per-entry warning — the
     * helper rejects non-POSIX entries outright, so passing one through
     * would fail the whole confinement (the reported multi-root breakage:
     * the host lists every workspace folder here, alias dirs included).
     */
    private rewriteAdditionalRoots;
    /**
     * Wrap one command for a binding's host under the call's resolved policy.
     *
     * The helper owns everything target-side: it canonicalizes `workspaceRoot`
     * through the remote filesystem and asks its own sandbox provider for the
     * enforcing argv, exactly as official `dsh-sandbox-ssh` does. This method
     * therefore only has to spell the policy in REMOTE paths (`rewritePolicy`,
     * the same conversion the fs router already relies on) and validate the
     * reply. It fails closed by construction: a host that cannot confine — no
     * runner, an unusable policy, a workspace root that is not absolute — makes
     * the helper throw, and the caller never spawns the unwrapped command.
     *
     * @param route - the remote world the command belongs to.
     * @param argv - the exact program and arguments to confine.
     * @param policy - the call's policy, with Host-side path spelling.
     * @param signal - cancellation of confinement preparation.
     * @returns the argv to spawn in place of the unwrapped one, plus its
     *   classification facts.
     */
    confine(route: Extract<WorldRoute, {
        kind: 'remote';
    }>, argv: readonly string[], policy: SandboxExecutionPolicy, signal?: AbortSignal): Promise<ConfinedArgv>;
    /**
     * Remote confinement through the PTC link's own helper connection.
     *
     * PTC must not borrow the fs/sandbox link: the ordinary helper may still be
     * an older build while this path already runs the PTC-capable one. Policy
     * rewriting stays exactly {@link confine}'s, so both worlds share one policy
     * contract.
     */
    ptcConfine(route: Extract<WorldRoute, {
        kind: 'remote';
    }>, argv: readonly string[], policy: SandboxExecutionPolicy, signal?: AbortSignal): Promise<ConfinedArgv>;
    /** Send one already-shaped `sandbox` RPC over a chosen helper connection. */
    private confineWith;
    /** Shadow-mode note (remote/tombstone decisions only; locals stay silent). */
    note(route: WorldRoute, what: string): void;
    /** Ensure alias dirs + native registry entries for every binding. */
    syncWorkspaces(): Promise<void>;
    /** Main folder of a native record: default environment on 0.4.0+, legacy `path` before. */
    private workspaceMainPath;
    /**
     * The record whose default environment lists `aliasPath` among its folders.
     * Ownership-checked: a record counts as this binding's own only when its
     * main folder is one of the binding's root alias dirs, or when no other
     * binding claims that main folder (a foreign workspace that merely lists
     * our alias dir as an extra folder must never be reconciled as ours).
     */
    private findRecordByFolder;
    /**
     * Align a native workspace's folder list with the binding's roots. Managed
     * folders (under the alias root) are owned by the binding and rewritten to
     * exactly its roots, primary first; folders outside the alias root are the
     * user's own additions (native Edit dialog) and are preserved after them.
     * A no-op when already aligned, and on hosts without the environments face.
     */
    private reconcileRootResources;
    /** Warn once per refusal key per process: syncs run on every workspaces GET. */
    private warnAdoptionOnce;
    /**
     * Point a just-adopted loose folder at its root alias dir in the native
     * environment. Without this the environment keeps the loose-* path: it
     * is no root's alias dir, so sessions the host starts there (loose folder
     * promoted to main) route LOCAL — transparent routing silently off —
     * and reconcile would preserve the stale folder forever.
     */
    private rewriteLooseResource;
    /**
     * Adopt materialized-but-unowned alias dirs (looseRoots sidecar) into the
     * binding whose native workspace now lists them as folders. This is how a
     * folder picked through the native Edit dialog's directory flow becomes a
     * binding root: the occupant materialized the dir and recorded the sidecar,
     * the dialog saved it into the environment, and the next sync claims it.
     * A sidecar whose alias differs from the owning binding's alias is refused
     * (kept, with a warning) rather than adopted across hosts.
     */
    private adoptLooseRoots;
    /**
     * A native Workspace under the alias root was deleted by the user (DSH's own
     * sidebar): its binding follows — unbind + tombstone.
     *
     * The reverse direction is deliberately NOT symmetric: unbinding from this
     * plugin keeps the native Workspace record (the user asked for exactly that —
     * the workspace stays listed and only a fail-closed tombstone is added), while
     * deleting the Workspace in DSH's sidebar is the user removing it outright, so
     * the binding that named it goes with it. Without this, a deleted native
     * workspace left a binding routing into an alias dir nobody can reach.
     *
     * @param nativeId - DSH's Workspace registration id.
     * @returns the binding id that was removed, when one matched.
     */
    forgetNativeWorkspace(nativeId: string): string | undefined;
    /** Remote $HOME for one host alias (deploy record, else one probe). */
    homeFor(alias: string): Promise<string>;
    /** Best-effort remote mkdir -p (for paths the fs seam cannot create). */
    mkdirRemote(alias: string, dir: string): Promise<void>;
    /**
     * TTL-sweep one host's spill root (retention, best effort).
     *
     * Deliberately narrow: the command is built by `spill-retention.ts` (absolute
     * path under that host's `$HOME`, `session-*` children only, depth 1), so this
     * method cannot be talked into deleting an arbitrary directory. Callers treat a
     * rejection as a warning, never as an operation failure.
     */
    sweepSpillRoot(alias: string, home: string, ttlDays: number): Promise<void>;
    /** Remove one session's spill directory when it is older than the TTL (best effort). */
    sweepSpillDir(alias: string, dir: string, ttlDays: number): Promise<void>;
    /**
     * The helper connection of one alias, for the monitor's fifth lane.
     *
     * The helper dials its OWN SSH connection (see `RpcConnection`), so the pool
     * cannot report it — this is the only place that knows. Read-only by
     * contract: it awaits a record that already exists and never starts a dial, a
     * deploy or a reconnect, because the monitor polls this every few seconds and
     * a diagnostic must not be able to bring a helper up (or keep a dead one
     * alive). `undefined` means "cannot say": no record, a record still dialing, or
     * a record the router is about to replace — the client then omits the row
     * rather than claiming the helper is closed.
     */
    helperLane(alias: string): Promise<{
        open: boolean;
        channels: number;
        held: number;
    } | undefined>;
    /** Drop one host's RPC + fs view + proc runtime (call after host update/delete). */
    dropHost(alias: string): Promise<void>;
    dispose(): Promise<void>;
    /** Remote fs view for one host alias (official fs-ssh on our RPC). */
    fsFor(alias: string): Promise<FileSystem>;
    /**
     * Drop one alias's cached fs view. `fsViews` keeps the resolved promise, so
     * leaving that entry in place would hand the next caller the same dead
     * closure. The child fiber owns the fs-ssh instance, so it is torn down
     * best-effort: the connection is already dead, nothing in flight through it
     * can succeed, and a failed teardown must not block the rebuild.
     */
    private evictFsView;
    /** Sync accessor for already-warm views (sync seams only, never creates). */
    cachedFs(alias: string): FileSystem | undefined;
    /** Shared ssh process runtime for one host alias. */
    procFor(alias: string): SshProcRuntime;
    private createFsView;
    /** Shared helper RPC connection for one host alias (auto-deploys). */
    rpcFor(alias: string): Promise<RpcConnection>;
    /**
     * The independent PTC helper connection for one host alias.
     *
     * The PTC worker needs helper `process.*` control streams and an embedded
     * PTC bootstrap (protocol 6). That helper build is deployed on demand via
     * the normal versioned path while the existing `rpcs` connection keeps using
     * whatever build it already dialed; only PTC sessions pay the redeploy.
     */
    ptcFor(alias: string, signal?: AbortSignal): Promise<PtcLink>;
    /** Dial one PTC helper link, deploying the PTC-capable helper build first. */
    private openPtc;
    /**
     * Resolve the cached connection for one alias, or join its single-flight dial.
     *
     * Exactly one caller owns the cached entry: it starts the dial and, if the
     * cached connection has since died (helper invalidate, idle lease, a failed
     * heartbeat), it is the ONLY one that tears that connection down and replaces
     * the entry. Everyone else concurrently awaiting the same entry loops and
     * joins the replacement. The pre-fix branch deleted `rpcs[alias]` without
     * checking it still held its own Promise, so each late waiter removed the
     * replacement the previous caller had just installed and dialed again:
     * N concurrent callers could produce N SSH connections, all but one of them
     * orphaned and alive, and a new fs view per attempt.
     */
    private dial;
    /**
     * One dial chain: dial, and when the helper connection is closed right after
     * hello retry a bounded number of times before recording the failure.
     *
     * The retries live inside this single promise on purpose: every caller that
     * awaits the chain sees the same outcome, and once the budget is spent the
     * whole chain rejects, so no waiter can start an extra dial cycle (which the
     * old recursive `dial()` let each concurrent caller do).
     *
     * Retry BEFORE recording a failure. Recording one here sets a cooldown that
     * the very next line then trips, so this branch could never actually retry:
     * a blip that used to heal itself (v0.4.0 redialed with no delay until it
     * either worked or spun) became a guaranteed failed turn. Only when the
     * attempts are spent does the cooldown engage, which is what keeps a
     * PERMANENT condition from storming — the guard belongs on the persistent
     * case, not the first hiccup.
     *
     * `diagnostics` is read first because teardown clears `stderrTail`, and the
     * failure message must keep the helper's own words. The dispose is not
     * awaited — it completes synchronously (no transport I/O) and retry pacing
     * must not change.
     */
    private openRpc;
    /** The error a `dropHost`-cancelled dial rejects with (never counted as a failure). */
    private dialCancelled;
    private ptcDialCancelled;
    /** Fail fast while an alias's PTC dials are cooling down; never affects ordinary RPC. */
    private assertPtcDialAllowed;
    private notePtcDialFailure;
    /** Fail fast while an alias is inside its cooldown; the cooldown never dials. */
    private assertDialAllowed;
    private noteDialFailure;
    private createRpc;
    /**
     * Queue a browser notice for an automatic helper push.
     *
     * Only a REAL push is announced: `skipped-same` means the host already runs
     * this build (the self-heal case where an earlier push updated the remote),
     * and announcing an upload that did not happen would be a lie. The notice
     * rides the next JSON response (`src/notices.ts`), which is exactly the
     * request whose dial needed the helper — the surface the user is looking at.
     */
    private notifyHelperPush;
}
