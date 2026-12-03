import type { JobInfo } from '../../protocol.ts';
/** Translate function handed to the block. */
type TFn = (key: string) => string;
export interface WorkbenchJobsProps {
    t: TFn;
    sessionId: string | undefined;
    /** True while the page is on screen — pauses the output stream. */
    active: boolean;
    jobs: readonly JobInfo[];
    /** True when the host capped the list. */
    truncated: boolean;
    /** A monotonic clock for the elapsed-time cells. */
    now: number;
    /** Re-read the list now (after a kill). */
    refresh: () => void;
    /** Report a failure the list itself does not own (a failed kill). */
    onError: (message: string | undefined) => void;
}
/**
 * Render the「后台任务」block.
 *
 * Header-only rows on purpose (the host never ships a per-row output preview);
 * the expanded row fetches a bounded tail on demand and keeps polling it every
 * 2 s only while that job is still running.
 */
export declare function WorkbenchJobs(props: WorkbenchJobsProps): React.ReactNode;
export {};
