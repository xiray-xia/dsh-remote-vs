/**
 * Task-manager data for the sidebar: the background jobs DSH itself owns.
 *
 * DATA SOURCES (dsh 0.2.2-rc.5, verified against the shipped sources):
 *
 * - `ctx.jobs` (`@deepseek-ai/dsh-jobs` `JobRegistry`):
 *     `list(caller?: SessionId): JobView[]`          caller-owned + unowned
 *     `readAt(id, from, caller?): JobOutputRead`     NON-consuming ring read
 *     `kill(id, caller?, reason?): 'requested' | 'already-finished'`
 *   `JobView`: id, kind, label, owner?, status
 *   ('running' | 'stopping' | 'completed' | 'killed' | 'failed'), progress?,
 *   detail?, startedAt, finishedAt?, output { total, earliest, spillPaths? }.
 *   This file NEVER calls `read()`: that one consumes the model's cursor.
 *
 * - `ctx.sessions` (`SessionStore.list(): Session[]`); `Session.header.id` — the
 *   live session ids a `list()` union walks (the registry alone only sees
 *   unowned jobs).
 *
 * EVERY service read here is SOFT: `ctx.get(name)` returns `unknown`, the value
 * is narrowed structurally, and a partial composition degrades to an empty
 * answer instead of failing the RPC. This code cannot be exercised outside a
 * live DSH host, so nothing is trusted on types alone.
 *
 * The delegated-subagent topology is NOT read here: the fleet view owns the
 * session family (with its own catalog, projections and event fold), and the
 * old subagent tab was removed on 2026-11-20.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { JobInfo, TasksListResult, TasksOutputResult } from '../protocol.ts'
import { WorkbenchBadRequest, WorkbenchNotFound } from './errors.ts'

/** Characters of a job's output returned by `tasks.output`. */
const OUTPUT_MAX_CHARS = 64 * 1024

/** Worst-case UTF-8 bytes per character, used to over-read before trimming. */
const BYTES_PER_CHAR = 4

/** Row cap: the sidebar renders a bounded list, not an unbounded dump. */
const MAX_JOB_ROWS = 200

// ---------------------------------------------------------------------------
// structural service views (runtime-narrowed, never imported as values)
// ---------------------------------------------------------------------------

/** One narrowed `JobView` projection. */
interface JobViewLike {
  id: string
  kind: string
  label: string
  status: string
  detail?: string
  owner?: string
  startedAt?: number
  finishedAt?: number
  /** `JobView.output.total`: absolute byte offset the next chunk starts at. */
  outputTotal: number
}

/** Structural view of `ctx.jobs`. Methods stay optional: absence is a normal state. */
interface JobsServiceLike {
  list?: (caller?: string) => unknown
  readAt?: (id: string, from: number, caller?: string) => unknown
  kill?: (id: string, caller?: string, reason?: string) => unknown
}

/** Structural view of `ctx.sessions`. */
interface SessionsServiceLike {
  list?: () => unknown
}

/** One live session header distilled to the fields the job union needs. */
interface LiveSessionRow {
  id: string
}

// ---------------------------------------------------------------------------
// runtime narrowing helpers
// ---------------------------------------------------------------------------

/** Narrow one object-shaped value. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Narrow one non-empty string. */
function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Narrow one finite number. */
function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Soft-read one host service: missing, throwing, or absent service -> undefined. */
function readService<T>(ctx: Context, name: string): T | undefined {
  try {
    const value: unknown = ctx.get(name)
    return value === undefined || value === null ? undefined : value as T
  } catch {
    return undefined
  }
}

/** Keep the tail of `text` at most `max` characters long. */
function tailChars(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max)
}

/** Concatenate the text of a `JobOutputRead` / `JobRead` chunk list. */
function chunksText(value: unknown): string {
  const chunks = asRecord(value)?.chunks
  if (!Array.isArray(chunks)) return ''
  const parts: string[] = []
  for (const chunk of chunks) {
    const text = asRecord(chunk)?.text
    if (typeof text === 'string' && text !== '') parts.push(text)
  }
  return parts.join('')
}

/** True when a raw output read reported lossy retention. */
function isLossyRead(value: unknown): boolean {
  return asRecord(value)?.lossy === true
}

/** Narrow `JobRegistry.list()` into projections, dropping junk rows. */
function jobViewsOf(value: unknown): JobViewLike[] {
  if (!Array.isArray(value)) {
    const single = asRecord(value)
    if (single === undefined) return []
    const view = jobViewOf(single)
    return view === undefined ? [] : [view]
  }
  const views: JobViewLike[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (record === undefined) continue
    const view = jobViewOf(record)
    if (view !== undefined) views.push(view)
  }
  return views
}

/** Narrow one raw job projection. */
function jobViewOf(record: Record<string, unknown>): JobViewLike | undefined {
  const id = asString(record.id)
  if (id === undefined) return undefined
  return {
    id,
    kind: asString(record.kind) ?? '',
    label: asString(record.label) ?? '',
    status: asString(record.status) ?? '',
    detail: asString(record.detail),
    owner: asString(record.owner),
    startedAt: asFiniteNumber(record.startedAt),
    finishedAt: asFiniteNumber(record.finishedAt),
    outputTotal: asFiniteNumber(asRecord(record.output)?.total) ?? 0,
  }
}

/** Map DSH's five-value job lifecycle onto the sidebar's four. */
function jobStatusOf(status: string): JobInfo['status'] {
  if (status === 'running' || status === 'stopping') return 'running'
  if (status === 'completed') return 'done'
  if (status === 'killed') return 'killed'
  if (status === 'failed') return 'failed'
  return 'unknown'
}

/** Pull `exit code: N` out of a `JobView.detail` string (the projection has no code field). */
function exitCodeOf(detail: string | undefined): number | null {
  if (detail === undefined) return null
  const match = /exit code:\s*(-?\d+)/i.exec(detail)
  if (match === null) return null
  const code = Number(match[1])
  return Number.isFinite(code) ? code : null
}

/** Sort a job list: running work first, then newest first. */
function compareJobs(a: JobInfo, b: JobInfo): number {
  const rankA = a.status === 'running' ? 0 : 1
  const rankB = b.status === 'running' ? 0 : 1
  if (rankA !== rankB) return rankA - rankB
  return (b.startedAt ?? 0) - (a.startedAt ?? 0)
}

// ---------------------------------------------------------------------------
// the service
// ---------------------------------------------------------------------------

/**
 * Task-manager facade (host singleton, created once per plugin mount).
 *
 * Header-only rows on purpose: reading one tail per row on every poll was pure
 * waste while no view rendered a per-row preview (removed 2026-11-04). Full
 * output stays on demand through {@link output}.
 */
export class TaskService {
  constructor(private readonly ctx: Context) {}

  /** Drop caches on plugin unload (the registry itself owns no state here). */
  dispose(): void {
    // Nothing to release: every read below is a pure service call.
  }

  /** Current background jobs visible to a session (or every live session). */
  async list(sessionId?: string): Promise<TasksListResult> {
    return this.listJobs(sessionId)
  }

  /** Bounded output tail of one job (non-consuming; the model cursor is untouched). */
  async output(sessionId: string | undefined, id: string): Promise<TasksOutputResult> {
    const service = readService<JobsServiceLike>(this.ctx, 'jobs')
    const readAt = service?.readAt
    if (service === undefined || typeof readAt !== 'function') {
      throw new WorkbenchBadRequest('background job output is not available in this deployment', 'unavailable')
    }
    const view = this.visibleJob(service, sessionId, id)
    const from = Math.max(0, view.outputTotal - OUTPUT_MAX_CHARS * BYTES_PER_CHAR)
    let raw: unknown
    try {
      raw = this.readOutput(service, view, from, sessionId)
    } catch (error) {
      throw new WorkbenchBadRequest(
        `background job output is unavailable: ${error instanceof Error ? error.message : String(error)}`,
        'unavailable',
      )
    }
    const text = chunksText(raw)
    const truncated = from > 0 || isLossyRead(raw) || text.length > OUTPUT_MAX_CHARS
    return { text: tailChars(text, OUTPUT_MAX_CHARS), truncated }
  }

  /**
   * Terminate one background job (the registry owns the actual cancellation).
   *
   * Idempotent: the registry answers `already-finished` for a job that settled
   * first, which is a normal outcome here — the caller asked for the end state
   * and the end state already holds.
   */
  async kill(sessionId: string | undefined, id: string): Promise<'requested' | 'already-finished'> {
    const service = readService<JobsServiceLike>(this.ctx, 'jobs')
    const kill = service?.kill
    if (service === undefined || typeof kill !== 'function') {
      throw new WorkbenchBadRequest('background job termination is not available in this deployment', 'unavailable')
    }
    // Resolve through the caller's visible list first: the registry fences a
    // kill by owner, so a job scoped to another session is not ours to stop.
    const view = this.visibleJob(service, sessionId, id)
    try {
      const outcome = kill.call(service, view.id, sessionId, 'cancelled from the sidebar task manager')
      return outcome === 'already-finished' ? 'already-finished' : 'requested'
    } catch (error) {
      throw new WorkbenchBadRequest(
        `background job termination failed: ${error instanceof Error ? error.message : String(error)}`,
        'unavailable',
      )
    }
  }

  // -------------------------------------------------------------------------
  // jobs
  // -------------------------------------------------------------------------

  /**
   * Background jobs visible to a session (or every live session when unscoped).
   *
   * The row cap is applied AFTER sorting — capping first could drop a running job
   * sitting behind hundreds of settled registry records.
   */
  private listJobs(sessionId: string | undefined): { jobs: JobInfo[]; truncated: boolean } {
    const service = readService<JobsServiceLike>(this.ctx, 'jobs')
    const list = service?.list
    if (service === undefined || typeof list !== 'function') return { jobs: [], truncated: false }

    const collected = new Map<string, JobViewLike>()
    const collect = (caller: string | undefined): void => {
      for (const view of jobViewsOf(this.safeListJobs(service, caller))) {
        if (!collected.has(view.id)) collected.set(view.id, view)
      }
    }
    if (sessionId !== undefined) {
      collect(sessionId)
    } else {
      // `list()` alone sees only unowned jobs, so union the live sessions.
      for (const live of this.liveSessions()) collect(live.id)
      collect(undefined)
    }

    const rows: JobInfo[] = []
    for (const view of collected.values()) {
      rows.push({
        id: view.id,
        kind: view.kind,
        title: view.label,
        status: jobStatusOf(view.status),
        exitCode: exitCodeOf(view.detail),
        ...(view.startedAt === undefined ? {} : { startedAt: view.startedAt }),
        ...(view.finishedAt === undefined ? {} : { endedAt: view.finishedAt }),
      })
    }
    rows.sort(compareJobs)
    const truncated = rows.length > MAX_JOB_ROWS
    return { jobs: truncated ? rows.slice(0, MAX_JOB_ROWS) : rows, truncated }
  }

  /**
   * Read the output ring at an absolute offset.
   *
   * `readAt` fences owned jobs by caller; an unowned job has no owner to fence,
   * so a session caller is legal there — but a stricter implementation may still
   * refuse a caller it cannot match. Retry without one for unowned jobs only.
   */
  private readOutput(
    service: JobsServiceLike,
    view: JobViewLike,
    from: number,
    caller: string | undefined,
  ): unknown {
    const readAt = service.readAt
    if (readAt === undefined) throw new Error('the job service exposes no output reader')
    try {
      return readAt.call(service, view.id, from, caller)
    } catch (error) {
      if (view.owner !== undefined || caller === undefined) throw error
      return readAt.call(service, view.id, from, undefined)
    }
  }

  /** `JobRegistry.list` with the caller fence translated into "no rows". */
  private safeListJobs(service: JobsServiceLike, caller: string | undefined): unknown {
    const list = service.list
    if (typeof list !== 'function') return []
    try {
      return list.call(service, caller)
    } catch {
      return []
    }
  }

  /** Resolve a job the given session can see, or fail with a stable code. */
  private visibleJob(service: JobsServiceLike, sessionId: string | undefined, id: string): JobViewLike {
    for (const view of jobViewsOf(this.safeListJobs(service, sessionId))) {
      if (view.id === id) return view
    }
    throw new WorkbenchNotFound(`unknown background job: ${id}`)
  }

  /** Live session ids (empty when the session store is not mounted). */
  private liveSessions(): LiveSessionRow[] {
    const service = readService<SessionsServiceLike>(this.ctx, 'sessions')
    const list = service?.list
    if (typeof list !== 'function') return []
    let raw: unknown
    try {
      raw = list.call(service)
    } catch {
      return []
    }
    if (!Array.isArray(raw)) return []
    const rows: LiveSessionRow[] = []
    for (const item of raw) {
      const session = asRecord(item)
      if (session === undefined) continue
      const header = asRecord(session.header)
      const id = asString(header?.id) ?? asString(session.id)
      if (id === undefined) continue
      rows.push({ id })
    }
    return rows
  }
}
