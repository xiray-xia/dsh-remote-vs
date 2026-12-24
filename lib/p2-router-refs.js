import { a as serviceOf } from "./worlds-Y3bSxsq1.js";
import { t as registerRouterService } from "./register-router-WyhnbwqA.js";
import { StringDecoder } from "node:string_decoder";
import { FileReferenceService } from "@deepseek-ai/dsh-file-reference";
/** Mirrored stock exclusion list (order kept for diffability). */
const REMOTE_FILE_SEARCH_EXCLUDED_DIRECTORIES = [
	".git",
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	"target",
	".next",
	".nuxt",
	".turbo",
	".venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".gradle"
];
/** Byte ceiling for one rg listing transfer (50k lines worst case). */
const RG_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
/**
* How long the ended scan may take to actually close before we stop waiting.
*
* The cap above terminates `rg` ourselves, and a cap is a RESULT, not a failure —
* but the process may be slow to die (or its ssh channel may never report close
* at all). Waiting forever there would leave the shared `pending` promise
* unsettled for the life of the Host, so every later bare query would join it and
* never answer. Two minutes is far beyond a healthy 5-entry/16MiB listing and only
* ever bites a half-dead transport.
*/
const DONE_TIMEOUT_MS = 12e4;
var RemoteFileSearch = class {
	excluded;
	/**
	* Explicit field assignment instead of a constructor parameter property: the
	* local gates load this module through Node's type-stripping runner (same as
	* `changes/recorder.ts`), which rejects parameter properties.
	*/
	deps;
	settled;
	pending;
	pendingAbort;
	/** Invalidation generation the pending scan belongs to (-1: none). */
	pendingGeneration = -1;
	disposed = false;
	/** Monotonic invalidation counter; a scan started below it is stale. */
	invalidations = 0;
	/** Why the cached index is bounded, or undefined when it is complete. */
	cappedIndex;
	constructor(deps) {
		this.deps = deps;
		this.excluded = new Set(REMOTE_FILE_SEARCH_EXCLUDED_DIRECTORIES);
	}
	/**
	* Why the current index is a bounded prefix, or `undefined` for a complete one.
	*
	* The `@` surface itself returns candidates only (its contract is the stock
	* local list), so this is the honest place to expose "you are looking at a
	* prefix": host logs get the warning, and a future consumer can surface it.
	*/
	get indexCap() {
		return this.cappedIndex;
	}
	/**
	* Drop the cached index (tool activity); the next bare query rebuilds.
	*
	* Dropping — rather than keeping the entries and revalidating behind the
	* caret the way the stock local service does — is deliberate: nothing local
	* can tell whether a remote tree moved, so an index that could predate a
	* change must cost a rebuild instead of answering. For the same reason a
	* minimum rebuild interval is not used to coalesce a burst; the burst is
	* damped where it is generated, by invalidating for write-capable tools in
	* router-refs.ts.
	*
	* Aborting an in-flight scan is part of that: its result can no longer be
	* published, and a query arriving after this call must not join it.
	*/
	invalidate() {
		this.invalidations += 1;
		this.settled = void 0;
		this.cappedIndex = void 0;
		if (this.pendingAbort !== void 0) {
			try {
				this.pendingAbort.abort(/* @__PURE__ */ new Error("file search index invalidated"));
			} catch {}
			this.pending = void 0;
			this.pendingAbort = void 0;
		}
	}
	dispose() {
		this.disposed = true;
		this.invalidate();
	}
	/** Ranked candidates for one @ token (mirrors WorkspaceFileSearch.list). */
	async list(rawQuery, signal) {
		signal.throwIfAborted();
		if (this.disposed) return [];
		const query = rawQuery.replaceAll("\\", "/");
		const slash = query.lastIndexOf("/");
		if (query === "" || slash >= 0) {
			const directory = slash < 0 ? "" : query.slice(0, slash + 1);
			const fragment = slash < 0 ? "" : query.slice(slash + 1);
			return this.listDirectory(directory, fragment, signal);
		}
		return rankCandidates((await this.indexFor(signal)).filter((c) => visibleForGlobalQuery(c.path, query)), query, 20).map((candidate) => ({
			...candidate,
			path: this.absoluteOf(candidate.path)
		}));
	}
	/**
	* Live single-level listing (one RPC; mirrors listDirectory exactly).
	*
	* The directory may arrive in either spelling: workspace-relative from a
	* typed query, or the remote absolute path when the picker drilled into a
	* directory (a pick inserts the absolute mention, which becomes the next
	* query). Absolute spellings are accepted only under this binding's root, so
	* the picker can never walk outside the workspace.
	*/
	async listDirectory(displayDirectory, fragment, signal) {
		const relativeDirectory = this.relativeDirectory(displayDirectory);
		if (relativeDirectory === void 0) return [];
		if (relativeDirectory.split("/").some((segment) => segment !== "" && this.excluded.has(segment))) return [];
		const absolute = joinRemote(this.deps.remoteRoot, relativeDirectory);
		if (absolute === void 0) return [];
		let entries;
		try {
			const target = await this.deps.fs.resolve(absolute, {});
			entries = await this.deps.fs.listDir(target, signal);
		} catch {
			return [];
		}
		const prefix = relativeDirectory === "" ? "" : `${relativeDirectory}/`;
		const candidates = [];
		for (const entry of entries) {
			if (entry.name.startsWith(".") && !fragment.startsWith(".")) continue;
			if (entry.type === "directory") {
				if (this.excluded.has(entry.name)) continue;
				candidates.push({
					path: `${prefix}${entry.name}`,
					kind: "directory"
				});
			} else if (entry.type === "file") candidates.push({
				path: `${prefix}${entry.name}`,
				kind: "file"
			});
		}
		return rankCandidates(candidates, fragment, 20).map((candidate) => ({
			...candidate,
			path: this.absoluteOf(candidate.path)
		}));
	}
	/** This binding's remote root, without a trailing slash (except `/` itself). */
	remoteBase() {
		const root = this.deps.remoteRoot;
		return root.endsWith("/") && root !== "/" ? root.slice(0, -1) : root;
	}
	/** The remote absolute spelling of one workspace-relative candidate. */
	absoluteOf(relative) {
		const base = this.remoteBase();
		if (relative === "" || relative === ".") return base;
		return base === "/" ? `/${relative}` : `${base}/${relative}`;
	}
	/**
	* Normalize one directory token to a workspace-relative spelling.
	*
	* @param display - a workspace-relative or remote-absolute directory token.
	* @returns the relative spelling (`''` for the root), or `undefined` when it
	*   escapes the root, carries a drive prefix, or is not under this binding.
	*/
	relativeDirectory(display) {
		const trimmed = display.length > 1 ? display.replace(/\/+$/u, "") : display;
		if (trimmed === "" || trimmed === ".") return "";
		if (!trimmed.startsWith("/")) return relativeSegments(trimmed);
		const base = this.remoteBase();
		if (base === "/") return relativeSegments(trimmed.replace(/^\/+/u, ""));
		if (trimmed === base) return "";
		if (!trimmed.startsWith(`${base}/`)) return void 0;
		return relativeSegments(trimmed.slice(base.length + 1));
	}
	/** Cached full listing; concurrent callers share one in-flight build. */
	async indexFor(signal) {
		if (this.settled !== void 0) return this.settled;
		if (this.pending === void 0 || this.pendingGeneration !== this.invalidations) {
			const controller = new AbortController();
			const startedAt = this.invalidations;
			this.pendingGeneration = startedAt;
			this.pendingAbort = controller;
			this.pending = this.buildIndex(controller.signal).then((entries) => {
				if (this.pendingAbort === controller) {
					this.pending = void 0;
					this.pendingAbort = void 0;
				}
				if (!this.disposed && this.invalidations === startedAt) this.settled = entries;
				return entries;
			}, (error) => {
				if (this.pendingAbort === controller) {
					this.pending = void 0;
					this.pendingAbort = void 0;
				}
				throw error;
			});
		}
		signal.throwIfAborted();
		return new Promise((resolve, reject) => {
			const onAbort = () => {
				signal.removeEventListener("abort", onAbort);
				reject(signal.reason instanceof Error ? signal.reason : /* @__PURE__ */ new Error("file search aborted"));
			};
			signal.addEventListener("abort", onAbort, { once: true });
			this.pending.then((entries) => {
				signal.removeEventListener("abort", onAbort);
				resolve(entries);
			}, (error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			});
		});
	}
	/**
	* One remote `rg --files` run, head-capped, sorted for determinism.
	*
	* A cap is a BOUNDED ANSWER, not a failure: whatever was read before the cap is
	* still the prefix of the listing, and it used to be thrown away because the
	* process's own SIGTERM (we killed it) looked like a non-zero exit. On a
	* monorepo past 50k files that made the bare `@` query answer "nothing to
	* reference" for a repo full of files. Now the prefix is served and
	* {@link RemoteFileSearch.indexCap} / the warn sink say it is a prefix.
	*/
	async buildIndex(signal) {
		const globs = [];
		for (const name of this.excluded) globs.push(`--glob=!**/${name}`, `--glob=!**/${name}/**`);
		const argv = [
			"rg",
			"--no-config",
			"--files",
			"--no-ignore",
			"--hidden",
			...globs,
			"--",
			"."
		];
		this.cappedIndex = void 0;
		let handle;
		try {
			handle = this.deps.spawn({
				argv,
				cwd: this.deps.remoteRoot,
				stdio: {
					stdin: "ignore",
					stdout: "pipe",
					stderr: { maxBytes: 4096 }
				},
				graceMs: 3e3,
				signal
			});
		} catch (error) {
			this.warn(`remote file index spawn failed: ${messageOf(error)}`);
			return [];
		}
		const lines = [];
		let bytes = 0;
		let cappedBy;
		try {
			const stdout = handle.stdout;
			if (stdout === void 0) handle.terminate();
			else {
				let carry = "";
				const onAbort = () => {
					try {
						handle.terminate();
					} catch {}
				};
				signal.addEventListener("abort", onAbort, { once: true });
				try {
					const decoder = new StringDecoder("utf8");
					for await (const chunk of stdout) {
						const parts = (carry + (typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk)))).split("\n");
						carry = parts.pop() ?? "";
						for (const line of parts) {
							const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
							if (clean === "") continue;
							bytes += Buffer.byteLength(clean, "utf8") + 1;
							if (lines.length >= 5e4) {
								cappedBy = "entries";
								break;
							}
							if (bytes > RG_OUTPUT_MAX_BYTES) {
								cappedBy = "bytes";
								break;
							}
							lines.push(clean);
						}
						if (cappedBy !== void 0) break;
					}
					if (cappedBy === void 0) {
						const tail = decoder.end();
						if (tail !== "") carry += tail;
						if (carry !== "") {
							if (lines.length < 5e4 && bytes <= RG_OUTPUT_MAX_BYTES) lines.push(carry.endsWith("\r") ? carry.slice(0, -1) : carry);
						}
					}
				} finally {
					signal.removeEventListener("abort", onAbort);
				}
				signal.throwIfAborted();
				handle.terminate();
			}
			const waited = await this.waitForDone(handle);
			if (waited.kind === "timeout") cappedBy ??= "timeout";
			else if (waited.kind === "failed") {
				if (cappedBy === void 0) {
					this.warn(`remote file index failed: ${messageOf(waited.error)}`);
					return [];
				}
			} else if (cappedBy === void 0 && waited.outcome !== void 0 && waited.outcome.exitCode !== 0 && waited.outcome.exitCode !== 1) {
				this.warn(`remote file index rg exited ${waited.outcome.exitCode ?? waited.outcome.signal}`);
				return [];
			}
		} catch (error) {
			try {
				handle.terminate();
			} catch {}
			if (signal.aborted) throw error;
			this.warn(`remote file index failed: ${messageOf(error)}`);
			return [];
		}
		if (cappedBy !== void 0) {
			this.cappedIndex = cappedBy;
			this.warn(`remote file index capped by ${cappedBy}; serving the prefix read so far`);
		}
		const files = /* @__PURE__ */ new Set();
		for (let line of lines) {
			if (line.startsWith("./")) line = line.slice(2);
			if (line === "" || line === "." || line.startsWith("/")) continue;
			if (line.split("/").some((segment) => segment === "" || segment === "." || segment === ".." || this.excluded.has(segment))) continue;
			files.add(line);
		}
		const dirs = /* @__PURE__ */ new Set();
		for (const file of files) {
			const segments = file.split("/");
			for (let depth = 1; depth < segments.length; depth += 1) {
				const prefix = segments.slice(0, depth).join("/");
				const base = segments[depth - 1];
				if (!this.excluded.has(base)) dirs.add(prefix);
			}
		}
		const indexed = [...[...dirs].map((path) => ({
			path,
			kind: "directory"
		})), ...[...files].map((path) => ({
			path,
			kind: "file"
		}))];
		indexed.sort((a, b) => compareText(a.path, b.path));
		return indexed;
	}
	/**
	* Wait for the ended scan to close, but never forever.
	*
	* `handle.done` settles from the transport's close event; a half-dead channel
	* can withhold it for the life of the process. Every outcome is reported as a
	* fact — a rejection stays a rejection so the caller can still treat it as a
	* failure when nothing else explains the scan.
	*/
	async waitForDone(handle) {
		const ms = this.deps.doneTimeoutMs ?? DONE_TIMEOUT_MS;
		let timer;
		const settled = handle.done.then((outcome) => ({
			kind: "outcome",
			outcome
		}), (error) => ({
			kind: "failed",
			error
		}));
		try {
			return await Promise.race([settled, new Promise((resolve) => {
				timer = setTimeout(() => resolve({ kind: "timeout" }), ms);
			})]);
		} finally {
			if (timer !== void 0) clearTimeout(timer);
		}
	}
	warn(message) {
		try {
			this.deps.warn?.(`[remote-refs] ${message}`);
		} catch {}
	}
};
/**
* Normalize one `/`-separated relative directory, resolving `.` and `..`.
*
* @param display - the relative directory token (no leading slash).
* @returns the normalized spelling (`''` for the root), or `undefined` when a
*   `..` segment would climb above the root — a jail escape, not a lookup.
*/
function relativeSegments(display) {
	const out = [];
	for (const segment of display.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (out.length === 0) return void 0;
			out.pop();
			continue;
		}
		out.push(segment);
	}
	return out.join("/");
}
/** Join a display dir under the remote root; undefined on jail escape. */
function joinRemote(root, display) {
	const out = [];
	for (const segment of display.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (out.length === 0) return void 0;
			out.pop();
			continue;
		}
		if (out.length === 0 && /^[A-Za-z]:/.test(segment)) return void 0;
		out.push(segment);
	}
	const base = root.endsWith("/") && root !== "/" ? root.slice(0, -1) : root;
	return out.length === 0 ? base : `${base}/${out.join("/")}`;
}
/** Ported scoring (dsh-file-reference-local rankCandidates family, exact). */
function rankCandidates(candidates, query, limit) {
	const ranked = [];
	for (const candidate of candidates) {
		const score = scoreCandidate(candidate, query);
		if (score !== void 0) ranked.push({
			candidate,
			score
		});
	}
	ranked.sort((left, right) => right.score - left.score || kindRank(left.candidate.kind) - kindRank(right.candidate.kind) || (query === "" ? 0 : left.candidate.path.length - right.candidate.path.length) || compareText(left.candidate.path, right.candidate.path));
	return ranked.slice(0, limit).map((entry) => entry.candidate);
}
function scoreCandidate(candidate, query) {
	if (query === "") return 0;
	const path = candidate.path.toLowerCase();
	const name = path.slice(path.lastIndexOf("/") + 1);
	const needle = query.toLowerCase();
	const directoryBonus = candidate.kind === "directory" ? 25 : 0;
	if (name === needle) return 1e3 + directoryBonus;
	if (name.startsWith(needle)) return 900 + directoryBonus;
	if (name.includes(needle)) return 700 + directoryBonus;
	if (path.includes(needle)) return 500 + directoryBonus;
	const subsequence = subsequenceScore(path, needle);
	return subsequence === void 0 ? void 0 : 300 + subsequence + directoryBonus;
}
function subsequenceScore(target, query) {
	let targetIndex = 0;
	let gap = 0;
	for (const character of query) {
		const found = target.indexOf(character, targetIndex);
		if (found < 0) return void 0;
		gap += found - targetIndex;
		targetIndex = found + 1;
	}
	return Math.max(0, 100 - gap);
}
function kindRank(kind) {
	return kind === "directory" ? 0 : 1;
}
function compareText(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}
function visibleForGlobalQuery(path, query) {
	if (query.startsWith(".") || query.includes("/.")) return true;
	return !path.split("/").some((segment) => segment.startsWith("."));
}
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}
//#endregion
//#region src/p2/router-refs.ts
/**
* Transparent file-reference router: agent-world-keyed delegation between the
* stock local implementation (private realm) and per-host remote search. The
* stock row is prompt-complete (it installs the @ guidance section for every
* agent it sees), so this router only routes list() and never touches prompts.
*
* Reads are soft (ctx.get): declaring downstream services in inject would
* cycle startup (see the remote-vs inject comment). A missing workingDirectory
* degrades to the local implementation (which fails its own way if the
* composition is truly broken); tombstoned sessions throw fail-closed.
*/
/**
* Tools that only read the tree, so their result cannot have changed it.
*
* Deliberately a list of exemptions rather than a list of writers: a tool this
* build has never heard of keeps the stock behaviour and invalidates, which is
* what makes the narrowing safe — a bare query can never answer from an index
* that predates a possible change.
*/
const READ_ONLY_TOOLS = /* @__PURE__ */ new Set([
	"read",
	"read_image",
	"glob",
	"grep",
	"remote_ls",
	"remote_read"
]);
/** Ceiling for in-flight call bookkeeping; a settled call releases its slot. */
const PENDING_CALL_CAP = 256;
/**
* One searcher per root of a multi-root binding, merged at the router: each
* searcher ranks against its own root-relative spelling (the scoring the
* stock provider expects), and the merge dedupes by absolute path in root
* order under the same result cap. Absolute paths in candidates keep the
* roots distinguishable to the picker without extra metadata.
*/
var MultiRootFileSearch = class {
	searches;
	constructor(searches) {
		this.searches = searches;
	}
	invalidate() {
		for (const search of this.searches) search.invalidate();
	}
	dispose() {
		for (const search of this.searches) search.dispose();
	}
	async list(query, signal) {
		const first = this.searches[0];
		if (first === void 0) return [];
		if (this.searches.length === 1) return first.list(query, signal);
		const lists = await Promise.all(this.searches.map((search) => search.list(query, signal)));
		const seen = /* @__PURE__ */ new Set();
		const out = [];
		for (let rank = 0; out.length < 20; rank += 1) {
			let progressed = false;
			for (const list of lists) {
				const candidate = list[rank];
				if (candidate === void 0) continue;
				progressed = true;
				const key = `${candidate.kind}:${candidate.path}`;
				if (seen.has(key)) continue;
				seen.add(key);
				out.push(candidate);
				if (out.length >= 20) break;
			}
			if (!progressed) break;
		}
		return out;
	}
};
var TransparentFileReferences = class extends FileReferenceService {
	static inject = ["localFileReferences", "remoteWorlds"];
	/**
	* Agent-scoped remote searchers (auto-released with their agents), keyed by
	* binding AND the fs view they captured. `worlds.fsFor` hands out a NEW view
	* after a helper reconnect while the routeId stays the same; comparing the
	* view here replaces the searcher whose captured view died instead of
	* letting its directory listings fail into an empty answer forever.
	*/
	remoteSearches = /* @__PURE__ */ new WeakMap();
	/** `session + call id` -> tool name, for calls whose result is still to come. */
	pendingCalls = /* @__PURE__ */ new Map();
	constructor(ctx) {
		super(ctx);
		ctx.on("session/event", (session, event) => {
			try {
				if (event.type === "tool/call") {
					this.rememberCall(session.id, event.data.callId, event.data.name);
					return;
				}
				if (event.type !== "tool/result") return;
				if (this.isReadOnlyResult(session.id, event.data.message.toolCallId)) return;
				const agent = ctx.get("agents")?.get(session.id);
				if (agent === void 0) return;
				this.remoteSearches.get(agent)?.search.invalidate();
			} catch {}
		});
	}
	/**
	* Whether this result is positively known to come from a tree reader. A call
	* we never saw start, an unrecognized tool, or a payload that does not even
	* parse all answer "no": skipping the invalidation is only safe on proof, and
	* everything else must keep the guarantee that a bare query cannot answer
	* from an index older than the last possible change.
	*/
	isReadOnlyResult(sessionId, callId) {
		try {
			const tool = this.takeCall(sessionId, callId);
			return tool !== void 0 && READ_ONLY_TOOLS.has(tool);
		} catch {
			return false;
		}
	}
	/**
	* Remember which tool a call id belongs to. Keyed by session as well, because
	* a call id is only unique within the session that issued it — two sessions
	* (an agent and its teammate) can otherwise cross-talk and mask a write.
	*/
	rememberCall(sessionId, callId, tool) {
		if (this.pendingCalls.size >= PENDING_CALL_CAP) {
			const oldest = this.pendingCalls.keys().next().value;
			if (oldest !== void 0) this.pendingCalls.delete(oldest);
		}
		this.pendingCalls.set(`${sessionId}\u0000${callId}`, tool);
	}
	/** Name of the tool whose result this is (consume it: results arrive once). */
	takeCall(sessionId, callId) {
		const key = `${sessionId}\u0000${callId}`;
		const tool = this.pendingCalls.get(key);
		this.pendingCalls.delete(key);
		return tool;
	}
	get local() {
		return serviceOf(this.ctx, "localFileReferences");
	}
	get remote() {
		return serviceOf(this.ctx, "remoteWorlds");
	}
	effective(route, what) {
		const mode = this.remote.mode;
		if (mode === "off") return { kind: "local" };
		if (mode === "shadow") {
			this.remote.note(route, what);
			return { kind: "local" };
		}
		return route;
	}
	async list(agent, query, signal) {
		const workingDirectory = this.ctx.get("workingDirectory");
		if (workingDirectory === void 0) return this.local.list(agent, query, signal);
		let cwd;
		try {
			cwd = workingDirectory.get(agent.session);
		} catch {
			return this.local.list(agent, query, signal);
		}
		const route = this.effective(this.remote.routeDir(cwd), `@refs @ ${cwd}`);
		if (route.kind === "local") return this.local.list(agent, query, signal);
		const needsFs = query === "" || query.includes("/") || query.includes("\\");
		return (await this.searchFor(agent, route, needsFs)).list(query, signal);
	}
	/**
	* Per-agent remote searcher, rebuilt when the binding changes OR when the
	* cached fs view has been replaced (helper reconnect).
	*
	* `worlds.fsFor` verifies the cached view's connection on every call and
	* builds a new view after a reconnect; its instance identity is therefore the
	* connection generation this cache is keyed on. Directory queries pay that
	* liveness check, bare queries stay on the cached searcher (see list()).
	*/
	async searchFor(agent, route, needsFs) {
		const roots = this.remote.bindingRootsById(route.id);
		const effectiveRoots = roots.length > 0 ? roots : [{
			id: route.rootId,
			path: route.remotePath
		}];
		const rootsKey = effectiveRoots.map((root) => `${root.id}:${root.path}`).join("\n");
		const cached = this.remoteSearches.get(agent);
		if (!needsFs && cached !== void 0 && cached.routeId === route.id && cached.rootsKey === rootsKey) return cached.search;
		const fs = await this.remote.fsFor(route.alias);
		const current = this.remoteSearches.get(agent);
		if (current !== void 0 && current.routeId === route.id && current.rootsKey === rootsKey && current.fs === fs) return current.search;
		current?.search.dispose();
		const runtime = this.remote.procFor(route.alias);
		const search = new MultiRootFileSearch(effectiveRoots.map((root) => new RemoteFileSearch({
			fs,
			spawn: (spec) => runtime.spawn(spec),
			remoteRoot: root.path,
			warn: (message) => {
				try {
					this.ctx.logger.warn(message);
				} catch {}
			}
		})));
		this.remoteSearches.set(agent, {
			routeId: route.id,
			rootsKey,
			fs,
			search
		});
		return search;
	}
};
/** Function-plugin entry: registration retries through the toggle collision window (see register-router.ts). */
function apply(ctx) {
	registerRouterService(ctx, "fileReferences", () => new TransparentFileReferences(ctx));
}
Object.assign(apply, { inject: ["localFileReferences", "remoteWorlds"] });
//#endregion
export { TransparentFileReferences, apply as default };
