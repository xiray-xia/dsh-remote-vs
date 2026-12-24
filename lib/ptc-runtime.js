import { i as ptcBindingContext } from "./worlds-B5EBZjXR.js";
import { doneSchema, preparedSchema, spawnSchema } from "@deepseek-ai/dsh-ssh/schemas";
import { z } from "zod";
import { Duplex, PassThrough } from "node:stream";
import { SandboxUnavailableError } from "@deepseek-ai/dsh-sandbox";
import { PtcRuntime } from "@deepseek-ai/dsh-ptc-runtime";
import NodePtcRuntime from "@deepseek-ai/dsh-ptc-runtime-node";
//#region src/p2/ptc-process.ts
/**
* Remote PTC worker process over the helper's `process.*` API and authenticated
* control streams.
*
* The Node PTC runtime calls `subprocess.spawn` synchronously and expects a
* duplex `control` immediately; helper `process.prepare/start` is asynchronous
* and needs at least two round trips plus three authenticated stream channels.
* This module returns a real handle synchronously (buffered control/stdio) and
* fills it from the helper in the background. Every failure destroys the local
* streams and rejects `done`, so the runtime reports `worker-exit` instead of
* hanging on a dead control channel.
*/
/** Launch marker substituted with the per-host helper executable at spawn. */
const PTC_WORKER_PLACEHOLDER = "dsh-remote-vs-ptc-worker";
const startSchema = z.object({ pid: z.number().int().optional() }).strict();
/**
* Backstop for `waitForExit` (S-32): the runtime calls it with NO signal
* (`terminateProcess` = terminate + waitForExit), so an unbounded
* `process.wait` used to hang cleanup forever when the wait never reached
* the helper. Aligned with the 15 s terminate RPC timeouts below — after a
* terminate the helper/grace path settles in well under this; on expiry
* `waitForExit` resolves false ("range could not be observed"), never hangs.
*/
const WAIT_FOR_EXIT_TIMEOUT_MS = 15e3;
function isAborted(signal) {
	return signal?.aborted === true;
}
/** Promise.withResolvers equivalent for the package's ES2022 lib target. */
function withResolvers() {
	let resolve;
	let reject;
	return {
		promise: new Promise((res, rej) => {
			resolve = res;
			reject = rej;
		}),
		resolve,
		reject
	};
}
/**
* A Duplex whose remote peer is attached after the helper prepares streams.
* Writes before attachment are buffered in order; remote data is backpressured
* through the standard `_read`/`push` contract. It becomes the PTC worker's
* control channel; birpc frames travel over it unchanged.
*/
var DeferredDuplex = class extends Duplex {
	remote;
	pendingWrites = [];
	pendingFinal;
	_read() {
		this.remote?.resume();
	}
	_write(chunk, _encoding, callback) {
		const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		if (this.remote === void 0) {
			this.pendingWrites.push({
				chunk: data,
				callback
			});
			return;
		}
		this.remote.write(data, callback);
	}
	_final(callback) {
		if (this.remote === void 0) {
			this.pendingFinal = callback;
			return;
		}
		this.remote.end(callback);
	}
	_destroy(error, callback) {
		const remote = this.remote;
		this.remote = void 0;
		if (remote !== void 0 && !remote.destroyed) remote.destroy(error ?? void 0);
		const pending = this.pendingWrites.splice(0);
		for (const entry of pending) entry.callback(error ?? /* @__PURE__ */ new Error("PTC control stream closed"));
		if (this.pendingFinal !== void 0) {
			const final = this.pendingFinal;
			this.pendingFinal = void 0;
			final(error ?? /* @__PURE__ */ new Error("PTC control stream closed"));
		}
		callback(error);
	}
	/** Bind the authenticated helper control stream to this local duplex. */
	attach(remote) {
		if (this.destroyed) {
			remote.destroy();
			return;
		}
		this.remote = remote;
		for (const entry of this.pendingWrites.splice(0)) remote.write(entry.chunk, entry.callback);
		if (this.pendingFinal !== void 0) {
			const final = this.pendingFinal;
			this.pendingFinal = void 0;
			remote.end(final);
		}
		remote.on("data", (chunk) => {
			if (this.destroyed) return;
			if (!this.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))) remote.pause();
		});
		remote.on("end", () => {
			if (!this.destroyed) this.push(null);
		});
		remote.on("error", (error) => {
			if (!this.destroyed) this.destroy(error);
		});
		remote.on("close", () => {
			if (!this.destroyed) this.destroy();
		});
		remote.resume();
	}
};
/**
* One remote PTC worker process.
*
* Implements the subset of {@link SubprocessHandle} the Node PTC runtime uses,
* plus `waitForExit` for the service contract. stdout/stderr are PassThrough
* buffers so the runtime can attach listeners before the helper has even
* prepared the process.
*/
var PtcRemoteProcess = class {
	worlds;
	alias;
	route;
	spec;
	stdin = void 0;
	stdout = new PassThrough();
	stderr = new PassThrough();
	controlDuplex = new DeferredDuplex();
	control = this.controlDuplex;
	collected = {};
	done;
	outcome = withResolvers();
	setupAbort = new AbortController();
	/** Authenticated remote streams opened for this worker (failed-run cleanup). */
	remoteStreams = [];
	/**
	* Resolves true once `process.start` succeeded, or false when startup
	* failed/settled before a process existed. Never rejects: `waitForExit`
	* observes an empty managed range for a worker that never started, rather
	* than propagating the startup error into the runtime's cleanup path.
	*/
	startState = withResolvers();
	/** Cancels waits in flight when `terminate()` fires (S-32); see waitForExit. */
	exitWaitCancels = /* @__PURE__ */ new Set();
	waitForExitTimeoutMs;
	conn;
	processId;
	hasStarted = false;
	terminated = false;
	settled = false;
	constructor(worlds, alias, route, spec, opts) {
		this.worlds = worlds;
		this.alias = alias;
		this.route = route;
		this.spec = spec;
		this.waitForExitTimeoutMs = opts?.waitForExitTimeoutMs ?? WAIT_FOR_EXIT_TIMEOUT_MS;
		this.done = this.outcome.promise;
		this.done.catch(() => void 0);
		this.run();
	}
	terminate() {
		if (this.terminated) return;
		this.terminated = true;
		for (const cancel of [...this.exitWaitCancels]) cancel();
		this.exitWaitCancels.clear();
		if (!this.hasStarted) this.setupAbort.abort(/* @__PURE__ */ new Error("PTC worker terminated before start"));
		const id = this.processId;
		if (id !== void 0 && this.conn !== void 0) this.conn.request("process.terminate", { id }, z.null(), AbortSignal.timeout(15e3)).catch(() => void 0);
	}
	async waitForExit(signal) {
		if (isAborted(signal)) return false;
		if (!this.hasStarted) {
			const started = await this.waitForStart(signal);
			if (started === void 0) return false;
			if (!started) return true;
		}
		const id = this.processId;
		const conn = this.conn;
		if (id === void 0 || conn === void 0 || !conn.alive) return false;
		const waitAbort = new AbortController();
		const onCallerAbort = () => {
			waitAbort.abort(signal?.reason);
		};
		signal?.addEventListener("abort", onCallerAbort, { once: true });
		const timer = setTimeout(() => {
			waitAbort.abort(/* @__PURE__ */ new Error("PTC waitForExit timed out"));
		}, this.waitForExitTimeoutMs);
		if (typeof timer === "object" && "unref" in timer) timer.unref();
		const cancelWait = () => {
			waitAbort.abort(/* @__PURE__ */ new Error("PTC worker terminated"));
		};
		if (!this.terminated) this.exitWaitCancels.add(cancelWait);
		try {
			return await conn.request("process.wait", { id }, z.boolean(), waitAbort.signal, true);
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onCallerAbort);
			this.exitWaitCancels.delete(cancelWait);
		}
	}
	/**
	* Wait for startup to either produce a process or settle empty, respecting
	* the caller's observation bound. Returns undefined when the signal aborted
	* first.
	*/
	waitForStart(signal) {
		if (this.hasStarted) return Promise.resolve(true);
		if (isAborted(signal)) return Promise.resolve(void 0);
		if (signal === void 0) return this.startState.promise;
		return new Promise((resolve) => {
			let finished = false;
			let onAbort;
			const finish = (value) => {
				if (finished) return;
				finished = true;
				if (onAbort !== void 0) signal.removeEventListener("abort", onAbort);
				resolve(value);
			};
			onAbort = () => finish(void 0);
			signal.addEventListener("abort", onAbort, { once: true });
			this.startState.promise.then((value) => finish(value));
			if (signal.aborted) finish(void 0);
		});
	}
	fail(error) {
		if (this.settled) return;
		this.settled = true;
		const failure = error instanceof Error ? error : new Error(String(error));
		if (!this.hasStarted) this.startState.resolve(false);
		this.outcome.reject(failure);
		for (const stream of this.remoteStreams) if (!stream.destroyed) stream.destroy();
		for (const stream of [this.stdout, this.stderr]) if (!stream.destroyed && !stream.writableEnded) stream.end();
		if (!this.control.destroyed) this.control.destroy(failure);
	}
	resolve(outcome) {
		if (this.settled) return;
		this.settled = true;
		this.outcome.resolve(outcome);
	}
	async run() {
		let preparedId;
		try {
			const link = await this.worlds.ptcFor(this.alias, this.setupAbort.signal);
			this.conn = link.conn;
			const remoteCwd = this.worlds.toRemotePath(this.route, this.spec.cwd);
			const workerPath = link.workerPath;
			const argv = this.spec.argv.map((arg) => arg === "dsh-remote-vs-ptc-worker" ? workerPath : arg);
			if (argv.length === 0) throw new Error("PTC worker spawn has an empty argv");
			if (argv[0] === workerPath && !workerPath.startsWith("/")) throw new Error(`PTC worker executable is not an absolute remote path: ${workerPath}`);
			const env = this.spec.env === void 0 ? void 0 : Object.fromEntries(Object.entries(this.spec.env).map(([key, value]) => [key, value ?? null]));
			const request = spawnSchema.parse({
				argv,
				cwd: remoteCwd,
				...env === void 0 ? {} : { env },
				graceMs: Math.max(1, Math.min(2147483647, Math.trunc(this.spec.graceMs))),
				stdio: {
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
					control: "pipe"
				}
			});
			const prepared = await link.conn.request("process.prepare", request, preparedSchema, this.setupAbort.signal);
			preparedId = prepared.id;
			this.processId = prepared.id;
			const stdoutEndpoint = prepared.streams.stdout;
			const stderrEndpoint = prepared.streams.stderr;
			const controlEndpoint = prepared.streams.control;
			if (stdoutEndpoint === void 0 || stderrEndpoint === void 0 || controlEndpoint === void 0) throw new Error("PTC helper did not publish stdout/stderr/control stream endpoints");
			let discardOpened = false;
			const openStream = (endpoint) => link.conn.connectStream(endpoint, this.setupAbort.signal).then((stream) => {
				if (discardOpened || this.terminated) {
					stream.destroy();
					throw this.setupAbort.signal.reason instanceof Error ? this.setupAbort.signal.reason : /* @__PURE__ */ new Error("PTC worker terminated before start");
				}
				this.remoteStreams.push(stream);
				return stream;
			});
			let stdout;
			let stderr;
			let control;
			try {
				[stdout, stderr, control] = await Promise.all([
					openStream(stdoutEndpoint),
					openStream(stderrEndpoint),
					openStream(controlEndpoint)
				]);
			} catch (error) {
				discardOpened = true;
				throw error;
			}
			if (this.terminated || this.setupAbort.signal.aborted) {
				stdout.destroy();
				stderr.destroy();
				control.destroy();
				throw this.setupAbort.signal.reason instanceof Error ? this.setupAbort.signal.reason : /* @__PURE__ */ new Error("PTC worker terminated before start");
			}
			stdout.pipe(this.stdout);
			stderr.pipe(this.stderr);
			stdout.resume();
			stderr.resume();
			stdout.on("error", (error) => {
				this.fail(error);
			});
			stderr.on("error", (error) => {
				this.fail(error);
			});
			await link.conn.request("process.start", { id: prepared.id }, startSchema, this.setupAbort.signal);
			this.hasStarted = true;
			this.startState.resolve(true);
			this.controlDuplex.attach(control);
			const completion = await link.conn.request("process.done", { id: prepared.id }, doneSchema, void 0, true);
			const outcome = {
				exitCode: completion.outcome.exitCode,
				signal: completion.outcome.signal
			};
			this.resolve(outcome);
		} catch (error) {
			if (preparedId !== void 0 && this.conn !== void 0) this.conn.request("process.terminate", { id: preparedId }, z.null(), AbortSignal.timeout(15e3)).catch(() => void 0);
			this.fail(error);
		}
	}
};
/** Start one PTC worker handle for a remote route; the helper link is dialed lazily. */
function spawnPtcProcess(worlds, alias, route, spec, opts) {
	return new PtcRemoteProcess(worlds, alias, route, spec, opts);
}
//#endregion
//#region src/ptc-runtime.ts
/**
* Subprocess seam for the remote PTC runtime.
*
* Only control-pipe PTC worker spawns arrive here; the ordinary Remote preset
* keeps using the root router and its raw ssh2 process channel. The launch
* marker is resolved to the current host's helper executable in
* `PtcRemoteProcess`, so one runtime covers every SSH host.
*/
var PtcSubprocessRuntime = class {
	worlds;
	constructor(worlds) {
		this.worlds = worlds;
	}
	async resolveExecutable() {
		return PTC_WORKER_PLACEHOLDER;
	}
	async terminalEnvironment() {
		return {
			platform: "posix",
			defaultShell: "/bin/bash"
		};
	}
	spawn(spec) {
		const worlds = this.worlds();
		if (worlds === void 0) throw new Error("remote PTC subprocess: remoteWorlds service is unavailable");
		let route;
		try {
			route = worlds.world(spec.cwd, `PTC worker @ ${spec.cwd}`);
		} catch (error) {
			throw error instanceof Error ? error : new Error(String(error));
		}
		if (route.kind !== "remote") throw new Error(`remote PTC subprocess: cwd ${spec.cwd} does not route to a remote world`);
		const bound = ptcBindingContext.getStore();
		if (bound !== void 0 && route.id !== bound.id) throw new Error(`remote PTC subprocess: cwd ${spec.cwd} routed to ${route.alias}, but this run resolved to ${bound.alias}; refusing to spawn on another host`);
		return spawnPtcProcess(worlds, route.alias, route, spec);
	}
	async spawnTerminal(_spec) {
		throw new Error("remote PTC worker terminals are not supported");
	}
};
/**
* Sandbox seam for the remote PTC runtime.
*
* The root `sandbox` provider stays the local one; only PTC's worker path
* calls this object. A remote policy is rewritten and confined through the
* PTC helper's `sandbox` RPC; a local fallback delegates to the captured root
* provider (reachable in off/shadow routing).
*/
var PtcSandboxProvider = class {
	worlds;
	local;
	constructor(worlds, local) {
		this.worlds = worlds;
		this.local = local;
	}
	async confine(argv, policy, signal) {
		let route = { kind: "local" };
		const worlds = this.worlds();
		if (worlds !== void 0) try {
			route = worlds.world(policy.workspaceRoot, `PTC sandbox @ ${policy.workspaceRoot}`);
		} catch (error) {
			throw error instanceof Error ? error : new Error(String(error));
		}
		if (route.kind === "local") {
			if (this.local === void 0) throw new SandboxUnavailableError(policy.mode, "no local ctx.sandbox provider in the PTC scope");
			return this.local.confine(argv, policy, signal);
		}
		const bound = ptcBindingContext.getStore();
		if (bound !== void 0 && route.id !== bound.id) throw new Error(`remote PTC sandbox: policy root ${policy.workspaceRoot} routed to ${route.alias}, but this run resolved to ${bound.alias}; refusing to confine on another host`);
		if (worlds === void 0) throw new Error("remote PTC sandbox: remoteWorlds service is unavailable");
		const link = await worlds.ptcFor(route.alias, signal);
		const target = argv.map((arg) => arg === "dsh-remote-vs-ptc-worker" ? link.workerPath : arg);
		return worlds.ptcConfine(route, target, policy, signal);
	}
	async describe(signal) {
		return this.local?.describe(signal);
	}
};
/**
* The preset-scoped runtime exposed to `tool-registry-ptc`.
*
* Two inner NodePtcRuntime instances exist because launch and execution seams
* are construction-time fixed: local sessions keep the stock local Node
* worker, remote sessions use the PTC helper. A `PtcRunSpec` remembers which
* side resolved it so `run` cannot be routed differently if the routing mode
* changes between the two calls.
*/
var RemotePtcRuntime = class extends PtcRuntime {
	worlds;
	language = "typescript";
	isolation = "process";
	localRuntime;
	remoteRuntime;
	sides = /* @__PURE__ */ new WeakMap();
	constructor(ctx, worlds) {
		super(ctx);
		this.worlds = worlds;
		const base = NodePtcRuntime.Config({});
		const localCtx = ctx.isolate("ptcRuntime");
		this.localRuntime = new NodePtcRuntime(localCtx, base);
		const remoteCtx = ctx.isolate("ptcRuntime").isolate("subprocess").isolate("sandbox");
		const localSandbox = ctx.get("sandbox");
		const subprocess = new PtcSubprocessRuntime(worlds);
		const sandbox = new PtcSandboxProvider(worlds, localSandbox);
		remoteCtx.provide("subprocess", subprocess);
		remoteCtx.provide("sandbox", sandbox);
		this.remoteRuntime = new NodePtcRuntime(remoteCtx, {
			...base,
			launch: {
				kind: "embedded",
				executable: PTC_WORKER_PLACEHOLDER
			}
		});
		const isInner = (runtime) => runtime === this.localRuntime || runtime === this.remoteRuntime;
		ctx.on("ptc-runtime/state-lost", ({ runtime, owner }) => {
			if (!isInner(runtime)) return;
			ctx.emit("ptc-runtime/state-lost", {
				runtime: this,
				owner
			});
		});
	}
	get programFormat() {
		return this.localRuntime.programFormat;
	}
	get retainsState() {
		return this.localRuntime.retainsState;
	}
	get executionInstructions() {
		return this.localRuntime.executionInstructions;
	}
	get sandboxMode() {
		return this.localRuntime.sandboxMode;
	}
	get timeout() {
		return this.localRuntime.timeout;
	}
	/**
	* Resolve both the execution side and, for a remote world, the cwd spelling
	* the worker must see. NodePtcRuntime sends `spec.cwd` to the worker, and the
	* worker calls `process.chdir(cwd)` for each program; passing the local alias
	* would ask a remote process to chdir into a Windows path.
	*/
	resolveSide(directory) {
		const worlds = this.worlds();
		if (directory === void 0 || directory.trim() === "" || worlds === void 0) return { side: "local" };
		const route = worlds.world(directory, `PTC runtime @ ${directory}`);
		if (route.kind !== "remote") return { side: "local" };
		return {
			side: "remote",
			remoteCwd: worlds.toRemotePath(route, directory),
			route
		};
	}
	resolve(request) {
		const directory = request.cwd ?? request.sandboxPolicy?.workspaceRoot;
		const { side, remoteCwd, route } = this.resolveSide(directory);
		const spec = side === "remote" ? this.remoteRuntime.resolve({
			...request,
			cwd: remoteCwd ?? directory ?? request.cwd
		}) : this.localRuntime.resolve(request);
		this.sides.set(spec, route === void 0 ? { side } : {
			side,
			route
		});
		return spec;
	}
	async run(spec) {
		const resolved = this.sides.get(spec) ?? this.resolveSide(spec.cwd);
		if (resolved.side !== "remote") return this.localRuntime.run(spec);
		return resolved.route === void 0 ? this.remoteRuntime.run(spec) : ptcBindingContext.run(resolved.route, () => this.remoteRuntime.run(spec));
	}
	async release(owner) {
		const failed = (await Promise.allSettled([this.localRuntime.release(owner), this.remoteRuntime.release(owner)])).find((result) => result.status === "rejected");
		if (failed !== void 0) throw failed.reason;
	}
	registerEnvironmentInitializer(program) {
		const localDispose = this.localRuntime.registerEnvironmentInitializer(program);
		let remoteDispose;
		try {
			remoteDispose = this.remoteRuntime.registerEnvironmentInitializer(program);
		} catch (error) {
			localDispose().catch(() => void 0);
			throw error;
		}
		let disposed = false;
		return async () => {
			if (disposed) return;
			disposed = true;
			const failed = (await Promise.allSettled([localDispose(), remoteDispose()])).find((result) => result.status === "rejected");
			if (failed !== void 0) throw failed.reason;
		};
	}
};
const name = "remote-ptc-runtime";
/** Services the inner Node runtimes read through our fiber's context proxy. */
const inject = [
	"fs",
	"subprocess",
	"sandbox",
	"sandboxPolicy"
];
function apply(ctx) {
	const worlds = () => ctx.get("remoteWorlds");
	new RemotePtcRuntime(ctx, worlds);
}
var ptc_runtime_default = {
	name,
	inject,
	apply
};
//#endregion
export { apply, ptc_runtime_default as default, inject, name };
