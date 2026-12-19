/**
 * Remote `@file` discovery: the far side of TransparentFileReferences.
 * Mirrors the stock local semantics (dsh-file-reference-local) point for
 * point, with two documented adaptations for RPC transport:
 *
 * - Bare fuzzy queries run ONE remote `rg --files` (head-capped, sorted
 *   locally for determinism) instead of a recursive listDir walk (hundreds
 *   of RPCs). Excluded basenames are pushed down as rg --glob filters.
 * - Symlinked files may appear in bare results (stock prunes them via
 *   non-following Dirent; per-entry remote lstat is prohibitive). Symlinked
 *   dirs stay absent (rg does not descend without -L), matching stock.
 * - Candidates are spelled with the REMOTE ABSOLUTE path (`/srv/app/src/a.ts`),
 *   not stock's workspace-relative one. The stock `@` picker absolutizes a
 *   relative candidate against the Session's directory, and in a remote world
 *   that directory IS the local alias (`…/remote-ssh/aliases/<id>`), so a
 *   relative candidate puts that meaningless spelling into the message, its
 *   chip tooltip and the model's prompt. An already-absolute candidate is kept
 *   verbatim (`resolveWorkspacePath` returns absolute paths unchanged), which
 *   also hands the model a path valid ON THE REMOTE HOST.
 *
 * Everything else is exact: path shapes, dotfile rules, exclusion lists,
 * scoring/ranking math, caps (20 results / 50k entries), jail semantics.
 * No ctx reads inside (explicit deps only) so the router owns all service
 * visibility concerns and this module stays unit-testable.
 */
import { StringDecoder } from 'node:string_decoder'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference'
import type {
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'

/** Mirrored stock defaults (dsh-file-reference-local). */
export const REMOTE_FILE_SEARCH_MAX_RESULTS = 20
export const REMOTE_FILE_SEARCH_MAX_ENTRIES = 50000

/** Mirrored stock exclusion list (order kept for diffability). */
export const REMOTE_FILE_SEARCH_EXCLUDED_DIRECTORIES: readonly string[] = [
  '.git', 'node_modules', 'dist', 'build', 'out', 'coverage', 'target',
  '.next', '.nuxt', '.turbo', '.venv', '__pycache__', '.pytest_cache',
  '.mypy_cache', '.gradle',
]

/** Byte ceiling for one rg listing transfer (50k lines worst case). */
const RG_OUTPUT_MAX_BYTES = 16 * 1024 * 1024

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
const DONE_TIMEOUT_MS = 120_000

/** Why the cached index is a bounded prefix instead of the whole tree. */
export type RemoteIndexCap = 'entries' | 'bytes' | 'timeout'

/** What one `done` wait observed (a rejection is unknown, not an exit fact). */
type DoneWait =
  | { kind: 'outcome'; outcome: SubprocessOutcome | undefined }
  | { kind: 'timeout' }
  | { kind: 'failed'; error: unknown }

export interface RemoteFileSearchDeps {
  /** Remote fs view (worlds.fsFor) for scoped live listings. */
  fs: FileSystem
  /** Spawn in the remote world (SshProcRuntime.spawn bound). */
  spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  /** Remote absolute root (the binding's remotePath). */
  remoteRoot: string
  /** Optional warn sink (router wires ctx.logger). */
  warn?: (message: string) => void
  /** Override the post-cap close wait (tests only; production keeps the default). */
  doneTimeoutMs?: number
}

export class RemoteFileSearch {
  private readonly excluded: ReadonlySet<string>
  /**
   * Explicit field assignment instead of a constructor parameter property: the
   * local gates load this module through Node's type-stripping runner (same as
   * `changes/recorder.ts`), which rejects parameter properties.
   */
  private readonly deps: RemoteFileSearchDeps
  private settled: FileReferenceCandidate[] | undefined
  private pending: Promise<FileReferenceCandidate[]> | undefined
  private pendingAbort: AbortController | undefined
  /** Invalidation generation the pending scan belongs to (-1: none). */
  private pendingGeneration = -1
  private disposed = false
  /** Monotonic invalidation counter; a scan started below it is stale. */
  private invalidations = 0
  /** Why the cached index is bounded, or undefined when it is complete. */
  private cappedIndex: RemoteIndexCap | undefined

  constructor(deps: RemoteFileSearchDeps) {
    this.deps = deps
    this.excluded = new Set(REMOTE_FILE_SEARCH_EXCLUDED_DIRECTORIES)
  }

  /**
   * Why the current index is a bounded prefix, or `undefined` for a complete one.
   *
   * The `@` surface itself returns candidates only (its contract is the stock
   * local list), so this is the honest place to expose "you are looking at a
   * prefix": host logs get the warning, and a future consumer can surface it.
   */
  get indexCap(): RemoteIndexCap | undefined {
    return this.cappedIndex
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
  invalidate(): void {
    this.invalidations += 1
    this.settled = undefined
    // The cap verdict belongs to the index being dropped.
    this.cappedIndex = undefined
    if (this.pendingAbort !== undefined) {
      try {
        this.pendingAbort.abort(new Error('file search index invalidated'))
      } catch {
        // Teardown is best-effort: the resource is going away either way.
      }
      this.pending = undefined
      this.pendingAbort = undefined
    }
  }

  dispose(): void {
    this.disposed = true
    this.invalidate()
  }

  /** Ranked candidates for one @ token (mirrors WorkspaceFileSearch.list). */
  async list(rawQuery: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    signal.throwIfAborted()
    if (this.disposed) return []
    const query = rawQuery.replaceAll('\\', '/')
    const slash = query.lastIndexOf('/')
    if (query === '' || slash >= 0) {
      const directory = slash < 0 ? '' : query.slice(0, slash + 1)
      const fragment = slash < 0 ? '' : query.slice(slash + 1)
      return this.listDirectory(directory, fragment, signal)
    }
    const index = await this.indexFor(signal)
    return rankCandidates(
      index.filter(c => visibleForGlobalQuery(c.path, query)),
      query,
      REMOTE_FILE_SEARCH_MAX_RESULTS,
    ).map(candidate => ({ ...candidate, path: this.absoluteOf(candidate.path) }))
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
  private async listDirectory(displayDirectory: string, fragment: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    const relativeDirectory = this.relativeDirectory(displayDirectory)
    if (relativeDirectory === undefined) return []
    if (relativeDirectory.split('/').some(segment => segment !== '' && this.excluded.has(segment))) return []
    const absolute = joinRemote(this.deps.remoteRoot, relativeDirectory)
    if (absolute === undefined) return []
    let entries: { name: string; type: string }[]
    try {
      const target = await this.deps.fs.resolve(absolute, {})
      entries = await this.deps.fs.listDir(target, signal)
    } catch {
      return []
    }
    const prefix = relativeDirectory === '' ? '' : `${relativeDirectory}/`
    // Score the workspace-relative spelling, never the remote absolute one:
    // the stock scorer's path/subsequence tests would otherwise be fed the
    // binding root's own characters (`/home/xiray/proj` makes "hm" and "a"
    // match every entry). Ranking is therefore identical to the local
    // provider; only the answer is absolutized, because the picker absolutizes
    // a relative candidate against the local alias directory.
    const candidates: FileReferenceCandidate[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') && !fragment.startsWith('.')) continue
      if (entry.type === 'directory') {
        if (this.excluded.has(entry.name)) continue
        candidates.push({ path: `${prefix}${entry.name}`, kind: 'directory' })
      } else if (entry.type === 'file') {
        candidates.push({ path: `${prefix}${entry.name}`, kind: 'file' })
      }
      // 'other' skipped (stock skips non-file non-dir Dirents).
    }
    return rankCandidates(candidates, fragment, REMOTE_FILE_SEARCH_MAX_RESULTS)
      .map(candidate => ({ ...candidate, path: this.absoluteOf(candidate.path) }))
  }

  /** This binding's remote root, without a trailing slash (except `/` itself). */
  private remoteBase(): string {
    const root = this.deps.remoteRoot
    return root.endsWith('/') && root !== '/' ? root.slice(0, -1) : root
  }

  /** The remote absolute spelling of one workspace-relative candidate. */
  private absoluteOf(relative: string): string {
    const base = this.remoteBase()
    if (relative === '' || relative === '.') return base
    return base === '/' ? `/${relative}` : `${base}/${relative}`
  }

  /**
   * Normalize one directory token to a workspace-relative spelling.
   *
   * @param display - a workspace-relative or remote-absolute directory token.
   * @returns the relative spelling (`''` for the root), or `undefined` when it
   *   escapes the root, carries a drive prefix, or is not under this binding.
   */
  private relativeDirectory(display: string): string | undefined {
    const trimmed = display.length > 1 ? display.replace(/\/+$/u, '') : display
    if (trimmed === '' || trimmed === '.') return ''
    if (!trimmed.startsWith('/')) return relativeSegments(trimmed)
    const base = this.remoteBase()
    if (base === '/') return relativeSegments(trimmed.replace(/^\/+/u, ''))
    if (trimmed === base) return ''
    if (!trimmed.startsWith(`${base}/`)) return undefined
    return relativeSegments(trimmed.slice(base.length + 1))
  }

  /** Cached full listing; concurrent callers share one in-flight build. */
  private async indexFor(signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    if (this.settled !== undefined) return this.settled
    // Join a scan only while it is still the current one. An invalidated scan
    // can no longer be published, so waiting on it would answer a fresh query
    // from data that predates the change.
    if (this.pending === undefined || this.pendingGeneration !== this.invalidations) {
      const controller = new AbortController()
      // Publishing is gated on this snapshot too, so a scan that finished in
      // the instant before an invalidation landed cannot put a pre-invalidation
      // index back into the cache (the abort in invalidate() closes the wider
      // window; a scan that already resolved is past the point where aborting
      // helps).
      const startedAt = this.invalidations
      this.pendingGeneration = startedAt
      this.pendingAbort = controller
      this.pending = this.buildIndex(controller.signal).then(
        (entries) => {
          if (this.pendingAbort === controller) {
            this.pending = undefined
            this.pendingAbort = undefined
          }
          if (!this.disposed && this.invalidations === startedAt) this.settled = entries
          return entries
        },
        (error: unknown) => {
          if (this.pendingAbort === controller) {
            this.pending = undefined
            this.pendingAbort = undefined
          }
          throw error
        },
      )
    }
    // This caller may bail without killing the shared build.
    signal.throwIfAborted()
    return new Promise<FileReferenceCandidate[]>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort)
        reject(signal.reason instanceof Error ? signal.reason : new Error('file search aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void (this.pending as Promise<FileReferenceCandidate[]>).then(
        (entries) => {
          signal.removeEventListener('abort', onAbort)
          resolve(entries)
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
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
  private async buildIndex(signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    const globs: string[] = []
    for (const name of this.excluded) {
      globs.push(`--glob=!**/${name}`, `--glob=!**/${name}/**`)
    }
    const argv = ['rg', '--no-config', '--files', '--no-ignore', '--hidden', ...globs, '--', '.']
    // A fresh build decides the cap verdict from scratch.
    this.cappedIndex = undefined
    let handle: SubprocessHandle
    try {
      handle = this.deps.spawn({
        argv,
        cwd: this.deps.remoteRoot,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 4096 } },
        graceMs: 3000,
        signal,
      })
    } catch (error) {
      this.warn(`remote file index spawn failed: ${messageOf(error)}`)
      return []
    }
    const lines: string[] = []
    let bytes = 0
    let cappedBy: RemoteIndexCap | undefined
    try {
      const stdout = handle.stdout
      if (stdout === undefined) {
        handle.terminate()
      } else {
        let carry = ''
        const onAbort = (): void => {
          try {
            handle.terminate()
          } catch {
            // Ignore teardown races.
          }
        }
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          // Streamed UTF-8: ssh2 chunk boundaries need not fall on code-point
          // boundaries, so each chunk is decoded through a StringDecoder that
          // holds an incomplete trailing sequence over to the next chunk
          // (per-chunk toString turned split characters into U+FFFD paths).
          const decoder = new StringDecoder('utf8')
          for await (const chunk of stdout) {
            const text = carry + (typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk as Uint8Array)))
            const parts = text.split('\n')
            carry = parts.pop() ?? ''
            for (const line of parts) {
              const clean = line.endsWith('\r') ? line.slice(0, -1) : line
              if (clean === '') continue
              bytes += Buffer.byteLength(clean, 'utf8') + 1
              if (lines.length >= REMOTE_FILE_SEARCH_MAX_ENTRIES) {
                cappedBy = 'entries'
                break
              }
              if (bytes > RG_OUTPUT_MAX_BYTES) {
                cappedBy = 'bytes'
                break
              }
              lines.push(clean)
            }
            if (cappedBy !== undefined) break
          }
          if (cappedBy === undefined) {
            // Flush the decoder: bytes held back as an incomplete sequence at
            // EOF surface here (as U+FFFD) instead of being lost.
            const tail = decoder.end()
            if (tail !== '') carry += tail
            if (carry !== '') {
              if (lines.length < REMOTE_FILE_SEARCH_MAX_ENTRIES && bytes <= RG_OUTPUT_MAX_BYTES) {
                lines.push(carry.endsWith('\r') ? carry.slice(0, -1) : carry)
              }
            }
          }
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
        // A real cancellation is still a rejection; the cap is decided below.
        signal.throwIfAborted()
        handle.terminate()
      }
      const waited = await this.waitForDone(handle)
      if (waited.kind === 'timeout') {
        // The channel never closed. The prefix is still the best answer there is.
        cappedBy ??= 'timeout'
      } else if (waited.kind === 'failed') {
        if (cappedBy === undefined) {
          this.warn(`remote file index failed: ${messageOf(waited.error)}`)
          return []
        }
      } else if (cappedBy === undefined && waited.outcome !== undefined
        && waited.outcome.exitCode !== 0 && waited.outcome.exitCode !== 1) {
        this.warn(`remote file index rg exited ${waited.outcome.exitCode ?? waited.outcome.signal}`)
        return []
      }
    } catch (error) {
      try {
        handle.terminate()
      } catch {
        // Teardown is best-effort: the resource is going away either way.
      }
      if (signal.aborted) throw error
      this.warn(`remote file index failed: ${messageOf(error)}`)
      return []
    }
    if (cappedBy !== undefined) {
      this.cappedIndex = cappedBy
      this.warn(`remote file index capped by ${cappedBy}; serving the prefix read so far`)
    }
    // Normalize to stock index shape: strip ./, drop excluded segments
    // (covers the root-inside-excluded glob edge), sort, derive dirs.
    const files = new Set<string>()
    for (let line of lines) {
      if (line.startsWith('./')) line = line.slice(2)
      if (line === '' || line === '.' || line.startsWith('/')) continue
      if (line.split('/').some(segment => segment === '' || segment === '.' || segment === '..' || this.excluded.has(segment))) continue
      files.add(line)
    }
    const dirs = new Set<string>()
    for (const file of files) {
      const segments = file.split('/')
      for (let depth = 1; depth < segments.length; depth += 1) {
        const prefix = segments.slice(0, depth).join('/')
        const base = segments[depth - 1] as string
        if (!this.excluded.has(base)) dirs.add(prefix)
      }
    }
    const indexed: FileReferenceCandidate[] = [
      ...[...dirs].map(path => ({ path, kind: 'directory' as const })),
      ...[...files].map(path => ({ path, kind: 'file' as const })),
    ]
    indexed.sort((a, b) => compareText(a.path, b.path))
    return indexed
  }

  /**
   * Wait for the ended scan to close, but never forever.
   *
   * `handle.done` settles from the transport's close event; a half-dead channel
   * can withhold it for the life of the process. Every outcome is reported as a
   * fact — a rejection stays a rejection so the caller can still treat it as a
   * failure when nothing else explains the scan.
   */
  private async waitForDone(handle: SubprocessHandle): Promise<DoneWait> {
    const ms = this.deps.doneTimeoutMs ?? DONE_TIMEOUT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = handle.done.then(
      (outcome): DoneWait => ({ kind: 'outcome', outcome }),
      (error: unknown): DoneWait => ({ kind: 'failed', error }),
    )
    try {
      return await Promise.race([
        settled,
        new Promise<DoneWait>(resolve => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), ms)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private warn(message: string): void {
    try {
      this.deps.warn?.(`[remote-refs] ${message}`)
    } catch {
      // Logging must never break completion.
    }
  }
}

/**
 * Normalize one `/`-separated relative directory, resolving `.` and `..`.
 *
 * @param display - the relative directory token (no leading slash).
 * @returns the normalized spelling (`''` for the root), or `undefined` when a
 *   `..` segment would climb above the root — a jail escape, not a lookup.
 */
function relativeSegments(display: string): string | undefined {
  const out: string[] = []
  for (const segment of display.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (out.length === 0) return undefined
      out.pop()
      continue
    }
    out.push(segment)
  }
  return out.join('/')
}

/** Join a display dir under the remote root; undefined on jail escape. */
function joinRemote(root: string, display: string): string | undefined {
  const out: string[] = []
  for (const segment of display.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (out.length === 0) return undefined
      out.pop()
      continue
    }
    // Absolute display paths can never be under the root.
    if (out.length === 0 && /^[A-Za-z]:/.test(segment)) return undefined
    out.push(segment)
  }
  const base = root.endsWith('/') && root !== '/' ? root.slice(0, -1) : root
  return out.length === 0 ? base : `${base}/${out.join('/')}`
}

/** Ported scoring (dsh-file-reference-local rankCandidates family, exact). */
function rankCandidates(
  candidates: FileReferenceCandidate[],
  query: string,
  limit: number,
): FileReferenceCandidate[] {
  const ranked: { candidate: FileReferenceCandidate; score: number }[] = []
  for (const candidate of candidates) {
    const score = scoreCandidate(candidate, query)
    if (score !== undefined) ranked.push({ candidate, score })
  }
  ranked.sort((left, right) =>
    right.score - left.score
    || kindRank(left.candidate.kind) - kindRank(right.candidate.kind)
    || (query === '' ? 0 : left.candidate.path.length - right.candidate.path.length)
    || compareText(left.candidate.path, right.candidate.path),
  )
  return ranked.slice(0, limit).map(entry => entry.candidate)
}

function scoreCandidate(candidate: FileReferenceCandidate, query: string): number | undefined {
  if (query === '') return 0
  const path = candidate.path.toLowerCase()
  const name = path.slice(path.lastIndexOf('/') + 1)
  const needle = query.toLowerCase()
  const directoryBonus = candidate.kind === 'directory' ? 25 : 0
  if (name === needle) return 1000 + directoryBonus
  if (name.startsWith(needle)) return 900 + directoryBonus
  if (name.includes(needle)) return 700 + directoryBonus
  if (path.includes(needle)) return 500 + directoryBonus
  const subsequence = subsequenceScore(path, needle)
  return subsequence === undefined ? undefined : 300 + subsequence + directoryBonus
}

function subsequenceScore(target: string, query: string): number | undefined {
  let targetIndex = 0
  let gap = 0
  for (const character of query) {
    const found = target.indexOf(character, targetIndex)
    if (found < 0) return undefined
    gap += found - targetIndex
    targetIndex = found + 1
  }
  return Math.max(0, 100 - gap)
}

function kindRank(kind: string): number {
  return kind === 'directory' ? 0 : 1
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function visibleForGlobalQuery(path: string, query: string): boolean {
  if (query.startsWith('.') || query.includes('/.')) return true
  return !path.split('/').some(segment => segment.startsWith('.'))
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
