/**
 * 「后台任务」block of the workbench page: the background jobs DSH owns
 * (`ctx.jobs`), aggregated by the host half.
 *
 * Ported from the same author's MIT task-manager view (the `dsh` local-sidebar
 * plugin), minus
 * its rail-tab chrome: here it is one block of a three-block page, so the
 * tab-switching and the「编队/后台任务」tab strip are gone and the block renders
 * inline under the two agent panels.
 *
 * The job LIST comes from the page's ONE shared poll (see `data.ts`): this file
 * only owns what is per-row — the expanded job's output stream, the kill
 * confirmation and the copy feedback.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { JobInfo, TasksOutputResult } from '../../protocol.ts'
import { killJob, readJobOutput, workbenchMessageOf, WORKBENCH_OUTPUT_POLL_MS } from './data.ts'
import { confirmDialog } from '../vsc/kit.tsx'
import { tOr } from '../i18n.ts'
import {
  exitIsFailure,
  exitLabel,
  formatClock,
  jobDuration,
  jobStatusLabel,
  jobTitle,
  statusTone,
} from './jobs-format.ts'

/** How long the copy button keeps its success mark. */
const COPY_FEEDBACK_MS = 1500

/** How long a transient note stays on screen. */
const NOTICE_MS = 4000

/** Translate function handed to the block. */
type TFn = (key: string) => string

export interface WorkbenchJobsProps {
  t: TFn
  sessionId: string | undefined
  /** True while the page is on screen — pauses the output stream. */
  active: boolean
  jobs: readonly JobInfo[]
  /** True when the host capped the list. */
  truncated: boolean
  /** A monotonic clock for the elapsed-time cells. */
  now: number
  /** Re-read the list now (after a kill). */
  refresh: () => void
  /** Report a failure the list itself does not own (a failed kill). */
  onError: (message: string | undefined) => void
}

/** One fetched output tail, tagged with the job it belongs to. */
interface LoadedOutput {
  jobId: string
  result: TasksOutputResult
}

/**
 * Render the「后台任务」block.
 *
 * Header-only rows on purpose (the host never ships a per-row output preview);
 * the expanded row fetches a bounded tail on demand and keeps polling it every
 * 2 s only while that job is still running.
 */
export function WorkbenchJobs(props: WorkbenchJobsProps): React.ReactNode {
  const { t, sessionId, active, jobs, truncated, now, refresh, onError } = props
  const [expandedJobId, setExpandedJobId] = useState<string | undefined>(undefined)
  const [output, setOutput] = useState<LoadedOutput | undefined>(undefined)
  const [outputError, setOutputError] = useState<string | undefined>(undefined)
  const [copiedId, setCopiedId] = useState<string | undefined>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)

  // A different session means a different job set: drop every per-session bit.
  useEffect(() => {
    setExpandedJobId(undefined)
    setOutput(undefined)
    setOutputError(undefined)
  }, [sessionId])

  // Transient notes and copy feedback auto-clear.
  useEffect(() => {
    if (notice === undefined) return
    const timer = setTimeout(() => {
      setNotice(current => (current === notice ? undefined : current))
    }, NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])
  useEffect(() => {
    if (copiedId === undefined) return
    const timer = setTimeout(() => {
      setCopiedId(current => (current === copiedId ? undefined : current))
    }, COPY_FEEDBACK_MS)
    return () => clearTimeout(timer)
  }, [copiedId])

  const expandedJob = useMemo(
    () => jobs.find(job => job.id === expandedJobId),
    [jobs, expandedJobId],
  )
  const expandedRunning = expandedJob?.status === 'running'

  // Output fetch: one read per expansion, then every 2 s while the job runs.
  useEffect(() => {
    if (!active || expandedJobId === undefined) return
    const jobId = expandedJobId
    let cancelled = false
    /** Monotonic request id: a slow reply must not overwrite a newer one. */
    let sequence = 0
    const load = async (): Promise<void> => {
      sequence += 1
      const mine = sequence
      try {
        const result = await readJobOutput(sessionId, jobId)
        if (cancelled || mine !== sequence) return
        setOutput({ jobId, result })
        setOutputError(undefined)
      } catch (caught) {
        if (cancelled || mine !== sequence) return
        setOutputError(workbenchMessageOf(caught))
      }
    }
    void load()
    if (!expandedRunning) return () => { cancelled = true }
    const timer = setInterval(() => { void load() }, WORKBENCH_OUTPUT_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [active, expandedJobId, expandedRunning, sessionId])

  /** Expand/collapse one job row (one row open at a time keeps the block small). */
  const toggleJob = useCallback((id: string): void => {
    setExpandedJobId(current => (current === id ? undefined : id))
    setOutput(undefined)
    setOutputError(undefined)
  }, [])

  /** Terminate one running job after an explicit browser confirmation. */
  const terminate = useCallback(async (job: JobInfo): Promise<void> => {
    // Themed, keyboard-trapped, focus-restoring dialog instead of the native
    // window.confirm: the native one ignores the plugin theme, escapes the
    // dialog layering the rest of this surface uses, and cannot mark an action
    // as destructive — which "stop a running job another agent started" is.
    const prompt = tOr(t, 'jobs.killConfirm', '终止后台任务「{title}」？').replace('{title}', jobTitle(job))
    const confirmed = await confirmDialog({
      title: tOr(t, 'jobs.kill', '终止任务'),
      text: prompt,
      danger: true,
      okText: tOr(t, 'jobs.kill', '终止任务'),
    })
    if (!confirmed) return
    try {
      const outcome = await killJob(sessionId, job.id)
      onError(undefined)
      // The host answers whether it really asked the job to stop: an already
      // settled job is a normal answer, not a termination.
      if (outcome === 'already-finished') setNotice(t('jobs.alreadyFinished'))
      // A manual refresh so a poll already in flight cannot swallow the update
      // and leave the row saying "running" for another tick.
      refresh()
    } catch (caught) {
      onError(`${t('jobs.killFailed')}${workbenchMessageOf(caught)}`)
    }
  }, [onError, refresh, sessionId, t])

  /** Copy a job id (the id is what a human pastes into follow-up prompts). */
  const copyId = useCallback(async (id: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(id)
      setCopiedId(id)
    } catch (caught) {
      onError(`${t('jobs.copyFailed')}${workbenchMessageOf(caught)}`)
    }
  }, [onError, t])

  /** Start/end wall clock of one job, for its row tooltip and its detail line. */
  const timeLine = (job: JobInfo): string => {
    const start = formatClock(job.startedAt)
    const end = formatClock(job.endedAt)
    if (start === '') return t('jobs.timeUnknown')
    return end === '' ? `${t('jobs.started')} ${start}` : `${t('jobs.started')} ${start} · ${t('jobs.ended')} ${end}`
  }

  return (
    <section className="lc-card rvs-wb-jobs" aria-label={t('jobs.title')}>
      <div className="lc-card-title">
        <span className="lc-card-title-text">{t('jobs.title')}</span>
        <span className="lc-card-sub">
          {jobs.length === 0 ? t('jobs.countNone') : t('jobs.count').replace('{n}', String(jobs.length))}
        </span>
      </div>

      {truncated && <div className="rvs-wb-note">{t('jobs.truncated')}</div>}
      {notice !== undefined && <div className="rvs-wb-note">{notice}</div>}

      {jobs.length === 0
        ? <div className="lc-empty">{t('jobs.empty')}</div>
        : (
          <div className="rvs-job-list">
            {jobs.map(job => {
              const expanded = job.id === expandedJobId
              const exit = exitLabel(job, t)
              const loaded = output !== undefined && output.jobId === job.id ? output : undefined
              return (
                <div className="rvs-job" key={job.id}>
                  <div className="rvs-job-row">
                    <button
                      type="button"
                      className="rvs-job-main"
                      aria-expanded={expanded}
                      onClick={() => toggleJob(job.id)}
                      title={`${job.id}\n${timeLine(job)}`}
                    >
                      <span className={`rvs-job-dot rvs-job-dot-${statusTone(job.status)}`} aria-hidden="true" />
                      <span className="rvs-job-arrow" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                      <span className="rvs-job-title">{jobTitle(job)}</span>
                      {job.kind !== '' && <span className="rvs-job-kind">{job.kind}</span>}
                      <span className="rvs-job-status">{jobStatusLabel(job, t)}</span>
                      <span className="rvs-job-meta">{jobDuration(job, now)}</span>
                      {exit !== undefined && (
                        <span className={`rvs-job-exit${exitIsFailure(job) ? ' rvs-job-bad' : ''}`}>{exit}</span>
                      )}
                    </button>
                    <span className="rvs-job-actions">
                      <button
                        type="button"
                        className="rvs-job-icon"
                        title={copiedId === job.id ? t('jobs.copied') : t('jobs.copyId')}
                        aria-label={copiedId === job.id ? t('jobs.copied') : t('jobs.copyId')}
                        onClick={() => { void copyId(job.id) }}
                      >
                        {copiedId === job.id ? '✓' : '⧉'}
                      </button>
                      {job.status === 'running' && (
                        <button
                          type="button"
                          className="rvs-job-icon rvs-job-danger"
                          title={t('jobs.kill')}
                          aria-label={t('jobs.kill')}
                          onClick={() => { void terminate(job) }}
                        >
                          ■
                        </button>
                      )}
                    </span>
                  </div>
                  {expanded && (
                    <div className="rvs-job-detail">
                      <div className="rvs-wb-note">{timeLine(job)}</div>
                      {outputError !== undefined
                        ? <div className="rvs-wb-error">{outputError}</div>
                        : loaded === undefined
                          ? <div className="rvs-wb-note">{t('jobs.readingOutput')}</div>
                          : (
                            <>
                              {loaded.result.truncated && <div className="rvs-wb-note">{t('jobs.outputTruncated')}</div>}
                              <pre className="rvs-job-output">
                                {loaded.result.text === '' ? t('jobs.noOutput') : loaded.result.text}
                              </pre>
                            </>
                          )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
    </section>
  )
}
