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
import type { JobInfo } from '../../protocol.ts';
/** Local wall-clock time for a row tooltip (`12:34:56`). */
export declare function formatClock(at: number | undefined): string;
/** Human duration using the page's own units (`12s` / `3m 5s` / `1h 20m`). */
export declare function formatDuration(ms: number | undefined): string;
/** Elapsed time of a background job (running jobs grow with the clock tick). */
export declare function jobDuration(job: JobInfo, now: number): string;
/** Title used for a job row (a producer may omit the label). */
export declare function jobTitle(job: JobInfo): string;
/** Status dot tone (CSS: `.rvs-job-dot-<tone>`). */
export type StatusTone = 'running' | 'done' | 'failed' | 'killed' | 'unknown';
/** Which colour a status maps to. */
export declare function statusTone(status: JobInfo['status']): StatusTone;
/** Localized job status text. */
export declare function jobStatusLabel(job: JobInfo, t: (key: string) => string): string;
/** Exit-code text for a row, or undefined when the host recorded none. */
export declare function exitLabel(job: JobInfo, t: (key: string) => string): string | undefined;
/** True when an exit code should be painted as a failure (non-zero). */
export declare function exitIsFailure(job: JobInfo): boolean;
