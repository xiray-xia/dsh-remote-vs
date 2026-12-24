/**
 * Remote worlds: alias registry, tombstones, cwd-keyed routing decisions,
 * per-host helper RPC connections and remote fs views. The routers consult
 * this service; it owns no tools itself.
 *
 * Routing answers one question per call — "which world?" — and never falls
 * back silently: unknown sessions stay local (system callers), tombstoned
 * aliases throw, everything else follows the alias map.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-agent'
import type { ConfinedArgv, SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import { normalizeRootPath, validateRootPaths, type RemoteStore } from '../store.ts'
import type { RemotePool } from '../pool.ts'
import { EXPECTED_HELPER_PROTOCOL, HELPER_PLATFORMS, HELPER_VERSION_RE, deployFailure, listPtcHelpers, probe, protocolOfStoredHelper, pushPipeline, type PushReport } from '../deploy.ts'
import { pushHostNotice } from '../notices.ts'
import { aliasRoot } from '../paths.ts'
import type { RemoteHostEntry, RemoteWorkspaceBinding } from '../protocol.ts'
import { RpcConnection, type RpcDialOpts } from './helper-rpc.ts'
import { confinedArgvSchema } from './remote-sandbox.ts'
import { SshProcRuntime } from './ssh-proc.ts'
import { spillDirSweepCommand, spillSweepCommand } from './spill-retention.ts'
import { legacyWorkspaceTitle, workspaceTitle } from '../workspace-title.ts'

export type RoutingMode = 'off' | 'shadow' | 'enforce'

export type WorldRoute =
  | { kind: 'local' }
  | { kind: 'remote'; id: string; alias: string; aliasPath: string; remotePath: string; rootId: string }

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
export const ptcBindingContext = new AsyncLocalStorage<Extract<WorldRoute, { kind: 'remote' }>>()

export class TombstonedError extends Error {
  constructor(readonly aliasPath: string) {
    super(`remote workspace mapping was removed: ${aliasPath} (history kept, tools refused)`)
    this.name = 'TombstonedError'
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    remoteWorlds: RemoteWorlds
  }
}

export interface WorldsDeps {
  store: RemoteStore
  pool: RemotePool
  /** Live kill-switch (volatile config ref). */
  mode: () => RoutingMode
  /**
   * Host platform, defaulting to `process.platform`.
   *
   * A seam for the routing gates, not a runtime switch: the path rules for a
   * non-Windows Host cannot be exercised on a Windows maintenance machine
   * otherwise. Production never sets it.
   */
  platform?: NodeJS.Platform
  /**
   * The ssh2 client factory handed to `RpcConnection` (same seam as its own
   * `makeClient`): lets the lifecycle gate drive a handshake that never answers
   * `hello`/`exec` without a real remote. Production never sets it.
   */
  makeClient?: RpcDialOpts['makeClient']
}

interface FsView {
  child: Context
  fs: FileSystem
  /** Connection the view's `ssh` provider is bound to (cache-hit liveness gate). */
  conn: RpcConnection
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
  readonly conn: RpcConnection
  /** Installed helper executable on the remote host (worker launch argv[0]). */
  readonly workerPath: string
  /** Remote helper build coordinates, for diagnostics and tests. */
  readonly helperPath: string
  readonly helperHash: string
  readonly home: string
  readonly version: string
  readonly platform: string
}

/**
 * One in-flight helper dial: a cancellation token plus the connections it has
 * created so far.
 *
 * `rpcs` holds the dialing PROMISE, so a host edit/delete cannot wait for it or
 * reach inside it. `dropHost` flips `cancelled` and disposes the registered
 * connections, which aborts a handshake stuck in ready/exec/hello; the dial
 * checks the flag after every await so a deploy/probe that outlives the drop
 * never installs a connection under the old host coordinates. A cancelled dial
 * is not counted as a failure (the cooldown belongs to the host that failed, not
 * to whatever the edit replaced it with).
 */
interface DialAttempt {
  readonly alias: string
  cancelled: boolean
  readonly conns: Set<RpcConnection>
}

/** Consecutive dial failures for one alias, with the cooldown they earn. */
interface DialFailure {
  failures: number
  retryAt: number
  lastFailureAt: number
  reason: string
}

/** Untyped provide: 'ssh' has no Context key in compositions without official dsh-ssh. */
function provideRaw(ctx: Context, name: string, value: unknown): void {
  (ctx as unknown as { provide(name: string, value: unknown): void }).provide(name, value)
}

/**
 * Untyped service read, the read half of {@link provideRaw}: the sibling names
 * the routers read (`localFs`, `localSpillStore`, …) have no Context key in
 * compositions without the official service, so the cast lives here once
 * instead of in every router's getter pair. The caller asserts the shape,
 * exactly as the inline casts did.
 */
export function serviceOf<T>(ctx: Context, name: string): T {
  return (ctx as unknown as { [service: string]: T })[name] as T
}

/** True for drive-letter and UNC absolutes (never remote-meaningful). */
export function isWindowsAbsolute(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')
}

/** Dial cooldown after consecutive helper-connection failures: 1s, 2s, 4s … capped. */
const DIAL_BACKOFF_BASE_MS = 1_000
const DIAL_BACKOFF_CAP_MS = 30_000
/**
 * Immediate redials allowed before a helper that dies right after hello counts
 * as a failure. Each one is a full SSH dial, so this stays small; it exists so a
 * transient blip heals itself instead of failing the caller's operation.
 */
const DIAL_IMMEDIATE_RETRIES = 2

function signalAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('operation aborted')
}

function signalAborted(signal: AbortSignal | undefined): signal is AbortSignal {
  return signal?.aborted === true
}

/**
 * Wait for a shared dial without letting a caller's abort hang the caller.
 *
 * The shared dial owns its own lifetime (other callers may await it), so an
 * abort stops only this observation. The underlying promise still has its own
 * handlers and will settle normally.
 */
function raceSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return work
  if (signal.aborted) return Promise.reject(signalAbortError(signal))
  return new Promise<T>((resolve, reject) => {
    let finished = false
    const onAbort = (): void => {
      if (finished) return
      finished = true
      reject(signalAbortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      value => {
        if (finished) return
        finished = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        if (finished) return
        finished = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** Structural view of the host workspace registry (soft-read; see syncWorkspaces). */
interface WorkspaceRegistryLike {
  resolveByPath(path: string): Promise<unknown>
  create(path: string, title?: string): Promise<unknown>
  list?(): readonly NativeWorkspaceRecord[]
  environments?: {
    mainDirectory(id: string): string
    get?(id: string): { resources?: readonly { kind?: string; path?: string }[] } | undefined
    setResources?(id: string, resources: readonly { kind: 'dir'; path: string }[]): Promise<unknown>
  }
}

interface NativeWorkspaceRecord {
  id: unknown
  path?: string
  defaultEnvironmentId?: string
  title?: string
}

export class RemoteWorlds {
  private readonly rpcs = new Map<string, Promise<RpcConnection>>()
  /**
   * Per-alias PTC helper connections. Kept separate from `rpcs` on purpose:
   * the PTC link runs the new helper build and owns control streams/process
   * handles, while ordinary fs/sandbox callers stay on the existing link.
   */
  private readonly ptcLinks = new Map<string, Promise<PtcLink>>()
  /** The cancel token of each installed PTC dial, including waiters sharing it. */
  private readonly ptcDialAttempts = new WeakMap<Promise<PtcLink>, DialAttempt>()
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
  private readonly dialingRpc = new Map<string, Promise<RpcConnection>>()
  private readonly fsViews = new Map<string, Promise<FsView>>()
  /**
   * Dials currently in flight, so a host edit/delete can cancel them (dispose
   * their handshaking connections) without awaiting a promise that may never
   * settle. See {@link DialAttempt}.
   */
  private readonly dialAttempts = new Set<DialAttempt>()
  /**
   * Native Workspace registration id -> alias dir, refreshed by every
   * `syncWorkspaces()`. DSH reports a sidebar workspace deletion by its own id,
   * which carries no path, so this is the only way back to the binding.
   */
  /** Native workspace id -> owning binding id (legacy builds stored the main path; forgetNativeWorkspace tolerates both). */
  private readonly nativeWorkspaces = new Map<string, string>()
  /** Loose-root refusal keys already warned about this process (log-spam guard). */
  private readonly adoptionRefusals = new Set<string>()
  private readonly fsReady = new Map<string, FsView>()
  private readonly procs = new Map<string, SshProcRuntime>()
  /** Consecutive dial failures per alias; while the cooldown is set, no dial is attempted. */
  private readonly dialFailures = new Map<string, DialFailure>()
  /**
   * PTC helper dial failures are tracked separately: a failed PTC helper
   * cannot cool down or otherwise affect the ordinary Remote helper lane.
   */
  private readonly ptcDialFailures = new Map<string, DialFailure>()
  private readonly platform: NodeJS.Platform

  constructor(
    private readonly ctx: Context,
    private readonly deps: WorldsDeps,
  ) {
    this.platform = deps.platform ?? process.platform
  }

  get mode(): RoutingMode {
    try {
      return this.deps.mode()
    } catch {
      return 'off'
    }
  }

  aliasPathFor(bindingId: string, rootId?: string): string {
    return rootId === undefined || rootId === 'main'
      ? join(aliasRoot(), bindingId)
      : join(aliasRoot(), `${bindingId}~${rootId}`)
  }

  /**
   * Materialize an unowned alias dir for one remote directory and record
   * the loose-root sidecar. Used by the native Edit-workspace dialog flow:
   * the occupant hands the returned path back to the host dialog, the dialog
   * saves it into the workspace environment, and the next syncWorkspaces
   * adopts it into the owning binding (see adoptLooseRoots). Throws on an
   * unknown alias or a non-absolute remote path.
   */
  materializeLooseRoot(alias: string, remotePath: string): { dirName: string; aliasPath: string } {
    const [path] = validateRootPaths([remotePath])
    if (this.deps.store.get(alias) === undefined) throw new Error(`unknown host alias: ${alias}`)
    mkdirSync(aliasRoot(), { recursive: true })
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const dirName = `loose-${randomUUID().slice(0, 8)}`
      const aliasPath = join(aliasRoot(), dirName)
      // Exclusive mkdir (no recursive): EEXIST means the name is taken, so
      // the sidecar record below can never overwrite another loose root's.
      try {
        mkdirSync(aliasPath)
      } catch (error) {
        if ((error as { code?: string }).code === 'EEXIST') continue
        throw error
      }
      this.deps.store.recordLooseRoot(dirName, alias, path as string)
      return { dirName, aliasPath }
    }
    throw new Error('cannot allocate a loose alias dir name')
  }

  /** Roots of one binding by id (empty when the binding is gone). */
  bindingRootsById(bindingId: string): { id: string; path: string; aliasPath: string }[] {
    const binding = this.deps.store.listWorkspaces().find(candidate => candidate.id === bindingId)
    return binding === undefined ? [] : this.rootsOf(binding)
  }

  /** Every root of one binding with its alias dir (primary first). */
  rootsOf(binding: RemoteWorkspaceBinding): { id: string; path: string; aliasPath: string }[] {
    // Legacy in-memory bindings (fakes, pre-roots records) synthesize the
    // primary from remotePath; a corrupt record with neither stays rootless
    // so GET aliasRoots never advertises an unroutable dir.
    const stored = Array.isArray(binding.roots)
      ? binding.roots.filter(root => typeof root?.id === 'string' && root.id !== '' && typeof root?.path === 'string' && root.path !== '')
      : []
    const roots = stored.length > 0
      ? stored
      : typeof binding.remotePath === 'string' && binding.remotePath.startsWith('/')
        ? [{ id: 'main', path: binding.remotePath }]
        : []
    return roots.map(root => ({ id: root.id, path: root.path, aliasPath: this.aliasPathFor(binding.id, root.id) }))
  }

  // ------------------------------------------------------------ decisions

  /** Compare paths with platform semantics (case-insensitive on Windows). */
  private same(left: string, right: string): boolean {
    if (this.platform === 'win32') return left.toLowerCase() === right.toLowerCase()
    return left === right
  }

  /** Path equality up to host spelling: resolved, then platform-semantic. */
  private samePath(left: string, right: string): boolean {
    return this.same(resolve(left), resolve(right))
  }

  /** True when child is at/inside parent (boundary-aware). */
  private contains(parent: string, child: string): boolean {
    const root = resolve(parent)
    const target = resolve(child)
    if (this.same(root, target)) return true
    const rel = relative(root, target)
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  }

  /** Public containment check for routers (alias mapping without decisions). */
  underAlias(aliasPath: string, path: string): boolean {
    return this.contains(aliasPath, path)
  }

  /**
   * Containment that also accepts the directory itself.
   *
   * `contains` excludes equality, so a session whose cwd IS the workspace root
   * matched nothing and fell back to the local world — the same class of miss as
   * the remote-form one below, and just as invisible.
   */
  private containsOrIs(root: string, target: string): boolean {
    return target === root || this.contains(root, target)
  }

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
  private containsRemote(root: string, target: string): boolean {
    if (this.platform !== 'win32') return false
    return this.underRemoteRoot(root, target)
  }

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
  private underRemoteRoot(root: string, target: string): boolean {
    const dir = root.endsWith('/') && root !== '/' ? root.slice(0, -1) : root
    return target === dir || target.startsWith(dir === '/' ? '/' : `${dir}/`)
  }

  private aliasFor(dir: string): { binding: RemoteWorkspaceBinding; rootId: string } | undefined {
    let bestAlias: { binding: RemoteWorkspaceBinding; rootId: string; length: number } | undefined
    const byRemotePath: { binding: RemoteWorkspaceBinding; rootId: string; length: number }[] = []
    for (const binding of this.deps.store.listWorkspaces()) {
      for (const root of this.rootsOf(binding)) {
        if (this.containsOrIs(root.aliasPath, dir)) {
          if (bestAlias === undefined || root.aliasPath.length > bestAlias.length) {
            bestAlias = { binding, rootId: root.id, length: root.aliasPath.length }
          }
          continue
        }
        if (this.containsRemote(root.path, dir)) {
          byRemotePath.push({ binding, rootId: root.id, length: root.path.length })
        }
      }
    }
    if (bestAlias !== undefined) return { binding: bestAlias.binding, rootId: bestAlias.rootId }
    if (byRemotePath.length === 0) return undefined
    const longest = Math.max(...byRemotePath.map(candidate => candidate.length))
    const top = byRemotePath.filter(candidate => candidate.length === longest)
    // Two bindings can share one remote directory — here two aliases both
    // mounted at `/home` do. Picking either would send a write to the wrong host,
    // and a wrong-host write is silent and destructive in a way a local one is
    // not, so an ambiguous remote-form cwd stays local instead of guessing.
    //
    // Raising a named error here instead was tried and reverted. It reads better
    // but it lands during CHILD SESSION CREATION, where the spawn tool has
    // already returned its activation receipt to the caller - so the message has
    // no way back, the caller only ever sees "failed before it finished", and a
    // session that would otherwise run (locally, imperfectly) dies instead.
    // A silent local session beats a clear error nobody receives.
    // Remote-PTC runs carry the binding they resolved from the alias spelling
    // (ptcBindingContext). A bound that is itself one of the byRemotePath
    // candidates covers `dir`; when the longest set is unambiguous it wins over
    // the longest-prefix match — including when the bound is a SHORTER ancestor
    // of a nested binding. A=/opt, B=/opt/sub, dir=/opt/sub/x: the alias cwd
    // resolved to A, while the translated remote spelling would longest-match
    // B and send the worker to another host (or the wrong world).
    //
    // When the longest set is TIED, only a bound that is itself one of the tied
    // candidates may break the tie (the old behaviour): a shorter ancestor —
    // e.g. a catch-all `/` binding — still leaves the ambiguous directory local
    // instead of guessing. A bound outside the candidate set never steals dir.
    const bound = ptcBindingContext.getStore()
    const boundCandidate = bound === undefined
      ? undefined
      : byRemotePath.find(candidate => candidate.binding.id === bound.id)
    if (bound !== undefined && boundCandidate !== undefined
      && (top.length === 1 || top.some(candidate => candidate.binding.id === bound.id))) {
      const winner = top.find(candidate => candidate.binding.id === bound.id) ?? boundCandidate
      return { binding: winner.binding, rootId: winner.rootId }
    }
    // Winner uniqueness is per BINDING: several roots of one binding in the
    // top set (only possible with a legacy/nested store file) still name one
    // world; the same length across different bindings stays ambiguous.
    const topBindingIds = new Set(top.map(candidate => candidate.binding.id))
    if (topBindingIds.size === 1) {
      const winner = top[0]
      return winner === undefined ? undefined : { binding: winner.binding, rootId: winner.rootId }
    }
    return undefined
  }

  private tombstoneFor(dir: string): string | undefined {
    return this.deps.store.listTombstones().find(t => this.contains(t, dir))
  }

  /** Route one directory (a session cwd): local, remote, or tombstone-throw. */
  routeDir(dir: string | undefined): WorldRoute {
    if (dir === undefined || dir.trim() === '') return { kind: 'local' }
    const hit = this.aliasFor(dir)
    if (hit !== undefined) {
      const roots = this.rootsOf(hit.binding)
      const root = roots.find(candidate => candidate.id === hit.rootId) ?? roots[0]
      if (root !== undefined) {
        return {
          kind: 'remote',
          id: hit.binding.id,
          alias: hit.binding.alias,
          aliasPath: root.aliasPath,
          remotePath: root.path,
          rootId: root.id,
        }
      }
    }
    const tomb = this.tombstoneFor(dir)
    if (tomb !== undefined) throw new TombstonedError(tomb)
    return { kind: 'local' }
  }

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
  world(dir: string | undefined, what: string): WorldRoute {
    const route = this.routeDir(dir)
    if (this.mode === 'off') return { kind: 'local' }
    if (this.mode === 'shadow') {
      this.note(route, what)
      return { kind: 'local' }
    }
    return route
  }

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
  routePath(path: string, cwd?: string): WorldRoute {
    if (cwd !== undefined && cwd.trim() !== '') {
      const byCwd = this.routeDir(cwd)
      // routeDir throws on tombstoned cwd (fail-closed dead sessions).
      if (byCwd.kind === 'remote') {
        if (isWindowsAbsolute(path) && !this.underAlias(byCwd.aliasPath, path)) return { kind: 'local' }
        return byCwd
      }
    }
    if (isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)) {
      return this.routeDir(path)
    }
    return { kind: 'local' }
  }

  /** Route by owner session id (spill): unknown sessions stay local. */
  sessionWorld(sessionId: SessionId): WorldRoute {
    try {
      // Soft reads (no inject waiting, no throw): system callers and
      // half-booted compositions resolve local, never crash routing.
      const agents = this.ctx.get('agents')
      const workingDirectory = this.ctx.get('workingDirectory')
      if (agents === undefined || workingDirectory === undefined) return { kind: 'local' }
      const agent = agents.get(sessionId)
      if (agent === undefined) return { kind: 'local' }
      return this.routeDir(workingDirectory.get(agent.session))
    } catch (error) {
      if (error instanceof TombstonedError) throw error
      return { kind: 'local' }
    }
  }

  /** Map a local alias path to its remote absolute path. */
  toRemotePath(route: Extract<WorldRoute, { kind: 'remote' }>, localAbsPath: string): string {
    const base = route.remotePath.endsWith('/') && route.remotePath !== '/' ? route.remotePath.slice(0, -1) : route.remotePath
    // Already the remote spelling. A spawned session can arrive with `/opt/...`
    // as its cwd, and mapping THAT through the alias arithmetic produces
    // nonsense like `/opt/../../opt`.
    if (this.containsRemote(base, localAbsPath)) return localAbsPath
    const rel = relative(route.aliasPath, resolve(localAbsPath))
    const posixRel = rel === '' ? '' : rel.split(sep).join('/')
    return posixRel === '' ? base : `${base}/${posixRel}`
  }

  /** True when a remote-spelling path sits at/inside one binding's remote root. */
  private underRemoteBase(route: Extract<WorldRoute, { kind: 'remote' }>, remoteAbsPath: string): boolean {
    return this.underRemoteRoot(route.remotePath, remoteAbsPath)
  }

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
  toSessionPath(route: Extract<WorldRoute, { kind: 'remote' }>, remoteAbsPath: string): string {
    if (!this.underRemoteBase(route, remoteAbsPath)) return remoteAbsPath
    if (this.platform !== 'win32') return this.toAliasPath(route, remoteAbsPath)
    // alpha.3: a Session's cwd is now validated by the HOST filesystem when the
    // Session is attached to (and indexed under) a Workspace — dsh-workspace
    // realpaths the header spelling and requires it to equal the workspace
    // record path. A remote spelling can never pass that local check, so the
    // ROOT of a binding is always committed with its alias spelling (a real
    // local directory, and exactly what the workspace record holds). Deeper
    // remote paths keep the historical rule: they are only ever reached through
    // this cwd, so their spelling does not become a workspace path.
    if (remoteAbsPath === this.remoteRoot(route)) return route.aliasPath
    let routed: WorldRoute
    try {
      // Session-path spelling must never consume a run-scoped PTC binding:
      // outside that run the remote spelling is ambiguous and would route
      // local, so committing it here would strand the session. Decide with
      // the context emptied (aliasFor's tie-break stays run-local).
      routed = ptcBindingContext.exit(() => this.routeDir(remoteAbsPath))
    } catch {
      // Tombstoned spelling: leave it as-is (the caller's operation fails closed
      // on the next routeDir anyway; rewriting it would hide the tombstone).
      return remoteAbsPath
    }
    if (routed.kind === 'remote' && routed.id === route.id) return remoteAbsPath
    return this.toAliasPath(route, remoteAbsPath)
  }

  /** One binding's remote root, without a trailing slash (except `/` itself). */
  private remoteRoot(route: Extract<WorldRoute, { kind: 'remote' }>): string {
    const root = route.remotePath
    return root.endsWith('/') && root !== '/' ? root.slice(0, -1) : root
  }

  /** Inverse of {@link toRemotePath}: the alias spelling of a remote path. */
  toAliasPath(route: Extract<WorldRoute, { kind: 'remote' }>, remoteAbsPath: string): string {
    const base = this.remoteRoot(route)
    if (!this.underRemoteRoot(base, remoteAbsPath)) return remoteAbsPath
    if (remoteAbsPath === base) return route.aliasPath
    // `underRemoteRoot` already guarded the boundary, so the remainder is a
    // relative POSIX path beneath the binding root.
    const rel = remoteAbsPath.slice(base === '/' ? 1 : base.length + 1)
    return rel === '' ? route.aliasPath : join(route.aliasPath, ...rel.split('/'))
  }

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
  rewritePolicy<T extends { workspaceRoot?: string; additionalWritableRoots?: readonly string[] }>(policy: T | undefined, route: WorldRoute): T | undefined {
    if (policy === undefined || route.kind !== 'remote') return policy
    const rewrittenRoot = this.rewriteWorkspaceRootValue(policy.workspaceRoot, route)
    if (rewrittenRoot === undefined && policy.additionalWritableRoots === undefined) return policy
    return {
      ...policy,
      ...(rewrittenRoot === undefined ? {} : { workspaceRoot: rewrittenRoot }),
      ...(policy.additionalWritableRoots === undefined
        ? {}
        : { additionalWritableRoots: this.rewriteAdditionalRoots(policy.additionalWritableRoots, route, rewrittenRoot) }),
    } as T
  }

  /** The pre-multi-root workspaceRoot rewrite, verbatim (undefined = no root to rewrite). */
  private rewriteWorkspaceRootValue(root: string | undefined, route: Extract<WorldRoute, { kind: 'remote' }>): string | undefined {
    if (typeof root !== 'string' || root === '') return undefined
    const base = route.remotePath.endsWith('/') && route.remotePath !== '/'
      ? route.remotePath.slice(0, -1)
      : route.remotePath
    if (this.containsOrIs(route.aliasPath, root) || this.containsRemote(base, root)) {
      return this.toRemotePath(route, root)
    }
    // Named once so the next occurrence is diagnosable from the host log instead
    // of needing another round of guessing.
    try {
      this.ctx.logger.info(
        `[remote-vs] policy workspaceRoot "${root}" is not expressible on ${route.alias}; using ${base}`,
      )
    } catch {
      // Logging must never break a write.
    }
    return base
  }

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
  private rewriteAdditionalRoots(
    entries: readonly string[],
    route: Extract<WorldRoute, { kind: 'remote' }>,
    rewrittenRoot: string | undefined,
  ): string[] {
    const binding = this.deps.store.listWorkspaces().find(candidate => candidate.id === route.id)
    const roots = binding !== undefined
      ? this.rootsOf(binding)
      : [{ id: route.rootId, path: route.remotePath, aliasPath: route.aliasPath }]
    const out: string[] = []
    // Remote spellings compare EXACTLY (POSIX is case-sensitive; samePath
    // would collapse /srv/App and /srv/app, two distinct remote roots, on
    // a Windows host). Every value pushed here is a remote spelling.
    const push = (value: string): void => {
      const normalized = value.length > 1 ? value.replace(/\/+$/, '') : value
      if (normalized === '') return
      if (rewrittenRoot !== undefined && normalized === rewrittenRoot) return
      if (!out.includes(normalized)) out.push(normalized)
    }
    for (const entry of entries) {
      if (typeof entry !== 'string' || entry === '') continue
      // Alias containment first: a genuine remote path literally under a
      // local alias dir would remap here — accepted rarity (alias dirs are
      // rendered paths no remote tree shares). Host policies are LOCAL by
      // contract, so a POSIX entry is a local folder until proven under one
      // of THIS binding's remote roots: on a POSIX host a preserved user
      // folder or another binding's alias dir would otherwise pass through
      // verbatim and widen (or break) confinement on the remote host.
      const aliasOwner = roots.find(root => this.containsOrIs(root.aliasPath, entry))
      if (aliasOwner !== undefined) {
        push(this.toRemotePath({ ...route, id: route.id, aliasPath: aliasOwner.aliasPath, remotePath: aliasOwner.path, rootId: aliasOwner.id }, entry))
        continue
      }
      if (entry.startsWith('/')) {
        // Normalize dot segments BEFORE the containment test: lexical
        // containment alone lets /srv/main/../outside through, and the
        // helper's realpath would then resolve it outside the root.
        const normalized = normalizeRootPath(entry)
        if (!entry.startsWith('//') && roots.some(root => this.underRemoteRoot(root.path, normalized))) {
          push(normalized)
          continue
        }
      }
      this.warnAdoptionOnce(`addroot:${entry}`, `[remote-vs] additionalWritableRoots entry "${entry}" is not under any root of this binding; dropping it from the remote policy`)
    }
    return out
  }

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
  async confine(
    route: Extract<WorldRoute, { kind: 'remote' }>,
    argv: readonly string[],
    policy: SandboxExecutionPolicy,
    signal?: AbortSignal,
  ): Promise<ConfinedArgv> {
    if (policy.mode === 'danger-full-access') {
      // The helper rejects this too; refusing here keeps the contract explicit
      // instead of spending a round trip on a request that cannot be answered.
      throw new Error(`cannot confine an argv under ${policy.mode}; run it unconfined instead`)
    }
    const rewritten = this.rewritePolicy(policy, route) ?? policy
    const workspaceRoot = rewritten.workspaceRoot
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.startsWith('/')) {
      throw new Error(
        `remote confinement on ${route.alias} needs an absolute POSIX workspace root, got: ${String(workspaceRoot)}`,
      )
    }
    // The helper's schema is strict and path-typed: send exactly the fields it
    // names, with the policy's own optional entries only when present.
    //
    // `additionalWritableRoots` are rewritten per root by `rewritePolicy`
    // (alias spellings map through their owning root; unmappable local
    // spellings are dropped) — the helper rejects non-POSIX entries, and
    // multi-root host policies list every workspace folder here.
    const params = {
      argv: [...argv],
      policy: {
        mode: rewritten.mode,
        workspaceRoot,
        ...rewritten.additionalWritableRoots === undefined
          ? {}
          : { additionalWritableRoots: [...rewritten.additionalWritableRoots] },
        ...rewritten.sessionId === undefined ? {} : { sessionId: rewritten.sessionId },
      },
    }
    const conn = await this.rpcFor(route.alias)
    return this.confineWith(conn, params, signal)
  }

  /**
   * Remote confinement through the PTC link's own helper connection.
   *
   * PTC must not borrow the fs/sandbox link: the ordinary helper may still be
   * an older build while this path already runs the PTC-capable one. Policy
   * rewriting stays exactly {@link confine}'s, so both worlds share one policy
   * contract.
   */
  async ptcConfine(
    route: Extract<WorldRoute, { kind: 'remote' }>,
    argv: readonly string[],
    policy: SandboxExecutionPolicy,
    signal?: AbortSignal,
  ): Promise<ConfinedArgv> {
    if (policy.mode === 'danger-full-access') {
      throw new Error(`cannot confine an argv under ${policy.mode}; run it unconfined instead`)
    }
    const rewritten = this.rewritePolicy(policy, route) ?? policy
    const workspaceRoot = rewritten.workspaceRoot
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.startsWith('/')) {
      throw new Error(
        `PTC remote confinement on ${route.alias} needs an absolute POSIX workspace root, got: ${String(workspaceRoot)}`,
      )
    }
    const params = {
      argv: [...argv],
      policy: {
        mode: rewritten.mode,
        workspaceRoot,
        ...rewritten.additionalWritableRoots === undefined
          ? {}
          : { additionalWritableRoots: [...rewritten.additionalWritableRoots] },
        ...rewritten.sessionId === undefined ? {} : { sessionId: rewritten.sessionId },
      },
    }
    const link = await this.ptcFor(route.alias, signal)
    return this.confineWith(link.conn, params, signal)
  }

  /** Send one already-shaped `sandbox` RPC over a chosen helper connection. */
  private confineWith(
    conn: RpcConnection,
    params: { argv: string[]; policy: { mode: string; workspaceRoot: string; additionalWritableRoots?: string[]; sessionId?: string } },
    signal?: AbortSignal,
  ): Promise<ConfinedArgv> {
    return conn.request('sandbox', params, confinedArgvSchema, signal)
  }

  /** Shadow-mode note (remote/tombstone decisions only; locals stay silent). */
  note(route: WorldRoute, what: string): void {
    if (this.mode !== 'shadow') return
    if (route.kind === 'local') return
    try {
      this.ctx.logger.info(`[remote-vs shadow] ${what} -> ${route.alias}:${route.remotePath}`)
    } catch {
      // Logging must never break routing.
    }
  }

  // ------------------------------------------------------------ materialize

  /** Ensure alias dirs + native registry entries for every binding. */
  async syncWorkspaces(): Promise<void> {
    const bindings = this.deps.store.listWorkspaces()
    // Soft read: at boot the registry may not be ready yet (it waits for
    // session persistence) — mkdir still runs, registry entries retry on the
    // next sync (every workspaces GET/POST re-runs this; the GUI always GETs).
    const registry = this.ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
    for (const binding of bindings) {
      const roots = this.rootsOf(binding)
      const aliasPath = this.aliasPathFor(binding.id)
      try {
        for (const root of roots) mkdirSync(root.aliasPath, { recursive: true })
      } catch (error) {
        // Per-binding loud + continue: one bad binding must neither abort the
        // whole sync nor fail silently (2026-10-13: a swallowed mkdir failure
        // surfaced downstream as a cryptic owner ENOENT).
        try {
          this.ctx.logger.warn(`[remote-vs] alias mkdir failed for ${aliasPath}: ${error instanceof Error ? error.message : String(error)}`)
        } catch {
          // A throwing logger must not mask the failure it was reporting.
        }
        continue
      }
      if (registry === undefined) continue
      try {
        let existing = await registry.resolveByPath(aliasPath) as
          | { title?: string; setTitle?: (title: string) => Promise<unknown>; defaultEnvironmentId?: string }
          | undefined
        // The primary folder may have been demoted in the native Edit dialog;
        // the record is still ours when any of its folders is our primary alias.
        if (existing === undefined) existing = this.findRecordByFolder(registry, bindings, binding, aliasPath)
        const desired = workspaceTitle(binding)
        if (existing !== undefined) {
          // DISPLAY ONLY: the registry resolves workspaces by canonical PATH
          // (`resolveByPath`) and its own docs call the title "used only when a
          // new record is created", so nothing here can move a route. The
          // retitle is additionally gated on the current title still being
          // EXACTLY what the old code produced (`alias > <last path segment>`),
          // so a title the user renamed by hand is never overwritten.
          if (desired !== existing.title && existing.title === legacyWorkspaceTitle(binding) && typeof existing.setTitle === 'function') {
            await existing.setTitle(desired)
          }
          await this.reconcileRootResources(registry, binding, existing.defaultEnvironmentId)
          continue
        }
        const created = await registry.create(aliasPath, desired) as { defaultEnvironmentId?: string } | undefined
        await this.reconcileRootResources(registry, binding, created?.defaultEnvironmentId)
      } catch (error) {
        try {
          this.ctx.logger.warn(`[remote-vs] workspace registration failed for ${aliasPath}: ${error instanceof Error ? error.message : String(error)}`)
        } catch {
          // A throwing logger must not mask the failure it was reporting.
        }
      }
    }
    // Remember which binding each NATIVE Workspace record stands for. This
    // is the reverse mapping the deletion cascade needs: DSH reports a native
    // workspace deletion by its own id, which is not our binding id. A record
    // is ours when its MAIN folder is any root's alias dir of a binding
    // (the primary normally, but a demoted primary still resolves via the
    // other roots). Records under the alias root with no owner keep the
    // legacy path value so forgetNativeWorkspace can still apply its
    // basename rule for records indexed before owners were tracked.
    this.nativeWorkspaces.clear()
    if (registry === undefined || typeof registry.list !== 'function') return
    let registered: readonly NativeWorkspaceRecord[]
    try {
      registered = registry.list()
    } catch {
      return
    }
    for (const workspace of registered) {
      try {
        const path = this.workspaceMainPath(registry, workspace)
        if (path === undefined || !this.contains(aliasRoot(), path)) continue
        const owner = bindings.find(binding => this.rootsOf(binding).some(root => this.same(root.aliasPath, path)))
        this.nativeWorkspaces.set(String(workspace.id), owner?.id ?? path)
      } catch {
        // Ignore one unreadable record; the rest still index.
      }
    }
    try {
      await this.adoptLooseRoots(registry, bindings, registered)
    } catch (error) {
      try {
        this.ctx.logger.warn(`[remote-vs] loose root adoption failed: ${error instanceof Error ? error.message : String(error)}`)
      } catch {
        // A throwing logger must not mask the failure it was reporting.
      }
    }
  }

  /** Main folder of a native record: default environment on 0.4.0+, legacy `path` before. */
  private workspaceMainPath(registry: WorkspaceRegistryLike, record: NativeWorkspaceRecord): string | undefined {
    return record.defaultEnvironmentId !== undefined
      ? registry.environments?.mainDirectory(record.defaultEnvironmentId) ?? record.path
      : record.path
  }

  /**
   * The record whose default environment lists `aliasPath` among its folders.
   * Ownership-checked: a record counts as this binding's own only when its
   * main folder is one of the binding's root alias dirs, or when no other
   * binding claims that main folder (a foreign workspace that merely lists
   * our alias dir as an extra folder must never be reconciled as ours).
   */
  private findRecordByFolder(
    registry: WorkspaceRegistryLike,
    bindings: RemoteWorkspaceBinding[],
    binding: RemoteWorkspaceBinding,
    aliasPath: string,
  ): { title?: string; setTitle?: (title: string) => Promise<unknown>; defaultEnvironmentId?: string } | undefined {
    if (typeof registry.list !== 'function' || registry.environments?.get === undefined) return undefined
    const candidates: NativeWorkspaceRecord[] = []
    for (const record of registry.list()) {
      if (record.defaultEnvironmentId === undefined) continue
      const resources = registry.environments.get(record.defaultEnvironmentId)?.resources ?? []
      if (resources.some(resource => resource.path !== undefined && this.samePath(resource.path, aliasPath))) candidates.push(record)
    }
    const own = candidates.find(record => {
      const main = this.workspaceMainPath(registry, record)
      return main !== undefined && this.rootsOf(binding).some(root => this.samePath(root.aliasPath, main))
    })
    if (own !== undefined) return own as { title?: string; setTitle?: (title: string) => Promise<unknown>; defaultEnvironmentId?: string }
    const claimedByOther = candidates.some(record => {
      const main = this.workspaceMainPath(registry, record)
      return main !== undefined && bindings.some(other => other.id !== binding.id && this.rootsOf(other).some(root => this.samePath(root.aliasPath, main)))
    })
    if (claimedByOther || candidates.length !== 1) return undefined
    return candidates[0] as { title?: string; setTitle?: (title: string) => Promise<unknown>; defaultEnvironmentId?: string }
  }

  /**
   * Align a native workspace's folder list with the binding's roots. Managed
   * folders (under the alias root) are owned by the binding and rewritten to
   * exactly its roots, primary first; folders outside the alias root are the
   * user's own additions (native Edit dialog) and are preserved after them.
   * A no-op when already aligned, and on hosts without the environments face.
   */
  private async reconcileRootResources(
    registry: WorkspaceRegistryLike,
    binding: RemoteWorkspaceBinding,
    envId: string | undefined,
  ): Promise<void> {
    const environments = registry.environments
    // Without `get` the current list is unreadable: writing blind every sync
    // would churn updatedAt and could clobber folders we cannot see. Skip.
    if (envId === undefined || environments?.setResources === undefined || environments.get === undefined) return
    const desired = this.rootsOf(binding).map(root => root.aliasPath)
    const currentResources = environments.get(envId)?.resources ?? []
    const currentDirs = currentResources
      .filter(resource => (resource.kind === undefined || resource.kind === 'dir') && typeof resource.path === 'string')
      .map(resource => resource.path as string)
    // Non-dir resources are not ours to interpret; carry them through
    // untouched (after the dirs) instead of silently dropping them.
    const otherResources = currentResources.filter(resource => !(resource.kind === undefined || resource.kind === 'dir'))
    // Loose (sidecar-recorded) dirs survive reconcile too: adoption runs
    // after this pass and claims them into `desired` on the next sync.
    const looseDirs = Object.keys(this.deps.store.listLooseRoots()).map(name => join(aliasRoot(), name))
    // `loose-*` dirs are preserved even without a sidecar: after a binary
    // downgrade the sidecar is lost, and stripping the folder from the
    // native environment would silently vanish a directory the user added.
    const preservedDirs = currentDirs.filter(path => !this.contains(aliasRoot(), path)
      || looseDirs.some(loose => this.samePath(loose, path))
      || (path.split(/[\\/]/).pop() ?? '').startsWith('loose-'))
    // Preserve the stored order of still-desired managed folders: resources[0]
    // is the host's main directory, and a user who promoted another root in
    // the native dialog must not be silently reverted to primary-first.
    // New roots append after the kept order; a managed folder the user
    // removed is re-added at the end (managed folders stay plugin-owned).
    const orderedDesired = [...desired].sort((a, b) => {
      const ia = currentDirs.findIndex(path => this.samePath(path, a))
      const ib = currentDirs.findIndex(path => this.samePath(path, b))
      return (ia === -1 ? Number.POSITIVE_INFINITY : ia) - (ib === -1 ? Number.POSITIVE_INFINITY : ib)
    })
    const mergedDirs = [...orderedDesired, ...preservedDirs.filter(path => !desired.some(candidate => this.samePath(candidate, path)))]
    // The stored first folder is the host's main directory: if the user
    // promoted a preserved folder (or a loose dir) to main in the native
    // dialog, keep it first instead of reverting to primary-first. The
    // binding's own primary for routing is unaffected (roots are matched
    // per-folder regardless of environment order).
    const head = currentDirs[0]
    const merged = head !== undefined && mergedDirs.some(path => this.samePath(path, head)) && !this.samePath(mergedDirs[0] as string, head)
      ? [head, ...mergedDirs.filter(path => !this.samePath(path, head))]
      : mergedDirs
    if (merged.length === currentDirs.length && merged.every((path, index) => this.samePath(path, currentDirs[index] as string))) return
    await environments.setResources(envId, [
      ...merged.map(path => ({ kind: 'dir' as const, path })),
      ...(otherResources as { kind: 'dir'; path: string }[]),
    ])
  }

  /** Warn once per refusal key per process: syncs run on every workspaces GET. */
  private warnAdoptionOnce(key: string, message: string): void {
    if (this.adoptionRefusals.has(key)) return
    this.adoptionRefusals.add(key)
    try {
      this.ctx.logger.warn(message)
    } catch { /* logging must never break routing */ }
  }

  /**
   * Point a just-adopted loose folder at its root alias dir in the native
   * environment. Without this the environment keeps the loose-* path: it
   * is no root's alias dir, so sessions the host starts there (loose folder
   * promoted to main) route LOCAL — transparent routing silently off —
   * and reconcile would preserve the stale folder forever.
   */
  private async rewriteLooseResource(
    registry: WorkspaceRegistryLike,
    envId: string,
    loosePath: string,
    aliasPath: string,
    dirName: string,
  ): Promise<boolean> {
    const environments = registry.environments
    // No readable/writable environment face: nothing to rewrite, and the
    // adoption itself stands (older hosts route by the loose dir falling
    // under no root — same as before this rewrite existed).
    if (environments?.get === undefined || environments.setResources === undefined) return true
    const resources = environments.get(envId)?.resources ?? []
    if (!resources.some(resource => resource.path !== undefined && this.samePath(resource.path, loosePath))) return true
    // The host realpaths every entry setResources receives and rejects
    // missing directories, so the adopted root alias dir must EXIST first:
    // on a fresh adoption it was minted by setWorkspaceRoots moments ago
    // and this sync's mkdir pass already ran. Create it here; a failure
    // keeps the sidecar so the next sync retries whole.
    try {
      mkdirSync(aliasPath, { recursive: true })
    } catch (error) {
      this.warnAdoptionOnce(`rewrite-mkdir:${dirName}`, `[remote-vs] loose root ${dirName} adopted but its alias dir could not be created: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    try {
      // Dedupe after mapping: on a retry sync, reconcile may already have
      // appended the adopted alias dir alongside the still-present loose
      // one — mapping loose->alias then would duplicate the alias entry,
      // which the host rejects, wedging the retry forever. Keep the first
      // occurrence of each folder; the loose entry's removal is the point.
      const mapped = resources.map(resource =>
        resource.path !== undefined && this.samePath(resource.path, loosePath)
          ? { ...resource, path: aliasPath }
          : resource)
      const deduped = mapped.filter((resource, index) => resource.path === undefined
        || mapped.findIndex(other => other.path !== undefined && this.samePath(other.path, resource.path as string)) === index)
      await environments.setResources(envId, deduped as { kind: 'dir'; path: string }[])
      return true
    } catch (error) {
      this.warnAdoptionOnce(`rewrite:${dirName}`, `[remote-vs] loose root ${dirName} adopted but its environment folder could not be rewritten: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /**
   * Adopt materialized-but-unowned alias dirs (looseRoots sidecar) into the
   * binding whose native workspace now lists them as folders. This is how a
   * folder picked through the native Edit dialog's directory flow becomes a
   * binding root: the occupant materialized the dir and recorded the sidecar,
   * the dialog saved it into the environment, and the next sync claims it.
   * A sidecar whose alias differs from the owning binding's alias is refused
   * (kept, with a warning) rather than adopted across hosts.
   */
  private async adoptLooseRoots(
    registry: WorkspaceRegistryLike,
    bindings: RemoteWorkspaceBinding[],
    registered: readonly NativeWorkspaceRecord[],
  ): Promise<void> {
    const loose = this.deps.store.listLooseRoots()
    if (Object.keys(loose).length === 0 || registry.environments?.get === undefined) return
    const managed = bindings.flatMap(binding => this.rootsOf(binding).map(root => root.aliasPath))
    for (const record of registered) {
      if (record.defaultEnvironmentId === undefined) continue
      const resources = registry.environments.get(record.defaultEnvironmentId)?.resources ?? []

      // Owner = primarily the binding whose MAIN folder this is; fall back
      // to any binding with a root folder in the environment (covers a loose
      // folder the user promoted to main in the dialog — it must adopt in
      // this same sync, not the next one). An environment listing two
      // bindings' roots adopts into the main-folder owner, not list order.
      const mainPath = this.workspaceMainPath(registry, record)
      let ownerIndex = mainPath === undefined ? -1 : bindings.findIndex(binding =>
        this.rootsOf(binding).some(root => this.samePath(root.aliasPath, mainPath)))
      if (ownerIndex < 0) ownerIndex = bindings.findIndex(binding =>
        resources.some(resource => resource.path !== undefined
          && this.rootsOf(binding).some(root => this.samePath(root.aliasPath, resource.path as string))))
      if (ownerIndex < 0) continue

      const owner = bindings[ownerIndex] as RemoteWorkspaceBinding

      for (const resource of resources) {
        const path = resource.path
        if (path === undefined || !this.contains(aliasRoot(), path) || managed.some(candidate => this.samePath(candidate, path))) continue
        // Only direct children of the alias root are adoptable loose dirs;
        // deeper paths belong to managed roots' subtrees, never to a sidecar.
        if (!this.samePath(dirname(resolve(path)), aliasRoot())) continue
        const dirName = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
        const sidecar = loose[dirName]
        if (sidecar === undefined) continue
        if (sidecar.alias !== owner.alias) {
          try {
            this.warnAdoptionOnce(`alias:${dirName}:${sidecar.alias}`, `[remote-vs] loose root ${dirName} is for alias ${sidecar.alias}, not ${owner.alias}; not adopting`)
          } catch { /* logging must never break routing */ }
          continue
        }
        // Idempotent retry: a previous sync may have adopted the path but
        // failed to drop the sidecar. Consume it instead of re-validating
        // into a duplicate-root error forever.
        const alreadyAdopted = this.rootsOf(owner).find(root => root.path === sidecar.remotePath)
        if (alreadyAdopted !== undefined) {
          // Drop the sidecar ONLY once the environment rewrite landed:
          // dropping it on failure would strand the loose folder forever
          // (adoption could never see it again, reconcile preserves it).
          const rewritten = await this.rewriteLooseResource(registry, record.defaultEnvironmentId as string, path, this.aliasPathFor(owner.id, alreadyAdopted.id), dirName)
          if (rewritten) {
            try { this.deps.store.dropLooseRoot(dirName) } catch { /* next sync retries the drop */ }
          }
          managed.push(path)
          continue
        }
        try {
          const updated = this.deps.store.setWorkspaceRoots(owner.id, [...this.rootsOf(owner).map(root => root.path), sidecar.remotePath])
          const adoptedRoot = updated.roots.find(root => root.path === sidecar.remotePath)
          const rewritten = adoptedRoot !== undefined
            ? await this.rewriteLooseResource(registry, record.defaultEnvironmentId as string, path, this.aliasPathFor(owner.id, adoptedRoot.id), dirName)
            : false
          if (!rewritten) {
            // Keep the sidecar: the next sync's idempotent branch retries
            // the rewrite (the alias dir now exists, so it can succeed).
            managed.push(path)
            bindings[ownerIndex] = updated
            continue
          }
          try {
            this.deps.store.dropLooseRoot(dirName)
          } catch (error) {
            // Adoption landed; a stuck sidecar self-heals via the idempotent
            // branch above on the next sync. Warn, never rethrow into a loop.
            try {
              this.ctx.logger.warn(`[remote-vs] loose root ${dirName} adopted but its sidecar could not be dropped: ${error instanceof Error ? error.message : String(error)}`)
            } catch { /* logging must never break routing */ }
          }
          managed.push(path)
          bindings[ownerIndex] = updated
          try {
            this.ctx.logger.info(`[remote-vs] adopted loose root ${dirName} (${sidecar.remotePath}) into workspace ${owner.id}`)
          } catch { /* logging must never break routing */ }
        } catch (error) {
          try {
            this.warnAdoptionOnce(`refused:${dirName}:${owner.id}`, `[remote-vs] loose root ${dirName} adoption refused: ${error instanceof Error ? error.message : String(error)}`)
          } catch { /* logging must never break routing */ }
        }
      }
    }
  }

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
  forgetNativeWorkspace(nativeId: string): string | undefined {
    const mapped = this.nativeWorkspaces.get(nativeId)
    if (mapped === undefined) return undefined
    this.nativeWorkspaces.delete(nativeId)
    const bindings = this.deps.store.listWorkspaces()
    // Current maps store the owning binding id directly. Pre-multi-root
    // builds stored the main alias path, whose basename is the binding id;
    // keep that fallback for maps built before this code shipped.
    if (bindings.some(binding => binding.id === mapped)) {
      return this.deps.store.removeWorkspace(mapped) ? mapped : undefined
    }
    if (!this.contains(aliasRoot(), mapped)) return undefined
    const basename = mapped.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop() ?? ''
    if (basename === '' || !bindings.some(binding => binding.id === basename)) return undefined
    return this.deps.store.removeWorkspace(basename) ? basename : undefined
  }

  // ------------------------------------------------------------ remote contexts

  /** Remote $HOME for one host alias (deploy record, else one probe). */
  async homeFor(alias: string): Promise<string> {
    const home = this.deps.store.require(alias).deploy?.home
    if (home !== undefined && home !== '') return home
    const probed = await probe(this.deps.pool, alias)
    if (!probed.ok || probed.home === undefined || probed.home === '') {
      throw new Error(`cannot locate remote home for ${alias}: ${probed.error ?? 'probe failed'}`)
    }
    return probed.home
  }

  /** Best-effort remote mkdir -p (for paths the fs seam cannot create). */
  async mkdirRemote(alias: string, dir: string): Promise<void> {
    if (!dir.startsWith('/')) throw new Error(`refusing non-absolute remote dir: ${dir}`)
    const quoted = `'${dir.replace(/'/g, `'\\''`)}'`
    const result = await this.deps.pool.exec(alias, `mkdir -p ${quoted} && chmod 700 ${quoted}`, { timeoutMs: 15000 })
    if (!result.success) {
      throw new Error(`remote mkdir failed: ${result.stderr || result.error || `exit ${result.exitCode}`}`)
    }
  }

  /**
   * TTL-sweep one host's spill root (retention, best effort).
   *
   * Deliberately narrow: the command is built by `spill-retention.ts` (absolute
   * path under that host's `$HOME`, `session-*` children only, depth 1), so this
   * method cannot be talked into deleting an arbitrary directory. Callers treat a
   * rejection as a warning, never as an operation failure.
   */
  async sweepSpillRoot(alias: string, home: string, ttlDays: number): Promise<void> {
    const result = await this.deps.pool.exec(alias, spillSweepCommand(home, ttlDays), { timeoutMs: 20000 })
    if (!result.success) {
      throw new Error(`remote spill sweep failed: ${result.stderr || result.error || `exit ${result.exitCode}`}`)
    }
  }

  /** Remove one session's spill directory when it is older than the TTL (best effort). */
  async sweepSpillDir(alias: string, dir: string, ttlDays: number): Promise<void> {
    const result = await this.deps.pool.exec(alias, spillDirSweepCommand(dir, ttlDays), { timeoutMs: 20000 })
    if (!result.success) {
      throw new Error(`remote spill dir sweep failed: ${result.stderr || result.error || `exit ${result.exitCode}`}`)
    }
  }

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
  async helperLane(alias: string): Promise<{ open: boolean; channels: number; held: number } | undefined> {
    // A record that is still dialing is not an answer: awaiting it would make the
    // monitor wait out the handshake (45 s worst case) for a read-only poll.
    if (this.dialingRpc.has(alias)) return undefined
    const pending = this.rpcs.get(alias)
    if (pending === undefined) return undefined
    const conn = await pending.catch(() => undefined)
    if (conn === undefined || !conn.alive) return undefined
    // One channel is the whole helper transport (exec + JSON-RPC frames).
    return { open: true, channels: 1, held: conn.inFlight }
  }

  /** Drop one host's RPC + fs view + proc runtime (call after host update/delete). */
  async dropHost(alias: string): Promise<void> {
    this.fsReady.delete(alias)
    // Host edit/delete: what failed before says nothing about the new
    // coordinates, so the dial cooldown starts over too.
    this.dialFailures.delete(alias)
    this.ptcDialFailures.delete(alias)
    // Cancel every in-flight dial for this alias FIRST: a handshake still waiting
    // for ready/exec/hello must stop now, not wait out its deadline while the
    // rest of this method runs. Marking `cancelled` also stops a dial that is
    // still in deploy/probe from installing a connection after the drop.
    for (const attempt of this.dialAttempts) {
      if (attempt.alias !== alias) continue
      attempt.cancelled = true
      this.dialAttempts.delete(attempt)
      for (const conn of attempt.conns) void conn.dispose().catch(() => undefined)
    }
    const rpc = this.rpcs.get(alias)
    this.rpcs.delete(alias)
    // The "still dialing" mark belongs to the record just dropped: a host edit
    // must not leave the monitor saying "cannot say" for a dial nobody will use.
    if (rpc !== undefined && this.dialingRpc.get(alias) === rpc) this.dialingRpc.delete(alias)
    if (rpc !== undefined) {
      // Do NOT await the pending dial. It may still sit in deploy/probe (nothing
      // to abort there) or in a handshake whose promise ignores cancellation,
      // and a host edit/delete must not hang on it. A connection that arrives
      // after the drop is closed here instead of being orphaned.
      void rpc.then(
        conn => conn.dispose().catch(() => undefined),
        () => undefined,
      )
    }
    // PTC keeps an independent connection; a host edit/delete must tear it
    // down too, or the old helper's lease/process handles outlive the record.
    const ptc = this.ptcLinks.get(alias)
    this.ptcLinks.delete(alias)
    if (ptc !== undefined) {
      void ptc.then(
        link => link.conn.dispose().catch(() => undefined),
        () => undefined,
      )
    }
    const proc = this.procs.get(alias)
    this.procs.delete(alias)
    if (proc !== undefined) await proc.dispose().catch(() => undefined)
    const view = this.fsViews.get(alias)
    this.fsViews.delete(alias)
    if (view !== undefined) {
      // Same rule as the RPC pending: a view built on a cancelled dial rejects
      // promptly, but a never-settling view must not hold up the drop. Its
      // child fiber is still torn down when it arrives.
      void view.then(
        async resolved => {
          try {
            await resolved.child.fiber.dispose()
          } catch {
            // Teardown is best-effort: the resource is going away either way.
          }
        },
        () => undefined,
      )
    }
  }

  async dispose(): Promise<void> {
    for (const alias of new Set([...this.rpcs.keys(), ...this.ptcLinks.keys(), ...this.fsViews.keys(), ...this.procs.keys()])) {
      await this.dropHost(alias).catch(() => undefined)
    }
  }

  /** Remote fs view for one host alias (official fs-ssh on our RPC). */
  async fsFor(alias: string): Promise<FileSystem> {
    const ready = this.fsReady.get(alias)
    if (ready !== undefined) {
      // The view's ssh provider is bound to the connection that existed when
      // the view was built, and nothing in the RPC layer redials on
      // invalidation — so a warm view whose connection died stays broken for
      // the rest of the process (`dropHost`, on host edit/delete, is the only
      // other eviction point). Verify liveness on every hit; a dead view drops
      // out of the cache and re-enters the single-flight path below.
      if (ready.conn.alive) return ready.fs
      this.evictFsView(alias)
    }
    let pending = this.fsViews.get(alias)
    if (pending === undefined) {
      pending = this.createFsView(alias)
      this.fsViews.set(alias, pending)
      void pending.catch(() => {
        if (this.fsViews.get(alias) === pending) this.fsViews.delete(alias)
      })
    }
    const view = await pending
    this.fsReady.set(alias, view)
    return view.fs
  }

  /**
   * Drop one alias's cached fs view. `fsViews` keeps the resolved promise, so
   * leaving that entry in place would hand the next caller the same dead
   * closure. The child fiber owns the fs-ssh instance, so it is torn down
   * best-effort: the connection is already dead, nothing in flight through it
   * can succeed, and a failed teardown must not block the rebuild.
   */
  private evictFsView(alias: string): void {
    this.fsReady.delete(alias)
    const view = this.fsViews.get(alias)
    this.fsViews.delete(alias)
    if (view === undefined) return
    void view.then(resolved => resolved.child.fiber.dispose()).catch(() => undefined)
  }

  /** Sync accessor for already-warm views (sync seams only, never creates). */
  cachedFs(alias: string): FileSystem | undefined {
    return this.fsReady.get(alias)?.fs
  }

  /** Shared ssh process runtime for one host alias. */
  procFor(alias: string): SshProcRuntime {
    let runtime = this.procs.get(alias)
    if (runtime === undefined) {
      runtime = new SshProcRuntime(this.deps.pool, alias)
      this.procs.set(alias, runtime)
    }
    return runtime
  }

  private async createFsView(alias: string): Promise<FsView> {
    const rpc = await this.rpcFor(alias)
    // Remote-adapted sandbox policy: fs-ssh falls back to
    // ctx.sandboxPolicy.resolve() when a call carries no explicit policy, and
    // the helper validates workspaceRoot as an absolute POSIX path — a local
    // Windows root would be rejected. Callers with explicit (rewritten)
    // policies are unaffected; this default only covers policy-less calls
    // (spill, ad-hoc writes) with the remote home as the world root.
    const home = await this.homeFor(alias)
    // Soft read (ctx.get, never throws): the sandboxPolicy service is root
    // infrastructure, but exotic compositions (or a future service rename)
    // must degrade to a sane default, never fail remote fs. The default only
    // covers policy-less calls; explicit (rewritten) policies bypass it
    // entirely. Mode mirrors this deployment (danger-full-access);
    // workspaceRoot is fenced below.
    let parentPolicy: { resolve?: (...args: never[]) => unknown } | undefined
    try {
      const raw: unknown = this.ctx.get('sandboxPolicy')
      parentPolicy = (typeof raw === 'object' && raw !== null ? raw : undefined) as typeof parentPolicy
    } catch {
      parentPolicy = undefined
    }
    const remotePolicy = {
      ...((typeof parentPolicy === 'object' && parentPolicy !== null ? parentPolicy : {}) as Record<string, unknown>),
      resolve: (...args: never[]): unknown => {
        const base = typeof parentPolicy?.resolve === 'function' ? parentPolicy.resolve(...args) : undefined
        const rec = (typeof base === 'object' && base !== null ? base : {}) as Record<string, unknown>
        const root = rec.workspaceRoot
        const workspaceRoot = typeof root === 'string' && root.startsWith('/') ? root : home
        // Mode fallback mirrors this deployment; only reachable when the
        // parent policy service itself is unreadable (inject covers it).
        const mode = typeof rec.mode === 'string' ? rec.mode : 'danger-full-access'
        return { ...rec, mode, workspaceRoot }
      },
    }
    const child = new Context()
    try {
      provideRaw(child, 'ssh', {
        ready: rpc.ready,
        request: (method: string, params: unknown, schema: never, signal?: AbortSignal) =>
          rpc.request(method, params, schema, signal),
        connectStream: () => {
          throw new Error('P2-v1: helper streams are not implemented (processes ride ssh2)')
        },
        dispose: () => rpc.dispose(),
      })
      provideRaw(child, 'sandboxPolicy', remotePolicy)
      const { default: SshFileSystem } = await import('@deepseek-ai/dsh-fs-ssh')
      await child.plugin(SshFileSystem)
      const fs = (child as unknown as Record<string, FileSystem>).fs
      if (fs === undefined) throw new Error('fs-ssh did not provide ctx.fs')
      return { child, fs, conn: rpc }
    } catch (error) {
      try {
        await child.fiber.dispose()
      } catch {
        // Teardown is best-effort: the resource is going away either way.
      }
      throw error
    }
  }

  /** Shared helper RPC connection for one host alias (auto-deploys). */
  async rpcFor(alias: string): Promise<RpcConnection> {
    return this.dial(alias)
  }

  /**
   * The independent PTC helper connection for one host alias.
   *
   * The PTC worker needs helper `process.*` control streams and an embedded
   * PTC bootstrap (protocol 6). That helper build is deployed on demand via
   * the normal versioned path while the existing `rpcs` connection keeps using
   * whatever build it already dialed; only PTC sessions pay the redeploy.
   */
  async ptcFor(alias: string, signal?: AbortSignal): Promise<PtcLink> {
    if (signalAborted(signal)) throw signalAbortError(signal)
    for (let retry = 0; ; retry += 1) {
      if (signalAborted(signal)) throw signalAbortError(signal)
      let pending = this.ptcLinks.get(alias)
      if (pending === undefined) {
        this.assertPtcDialAllowed(alias)
        const attempt: DialAttempt = { alias, cancelled: false, conns: new Set() }
        const started = attempt
        this.dialAttempts.add(started)
        pending = this.openPtc(alias, started)
        this.ptcLinks.set(alias, pending)
        this.ptcDialAttempts.set(pending, started)
        const settled = pending
        void settled.then(
          link => {
            this.dialAttempts.delete(started)
            if (started.cancelled) void link.conn.dispose().catch(() => undefined)
          },
          error => {
            this.dialAttempts.delete(started)
            if (this.ptcLinks.get(alias) === settled) this.ptcLinks.delete(alias)
            if (!started.cancelled) this.notePtcDialFailure(alias, error)
          },
        )
      }
      const dial = this.ptcDialAttempts.get(pending)
      let link: PtcLink
      try {
        link = await raceSignal(pending, signal)
      } catch (error) {
        if (dial?.cancelled === true) throw this.ptcDialCancelled(alias)
        throw error
      }
      if (dial?.cancelled === true) {
        void link.conn.dispose().catch(() => undefined)
        throw this.ptcDialCancelled(alias)
      }
      if (link.conn.alive) {
        this.ptcDialFailures.delete(alias)
        return link
      }
      if (this.ptcLinks.get(alias) === pending) this.ptcLinks.delete(alias)
      void link.conn.dispose().catch(() => undefined)
      if (retry >= DIAL_IMMEDIATE_RETRIES) {
        const detail = `PTC helper connection for ${alias} closed right after dialing`
        this.notePtcDialFailure(alias, new Error(detail))
        throw new Error(`${detail} after ${retry + 1} attempt(s)`)
      }
    }
  }

  /** Dial one PTC helper link, deploying the PTC-capable helper build first. */
  private async openPtc(alias: string, attempt: DialAttempt): Promise<PtcLink> {
    if (attempt.cancelled) throw this.ptcDialCancelled(alias)
    const entry: RemoteHostEntry = this.deps.store.require(alias)
    let deploy = entry.deploy
    let platform = deploy?.helper?.platform ?? ''
    if (platform === '') {
      const probed = await probe(this.deps.pool, alias)
      if (attempt.cancelled) throw this.ptcDialCancelled(alias)
      if (!probed.ok || probed.platform === 'unknown' || probed.platform === '') {
        throw new Error(`PTC helper for ${alias}: cannot determine remote platform (${probed.error ?? 'probe failed'})`)
      }
      platform = probed.platform
    }
    // SEC-D1-N1: walk the TRUSTED PTC candidates newest-first. `listPtcHelpers`
    // already excludes unpinned self-built builds (unless opted in) and pin
    // mismatches, so an untrusted newer entry cannot shadow the vendored one;
    // and if a candidate nevertheless cannot be pushed (e.g. its tarball no
    // longer hashes to its sidecar on recompute), fall through to the next
    // trusted candidate instead of failing the dial outright.
    const candidates = listPtcHelpers(platform)
    if (candidates.length === 0) {
      throw new Error(
        `PTC helper for ${alias}: no cached helper with PTC bootstrap protocol >= 6 for ${platform}; `
        + 'install/rebuild the vendored dsh-ssh-helper first',
      )
    }
    let helper = deploy?.helper
    let home = deploy?.home
    let cached: (typeof candidates)[number] | undefined
    let lastFailure: string | undefined
    for (const candidate of candidates) {
      if (attempt.cancelled) throw this.ptcDialCancelled(alias)
      deploy = this.deps.store.require(alias).deploy
      helper = deploy?.helper
      home = deploy?.home
      if (helper !== undefined && helper.version === candidate.version && helper.sha256 === candidate.binarySha256 && home !== undefined && home !== '') {
        cached = candidate
        break
      }
      const report = await pushPipeline(this.deps.pool, this.deps.store, alias, {
        version: candidate.version,
        preserveDeployOnFailure: true,
      })
      if (attempt.cancelled) throw this.ptcDialCancelled(alias)
      if (report.action === 'failed') { lastFailure = report.detail; continue }
      deploy = this.deps.store.require(alias).deploy
      helper = deploy?.helper
      home = deploy?.home
      if (helper !== undefined && helper.version === candidate.version && helper.sha256 === candidate.binarySha256 && home !== undefined && home !== '') {
        cached = candidate
        break
      }
      lastFailure = report.detail
    }
    if (cached === undefined) {
      throw new Error(`PTC helper deploy for ${alias} failed: ${lastFailure ?? 'no trusted cached PTC helper could be deployed'}`)
    }
    if (helper === undefined || home === undefined || home === '') {
      throw new Error(`PTC helper for ${alias}: deploy record did not retain helper coordinates`)
    }
    if (helper.version !== cached.version || helper.sha256 !== cached.binarySha256) {
      throw new Error(
        `PTC helper for ${alias}: deployed helper ${helper.version}/${helper.sha256.slice(0, 12)}… `
        + `does not match cached PTC build ${cached.version}/${cached.binarySha256.slice(0, 12)}…`,
      )
    }
    if (!HELPER_VERSION_RE.test(helper.version) || !HELPER_PLATFORMS.has(platform)) {
      throw new Error(`PTC helper for ${alias}: invalid helper coordinates`)
    }
    const helperPath = `${home}/.dsh-helpers/dsh-ssh-helper-${helper.version}-${platform}/dsh-ssh-helper`
    if (attempt.cancelled) throw this.ptcDialCancelled(alias)
    // This is a NEW dial of the PTC helper. The ordinary `rpcs` connection is
    // untouched: an already-open fs/sandbox link keeps its helper process, and
    // the PTC link owns its own SSH client, lease and control streams.
    const conn = new RpcConnection({
      entry: this.deps.store.require(alias),
      helperPath,
      helperHash: helper.sha256,
      workspace: home,
      leaseMs: 60000,
      openSocket: () => this.deps.pool.openRoutedSocket(alias),
      hostVerifier: this.deps.pool.hostVerifierFor(alias),
      makeClient: this.deps.makeClient,
    })
    attempt.conns.add(conn)
    try {
      const hello = await conn.ready
      attempt.conns.delete(conn)
      if (attempt.cancelled) {
        await conn.dispose().catch(() => undefined)
        throw this.ptcDialCancelled(alias)
      }
      return {
        conn,
        workerPath: hello.executable,
        helperPath,
        helperHash: helper.sha256,
        home,
        version: helper.version,
        platform,
      }
    } catch (error) {
      attempt.conns.delete(conn)
      await conn.dispose().catch(() => undefined)
      throw error
    }
  }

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
  private async dial(alias: string): Promise<RpcConnection> {
    for (;;) {
      this.assertDialAllowed(alias)
      let pending = this.rpcs.get(alias)
      let attempt: DialAttempt | undefined
      if (pending === undefined) {
        attempt = { alias, cancelled: false, conns: new Set() }
        const started = attempt
        this.dialAttempts.add(started)
        pending = this.openRpc(alias, started)
        this.rpcs.set(alias, pending)
        this.dialingRpc.set(alias, pending)
        const settled = pending
        void settled.then(
          () => {
            this.dialAttempts.delete(started)
            // Identity guard: a host edit (`dropHost`) can start a SECOND dial while
            // this one settles, and an unconditional delete would clear the new
            // dial's mark — `helperLane` would then wait out that dial and the
            // monitor would freeze for it, the exact thing this set prevents.
            if (this.dialingRpc.get(alias) === settled) this.dialingRpc.delete(alias)
            // A cancelled chain that still resolved describes the OLD host: it
            // must not clear a failure the NEW dial has already recorded.
            if (!started.cancelled) this.dialFailures.delete(alias)
          },
          (error: unknown) => {
            this.dialAttempts.delete(started)
            if (this.dialingRpc.get(alias) === settled) this.dialingRpc.delete(alias)
            if (this.rpcs.get(alias) === settled) this.rpcs.delete(alias)
            // A dial cancelled by a host edit/delete says nothing about the new
            // coordinates: no failure count, no cooldown for the replacement.
            if (!started.cancelled) this.noteDialFailure(alias, error)
          },
        )
      }
      const conn = await pending
      if (conn.alive) return conn
      // A host edit (`dropHost`) cancelled this chain: it owns the cleanup, so do
      // not start another dial behind its back.
      if (attempt?.cancelled === true) {
        void conn.dispose().catch(() => undefined)
        throw this.dialCancelled(alias)
      }
      // Still the current entry: this caller owns the eviction. Delete and
      // install the replacement synchronously before yielding, so every waiter
      // that woke on the same dead promise sees the new entry and joins it
      // instead of racing to dial its own connection.
      if (this.rpcs.get(alias) !== pending) continue
      // Discarding the connection must RELEASE its transport first. `alive` goes
      // false as soon as the helper channel dies, but the ssh2 `Client` under it
      // is still an open socket: an invalidated connection closes only its RPC
      // peer, and `Channel.destroy()` does not end the session — so dropping the
      // cache entry alone left one Client (with its 30s keepalive) alive per
      // failed dial, accumulating until the plugin unloaded. `dispose()` is the
      // one path that reaches `teardownTransport()` (peer → channel → Client).
      void conn.dispose().catch(() => undefined)
      this.rpcs.delete(alias)
      // Loop to install (or join) the replacement chain. The retry budget is
      // spent inside `openRpc`, so a rejection shared by every waiter ends the
      // call rather than starting another dial chain behind its back.
    }
  }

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
  private async openRpc(alias: string, dial: DialAttempt): Promise<RpcConnection> {
    for (let attempt = 0; ; attempt += 1) {
      if (dial.cancelled) throw this.dialCancelled(alias)
      const conn = await this.createRpc(alias, dial)
      // `createRpc` already refuses to return a connection after a drop (it
      // checks the token after every await and after `ready`). A connection that
      // resolves inside the tiny window after that last check is disposed by
      // `dropHost`'s own `rpc.then` handler, and still returned here so a caller
      // already awaiting the chain sees the same live object the P1 gate pins.
      if (conn.alive) return conn
      const detail = conn.diagnostics
      void conn.dispose().catch(() => undefined)
      if (attempt < DIAL_IMMEDIATE_RETRIES) continue
      const reason = 'helper connection closed right after dialing'
        + (detail === '' ? ' (the helper wrote nothing to stderr)' : ` — helper stderr: ${detail}`)
      throw new Error(`helper RPC for ${alias} is unavailable after ${attempt + 1} attempt(s): ${reason}`)
    }
  }

  /** The error a `dropHost`-cancelled dial rejects with (never counted as a failure). */
  private dialCancelled(alias: string): Error {
    return new Error(`helper RPC dial for ${alias} was cancelled because the host was updated or removed`)
  }

  private ptcDialCancelled(alias: string): Error {
    return new Error(`PTC helper dial for ${alias} was cancelled because the host was updated or removed`)
  }

  /** Fail fast while an alias's PTC dials are cooling down; never affects ordinary RPC. */
  private assertPtcDialAllowed(alias: string): void {
    const state = this.ptcDialFailures.get(alias)
    if (state === undefined) return
    const remaining = state.retryAt - Date.now()
    if (remaining <= 0) return
    if (this.deps.store.require(alias).updatedAt > state.lastFailureAt) {
      this.ptcDialFailures.delete(alias)
      return
    }
    throw new Error(
      `PTC helper for ${alias} is cooling down for ${Math.ceil(remaining / 1000)}s after `
      + `${state.failures} consecutive failure(s): ${state.reason}`,
    )
  }

  private notePtcDialFailure(alias: string, error: unknown): void {
    const failures = (this.ptcDialFailures.get(alias)?.failures ?? 0) + 1
    const now = Date.now()
    this.ptcDialFailures.set(alias, {
      failures,
      retryAt: now + (failures <= 1
        ? 0
        : Math.min(DIAL_BACKOFF_BASE_MS * 2 ** Math.min(failures - 2, 5), DIAL_BACKOFF_CAP_MS)),
      lastFailureAt: now,
      reason: error instanceof Error ? error.message : String(error),
    })
  }

  /** Fail fast while an alias is inside its cooldown; the cooldown never dials. */
  private assertDialAllowed(alias: string): void {
    const state = this.dialFailures.get(alias)
    if (state === undefined) return
    const remaining = state.retryAt - Date.now()
    if (remaining <= 0) return
    // Any host-record write after the failure (a host edit, or a manual deploy
    // through the Settings button) may have fixed the cause, so it releases the
    // cooldown instead of swallowing the user's fix.
    //
    // INVARIANT: for a failure recorded during one attempt, `updatedAt` must
    // stay OLDER than `lastFailureAt`. `setDeploy` writes the host record too,
    // and its stamp lands between the failed deploy and the dial failure that
    // follows, so the ordering holds. Recording the dial failure BEFORE the
    // deploy write would make every failure release its own cooldown and turn
    // this gate into a no-op.
    if (this.deps.store.require(alias).updatedAt > state.lastFailureAt) {
      this.dialFailures.delete(alias)
      return
    }
    throw new Error(
      `helper RPC for ${alias} is cooling down for ${Math.ceil(remaining / 1000)}s after `
      + `${state.failures} consecutive failure(s): ${state.reason}`,
    )
  }

  private noteDialFailure(alias: string, error: unknown): void {
    const failures = (this.dialFailures.get(alias)?.failures ?? 0) + 1
    const now = Date.now()
    this.dialFailures.set(alias, {
      failures,
      // The FIRST consecutive failure does not block. A cooldown exists to stop
      // a storm, and one failure is not a storm — but it used to cost the caller
      // every call it made for the next second, which turns a single network
      // blip into a visibly broken turn. From the second failure on the backoff
      // is 1s, 2s, 4s … capped, so a persistent condition still backs right off.
      retryAt: now + (failures <= 1
        ? 0
        : Math.min(DIAL_BACKOFF_BASE_MS * 2 ** Math.min(failures - 2, 5), DIAL_BACKOFF_CAP_MS)),
      lastFailureAt: now,
      reason: error instanceof Error ? error.message : String(error),
    })
  }

  private async createRpc(alias: string, dial: DialAttempt, allowRedeploy = true): Promise<RpcConnection> {
    if (dial.cancelled) throw this.dialCancelled(alias)
    const entry: RemoteHostEntry = this.deps.store.require(alias)
    let deploy = entry.deploy
    if (deploy?.artifact === undefined || !deploy.artifact.startsWith('dsh-ssh-helper/') || deploy.helper === undefined) {
      // A failed deploy never writes `helper`, so this predicate stays true
      // forever and every remote file operation re-ran the whole pipeline
      // (probe + up to 45MB upload + install). `deployFailure` separates
      // "never deployed" (no ledger on the record) from "deployed and failed",
      // and reports the remaining backoff for the latter. The Settings deploy
      // button calls pushPipeline directly, so it still retries immediately.
      const failure = deployFailure(deploy)
      if (failure !== undefined && failure.retryInMs > 0) {
        throw new Error(
          `helper deploy for ${alias} failed ${failure.attempts} time(s); next automatic attempt in `
          + `${Math.ceil(failure.retryInMs / 1000)}s (deploy it again from Settings to force one now)`,
        )
      }
      // First contact (or legacy marker): auto-deploy, VSCode-style.
      const report = await pushPipeline(this.deps.pool, this.deps.store, alias)
      if (dial.cancelled) throw this.dialCancelled(alias)
      if (report.action === 'failed') {
        throw new Error(`helper auto-deploy failed: ${report.detail}`)
      }
      if (report.action === 'pushed') this.notifyHelperPush(alias, report)
      deploy = this.deps.store.require(alias).deploy
    }
    const helper = deploy?.helper
    if (helper === undefined) throw new Error(`no helper deployed for ${alias}`)
    let home = deploy?.home
    let platform = helper.platform
    if (home === undefined || home === '' || platform === undefined || platform === '') {
      // Pre-P2 deploy record: backfill coordinates with one probe.
      const probed = await probe(this.deps.pool, alias)
      if (dial.cancelled) throw this.dialCancelled(alias)
      if (!probed.ok || probed.home === undefined || probed.home === '') {
        throw new Error(`cannot locate remote home for ${alias}: ${probed.error ?? 'probe failed'}`)
      }
      home = probed.home
      platform = platform && platform !== '' ? platform : probed.platform === 'unknown' ? undefined : probed.platform
      if (platform === undefined) throw new Error(`cannot locate helper platform for ${alias}`)
    }
    // Upgrade-day self-heal: a record written by an older plugin names a helper
    // of another wire protocol. Both sides pin the protocol as a literal, so
    // dialing it can only fail — and the first-contact predicate above never
    // re-runs the pipeline for a record that already has a helper. The local
    // cache still knows that build's protocol, so a foreign generation is
    // treated as stale and the cached build this plugin speaks is pushed. A pin
    // to an older build of the SAME protocol is left alone (rollback stays
    // intact); an uncached build is left for the handshake to explain.
    const storedProtocol = protocolOfStoredHelper(helper.sha256, platform)
    if (allowRedeploy && storedProtocol !== undefined && storedProtocol !== EXPECTED_HELPER_PROTOCOL) {
      try {
        this.ctx.logger.info(
          `[remote-vs] helper on ${alias} speaks wire protocol ${storedProtocol}, this build speaks `
          + `${EXPECTED_HELPER_PROTOCOL}; re-deploying before dialing`,
        )
      } catch {
        // Logging must never prevent the heal.
      }
      const report = await pushPipeline(this.deps.pool, this.deps.store, alias)
      if (dial.cancelled) throw this.dialCancelled(alias)
      if (report.action === 'failed') {
        throw new Error(`helper re-deploy after a wire-protocol change failed: ${report.detail}`)
      }
      if (report.action === 'pushed') this.notifyHelperPush(alias, report)
      // Re-read the refreshed record; a second mismatch is handed to the
      // handshake so its error explains what the pipeline could not fix.
      return this.createRpc(alias, dial, false)
    }
    // The stored version/platform are assembled into a path the remote login
    // shell will execute (and worlds re-reads them from a store file a
    // hand edit can corrupt). The deploy pipeline writes only charset-clean
    // values; anything else here is refused outright instead of being
    // carried into the remote command on the strength of quoting alone.
    if (!HELPER_VERSION_RE.test(helper.version)) {
      throw new Error(`invalid helper version stored for ${alias}; re-deploy the helper from Settings`)
    }
    if (!HELPER_PLATFORMS.has(platform)) {
      throw new Error(`invalid helper platform stored for ${alias}; re-deploy the helper from Settings`)
    }
    if (dial.cancelled) throw this.dialCancelled(alias)
    const helperPath = `${home}/.dsh-helpers/dsh-ssh-helper-${helper.version}-${platform}/dsh-ssh-helper`
    const conn = new RpcConnection({
      entry: this.deps.store.require(alias),
      helperPath,
      helperHash: helper.sha256,
      workspace: home,
      leaseMs: 60000,
      // The helper dials its OWN ssh2 client, so it must be handed the route the
      // pool would take (proxy tunnel / jump-host channel): without it a host
      // reachable only through a hop answers exec and SFTP but fails every
      // file/Git path that rides the helper. The pool owns the decision and the
      // error layering; this transport releases the transport when it tears down.
      openSocket: () => this.deps.pool.openRoutedSocket(alias),
      // Same host-key record as every pool dial: the helper connection must
      // refuse a changed key exactly like the pool (it carries the same
      // stored password/key).
      hostVerifier: this.deps.pool.hostVerifierFor(alias),
      // Test seam mirrored from `RpcConnection`: never set in production.
      makeClient: this.deps.makeClient,
    })
    dial.conns.add(conn)
    try {
      await conn.ready
    } catch (error) {
      dial.conns.delete(conn)
      await conn.dispose().catch(() => undefined)
      throw error
    }
    dial.conns.delete(conn)
    // A host edit/delete can land between `hello` and this return. The
    // connection is already up, so dispose it here rather than installing it for
    // coordinates that no longer exist.
    if (dial.cancelled) {
      await conn.dispose().catch(() => undefined)
      throw this.dialCancelled(alias)
    }
    return conn
  }

  /**
   * Queue a browser notice for an automatic helper push.
   *
   * Only a REAL push is announced: `skipped-same` means the host already runs
   * this build (the self-heal case where an earlier push updated the remote),
   * and announcing an upload that did not happen would be a lie. The notice
   * rides the next JSON response (`src/notices.ts`), which is exactly the
   * request whose dial needed the helper — the surface the user is looking at.
   */
  private notifyHelperPush(alias: string, report: PushReport): void {
    const version = report.installed?.helper?.version ?? this.deps.store.require(alias).deploy?.helper?.version
    if (version === undefined || version === '') return
    pushHostNotice({ kind: 'helper-pushed', alias, version })
  }
}
