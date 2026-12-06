/**
 * Routed bash executor: the stock local bash executor with world-aware
 * dispatch AND world-aware confinement.
 *
 * A local world confines through the Host's own `ctx.sandbox` provider; a
 * remote world asks the deployed helper to wrap the command on the machine
 * that owns the files (`RemoteWorlds.confine`). Both paths consume the SAME
 * per-call policy, so a command runs under the mode and roots the call
 * resolved, and neither can degrade to an unconfined run: when the selected
 * world cannot confine, the spawn never happens and the caller gets
 * `SANDBOX_UNAVAILABLE`. Denial and enforcement facts are reported the way the
 * stock sandboxing executor reports them, so the tool renders a policy denial
 * differently from a command failure.
 *
 * Mounted inside preset-remote's isolated shell group alongside tool-bash; the
 * stock root shell rows are untouched.
 */
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import {
  SandboxUnavailableError,
  classifyRunnerFailure,
  isRunnerSpawnFailure,
  matchesSignature,
} from '@deepseek-ai/dsh-sandbox'
import type {
  ConfinedArgv,
  RunnerFailureRule,
  SandboxEnforcement,
  SandboxExecutionPolicy,
  SandboxMode,
  SandboxPolicy,
} from '@deepseek-ai/dsh-sandbox'
import type {
  ShellExecRequest,
  ShellExecSpec,
  ShellExecution,
  ShellProcess,
  ShellRunResult,
} from '@deepseek-ai/dsh-shell'
import type { RemoteWorlds } from './worlds.ts'

/**
 * Per-process confinement facts, retained until settlement.
 *
 * Overlapping calls may select different backends (local bwrap vs a remote
 * helper run), so one shared "latest wrap" would classify a process against
 * another call's denial dialect. Unconfined processes have no entry.
 */
interface ConfinementFacts {
  readonly mode: SandboxMode
  readonly enforcement: SandboxEnforcement
  readonly denialSignatures: readonly string[]
  readonly runnerFailureRules: readonly RunnerFailureRule[]
  /** The wrapped program (`bwrap`), used to attribute a spawn failure to the runner. */
  readonly runnerProgram: string | undefined
  readonly workdir: string
}

/**
 * The shape this executor needs from the host's sandbox-policy service
 * (`@deepseek-ai/dsh-sandbox-policy`, which a plugin does not import).
 */
interface SandboxPolicyService {
  readonly defaultMode: SandboxMode
  resolve(options?: { session?: unknown }): SandboxExecutionPolicy
}

export default class RoutedBashExecutor extends LocalBashExecutor {
  static inject = ['subprocess', 'remoteWorlds', 'sandboxPolicy']

  private readonly processFacts = new Map<ShellProcess, ConfinementFacts>()

  private get remote(): RemoteWorlds {
    return (this.ctx as unknown as { remoteWorlds: RemoteWorlds }).remoteWorlds
  }

  private get policies(): SandboxPolicyService {
    return (this.ctx as unknown as { sandboxPolicy: SandboxPolicyService }).sandboxPolicy
  }

  /**
   * The deployment's standing mode — the capability fact `tool-bash` reads.
   *
   * Advertising it is what makes the tool resolve a policy for every call and
   * pass it on the spec; an executor that reports `undefined` is treated as
   * not confining, and a remote command could then never be wrapped.
   */
  override get sandboxMode(): SandboxMode {
    return this.policies.defaultMode
  }

  /** Stamp the deployment policy onto calls that arrive without one (direct consumers). */
  override resolve(request: ShellExecRequest): ShellExecSpec {
    return {
      ...super.resolve(request),
      sandboxPolicy: request.sandboxPolicy ?? this.policies.resolve(),
    }
  }

  async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    // The kill switch is part of the decision: under `off`/`shadow` the routed
    // providers run the command locally, so a remote-confinement argv would be
    // executed on the Host. `world()` answers what the command actually gets.
    const route = this.remote.world(spec.workdir, `bash @ ${spec.workdir}`)
    if (route.kind === 'local') {
      return this.executeInWorld(spec, (argv, policy, signal) => {
        const sandbox = this.ctx.get('sandbox')
        if (sandbox === undefined) {
          throw new SandboxUnavailableError(policy.mode, 'no ctx.sandbox provider in the local execution world')
        }
        return sandbox.confine(argv, policy, signal)
      })
    }
    // Remote world: host-local DSH_* facts (local paths, session facts) must
    // not leak into the remote environment; the base executor merges the rest.
    const { dshEnv: _dropped, ...rest } = spec
    void _dropped
    return this.executeInWorld(rest, (argv, policy, signal) => this.remote.confine(route, argv, policy, signal))
  }

  /**
   * Run one shell command in the routed world under its policy.
   *
   * `confine` is the world's wrapper: the local sandbox provider, or the
   * helper for a remote binding. It runs in the base executor's preparation
   * step, before anything spawns, which is what makes an unavailable runner a
   * refusal rather than a command failure.
   *
   * @param spec - the resolved execution spec (already world-adjusted).
   * @param confine - wrap an argv under a confined policy for this world.
   * @returns the live execution handle with its sandbox facts attached.
   */
  private async executeInWorld(
    spec: ShellExecSpec,
    confine: (argv: readonly string[], policy: SandboxPolicy, signal: AbortSignal) => Promise<ConfinedArgv>,
  ): Promise<ShellExecution> {
    const policy = spec.sandboxPolicy ?? this.policies.resolve()
    const mode = policy.mode
    if (mode === 'danger-full-access') {
      const execution = await super.execute(spec)
      return RoutedBashExecutor.decorate(execution, result => ({ ...result, sandbox: { mode, denied: false } }))
    }
    const confinedPolicy: SandboxPolicy = { ...policy, mode }
    let confined: ConfinedArgv | undefined
    const execution = await this.executeArgv(
      spec,
      async (signal) => {
        const prepared = await confine(['bash', '-c', spec.command], confinedPolicy, signal)
        // A cancellation that landed while the wrapper was prepared must not
        // start the command: the base executor only checks its own signal.
        signal.throwIfAborted()
        confined = prepared
        return prepared.argv
      },
      (process) => {
        const facts = confined
        if (facts === undefined) return
        this.processFacts.set(process, {
          mode,
          enforcement: facts.enforcement,
          denialSignatures: facts.denialSignatures,
          runnerFailureRules: facts.runnerFailureRules,
          runnerProgram: facts.argv[0],
          workdir: spec.workdir,
        })
      },
    )
    return RoutedBashExecutor.decorate(
      execution,
      (result) => {
        const facts = confined
        if (facts === undefined) return { ...result, sandbox: { mode, denied: false } }
        const runnerFailure = classifyRunnerFailure(result.exitCode, result.stderr.text, facts.runnerFailureRules)
        if (runnerFailure !== undefined) throw new SandboxUnavailableError(mode, runnerFailure.detail)
        return {
          ...result,
          sandbox: {
            mode,
            denied: matchesSignature(result.exitCode, result.stderr.text, facts.denialSignatures),
            enforcement: facts.enforcement,
          },
        }
      },
      (error) => {
        if (spec.signal?.aborted === true) spec.signal.throwIfAborted()
        const facts = confined
        if (facts !== undefined && isRunnerSpawnFailure(error, facts.argv[0], spec.workdir)) {
          throw new SandboxUnavailableError(mode, String(error))
        }
        throw error
      },
    )
  }

  /**
   * Decorate the handle's foreground projection in place, memoized once.
   *
   * The handle keeps its identity (never wrapped in a second object) because
   * the per-process facts and `onProcessDone` key on the exact instance.
   *
   * @param execution - the handle the base executor returned.
   * @param map - maps the settled result, possibly throwing a coded failure.
   * @param mapError - translates a provider rejection (spawn failure).
   * @returns the same handle.
   */
  private static decorate(
    execution: ShellExecution,
    map: (result: ShellRunResult) => ShellRunResult,
    mapError?: (error: unknown) => never,
  ): ShellExecution {
    const base = execution.result.bind(execution)
    let decorated: Promise<ShellRunResult> | undefined
    execution.result = () => {
      decorated ??= mapError === undefined ? base().then(map) : base().then(map, mapError)
      return decorated
    }
    return execution
  }

  /**
   * Stamp per-process sandbox facts before `done` settles.
   *
   * Background processes report here (their `result()` is never awaited), so
   * this is the only place their denial/runner-failure facts exist.
   *
   * @param process - the settled process handle.
   * @param stderr - retained stderr tail used for denial classification.
   * @param providerRejected - whether the subprocess promise rejected without an outcome.
   * @param providerError - the provider rejection reason.
   */
  protected override onProcessDone(
    process: ShellProcess,
    stderr: string,
    providerRejected: boolean,
    providerError?: unknown,
  ): void {
    const facts = this.processFacts.get(process)
    if (facts !== undefined) {
      this.processFacts.delete(process)
      const runnerFailed = providerRejected
        ? isRunnerSpawnFailure(providerError, facts.runnerProgram, facts.workdir)
        : classifyRunnerFailure(process.exitCode, stderr, facts.runnerFailureRules) !== undefined
      process.sandbox = {
        mode: facts.mode,
        denied: !runnerFailed && matchesSignature(process.exitCode, stderr, facts.denialSignatures),
        enforcement: facts.enforcement,
        ...runnerFailed ? { runnerFailed } : {},
      }
    }
    super.onProcessDone(process, stderr, providerRejected, providerError)
  }
}
