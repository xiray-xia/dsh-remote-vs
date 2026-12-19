/**
 * Download runner and its tiny observable store.
 *
 * The explorer/search menus start one download each; this module owns the
 * stat preflight, the file-vs-directory choice, the cancel handle and the
 * progress/status snapshot the dock renders. Kept outside React on purpose:
 * the dock is portaled to `<body>` and may unmount with its sidebar tab, while
 * a download already streaming must keep running to completion.
 */

import { api } from './api.ts'
import { saveRemoteDir, saveRemoteFile, saveRemoteMany, type DownloadOutcome } from './download.ts'

/** One download's lifecycle state. */
export type DownloadStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'handedOff'

/** One task as the dock renders it. */
export interface DownloadTask {
  id: string
  /** Basename of the remote path (or `selection-N` for a multi-selection). */
  name: string
  /** Resolved from the stat preflight; `hint.directory` until then. */
  directory: boolean
  /** Entries in a multi-selection archive; absent for a single path. */
  selection?: number
  status: DownloadStatus
  loaded: number
  /** Absent for a streamed archive (chunked, size unknown). */
  total?: number
  /** Failure text, or the note shown for the browser-default fallback. */
  error?: string
  /** `browserDefault` means no save dialog existed and the file went to Downloads. */
  via?: 'picker' | 'browserDefault'
  startedAt: number
  finishedAt?: number
}

/** Human byte size for the progress line. */
export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/**
 * One line of detail under a task's bar (pure: the dock only renders it).
 *
 * KNOWN size includes 0 — a zero-byte file has a size and it is 0. Treating
 * `total === 0` as "unknown" printed `0 B · size unknown` for every empty file.
 * An `undefined` total keeps both honest cases: a directory/selection archive
 * is chunked by design (indeterminate), while a plain file with no total means
 * a shell or proxy stripped `content-length` (DSH Desktop does that).
 */
export function downloadDetailText(task: DownloadTask, t: (key: string) => string): string {
  if (task.status === 'failed') return task.error ?? t('downloads.failed')
  if (task.status === 'cancelled') return t('downloads.cancelled')
  if (task.status === 'handedOff') return t('downloads.handedOffDetail')
  if (task.status === 'done') {
    return task.via === 'browserDefault' ? t('downloads.browserDefault') : t('downloads.done')
  }
  const loaded = formatByteCount(task.loaded)
  const archive = task.directory || task.selection !== undefined
  if (task.total !== undefined) return `${loaded} / ${formatByteCount(task.total)}`
  return `${loaded} · ${t(archive ? 'downloads.indeterminate' : 'downloads.sizeUnknown')}`
}

/**
 * Percent for the bar, or `undefined` while the size is unknown (archives).
 *
 * `total === 0` is COMPLETE, not unknown: every one of an empty file's zero
 * bytes has arrived, so the bar is full instead of a permanent flowing stripe.
 */
export function downloadPercent(task: DownloadTask): number | undefined {
  if (task.total === undefined) return undefined
  if (task.total === 0) return 100
  return Math.min(100, Math.round((task.loaded / task.total) * 100))
}

let tasks: readonly DownloadTask[] = []
const listeners = new Set<() => void>()
const controllers = new Map<string, AbortController>()
let sequence = 0

/**
 * Minimum gap between two PROGRESS notifications, in ms.
 *
 * The transfer callbacks fire once per fetched chunk (commonly 64 KiB), so a
 * fast download notified the dock — and re-rendered every row it draws —
 * hundreds of times per second, while the bar moves by less than a pixel.
 * Coalescing on a ~10 Hz cadence keeps the bar visibly live and the task table
 * synchronous: `tasks` is still patched on every chunk, only the "something
 * changed" signal is rate-limited. A terminal status NEVER waits for this timer
 * (see `notify`) — a finished task must appear finished at once.
 */
const PROGRESS_NOTIFY_MS = 100

/** The pending coalesced notification, if one is scheduled. */
let progressTimer: ReturnType<typeof setTimeout> | undefined

const emit = (): void => {
  for (const listener of [...listeners]) listener()
}

/** Immediate notification: drops any queued progress tick, so final states win. */
const notify = (): void => {
  if (progressTimer !== undefined) {
    clearTimeout(progressTimer)
    progressTimer = undefined
  }
  emit()
}

/** At most one queued notification per `PROGRESS_NOTIFY_MS` window. */
const notifyProgress = (): void => {
  if (progressTimer !== undefined) return
  progressTimer = setTimeout(() => {
    progressTimer = undefined
    emit()
  }, PROGRESS_NOTIFY_MS)
}

/**
 * Patch one task and notify.
 *
 * `coalesce` is for the per-chunk progress path only: it updates the snapshot
 * at once (readers/`waitTask` see it) but announces the change on the throttled
 * cadence. Every status transition stays on the immediate path.
 */
const patch = (id: string, next: Partial<DownloadTask>, coalesce = false): void => {
  tasks = tasks.map(task => (task.id === id ? { ...task, ...next } : task))
  if (coalesce) notifyProgress()
  else notify()
}

/** Store surface: `useSyncExternalStore(subscribe, getSnapshot, getSnapshot)`. */
export const downloadsStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  getSnapshot(): readonly DownloadTask[] {
    return tasks
  },
}

/** Progress sink handed to every starter. */
interface RunnerOptions {
  signal: AbortSignal
  onProgress: (progress: { loaded: number; total?: number }) => void
}

/**
 * Run one task body: progress patches, terminal status, cancel mapping.
 *
 * The task row is published by the caller before any await, so the dock shows
 * the row immediately and only the numbers move afterwards.
 */
const launch = (id: string, controller: AbortController, run: (options: RunnerOptions) => Promise<DownloadOutcome>): void => {
  void (async () => {
    try {
      const outcome = await run({
        signal: controller.signal,
        onProgress: (progress) => {
          if (controller.signal.aborted) return
          // The task table is patched on every chunk; only the dock's repaint is
          // coalesced (see PROGRESS_NOTIFY_MS) — a dropped chunk would make the
          // byte counter lag its own progress bar.
          patch(id, {
            loaded: progress.loaded,
            ...(progress.total === undefined ? {} : { total: progress.total }),
          }, true)
        },
      })
      if (outcome === 'handedOff') {
        // The browser owns this transfer now: no bytes have landed through the
        // runner and no failure can be observed here. Reporting it as "done"
        // was the defect — the row says the browser saves it, not that it saved.
        patch(id, { status: 'handedOff', finishedAt: Date.now(), via: 'browserDefault' })
        return
      }
      patch(id, {
        status: 'done',
        finishedAt: Date.now(),
        via: outcome === 'saved-browser' ? 'browserDefault' : 'picker',
      })
    } catch (error) {
      const aborted = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
      patch(id, {
        status: aborted ? 'cancelled' : 'failed',
        finishedAt: Date.now(),
        ...(aborted ? {} : { error: error instanceof Error ? error.message : String(error) }),
      })
    } finally {
      controllers.delete(id)
    }
  })()
}

/** Publish one running task and return its id plus cancel handle. */
const newTask = (task: Pick<DownloadTask, 'name' | 'directory'> & Partial<Pick<DownloadTask, 'selection'>>): { id: string; controller: AbortController } => {
  const id = `download-${++sequence}`
  const controller = new AbortController()
  controllers.set(id, controller)
  tasks = [...tasks, { ...task, id, status: 'running', loaded: 0, startedAt: Date.now() }]
  notify()
  return { id, controller }
}

/**
 * Start one download (file or directory) and return its task id.
 *
 * The stat preflight runs here — not in the menus — so a deleted/unreadable
 * remote path becomes a failed task with the Host's real message, and the
 * file-vs-directory decision comes from the Host rather than a possibly stale
 * tree row.
 */
export function startDownload(alias: string, path: string, hint: { name: string; directory: boolean }): string {
  const { id, controller } = newTask({ name: hint.name, directory: hint.directory })
  launch(id, controller, async (options) => {
    // D4-N1: `api.fileOp.stat` takes no signal, so a cancel landing during the
    // preflight can only be honoured at the boundaries around it — check before
    // stat (no needless round trip) and again after it returns, before any
    // save picker is allowed to open.
    const throwIfAborted = (): void => {
      if (!options.signal.aborted) return
      const error = new Error('download cancelled')
      error.name = 'AbortError'
      throw error
    }
    throwIfAborted()
    const entry = await api.fileOp.stat(alias, path)
    throwIfAborted()
    // Seed the size from the stat, not from the HTTP response alone: the route
    // sends `content-length`, but a shell or proxy in front of the page may
    // strip it (DSH Desktop's forwarder deletes it), and then a plain file
    // download would fall back to the archive wording ("packaging…").
    patch(id, entry.isDir ? { directory: true } : { directory: false, total: entry.size })
    return entry.isDir ? await saveRemoteDir(alias, path, options) : await saveRemoteFile(alias, path, options)
  })
  return id
}

/**
 * Start one multi-selection download.
 *
 * The Host archives every selected entry into a single `.tar.gz`, so the user
 * picks one destination instead of answering N save dialogs; mixed files and
 * directories are fine (tar recurses). Entry validation happens Host-side
 * before the archive starts, so no client preflight round trip is needed.
 */
export function startSelectionDownload(alias: string, paths: readonly string[]): string {
  const { id, controller } = newTask({ name: `selection-${paths.length}`, directory: true, selection: paths.length })
  launch(id, controller, options => saveRemoteMany(alias, paths, options))
  return id
}

/** Cancel one running download (the panel's stop button). */
export function cancelDownload(id: string): void {
  controllers.get(id)?.abort()
}

/** Drop one task from the dock (finished tasks only in practice). */
export function dismissDownload(id: string): void {
  controllers.get(id)?.abort()
  controllers.delete(id)
  tasks = tasks.filter(task => task.id !== id)
  notify()
}
