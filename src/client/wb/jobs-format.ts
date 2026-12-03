/**
 * Pure formatting helpers for the「后台任务」block.
 *
 * Kept out of the view so the render code stays about layout: every
 * user-visible string goes through the dictionary, and every status/threshold
 * decision lives here in one place.
 *
 * Ported from the same author's MIT task-manager view (the `dsh`
 * local-sidebar plugin),
 * with two changes: the labels come from `t()` instead of hardcoded Chinese
 * (this plugin is bilingual), and the dot-tone class is a boolean-free union so
 * the stylesheet has one place to hang colours on.
 */
import type { JobInfo } from '../../protocol.ts'

/** Short, readable form of a job id (`bash-1a2b3c4d` -> `bash-1a2b3c…`). */
function shortId(id: string): string {
  if (id.length <= 14) return id
  return `${id.slice(0, 14)}…`
}

/** Local wall-clock time for a row tooltip (`12:34:56`). */
export function formatClock(at: number | undefined): string {
  if (at === undefined || !Number.isFinite(at)) return ''
  try {
    return new Date(at).toLocaleTimeString()
  } catch {
    return ''
  }
}

/** Human duration using the page's own units (`12s` / `3m 5s` / `1h 20m`). */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—'
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return restMinutes === 0 ? `${hours}h` : `${hours}h ${restMinutes}m`
}

/** Elapsed time of a background job (running jobs grow with the clock tick). */
export function jobDuration(job: JobInfo, now: number): string {
  if (job.startedAt === undefined) return '—'
  const end = job.endedAt ?? (job.status === 'running' ? now : undefined)
  // A settled job without a recorded end time has no honest duration.
  if (end === undefined) return '—'
  return formatDuration(end - job.startedAt)
}

/** Title used for a job row (a producer may omit the label). */
export function jobTitle(job: JobInfo): string {
  return job.title !== '' ? job.title : shortId(job.id)
}

/** Status dot tone (CSS: `.rvs-job-dot-<tone>`). */
export type StatusTone = 'running' | 'done' | 'failed' | 'killed' | 'unknown'

/** Which colour a status maps to. */
export function statusTone(status: JobInfo['status']): StatusTone {
  if (status === 'running') return 'running'
  if (status === 'done') return 'done'
  if (status === 'failed') return 'failed'
  if (status === 'killed') return 'killed'
  return 'unknown'
}

/** Localized job status text. */
export function jobStatusLabel(job: JobInfo, t: (key: string) => string): string {
  switch (job.status) {
    case 'running': return t('jobs.status.running')
    case 'done': return t('jobs.status.done')
    case 'failed': return t('jobs.status.failed')
    case 'killed': return t('jobs.status.killed')
    default: return t('jobs.status.unknown')
  }
}

/** Exit-code text for a row, or undefined when the host recorded none. */
export function exitLabel(job: JobInfo, t: (key: string) => string): string | undefined {
  if (job.exitCode === undefined || job.exitCode === null) return undefined
  return t('jobs.exitCode').replace('{n}', String(job.exitCode))
}

/** True when an exit code should be painted as a failure (non-zero). */
export function exitIsFailure(job: JobInfo): boolean {
  return typeof job.exitCode === 'number' && job.exitCode !== 0
}
