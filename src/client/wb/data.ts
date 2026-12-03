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
 * Call one workbench method.
 *
 * The route answers `{ok: true, result}` on success and its own error envelope
 * otherwise, so a failure is raised with the host's status AND code: the event
 * inspector needs to tell "this row aged out of the log window" (`not-found`,
 * keep the excerpt) apart from "the host is broken" (show the failure).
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

  const run = useCallback(async (showSpinner: boolean): Promise<void> => {
    if (sessionId === undefined) return
    // A slow host must not accumulate one request per tick; a manual click is
    // still allowed through (the sequence guard keeps the newest reply).
    if (!showSpinner && inFlight.current) return
    const seq = sequence.current + 1
    sequence.current = seq
    inFlight.current = true
    if (showSpinner) setRefreshing(true)
    try {
      // Both halves are asked in PARALLEL and settled apart: the family read is
      // the slow one (cold subagent sessions), and blocking the job list behind
      // it would make the「后台任务」block feel broken on a big family.
      const [fleetResult, jobsResult] = await Promise.allSettled([
        callWorkbench<TasksFleetResult>('workbench.fleet', sessionId),
        callWorkbench<TasksListResult>('workbench.jobs', sessionId),
      ])
      // A newer reply already landed: this one describes an older session state.
      if (sequence.current !== seq) return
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
      if (sequence.current === seq) inFlight.current = false
      if (showSpinner) setRefreshing(false)
    }
  }, [sessionId])

  useEffect(() => {
    // A session switch starts from a clean slate: the previous session's family
    // and jobs describe a different conversation, and showing them for one tick
    // would read as data from the wrong place.
    setFleet(undefined)
    setJobs(undefined)
    setError(undefined)
    setGeneratedAt(undefined)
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

/**
 * Read one excerpted message's full body.
 *
 * The snapshot ships a capped excerpt per cross-agent message, so the event
 * inspector asks for the one body the user opened. `undefined` answers (no
 * reader available, or a row that aged out) keep whatever the caller renders.
 */
export async function readFullMessage(
  sessionId: string | undefined,
  key: string,
): Promise<{ text: string; truncated: boolean } | undefined> {
  if (sessionId === undefined) return undefined
  try {
    const answer = await callWorkbench<TasksMessageResult>('workbench.message', sessionId, { key })
    return { text: answer.text, truncated: answer.truncated === true }
  } catch {
    // A body that cannot be re-read is not an error state: the excerpt stays.
    return undefined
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
