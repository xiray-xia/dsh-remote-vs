/**
 * Remote-PTC preset runtime: one scoped `ptcRuntime` service with a local
 * world and a remote world.
 *
 * The preset's `tool-registry-ptc` and this provider share a named isolate
 * realm, so the global `ptc-runtime` row (and every stock PTC session) stays
 * untouched. Local worlds delegate to an ordinary Node PTC runtime; remote
 * worlds use a second Node PTC runtime whose subprocess and sandbox seams are
 * bound to the durable PTC helper link (control streams + per-host helper
 * path) and the remote routing rules.
 */
import type { Context } from '@deepseek-ai/cordis'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcProgramFormat, PtcRunRequest, PtcRunResult, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import type { ConfinedArgv, SandboxExecutionPolicy, SandboxPolicy, SandboxProvider } from '@deepseek-ai/dsh-sandbox'
import { SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessHandle, SubprocessRuntime, SubprocessSpawnSpec, SubprocessTerminalEnvironment, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { ptcBindingContext, type RemoteWorlds, type WorldRoute } from './p2/worlds.ts'
import { PTC_WORKER_PLACEHOLDER, spawnPtcProcess } from './p2/ptc-process.ts'

type Side = 'local' | 'remote'

/**
 * Subprocess seam for the remote PTC runtime.
 *
 * Only control-pipe PTC worker spawns arrive here; the ordinary Remote preset
 * keeps using the root router and its raw ssh2 process channel. The launch
 * marker is resolved to the current host's helper executable in
 * `PtcRemoteProcess`, so one runtime covers every SSH host.
 */
class PtcSubprocessRuntime {
  constructor(private readonly worlds: () => RemoteWorlds | undefined) {}

  async resolveExecutable(): Promise<string> {
    // The real executable is host-specific and resolved when the worker spawn
    // is routed. Returning the marker avoids a local executable check (the
    // helper lives only on the remote host).
    return PTC_WORKER_PLACEHOLDER
  }

  async terminalEnvironment(): Promise<SubprocessTerminalEnvironment> {
    return { platform: 'posix', defaultShell: '/bin/bash' }
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    const worlds = this.worlds()
    if (worlds === undefined) throw new Error('remote PTC subprocess: remoteWorlds service is unavailable')
    let route: WorldRoute
    try {
      route = worlds.world(spec.cwd, `PTC worker @ ${spec.cwd}`)
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error))
    }
    if (route.kind !== 'remote') {
      throw new Error(`remote PTC subprocess: cwd ${spec.cwd} does not route to a remote world`)
    }
    // Fail-closed guard for the run's resolved binding: a translated remote
    // spelling that resolves to ANOTHER binding (e.g. a nested root aliasFor
    // could not attribute) must never spawn the worker on that other host.
    const bound = ptcBindingContext.getStore()
    if (bound !== undefined && route.id !== bound.id) {
      throw new Error(
        `remote PTC subprocess: cwd ${spec.cwd} routed to ${route.alias}, but this run resolved to ${bound.alias}; refusing to spawn on another host`,
      )
    }
    return spawnPtcProcess(worlds, route.alias, route, spec) as unknown as SubprocessHandle
  }

  async spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    throw new Error('remote PTC worker terminals are not supported')
  }
}

/**
 * Sandbox seam for the remote PTC runtime.
 *
 * The root `sandbox` provider stays the local one; only PTC's worker path
 * calls this object. A remote policy is rewritten and confined through the
 * PTC helper's `sandbox` RPC; a local fallback delegates to the captured root
 * provider (reachable in off/shadow routing).
 */
class PtcSandboxProvider {
  constructor(
    private readonly worlds: () => RemoteWorlds | undefined,
    private readonly local: SandboxProvider | undefined,
  ) {}

  async confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
    let route: WorldRoute = { kind: 'local' }
    const worlds = this.worlds()
    if (worlds !== undefined) {
      try {
        route = worlds.world(policy.workspaceRoot, `PTC sandbox @ ${policy.workspaceRoot}`)
      } catch (error) {
        throw error instanceof Error ? error : new Error(String(error))
      }
    }
    if (route.kind === 'local') {
      if (this.local === undefined) throw new SandboxUnavailableError(policy.mode, 'no local ctx.sandbox provider in the PTC scope')
      return this.local.confine(argv, policy, signal)
    }
    // Same fail-closed guard as the spawn seam: confining for another binding
    // would target the wrong host's helper (and might replace the worker path
    // with that helper's executable).
    const bound = ptcBindingContext.getStore()
    if (bound !== undefined && route.id !== bound.id) {
      throw new Error(
        `remote PTC sandbox: policy root ${policy.workspaceRoot} routed to ${route.alias}, but this run resolved to ${bound.alias}; refusing to confine on another host`,
      )
    }
    if (worlds === undefined) throw new Error('remote PTC sandbox: remoteWorlds service is unavailable')
    const link = await worlds.ptcFor(route.alias, signal)
    // Replace only our launch marker; a sandbox wrapper never contains it, so
    // this is a no-op for the already-confined argv.
    const target = argv.map(arg => arg === PTC_WORKER_PLACEHOLDER ? link.workerPath : arg)
    return worlds.ptcConfine(route, target, policy as SandboxExecutionPolicy, signal)
  }

  async describe(signal?: AbortSignal): Promise<Awaited<ReturnType<SandboxProvider['describe']>>> {
    return this.local?.describe(signal)
  }
}

/**
 * The preset-scoped runtime exposed to `tool-registry-ptc`.
 *
 * Two inner NodePtcRuntime instances exist because launch and execution seams
 * are construction-time fixed: local sessions keep the stock local Node
 * worker, remote sessions use the PTC helper. A `PtcRunSpec` remembers which
 * side resolved it so `run` cannot be routed differently if the routing mode
 * changes between the two calls.
 */
class RemotePtcRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'process'

  private readonly localRuntime: NodePtcRuntime
  private readonly remoteRuntime: NodePtcRuntime
  private readonly sides = new WeakMap<PtcRunSpec, { side: Side; route?: Extract<WorldRoute, { kind: 'remote' }> }>()

  constructor(
    ctx: Context,
    private readonly worlds: () => RemoteWorlds | undefined,
  ) {
    super(ctx)
    const base = NodePtcRuntime.Config({})
    const localCtx = ctx.isolate('ptcRuntime')
    this.localRuntime = new NodePtcRuntime(localCtx, base)
    const remoteCtx = ctx.isolate('ptcRuntime').isolate('subprocess').isolate('sandbox')
    const localSandbox = ctx.get('sandbox') as SandboxProvider | undefined
    const subprocess = new PtcSubprocessRuntime(worlds)
    const sandbox = new PtcSandboxProvider(worlds, localSandbox)
    remoteCtx.provide('subprocess', subprocess as unknown as SubprocessRuntime)
    remoteCtx.provide('sandbox', sandbox as unknown as SandboxProvider)
    this.remoteRuntime = new NodePtcRuntime(remoteCtx, {
      ...base,
      launch: { kind: 'embedded', executable: PTC_WORKER_PLACEHOLDER },
    })
    // Inner runtimes emit state loss with their own identity. The registry
    // tracks the provider object it received (this wrapper), so re-emit under
    // that identity; the original event is ignored because its runtime is not
    // in the registry's retained set.
    const isInner = (runtime: unknown): boolean => runtime === this.localRuntime || runtime === this.remoteRuntime
    ctx.on('ptc-runtime/state-lost', ({ runtime, owner }) => {
      if (!isInner(runtime)) return
      ctx.emit('ptc-runtime/state-lost', { runtime: this, owner })
    })
  }

  override get programFormat(): PtcProgramFormat {
    return this.localRuntime.programFormat
  }

  override get retainsState(): boolean {
    return this.localRuntime.retainsState
  }

  override get executionInstructions(): string {
    return this.localRuntime.executionInstructions
  }

  override get sandboxMode(): SandboxMode | undefined {
    return this.localRuntime.sandboxMode
  }

  override get timeout(): PtcRuntime['timeout'] {
    return this.localRuntime.timeout
  }

  /**
   * Resolve both the execution side and, for a remote world, the cwd spelling
   * the worker must see. NodePtcRuntime sends `spec.cwd` to the worker, and the
   * worker calls `process.chdir(cwd)` for each program; passing the local alias
   * would ask a remote process to chdir into a Windows path.
   */
  private resolveSide(directory: string | undefined): { side: Side; remoteCwd?: string; route?: Extract<WorldRoute, { kind: 'remote' }> } {
    const worlds = this.worlds()
    if (directory === undefined || directory.trim() === '' || worlds === undefined) return { side: 'local' }
    // Let routing errors (notably a tombstoned alias cwd) reach the tool call
    // directly instead of turning them into a later worker-exit/cleanup error.
    const route = worlds.world(directory, `PTC runtime @ ${directory}`)
    if (route.kind !== 'remote') return { side: 'local' }
    return { side: 'remote', remoteCwd: worlds.toRemotePath(route, directory), route }
  }

  override resolve(request: PtcRunRequest): PtcRunSpec {
    const directory = request.cwd ?? request.sandboxPolicy?.workspaceRoot
    const { side, remoteCwd, route } = this.resolveSide(directory)
    const spec = side === 'remote'
      ? this.remoteRuntime.resolve({ ...request, cwd: remoteCwd ?? directory ?? request.cwd })
      : this.localRuntime.resolve(request)
    this.sides.set(spec, route === undefined ? { side } : { side, route })
    return spec
  }

  override async run(spec: PtcRunSpec): Promise<PtcRunResult> {
    const resolved = this.sides.get(spec) ?? this.resolveSide(spec.cwd)
    if (resolved.side !== 'remote') return this.localRuntime.run(spec)
    // Carry the binding resolved from the alias spelling into the run: the
    // spawn seam (and nested tool routing) only sees the remote spelling,
    // which is ambiguous when several bindings share one remote root.
    return resolved.route === undefined
      ? this.remoteRuntime.run(spec)
      : ptcBindingContext.run(resolved.route, () => this.remoteRuntime.run(spec))
  }

  override async release(owner: object): Promise<void> {
    const results = await Promise.allSettled([this.localRuntime.release(owner), this.remoteRuntime.release(owner)])
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed !== undefined) throw failed.reason
  }

  override registerEnvironmentInitializer(program: string): () => Promise<void> {
    const localDispose = this.localRuntime.registerEnvironmentInitializer(program)
    let remoteDispose: () => Promise<void>
    try {
      remoteDispose = this.remoteRuntime.registerEnvironmentInitializer(program)
    } catch (error) {
      void localDispose().catch(() => undefined)
      throw error
    }
    let disposed = false
    return async () => {
      if (disposed) return
      disposed = true
      const results = await Promise.allSettled([localDispose(), remoteDispose()])
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failed !== undefined) throw failed.reason
    }
  }
}

export const name = 'remote-ptc-runtime'
/** Services the inner Node runtimes read through our fiber's context proxy. */
export const inject = ['fs', 'subprocess', 'sandbox', 'sandboxPolicy']

export function apply(ctx: Context): void {
  const worlds = (): RemoteWorlds | undefined => ctx.get('remoteWorlds') as RemoteWorlds | undefined
  new RemotePtcRuntime(ctx, worlds)
}

export default { name, inject, apply }
