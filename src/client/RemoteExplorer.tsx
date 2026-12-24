/**
 * Remote file explorer, VS Code style: per-type icons, git status letters and
 * name tinting, ignored-path greying, right-click file operations, multi
 * select, drag & drop and inline create / rename.
 *
 * The tree stays lazy — one SFTP listing per expanded directory — so git
 * precedence (directory roll-up, ignored inheritance) is computed from the
 * status path set instead of from materialized children; see `scm/status-map`.
 * The `@文件` insertion and the row hover affordance are kept from the
 * previous explorer, and `insertRemoteReference` still writes into the
 * on-screen session's composer draft.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import {
  assertRemovablePath,
  batchRemoveScript,
  copyIntoCommand,
  joinAbs,
  moveToCommand,
  parseDeleteMarker,
  splitBatchRemovePaths,
} from '../fs-ops.ts'
import { MAX_SELECTION_DOWNLOAD, type RemoteFileEntry } from '../protocol.ts'
import { api, noteRemoteWrite, uploadFile } from './api.ts'
import { downloadsStore, startDownload, startSelectionDownload, type DownloadStatus } from './downloads.ts'
import { useConnectionStatus, isConnectionFailure, pruneConnections } from './connection.ts'
import { createDragExpander, type DragExpander } from './drag-expand.ts'
import { insertRemoteReference } from './composer.ts'
import { ListingRequests } from './listing-requests.ts'
import { refreshGit, repoRelative, sessionMatchesBinding, useExplorer } from './store.tsx'
import { revealPlan } from './explorer-reveal.ts'
import { formatBytes } from './metrics-model.ts'
import { planUpload, withDroppedDirs, type DroppedFile } from './upload-plan.ts'
import { collectDroppedFiles, type EntryLike } from './upload-source.ts'
import { useRemoteChatTarget } from './use-remote-chat-target.ts'
import {
  IconButton,
  IconClock,
  IconChevronDown,
  IconChevronRight,
  IconNewFolder,
  IconPlus,
  IconRefresh,
  IconUpload,
  ContextMenu,
  ExplorerFileIcon,
  ExplorerFolderIcon,
  baseName,
  choiceDialog,
  confirmDialog,
  copyText,
  fullTime,
  gitLetter,
  gitStatusClass,
  isPreviewOnlyFile,
  MiniSpinner,
  relTime,
  toast,
  useContextMenu,
  type MenuEntry,
} from './vsc/kit.tsx'
import { hasArchiveMagic, isNonTextFile, isUtf16Bom, needsContentProbe } from './vsc/preview-model.ts'
import { RemoteTransferDialog, type TransferTarget } from './RemoteTransferDialog.tsx'

interface Clipboard {
  paths: string[]
  mode: 'copy' | 'cut'
}

interface CreateState {
  dir: string
  kind: 'file' | 'folder'
}

/**
 * How long one conflict probe may take before it is treated as "no conflict".
 *
 * The probe runs before any byte is sent, so an unbounded wait there is
 * indistinguishable from a drop that did nothing. A skipped probe costs one 409
 * round trip at most, which the host answers anyway.
 */
const PROBE_DEADLINE_MS = 8_000

/**
 * Deadline for one streamed delete batch.
 *
 * The batch replaces the per-entry SFTP route precisely because a tree removal
 * is slow (every child is walked server-side) and that route caps each request
 * at 60 s. The batch therefore gets its own minutes-scale deadline; the markers
 * still report per-path progress and the script always exits 0.
 */
const DELETE_BATCH_TIMEOUT_MS = 300_000

/** Resolve `promise` or `undefined` after `ms` (never rejects). */
function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    const timer = setTimeout(() => {
      dropLog('deadline', { label, ms })
      resolve(undefined)
    }, ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(undefined)
      },
    )
  })
}

/** Whether a rejection is the stream abort (the user pressed ✕), not a failure. */
function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

function dirKey(alias: string, dir: string): string {
  return `${alias}:${dir}`
}

/**
 * Whether a "show this folder" request still needs to be processed.
 *
 * The store keeps the request object after it has been handled, and this effect
 * re-runs whenever `root`/`loadDir` change (workspace switch, offline flip). No
 * consumed marker meant switching back to a workspace replayed the OLD reveal:
 * it re-expanded the ancestor chain and scrolled away from wherever the user was.
 */
export function shouldConsumeReveal(lastId: number, id: number): boolean {
  return lastId !== id
}

/**
 * Whether a remote WRITE may start.
 *
 * Uploads hold one `AbortController` slot and a batch can run for minutes; a
 * second upload used to overwrite that slot (the first became uncancellable and
 * the two progress bars overwrote each other), and paste/delete could interleave
 * with the transfer. Serializing writes through one flag is the smallest fix;
 * read-only browsing stays allowed.
 */
export function writeAllowed(transferActive: boolean): boolean {
  return !transferActive
}

/**
 * Whether the write ENTRIES (new file/folder, upload, paste, delete) are
 * disabled right now.
 *
 * @param transferActive - is a write batch currently holding the slot?
 *
 * This is a named function, not an inline expression, because the expression it
 * replaces was a double negative that inverted itself:
 * `!writeAllowed(upload === undefined)` passes `true` ("busy") exactly when
 * nothing is uploading, so the whole write menu was greyed out while idle and
 * came alive during an upload — while the toolbar's own buttons, which test
 * `upload !== undefined` directly, disagreed with it on the same screen. Two
 * surfaces, one state, opposite answers.
 */
export function writeEntriesDisabled(transferActive: boolean): boolean {
  return !writeAllowed(transferActive)
}

/**
 * Whether ANY stage that owns the single write slot is running.
 *
 * `transferRef` is true during every one of these stages, but it is a ref —
 * it cannot drive a render. The progress states can, and each stage sets one
 * for its whole run (compressPhase covers both compress and extract), so the
 * UI derives busy from them. Deriving from `upload` alone read a running
 * delete/transfer/compress as idle: the write entries stayed clickable, and
 * a file picked in that window was then silently dropped by the picker.
 * `busy` is the component's own flag for the stages that hold the slot without
 * a progress object (create / rename / paste / drop, N6).
 */
export function anyWriteBusy(state: {
  upload: unknown
  deleteProgress: unknown
  transferProgress: unknown
  compressPhase: unknown
  /** The component's own slot flag: create/rename/paste/drop hold the same role. */
  busy?: boolean
}): boolean {
  return state.upload !== undefined
    || state.deleteProgress !== undefined
    || state.transferProgress !== undefined
    || state.compressPhase !== undefined
    || state.busy === true
}

/** True when `path` is `prefix` itself or a descendant of it. */
export function pathUnder(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`)
}

/**
 * Whether a file name is an archive the "Extract here" entry applies to.
 *
 * The client keeps its own copy of this suffix test on purpose: the authoritative
 * one lives in `compress.ts` (host side, `node:path` in scope) and must not be
 * imported into the bundle just to decide whether a menu item shows. Both are
 * asserted by `check-compress`, so they cannot drift apart unnoticed.
 */
export function looksExtractable(name: string): boolean {
  return /\.(?:tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i.test(name)
}

/**
 * What a SUCCESSFUL destination stat tells the "Extract here" flow to do.
 *
 * `lstat` reports a symlink with `isDir: false`, so the old `entry.isDir`-only
 * test treated a same-named link as "nothing to confirm" and let `tar -C`
 * write through it. A link is its own refusal; a real directory keeps the
 * existing confirmation; any other type is refused as well.
 */
export type ExtractDestinationVerdict = 'confirm' | 'refuse-symlink' | 'refuse-other'

export function extractDestinationVerdict(entry: { isDir: boolean; isSymlink: boolean }): ExtractDestinationVerdict {
  if (entry.isSymlink) return 'refuse-symlink'
  if (entry.isDir) return 'confirm'
  return 'refuse-other'
}

/**
 * Whether a failed destination `stat` proves the target is ABSENT.
 *
 * `api.fileOp.stat` rejects both for a path that does not exist and for a
 * timeout, a dead link or a permission failure. Only the host's definitive
 * "no such file" answer may be read as "not there yet"; anything else aborts
 * the extraction rather than skipping the type check and the confirmation.
 */
export function isMissingExtractDestination(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /no such file/i.test(message)
}

/**
 * A directory as the drop hint should name it: relative to the workspace root.
 *
 * The hint used to print only the last path segment, so `/home/me/proj/src` and
 * `/home/me/other/src` looked identical — and the whole complaint here is that a
 * drop into a SUBDIRECTORY must be visibly distinguished from one into the root.
 * The root itself keeps its own name; anything outside it falls back to the full
 * path rather than inventing a `..` chain.
 */
export function relativeToRoot(root: string, path: string): string {
  if (path === root) return root.split('/').slice(-1)[0] || path
  if (root !== '' && path.startsWith(`${root}/`)) return path.slice(root.length + 1)
  return path.split('/').slice(-1)[0] || path
}

/**
 * Drop-hint label for one landing directory: relative to its OWNING root,
 * prefixed with that root's name for non-primary roots — the primary-only
 * spelling collapsed every other root's targets to a bare last segment,
 * which read as "uploads only land at the root".
 */
export function dropHintLabel(
  roots: readonly { id: string; path: string }[],
  primaryRoot: string,
  path: string,
): string {
  for (const root of roots) {
    const base = root.path.replace(/\/+$/, '')
    if (base === '' && path === '/') return '/'
    if (path === base) {
      return roots.length > 1 && root.id !== 'main' ? base.split('/').pop() ?? base : relativeToRoot(primaryRoot, path)
    }
    if (path.startsWith(`${base}/`)) {
      const rel = path.slice(base.length + 1)
      return roots.length > 1 && root.id !== 'main' ? `${base.split('/').pop() ?? base}/${rel}` : rel
    }
  }
  return relativeToRoot(primaryRoot, path)
}

/**
 * Where a copy/cut/move of `sourcePath` into `intoDir` lands.
 *
 * `fs-ops`' commands copy/move the entry KEEPING its basename, so the new path
 * is `intoDir/<basename>`; the explorer needs it to re-key its path indexes.
 */
export function destinationOfMove(intoDir: string, sourcePath: string): string {
  const trimmed = sourcePath.replace(/\/+$/, '')
  const base = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  return `${intoDir.replace(/\/+$/, '')}/${base}`
}

/** One planned copy/move: absolute source and destination. */
export interface DropPlanItem {
  source: string
  dest: string
}

/**
 * Apply a keep-first/keep-last verdict to same-destination collisions:
 * exactly one source per destination survives (the first or the last
 * claimant in batch order); every other colliding source is dropped
 * and counted, so execution can never overwrite its own batch.
 */
export function applyBatchWinner(
  toRun: readonly DropPlanItem[],
  batchConflicts: readonly DropPlanItem[],
  keep: 'first' | 'last',
): { toRun: DropPlanItem[]; dropped: number } {
  if (keep === 'first') return { toRun: [...toRun], dropped: batchConflicts.length }
  const winnersByDest = new Map<string, DropPlanItem>()
  for (const item of batchConflicts) winnersByDest.set(item.dest, item)
  const winners = batchConflicts.filter(item => winnersByDest.get(item.dest) === item)
  const winDests = new Set(winners.map(item => item.dest))
  const removed = toRun.filter(item => winDests.has(item.dest))
  return {
    toRun: [...toRun.filter(item => !winDests.has(item.dest)), ...winners],
    dropped: removed.length + (batchConflicts.length - winners.length),
  }
}

/**
 * Classify a drop/paste batch before anything executes: clean targets run,
 * same-name targets need an overwrite decision, source==dest skips quietly
 * (same-folder copy/cut), and drops into a source's own subtree refuse.
 * `existingNames` is the set of names already present in `intoDir`.
 * Same-destination collisions inside the batch are reported separately
 * (`batchConflicts`): nothing exists there yet, so no overwrite question
 * applies to them — {@link applyBatchWinner} resolves who survives.
 */
/**
 * Directories to re-list after a drop/paste: the destination plus the
 * PARENT of every source that actually moved. Computing this from the
 * moved list matters — after movePathIndex re-keys the selection to the
 * new paths, any selection-derived dir (baseDirFor) resolves to the
 * destination, leaving ghost rows in the source directory forever.
 */
export function dirsToRefreshAfterDrop(
  intoDir: string,
  moved: readonly { from: string }[],
): string[] {
  const into = intoDir.replace(/\/+$/, '') || '/'
  const dirs = [into]
  const seen = new Set(dirs)
  for (const item of moved) {
    const parent = item.from.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/'
    if (!seen.has(parent)) {
      seen.add(parent)
      dirs.push(parent)
    }
  }
  return dirs
}

export function classifyDropTargets(
  sources: readonly string[],
  intoDir: string,
  existingNames: ReadonlySet<string>,
): { ready: DropPlanItem[]; conflicts: DropPlanItem[]; batchConflicts: DropPlanItem[]; selfSkipped: string[]; intoSelf: string[] } {
  const into = intoDir.replace(/\/+$/, '') || '/'
  const ready: DropPlanItem[] = []
  const conflicts: DropPlanItem[] = []
  const batchConflicts: DropPlanItem[] = []
  const selfSkipped: string[] = []
  const intoSelf: string[] = []
  const claimedDests = new Set<string>()
  for (const source of sources) {
    const src = source.replace(/\/+$/, '') || '/'
    if (src === into || into.startsWith(src === '/' ? '/' : `${src}/`)) {
      intoSelf.push(src)
      continue
    }
    const dest = destinationOfMove(into, src)
    if (dest === src) {
      selfSkipped.push(src)
      continue
    }
    const name = dest.slice(dest.lastIndexOf('/') + 1)
    // A dest claimed by an earlier source in this same batch is its OWN
    // class, not an on-disk conflict: nothing exists there yet, and any
    // continuation drops one of the colliding sources — the caller asks
    // which wins instead of presenting a false "already exists" overwrite.
    if (claimedDests.has(dest)) batchConflicts.push({ source: src, dest })
    else if (existingNames.has(name)) conflicts.push({ source: src, dest })
    else ready.push({ source: src, dest })
    claimedDests.add(dest)
  }
  return { ready, conflicts, batchConflicts, selfSkipped, intoSelf }
}

/**
 * Drop every path that is (or lives under) a removed path from a path-keyed set.
 *
 * `expanded` / `selected` / `anchor` are absolute-path indexes. Renaming re-keys
 * them (see `rekeyPaths`), but deleting or moving a subtree used to leave the
 * old paths behind: the root refresh effect then re-listed directories that no
 * longer exist on every revision bump (one failed SFTP request and one error
 * toast each), and `trimListings` protected those dead keys from eviction.
 */
export function withoutPaths(set: Set<string>, removed: readonly string[]): Set<string> {
  if (removed.length === 0) return set
  const next = new Set<string>()
  let changed = false
  for (const path of set) {
    if (removed.some(root => pathUnder(path, root))) {
      changed = true
      continue
    }
    next.add(path)
  }
  return changed ? next : set
}

/** Re-key a path-keyed set after a rename/move of `from` to `to`. */
export function rekeyPaths(set: Set<string>, from: string, to: string): Set<string> {
  const next = new Set<string>()
  let changed = false
  for (const path of set) {
    if (pathUnder(path, from)) {
      next.add(`${to}${path.slice(from.length)}`)
      changed = true
    } else {
      next.add(path)
    }
  }
  return changed ? next : set
}

/**
 * Drop cached listings for removed paths.
 *
 * Same reason as `withoutPaths`, for the listing cache: a dead key would keep a
 * whole directory's rows in memory forever (plus a requested-but-failing list
 * on every refresh), while `trimListings` still counts it against the 50-entry
 * budget of LIVE directories.
 */
export function withoutListingPaths(
  listings: Record<string, RemoteFileEntry[]>,
  alias: string,
  removed: readonly string[],
): Record<string, RemoteFileEntry[]> {
  if (removed.length === 0) return listings
  const prefix = dirKey(alias, '')
  const next: Record<string, RemoteFileEntry[]> = {}
  let changed = false
  for (const [key, rows] of Object.entries(listings)) {
    const path = key.startsWith(prefix) ? key.slice(prefix.length) : key
    if (removed.some(root => pathUnder(path, root))) {
      changed = true
      continue
    }
    next[key] = rows
  }
  return changed ? next : listings
}

/** Re-key cached listings after a rename/move (memo keys are `alias:path`). */
export function rekeyListings(
  listings: Record<string, RemoteFileEntry[]>,
  alias: string,
  from: string,
  to: string,
): Record<string, RemoteFileEntry[]> {
  const prefix = dirKey(alias, '')
  const next: Record<string, RemoteFileEntry[]> = {}
  let changed = false
  for (const [key, rows] of Object.entries(listings)) {
    if (!key.startsWith(prefix)) {
      next[key] = rows
      continue
    }
    const path = key.slice(prefix.length)
    if (pathUnder(path, from)) {
      next[dirKey(alias, `${to}${path.slice(from.length)}`)] = rows
      changed = true
    } else {
      next[key] = rows
    }
  }
  return changed ? next : listings
}

/**
 * Console trace for the drag & drop path.
 *
 * A drop that the page accepts but this pane never sees leaves NO other trace:
 * no bar, no error, no failed request. That makes "拖拽上传不生效" impossible to
 * diagnose from a screenshot, so every hop logs one prefixed line (visible in
 * DevTools, ignorable otherwise).
 */
/** Viewport point of a drag event, when the browser reported one. */
function pointerOf(event: Event): { x: number; y: number } | undefined {
  if (!('clientX' in event)) return undefined
  const { clientX, clientY } = event as DragEvent
  if (typeof clientX !== 'number' || typeof clientY !== 'number') return undefined
  // A synthetic event without coordinates (0,0) would otherwise claim the
  // top-left corner of the pane.
  if (clientX === 0 && clientY === 0) return undefined
  return { x: clientX, y: clientY }
}

/** Opt-in like DirectoryFlow's traceFlow: silent unless the debug switch is on. */
function dropLog(step: string, data: unknown): void {
  try {
    if (typeof localStorage === 'undefined' || localStorage.getItem('dsh-remote-vs.debug') !== '1') return
  } catch {
    return
  }
  console.info('[dsh-remote-vs] drop', step, data)
}

/** Bytes as a short human string ("1.4 MB", "820 KB"). */
function shortSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/**
 * The cross-host transfer bar: destination, file progress, percent, bytes, rate.
 *
 * The RATE is the point of this line. A remote→remote copy is bounded by the
 * SLOWER of two links (and by a different box's disk), so "is it moving and how
 * fast" is the only question the user has — a counter that only advances per
 * file looks identical to a hang on one big file.
 *
 * Everything is shown behind a null-guard: the first frame (right after the
 * walk) has a total but no rate, and a zero total must not print `NaN%`.
 */
function formatTransferLabel(
  t: (key: string) => string,
  progress: { host: string; files: number; total: number; bytes: number; bytesPlanned: number; rate: number },
): string {
  const head = t('transfer.running').replace('{host}', progress.host)
  const counter = progress.total > 0 ? ` ${progress.files}/${progress.total}` : ` ${progress.files}`
  if (progress.bytesPlanned > 0) {
    const percent = Math.min(100, Math.floor((progress.bytes / progress.bytesPlanned) * 100))
    const rate = progress.rate > 0 ? ` · ${shortSize(progress.rate)}/s` : ''
    return `${head}${counter} · ${percent}% · ${shortSize(progress.bytes)}/${shortSize(progress.bytesPlanned)}${rate}`
  }
  // The walk has not finished, so there is no denominator yet: say what is known
  // rather than printing a 0% bar that never moves.
  const rate = progress.rate > 0 ? ` · ${shortSize(progress.rate)}/s` : ''
  return `${head}${counter} · ${shortSize(progress.bytes)}${rate}`
}

/**
 * The upload bar text: file counter, percent and transferred bytes.
 *
 * The percentage is the point — this host moves single-digit MB/s, so a batch of
 * large logs is a minutes-long transfer, and a counter that only advances per
 * file looks exactly like a hung explorer (2026-10-20 user report: "一直上传
 * 中，也不能取消" — the bar was also still up during the 60 s git refresh).
 */
function formatUploadLabel(
  t: (key: string) => string,
  upload: { phase: 'preparing' | 'waiting' | 'uploading'; done: number; total: number; name: string; loaded: number; size: number },
): string {
  // Each phase names itself: "读取拖放内容" while a folder tree is walked,
  // "等待确认覆盖 N" while the conflict modal is up, then the transfer. A bar that
  // keeps claiming the first phase is what made a working drop look dead —
  // the conflict modal can sit unanswered forever (2026-10-20).
  if (upload.phase === 'preparing') return t('files.uploadPreparing')
  if (upload.phase === 'waiting') return `${t('files.uploadWaiting')} ${upload.name}`
  const counter = `${upload.done + 1}/${upload.total}`
  if (upload.size <= 0) return `${t('files.uploading')} ${counter} · ${upload.name}`
  const percent = Math.min(100, Math.floor((upload.loaded / upload.size) * 100))
  return `${t('files.uploading')} ${counter} · ${percent}% · ${shortSize(upload.loaded)}/${shortSize(upload.size)} · ${upload.name}`
}

/**
 * The delete bar text: how many of the selection are settled, and which path is
 * on the wire right now.
 *
 * A `rm -rf` batch can run for minutes; without the counter and the path the
 * pane is indistinguishable from a hung one, which is the same 2026-10-20
 * complaint the upload bar was built for.
 */
function formatDeleteLabel(
  t: (key: string) => string,
  progress: { done: number; total: number; name: string },
): string {
  return t('files.deleting')
    .replace('{done}', String(progress.done))
    .replace('{total}', String(progress.total))
    .replace('{name}', progress.name)
}

/**
 * Feed one streamed stdout chunk through a line buffer and hand out every
 * COMPLETE marker line.
 *
 * The stream splits wherever the transport felt like it: a marker can arrive as
 * `RV_DEL_`, then `OK 3\n` in the next chunk. Only complete lines are parsed,
 * and the unfinished tail is returned so the next chunk can continue it; the
 * caller flushes it with a final `'\n'` when the command ends.
 *
 * Exported because it is the one place where a cross-chunk parse bug would
 * silently mis-count deletions; the local probe drives it directly.
 */
export function drainDeleteMarkers(
  buffer: string,
  text: string,
  onMarker: (marker: { kind: 'item' | 'ok' | 'fail'; index: number }) => void,
): string {
  let pending = buffer + text
  for (;;) {
    const newline = pending.indexOf('\n')
    if (newline < 0) break
    const line = pending.slice(0, newline)
    pending = pending.slice(newline + 1)
    const marker = parseDeleteMarker(line)
    if (marker !== undefined) onMarker(marker)
  }
  return pending
}

/** How many directory listings stay cached; each one is a whole directory. */
const LISTING_CACHE_KEEP = 50

/**
 * How many EXPANDED directories whose rows are currently NOT drawn may keep
 * their listing cached.
 *
 * `trimListings` exempts every open directory, because an evicted open
 * directory has no rows to draw from and nothing would ever ask for it again.
 * That exemption was unbounded: collapsing an ancestor leaves its descendants
 * in `expanded` (so re-opening it restores their expansion), and a long
 * browsing session in a deep tree therefore kept every directory it ever
 * opened — each one up to the host's 20000-entry listing cap. The bound below
 * keeps the RECENT remembered expansions and forgets the oldest ones, which
 * costs one click (the folder comes back collapsed and re-lists) instead of
 * holding unbounded memory. Directories whose rows are ON SCREEN are never
 * touched.
 */
const HIDDEN_EXPANDED_KEEP = 20

/**
 * Hover intent before a directory's listing is prefetched: long enough that
 * sweeping the pointer across the tree does not fire a request per row, short
 * enough that arriving at a folder and clicking it finds the listing warm.
 */
const PREFETCH_HOVER_MS = 150

/**
 * Height of one painted tree row, in px.
 *
 * Fixed rather than measured: the window below turns the scroll offset into a
 * row index with arithmetic (`offset / height`) and the two spacers stand in
 * for every row outside the slice, so one row that renders taller than this
 * makes the whole slice drift from the scrollbar. The stylesheet box alone is
 * not stable: `.rvs-node` is 18 px line box + 4 + 4 px padding = 26 px, and 30 px
 * while the hover actions (a 22 px button) are on screen, while the inline
 * create row with its input is already 28 px. `TREE_ROW_BOX` therefore pins
 * every row root to this height inline instead of touching the shared CSS.
 */
const TREE_ROW_HEIGHT = 28

/** Rows painted above and below the viewport, so a wheel step is already ready. */
const TREE_OVERSCAN = 8

/**
 * Rows painted when the scroller has no measurable viewport (jsdom, or a panel
 * parked behind `display:none`): there is no offset to slice against, and a
 * tree that renders NOTHING is indistinguishable from an empty one — the gates
 * that query tree rows would fail on a page that merely has not been laid out.
 * A visible browser always reports a positive `clientHeight` and never takes
 * this branch.
 */
const TREE_WINDOW_FALLBACK = 40

/** Trees at most this many rows are painted whole by the no-viewport fallback. */
const TREE_WINDOW_FALLBACK_ALL = 100

/**
 * Inline box for every row root (entry, create and loading/offline rows).
 *
 * The 2 px vertical padding replaces the stylesheet's 4 px so the 22 px hover
 * button still fits inside the pinned height; horizontal padding stays in CSS
 * and `paddingLeft` is added per row (indentation).
 */
const TREE_ROW_BOX = {
  height: TREE_ROW_HEIGHT,
  boxSizing: 'border-box',
  paddingTop: 2,
  paddingBottom: 2,
} as const

/**
 * The ONE collator every directory listing sorts with.
 *
 * A directory is sorted whole on each listings change, so a 20 000-entry folder
 * costs ~261 000 pairwise comparisons (measured on a shuffled fixture: 20 000 ×
 * log2(20 000) ≈ 280 000 is the bound), and `String.prototype.localeCompare`
 * resolves a collator on every single call. Reusing one `Intl.Collator` turns
 * that into a plain method call.
 *
 * The options are `localeCompare()`'s defaults — `undefined` locale is the same
 * browser default, `sensitivity: 'variant'` is the default (case and accent
 * significant) — so the resulting ORDER is unchanged, which is the point of this
 * NIT. `numeric: true` is deliberately NOT set: it would move `file10` after
 * `file9` (and `v10` after `v2`) — a visible reorder of a tree users already
 * know, not a performance fix.
 */
const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: false, sensitivity: 'variant' })

/** The explorer's trailing size/time columns, shown unless the user hid them. */
const EXPLORER_META_KEY = 'dsh-remote-vs.explorerMeta'

/** The explorer's sort mode (see {@link ExplorerSortMode}); `server` until picked. */
const EXPLORER_SORT_KEY = 'dsh-remote-vs.explorerSort'

/** Row orderings the header cycles through; `server` is the untouched default. */
export type ExplorerSortMode = 'server' | 'name-asc' | 'name-desc' | 'mtime-desc' | 'mtime-asc' | 'size-desc' | 'size-asc'

const EXPLORER_SORT_MODES: readonly ExplorerSortMode[] = [
  'server', 'name-asc', 'name-desc', 'mtime-desc', 'mtime-asc', 'size-desc', 'size-asc',
]

/** Short chip text per sort mode; the full name rides in the button's title. */
const EXPLORER_SORT_SHORT: Record<ExplorerSortMode, string> = {
  server: 'srv',
  'name-asc': 'A↑',
  'name-desc': 'A↓',
  'mtime-desc': 'T↓',
  'mtime-asc': 'T↑',
  'size-desc': 'B↓',
  'size-asc': 'B↑',
}

/** i18n key naming each sort mode (the header title shows the current one). */
const EXPLORER_SORT_TITLE_KEY: Record<ExplorerSortMode, string> = {
  server: 'files.sortServer',
  'name-asc': 'files.sortNameAsc',
  'name-desc': 'files.sortNameDesc',
  'mtime-desc': 'files.sortMtimeDesc',
  'mtime-asc': 'files.sortMtimeAsc',
  'size-desc': 'files.sortSizeDesc',
  'size-asc': 'files.sortSizeAsc',
}

/** Meta columns are ON by default: only an explicit '0' hides them. */
function readExplorerMeta(): boolean {
  try {
    return localStorage.getItem(EXPLORER_META_KEY) !== '0'
  } catch {
    return true
  }
}

function writeExplorerMeta(value: boolean): void {
  try {
    localStorage.setItem(EXPLORER_META_KEY, value ? '1' : '0')
  } catch {
    // Ignore: a blocked localStorage must not break the explorer.
  }
}

/** Any stored value that is not a known mode (or a blocked store) reads as `server`. */
function readExplorerSort(): ExplorerSortMode {
  try {
    const raw = localStorage.getItem(EXPLORER_SORT_KEY)
    return raw !== null && (EXPLORER_SORT_MODES as readonly string[]).includes(raw)
      ? raw as ExplorerSortMode
      : 'server'
  } catch {
    return 'server'
  }
}

function writeExplorerSort(mode: ExplorerSortMode): void {
  try {
    localStorage.setItem(EXPLORER_SORT_KEY, mode)
  } catch {
    // Ignore: a blocked localStorage must not break the explorer.
  }
}

/**
 * Compare two entries of one directory under a non-`server` sort mode.
 *
 * Directories always come before files (the VS Code convention, and the one
 * `rowsOf` already applies); within each group the mode's key decides and an
 * exact tie falls back to ascending name, so equal mtimes/sizes still order
 * the same way `rowsOf` would have put them.
 */
export function compareExplorerEntries(a: RemoteFileEntry, b: RemoteFileEntry, mode: ExplorerSortMode): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
  let primary = 0
  if (mode === 'name-desc') primary = NAME_COLLATOR.compare(b.name, a.name)
  else if (mode === 'mtime-desc') primary = b.mtime - a.mtime
  else if (mode === 'mtime-asc') primary = a.mtime - b.mtime
  else if (mode === 'size-desc') primary = b.size - a.size
  else if (mode === 'size-asc') primary = a.size - b.size
  else primary = NAME_COLLATOR.compare(a.name, b.name)
  return primary !== 0 ? primary : NAME_COLLATOR.compare(a.name, b.name)
}

/**
 * Wait until one download-dock task settles and hand back its status.
 *
 * `undefined` when the task left the dock without settling (dismissed): the
 * caller must not read that as success — a packed download only deletes its
 * temporary archive after a `done` task.
 */
function waitDownloadSettled(taskId: string): Promise<DownloadStatus | undefined> {
  return new Promise((resolve) => {
    let unsubscribe: () => void = () => undefined
    const check = (): void => {
      const task = downloadsStore.getSnapshot().find(item => item.id === taskId)
      if (task === undefined) {
        unsubscribe()
        resolve(undefined)
        return
      }
      if (task.status !== 'running') {
        unsubscribe()
        resolve(task.status)
      }
    }
    unsubscribe = downloadsStore.subscribe(check)
    check()
  })
}

/** The half-open range of flat rows the tree paints, plus the spacers around it. */
export interface TreeWindow {
  /** First painted row index into the flat row list. */
  from: number
  /** One past the last painted row index. */
  to: number
  /** Height of the rows above `from`, in px. */
  before: number
  /** Height of the rows below `to`, in px. */
  after: number
}

/**
 * Which flat rows to paint for one scroll position.
 *
 * Pure, so a gate or probe can pin the arithmetic without a layout engine: the
 * tree is one flat pre-order list with a fixed row height, so the first visible
 * row is `offset / height` and the painted count is
 * `ceil(visible height / height) + overscan`. `scrollTop` is the scroller's
 * offset; `headerHeight` is the block ABOVE the rows inside it (the workspace
 * root label, the drop hint, `.rvs-tree`'s top padding), because the offset only
 * starts indexing rows below that block.
 *
 * `viewportHeight <= headerHeight` means there is no room for rows at all
 * (jsdom or a hidden panel): the fallback paints the whole tree while it is
 * small and `TREE_WINDOW_FALLBACK` rows otherwise. The invariant
 * `before + (to - from) * TREE_ROW_HEIGHT + after === total * TREE_ROW_HEIGHT`
 * holds on every branch, which is what keeps the scroll range identical to the
 * fully-mounted tree the window replaced.
 */
export function computeTreeWindow(
  total: number,
  scrollTop: number,
  viewportHeight: number,
  headerHeight: number,
  overscan: number = TREE_OVERSCAN,
): TreeWindow {
  const rows = Number.isFinite(total) ? Math.max(0, Math.trunc(total)) : 0
  if (rows === 0) return { from: 0, to: 0, before: 0, after: 0 }
  const header = Math.max(0, Number.isFinite(headerHeight) ? headerHeight : 0)
  const view = (Number.isFinite(viewportHeight) ? viewportHeight : 0) - header
  if (view <= 0) {
    const painted = rows <= TREE_WINDOW_FALLBACK_ALL ? rows : Math.min(TREE_WINDOW_FALLBACK, rows)
    return { from: 0, to: painted, before: 0, after: (rows - painted) * TREE_ROW_HEIGHT }
  }
  const extra = Math.max(0, Math.trunc(Number.isFinite(overscan) ? overscan : TREE_OVERSCAN))
  const offset = Number.isFinite(scrollTop) ? scrollTop : 0
  // The offset is clamped to the last row, not merely guarded against
  // negatives: a shrinking tree can leave the scroller's offset past the new
  // content (the browser re-clamps it one layout later), and an unclamped slice
  // would ask for rows that no longer exist and lose the bottom spacer.
  const body = Math.max(0, Math.min(offset - header, rows * TREE_ROW_HEIGHT - view))
  const scrolled = Math.min(Math.floor(body / TREE_ROW_HEIGHT), rows - 1)
  const visible = Math.max(1, Math.ceil(view / TREE_ROW_HEIGHT))
  const from = Math.max(0, scrolled - extra)
  const to = Math.min(rows, Math.max(from + 1, scrolled + visible + extra))
  return { from, to, before: from * TREE_ROW_HEIGHT, after: (rows - to) * TREE_ROW_HEIGHT }
}

/**
 * Insert one listing as the newest, so "the first key is the oldest" stays
 * true and `trimListings` can evict from the front.
 */
function withListing(
  prev: Record<string, RemoteFileEntry[]>,
  key: string,
  entries: RemoteFileEntry[],
): Record<string, RemoteFileEntry[]> {
  const next: Record<string, RemoteFileEntry[]> = {}
  for (const [existing, value] of Object.entries(prev)) {
    if (existing !== key) next[existing] = value
  }
  next[key] = entries
  return next
}

/**
 * Drop the oldest listings past `LISTING_CACHE_KEEP`, never one that belongs to
 * an OPEN directory.
 *
 * Open ones are exempt on purpose: an evicted open directory has no rows to
 * draw from and nothing would ask for them again, so it would render as an
 * empty folder. `expanded` shrinks when a directory is collapsed (and is reset
 * on a binding change), which is exactly when its listing becomes evictable —
 * and a closed directory that comes back is simply re-listed.
 */
function trimListings(
  prev: Record<string, RemoteFileEntry[]>,
  keep: Set<string>,
): Record<string, RemoteFileEntry[]> {
  const keys = Object.keys(prev)
  const oldest = keys.length - LISTING_CACHE_KEEP
  if (oldest <= 0) return prev
  let next: Record<string, RemoteFileEntry[]> | undefined
  for (let i = 0; i < oldest; i++) {
    const key = keys[i] as string
    if (keep.has(key)) continue
    if (next === undefined) next = { ...prev }
    delete next[key]
  }
  return next ?? prev
}

/**
 * Keys of the directories whose rows the flat tree draws RIGHT NOW.
 *
 * The walk is the same one `buildVisibleRows` does, but it only collects the
 * directories: a directory is drawn when it is the root, or when every one of
 * its ancestors is expanded. Those are exactly the listings the renderer needs,
 * so they are the ones that must never be evicted (see `HIDDEN_EXPANDED_KEEP`).
 */
function drawnDirKeys(input: {
  root: string
  alias: string
  listings: Record<string, RemoteFileEntry[]>
  expanded: Set<string>
  /**
   * Whether an entry is rendered AT ALL — the same hidden-name filter `rowsOf`
   * applies on the render side. A directory the tree does not paint must not
   * count as drawn, or its listing (and its expansion) would be exempt from the
   * eviction cap below for the life of the session.
   */
  visible?: (entry: RemoteFileEntry) => boolean
}): Set<string> {
  const drawn = new Set<string>()
  if (input.root === '') return drawn
  const walk = (dir: string): void => {
    const key = dirKey(input.alias, dir)
    drawn.add(key)
    for (const entry of input.listings[key] ?? []) {
      if (input.visible !== undefined && !input.visible(entry)) continue
      if (entry.isDir && input.expanded.has(entry.path)) walk(entry.path)
    }
  }
  walk(input.root)
  return drawn
}

/**
 * One rendered line of the flattened tree.
 *
 * The tree is rendered as a FLAT pre-order list (not nested components): the
 * rows of a large directory then each own one memoized component whose props are
 * primitives, so a selection change, an upload progress tick or an unrelated
 * store publish only re-renders the rows that actually changed. Nesting the
 * recursion in JSX made every row a child of its parent row, which defeated
 * `memo` (the children element was new on every render).
 */
export type ExplorerRow =
  | { kind: 'entry'; entry: RemoteFileEntry; depth: number }
  /** Multi-root section header: which remote root the following rows belong to. */
  | { kind: 'section'; rootId: string; path: string; depth: number }
  | { kind: 'create'; dir: string; createKind: 'file' | 'folder'; depth: number }
  /** An expanded directory whose listing is not available yet (loading/offline). */
  | { kind: 'pending'; dir: string; depth: number; reason: 'loading' | 'offline' }

/**
 * What double-clicking a row should open.
 *
 * `undefined` for a directory: `store.openFile()` has no type guard of its own,
 * so handing it a directory path produced an editor tab whose Host read answers
 * `not a file: … is a directory` — and the click also switched the surface to
 * the editor. The guard lives here (and is applied in the row action) so every
 * caller inherits it; the pre-refactor renderer had the same check inline.
 *
 * Also `undefined` for archives / compiled artifacts (`isNonTextFile`): a
 * click must not jump into the text editor for those — the context menu's
 * "open as text" stays available as the deliberate force-open.
 */
export function rowOpenTarget(entry: RemoteFileEntry): string | undefined {
  return entry.isDir || isNonTextFile(entry.path) ? undefined : entry.path
}

/**
 * Content probe behind click-open for files whose EXTENSION proves nothing
 * (extensionless names, unknown suffixes): read the head window through the
 * normal SFTP read and judge by the Host's binary flag (first-window NUL
 * scan) plus archive magic / UTF-16 BOM on the decoded head. Archive magic
 * or a binary payload means "do not open in the editor"; plain text opens
 * as today. Any probe failure (offline, timeout, decode trouble) fails
 * OPEN: the editor surfaces its own error / offline state, and a text file
 * must never be blocked by a flaky probe. Only ever called for
 * `needsContentProbe` paths, never for known text.
 *
 * Results are cached per alias+path+mtime/size and concurrent probes of the
 * same file share one round trip — a double-click is probe+open, and the
 * editor re-reads anyway, so an uncached probe would be paid twice.
 */
const probeCache = new Map<string, boolean>()
const probeInFlight = new Map<string, Promise<boolean>>()

async function probeOpensAsText(alias: string, entry: RemoteFileEntry): Promise<boolean> {
  const cacheKey = `${alias}\0${entry.path}\0${entry.mtime}:${entry.size}`
  const cached = probeCache.get(cacheKey)
  if (cached !== undefined) return cached
  const flightKey = `${alias}\0${entry.path}`
  const inFlight = probeInFlight.get(flightKey)
  if (inFlight !== undefined) return inFlight
  const promise = (async (): Promise<boolean> => {
    try {
      const read = await api.fileOp.read(alias, entry.path)
      if (!read.binary) return true
      // Only the head matters (tar's magic sits at byte 257); decoding the
      // whole ≤8 MiB window just to sniff it would waste the round trip.
      const encoded = (read.base64 ?? '').slice(0, 800)
      if (encoded === '') return true // inconclusive probe: fail open
      const raw = atob(encoded.slice(0, encoded.length - (encoded.length % 4)))
      const bytes = Uint8Array.from(raw, ch => ch.charCodeAt(0))
      if (hasArchiveMagic(bytes)) return false
      if (isUtf16Bom(bytes)) return true
      return false
    } catch {
      return true
    }
  })().then(allowed => {
    probeCache.set(cacheKey, allowed)
    if (probeCache.size > 128) {
      const oldest = probeCache.keys().next().value
      if (oldest !== undefined) probeCache.delete(oldest)
    }
    probeInFlight.delete(flightKey)
    return allowed
  })
  probeInFlight.set(flightKey, promise)
  return promise
}

/**
 * Flatten the loaded part of the tree into pre-order rows.
 *
 * Pure: the gate drives it with a synthetic `rowsOf`/`isExpanded` pair. The
 * depth of a directory's entries is its own depth + 1 (same indentation the
 * recursive renderer used), and the inline "new file/folder" row is emitted
 * before that directory's children.
 *
 * `placeholderOf` makes an expanded directory with no listing yet emit a
 * `pending` row. Before the flat rewrite the recursive renderer did this for
 * EVERY directory; after it only the root had a placeholder, so expanding a
 * cold (or offline) directory showed nothing until the listing landed.
 *
 * `sortMode` re-orders each directory's entries (directories first, then the
 * mode's key — see `compareExplorerEntries`). The default `'server'` keeps
 * `rowsOf`'s order byte-for-byte, which is what every pre-sort caller (and
 * gate) drives; the input array is copied before sorting, never mutated.
 */
export function buildVisibleRows(input: {
  root: string
  rowsOf: (dir: string) => RemoteFileEntry[] | undefined
  isExpanded: (path: string) => boolean
  creating?: { dir: string; kind: 'file' | 'folder' }
  placeholderOf?: (dir: string) => 'loading' | 'offline' | undefined
  sortMode?: ExplorerSortMode
}): ExplorerRow[] {
  if (input.root === '') return []
  const out: ExplorerRow[] = []
  const walk = (dir: string, depth: number): void => {
    const creating = input.creating
    if (creating?.dir === dir) out.push({ kind: 'create', dir, createKind: creating.kind, depth })
    const listed = input.rowsOf(dir) ?? []
    const sortMode = input.sortMode
    const ordered = sortMode === undefined || sortMode === 'server'
      ? listed
      : [...listed].sort((a, b) => compareExplorerEntries(a, b, sortMode))
    for (const entry of ordered) {
      out.push({ kind: 'entry', entry, depth })
      if (!entry.isDir || !input.isExpanded(entry.path)) continue
      const children = input.rowsOf(entry.path)
      if (children === undefined) {
        const reason = input.placeholderOf?.(entry.path)
        if (reason !== undefined) out.push({ kind: 'pending', dir: entry.path, depth: depth + 1, reason })
        continue
      }
      walk(entry.path, depth + 1)
    }
  }
  walk(input.root, 0)
  return out
}

/**
 * Where a keyboard move from `currentPath` lands.
 *
 * Pure so the a11y gate can pin the tree navigation without mounting React:
 * `up`/`down` walk the flat visible rows, `parent` finds the enclosing directory
 * row (if it is still visible), `child` the first row under a directory.
 */
export function rowKeyboardTarget(
  rows: readonly ExplorerRow[],
  currentPath: string,
  intent: 'up' | 'down' | 'parent' | 'child',
): string | undefined {
  const entries = rows.filter((row): row is Extract<ExplorerRow, { kind: 'entry' }> => row.kind === 'entry')
  const at = entries.findIndex(row => row.entry.path === currentPath)
  if (at < 0) return undefined
  if (intent === 'up') return entries[at - 1]?.entry.path
  if (intent === 'down') return entries[at + 1]?.entry.path
  const current = entries[at] as { depth: number }
  if (intent === 'child') {
    const next = entries[at + 1]
    return next !== undefined && next.depth > current.depth ? next.entry.path : undefined
  }
  for (let index = at - 1; index >= 0; index -= 1) {
    const candidate = entries[index] as { depth: number; entry: RemoteFileEntry }
    if (candidate.depth < current.depth) return candidate.entry.path
  }
  return undefined
}

/**
 * Which row should own the tree's Tab stop.
 *
 * The roving tabindex puts `tabIndex={0}` on exactly ONE row (the focused one),
 * so a focused path that stops existing — the row was deleted, renamed, or its
 * directory collapsed — leaves every row at -1 and the whole tree unreachable by
 * keyboard. This keeps a stop alive: an existing focused row wins, otherwise the
 * first row does, otherwise none (empty tree).
 *
 * Pure, so the gate can pin the fallback without mounting React.
 */
export function nextFocusPath(rows: readonly ExplorerRow[], focusedPath: string | undefined): string | undefined {
  const entries = rows.filter((row): row is Extract<ExplorerRow, { kind: 'entry' }> => row.kind === 'entry')
  if (focusedPath !== undefined && entries.some(row => row.entry.path === focusedPath)) return focusedPath
  return entries[0]?.entry.path
}

/** Escape a value for a double-quoted CSS attribute selector (`[data-rvs-path="…"]`). */
function cssAttrValue(value: string): string {
  // Backslash and the quote are the only characters a double-quoted CSS string
  // treats specially; control characters have no literal form, so they become
  // hex escapes (with the trailing space the hex form requires).
  return value.replace(/[\\"\u0000-\u001f\u007f]/g, (ch) =>
    ch === '\\' || ch === '"' ? `\\${ch}` : `\\${ch.charCodeAt(0).toString(16)} `)
}

/**
 * The MOUNTED row element for `target`, or null.
 *
 * Exact attribute selector instead of a document-wide `querySelectorAll` scan:
 * the old form allocated one array over every rendered row on each call, and
 * this helper runs per key-repeat while focus moves — the reveal poll below ran
 * it up to 20 times in a row. `cssAttrValue` keeps any path the shell allows (a
 * quote, a backslash, a control character, a non-ASCII name) inside a single
 * selector, and reading the attribute back proves the selector matched the row
 * this call asked for.
 *
 * With the tree windowed, a row that is in the flat list may still be outside
 * the painted slice, so every DOM lookup by `data-rvs-path` has to be able to
 * come back empty (and the caller then scrolls the row's index into the slice —
 * see `scrollTreeToRow`).
 */
function rowElement(target: string): HTMLElement | null {
  const row = document.querySelector<HTMLElement>(`[data-rvs-path="${cssAttrValue(target)}"]`)
  return row !== null && row.dataset.rvsPath === target ? row : null
}

/** Handlers one row needs, held in a ref so a memoized row never re-renders for them. */
export interface ExplorerRowActions {
  select: (entry: RemoteFileEntry, event: React.MouseEvent) => void
  openFile: (entry: RemoteFileEntry) => void
  hoverDir: (path: string | undefined) => void
  openMenu: (event: React.MouseEvent, entry: RemoteFileEntry) => void
  contextMenu: (event: React.MouseEvent, entry: RemoteFileEntry) => void
  startDrag: (entry: RemoteFileEntry) => void
  dragOver: (entry: RemoteFileEntry, event: React.DragEvent) => void
  dragLeave: (entry: RemoteFileEntry) => void
  dropOn: (entry: RemoteFileEntry, event: React.DragEvent) => void
  commitRename: (entry: RemoteFileEntry, name: string) => void
  cancelRename: () => void
  reference: (entry: RemoteFileEntry) => void
  /** Keyboard navigation: ↑↓←→/Home/End/Enter/Space/Shift+F10 live in the parent. */
  keyDown: (entry: RemoteFileEntry, event: React.KeyboardEvent) => void
  focusPath: (path: string) => void
}

interface ExplorerRowProps {
  entry: RemoteFileEntry
  depth: number
  /**
   * ARIA position among the flattened visible rows. The tree is now WINDOWED, so
   * the DOM sibling count is only the slice; without these two attributes a
   * screen reader announces "5 of 26" for a row that is really "5005 of 20003".
   */
  posinset: number
  setsize: number
  status: string | undefined
  ignored: boolean
  isSelected: boolean
  isOpen: boolean
  isCut: boolean
  isDropTarget: boolean
  isRenaming: boolean
  isFocused: boolean
  chatEnabled: boolean
  /** Precomputed so `t` (whose identity may change with a store publish) is not a prop. */
  referenceTitle: string
  symlinkTitle: string
  /** Relative modification time for the row's trailing column ('' = unknown mtime, render nothing). Precomputed like the titles above. */
  mtimeLabel: string
  /** Absolute modification timestamp for the time column's tooltip. */
  mtimeTitle: string
  /** Human-readable file size for the column before the time one ('' for directories, render nothing). Precomputed like the labels above. */
  sizeLabel: string
  actions: MutableRefObject<ExplorerRowActions>
}

/**
 * One tree row.
 *
 * Memoized on primitive props: the parent re-renders on every store publish and
 * on each upload-progress tick, and without this every one of those re-rendered
 * the whole expanded tree (a 20 000-entry directory means 20 000 rows).
 */
export const ExplorerRowView = memo(function ExplorerRowView(props: ExplorerRowProps): ReactNode {
  const { entry, depth, posinset, setsize, status, ignored, isSelected, isOpen, isCut, isDropTarget, isRenaming, isFocused, chatEnabled, actions } = props
  return (
    <div
      role="treeitem"
      aria-level={depth + 1}
      aria-posinset={posinset}
      aria-setsize={setsize}
      aria-selected={isSelected}
      // Directories expose their expansion; files have no aria-expanded.
      {...(entry.isDir ? { 'aria-expanded': isOpen } : {})}
      tabIndex={isFocused ? 0 : -1}
      onFocus={() => actions.current.focusPath(entry.path)}
      onKeyDown={(e) => actions.current.keyDown(entry, e)}
      className={[
        'rvs-node',
        isSelected ? 'selected' : '',
        isCut ? 'cut' : '',
        isDropTarget ? 'drop-target' : '',
        isFocused ? 'focused' : '',
      ].filter(Boolean).join(' ')}
      style={{ ...TREE_ROW_BOX, paddingLeft: 8 + depth * 14 }}
      title={entry.path}
      // Read by the document-level capture drop listeners, which live
      // outside React's tree and cannot see component state.
      data-rvs-path={entry.path}
      data-rvs-dir={entry.isDir ? '1' : '0'}
      draggable
      onClick={(e) => actions.current.select(entry, e)}
      onDoubleClick={() => actions.current.openFile(entry)}
      // Hover-intent prefetch: a directory the pointer rests on gets its
      // listing warmed, so the click that follows paints instead of
      // waiting one round trip. Leave/collapse cancels the pending one.
      onMouseEnter={() => { if (entry.isDir) actions.current.hoverDir(entry.path) }}
      onMouseLeave={() => actions.current.hoverDir(undefined)}
      // Right-click opens on POINTERDOWN — the first event of the
      // gesture — so the menu is already mounted before any later
      // event of the same click (a platform may replay mousedown, and
      // a background git refresh may scroll) can close it. The
      // contextmenu fallback covers surfaces that only send that
      // (touch long-press). Read via actions.current AT EVENT TIME like
      // every sibling handler: rows are memoed, so an openMenu destructured
      // at render time keeps serving the selection it was rendered with
      // (the multi-select Delete count once froze at an older selection).
      onPointerDown={(e) => { if (e.button === 2) actions.current.openMenu(e, entry) }}
      onContextMenu={(e) => { actions.current.contextMenu(e, entry) }}
      onDragStart={(e) => {
        actions.current.startDrag(entry)
        e.dataTransfer.effectAllowed = 'copyMove'
        e.dataTransfer.setData('text/plain', entry.path)
      }}
      onDragOver={(e) => { actions.current.dragOver(entry, e) }}
      onDragLeave={() => { actions.current.dragLeave(entry) }}
      onDrop={(e) => { actions.current.dropOn(entry, e) }}
    >
      <span className="rvs-node-icon">
        {entry.isDir
          ? <ExplorerFolderIcon path={entry.path} open={isOpen} size={16} />
          : <ExplorerFileIcon path={entry.path} size={16} />}
      </span>
      {isRenaming
        ? (
          <RenameInput
            initial={entry.name}
            onCommit={(value) => { actions.current.commitRename(entry, value) }}
            onCancel={() => actions.current.cancelRename()}
          />
        )
        : (
          <span className={`rvs-node-name ${status !== undefined ? `rvs-git-${gitStatusClass(status)}` : ''}`} style={ignored && status === undefined ? { opacity: .5 } : undefined}>
            {entry.name}
          </span>
        )}
      {status !== undefined && (
        <span className={`rvs-git-letter rvs-letter-${gitStatusClass(status)}`}>{gitLetter(status)}</span>
      )}
      {entry.isSymlink && <span className="rvs-hit-dir" title={props.symlinkTitle}>↩</span>}
      {props.sizeLabel !== '' && (
        <span className="rvs-node-size">{props.sizeLabel}</span>
      )}
      {props.mtimeLabel !== '' && (
        <span className="rvs-node-time" title={props.mtimeTitle}>{props.mtimeLabel}</span>
      )}
      <span className="rvs-node-actions">
        <button
          type="button"
          className="rvs-hbtn"
          title={props.referenceTitle}
          disabled={!chatEnabled}
          onClick={(e) => {
            e.stopPropagation()
            actions.current.reference(entry)
          }}
        >
          @
        </button>
      </span>
    </div>
  )
})

export function RemoteExplorer(props: { showHidden: boolean; onToggleHidden: () => void; visible: boolean }): ReactNode {
  const store = useExplorer()
  const { t, lang, alias, root, roots, repoRoot, marks } = store
  /** The host link is down: cached rows stay, new listings cannot load. */
  const connection = useConnectionStatus()
  const offline = connection?.state === 'error'
  /**
   * Keep `connection.ts`'s per-alias cache in step with the hosts table.
   *
   * Its `views`/`probes` maps are keyed by alias and nothing there ever removed
   * an entry, so a host deleted (or renamed) in Settings left its record in page
   * memory for the life of the tab. The hosts table is the authoritative list of
   * aliases this page may still ask about; pruning against it on each refresh is
   * enough because panels are parked, never unmounted (see `panelFor`), so this
   * hook stays live for the page.
   */
  useEffect(() => {
    if (!store.ready) return
    pruneConnections(store.hosts.map(host => host.alias))
  }, [store.ready, store.hosts])
  const ctx = store.ctx
  const [listings, setListings] = useState<Record<string, RemoteFileEntry[]>>({})
  /** Trailing size/time columns (persisted; see `readExplorerMeta`). */
  const [showMeta, setShowMeta] = useState<boolean>(readExplorerMeta)
  /** Per-directory ordering (persisted; `'server'` keeps `rowsOf`'s order). */
  const [sortMode, setSortMode] = useState<ExplorerSortMode>(readExplorerSort)
  /**
   * The same listings, readable synchronously. `prefetchDir` has to answer "is
   * this already cached?" at pointer time, and a state value would be one render
   * behind (asking again for a directory that was just listed).
   */
  const listingsRef = useRef<Record<string, RemoteFileEntry[]>>({})
  /** Set false on unmount so a listing that lands late does not touch state. */
  const alive = useRef(true)
  /** Hover-intent timer for prefetch; one pointer means one candidate. */
  const prefetchTimer = useRef<number | undefined>(undefined)
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  /**
   * Multi-root section open state. `undefined` = untouched: primary open,
   * the rest collapsed. An explicit set replaces the default wholesale.
   */
  const [openRoots, setOpenRoots] = useState<ReadonlySet<string> | undefined>(undefined)
  /** Last section the user opened — the header actions' root (see headerRoot). */
  const [activeRootId, setActiveRootId] = useState<string | undefined>(undefined)
  const sectionOpen = (rootId: string): boolean => openRoots === undefined ? rootId === 'main' : openRoots.has(rootId)
  /** Pending spring-open of a collapsed section under an internal drag. */
  const sectionSpring = useRef<{ rootId: string; timer: ReturnType<typeof setTimeout> } | undefined>(undefined)
  const cancelSectionSpring = (): void => {
    if (sectionSpring.current !== undefined) {
      clearTimeout(sectionSpring.current.timer)
      sectionSpring.current = undefined
    }
  }
  const springToSection = (rootId: string): void => {
    if (sectionOpen(rootId) || sectionSpring.current?.rootId === rootId) return
    cancelSectionSpring()
    const timer = setTimeout(() => {
      sectionSpring.current = undefined
      setOpenRoots(prev => {
        const next = new Set(prev ?? roots.filter(r => r.id === 'main').map(r => r.id))
        next.add(rootId)
        return next
      })
      setActiveRootId(rootId)
    }, 600)
    timer.unref?.()
    sectionSpring.current = { rootId, timer }
  }
  const toggleRootSection = (rootId: string): void => {
    if (!sectionOpen(rootId)) setActiveRootId(rootId)
    else if (activeRootId === rootId) setActiveRootId(undefined)
    setOpenRoots(prev => {
      const next = new Set(prev ?? roots.filter(root => root.id === 'main').map(root => root.id))
      if (next.has(rootId)) next.delete(rootId)
      else next.add(rootId)
      return next
    })
  }
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [anchor, setAnchor] = useState<string | undefined>(undefined)
  const [renaming, setRenaming] = useState<string | undefined>(undefined)
  const [creating, setCreating] = useState<CreateState | undefined>(undefined)
  const [clipboard, setClipboard] = useState<Clipboard | undefined>(undefined)
  const [dropTarget, setDropTarget] = useState<string | undefined>(undefined)
  /** Non-empty while an OS FILE drag is over the tree (drop-to-upload hint). */
  const [dropHint, setDropHint] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  /**
   * Live upload batch. `done`/`total` drive the header line, `loaded`/`size` the
   * byte progress; `name` is the file currently on the wire. A silent
   * several-minute transfer of a big file is indistinguishable from a hang.
   */
  const [upload, setUpload] = useState<{
    phase: 'preparing' | 'waiting' | 'uploading'
    done: number
    total: number
    name: string
    loaded: number
    size: number
  } | undefined>(undefined)
  /**
   * Live delete batch. `done`/`total` count the selection, `name` is the path
   * currently being removed; a multi-minute `rm -rf` used to be a silent,
   * uncancellable wait with no progress at all.
   */
  const [deleteProgress, setDeleteProgress] = useState<{ done: number; total: number; name: string } | undefined>(undefined)
  /**
   * Open "send to host" dialog, with the selection it will send.
   *
   * The selection is captured when the menu entry is chosen, not read from
   * component state at send time: the dialog can stay open across a re-render
   * (a background git refresh, an unrelated click), and "what gets sent" must
   * not quietly follow whatever is selected when the user finally confirms.
   */
  const [transferRequest, setTransferRequest] = useState<{
    sources: Array<{ path: string; isDir: boolean }>
    label: string
  } | undefined>(undefined)
  /** Live cross-host transfer, for the bar under the header. */
  const [transferProgress, setTransferProgress] = useState<{
    host: string
    files: number
    total: number
    current: string
    bytes: number
    bytesPlanned: number
    rate: number
  } | undefined>(undefined)
  /**
   * A compress/extract batch is running.
   *
   * These are `tar` runs on the remote host, so they hold the single write slot
   * exactly like uploads and transfers do — but they also drive a bar, because a
  * big tree is minutes of silence otherwise.
  */
  const [compressPhase, setCompressPhase] = useState<'compress' | 'extract' | undefined>(undefined)
  const compressBusy = compressPhase !== undefined
  /** Unified write-busy (see `anyWriteBusy`): every write entry keys off this one state. */
  const writeBusy = anyWriteBusy({ upload, deleteProgress, transferProgress, compressPhase, busy })
  const dragPaths = useRef<string[]>([])
  /** Directory the pending hidden-input pick uploads into. */
  const uploadInto = useRef<string>('')
  const filePicker = useRef<HTMLInputElement>(null)
  const folderPickerHandle = useRef<HTMLInputElement | null>(null)
  /** The scroll container that owns the drop zone (capture listeners attach to document). */
  const treeRef = useRef<HTMLDivElement>(null)
  /**
   * The sentinel that sits immediately before the first row.
   *
   * Everything above it inside the scroller (workspace root label, drop hint,
   * `.rvs-tree`'s top padding) is HEADER: the rows start below it, so its offset
   * from the top of the scrollable content is exactly the bias the window has to
   * subtract from `scrollTop`. Measuring this node instead of adding up the
   * header's parts means a wrapped root label or a drop hint appearing cannot
   * desync the slice from the scrollbar.
   */
  const rowsTopRef = useRef<HTMLDivElement>(null)
  /**
   * The flat pre-order row list, readable synchronously.
   *
   * Keyboard navigation, the reveal chain and the focus/window upkeep below all
   * need "which index is this path" during an event, where the render-time
   * `visibleRows` value is already current but a state read would be one commit
   * behind.
   */
  const visibleRowsRef = useRef<ExplorerRow[]>([])
  /** Index of the ENTRY row for `path` in the flat list, or -1. */
  const entryRowIndex = useCallback((path: string): number => {
    const rows = visibleRowsRef.current
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      if (row !== undefined && row.kind === 'entry' && row.entry.path === path) return index
    }
    return -1
  }, [])
  /**
   * Where the rows start inside the scroll container, and how much room they get.
   *
   * `offsetTop` is relative to an offset parent this panel does not control (the
   * sidebar wrapper), so the sentinel is measured in viewport coordinates and
   * the scroller's own scroll is added back: that is its distance from the top
   * of the scrollable CONTENT. A zero reading is jsdom or a hidden panel — the
   * window's own fallback covers that case.
   */
  const measureTreeRows = useCallback((): { header: number; viewport: number; scrollTop: number } => {
    const scroller = treeRef.current
    const sentinel = rowsTopRef.current
    if (scroller === null) return { header: 0, viewport: 0, scrollTop: 0 }
    const scrollTop = scroller.scrollTop
    const viewport = scroller.clientHeight
    if (sentinel === null) return { header: 0, viewport, scrollTop }
    const header = sentinel.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scrollTop
    return { header: Math.max(0, header), viewport, scrollTop }
  }, [])
  /**
   * Scroll the content so row `index` sits about a third of the way down.
   *
   * This is the ONLY way to bring a row outside the painted slice into the DOM:
   * the slice follows `scrollTop`, and the row mounts on the commit after that.
   * The target is deliberately not clamped against `scrollHeight` — the browser
   * clamps an over-long assignment itself, and `scrollHeight` is one render
   * behind the spacers this function is often called to reach past.
   */
  const scrollTreeToRow = useCallback((index: number): void => {
    const scroller = treeRef.current
    if (scroller === null || index < 0) return
    const { header, viewport } = measureTreeRows()
    const body = Math.max(0, viewport - header)
    const target = Math.max(0, header + index * TREE_ROW_HEIGHT - Math.floor(body / 3))
    if (Math.abs(target - scroller.scrollTop) < 1) return
    scroller.scrollTop = target
  }, [measureTreeRows])
  /**
   * Minimal scroll that brings row `index` into the VISIBLE area, with one row
   * of context on the side it came from.
   *
   * Keyboard focus and the inline editors only need the row mounted, and every
   * row inside the viewport is inside the painted slice (which covers the
   * viewport plus overscan). Minimal rather than centered: holding ArrowDown at
   * the bottom edge must scroll the tree by a row, not page it.
   */
  const scrollTreeRowIntoView = useCallback((index: number): void => {
    const scroller = treeRef.current
    if (scroller === null || index < 0) return
    const { header, viewport } = measureTreeRows()
    const body = viewport - header
    if (body <= 0) return
    // Same clamp as the window: a shrinking tree can leave `scrollTop` past the
    // content until the browser re-clamps it one layout later.
    const maxBody = Math.max(0, visibleRowsRef.current.length * TREE_ROW_HEIGHT - body)
    const seen = Math.max(0, Math.min(scroller.scrollTop - header, maxBody))
    const top = index * TREE_ROW_HEIGHT
    const bottom = top + TREE_ROW_HEIGHT
    let next = scroller.scrollTop
    if (top < seen) next = header + Math.max(0, top - TREE_ROW_HEIGHT)
    else if (bottom > seen + body) next = header + Math.min(maxBody, bottom - body + TREE_ROW_HEIGHT)
    if (Math.abs(next - scroller.scrollTop) < 1) return
    scroller.scrollTop = Math.max(0, next)
  }, [measureTreeRows])
  /** Abort handle for the batch on the wire (the upload bar's ✕). */
  const uploadAbort = useRef<AbortController | undefined>(undefined)
  /** Abort handle for the delete batch on the wire (the delete bar's ✕). */
  const deleteAbort = useRef<AbortController | undefined>(undefined)
  /** True while a remote WRITE batch is in flight (upload/paste/delete serialization). */
  const transferRef = useRef(false)
  /**
   * `expanded` readable SYNCHRONOUSLY by the window-capture drag listeners.
   *
   * Those listeners live outside React's tree and are re-attached per binding,
   * so reading the state value from inside them would be one render stale; the
   * spring-load decision ("is this directory already open?") has to answer for
   * the tree as the pointer sees it.
   */
  const expandedRef = useRef<Set<string>>(expanded)
  expandedRef.current = expanded
  /** The latest {@link springOpen}; the expander below is created once and reads through. */
  const springOpenRef = useRef<(dir: string) => void>(() => undefined)
  /**
   * Spring-loaded folders (see `drag-expand.ts`): one instance per mounted
   * panel. Both drag paths feed it — the row's own `onDragOver` (our rows =
   * move) and the window-capture `dragover` (OS files = upload) — because those
   * are two different event deliveries, not one.
   */
  const dragExpand = useRef<DragExpander | undefined>(undefined)
  if (dragExpand.current === undefined) {
    dragExpand.current = createDragExpander(
      (dir) => springOpenRef.current(dir),
      {
        set: (callback, ms) => window.setTimeout(callback, ms),
        clear: (handle) => window.clearTimeout(handle),
      },
    )
  }
  /** Last handled "show this folder" request id (see `shouldConsumeReveal`). */
  const lastRevealId = useRef(0)
  const menu = useContextMenu()

  const chatTarget = useRemoteChatTarget(store.ctx)
  const chatEnabled = chatTarget.sessionId !== undefined
    && sessionMatchesBinding(store.routing, store.workspace, chatTarget.sessionWorkspacePath)

  /**
   * The revision this component's listing traffic is labelled with.
   *
   * A ref, not a hook dependency: a revision bump must not re-create `loadDir`
   * (the reveal/refresh effects list it, and their identity churn would re-run
   * both). Only the request-time check in `ListingRequests` reads it. It is
   * written during render on purpose (an idempotent latest-value ref): an
   * effect-synced ref is one commit stale, so a read triggered from the same
   * commit as the write could still be labelled with the previous revision.
   */
  const revisionRef = useRef(store.revision)
  revisionRef.current = store.revision
  /** Current binding, for the late-answer guard below (the memo is per alias). */
  const aliasRef = useRef(alias)

  /**
   * The in-flight listing reads (see `ListingRequests`).
   *
   * A hover prefetch and the click that follows it are the same request, and so
   * are a double click and the reveal chain's level: without the shared map each
   * one opened its own SFTP listing for the same path. A request is only shared
   * when it started at the same revision, so a read AFTER a write never gets an
   * answer issued before it.
   */
  const listingsApi = useMemo(() => new ListingRequests(
    dir => dirKey(alias, dir),
    dir => api.fileOp.list(alias, dir),
    (key, entries) => {
      // A late answer must not paint after unmount, nor write the PREVIOUS
      // workspace's cache key after a binding change.
      if (alive.current && aliasRef.current === alias) setListings(prev => withListing(prev, key, entries))
    },
  ), [alias])

  /**
   * List one directory into the tree cache.
   *
   * @returns whether the listing landed. Callers that act on the RESULT (the
   *   spring-loaded expand, which has to collapse a directory it could not read)
   *   need it; the many refresh callers ignore it.
   */
  const loadDir = useCallback(async (dir: string, force = false, silent = false): Promise<boolean> => {
    if (alias === '') return false
    // While the link is down, a listing can only produce a 45 s SSH dial (and a
    // spinner over the "no cache" placeholder). Cached rows stay; recovery
    // re-lists through the revision bump, so skipping here loses nothing.
    if (offline) return false
    const key = dirKey(alias, dir)
    // NOTE: a cached listing is deliberately NOT reused as the only source. The
    // tree relies on every caller re-listing after a write (`force` = start a
    // fresh request instead of joining one that may predate the write); a
    // PREFETCHED listing is still on screen while the revalidation runs, which
    // is what makes the open feel instant without serving stale content as
    // final.
    setLoading(prev => {
      const next = new Set(prev)
      next.add(key)
      return next
    })
    let listed = false
    try {
      await listingsApi.request(dir, revisionRef.current, force)
      listed = true
    } catch (error) {
      // A transport failure is already on the connection chip, and the cached
      // rows are still on screen: one toast per background refresh would repeat
      // the same story until the link is back. Business failures still speak —
      // except on a SILENT read (spring-loaded expand while the pointer rests
      // on a directory): that listing was never requested by a click, so a
      // toast would interrupt with an error the user cannot act on. The real
      // open of the same directory still explains itself.
      if (!silent && !isConnectionFailure(error)) toast(error instanceof Error ? error.message : String(error), true)
    } finally {
      setLoading(prev => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
    return listed
  }, [alias, listingsApi, offline])

  /**
   * Warm the listing cache for a directory the pointer is resting on.
   *
   * The open itself still revalidates through `loadDir` (the explorer must show
   * writes made elsewhere), but with the rows already in memory the expand
   * paints immediately instead of showing a loading line for one round trip.
   * Speculative by nature, so a failure is not a toast — the real listing, when
   * the user opens it, still explains itself.
   */
  const prefetchDir = useCallback((dir: string): void => {
    if (alias === '') return
    // A speculative read while the link is down is a real SSH dial for nothing.
    if (offline) return
    const key = dirKey(alias, dir)
    if (listingsRef.current[key] !== undefined) return
    if (listingsApi.busy(dir)) return
    listingsApi.request(dir, revisionRef.current).catch(() => undefined)
  }, [alias, listingsApi, offline])

  /** Hover intent: prefetch the row under the pointer after a short rest. */
  const hoverDir = (path: string | undefined): void => {
    if (prefetchTimer.current !== undefined) {
      window.clearTimeout(prefetchTimer.current)
      prefetchTimer.current = undefined
    }
    if (path === undefined) return
    prefetchTimer.current = window.setTimeout(() => {
      prefetchTimer.current = undefined
      prefetchDir(path)
    }, PREFETCH_HOVER_MS)
  }

  /**
   * "Show this folder in the tree" — raised by a search result's menu.
   *
   * Two stages, because the tree is lazy: expand every level from the root down
   * to the target (the listing of each level is fetched here) and then scroll
   * its row into view. The scroll is retried rather than delayed once: over SFTP
   * a deep level can take a moment, and the request carries a monotonic id so
   * asking for the SAME folder again still re-scrolls.
   *
   * A FILE request expands only up to its parent (a file cannot be expanded, and
   * `loadDir` on one would list a regular file) and then scrolls to, selects and
   * focuses the file's OWN row: scroll-to-the-parent was what left the requested
   * row below the fold.
   */
  useEffect(() => {
    const request = store.revealRequest
    if (request === undefined) return
    // Consume each request exactly once: this effect also re-runs when `root`
    // or `loadDir` change, and replaying an old request re-expanded the
    // previous workspace's chain and scrolled the tree away from the user.
    if (!shouldConsumeReveal(lastRevealId.current, request.id)) return
    lastRevealId.current = request.id
    // Multi-root: the request may live under any root, not just the primary.
    const planRoot = roots.find(candidate => revealPlan(request, candidate.path) !== undefined)
    const plan = planRoot !== undefined ? revealPlan(request, planRoot.path) : revealPlan(request, root)
    // Outside this workspace: the tree has nowhere to put it.
    if (plan === undefined) return
    if (planRoot !== undefined && planRoot.id !== 'main') {
      setOpenRoots(prev => {
        const next = new Set(prev ?? roots.filter(r => r.id === 'main').map(r => r.id))
        next.add(planRoot.id)
        return next
      })
    }
    const { chain, target, file: isFile } = plan
    for (const dir of chain) void loadDir(dir)
    if (chain.length > 0) {
      setExpanded((previous) => {
        const next = new Set(previous)
        for (const dir of chain) next.add(dir)
        return next
      })
    }
    // A file request also makes the row the current one: scrolling alone left
    // the tree looking untouched. Selection is set EAGERLY (it is immediate
    // feedback and nothing else owns it), but the roving focus stop is set when
    // the row actually MOUNTS — see the retry below. Setting it here would be
    // overwritten: the roving-tabindex effect re-homes `focusedPath` to the first
    // row while `visibleRows` does not yet contain a target whose parent listing
    // is still on the wire, which is exactly this moment.
    if (isFile) setSelected(new Set([target]))
    let attempts = 0
    const timer = window.setInterval(() => {
      attempts += 1
      const row = rowElement(target)
      if (row !== null) {
        window.clearInterval(timer)
        row.scrollIntoView({ block: 'center' })
        if (isFile) {
          // The row exists now, so `nextFocusPath` will keep this value.
          setFocusedPath(target)
          // Do not pull focus out of a text field the user is typing in: the
          // retry can land seconds after the click (a deep chain over SFTP), by
          // which time they may well be editing something.
          const active = document.activeElement
          const typing = active instanceof HTMLElement
            && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)
          if (!typing) row.focus({ preventScroll: true })
        }
        return
      }
      // Windowing: the target can be IN the flat list while being outside the
      // painted slice, in which case no amount of waiting mounts it. Scroll its
      // index into the slice — the lookup above stays as the check that it
      // really arrived, and `scrollIntoView` still does the final centering.
      const index = entryRowIndex(target)
      if (index >= 0) scrollTreeToRow(index)
      // ~6 s rather than ~3 s: a file target needs its whole parent chain listed
      // (one SFTP round trip per level) before the row can exist at all.
      if (attempts > 40) window.clearInterval(timer)
    }, 150)
    return () => window.clearInterval(timer)
  }, [store.revealRequest, root, loadDir, entryRowIndex, scrollTreeToRow])

  // Root listing + refresh on the shared revision bump (git writes, saves...).
  const revision = store.revision
  /** Keep the late-answer guard current for the NEXT commit's callbacks. */
  useEffect(() => {
    aliasRef.current = alias
  }, [alias])
  /**
   * The binding this tree was listed from and the revision it was listed at.
   * A parked panel stays MOUNTED behind `display:none`, so a write made off
   * screen is not lost by parking: it only leaves these two behind, and the
   * tree catches up in a single pass as soon as the panel is on screen again.
   */
  const listedBinding = useRef('')
  const listedRevision = useRef(revision)

  useEffect(() => {
    // `visible === false` covers both ways in: the panel is parked behind
    // `display:none`, or the whole surface is hidden (`RemoteRoot` measures it).
    if (root === '' || props.visible === false) return
    const rebind = listedBinding.current !== dirKey(alias, root)
    if (!rebind && revision === listedRevision.current) return
    listedBinding.current = dirKey(alias, root)
    listedRevision.current = revision
    // `expanded` is keyed by absolute path, so a binding change has to DROP the
    // previous workspace's directories. The old add-only form kept them, and
    // every later write listed those paths under the NEW alias — a failed
    // request each, plus the error toast that goes with it.
    if (rebind) {
      setExpanded(new Set([root]))
      setOpenRoots(undefined)
      setActiveRootId(undefined)
    }
    // Root plus every open directory, once each: `expanded` always holds the
    // root, and listing it separately on top of the loop listed it twice. They
    // are fired concurrently; Host side they share the alias's browse SFTP
    // session, so a refresh of a deep tree no longer opens one channel per level.
    for (const dir of new Set(rebind ? [root] : [root, ...expanded])) void loadDir(dir, true)
    // `expanded` is deliberately not a dependency: opening a directory lists it
    // itself, so re-listing the whole tree per expand would put the bug back.
  }, [revision, root, alias, props.visible, loadDir])

  // Multi-root: opening a section lists its root (the effect above only
  // knows the primary). Keyed by the root list signature + open set, so a
  // store refresh with identical roots does not re-list.
  const rootsKey = roots.map(r => `${r.id}:${r.path}`).join('\n')
  useEffect(() => {
    if (alias === '' || props.visible === false) return
    for (const sectionRoot of roots) {
      if (sectionOpen(sectionRoot.id)) void loadDir(sectionRoot.path)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rootsKey/openRoots are the projection of roots/section state
  }, [rootsKey, openRoots, alias, props.visible, loadDir])

  /**
   * Keep the listing cache bounded. It holds one whole directory per path and
   * nothing ever dropped one: the panel is mounted for the life of the page, so
   * browsing for a day kept every directory ever listed — including a
   * `node_modules` — in memory for good. Collapsing a directory (and a binding
   * change, which clears `expanded` outright) is what makes its listing
   * evictable; `withListing` keeps the recency order this trims from the front.
   */
  useEffect(() => {
    const keep = new Set<string>()
    for (const dir of expanded) keep.add(dirKey(alias, dir))
    setListings(prev => trimListings(prev, keep))
  }, [expanded, alias, listings])

  /**
   * Forget the OLDEST remembered expansions whose rows are not drawn any more.
   *
   * `expanded` keeps a directory open across a collapsed ancestor, which is what
   * makes re-opening the ancestor restore the view the user left. It also means
   * the trim above can never evict those descendants' listings, and a deep
   * session would hold every directory it ever opened. Here the ones that are
   * not currently drawn (see `drawnDirKeys`) are capped at
   * `HIDDEN_EXPANDED_KEEP`; the oldest are removed from `expanded` itself, which
   * is the only way to make their listings evictable without ever leaving an
   * OPEN folder with no rows to draw. On-screen directories are untouched, and
   * `expanded` preserves insertion order, so "oldest" is well defined.
   */
  useEffect(() => {
    if (root === '') return
    // Cheap bail-out: `hidden` is a SUBSET of `expanded`, so a tree with no more
    // open directories than the cap cannot need any of the work below (and this
    // is the common case — the walk only runs for a deep remembered tree).
    if (expanded.size <= HIDDEN_EXPANDED_KEEP) return
    // The same filter `rowsOf` applies on the render side: with `showHidden`
    // off, a dot-directory is not painted, so its listing is evictable even
    // though it is still in `expanded`.
    const drawn = drawnDirKeys({
      root,
      alias,
      listings,
      expanded,
      visible: entry => props.showHidden || !entry.name.startsWith('.'),
    })
    const hidden: string[] = []
    for (const dir of expanded) {
      if (dir !== root && !drawn.has(dirKey(alias, dir))) hidden.push(dir)
    }
    if (hidden.length <= HIDDEN_EXPANDED_KEEP) return
    const forget = new Set(hidden.slice(0, hidden.length - HIDDEN_EXPANDED_KEEP))
    setExpanded(prev => {
      let next: Set<string> | undefined
      for (const dir of forget) {
        if (!prev.has(dir)) continue
        if (next === undefined) next = new Set(prev)
        next.delete(dir)
      }
      return next ?? prev
    })
  }, [root, alias, listings, expanded, props.showHidden])

  /** Keep the synchronous cache view in step (prefetch reads it at pointer time). */
  useEffect(() => {
    listingsRef.current = listings
  }, [listings])

  /** A hover prefetch / late listing must not fire or paint after the panel is gone. */
  useEffect(() => {
    // Re-armed on every effect run: a StrictMode/replay remount runs
    // setup → cleanup → setup, and an `alive` that only ever got set to false
    // would freeze every listing on the second pass.
    alive.current = true
    return () => {
      alive.current = false
      dragExpand.current?.reset()
      if (prefetchTimer.current !== undefined) window.clearTimeout(prefetchTimer.current)
    }
  }, [])

  /**
   * A binding change invalidates every drag candidate: `expanded` is re-keyed to
   * the new workspace, so a countdown armed on the old tree could open a path
   * that does not even exist on the host now bound.
   */
  useEffect(() => {
    dragExpand.current?.reset()
  }, [alias, root])

  /**
   * One directory's visible, sorted rows, cached for the life of one
   * `listings`/`showHidden`/`alias` combination.
   *
   * Sorting/filtering on every request was invisible for one directory and
   * wasteful for a deep tree (the flattened list asks for every expanded
   * directory on each rebuild); the cache also gives `buildVisibleRows` a stable
   * row-array identity, which is what lets the memoized rows be reused.
   */
  const rowsOf = useMemo(() => {
    const cache = new Map<string, RemoteFileEntry[] | undefined>()
    return (dir: string): RemoteFileEntry[] | undefined => {
      if (cache.has(dir)) return cache.get(dir)
      const rows = listings[dirKey(alias, dir)]
      let sorted: RemoteFileEntry[] | undefined
      if (rows !== undefined) {
        const visible = props.showHidden ? rows : rows.filter(entry => !entry.name.startsWith('.'))
        // The sort mode lives HERE, not only in buildVisibleRows: rowsOf is
        // also what flatten() (shift-select spans), keyboard navigation and
        // selection walks read, so ordering the display without ordering
        // these would make shift-select pick by name order while the screen
        // shows the sorted order. `server` keeps the historical
        // directories-first name order bit-for-bit.
        sorted = [...visible].sort((a, b) => {
          if (sortMode === 'server') {
            if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
            return NAME_COLLATOR.compare(a.name, b.name)
          }
          return compareExplorerEntries(a, b, sortMode)
        })
      }
      cache.set(dir, sorted)
      return sorted
    }
  }, [listings, alias, props.showHidden, sortMode])

  /** Flatten the loaded part of the tree in pre-order (shift-select spans it). */
  const flatten = useCallback((dir: string, out: string[] = []): string[] => {
    for (const entry of rowsOf(dir) ?? []) {
      out.push(entry.path)
      if (entry.isDir && expanded.has(entry.path)) flatten(entry.path, out)
    }
    return out
  }, [rowsOf, expanded])

  const toggleDir = (entry: RemoteFileEntry): void => {
    if (!entry.isDir) return
    const isOpen = expanded.has(entry.path)
    setExpanded(prev => {
      const next = new Set(prev)
      if (isOpen) next.delete(entry.path)
      else next.add(entry.path)
      return next
    })
    if (!isOpen) void loadDir(entry.path)
  }

  /**
   * Spring-open one directory under a resting drag (see `drag-expand.ts`).
   *
   * The listing is read FORCE — a file is about to land in this directory, so a
   * cached listing could hide the very file the drop is about to clash with —
   * and SILENT, because a speculative read must not paint a failure toast the
   * user never asked for. Opening an already-open directory is a no-op: the
   * expander only arms on closed rows, and a second open would restart the
   * listing for nothing.
   *
   * A FAILED read collapses the directory again. Leaving it open would show an
   * empty folder (indistinguishable from a real empty one) and — worse — the
   * directory then sits in `expanded`, so every later revision bump re-lists it
   * WITHOUT the silent flag and repeats the same error toast on every write.
   */
  const springOpen = useCallback((dir: string): void => {
    if (dir === '' || offline) return
    setExpanded(prev => {
      if (prev.has(dir)) return prev
      const next = new Set(prev)
      next.add(dir)
      return next
    })
    void loadDir(dir, true, true).then((listed) => {
      if (listed) return
      // A concurrent NON-silent re-list (a revision bump, or the user opening
      // the same row) may have SUCCEEDED while this speculative read failed;
      // collapsing then would fold a directory the tree can actually show. Only
      // collapse while the cache still holds nothing for it.
      if (listingsRef.current[dirKey(alias, dir)] !== undefined) return
      setExpanded(prev => {
        if (!prev.has(dir)) return prev
        const next = new Set(prev)
        next.delete(dir)
        return next
      })
    })
  }, [alias, offline, loadDir])
  // Written during render on purpose: an idempotent latest-value ref, exactly
  // like `revisionRef` below. The expander outlives every render, so a captured
  // copy would call into a stale `offline`/`loadDir` pair.
  springOpenRef.current = springOpen

  /** Open one path: previews for images, diffs for changed text files. */
  const openEntryNow = useCallback((entry: RemoteFileEntry): void => {
    if (isPreviewOnlyFile(entry.path)) {
      store.openFile(entry.path)
      return
    }
    const rel = repoRelative(repoRoot, entry.path)
    if (rel === '') {
      store.openFile(entry.path)
      return
    }
    const fileMark = marks.files.get(rel)
    const untracked = fileMark === '?'
    const stagedLetter = store.buckets.staged.find(item => item.path === rel)?.status
    if (fileMark !== undefined || stagedLetter !== undefined) {
      store.openDiff(rel, stagedLetter !== undefined && (fileMark === undefined || fileMark === stagedLetter), untracked)
      return
    }
    store.openFile(entry.path)
  }, [marks, repoRoot, store])

  /**
   * Click/Enter/menu open, with the non-text guard in front: archives and
   * compiled artifacts select but never jump into the editor; files whose
   * extension proves nothing go through the content probe first
   * (`probeOpensAsText`, fail-open). The context menu's "open as text"
   * remains the deliberate force-open for everything.
   */
  const openEntry = useCallback((entry: RemoteFileEntry): void => {
    if (entry.isDir) {
      toggleDir(entry)
      return
    }
    if (isNonTextFile(entry.path)) return
    if (needsContentProbe(entry.path)) {
      void probeOpensAsText(alias, entry).then(allowed => {
        if (allowed) openEntryNow(entry)
      })
      return
    }
    openEntryNow(entry)
  }, [alias, openEntryNow])

  // ------------------------------------------------------------- selection

  const selectRow = (entry: RemoteFileEntry, event: React.MouseEvent): void => {
    const additive = event.ctrlKey || event.metaKey
    const range = event.shiftKey
    if (range) {
      if (anchor !== undefined) {
        const order = flatten(root)
        const from = order.indexOf(anchor)
        const to = order.indexOf(entry.path)
        if (from >= 0 && to >= 0) {
          const slice = order.slice(Math.min(from, to), Math.max(from, to) + 1)
          setSelected(new Set(slice))
          // Shift extends the selection only; clicking a directory while
          // range-selecting must not expand it (user report 2026-12-15).
          return
        }
      }
      setSelected(new Set([entry.path]))
      setAnchor(entry.path)
      return
    }
    if (additive) {
      setSelected(prev => {
        const next = new Set(prev)
        if (next.has(entry.path)) next.delete(entry.path)
        else next.add(entry.path)
        return next
      })
      setAnchor(entry.path)
      // Ctrl/Cmd-click toggles membership only; it never expands a directory.
      return
    }
    setSelected(new Set([entry.path]))
    setAnchor(entry.path)
    if (entry.isDir) toggleDir(entry)
    else openEntry(entry)
  }

  const selectedEntries = useMemo(() => {
    const out: RemoteFileEntry[] = []
    const walk = (dir: string): void => {
      for (const entry of rowsOf(dir) ?? []) {
        if (selected.has(entry.path)) out.push(entry)
        if (entry.isDir && expanded.has(entry.path)) walk(entry.path)
      }
    }
    walk(root)
    return out
  }, [rowsOf, selected, expanded, root])

  const baseDirFor = (): string => {
    const first = selectedEntries[0]
    if (first === undefined) return root
    return first.isDir ? first.path : first.path.split('/').slice(0, -1).join('/') || '/'
  }

  // ------------------------------------------------------------ operations

  const refreshDirs = useCallback(async (dirs: string[]): Promise<void> => {
    for (const dir of dirs) await loadDir(dir, true)
  }, [loadDir])

  /**
   * Drop one removed subtree from every path-keyed index.
   *
   * Wired into delete (all successful removals) and into cut-paste/drag-move
   * (the sources left their old paths). Without it the removed directories stay
   * in `expanded`, so the revision-bump refresh re-lists them over SFTP on every
   * later write (business error → toast each time), and their listing keys are
   * kept alive by `trimListings`' open-directory exemption forever.
   */
  const forgetPaths = useCallback((removed: readonly string[]): void => {
    if (removed.length === 0) return
    const gone = (path: string): boolean => removed.some(root => pathUnder(path, root))
    setExpanded(prev => withoutPaths(prev, removed))
    setSelected(prev => withoutPaths(prev, removed))
    setAnchor(prev => (prev !== undefined && gone(prev) ? undefined : prev))
    setListings(prev => withoutListingPaths(prev, alias, removed))
    setRenaming(prev => (prev !== undefined && gone(prev) ? undefined : prev))
    setCreating(prev => (prev !== undefined && gone(prev.dir) ? undefined : prev))
    setDropTarget(prev => (prev !== undefined && gone(prev) ? undefined : prev))
    // The focused row may be the one being removed. Clearing it here is what
    // lets the visibility effect below re-home the roving Tab stop to the first
    // remaining row instead of leaving EVERY row at tabIndex=-1.
    setFocusedPath(prev => (prev !== undefined && gone(prev) ? undefined : prev))
    setClipboard(prev => {
      if (prev === undefined) return prev
      const paths = prev.paths.filter(path => !gone(path))
      if (paths.length === prev.paths.length) return prev
      return paths.length === 0 ? undefined : { ...prev, paths }
    })
  }, [alias])

  /** Re-key every path-keyed index after a rename/move of `from` to `to`. */
  const movePathIndex = useCallback((from: string, to: string): void => {
    const moved = (path: string): string => (pathUnder(path, from) ? `${to}${path.slice(from.length)}` : path)
    setExpanded(prev => rekeyPaths(prev, from, to))
    setSelected(prev => rekeyPaths(prev, from, to))
    setAnchor(prev => (prev === undefined ? undefined : moved(prev)))
    setListings(prev => rekeyListings(prev, alias, from, to))
    setRenaming(prev => (prev === undefined ? undefined : moved(prev)))
    setCreating(prev => (prev === undefined ? undefined : { ...prev, dir: moved(prev.dir) }))
    // A rename/move must carry the Tab stop with the row it belongs to.
    setFocusedPath(prev => (prev === undefined ? undefined : moved(prev)))
  }, [alias])

  const doCreate = async (name: string): Promise<void> => {
    // Remote writes are serialized: an upload in flight owns the single
    // abort slot, so no second write batch may start beside it.
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    const state = creating
    setCreating(undefined)
    if (state === undefined || name.trim() === '') return
    let target: string
    try {
      target = joinAbs(state.dir, name)
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), true)
      return
    }
    setBusy(true)
    // Hold the single write slot for the whole write: no second batch may start beside it.
    transferRef.current = true
    try {
      if (state.kind === 'file') await api.fileOp.write(alias, target, '')
      else await api.fileOp.mkdir(alias, target)
      setExpanded(prev => new Set(prev).add(state.dir))
      await refreshDirs([state.dir])
      await store.afterWrite()
      toast(`${t('files.created')} ${target}`)
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), true)
    } finally {
      transferRef.current = false
      setBusy(false)
    }
  }

  const doRename = async (entry: RemoteFileEntry, name: string): Promise<void> => {
    setRenaming(undefined)
    // Remote writes are serialized: an upload in flight owns the single
    // abort slot, so no second write batch may start beside it.
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    if (name.trim() === '' || name === entry.name) return
    let target: string
    try {
      target = joinAbs(entry.path.split('/').slice(0, -1).join('/') || '/', name)
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), true)
      return
    }
    setBusy(true)
    // Hold the single write slot for the whole write: no second batch may start beside it.
    transferRef.current = true
    try {
      await api.fileOp.rename(alias, entry.path, target)
      // Re-key the path-indexed state. `expanded`, `selected`, `anchor` and
      // the `listings` cache are all keyed by absolute path, so a renamed
      // directory used to collapse (the new path was never in `expanded`), keep
      // its selection pointing at a path that no longer exists, and strand a
      // stale listing under the old key forever.
      movePathIndex(entry.path, target)
      await refreshDirs([baseDirFor()])
      await store.afterWrite()
      toast(`${t('files.renamed')} ${target}`)
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), true)
    } finally {
      transferRef.current = false
      setBusy(false)
    }
  }

  const doDelete = async (entries: RemoteFileEntry[]): Promise<void> => {
    if (entries.length === 0) return
    // Remote writes are serialized: an upload in flight owns the single
    // abort slot, so no second write batch may start beside it.
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    const first = entries[0] as RemoteFileEntry
    const label = entries.length === 1 ? first.path : `${entries.length} ${t('files.items')}`
    const ok = await confirmDialog({
      title: t('files.deleteTitle'),
      text: t('files.deleteConfirm').replace('{target}', label),
      danger: true,
      okText: t('files.delete'),
    })
    if (!ok) return
    // The confirm modal is async: another write may have taken the slot while it
    // was open, so re-check before this batch owns it below.
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    // Validate what the batch command can quote BEFORE any remote write starts,
    // and keep the rest for the old per-entry route. A name git can store but the
    // sh script grammar cannot represent (a control character) used to be
    // deletable through SFTP; it must not turn the whole selection into an error.
    const batchable: RemoteFileEntry[] = []
    const unsupported: RemoteFileEntry[] = []
    for (const entry of entries) {
      try {
        splitBatchRemovePaths([entry.path])
        batchable.push(entry)
      } catch {
        unsupported.push(entry)
      }
    }
    if (batchable.length === 0 && unsupported.length === 0) return
    const chunks = batchable.length === 0 ? [] : splitBatchRemovePaths(batchable.map(entry => entry.path))
    if (chunks.length === 0 && unsupported.length === 0) return
    const targets = chunks.flat()
    const total = targets.length + unsupported.length
    /** The selected rows as they were BEFORE the delete: name, `isDir`, and the git marks all describe that state. */
    const entryByPath = new Map<string, RemoteFileEntry>()
    for (const entry of batchable) entryByPath.set(assertRemovablePath(entry.path), entry)
    const entryFor = (path: string): RemoteFileEntry | undefined => entryByPath.get(assertRemovablePath(path))
    /** Entries confirmed gone; their subtrees are pruned and their parents refreshed. */
    const removed: string[] = []
    /** The same paths normalized, so a covered child is an ancestor walk, not a scan. */
    const removedSet = new Set<string>()
    /** Entries whose outcome is known (deleted, or failed with a precise error). */
    let settled = 0
    /**
     * Raw paths already counted in `settled`.
     *
     * A parent and a child of it can both be selected: the child's marker is a
     * FAIL (the parent already took it), so counting only confirmed removals
     * left `done` short of `total` forever and made a canceled batch overstate
     * the unfinished count.
     */
    const settledPaths = new Set<string>()
    /** One line per entry that could not be removed, with the precise error. */
    const failed: string[] = []
    /** Raw paths behind `failed`, so their parents are re-listed too. */
    const failedPaths: string[] = []
    let cancelled = false

    /** A path is gone when it was removed itself or lives under a removed one. */
    const gone = (path: string): boolean => {
      let cursor = assertRemovablePath(path)
      for (;;) {
        if (removedSet.has(cursor)) return true
        const cut = cursor.lastIndexOf('/')
        if (cut <= 0) return false
        cursor = cursor.slice(0, cut)
      }
    }

    /**
     * Covered-by-a-removed-ancestor check for paths the batch grammar cannot
     * normalize (a control character in the name). Plain string prefixes; no
     * validation, because validating is exactly what rejects these names.
     */
    const coveredRaw = (path: string): boolean =>
      removed.some(root => path === root || path.startsWith(`${root}/`))

    const showProgress = (name: string): void => {
      setDeleteProgress({ done: settled, total, name })
    }

    const countSettled = (path: string, name: string): void => {
      if (settledPaths.has(path)) return
      settledPaths.add(path)
      settled += 1
      showProgress(name)
    }

    /**
     * Record one confirmed removal.
     *
     * A parent and a child of it can both be selected: the batch removes the
     * parent first, then the child's `rm` finds nothing left — its FAIL marker
     * (or its missing marker) counts as removed, not as an error.
     */
    const noteRemoved = (entry: RemoteFileEntry): void => {
      const path = assertRemovablePath(entry.path)
      countSettled(path, entry.name)
      if (gone(path)) return
      removed.push(entry.path)
      removedSet.add(path)
    }

    /**
     * Record a removal of a path the batch grammar cannot quote.
     *
     * Those entries never enter `removedSet` (the ancestor walk assumes a
     * normalized path), so the simple duplicate check is enough.
     */
    const noteRemovedRaw = (entry: RemoteFileEntry): void => {
      countSettled(entry.path, entry.name)
      if (removed.includes(entry.path)) return
      removed.push(entry.path)
    }

    const noteFailed = (entry: RemoteFileEntry, message: string): void => {
      countSettled(entry.path, entry.name)
      failed.push(`${entry.name}: ${message}`)
      failedPaths.push(entry.path)
    }

    /** Apply one streamed marker to the batch bookkeeping. */
    const applyMarker = (path: string, kind: 'item' | 'ok' | 'fail'): void => {
      if (kind === 'item') {
        const entry = entryFor(path)
        showProgress(entry?.name ?? baseName(path))
        return
      }
      // FAIL stays unconfirmed: the per-entry fallback below either removes the
      // path (recording it as removed) or reports its exact error. A path a
      // removed parent already covers is skipped there, so it is never a failure.
      if (kind !== 'ok') return
      const entry = entryFor(path)
      if (entry !== undefined) noteRemoved(entry)
    }

    /**
     * Remove one batch through the streamed exec route.
     *
     * The script prints `RV_DEL_ITEM`/`RV_DEL_OK`/`RV_DEL_FAIL <index>` lines;
     * stdout is fed through a line buffer because one marker can arrive split
     * across two stream chunks. A path the batch did not settle (a FAIL marker,
     * or a whole batch that failed on the wire) is retried through the old
     * per-entry route: the FALLBACK answers with that path's exact error, and a
     * success there is a real removal.
     */
    const runBatch = async (chunk: string[]): Promise<void> => {
      const pathByIndex = new Map<number, string>()
      chunk.forEach((path, index) => pathByIndex.set(index, path))
      let pending = ''
      const feed = (text: string): void => {
        pending = drainDeleteMarkers(pending, text, (marker) => {
          const path = pathByIndex.get(marker.index)
          if (path !== undefined) applyMarker(path, marker.kind)
        })
      }
      try {
        await api.execStream(alias, batchRemoveScript(chunk), DELETE_BATCH_TIMEOUT_MS, {
          signal: controller.signal,
          onData: (stream, text) => {
            // stderr carries the per-path `rm` diagnostics; markers only ride stdout.
            if (stream === 'out') feed(text)
          },
        })
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
          cancelled = true
          return
        }
        // The whole batch failed on the wire (link drop, timeout, route error):
        // every path is unconfirmed, so the FALLBACK below retries them all.
      }
      // A final marker without its trailing newline still has to be seen.
      if (pending !== '') feed('\n')
      const retry: RemoteFileEntry[] = []
      for (const path of chunk) {
        if (gone(path)) {
          countSettled(path, entryFor(path)?.name ?? baseName(path))
          continue
        }
        const entry = entryFor(path)
        if (entry !== undefined) retry.push(entry)
      }
      for (const entry of retry) {
        if (controller.signal.aborted) {
          cancelled = true
          return
        }
        // A parent retried just before this entry may have taken it with it.
        if (gone(entry.path)) {
          countSettled(entry.path, entry.name)
          continue
        }
        try {
          await api.fileOp.rm(alias, entry.path, entry.isDir)
          noteRemoved(entry)
        } catch (error) {
          noteFailed(entry, error instanceof Error ? error.message : String(error))
        }
      }
    }

    setBusy(true)
    // Own the single write slot for the whole batch: an upload/paste started
    // mid-delete would interleave writes with the removals.
    transferRef.current = true
    const controller = new AbortController()
    deleteAbort.current = controller
    showProgress(baseName(targets[0] ?? ''))
    try {
      for (const chunk of chunks) {
        if (controller.signal.aborted) {
          cancelled = true
          break
        }
        await runBatch(chunk)
        if (cancelled) break
      }
      // Paths the batch grammar cannot carry (a control character in the name)
      // keep the old per-entry route instead of failing the whole selection.
      for (const entry of unsupported) {
        if (controller.signal.aborted) {
          cancelled = true
          break
        }
        if (coveredRaw(entry.path)) {
          countSettled(entry.path, entry.name)
          continue
        }
        showProgress(entry.name)
        try {
          await api.fileOp.rm(alias, entry.path, entry.isDir)
          noteRemovedRaw(entry)
        } catch (error) {
          noteFailed(entry, error instanceof Error ? error.message : String(error))
        }
      }
    } catch (error) {
      // Anything the batch runner did not classify still ends the delete as a
      // reported failure instead of an unhandled rejection.
      failed.push(error instanceof Error ? error.message : String(error))
    } finally {
      // Clear the bar before any refresh: the tail below must not look stuck.
      deleteAbort.current = undefined
      setDeleteProgress(undefined)
      setBusy(false)
      transferRef.current = false
    }
    // Drop the removed subtrees from `expanded`/`selected`/`listings` BEFORE the
    // refresh, so no later root re-list asks for a directory that no longer
    // exists (each such request is a business error and a toast).
    forgetPaths(removed)
    // Only the directories a removal actually touched are re-listed — the global
    // write tail (git status + revision bump re-listing every expanded directory)
    // is deliberately not run for a delete.
    const parents = [...new Set(
      [...removed, ...failedPaths].map(path => path.split('/').slice(0, -1).join('/') || '/'),
    )]
    await Promise.all(parents.map(dir => loadDir(dir, true)))
    if (removed.length > 0) {
      // Tell the quick-open index cache that paths on the remote changed.
      noteRemoteWrite()
    }
    // Deleting only ignored paths leaves git status identical, so the read
    // (seconds on a big tree) is skipped; otherwise it is started in the
    // background and the toast does not wait for it.
    const allIgnored = removed.every(path => ignoredByTree(path))
    if (!allIgnored) void refreshGit().catch(() => undefined)
    if (cancelled) {
      const copy = t('files.deleteCancelled')
        .replace('{removed}', String(removed.length))
        .replace('{left}', String(Math.max(0, total - settled)))
      toast(failed.length === 0 ? copy : `${copy}\n${failed.join('\n')}`, failed.length > 0)
      return
    }
    if (failed.length > 0) toast(failed.join('\n'), true)
    else toast(t('files.deleted'))
  }

  /**
   * Classify a drop/paste batch, probing destinations the listing cache
   * has not seen yet (stat per candidate; a failed probe reads as absent
   * and the exec itself reports any real transport problem).
   */
  const planDropTargets = async (sources: readonly string[], intoDir: string) => {
    const listed = rowsOf(intoDir)
    const existing = new Set(listed?.map(entry => entry.name) ?? [])
    // A cached listing can be stale (created externally or by an in-flight
    // upload after it was taken): stat every would-be-ready destination
    // even when listed, then re-classify with the probed names included.
    const firstPass = classifyDropTargets(sources, intoDir, existing)
    await Promise.all(firstPass.ready.map(async item => {
      const name = item.dest.slice(item.dest.lastIndexOf('/') + 1)
      if (existing.has(name)) return
      try {
        await api.fileOp.stat(alias, item.dest)
        existing.add(name)
      } catch { /* absent — the exec will report anything real */ }
    }))
    return classifyDropTargets(sources, intoDir, existing)
  }

  /** Overwrite / skip / cancel for same-name targets; undefined = cancelled. */
  const confirmDropConflicts = async (plan: { conflicts: DropPlanItem[] }): Promise<string | undefined> => {
    const shown = plan.conflicts.slice(0, 5).map(item => baseName(item.dest))
    const extra = plan.conflicts.length - shown.length
    const names = shown.join(', ') + (extra > 0 ? ` +${extra}` : '')
    return choiceDialog({
      title: t('files.dropConflictTitle'),
      text: t('files.dropConflictText').replace('{count}', String(plan.conflicts.length)).replace('{names}', names),
      choices: [
        { id: 'overwrite', label: t('files.overwrite'), danger: true },
        { id: 'skip', label: t('files.skipConflicts') },
      ],
    })
  }
  /**
   * Resolve a classified plan into the items to execute, asking per conflict
   * class: on-disk same-name targets get overwrite/skip/cancel; same-batch
   * collisions (nothing exists on disk yet — one source MUST lose) get
   * keep-first/keep-last/cancel. Undefined = cancelled, nothing executed.
   */
  const resolveDropPlan = async (plan: Awaited<ReturnType<typeof planDropTargets>>): Promise<{
    toRun: DropPlanItem[]
    conflictSkipped: number
    batchDropped: number
  } | undefined> => {
    let toRun = [...plan.ready]
    let conflictSkipped = 0
    if (plan.conflicts.length > 0) {
      const choice = await confirmDropConflicts(plan)
      if (choice === undefined) return undefined
      if (choice === 'overwrite') toRun = [...toRun, ...plan.conflicts]
      else conflictSkipped = plan.conflicts.length
    }
    let batchDropped = 0
    if (plan.batchConflicts.length > 0) {
      const shown = plan.batchConflicts.slice(0, 5).map(item => baseName(item.dest))
      const extra = plan.batchConflicts.length - shown.length
      const names = shown.join(', ') + (extra > 0 ? ` +${extra}` : '')
      const totalColliding = plan.batchConflicts.length + new Set(plan.batchConflicts.map(item => item.dest)).size
      const choice = await choiceDialog({
        title: t('files.dropBatchConflictTitle'),
        text: t('files.dropBatchConflictText').replace('{count}', String(totalColliding)).replace('{names}', names),
        choices: [
          { id: 'keep-first', label: t('files.keepFirst') },
          { id: 'keep-last', label: t('files.keepLast') },
        ],
      })
      if (choice === undefined) return undefined
      const applied = applyBatchWinner(toRun, plan.batchConflicts, choice === 'keep-last' ? 'last' : 'first')
      toRun = applied.toRun
      batchDropped = applied.dropped
    }
    return { toRun, conflictSkipped, batchDropped }
  }

  const doPaste = async (intoDir: string): Promise<void> => {
    const clip = clipboard
    if (clip === undefined || clip.paths.length === 0) return
    // Remote writes are serialized: an upload in flight owns the single
    // abort slot, so no second write batch may start beside it. The slot is
    // only taken once the overwrite decision is in (reads/dialog first).
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    const plan = await planDropTargets(clip.paths, intoDir)
    const failed: string[] = plan.intoSelf.map(source => `${source}: ${t('files.pasteIntoSelf')}`)
    const resolved = await resolveDropPlan(plan)
    if (resolved === undefined) return
    const toRun = resolved.toRun
    const skippedParts: string[] = []
    if (plan.selfSkipped.length > 0) skippedParts.push(t('files.dropSelfSkipped').replace('{count}', String(plan.selfSkipped.length)))
    if (resolved.conflictSkipped > 0) skippedParts.push(t('files.dropConflictsSkipped').replace('{count}', String(resolved.conflictSkipped)))
    if (resolved.batchDropped > 0) skippedParts.push(t('files.dropBatchSkipped').replace('{count}', String(resolved.batchDropped)))
    const skippedNote = skippedParts.length > 0 ? skippedParts.join('\n') : undefined
    if (toRun.length === 0) {
      if (failed.length > 0) toast(failed.join('\n'), true)
      else if (skippedNote !== undefined) toast(skippedNote, false)
      return
    }
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    setBusy(true)
    // Hold the single write slot for the whole batch (see doCreate).
    transferRef.current = true
    /** Cut sources that really moved: their path-indexed state follows them. */
    const moved: Array<{ from: string; to: string }> = []
    // Every attempted cut source (not only confirmed successes): an exec that
    // rejects/times out may still have applied the mv, and refreshing its
    // parent costs one listing while skipping it leaves a ghost row.
    const attempted: Array<{ from: string }> = []
    try {
      for (const item of toRun) {
        if (clip.mode === 'cut') attempted.push({ from: item.source })
        const command = clip.mode === 'copy' ? copyIntoCommand(item.source, intoDir) : moveToCommand(item.source, intoDir)
        try {
          const result = await api.exec(alias, command, 60_000)
          if (!result.success) failed.push(`${baseName(item.source)}: ${result.stderr.trim() || t('files.pasteFailed')}`)
          else if (clip.mode === 'cut') moved.push({ from: item.source, to: item.dest })
        } catch (error) {
          failed.push(`${baseName(item.source)}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      transferRef.current = false
      setBusy(false)
    }
    // A moved source no longer exists at its old path: re-key (rather than drop)
    // its expanded/selected/listing state, exactly like a rename.
    for (const source of moved) movePathIndex(source.from, source.to)
    if (clip.mode === 'cut') setClipboard(undefined)
    await refreshDirs(dirsToRefreshAfterDrop(intoDir, attempted))
    await store.afterWrite()
    const parts = [...failed, ...(skippedNote !== undefined ? [skippedNote] : [])]
    if (parts.length > 0) toast(parts.join('\n'), failed.length > 0)
    else toast(clip.mode === 'copy' ? t('files.copied') : t('files.moved'))
  }

  const doDrop = async (intoDir: string, event: React.DragEvent): Promise<void> => {
    event.preventDefault()
    // Remote writes are serialized: an upload in flight owns the single
    // abort slot, so no second write batch may start beside it.
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    setDropTarget(undefined)
    setDropHint(undefined)
    const sources = dragPaths.current
    dragPaths.current = []
    if (sources.length === 0) return
    // Ctrl/Cmd held at drop = copy; a plain drop moves (the historic gesture).
    const mode = event.ctrlKey || event.metaKey ? 'copy' : 'move'
    const plan = await planDropTargets(sources, intoDir)
    const failed: string[] = plan.intoSelf.map(source => `${baseName(source)}: ${t('files.moveIntoSelf')}`)
    const resolved = await resolveDropPlan(plan)
    if (resolved === undefined) return
    const toRun = resolved.toRun
    const skippedParts: string[] = []
    if (plan.selfSkipped.length > 0) skippedParts.push(t('files.dropSelfSkipped').replace('{count}', String(plan.selfSkipped.length)))
    if (resolved.conflictSkipped > 0) skippedParts.push(t('files.dropConflictsSkipped').replace('{count}', String(resolved.conflictSkipped)))
    if (resolved.batchDropped > 0) skippedParts.push(t('files.dropBatchSkipped').replace('{count}', String(resolved.batchDropped)))
    const skippedNote = skippedParts.length > 0 ? skippedParts.join('\n') : undefined
    if (toRun.length === 0) {
      if (failed.length > 0) toast(failed.join('\n'), true)
      else if (skippedNote !== undefined) toast(skippedNote, false)
      return
    }
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    setBusy(true)
    // Hold the single write slot for the whole batch (see doCreate).
    transferRef.current = true
    const moved: Array<{ from: string; to: string }> = []
    // Attempted (not only confirmed) move sources: a timed-out exec may
    // still have applied the mv; refreshing its parent removes any ghost.
    const attempted: Array<{ from: string }> = []
    try {
      for (const item of toRun) {
        if (mode === 'move') attempted.push({ from: item.source })
        const command = mode === 'copy' ? copyIntoCommand(item.source, intoDir) : moveToCommand(item.source, intoDir)
        try {
          const result = await api.exec(alias, command, 60_000)
          if (!result.success) failed.push(`${baseName(item.source)}: ${result.stderr.trim() || t('files.pasteFailed')}`)
          else if (mode === 'move') moved.push({ from: item.source, to: item.dest })
        } catch (error) {
          failed.push(`${baseName(item.source)}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      transferRef.current = false
      setBusy(false)
    }
    for (const source of moved) movePathIndex(source.from, source.to)
    await refreshDirs(dirsToRefreshAfterDrop(intoDir, attempted))
    await store.afterWrite()
    const parts = [...failed, ...(skippedNote !== undefined ? [skippedNote] : [])]
    if (parts.length > 0) toast(parts.join('\n'), failed.length > 0)
    else toast(mode === 'copy' ? t('files.copied') : t('files.moved'))
  }

  // --------------------------------------------------------------- upload

  /**
   * Take the single write slot and open this batch's abort handle.
   *
   * The handle must exist from the FIRST moment of the batch, not from the
   * first byte: walking a dropped folder tree is the long part of a big drop,
   * and while it ran there was no controller to abort, so the bar's ✕ was dead
   * during exactly the phase that takes minutes (2026-12-02 user report:
   * 拖放很多文件时点 ✕ 取消不掉). `transferRef` is held for the whole walk as
   * well, so a second drop cannot overwrite the handle.
   */
  const beginBatch = (): AbortController | undefined => {
    if (!writeAllowed(transferRef.current)) return undefined
    transferRef.current = true
    const controller = new AbortController()
    uploadAbort.current = controller
    return controller
  }

  /**
   * Release the slot and the handle, but only if THIS batch still owns them.
   *
   * The identity check is load-bearing: `runUpload` releases before its (slow)
   * refresh tail, so by the time the caller's `finally` runs a NEW batch may
   * already hold the slot — a blind `transferRef.current = false` would hand the
   * slot away from a transfer that is still running.
   */
  const endBatch = (controller: AbortController): void => {
    if (uploadAbort.current !== controller) return
    uploadAbort.current = undefined
    transferRef.current = false
  }

  /**
   * Upload one batch into `dir`.
   *
   * The order is deliberate: plan (pure, normalizes every path) → probe the
   * batch for conflicts ONCE → ask once → create directories → send files one
   * by one. Asking per file would be unbearable for a folder drop, and
   * overwriting silently is not an option — a drop onto a source tree must not
   * clobber it without a word.
   *
   * @param dir - absolute remote directory that receives the batch.
   * @param entries - files with paths relative to `dir`.
    * @param batch - the slot/handle the CALLER already owns (see `beginBatch`).
    *   `runUpload` never ACQUIRES it; it does release it, from every exit path,
    *   because by the time it is called the caller has handed ownership over.
    * @param extraDirs - directories the drop walked (keeps empty folders).
    */
  const runUpload = async (
    dir: string,
    entries: DroppedFile[],
    blobs: Map<string, Blob>,
    batch: AbortController,
    extraDirs: string[],
  ): Promise<void> => {
    dropLog('runUpload', { dir, alias, entries: entries.length })
    /** The one exit for "this batch is over, nothing was sent". */
    const finish = (): void => {
      endBatch(batch)
      setUpload(undefined)
      setBusy(false)
    }
    if (alias === '' || dir === '') {
      finish()
      return
    }
    /**
     * The plan runs BEFORE the transfer's own try/finally, so a throw here used
     * to leave the write lock ON: `transferRef` stayed true and the upload bar
     * stayed up, which disables every write entry (new file/folder, upload,
     * paste, and DELETE) with nothing on screen explaining why — and it stayed
     * that way until the page was reloaded. Release the lock on the way out so a
     * bad batch is a toast, not a permanently greyed-out menu.
     */
    let plan: ReturnType<typeof withDroppedDirs>
    try {
      plan = withDroppedDirs(planUpload(entries), extraDirs)
    } catch (error) {
      finish()
      toast(error instanceof Error ? error.message : String(error), true)
      return
    }
    dropLog('plan', { files: plan.files.length, dirs: plan.dirs.length, skipped: plan.skipped.length })
    if (plan.files.length === 0 && plan.dirs.length === 0) {
      if (plan.skipped.length > 0) toast(t('files.uploadSkipped'), true)
      finish()
      return
    }
    const remoteOf = (rel: string): string => joinAbs(dir, rel)

    // The cancel handle exists for the WHOLE batch, not just the transfer: the
    // conflict prompt is a modal that can sit unanswered, the probe ahead of it
    // is one round trip per file, and every loop below re-tests it. It is owned
    // by the caller (`beginBatch`), so ✕ works from the walk onward.
    const controller = batch
    const aborted = (): boolean => controller.signal.aborted

    // Conflict probe: one stat per file, bounded concurrency (a folder drop can
    // hold thousands of files and the host has a channel ceiling). Every probe is
    // deadline-guarded: a wedged host turned this into a silent, unbounded wait
    // (the bar sat at "正在读取拖放内容…" with nothing happening). A timeout counts
    // as "no conflict", so the upload still proceeds and the route's own 409 is
    // the backstop.
    const conflicts: string[] = []
    const probe = async (rel: string): Promise<boolean> => {
      try {
        const result = await withDeadline(api.fileOp.stat(alias, remoteOf(rel)), PROBE_DEADLINE_MS, 'stat')
        return result !== undefined
      } catch {
        return false
      }
    }
    for (let index = 0; index < plan.files.length; index += 16) {
      // One round trip per file means the probe alone is minutes for a big
      // folder: a cancel that is only tested after it cannot be the answer.
      if (aborted()) break
      const slice = plan.files.slice(index, index + 16)
      const flags = await Promise.all(slice.map(file => probe(file.rel)))
      for (let offset = 0; offset < flags.length; offset += 1) {
        const file = slice[offset]
        if (flags[offset] === true && file !== undefined) conflicts.push(file.rel)
      }
    }
    dropLog('probe-done', { conflicts: conflicts.length, planned: plan.files.length })
    if (aborted()) {
      finish()
      toast(`${t('files.uploadAbort')}: 0/${plan.files.length}`, false)
      return
    }
    let overwrite = false
    if (conflicts.length > 0) {
      // Name the wait in the bar: an unanswered modal behind a bar that still
      // says "reading…" is indistinguishable from a dead drop zone.
      setUpload({ phase: 'waiting', done: 0, total: plan.files.length, name: `${conflicts.length}`, loaded: 0, size: 0 })
      const ok = await Promise.race([
        confirmDialog({
          title: t('files.uploadConflict'),
          text: conflicts.slice(0, 8).join('\n') + (conflicts.length > 8 ? `\n… (${conflicts.length})` : ''),
          okText: t('files.overwrite'),
        }),
        new Promise<boolean>((resolve) => {
          if (controller.signal.aborted) {
            resolve(false)
            return
          }
          controller.signal.addEventListener('abort', () => resolve(false), { once: true })
        }),
      ])
      if (!ok) {
        // ✕ during the prompt (or a dismissed modal) ends the batch here.
        finish()
        return
      }
      overwrite = true
    }

    setBusy(true)
    const failed: string[] = []
    const touched = new Set<string>([dir])
    let sent = 0
    let cancelled = false
    try {
      for (const sub of plan.dirs) {
        if (controller.signal.aborted) break
        try {
          await api.fileOp.mkdir(alias, remoteOf(sub))
          touched.add(remoteOf(sub).split('/').slice(0, -1).join('/') || '/')
        } catch (error) {
          // A failed mkdir only matters if a file below it also fails; keep the
          // message for the summary instead of aborting the whole batch.
          failed.push(`${sub}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const total = plan.files.filter(file => blobs.has(file.rel)).length
      for (const file of plan.files) {
        if (controller.signal.aborted) break
        const blob = blobs.get(file.rel)
        if (blob === undefined) {
          dropLog('missing-blob', { rel: file.rel, keys: [...blobs.keys()].slice(0, 5) })
          continue
        }
        dropLog('upload-file', { rel: file.rel, blobSize: blob.size, overwrite })
        const known = blob.size > 0 ? blob.size : (file.size > 0 ? file.size : 0)
        setUpload({ phase: 'uploading', done: sent, total, name: file.rel, loaded: 0, size: known })
        try {
          await uploadFile({
            alias,
            path: remoteOf(file.rel),
            blob,
            overwrite,
            signal: controller.signal,
            // Byte-level progress is not decoration: this host moves ~9 MB/s,
            // so a large log is a MINUTES-long transfer and a count-only bar
            // reads as a hang.
            onProgress: (progress) => {
              setUpload({
                phase: 'uploading',
                done: sent,
                total,
                name: file.rel,
                loaded: progress.loaded,
                size: progress.total > 0 ? progress.total : known,
              })
            },
          })
          const parent = remoteOf(file.rel).split('/').slice(0, -1).join('/') || '/'
          touched.add(parent)
        } catch (error) {
          if (controller.signal.aborted) {
            cancelled = true
            break
          }
          failed.push(`${file.rel}: ${error instanceof Error ? error.message : String(error)}`)
        }
        sent += 1
      }
    } finally {
      cancelled = cancelled || controller.signal.aborted
      // Clear the bar BEFORE any refresh. `afterWrite()` runs a full git status,
      // which takes ~60 s on this tree; keeping the bar up through it made a
      // finished (or cancelled) upload look stuck and made ✕ look dead.
      endBatch(controller)
      setUpload(undefined)
      setBusy(false)
    }
    // Refresh the listings the batch touched — cheap SFTP lists — and let the
    // git panel update in the background instead of gating the UI on it.
    await refreshDirs([...touched])
    void store.afterWrite()
    if (cancelled) {
      toast(`${t('files.uploadAbort')}: ${sent}/${plan.files.length}`, false)
      return
    }
    if (failed.length > 0) toast(failed.join('\n'), true)
    else toast(`${t('files.uploaded')} ${plan.files.length}`)
  }

  /** Turn a DataTransfer into relative file paths (folder drops included). */
  const uploadFromDataTransfer = useCallback(async (dir: string, transfer: DataTransfer): Promise<void> => {
    // The slot and the abort handle are taken BEFORE the tree walk. Walking a
    // big folder is the longest phase of a big drop and it used to run with no
    // controller at all, so ✕ did nothing for exactly that time (2026-12-02).
    // Past this line the batch owns the write slot until it returns.
    const batch = beginBatch()
    if (batch === undefined) {
      toast(t('files.transferBusy'), true)
      return
    }
    const controller = batch
    // Acknowledge the drop IMMEDIATELY. Walking a folder tree can take a while,
    // and before this line the panel showed nothing at all until the first byte
    // was sent — indistinguishable from a dead drop zone.
    setUpload({ phase: 'preparing', done: 0, total: 0, name: '', loaded: 0, size: 0 })
    /** ✕ during any phase ends the batch without an upload. */
    const abortBatch = (): void => {
      endBatch(controller)
      setUpload(undefined)
      setBusy(false)
      toast(t('files.uploadAbort'), false)
    }
    const plain = [...transfer.files]
    /** Flat fallback: real drags always populate `files`, folder structure or not. */
    const uploadPlain = async (): Promise<void> => {
      if (plain.length === 0) {
        endBatch(controller)
        setUpload(undefined)
        // Neither entries NOR files is the one case that used to do nothing at
        // all — no bar, no error, no trace (2026-10-20). Say so instead.
        toast(`${t('files.uploadSkipped')} (${[...transfer.types].join(',')})`, true)
        return
      }
      const blobs = new Map<string, Blob>(plain.map(file => [file.name, file]))
      await runUpload(dir, plain.map(file => ({ rel: file.name, size: file.size })), blobs, controller, [])
    }
    /**
     * The walk finished cleanly: hand the LIVE batch (slot + handle) to
     * `runUpload`, which owns releasing it from here. `finally` must not touch
     * it after that, or it would race a transfer that is still sending.
     */
    let handedOff = false

    try {
      const items = [...transfer.items]
      const entries: EntryLike[] = []
      for (const item of items) {
        // `webkitGetAsEntry` is the only way to see a dropped FOLDER's contents;
        // `files` flattens it to nothing useful.
        const handle = item as DataTransferItem & { webkitGetAsEntry?: () => EntryLike | null }
        const entry = handle.webkitGetAsEntry?.()
        if (entry !== null && entry !== undefined) entries.push(entry)
      }
      dropLog('transfer', { entries: entries.length, files: plain.length })
      if (entries.length > 0) {
        try {
          const collected = await collectDroppedFiles(entries, controller.signal)
          dropLog('collected', { files: collected.files.length, dirs: collected.dirs.length })
          if (collected.files.length > 0 || plain.length === 0) {
            const blobs = new Map<string, Blob>(collected.files.map(file => [file.rel, file.blob]))
            handedOff = true
            await runUpload(dir, collected.files.map(file => ({ rel: file.rel, size: file.size })), blobs, controller, collected.dirs)
            return
          }
          // The walk produced no files even though the drag carried some: fall
          // through to the flat list rather than doing nothing.
          dropLog('walk-empty', { entries: entries.length })
        } catch (error) {
          // A cancel is NOT a walk failure: falling back to the flat list here
          // would start uploading right after the user pressed ✕.
          if (controller.signal.aborted) {
            abortBatch()
            return
          }
          // The entry API is best-effort: a browser that never answers it must not
          // cost the user the upload. Log it, then use the flat list.
          dropLog('walk-failed', String(error))
        }
      }
      handedOff = true
      await uploadPlain()
    } finally {
      // Every path that did NOT reach `runUpload` releases here — cancellation,
      // an alias/root that vanished, or a throw. (An aborted batch that did hand
      // off released inside `runUpload`, and `endBatch` would be a no-op anyway
      // once a newer batch took the slot.)
      if (!handedOff) {
        endBatch(controller)
        setUpload(undefined)
        setBusy(false)
      }
    }
    // `runUpload` is redefined on every render; routing through the latest one
    // keeps the capture listeners attached once per binding instead of being
    // torn down and rebuilt on every keystroke.
  }, [alias, root, refreshDirs, store, t])

  // ------------------------------------------------------------- compress

  /**
   * Compress the selection into one `.tar.gz` beside it.
   *
   * The host picks the name (never replacing an existing archive) and answers
   * with it, so the toast can say WHERE the result went — an operation that
   * produces a file the user cannot find is indistinguishable from one that
   * silently failed.
   */
  const runCompress = async (paths: string[]): Promise<void> => {
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    transferRef.current = true
    setBusy(true)
    setCompressPhase('compress')
    try {
      const result = await api.compress(alias, paths.length === 1 ? (paths[0] as string) : paths)
      toast(t('compress.done').replace('{name}', result.archive.split('/').slice(-1)[0] ?? result.archive))
      // The archive's parent is the selection's parent: re-list it so the new
      // file appears without a manual refresh.
      const parent = (paths[0] ?? '').replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/'
      await refreshDirs([parent])
    } catch (error) {
      toast(t('compress.failed').replace('{error}', error instanceof Error ? error.message : String(error)), true)
    } finally {
      transferRef.current = false
      setCompressPhase(undefined)
      setBusy(false)
    }
  }

  /**
   * Pack the selection on the remote host, download that one archive, then
   * delete the temporary remote copy.
   *
   * The compress phase reuses `runCompress`'s slot/bar/toast shape, but the
   * slot is released before the download starts: the save dialog and the
   * transfer can sit for minutes (and run on in the DownloadDock after this
   * panel hides), and they must not hold the single write slot meanwhile.
   * Only a `done` dock task proves the bytes landed locally, so only then is
   * the temp archive removed — a failed/cancelled/handed-off task keeps it
   * (deleting under a browser-owned transfer could pull the file away
   * mid-fetch), and a failed delete only warns: the download already won.
   */
  const runPackDownload = async (paths: string[]): Promise<void> => {
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    transferRef.current = true
    setBusy(true)
    setCompressPhase('compress')
    let archive: string | undefined
    try {
      const result = await api.compress(alias, paths)
      archive = result.archive
    } catch (error) {
      toast(t('compress.failed').replace('{error}', error instanceof Error ? error.message : String(error)), true)
      return
    } finally {
      transferRef.current = false
      setCompressPhase(undefined)
      setBusy(false)
    }
    if (archive === undefined) return
    const taskId = startDownload(alias, archive, {
      name: archive.split('/').slice(-1)[0] ?? archive,
      directory: false,
    })
    const status = await waitDownloadSettled(taskId)
    if (status === 'done') {
      try {
        await api.fileOp.rm(alias, archive, false)
      } catch (error) {
        console.warn('[dsh-remote-vs] packed download temp archive cleanup failed:', error)
      }
    }
    // The temp archive sits in the listing while the download runs and stays
    // there on any non-done outcome: refresh the parent either way, so a
    // deleted archive leaves no ghost row and a retained one is visible
    // (and deletable) instead of hiding until a manual refresh.
    const parent = archive.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/'
    try {
      await refreshDirs([parent])
    } catch (error) {
      console.warn('[dsh-remote-vs] packed download listing refresh failed:', error)
    }
  }

  /** Extract one remote `.tar.gz` into the directory beside it. */
  const runExtract = async (archivePath: string): Promise<void> => {
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    transferRef.current = true
    setBusy(true)
    setCompressPhase('extract')
    try {
      /**
       * The destination is the HOST's derivation, never a second one computed
       * here.
       *
       * A client-side copy drifted from `extractDirOf` on edge names (`..tar.gz`
       * produced `/..` here and `extracted` there), so the confirmation could
       * name one directory while the extraction wrote into another. One
       * derivation, asked for explicitly.
       */
      const target = await api.extractTarget(alias, archivePath)
      /**
       * A failed stat is NOT "the directory does not exist": only a definitive
       * no-such-file answer means absent. A timeout, a dead link or a
       * permission failure aborts instead of skipping the type check and the
       * confirmation below.
       */
      let destination: RemoteFileEntry | undefined
      try {
        destination = await api.fileOp.stat(alias, target)
      } catch (error) {
        if (!isMissingExtractDestination(error)) throw error
      }
      let confirmExisting = false
      if (destination !== undefined) {
        const verdict = extractDestinationVerdict(destination)
        if (verdict === 'refuse-symlink') {
          throw new Error(`refusing to extract into a symbolic link: ${target}`)
        }
        if (verdict === 'refuse-other') {
          throw new Error(`extraction destination is not a directory: ${target}`)
        }
        // A real directory: the existing confirmation. `confirm: true` tells
        // the host the user agreed; the host re-inspects the destination on
        // that second request too (a link swapped in meanwhile is refused).
        const ok = await confirmDialog({
          title: t('extract.confirm'),
          text: target,
          okText: t('extract.menu'),
        })
        if (!ok) return
        confirmExisting = true
      }
      const result = await api.extract(alias, archivePath, confirmExisting ? { confirm: true } : {})
      toast(t('extract.done').replace('{dir}', result.into.split('/').slice(-1)[0] ?? result.into))
      const parent = archivePath.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/'
      await refreshDirs([parent])
    } catch (error) {
      toast(t('extract.failed').replace('{error}', error instanceof Error ? error.message : String(error)), true)
    } finally {
      transferRef.current = false
      setCompressPhase(undefined)
      setBusy(false)
    }
  }

  // ------------------------------------------------------ send to another host

  /** Abort handle for the cross-host copy in flight (the bar's ✕). */
  const transferAbort = useRef<AbortController | undefined>(undefined)

  /**
   * Send the captured selection to `target`, showing live progress.
   *
   * The conflict question is asked ONCE for the whole batch, exactly like the
   * folder-upload path: probing per file would be unbearable for a tree, and
   * overwriting without asking is not an option — the destination belongs to a
   * different machine and may be somebody's live tree.
   */
  const runTransfer = async (
    sources: Array<{ path: string; isDir: boolean }>,
    target: TransferTarget,
  ): Promise<void> => {
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    transferRef.current = true
    const controller = new AbortController()
    transferAbort.current = controller
    setBusy(true)
    setTransferProgress({ host: target.alias, files: 0, total: 0, current: '', bytes: 0, bytesPlanned: 0, rate: 0 })
    const send = (overwrite: boolean) => api.transfer(
      {
        sourceAlias: alias,
        targetAlias: target.alias,
        into: target.path,
        sources,
        ...(overwrite ? { overwrite: true } : {}),
      },
      {
        signal: controller.signal,
        onProgress: (progress) => {
          setTransferProgress({
            host: target.alias,
            files: progress.files,
            total: progress.filesPlanned,
            current: progress.current,
            bytes: progress.bytes,
            bytesPlanned: progress.bytesPlanned,
            rate: progress.rate,
          })
        },
      },
    )
    try {
      // First pass WITHOUT overwrite consent: the host refuses a taken name rather
      // than clobbering it, and reports every one of them. That report is the only
      // honest basis for the question below.
      let result = await send(false)
      if (result.skipped > 0) {
        // Raced with the abort handle, exactly like the upload path: an
        // unanswered modal behind a bar that still says "sending…" is
        // indistinguishable from a dead dialog, and answering it AFTER pressing ✕
        // used to start a second transfer the user had already cancelled.
        const ok = await Promise.race([
          confirmDialog({
            title: t('transfer.confirm'),
            // The skipped paths, not `failed`: a taken name is the question, not
            // an error (see the note in `transferBetween`).
            text: `${t('transfer.skipped').replace('{count}', String(result.skipped))}\n${result.skippedPaths.slice(0, 8).join('\n')}`,
            okText: t('transfer.overwrite'),
            cancelText: t('transfer.skip'),
          }),
          new Promise<boolean>((resolve) => {
            if (controller.signal.aborted) {
              resolve(false)
              return
            }
            controller.signal.addEventListener('abort', () => resolve(false), { once: true })
          }),
        ])
        // Re-checked after the race: the modal may have resolved `true` in the
        // same tick the abort landed.
        if (controller.signal.aborted) return
        if (ok) {
          // Second pass WITH consent. Files that already landed are re-sent: the
          // batch is not resumable, and re-sending a copied file is at worst
          // wasted work while skipping one would report a false success.
          result = await send(true)
        }
      }
      const dereferenced = result.dereferencedLinks ?? []
      const dereferencedNote = dereferenced.length > 0
        ? `\n${t('transfer.dereferencedLinks').replace('{count}', String(dereferenced.length))}\n${dereferenced.slice(0, 8).join('\n')}`
        : ''
      if (result.failed.length > 0) {
        toast(`${t('transfer.done')
          .replace('{files}', String(result.files))
          .replace('{dirs}', String(result.dirs))}\n${result.failed.slice(0, 8).join('\n')}${dereferencedNote}`, true)
        return
      }
      toast(`${t('transfer.done')
        .replace('{files}', String(result.files))
        .replace('{dirs}', String(result.dirs))}${dereferencedNote}`, dereferencedNote !== '')
    } catch (error) {
      // Either the ✕ was pressed (our own abort) or the HOST decided the batch
      // was cancelled (its `cancelled` frame, which arrives as an AbortError).
      // Both are the user's own answer and must not read as a failure.
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        toast(t('files.uploadAbort'), false)
        return
      }
      toast(error instanceof Error ? error.message : String(error), true)
    } finally {
      if (transferAbort.current === controller) transferAbort.current = undefined
      transferRef.current = false
      setTransferProgress(undefined)
      setBusy(false)
    }
  }

  /** True when the drag carries OS files rather than one of our own rows. */
  const isFileDrag = (transfer: DataTransfer | null): boolean =>
    transfer !== null && [...transfer.types].includes('Files')

  const handleDrop = (dir: string, event: React.DragEvent): void => {
    if (!isFileDrag(event.dataTransfer)) return
    // Remote writes are serialized: an upload in flight owns the single
    // abort slot, so no second write batch may start beside it.
    if (!writeAllowed(transferRef.current)) {
      toast(t('files.transferBusy'), true)
      return
    }
    event.preventDefault()
    event.stopPropagation()
    setDropTarget(undefined)
    setDropHint(undefined)
    const transfer = event.dataTransfer
    void uploadFromDataTransfer(dir, transfer).catch((error: unknown) => {
      toast(error instanceof Error ? error.message : String(error), true)
    })
  }

  /**
   * Where a drop lands: the row under the pointer, else the workspace root.
   *
   * Reads the `data-rvs-*` attributes rather than React state so the capture
   * listeners below (which run OUTSIDE React's tree) resolve the same target.
   */
  const dropDirFromEvent = (event: DragEvent | Event): string => {
    const point = pointerOf(event)
    // `elementsFromPoint` rather than `event.target`: the DSH shell paints a
    // full-screen "拖动到此处即可添加" overlay over the whole window during a file
    // drag, so the event target is that overlay, NOT the row underneath it. The
    // hit stack still contains our row, so walk it.
    if (point !== undefined) {
      for (const element of document.elementsFromPoint(point.x, point.y)) {
        const row = element.closest('[data-rvs-path]')
        if (row === null) continue
        const hit = row.getAttribute('data-rvs-path') ?? ''
        if (hit === '') continue
        return row.getAttribute('data-rvs-dir') === '1' ? hit : (hit.split('/').slice(0, -1).join('/') || '/')
      }
    }
    const target = event.target
    const element = target instanceof Element ? target.closest('[data-rvs-path]') : null
    const path = element?.getAttribute('data-rvs-path') ?? ''
    if (path === '') return root
    if (element?.getAttribute('data-rvs-dir') === '1') return path
    return path.split('/').slice(0, -1).join('/') || '/'
  }

  // The drop zone defends itself on WINDOW CAPTURE (window runs before document).
  //
  // `dsh-client-ui-attachment` (and dsh-client-ui-workspace) install their own
  // document-level dragover/drop listeners. The attachment one sets
  // `dataTransfer.dropEffect = canAcceptDrop ? 'copy' : 'none'`, and since it runs
  // AFTER our React handler it overwrote our effect with 'none' — the browser
  // then cancels the drop outright and no `drop` event ever reaches the tree
  // (2026-10-20 user report: "拖拽上传也不生效"). Taking the event in the capture
  // phase makes this pane's verdict final; drags outside it (the chat composer)
  // are untouched. Window capture outranks the document-level handlers other
  // plugins install (dsh-client-ui-attachment, dsh-client-ui-workspace, and a
  // file-upload plugin that calls stopPropagation), whose registration order we
  // cannot control.)
  useEffect(() => {
    const pane = treeRef.current
    if (pane === null) return
    /**
     * Decide by POINTER POSITION, not by `event.target`.
     *
     * The chat composer paints a full-screen "拖动到此处即可添加" overlay during any
     * file drag, so a real drop's target is that overlay — outside this pane —
     * and a target test silently disowns every real drag while still passing in
     * tests that dispatch events at a row (2026-10-20, overlay screenshot).
     */
    const overPane = (event: DragEvent): boolean => {
      const point = pointerOf(event)
      if (point === undefined) return false
      const rect = pane.getBoundingClientRect()
      return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom
    }
    /** Take the event away from the composer's document-level handlers. */
    const claim = (event: DragEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
    }
    /** The row under the pointer (`data-rvs-*`), or undefined over bare pane. */
    const hoverRowOf = (event: DragEvent): { path: string; isDir: boolean } | undefined => {
      const point = pointerOf(event)
      if (point === undefined) return undefined
      for (const element of document.elementsFromPoint(point.x, point.y)) {
        const row = element.closest('[data-rvs-path]')
        if (row === null) continue
        const path = row.getAttribute('data-rvs-path') ?? ''
        if (path === '') continue
        return { path, isDir: row.getAttribute('data-rvs-dir') === '1' }
      }
      return undefined
    }
    /**
     * The DIRECTORY row under the pointer, or undefined (spring-loading only).
     *
     * A FILE row answers undefined: a drop there lands in its parent directory,
     * which is already open.
     */
    const hoverDirOf = (event: DragEvent): string | undefined => {
      const row = hoverRowOf(event)
      return row !== undefined && row.isDir ? row.path : undefined
    }
    /**
     * Announce where the drag will land.
     *
     * The hint used to be pinned to `root`, which is exactly the bug this
     * replaces (2026-12-02: 拖到子目录时提示仍显示根目录). The capture listener
     * calls `stopPropagation()`, so the row's own React `onDragOver` NEVER runs
     * for an OS-file drag; the capture path is the only place that can name the
     * row, and it already resolves it for spring-loading. The hint is the same
     * pair the hand-written row/drop code used: the ROW for the highlight
     * (`dropTarget`) and the DIRECTORY it actually lands in (`dropHint`), which
     * differ on a file row.
     */
    const showLanding = (event: DragEvent): void => {
      const row = hoverRowOf(event)
      if (row === undefined) {
        setDropTarget(root)
        setDropHint(root)
        return
      }
      setDropTarget(row.path)
      setDropHint(row.isDir ? row.path : (row.path.split('/').slice(0, -1).join('/') || '/'))
    }
    /**
     * Feed the spring-load expander from an OS-file drag.
     *
     * `dragover` fires continuously while the pointer rests, which is exactly
     * the signal the expander wants: it ignores a repeat for the row already
     * counting down and only restarts when the pointer moves to another row.
     * RESET rather than `leave` on a file row or the pane background: the
     * pointer left the candidate and there is no path to name it by here.
     */
    const trackHover = (event: DragEvent): void => {
      const dir = hoverDirOf(event)
      if (dir !== undefined && !expandedRef.current.has(dir)) dragExpand.current?.hover(dir)
      else dragExpand.current?.reset()
    }
    const onDragEnter = (event: DragEvent): void => {
      if (!isFileDrag(event.dataTransfer) || !overPane(event)) return
      claim(event)
      showLanding(event)
      trackHover(event)
    }
    const onDragOver = (event: DragEvent): void => {
      if (!isFileDrag(event.dataTransfer) || !overPane(event)) return
      claim(event)
      showLanding(event)
      trackHover(event)
    }
    const onDrop = (event: DragEvent): void => {
      // The gesture is over whichever way it ends: no spring-load may fire
      // after the drop it was preparing for.
      dragExpand.current?.reset()
      dropLog('drop', {
        types: event.dataTransfer === null ? null : [...event.dataTransfer.types],
        overPane: overPane(event),
        target: (event.target as Element | null)?.className?.toString().slice(0, 40) ?? null,
        items: event.dataTransfer === null ? 0 : event.dataTransfer.items.length,
        files: event.dataTransfer === null ? 0 : event.dataTransfer.files.length,
      })
      if (!isFileDrag(event.dataTransfer) || !overPane(event)) return
      const transfer = event.dataTransfer
      if (transfer === null) return
      claim(event)
      const dir = dropDirFromEvent(event)
      setDropTarget(undefined)
      setDropHint(undefined)
      void uploadFromDataTransfer(dir, transfer).catch((error: unknown) => {
        toast(error instanceof Error ? error.message : String(error), true)
      })
    }
    const onDragLeave = (event: DragEvent): void => {
      // Two different events share this name, and only the first is a leave:
      //  - the pointer moved to another element (relatedTarget is set). The
      //    shell's drag overlay fires these for unrelated targets and they used
      //    to clear the hint mid-drag, so they are ignored.
      //  - the drag ENDED without a drop (Esc, or a drop refused elsewhere)
      //    while the pointer is still inside the pane: overPane() is true and
      //    relatedTarget is null. A drag that started in ANOTHER document (the
      //    OS file manager) never sends `dragend` here — its source node is not
      //    in this document — so this is the ONLY event that can end that
      //    gesture, and it must clear the countdown (otherwise the folder opens
      //    650 ms after the user cancelled).
      if (overPane(event) && event.relatedTarget !== null) return
      dragExpand.current?.reset()
      setDropTarget(undefined)
      setDropHint(undefined)
    }
    /**
     * The end of a drag whose SOURCE is in this document (our tree rows): a
     * drop, Esc, or a drop outside the pane. OS-file drags end in
     * `onDragLeave` instead (see there). Clearing `dragPaths` matters because a
     * cancelled move leaves the old selection in it, and the next drag would
     * then treat a stale row as its move source.
     */
    const onDragEnd = (): void => {
      cancelSectionSpring()
      dragExpand.current?.reset()
      dragPaths.current = []
      setDropTarget(undefined)
      setDropHint(undefined)
    }
    window.addEventListener('dragenter', onDragEnter, true)
    window.addEventListener('dragover', onDragOver, true)
    window.addEventListener('drop', onDrop, true)
    window.addEventListener('dragleave', onDragLeave, true)
    window.addEventListener('dragend', onDragEnd, true)
    return () => {
      cancelSectionSpring()
      dragExpand.current?.reset()
      window.removeEventListener('dragenter', onDragEnter, true)
      window.removeEventListener('dragover', onDragOver, true)
      window.removeEventListener('drop', onDrop, true)
      window.removeEventListener('dragleave', onDragLeave, true)
      window.removeEventListener('dragend', onDragEnd, true)
    }
    // `uploadFromDataTransfer` closes over the current alias/root/plan state, so
    // the listeners are re-attached whenever that identity would change.
  }, [root, alias, uploadFromDataTransfer])

  // ------------------------------------------------------------- download

  /**
   * Download one remote file, or one directory as a `.tar.gz`.
   *
   * Everything after the click (stat preflight, save dialog, progress, cancel,
   * completion/failure) lives in `downloads.ts`, so the transfer keeps running
   * when this panel is hidden or unmounted.
   */
  const downloadEntry = (entry: RemoteFileEntry): void => {
    startDownload(alias, entry.path, { name: entry.name, directory: entry.isDir })
  }

  // ---------------------------------------------------------- context menu

  /**
   * Begin inline creation in `dir`.
   *
   * The create row is rendered only under an EXPANDED directory (the flat row
   * builder walks expanded nodes), so asking for "New file" on a collapsed
   * folder used to set state nobody could see — the menu looked dead until the
   * user expanded it by hand. Expand (and list) the target first.
   */
  const startCreate = useCallback((dir: string, kind: 'file' | 'folder'): void => {
    if (dir !== '' && dir !== root && !expanded.has(dir)) {
      setExpanded(prev => new Set(prev).add(dir))
      void loadDir(dir)
    }
    setCreating({ dir, kind })
  }, [root, expanded, loadDir])

  const openMenu = (event: React.MouseEvent, entry: RemoteFileEntry | undefined, opts?: { dirOverride?: string }): void => {
    event.preventDefault()
    event.stopPropagation()
    /** One write batch at a time (see `anyWriteBusy`). */
    const transferBusy = writeBusy
    if (entry !== undefined && !selected.has(entry.path)) {
      setSelected(new Set([entry.path]))
      setAnchor(entry.path)
    }
    // Both of these were nested ternaries — the project's own review checklist
    // forbids them, and they sat exactly where the multi-select / context-menu
    // semantics are decided, which is the worst place to make a reader decode
    // a two-level conditional.
    const multi = entry !== undefined && selected.has(entry.path) && selected.size > 1
    const targets = entry === undefined ? [] : (multi ? selectedEntries : [entry])
    let dir = opts?.dirOverride ?? root
    if (entry !== undefined) {
      dir = entry.isDir ? entry.path : (entry.path.split('/').slice(0, -1).join('/') || '/')
    }
    const entries: MenuEntry[] = [
      { label: t('files.newFile'), onSelect: () => startCreate(dir, 'file'), disabled: transferBusy },
      { label: t('files.newFolder'), onSelect: () => startCreate(dir, 'folder'), disabled: transferBusy },
      {
        label: t('files.uploadFile'),
        onSelect: () => {
          uploadInto.current = dir
          filePicker.current?.click()
        },
        disabled: transferBusy,
      },
      {
        label: t('files.uploadFolder'),
        onSelect: () => {
          uploadInto.current = dir
          folderPickerHandle.current?.click()
        },
        disabled: transferBusy,
      },
      {
        label: t('files.pasteHere'),
        onSelect: () => { void doPaste(dir) },
        disabled: clipboard === undefined || transferBusy,
        hint: clipboard === undefined ? undefined : `${clipboard.paths.length}`,
      },
    ]
    if (entry !== undefined) {
      // Archives/compiled artifacts get no plain "open" (a click must not
      // jump into the editor for them); the force-open below covers them.
      if (entry.isDir || !isNonTextFile(entry.path)) {
        entries.push({ label: t('files.open'), onSelect: () => openEntry(entry), separated: true })
      }
      if (!entry.isDir && !isNonTextFile(entry.path)) {
        // 「在悬浮编辑器中打开」: the editor surface floats above the app shell,
        // above whatever conversation view is selected. Disabled only when the
        // host has no frame-wide overlay slot to host the window (see
        // `FloatingEditorWindow`'s availability handshake).
        //
        // Deliberately opens the FILE, not the working-tree diff the adjacent
        // "Open" entry may choose for a changed file: this is the editor, and a
        // diff is not an editing surface (SCM's own entry keeps the diff
        // semantics because that list is about changes).
        entries.push({
          label: t('files.openInFloat'),
          onSelect: () => { store.openInFloatEditor(entry.path) },
          disabled: !store.floatAvailable,
        })
      }
      if (!entry.isDir && (isPreviewOnlyFile(entry.path) || isNonTextFile(entry.path) || needsContentProbe(entry.path))) {
        entries.push({ label: t('files.openAsText'), onSelect: () => store.openFile(entry.path) })
      }
      // "Find in Folder…" (VS Code's explorer entry): scope the content search
      // to this directory — or to the file's own directory when a file is the
      // target — and jump to the search panel.
      entries.push({
        label: t('files.findInFolder'),
        onSelect: () => store.requestSearch({ mode: 'content', scope: dir }),
      })
      // 「在终端中打开」on a DIRECTORY. `dir` is already the folder a terminal
      // should land in (the row itself for a directory); `store.openTerminalAt`
      // switches to the terminal page and the panel types a quoted `cd` once the
      // PTY is ready — the alias travels inside the request, so the new tab
      // opens on the host this path belongs to. Directories only: "here" is the
      // folder, and the parent of a file is what "Find in Folder…" already covers.
      if (entry.isDir) {
        entries.push({ label: t('files.openInTerminal'), onSelect: () => { store.openTerminalAt(dir) } })
      }
      if (!entry.isDir) {
        entries.push({ label: t('files.searchNameHere'), onSelect: () => store.requestSearch({ mode: 'name', scope: dir }) })
      }
      if (targets.length === 1) {
        entries.push({ label: t('files.rename'), onSelect: () => setRenaming(entry.path), disabled: transferBusy })
      }
      entries.push({ label: t('files.copy'), onSelect: () => { setClipboard({ paths: targets.map(item => item.path), mode: 'copy' }); toast(t('files.copiedClipboard')) } })
      entries.push({ label: t('files.cut'), onSelect: () => { setClipboard({ paths: targets.map(item => item.path), mode: 'cut' }); toast(t('files.cutClipboard')) } })
      entries.push({
        label: t('files.delete') + (targets.length > 1 ? ` (${targets.length})` : ''),
        onSelect: () => { void doDelete(targets) },
        danger: true,
        disabled: transferBusy,
      })
      entries.push({ label: t('files.copyRel'), onSelect: () => { void copyText(targets.map(item => repoRelative(repoRoot, item.path) || item.path).join('\n')); toast(t('files.copiedClipboard')) }, separated: true })
      entries.push({ label: t('files.copyAbs'), onSelect: () => { void copyText(targets.map(item => item.path).join('\n')); toast(t('files.copiedClipboard')) } })
      entries.push({
        label: t('files.download') + (targets.length > 1 ? ` (${targets.length})` : ''),
        onSelect: () => {
          if (targets.length === 1) {
            downloadEntry(entry)
            return
          }
          if (targets.length > MAX_SELECTION_DOWNLOAD) {
            toast(t('downloads.tooMany'), true)
            return
          }
          // One archive for the whole selection: the user answers ONE save
          // dialog instead of one per entry, and mixed files/directories work.
          startSelectionDownload(alias, targets.map(item => item.path))
        },
      })
      // 「发送到已绑定主机…」: copy the selection to another host's directory,
      // remote→remote. Disabled when there is nowhere to send to (a single-host
      // setup) or when a write batch already owns the slot — the same single
      // transfer slot uploads and deletes use.
      entries.push({
        label: t('transfer.menu') + (targets.length > 1 ? ` (${targets.length})` : ''),
        onSelect: () => {
          setTransferRequest({
            sources: targets.map(item => ({ path: item.path, isDir: item.isDir })),
            label: targets.length === 1
              ? targets[0]?.path ?? ''
              : t('transfer.title') + ` (${targets.length})`,
          })
        },
        // Disabled with nowhere to send to: opening a dialog that can only say
        // "no other host" costs the user a click to learn what the menu could
        // have said by being greyed out.
        disabled: transferBusy || store.hosts.every(host => host.alias === alias),
      })
      // 「压缩」: ONE archive from the selection, created on the remote host.
      // Offered for files and directories alike (tar takes either).
      entries.push({
        label: targets.length > 1 ? t('compress.menuMulti') : t('compress.menu'),
        onSelect: () => { void runCompress(targets.map(item => item.path)) },
        // Nothing selected (a right-click on the empty area) has nothing to
        // compress: sending an empty batch only earns a 400 and a "failed" toast.
        disabled: transferBusy || compressBusy || targets.length === 0,
      })
      // 「打包下载选中项」: a multi-selection only (`targets` IS `selectedEntries`
      // in that case, and the one right-clicked entry otherwise), because a
      // single file already has "Download to Local" above. Mixed files and
      // directories pack the same way tar takes them.
      if (targets.length >= 2) {
        entries.push({
          label: t('files.packDownload'),
          onSelect: () => { void runPackDownload(targets.map(item => item.path)) },
          disabled: transferBusy || compressBusy || offline,
        })
      }
      // 「解压到此处」: only for a SINGLE entry whose name is an archive this
      // plugin can open — offering it on a `.txt` would start a command that can
      // only fail.
      if (targets.length === 1 && !entry.isDir && looksExtractable(entry.name)) {
        entries.push({
          label: t('extract.menu'),
          onSelect: () => { void runExtract(entry.path) },
          disabled: transferBusy || compressBusy,
        })
      }
      entries.push({
        label: t('files.referenceFile'),
        onSelect: () => {
          if (chatTarget.sessionId === undefined) return
          let insertFailed = false
          for (const item of targets) {
            // The mention is WORKSPACE-relative: the model resolves it against
            // the session workspace root. `repoRoot` is the SCM panel's selected
            // repository, which may be a SUBDIRECTORY of the workspace (or an
            // enclosing repository above it) — rooting mentions there made every
            // file outside that repository unrepresentable and every file inside
            // it off by the repository prefix. See the reference-root rule in
            // composer.ts's `remoteRelativePath`.
            if (!insertRemoteReference(ctx, chatTarget.sessionId, root, item.path, item.isDir, roots)) insertFailed = true
          }
          if (insertFailed) toast(t('files.referenceFailed'), true)
        },
        disabled: !chatEnabled,
        separated: true,
      })
    }
    entries.push({
      label: props.showHidden ? t('files.hideHidden') : t('files.showHidden'),
      onSelect: props.onToggleHidden,
      separated: true,
    })
    entries.push({ label: t('files.collapseAll'), onSelect: () => setExpanded(new Set([headerRoot])) })
    entries.push({ label: t('files.refresh'), onSelect: () => { void loadDir(dir, true) } })
    menu.open(event.clientX, event.clientY, entries)
  }

  // -------------------------------------------------------------- rendering

  const statusFor = useCallback((entry: RemoteFileEntry): string | undefined => {
    const rel = repoRelative(repoRoot, entry.path)
    if (rel === '') return undefined
    if (entry.isDir) return marks.dirs.get(rel)
    return marks.files.get(rel)
  }, [repoRoot, marks])

  const ignoredFor = useCallback((entry: RemoteFileEntry): boolean => {
    const rel = repoRelative(repoRoot, entry.path)
    if (rel === '') return false
    return entry.isDir ? marks.ignoredDirs.has(rel) : marks.ignored.has(rel)
  }, [repoRoot, marks])

  /**
   * Whether deleting `path` can leave `git status` byte-identical.
   *
   * `git status --ignored` reports an ignored DIRECTORY once, unexpanded, so a
   * file inside it is not in `marks.ignored` — but deleting that file is still
   * invisible to git. Walk the ancestors through `ignoredDirs` so an
   * ignored-only batch really skips the (potentially minutes-long) git read.
   */
  const ignoredByTree = useCallback((path: string): boolean => {
    const rel = repoRelative(repoRoot, path)
    if (rel === '') return false
    if (marks.ignored.has(rel) || marks.ignoredDirs.has(rel)) return true
    const segments = rel.split('/')
    let acc = ''
    for (let i = 0; i < segments.length - 1; i += 1) {
      acc = acc === '' ? (segments[i] as string) : `${acc}/${segments[i]}`
      if (marks.ignoredDirs.has(acc)) return true
    }
    return false
  }, [repoRoot, marks])

  /** The right-click menu's `contextmenu` fallback (touch long-press only). */
  const onRowContextMenu = (e: React.MouseEvent, entry: RemoteFileEntry): void => {
    e.preventDefault()
    if (menu.menu === undefined) openMenu(e, entry)
  }

  /**
   * Keyboard focus (roving tabindex).
   *
   * The rows are leaf `memo` components, so moving focus is an index walk over
   * the flat visible rows plus a DOM lookup by `data-rvs-path`: before this the
   * tree had no keyboard path at all (no focusable row, no arrow/Enter/Esc
   * handling), which made the explorer unusable without a pointer.
   *
   * With the tree windowed the destination row is not necessarily mounted:
   * `rowKeyboardTarget` walks the WHOLE flat list, so an arrow key can move the
   * stop past the edge of the slice. The index is scrolled into the slice and
   * the DOM lookup is retried for a few frames, because the row mounts on the
   * commit that follows that scroll.
   */
  const [focusedPath, setFocusedPath] = useState<string | undefined>(undefined)
  /** Root the header actions target: last opened section, else the focused row's root, else primary. Derived AFTER focusedPath exists (TDZ). */
  const headerRoot = roots.find(r => r.id === activeRootId)?.path
    ?? roots.find(r => focusedPath !== undefined && focusedPath !== ''
      && (focusedPath === r.path || focusedPath.startsWith(`${r.path.replace(/\/+$/, '')}/`)))?.path
    ?? root
  const focusRow = (path: string | undefined): void => {
    // `undefined` means an arrow key hit an edge: keep the current stop instead
    // of blanking it (the visibility effect only re-homes a path that stopped
    // existing — a no-op move must not cost the tree its Tab stop).
    if (path === undefined) return
    setFocusedPath(path)
    let attempts = 0
    const retry = (): void => {
      const row = rowElement(path)
      if (row !== null) {
        row.focus()
        return
      }
      const index = entryRowIndex(path)
      if (index >= 0) scrollTreeRowIntoView(index)
      attempts += 1
      if (attempts < 16) requestAnimationFrame(retry)
    }
    requestAnimationFrame(retry)
  }
  const onRowKeyDown = (entry: RemoteFileEntry, event: React.KeyboardEvent): void => {
    const rows = visibleRowsRef.current
    const key = event.key
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault()
      focusRow(rowKeyboardTarget(rows, entry.path, key === 'ArrowDown' ? 'down' : 'up'))
      return
    }
    if (key === 'ArrowRight' && entry.isDir) {
      event.preventDefault()
      if (!expanded.has(entry.path)) {
        toggleDir(entry)
        focusRow(entry.path)
        return
      }
      focusRow(rowKeyboardTarget(rows, entry.path, 'child') ?? entry.path)
      return
    }
    if (key === 'ArrowLeft') {
      event.preventDefault()
      if (entry.isDir && expanded.has(entry.path)) {
        toggleDir(entry)
        focusRow(entry.path)
        return
      }
      focusRow(rowKeyboardTarget(rows, entry.path, 'parent') ?? entry.path)
      return
    }
    if (key === 'Enter') {
      event.preventDefault()
      openEntry(entry)
      return
    }
    if (key === ' ' || key === 'Spacebar') {
      event.preventDefault()
      setSelected(new Set([entry.path]))
      setAnchor(entry.path)
      return
    }
    if (key === 'Home' || key === 'End') {
      event.preventDefault()
      const entries = rows.filter(row => row.kind === 'entry')
      const target = key === 'Home' ? entries[0] : entries[entries.length - 1]
      if (target !== undefined) focusRow(target.entry.path)
      return
    }
    if ((key === 'F10' && event.shiftKey) || key === 'ContextMenu') {
      event.preventDefault()
      const row = rowElement(entry.path)
      const rect = row?.getBoundingClientRect()
      openMenu({
        preventDefault: () => undefined,
        stopPropagation: () => undefined,
        clientX: rect === undefined ? 0 : rect.left,
        clientY: rect === undefined ? 0 : rect.bottom,
      } as unknown as React.MouseEvent, entry)
    }
  }

  /**
   * Live row handlers, read through a ref.
   *
   * The rows are `memo`ized on primitive props; handing them a new callback
   * object every render would invalidate every row on every parent render,
   * which is exactly the cost this file is trying to avoid.
   */
  const rowActions = useRef<ExplorerRowActions>({
    select: () => undefined,
    openFile: () => undefined,
    hoverDir: () => undefined,
    openMenu: () => undefined,
    contextMenu: () => undefined,
    startDrag: () => undefined,
    dragOver: () => undefined,
    dragLeave: () => undefined,
    dropOn: () => undefined,
    commitRename: () => undefined,
    cancelRename: () => undefined,
    reference: () => undefined,
    keyDown: () => undefined,
    focusPath: () => undefined,
  })
  rowActions.current = {
    select: selectRow,
    openFile: (entry) => {
      // The row passes the WHOLE entry: a directory must not reach
      // `store.openFile` (it has no type guard, so the Host would answer
      // "not a file" and the editor surface would be switched for nothing).
      // Archives/compiled artifacts are excluded by the same guard, and a
      // file whose extension proves nothing goes through the content probe
      // first (see `probeOpensAsText`).
      const target = rowOpenTarget(entry)
      if (target === undefined) return
      if (needsContentProbe(entry.path)) {
        void probeOpensAsText(alias, entry).then(allowed => {
          if (allowed) store.openFile(target)
        })
        return
      }
      store.openFile(target)
    },
    hoverDir,
    openMenu,
    contextMenu: onRowContextMenu,
    startDrag: (entry) => {
      dragPaths.current = selected.has(entry.path) ? [...selected] : [entry.path]
    },
    dragOver: (entry, e) => {
      // An OS file drag targets this row's DIRECTORY: a drop on a file row
      // means "put it beside that file" (what the user means when they aim at a
      // file in the list). The real handling of an OS drag lives in the
      // window-capture listener below; this branch keeps React's own path sane.
      if (isFileDrag(e.dataTransfer)) {
        e.preventDefault()
        e.stopPropagation()
        setDropTarget(entry.path)
        setDropHint(entry.isDir ? entry.path : (entry.path.split('/').slice(0, -1).join('/') || '/'))
        return
      }
      const source = dragPaths.current[0]
      // `text/plain` is what our own `onDragStart` sets (`ExplorerRowView`) and
      // what a DOM drag of a row therefore carries. Requiring it keeps a stale
      // source — left behind by a cancelled move before `onDragEnd` clears it —
      // from turning an unrelated text drag over the tree into a "move" target.
      const legalTarget = entry.isDir
        && source !== undefined
        && e.dataTransfer !== null
        && [...e.dataTransfer.types].includes('text/plain')
        && entry.path !== source
        && !entry.path.startsWith(`${source}/`)
      if (legalTarget) {
        e.preventDefault()
        e.dataTransfer.dropEffect = e.ctrlKey || e.metaKey ? 'copy' : 'move'
        setDropTarget(entry.path)
        // Spring-loaded folders: a CLOSED directory under a resting drag opens
        // after the delay; an already-open one has nothing left to reveal.
        if (expanded.has(entry.path)) dragExpand.current?.reset()
        else dragExpand.current?.hover(entry.path)
        return
      }
      // Any other row disarms the countdown: the pointer is not resting on a
      // directory it could open (a move into itself is refused above too).
      dragExpand.current?.reset()
    },
    dragLeave: (entry) => {
      dragExpand.current?.leave(entry.path)
      setDropTarget(current => (current === entry.path ? undefined : current))
    },
    dropOn: (entry, e) => {
      // The drop is the end of the gesture even when it is refused: never let
      // the countdown open a folder after its own drop landed.
      dragExpand.current?.reset()
      if (isFileDrag(e.dataTransfer)) {
        const into = entry.isDir ? entry.path : (entry.path.split('/').slice(0, -1).join('/') || '/')
        handleDrop(into, e)
        return
      }
      if (entry.isDir) void doDrop(entry.path, e)
    },
    commitRename: (entry, name) => { void doRename(entry, name) },
    cancelRename: () => setRenaming(undefined),
    reference: (entry) => {
      if (chatTarget.sessionId === undefined) return
      // Workspace-rooted, never `repoRoot`: see the rule at the context-menu
      // call site above (the selected repository may be a workspace subdir).
      if (!insertRemoteReference(ctx, chatTarget.sessionId, root, entry.path, entry.isDir, roots)) toast(t('files.referenceFailed'), true)
    },
    keyDown: onRowKeyDown,
    focusPath: (path) => { setFocusedPath(path) },
  }

  /**
   * The loaded tree as a flat pre-order list.
   *
   * Rebuilt only when the shape of the tree can have changed (a listing, an
   * expansion, the create row, a binding) — not on selection, upload progress or
   * a store publish. The memoized rows then skip the re-render themselves.
   */
  const visibleRows = useMemo(() => {
    const base = {
      rowsOf,
      isExpanded: (path: string) => expanded.has(path),
      sortMode,
      ...(creating === undefined ? {} : { creating }),
      // A cold/or offline directory that was just expanded must say so IN PLACE
      // (the root's own placeholder below only covers the workspace root).
      placeholderOf: (dir: string) => (offline ? 'offline' : loading.has(dirKey(alias, dir)) ? 'loading' : undefined),
    }
    // Single-root bindings render exactly as before (no section headers).
    if (roots.length <= 1) return buildVisibleRows({ root, ...base })
    const out: ExplorerRow[] = []
    for (const sectionRoot of roots) {
      out.push({ kind: 'section', rootId: sectionRoot.id, path: sectionRoot.path, depth: 0 })
      if (!sectionOpen(sectionRoot.id)) continue
      out.push(...buildVisibleRows({ root: sectionRoot.path, ...base }))
    }
    return out
  }, [root, roots, openRoots, rowsOf, expanded, creating, offline, loading, alias, sortMode])
  // Keyboard navigation reads the current flat list synchronously.
  visibleRowsRef.current = visibleRows

  // -------------------------------------------------------------- windowing

  /**
   * The slice of the flat list the DOM paints.
   *
   * `visibleRows` stays the single source of truth for ORDER (and for keyboard
   * navigation, which must be able to leave the screen); the scroller only ever
   * receives one window of it, with a spacer of the exact height of everything
   * above and below. A fully expanded 20000-entry directory therefore costs a
   * screenful of row nodes instead of 20000 rows / 12–20万 nodes, while the
   * scrollbar keeps the range it had when every row was mounted.
   *
   * The initial value is the no-viewport fallback (< `TREE_WINDOW_FALLBACK`
   * rows), so the FIRST paint already renders a screenful and the layout effect
   * below corrects it before that frame is shown.
   */
  const [treeWindow, setTreeWindow] = useState<TreeWindow>({
    from: 0,
    to: TREE_WINDOW_FALLBACK,
    before: 0,
    after: 0,
  })
  const windowRows = useMemo(
    () => visibleRows.slice(treeWindow.from, treeWindow.to),
    [visibleRows, treeWindow.from, treeWindow.to],
  )
  /**
   * Recompute the painted slice from the live geometry.
   *
   * Called from the scroll handler, from the ResizeObserver and from the layout
   * effect below. The state update is skipped when the slice did not move —
   * `computeTreeWindow` answers the same four numbers — so a wheel storm inside
   * one row costs one measurement and no render.
   */
  const syncTreeWindow = useCallback((): void => {
    const { header, viewport, scrollTop } = measureTreeRows()
    const next = computeTreeWindow(visibleRowsRef.current.length, scrollTop, viewport, header)
    setTreeWindow(prev => (
      prev.from === next.from && prev.to === next.to && prev.before === next.before && prev.after === next.after
        ? prev
        : next
    ))
  }, [measureTreeRows])
  /**
   * Measure AFTER every commit, BEFORE the paint.
   *
   * This cannot be a dependency-keyed effect: the geometry depends on what this
   * very render mounted (the root label can wrap, the drop hint appears or goes,
   * the panel can come back from `display:none`, an expansion changes the row
   * count) and only the committed DOM knows any of that. A no-op measurement
   * does not re-render, so running it every commit does not loop.
   */
  useLayoutEffect(() => {
    syncTreeWindow()
  })
  /** A pane resize (sidebar split, window resize, panel shown) re-slices too. */
  useEffect(() => {
    const scroller = treeRef.current
    if (scroller === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => syncTreeWindow())
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [syncTreeWindow])

  /**
   * Keep the row an in-row EDITOR depends on mounted.
   *
   * Two states put an input INSIDE a row — the inline rename and the inline
   * create row — and with a window an unmounted row means the input never mounts
   * (create) or unmounts while it is being typed in (rename). The roving Tab
   * stop has the same problem after `nextFocusPath` re-homes it to a row that is
   * not in the slice: a `tabIndex=0` row outside the DOM leaves the whole tree
   * unreachable by keyboard.
   *
   * Edge-triggered on the target, never on the slice: a user who scrolls the
   * focused row out of view must not be dragged back to it on every scroll step.
   */
  let pinnedRowKey = ''
  if (renaming !== undefined) pinnedRowKey = `rename:${renaming}`
  else if (creating !== undefined) pinnedRowKey = `create:${creating.dir}`
  else if (focusedPath !== undefined) pinnedRowKey = `focus:${focusedPath}`
  const keptRowRef = useRef('')
  useEffect(() => {
    if (pinnedRowKey === '') {
      keptRowRef.current = ''
      return
    }
    if (keptRowRef.current === pinnedRowKey) return
    keptRowRef.current = pinnedRowKey
    const rows = visibleRowsRef.current
    let index = -1
    if (renaming !== undefined) index = rows.findIndex(row => row.kind === 'entry' && row.entry.path === renaming)
    else if (creating !== undefined) index = rows.findIndex(row => row.kind === 'create' && row.dir === creating.dir)
    else if (focusedPath !== undefined) index = rows.findIndex(row => row.kind === 'entry' && row.entry.path === focusedPath)
    if (index < 0 || (index >= treeWindow.from && index < treeWindow.to)) return
    scrollTreeRowIntoView(index)
  }, [pinnedRowKey, renaming, creating, focusedPath, visibleRows, treeWindow, scrollTreeRowIntoView])

  /**
   * Keep a Tab stop on screen.
   *
   * The roving tabindex puts `tabIndex=0` only on `focusedPath`'s row. Deleting
   * that row, renaming it, collapsing its parent or switching bindings used to
   * leave every row at -1: the tree stayed visible but keyboard users could no
   * longer Tab into it (the pointer was the only way back). Re-home the path to
   * the first remaining row; an empty tree keeps `undefined`.
   */
  useEffect(() => {
    const next = nextFocusPath(visibleRows, focusedPath)
    if (next === focusedPath) return
    setFocusedPath(next)
    if (next === undefined) return
    // Do not yank DOM focus while the user is typing elsewhere; this only
    // restores the roving stop (the row is focusable again).
  }, [visibleRows, focusedPath])

  const renderDir = (dir: string, depth: number): ReactNode => {
    const rows = rowsOf(dir)
    const key = dirKey(alias, dir)
    if (rows === undefined && offline) {
      // Checked BEFORE the loading line: a request that was already in flight
      // when the link dropped would otherwise show "loading" for its own
      // deadline and hide the honest answer.
      return <div className="rvs-empty" style={{ paddingLeft: 12 + depth * 14 }}>{t('files.offline')}</div>
    }
    if (rows === undefined && loading.has(key)) {
      return <div className="rvs-empty" style={{ paddingLeft: 12 + depth * 14 }}>{t('common.loading')}</div>
    }
    // Per-render constants, not per-row ones: the strings and the clipboard set
    // are identical for every row, and computing them inside the map is real
    // work when the tree has tens of thousands of rows.
    const referenceTitle = chatEnabled ? t('files.referenceFile') : t('files.refDisabled')
    const symlinkTitle = t('files.symlink')
    const cutPaths = clipboard !== undefined && clipboard.mode === 'cut' ? new Set(clipboard.paths) : undefined
    // The roving Tab stop: the focused row while it is PAINTED, otherwise the
    // first painted entry. A row scrolled out of the window is unmounted, and a
    // tree whose only `tabIndex=0` row is not in the DOM cannot be reached with
    // Tab at all — the pointer would be the only way back in, which is exactly
    // what the roving tabindex exists to prevent.
    const focusedRowPainted = windowRows.some(row => row.kind === 'entry' && row.entry.path === focusedPath)
    const tabStopPath = focusedRowPainted
      ? focusedPath
      : windowRows.find((row): row is Extract<ExplorerRow, { kind: 'entry' }> => row.kind === 'entry')?.entry.path
    return (
      <>
        {/* The rows scrolled past. Height, not transform: the spacer has to leave
            a real scroll range behind, or the rows below the window are
            unreachable. It is also why the slice must use one fixed row height. */}
        {treeWindow.before > 0 && (
          <div aria-hidden="true" style={{ height: treeWindow.before }} />
        )}
        {windowRows.map((row, offset) => {
          if (row.kind === 'create') {
            return (
              <CreateRow
                key={`create:${row.dir}`}
                depth={row.depth}
                kind={row.createKind}
                onCommit={(value) => { void doCreate(value) }}
                onCancel={() => setCreating(undefined)}
                // 16 px to match the tree rows and the reference tree, and a
                // nameless sheet for the file: the row has no path yet, so
                // claiming a type (the old hard-coded `name.ts`) would paint
                // every "new file" row TS-blue.
                fileIcon={<ExplorerFileIcon path="untitled" size={16} />}
                folderIcon={<ExplorerFolderIcon path="name" open={false} size={16} />}
                t={t}
              />
            )
          }
          if (row.kind === 'section') {
            const isOpen = sectionOpen(row.rootId)
            const segments = row.path.split('/').filter(Boolean)
            const baseLabel = segments.pop() ?? row.path
            const label = roots.some(other => other.id !== row.rootId && (other.path.split('/').filter(Boolean).pop() ?? other.path) === baseLabel)
              ? [...segments.slice(-1), baseLabel].join('/')
              : baseLabel
            return (
              <button
                key={`section:${row.rootId}`}
                type="button"
                tabIndex={-1}
                aria-expanded={isOpen}
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
                  e.preventDefault()
                  const rowsNow = visibleRowsRef.current
                  const at = rowsNow.findIndex(candidate => candidate.kind === 'section' && candidate.rootId === row.rootId)
                  if (at < 0) return
                  let target: string | undefined
                  if (e.key === 'ArrowDown') {
                    target = rowsNow.slice(at + 1).find(candidate => candidate.kind === 'entry')?.entry.path
                  } else {
                    const before = rowsNow.slice(0, at).filter(candidate => candidate.kind === 'entry')
                    target = before[before.length - 1]?.entry.path
                  }
                  if (target !== undefined) focusRow(target)
                }}
                title={row.path}
                onClick={() => toggleRootSection(row.rootId)}
                data-rvs-path={row.path}
                data-rvs-dir="1"
                onContextMenu={(e) => openMenu(e, undefined, { dirOverride: row.path })}
                onDragOver={(e) => {
                  if (dragPaths.current.length === 0 || e.dataTransfer === null || ![...e.dataTransfer.types].includes('text/plain')) return
                  e.preventDefault()
                  e.dataTransfer.dropEffect = e.ctrlKey || e.metaKey ? 'copy' : 'move'
                  setDropTarget(row.path)
                  setDropHint(row.path)
                  springToSection(row.rootId)
                }}
                onDragLeave={(e) => { if (e.target !== e.currentTarget) return; cancelSectionSpring() }}
                onDrop={(e) => {
                  if (dragPaths.current.length === 0) return
                  e.preventDefault()
                  e.stopPropagation()
                  cancelSectionSpring()
                  void doDrop(row.path, e)
                }}
                style={{
                  ...TREE_ROW_BOX,
                  paddingLeft: 4,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  width: '100%',
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  font: 'inherit',
                  textAlign: 'left',
                  cursor: 'pointer',
                }}
              >
                {isOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
                {row.rootId === 'main' && <span className="rvs-count">{t('ws.primaryRoot')}</span>}
              </button>
            )
          }
          if (row.kind === 'pending') {
            // Same copy/order as the root placeholder (offline before loading).
            // Fixed 28 px like every other row (`.rvs-empty` alone is 18+18 px
            // of padding): a placeholder that is taller than a row would put the
            // slice one index off behind it.
            return (
              <div
                key={`pending:${row.dir}`}
                className="rvs-empty"
                style={{ ...TREE_ROW_BOX, paddingLeft: 12 + row.depth * 14 }}
              >
                {row.reason === 'offline' ? t('files.offline') : t('common.loading')}
              </div>
            )
          }
          return (
            <ExplorerRowView
              key={row.entry.path}
              entry={row.entry}
              depth={row.depth}
              posinset={treeWindow.from + offset + 1}
              setsize={visibleRows.length}
              status={statusFor(row.entry)}
              ignored={ignoredFor(row.entry)}
              isSelected={selected.has(row.entry.path)}
              isOpen={expanded.has(row.entry.path)}
              isCut={cutPaths !== undefined && cutPaths.has(row.entry.path)}
              isDropTarget={dropTarget === row.entry.path}
              isRenaming={renaming === row.entry.path}
              isFocused={tabStopPath === row.entry.path}
              chatEnabled={chatEnabled}
              referenceTitle={referenceTitle}
              symlinkTitle={symlinkTitle}
              mtimeLabel={showMeta && row.entry.mtime > 0 ? relTime(Math.floor(row.entry.mtime / 1000), lang) : ''}
              mtimeTitle={showMeta && row.entry.mtime > 0 ? fullTime(Math.floor(row.entry.mtime / 1000)) : ''}
              sizeLabel={showMeta && !row.entry.isDir ? formatBytes(row.entry.size) : ''}
              actions={rowActions}
            />
          )
        })}
        {/* The rows still below the window, same reasoning as the top spacer. */}
        {treeWindow.after > 0 && (
          <div aria-hidden="true" style={{ height: treeWindow.after }} />
        )}
      </>
    )
  }

  const rootLabel = root === '' ? '' : root
  const sortTitle = `${t('files.sortBy')}: ${t(EXPLORER_SORT_TITLE_KEY[sortMode])}`
  return (
    // position:relative makes THIS pane the offset parent for the drop hint (see .rvs-drop-hint): without it the hint anchors to the nearest positioned host ancestor (the sidebar panel), which only coincides with the pane bottom in the docked full-height layout and clips outside the pane in floating/short layouts.
    <div className="rvs-pane grow" style={{ position: 'relative' }}>
      <div className="rvs-header">
        <span className="rvs-title">{t('tab.files')}</span>
        <IconButton title={t('files.newFile')} onClick={() => startCreate(headerRoot, 'file')} disabled={writeBusy}>
          <IconPlus size={14} />
        </IconButton>
        <IconButton title={t('files.newFolder')} onClick={() => startCreate(headerRoot, 'folder')} disabled={writeBusy}>
          <IconNewFolder size={14} />
        </IconButton>
        <IconButton title={t('files.collapseAll')} onClick={() => setExpanded(new Set([headerRoot]))}>
          <IconChevronRight size={13} />
        </IconButton>
        <IconButton
          title={t('files.uploadFile')}
          onClick={() => {
            uploadInto.current = headerRoot
            filePicker.current?.click()
          }}
          disabled={alias === '' || root === '' || writeBusy}
        >
          <IconUpload size={14} />
        </IconButton>
        <IconButton
          title={t('files.refresh')}
          onClick={() => { void loadDir(headerRoot, true) }}
          disabled={busy || loading.has(dirKey(alias, headerRoot))}
        >
          <IconRefresh size={14} />
        </IconButton>
        <IconButton title={props.showHidden ? t('files.hideHidden') : t('files.showHidden')} onClick={props.onToggleHidden}>
          <IconChevronDown size={13} />
        </IconButton>
        <IconButton
          title={showMeta ? t('files.hideMeta') : t('files.showMeta')}
          className={showMeta ? 'active' : undefined}
          onClick={() => {
            const next = !showMeta
            setShowMeta(next)
            writeExplorerMeta(next)
          }}
        >
          <IconClock size={14} />
        </IconButton>
        <button
          type="button"
          className="rvs-hbtn rvs-explorer-sort"
          title={sortTitle}
          aria-label={sortTitle}
          onClick={() => {
            const next = EXPLORER_SORT_MODES[(EXPLORER_SORT_MODES.indexOf(sortMode) + 1) % EXPLORER_SORT_MODES.length] as ExplorerSortMode
            setSortMode(next)
            writeExplorerSort(next)
          }}
        >
          {EXPLORER_SORT_SHORT[sortMode]}
        </button>
      </div>
      {upload !== undefined && (
        <div className="rvs-upload-bar">
          <MiniSpinner />
          <span className="rvs-upload-text" title={`${upload.done + 1}/${upload.total} · ${upload.name}`}>
            {formatUploadLabel(t, upload)}
          </span>
          <button
            type="button"
            className="rvs-hbtn"
            title={t('files.uploadAbort')}
            onClick={() => uploadAbort.current?.abort()}
          >
            ✕
          </button>
        </div>
      )}
      {deleteProgress !== undefined && (
        <div className="rvs-upload-bar">
          <MiniSpinner />
          <span className="rvs-upload-text" title={deleteProgress.name}>
            {formatDeleteLabel(t, deleteProgress)}
          </span>
          <button
            type="button"
            className="rvs-hbtn"
            title={t('files.deleteCancel')}
            onClick={() => deleteAbort.current?.abort()}
          >
            ✕
          </button>
        </div>
      )}
      {transferProgress !== undefined && (
        <div className="rvs-upload-bar">
          <MiniSpinner />
          <span
            className="rvs-upload-text"
            title={`${transferProgress.current} · ${formatTransferLabel(t, transferProgress)}`}
          >
            {formatTransferLabel(t, transferProgress)}
          </span>
          <button
            type="button"
            className="rvs-hbtn"
            title={t('files.uploadAbort')}
            onClick={() => transferAbort.current?.abort()}
          >
            ✕
          </button>
        </div>
      )}
      {compressPhase !== undefined && (
        <div className="rvs-upload-bar">
          <MiniSpinner />
          <span className="rvs-upload-text">
            {compressPhase === 'compress' ? t('compress.running') : t('extract.running')}
          </span>
        </div>
      )}
      {/* Hidden pickers for the context-menu / header "Upload…" entries. The
          folder input needs `webkitdirectory`, which React does not type. */}
      <input
        ref={filePicker}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const picked = [...(e.target.files ?? [])]
          e.target.value = ''
          if (!writeAllowed(transferRef.current)) {
            toast(t('files.transferBusy'), true)
            return
          }
          const batch = beginBatch()
          if (batch === undefined) {
            toast(t('files.transferBusy'), true)
            return
          }
          const dir = uploadInto.current || root
          const blobs = new Map<string, Blob>(picked.map(file => [file.name, file]))
          // A rejection here would be an unhandled one (this is not the drop
          // path, which does catch): the picker must report its failure the same
          // way the drop does.
          void runUpload(dir, picked.map(file => ({ rel: file.name, size: file.size })), blobs, batch, [])
            .catch((error: unknown) => { toast(error instanceof Error ? error.message : String(error), true) })
            .finally(() => { endBatch(batch) })
        }}
      />
      <input
        ref={(element) => {
          // A callback ref may not assign to the ref object of a `useRef`
          // initialised with null under this repo's strict types, so the handle
          // is kept in a mutable holder that `click()` reads.
          folderPickerHandle.current = element
          if (element !== null) element.setAttribute('webkitdirectory', '')
        }}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const picked = [...(e.target.files ?? [])]
          e.target.value = ''
          if (!writeAllowed(transferRef.current)) {
            toast(t('files.transferBusy'), true)
            return
          }
          const batch = beginBatch()
          if (batch === undefined) {
            toast(t('files.transferBusy'), true)
            return
          }
          const dir = uploadInto.current || root
          const entries: DroppedFile[] = []
          const blobs = new Map<string, Blob>()
          const dirs = new Set<string>()
          for (const file of picked) {
            // `webkitRelativePath` is the folder the user picked plus the path
            // inside it; the picked folder itself becomes the top directory.
            const raw = (file as File & { webkitRelativePath?: string }).webkitRelativePath
            const rel = raw !== undefined && raw !== '' ? raw : file.name
            entries.push({ rel, size: file.size })
            blobs.set(rel, file)
            const parts = rel.split('/')
            parts.pop()
            let current = ''
            for (const part of parts) {
              current = current === '' ? part : `${current}/${part}`
              dirs.add(current)
            }
          }
          void runUpload(dir, entries, blobs, batch, [...dirs])
            .catch((error: unknown) => { toast(error instanceof Error ? error.message : String(error), true) })
            .finally(() => { endBatch(batch) })
        }}
      />
      <div
        ref={treeRef}
        className="rvs-scroll"
        onClick={(e) => {
          if (e.target === e.currentTarget) setSelected(new Set())
        }}
        // The empty area BELOW the tree belongs to the scroll box, not to
        // .rvs-tree, so a right-click there used to open the browser's own
        // menu: the explorer's background actions were unreachable.
        onPointerDown={(e) => { if (e.button === 2 && e.target === e.currentTarget) openMenu(e, undefined) }}
        onContextMenu={(e) => {
          if (e.target !== e.currentTarget) return
          e.preventDefault()
          if (menu.menu === undefined) openMenu(e, undefined)
        }}
        // Drop handlers live on the SCROLL container, not on `.rvs-tree`: when
        // the tree is shorter than the pane, the empty space below it belongs to
        // the scroll box, and dropping there (the natural target for "put it in
        // this workspace") must still work. Row handlers stop propagation, so
        // the row's directory wins when one is under the pointer.
        onDragOver={(e) => {
          if (!isFileDrag(e.dataTransfer)) return
          e.preventDefault()
          setDropTarget(root)
          setDropHint(root)
        }}
        onDragLeave={(e) => {
          if (e.target !== e.currentTarget) return
          setDropTarget(undefined)
          setDropHint(undefined)
        }}
        onDrop={(e) => handleDrop(root, e)}
        // The window follows the scroll position; the handler only re-renders
        // when the slice changes (see `syncTreeWindow`).
        onScroll={() => syncTreeWindow()}
      >
        <div
          className="rvs-tree"
          role="tree"
          aria-label={t('tab.files')}
          aria-multiselectable="true"
          onPointerDown={(e) => { if (e.button === 2) openMenu(e, undefined) }}
          onContextMenu={(e) => {
            e.preventDefault()
            if (menu.menu === undefined) openMenu(e, undefined)
          }}
        >
          {roots.length <= 1 && (
            <div className="rvs-empty" style={{ textAlign: 'left', padding: '2px 8px', direction: 'rtl', unicodeBidi: 'plaintext' }} title={rootLabel}>
              <code style={{ fontSize: 11 }}>{rootLabel}</code>
            </div>
          )}
          {/* Sentinel: every node above this one inside the scroller is HEADER
              (root label, `.rvs-tree`'s top padding). `measureTreeRows`
              reads its offset, so the slice can never drift from the scrollbar
              when the label wraps. Zero height, no box. (The drop hint used to
              live here too, in-flow; it is an overlay below now.) */}
          <div ref={rowsTopRef} aria-hidden="true" style={{ height: 0 }} />
          {root !== '' && renderDir(root, 0)}
          {root === '' && <div className="rvs-empty">{t('files.selectWorkspace')}</div>}
        </div>
      </div>
      {/* Drop-landing hint, as an overlay pinned to the list viewport's top.
          It used to render in-flow inside the scroller: appearing on
          dragenter pushed the whole tree down ~26px under a stationary
          pointer (the row under it changed, the hint text flipped, and
          near the top rows the hint box itself intercepted the pointer
          resolution) — the visible flicker while dragging files in. */}
      {dropTarget !== undefined && dropHint !== undefined && (
        <div className="rvs-drop-hint" title={dropTarget}>
          {`${t('files.dropToUpload')} → ${dropHintLabel(roots, root, dropHint)}`}
        </div>
      )}
      {menu.menu !== undefined && (
        <ContextMenu x={menu.menu.x} y={menu.menu.y} entries={menu.menu.entries} onClose={menu.close} />
      )}
      <RemoteTransferDialog
        t={t}
        open={transferRequest !== undefined}
        hosts={store.hosts}
        sourceAlias={alias}
        selectionLabel={transferRequest?.label ?? ''}
        onPick={(target) => {
          const request = transferRequest
          setTransferRequest(undefined)
          if (request === undefined) return
          void runTransfer(request.sources, target)
        }}
        onCancel={() => setTransferRequest(undefined)}
      />
    </div>
  )
}

/** Inline "new file / new folder" row (first child of its directory). */
function CreateRow(props: {
  depth: number
  kind: 'file' | 'folder'
  onCommit: (value: string) => void
  onCancel: () => void
  fileIcon: ReactNode
  folderIcon: ReactNode
  /** Translator, passed in: this component has no store scope of its own. */
  t: (key: string) => string
}): ReactNode {
  return (
    <div className="rvs-node" style={{ ...TREE_ROW_BOX, paddingLeft: 8 + props.depth * 14 }} onClick={(e) => e.stopPropagation()}>
      <span className="rvs-node-icon">{props.kind === 'folder' ? props.folderIcon : props.fileIcon}</span>
      <RenameInput
        initial=""
        placeholder={props.kind === 'folder' ? props.t('files.folderPlaceholder') : props.t('files.filePlaceholder')}
        onCommit={props.onCommit}
        onCancel={props.onCancel}
      />
    </div>
  )
}

/** Shared inline input (create + rename). */
function RenameInput(props: {
  initial: string
  placeholder?: string
  onCommit: (value: string) => void
  onCancel: () => void
}): ReactNode {
  const [value, setValue] = useState(props.initial)
  const ref = useRef<HTMLInputElement>(null)
  const done = useRef(false)

  useEffect(() => {
    const input = ref.current
    if (input === null) return
    input.focus()
    const dot = props.initial.lastIndexOf('.')
    if (dot > 0) input.setSelectionRange(0, dot)
    else input.select()
  }, [props.initial])

  const commit = (): void => {
    if (done.current) return
    done.current = true
    props.onCommit(value)
  }
  const cancel = (): void => {
    if (done.current) return
    done.current = true
    props.onCancel()
  }

  return (
    <input
      ref={ref}
      className="rvs-rename-input"
      value={value}
      placeholder={props.placeholder}
      spellCheck={false}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        // An IME candidate window uses Enter to pick a name and Escape to drop
        // it. Acting on them would rename/create with an uncommitted name, and
        // preventDefault alone can swallow the candidate commit. Stopping
        // propagation first keeps the host/tree shortcuts out of the composing
        // keystroke. `isComposing` is the platform-agnostic signal;
        // `keyCode === 229` is the fallback for engines that dispatch
        // compositionend before the keydown of the very same Enter (Chrome), so
        // that Enter is still dropped instead of committing once more.
        e.stopPropagation()
        if (e.nativeEvent.isComposing === true || e.keyCode === 229) return
        if (e.key === 'Enter') { e.preventDefault(); commit() } else if (e.key === 'Escape') { e.preventDefault(); cancel() }
      }}
      onBlur={() => {
        // A blur after Enter/Escape is a no-op; an empty create row is dropped.
        if (value.trim() === '') cancel()
        else commit()
      }}
    />
  )
}
