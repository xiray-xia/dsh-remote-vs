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
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local';
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox';
import type { ShellExecRequest, ShellExecSpec, ShellExecution, ShellProcess } from '@deepseek-ai/dsh-shell';
export default class RoutedBashExecutor extends LocalBashExecutor {
    static inject: string[];
    private readonly processFacts;
    private get remote();
    private get policies();
    /**
     * The deployment's standing mode — the capability fact `tool-bash` reads.
     *
     * Advertising it is what makes the tool resolve a policy for every call and
     * pass it on the spec; an executor that reports `undefined` is treated as
     * not confining, and a remote command could then never be wrapped.
     */
    get sandboxMode(): SandboxMode;
    /** Stamp the deployment policy onto calls that arrive without one (direct consumers). */
    resolve(request: ShellExecRequest): ShellExecSpec;
    execute(spec: ShellExecSpec): Promise<ShellExecution>;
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
    private executeInWorld;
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
    private static decorate;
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
    protected onProcessDone(process: ShellProcess, stderr: string, providerRejected: boolean, providerError?: unknown): void;
}
