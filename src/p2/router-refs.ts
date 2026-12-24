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
import { FileReferenceService } from '@deepseek-ai/dsh-file-reference'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import { serviceOf, type RemoteWorlds, type WorldRoute } from './worlds.ts'
import { REMOTE_FILE_SEARCH_MAX_RESULTS, RemoteFileSearch } from './file-refs.ts'
import { registerRouterService } from './register-router.ts'

/**
 * Tools that only read the tree, so their result cannot have changed it.
 *
 * Deliberately a list of exemptions rather than a list of writers: a tool this
 * build has never heard of keeps the stock behaviour and invalidates, which is
 * what makes the narrowing safe — a bare query can never answer from an index
 * that predates a possible change.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read', 'read_image', 'glob', 'grep',
  'remote_ls', 'remote_read',
])

/** Ceiling for in-flight call bookkeeping; a settled call releases its slot. */
const PENDING_CALL_CAP = 256

/**
 * One searcher per root of a multi-root binding, merged at the router: each
 * searcher ranks against its own root-relative spelling (the scoring the
 * stock provider expects), and the merge dedupes by absolute path in root
 * order under the same result cap. Absolute paths in candidates keep the
 * roots distinguishable to the picker without extra metadata.
 */
class MultiRootFileSearch {
  private readonly searches: RemoteFileSearch[]

  constructor(searches: RemoteFileSearch[]) {
    this.searches = searches
  }

  invalidate(): void {
    for (const search of this.searches) search.invalidate()
  }

  dispose(): void {
    for (const search of this.searches) search.dispose()
  }

  async list(query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    const first = this.searches[0]
    if (first === undefined) return []
    if (this.searches.length === 1) return first.list(query, signal)
    const lists = await Promise.all(this.searches.map(search => search.list(query, signal)))
    // Interleave by per-root rank instead of concatenating in root order:
    // the primary root's list alone could otherwise consume the whole cap
    // and starve later roots (and, for relative directory queries, silently
    // answer only from the primary tree). Candidates are absolute, so
    // interleaving never creates ambiguity about which root a hit is in.
    const seen = new Set<string>()
    const out: FileReferenceCandidate[] = []
    for (let rank = 0; out.length < REMOTE_FILE_SEARCH_MAX_RESULTS; rank += 1) {
      let progressed = false
      for (const list of lists) {
        const candidate = list[rank]
        if (candidate === undefined) continue
        progressed = true
        const key = `${candidate.kind}:${candidate.path}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(candidate)
        if (out.length >= REMOTE_FILE_SEARCH_MAX_RESULTS) break
      }
      if (!progressed) break
    }
    return out
  }
}

export class TransparentFileReferences extends FileReferenceService {
  static inject = ['localFileReferences', 'remoteWorlds']

  /**
   * Agent-scoped remote searchers (auto-released with their agents), keyed by
   * binding AND the fs view they captured. `worlds.fsFor` hands out a NEW view
   * after a helper reconnect while the routeId stays the same; comparing the
   * view here replaces the searcher whose captured view died instead of
   * letting its directory listings fail into an empty answer forever.
   */
  private readonly remoteSearches = new WeakMap<object, { routeId: string; rootsKey: string; fs: FileSystem; search: MultiRootFileSearch }>()
  /** `session + call id` -> tool name, for calls whose result is still to come. */
  private readonly pendingCalls = new Map<string, string>()

  constructor(ctx: Context) {
    super(ctx)
    // Mirror the stock invalidation: a tool result may have changed the tree, so
    // the next bare query rebuilds instead of answering from an older index.
    // The stock service re-reads local directories, where that costs nothing;
    // here one rebuild is a whole remote `rg --files` traversal (up to 50k
    // entries / 16 MiB), a single turn produces dozens of tool results, and the
    // caret asks for a rebuild after each of them. Read-only tools are therefore
    // exempted — the tree cannot have moved — and everything else invalidates
    // exactly as before. Scoped queries always read live either way.
    ctx.on('session/event', (session, event) => {
      try {
        if (event.type === 'tool/call') {
          this.rememberCall(session.id, event.data.callId, event.data.name)
          return
        }
        if (event.type !== 'tool/result') return
        if (this.isReadOnlyResult(session.id, event.data.message.toolCallId)) return
        const agent = ctx.get('agents')?.get(session.id)
        if (agent === undefined) return
        this.remoteSearches.get(agent)?.search.invalidate()
      } catch {
        // Invalidation must never break the session.
      }
    })
  }

  /**
   * Whether this result is positively known to come from a tree reader. A call
   * we never saw start, an unrecognized tool, or a payload that does not even
   * parse all answer "no": skipping the invalidation is only safe on proof, and
   * everything else must keep the guarantee that a bare query cannot answer
   * from an index older than the last possible change.
   */
  private isReadOnlyResult(sessionId: string, callId: string): boolean {
    try {
      const tool = this.takeCall(sessionId, callId)
      return tool !== undefined && READ_ONLY_TOOLS.has(tool)
    } catch {
      return false
    }
  }

  /**
   * Remember which tool a call id belongs to. Keyed by session as well, because
   * a call id is only unique within the session that issued it — two sessions
   * (an agent and its teammate) can otherwise cross-talk and mask a write.
   */
  private rememberCall(sessionId: string, callId: string, tool: string): void {
    if (this.pendingCalls.size >= PENDING_CALL_CAP) {
      const oldest = this.pendingCalls.keys().next().value
      if (oldest !== undefined) this.pendingCalls.delete(oldest)
    }
    this.pendingCalls.set(`${sessionId}\u0000${callId}`, tool)
  }

  /** Name of the tool whose result this is (consume it: results arrive once). */
  private takeCall(sessionId: string, callId: string): string | undefined {
    const key = `${sessionId}\u0000${callId}`
    const tool = this.pendingCalls.get(key)
    this.pendingCalls.delete(key)
    return tool
  }

  private get local(): FileReferenceService {
    return serviceOf<FileReferenceService>(this.ctx, 'localFileReferences')
  }

  private get remote(): RemoteWorlds {
    return serviceOf<RemoteWorlds>(this.ctx, 'remoteWorlds')
  }

  private effective(route: WorldRoute, what: string): WorldRoute {
    const mode = this.remote.mode
    if (mode === 'off') return { kind: 'local' }
    if (mode === 'shadow') {
      this.remote.note(route, what)
      return { kind: 'local' }
    }
    return route
  }

  override async list(agent: Agent, query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    const workingDirectory = this.ctx.get('workingDirectory')
    if (workingDirectory === undefined) return this.local.list(agent, query, signal)
    let cwd: string
    try {
      cwd = workingDirectory.get(agent.session)
    } catch {
      return this.local.list(agent, query, signal)
    }
    // Tombstoned cwd throws here (fail-closed dead sessions).
    const route = this.effective(this.remote.routeDir(cwd), `@refs @ ${cwd}`)
    if (route.kind === 'local') return this.local.list(agent, query, signal)
    // Only a directory listing needs the helper fs view. A bare index query
    // rides ssh-proc/pool and must not redial a dead helper (or wait out its
    // cooldown) just because the cached searcher's view is stale.
    const needsFs = query === '' || query.includes('/') || query.includes('\\')
    const search = await this.searchFor(agent, route, needsFs)
    return search.list(query, signal)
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
  private async searchFor(
    agent: Agent,
    route: Extract<WorldRoute, { kind: 'remote' }>,
    needsFs: boolean,
  ): Promise<MultiRootFileSearch> {
    const roots = this.remote.bindingRootsById(route.id)
    const effectiveRoots = roots.length > 0 ? roots : [{ id: route.rootId, path: route.remotePath }]
    const rootsKey = effectiveRoots.map(root => `${root.id}:${root.path}`).join('\n')
    const cached = this.remoteSearches.get(agent)
    if (!needsFs && cached !== undefined && cached.routeId === route.id && cached.rootsKey === rootsKey) return cached.search
    const fs = await this.remote.fsFor(route.alias)
    // Re-read after the await: two directory queries resuming from the same
    // reconnect must share the first rebuild rather than each build a searcher.
    const current = this.remoteSearches.get(agent)
    if (current !== undefined && current.routeId === route.id && current.rootsKey === rootsKey && current.fs === fs) return current.search
    current?.search.dispose()
    const runtime = this.remote.procFor(route.alias)
    const search = new MultiRootFileSearch(effectiveRoots.map(root => new RemoteFileSearch({
      fs,
      spawn: (spec) => runtime.spawn(spec),
      remoteRoot: root.path,
      warn: (message: string) => {
        try {
          this.ctx.logger.warn(message)
        } catch {
          // Logging must never break completion.
        }
      },
    })))
    this.remoteSearches.set(agent, { routeId: route.id, rootsKey, fs, search })
    return search
  }
}

/** Function-plugin entry: registration retries through the toggle collision window (see register-router.ts). */
export default function apply(ctx: Context): void {
  registerRouterService(ctx, 'fileReferences', () => new TransparentFileReferences(ctx))
}
// The loader reads inject from the plugin function object (cordis registry
// plugin.inject), NOT from a module-level export (unwrapExports takes the
// default export only); the patch-row inject is the fallback, this is the
// declaration that travels with the plugin itself.
Object.assign(apply, { inject: ['localFileReferences', 'remoteWorlds'] })
