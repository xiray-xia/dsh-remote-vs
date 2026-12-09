import { i as serviceOf } from "./worlds-DLOQi786.js";
import { LocalBashExecutor } from "@deepseek-ai/dsh-bash-local";
import { SandboxUnavailableError, classifyRunnerFailure, isRunnerSpawnFailure, matchesSignature } from "@deepseek-ai/dsh-sandbox";
//#region src/p2/shell-bash.ts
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
var RoutedBashExecutor = class RoutedBashExecutor extends LocalBashExecutor {
	static inject = [
		"subprocess",
		"remoteWorlds",
		"sandboxPolicy"
	];
	processFacts = /* @__PURE__ */ new Map();
	get remote() {
		return serviceOf(this.ctx, "remoteWorlds");
	}
	get policies() {
		return serviceOf(this.ctx, "sandboxPolicy");
	}
	/**
	* The deployment's standing mode — the capability fact `tool-bash` reads.
	*
	* Advertising it is what makes the tool resolve a policy for every call and
	* pass it on the spec; an executor that reports `undefined` is treated as
	* not confining, and a remote command could then never be wrapped.
	*/
	get sandboxMode() {
		return this.policies.defaultMode;
	}
	/** Stamp the deployment policy onto calls that arrive without one (direct consumers). */
	resolve(request) {
		return {
			...super.resolve(request),
			sandboxPolicy: request.sandboxPolicy ?? this.policies.resolve()
		};
	}
	async execute(spec) {
		const route = this.remote.world(spec.workdir, `bash @ ${spec.workdir}`);
		if (route.kind === "local") return this.executeInWorld(spec, (argv, policy, signal) => {
			const sandbox = this.ctx.get("sandbox");
			if (sandbox === void 0) throw new SandboxUnavailableError(policy.mode, "no ctx.sandbox provider in the local execution world");
			return sandbox.confine(argv, policy, signal);
		});
		const { dshEnv: _dropped, ...rest } = spec;
		return this.executeInWorld(rest, (argv, policy, signal) => this.remote.confine(route, argv, policy, signal));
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
	async executeInWorld(spec, confine) {
		const policy = spec.sandboxPolicy ?? this.policies.resolve();
		const mode = policy.mode;
		if (mode === "danger-full-access") {
			const execution = await super.execute(spec);
			return RoutedBashExecutor.decorate(execution, (result) => ({
				...result,
				sandbox: {
					mode,
					denied: false
				}
			}));
		}
		const confinedPolicy = {
			...policy,
			mode
		};
		let confined;
		const execution = await this.executeArgv(spec, async (signal) => {
			const prepared = await confine([
				"bash",
				"-c",
				spec.command
			], confinedPolicy, signal);
			signal.throwIfAborted();
			confined = prepared;
			return prepared.argv;
		}, (process) => {
			const facts = confined;
			if (facts === void 0) return;
			this.processFacts.set(process, {
				mode,
				enforcement: facts.enforcement,
				denialSignatures: facts.denialSignatures,
				runnerFailureRules: facts.runnerFailureRules,
				runnerProgram: facts.argv[0],
				workdir: spec.workdir
			});
		});
		return RoutedBashExecutor.decorate(execution, (result) => {
			const facts = confined;
			if (facts === void 0) return {
				...result,
				sandbox: {
					mode,
					denied: false
				}
			};
			const runnerFailure = classifyRunnerFailure(result.exitCode, result.stderr.text, facts.runnerFailureRules);
			if (runnerFailure !== void 0) throw new SandboxUnavailableError(mode, runnerFailure.detail);
			return {
				...result,
				sandbox: {
					mode,
					denied: matchesSignature(result.exitCode, result.stderr.text, facts.denialSignatures),
					enforcement: facts.enforcement
				}
			};
		}, (error) => {
			if (spec.signal?.aborted === true) spec.signal.throwIfAborted();
			const facts = confined;
			if (facts !== void 0 && isRunnerSpawnFailure(error, facts.argv[0], spec.workdir)) throw new SandboxUnavailableError(mode, String(error));
			throw error;
		});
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
	static decorate(execution, map, mapError) {
		const base = execution.result.bind(execution);
		let decorated;
		execution.result = () => {
			decorated ??= mapError === void 0 ? base().then(map) : base().then(map, mapError);
			return decorated;
		};
		return execution;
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
	onProcessDone(process, stderr, providerRejected, providerError) {
		const facts = this.processFacts.get(process);
		if (facts !== void 0) {
			this.processFacts.delete(process);
			const runnerFailed = providerRejected ? isRunnerSpawnFailure(providerError, facts.runnerProgram, facts.workdir) : classifyRunnerFailure(process.exitCode, stderr, facts.runnerFailureRules) !== void 0;
			process.sandbox = {
				mode: facts.mode,
				denied: !runnerFailed && matchesSignature(process.exitCode, stderr, facts.denialSignatures),
				enforcement: facts.enforcement,
				...runnerFailed ? { runnerFailed } : {}
			};
		}
		super.onProcessDone(process, stderr, providerRejected, providerError);
	}
};
//#endregion
export { RoutedBashExecutor as default };
