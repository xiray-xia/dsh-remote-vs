/**
 * Data layer of the「Agent 看板 / 事件检查 / 后台任务」page.
 *
 * ONE poll feeds all three sections. The page is a single rail view showing
 * three blocks top-to-bottom, so a per-section poller would read the same
 * session family two or three times per tick for no benefit — and the family
 * snapshot is by far the most expensive call on this page (it walks the
 * subagent catalog, folds event logs and reads cold sessions in the
 * background).
 *
 * Polling is cheap and pausable on purpose: 3 s while the section is on screen
 * and the browser tab is visible, plus one extra pass right after a manual
 * refresh. Everything is scoped to the viewed session; a session switch
 * invalidates the in-flight reply by sequence number instead of cancelling the
 * fetch (the host answers quickly and a cancel would just churn the pool).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  REMOTE_API,
  type TasksFleetResult,
  type TasksListResult,
  type TasksMessageResult,
  type TasksOutputResult,
  type WorkbenchMethod,
} from '../../protocol.ts'

/** Family/job snapshot refresh cadence while the page is visible. */
export const WORKBENCH_POLL_MS = 3000

/** Expanded running job output refresh cadence. */
export const WORKBENCH_OUTPUT_POLL_MS = 2000

/** Duration clock tick (running rows keep counting between polls). */
export const WORKBENCH_CLOCK_MS = 1000

/** The page's three blocks, in display order. */
export type WorkbenchSection = 'board' | 'events' | 'jobs'

/** One workbench RPC envelope. */
interface WorkbenchEnvelope {
  method?: string
  sessionId?: string
  params?: Record<string, unknown>
}

/** A workbench call that the host answered with `ok: false`. */
export class WorkbenchError extends Error {
  readonly status: number
  /** Stable host code (`not-found`, `unavailable`, `bad-request`), when sent. */
  readonly code: string | undefined

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'WorkbenchError'
    this.status = status
    this.code = code
  }
}

/**
 * Deadline for one workbench call.
 *
 * Every read here is a same-process JSON call, so a slow answer means something
 * is wrong (a restarted host, a wedged request). Without a deadline a request
 * that never settles leaves the poll's in-flight latch set forever and the page
 * silently stops updating — the worst failure mode for a view that is supposed
 * to be live. Comfortably above the host's own 5 s ceiling on a cold session.
 */
const WORKBENCH_CALL_TIMEOUT_MS = 12_000

/**
 * Call one workbench method.
 *
 * The route answers `{ok: true, result}` on success and its own error envelope
 * otherwise, so a failure is raised with the host's status AND code: the event
 * inspector needs to tell "this row aged out of the log window" (`not-found`,
 * keep the excerpt) apart from "the host is broken" (show the failure), and
 * `unavailable` (the page is not composed in this deployment) apart from both.
 */
export async function callWorkbench<T>(
  method: WorkbenchMethod,
  sessionId: string | undefined,
  params: Record<string, unknown> = {},
): Promise<T> {
  const body: WorkbenchEnvelope = {
    method,
    ...(sessionId === undefined ? {} : { sessionId }),
    params,
  }
  const response = await fetch(REMOTE_API.workbench, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    // A request that never settles must not latch the poll shut (see the
    // constant above); the abort surfaces as a normal rejection and the next
    // tick simply tries again.
    signal: AbortSignal.timeout(WORKBENCH_CALL_TIMEOUT_MS),
  })
  let data: unknown = null
  try {
    data = await response.json()
  } catch {
    // Fall through to the status check with a generic message.
  }
  const record = typeof data === 'object' && data !== null ? data as Record<string, unknown> : undefined
  if (!response.ok || record?.ok === false) {
    const message = typeof record?.error === 'string' ? record.error : `workbench request failed (${response.status})`
    const code = typeof record?.code === 'string' ? record.code : undefined
    throw new WorkbenchError(response.status, message, code)
  }
  return record?.result as T
}

/** Readable message from an unknown thrown value. */
export function workbenchMessageOf(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught)
}

// ---------------------------------------------------------------------------
// one shared poll
// ---------------------------------------------------------------------------

/** State one workbench poll owns. */
export interface WorkbenchPoll {
  /** Newest family snapshot (undefined until the first answer). */
  fleet: TasksFleetResult | undefined
  /** Newest job list (undefined until the first answer). */
  jobs: TasksListResult | undefined
  /** Last failure of the poll itself, cleared by the next success. */
  error: string | undefined
  /** True while a MANUAL refresh is in flight (the scheduled ones stay silent). */
  refreshing: boolean
  /** Newest host clock of the family snapshot. */
  generatedAt: number | undefined
  /** Manual refresh. */
  refresh: () => void
}

/**
 * Poll the session family and the job list together.
 *
 * The two reads are independent (one can fail while the other succeeds), so
 * each failure is kept apart and one broken half does not blank the other.
 *
 * @param sessionId - the on-screen session (undefined before the shell mounts one).
 * @param active - true while the page is actually on screen and the tab visible.
 * @returns the newest answers, their error and a manual refresh.
 */
export function useWorkbenchPoll(sessionId: string | undefined, active: boolean): WorkbenchPoll {
  const [fleet, setFleet] = useState<TasksFleetResult | undefined>(undefined)
  const [jobs, setJobs] = useState<TasksListResult | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [refreshing, setRefreshing] = useState(false)
  const [generatedAt, setGeneratedAt] = useState<number | undefined>(undefined)
  /** Monotonic sequence: an out-of-order reply must not overwrite a newer one. */
  const sequence = useRef(0)
  /** True while a scheduled poll is in flight (ticks skip instead of stacking). */
  const inFlight = useRef(false)
  /**
   * The session the CURRENT in-flight reply belongs to.
   *
   * The sequence guard alone is not enough: a session switch starts a new poll
   * that BAILS OUT while the previous one is still in flight (the `inFlight`
   * early return), so the sequence is never advanced and the old session's reply
   * passes the guard. Retaining the id the request was issued for lets the reply
   * be dropped on the real question — "is this still the session on screen?".
   */
  const inflightSession = useRef<string | undefined>(undefined)

  const run = useCallback(async (showSpinner: boolean): Promise<void> => {
    if (sessionId === undefined) return
    // A slow host must not accumulate one request per tick; a manual click is
    // still allowed through (the sequence guard keeps the newest reply).
    if (!showSpinner && inFlight.current) return
    const seq = sequence.current + 1
    sequence.current = seq
    inFlight.current = true
    inflightSession.current = sessionId
    if (showSpinner) setRefreshing(true)
    try {
      // Both halves are asked in PARALLEL and settled apart: the family read is
      // the slow one (cold subagent sessions), and blocking the job list behind
      // it would make the「后台任务」block feel broken on a big family.
      const [fleetResult, jobsResult] = await Promise.allSettled([
        callWorkbench<TasksFleetResult>('workbench.fleet', sessionId),
        callWorkbench<TasksListResult>('workbench.jobs', sessionId),
      ])
      // Two independent staleness tests, both required:
      //  - a newer reply already landed (sequence), or
      //  - the session changed while this request was out (the id it was issued
      //    for is no longer the one on screen).
      // Without the second, switching sessions mid-flight painted the previous
      // conversation's agents, events and jobs onto the new one for a full tick.
      if (sequence.current !== seq || inflightSession.current !== sessionId) return
      let failure: string | undefined
      if (fleetResult.status === 'fulfilled') {
        setFleet(fleetResult.value)
        setGeneratedAt(fleetResult.value.generatedAt)
      } else {
        failure = workbenchMessageOf(fleetResult.reason)
      }
      if (jobsResult.status === 'fulfilled') {
        setJobs(jobsResult.value)
      } else if (failure === undefined) {
        failure = workbenchMessageOf(jobsResult.reason)
      }
      setError(failure)
    } finally {
      // Release unconditionally: keyed on the sequence, a reply that lost the
      // race left the latch set forever and every later tick returned early —
      // the page then looked alive while never updating again.
      if (sequence.current === seq) {
        inFlight.current = false
        inflightSession.current = undefined
      }
      if (showSpinner) setRefreshing(false)
    }
  }, [sessionId])

  useEffect(() => {
    // A session switch starts from a clean slate: the previous session's family
    // and jobs describe a different conversation, and showing them for one tick
    // would read as data from the wrong place. Invalidating the in-flight reply
    // here is what makes that true even when the new poll cannot start yet.
    sequence.current += 1
    inFlight.current = false
    inflightSession.current = undefined
    setFleet(undefined)
    setJobs(undefined)
    setError(undefined)
    setGeneratedAt(undefined)
    setRefreshing(false)
  }, [sessionId])

  useEffect(() => {
    if (!active || sessionId === undefined) return
    void run(false)
    const timer = setInterval(() => { void run(false) }, WORKBENCH_POLL_MS)
    return () => clearInterval(timer)
  }, [active, sessionId, run])

  const refresh = useCallback((): void => { void run(true) }, [run])

  return { fleet, jobs, error, refreshing, generatedAt, refresh }
}

/** Outcome of one full-body read, so the caller can say WHY it is not there. */
export type FullMessageRead =
  | { ok: true; text: string; truncated: boolean }
  /**
   * `not-found`: the row aged out of the host's log window (a normal ending).
   * `unavailable`: this host/profile does not serve the read at all.
   * `failed`: anything else.
   */
  | { ok: false; reason: 'not-found' | 'unavailable' | 'failed' }

/**
 * Read one excerpted message's full body.
 *
 * The snapshot ships a capped excerpt per cross-agent message, so the event
 * inspector asks for the one body the user opened.
 *
 * The outcome is a TAG, not `undefined`: the inspector shows 「正在读取全文…」
 * while the read is out, so a bare `undefined` left that note on screen forever
 * and made its own failure copy unreachable. The reason also lets a row that
 * merely aged out say so, instead of reading as a broken host.
 */
export async function readFullMessage(
  sessionId: string | undefined,
  key: string,
): Promise<FullMessageRead> {
  if (sessionId === undefined) return { ok: false, reason: 'failed' }
  try {
    const answer = await callWorkbench<TasksMessageResult>('workbench.message', sessionId, { key })
    return { ok: true, text: answer.text, truncated: answer.truncated === true }
  } catch (error) {
    if (error instanceof WorkbenchError) {
      // `code` first, then the STATUS as a fallback: a proxy or an older host can
      // answer a bare 404/503 without the stable code, and reporting that as
      // "the read failed" would blame the host for a row that merely aged out.
      if (error.code === 'not-found' || error.status === 404) return { ok: false, reason: 'not-found' }
      if (error.code === 'unavailable' || error.status === 503) return { ok: false, reason: 'unavailable' }
    }
    return { ok: false, reason: 'failed' }
  }
}

/** Bounded output tail of one job (non-consuming; the model cursor is untouched). */
export async function readJobOutput(
  sessionId: string | undefined,
  id: string,
): Promise<TasksOutputResult> {
  return await callWorkbench<TasksOutputResult>('workbench.jobsOutput', sessionId, { id })
}

/** Terminate one background job. Returns the host's honest outcome. */
export async function killJob(
  sessionId: string | undefined,
  id: string,
): Promise<'requested' | 'already-finished'> {
  const answer = await callWorkbench<{ ok: boolean; outcome: 'requested' | 'already-finished' }>(
    'workbench.jobsKill',
    sessionId,
    { id },
  )
  return answer.outcome
}
