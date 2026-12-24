/**
 * Search panel: one view, two modes.
 *
 *  - **文件名** — a remote `find -iname` (depth- and count-capped).
 *  - **内容** — a recursive remote `grep` with the VS Code option set
 *    (Aa / ab_ / .*), a scope field ("in folder"), and results grouped per
 *    file; clicking a hit opens the file at that line.
 *
 * The explorer's context menu raises a scoped request through the shared
 * store (`requestSearch`), which is what makes "Find in Folder…" work from the
 * tree without the two views knowing about each other.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  DEFAULT_CONTENT_OPTIONS,
  formatExcludeList,
  parseExcludeList,
  contentSearchCommand,
  groupHits,
  parseContentHits,
  resolveScopeInput,
  splitMatches,
  unsupportedForGrep,
  searchToolFromStderr,
  stripSearchToolMarker,
  type ContentHit,
} from '../search-ops.ts'
import { searchFiles, type SearchHit } from './scm/actions.ts'
import { repoRelative, useExplorer } from './store.tsx'
import { RemoteApiError, api } from './api.ts'
import type { RemoteExecResult } from '../protocol.ts'
import { startDownload } from './downloads.ts'
import {
  ContextMenu,
  FileIcon,
  IconCase,
  IconClose,
  IconContentSearch,
  IconFileSearch,
  IconFindInFolder,
  IconRegex,
  IconWholeWord,
  MiniSpinner,
  Segmented,
  baseName,
  copyText,
  toast,
  useContextMenu,
} from './vsc/kit.tsx'
import { RemoteDirectoryPicker } from './RemoteDirectoryPicker.tsx'

type Mode = 'name' | 'content'

const MODE_KEY = 'dsh-remote-vs.search.mode'
const OPTIONS_KEY = 'dsh-remote-vs.search.options'

interface ContentOptions {
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
  /** Honour the repository's ignore files (the toggle in the content row). */
  respectGitignore: boolean
  /** The user's own exclusion globs, parsed from {@link excludesDraft}. */
  excludes: readonly string[]
}

function readMode(): Mode {
  try {
    return localStorage.getItem(MODE_KEY) === 'content' ? 'content' : 'name'
  } catch {
    return 'name'
  }
}

const DEFAULT_UI_OPTIONS: ContentOptions = {
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  respectGitignore: true,
  excludes: [],
}

function readOptions(): ContentOptions {
  try {
    const raw = localStorage.getItem(OPTIONS_KEY)
    if (raw === null) return DEFAULT_UI_OPTIONS
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return DEFAULT_UI_OPTIONS
    const { caseSensitive, wholeWord, regex, respectGitignore, excludes } = parsed as Record<string, unknown>
    return {
      caseSensitive: caseSensitive === true,
      wholeWord: wholeWord === true,
      regex: regex === true,
      // Absent (an older stored value) keeps the safe default: honour the ignore
      // files, and exclude nothing extra.
      respectGitignore: respectGitignore !== false,
      // Trust the stored ARRAY, one entry per pattern — never re-parse a joined
      // string: joining and splitting again re-broke any pattern that contains a
      // separator character, and a real folder name may contain spaces.
      excludes: Array.isArray(excludes)
        ? excludes
          .filter((item): item is string => typeof item === 'string')
          .map(item => item.trim())
          .filter(item => item !== '')
        : [],
    }
  } catch {
    return DEFAULT_UI_OPTIONS
  }
}

/** Path of `full` relative to `root` (the label under a result). */
function relativeTo(root: string, full: string): string {
  const base = root.replace(/\/+$/, '')
  if (full === base) return ''
  if (full.startsWith(`${base}/`)) return full.slice(base.length + 1)
  return full
}

/**
 * Whether a scope still belongs to the workspace root it was entered under.
 *
 * The scope is an ABSOLUTE remote directory, so a workspace switch leaves it
 * pointing at a tree the new host may not have: the next search would run
 * `find`/`grep` in the OLD workspace's path against the NEW alias (wrong or
 * empty results, and an error that names no cause). Callers reset the scope when
 * this answers false.
 */
export function scopeBelongsToRoot(scope: string, root: string): boolean {
  if (scope === '') return true
  const base = root.replace(/\/+$/, '')
  if (base === '') return false
  return scope === base || scope.startsWith(`${base}/`)
}

/**
 * Which "truncated"/"lines clipped" banners may be shown RIGHT NOW.
 *
 * Both flags describe one answered search, so a banner left over from a cleared
 * query, from the other mode, or from the previous workspace is a claim about a
 * result the panel is no longer showing. Pure so the gate can pin the rules.
 */
export function visibleSearchBanners(input: {
  mode: 'name' | 'content'
  ran: boolean
  nameTruncated: boolean
  contentTruncated: boolean
  linesClipped: boolean
}): { nameTruncated: boolean; contentTruncated: boolean; linesClipped: boolean } {
  const answeredContent = input.mode === 'content' && input.ran
  return {
    nameTruncated: input.mode === 'name' && input.ran && input.nameTruncated,
    contentTruncated: answeredContent && input.contentTruncated,
    linesClipped: answeredContent && input.linesClipped,
  }
}

/** First non-empty warning line from a finished search, or undefined. */
export function stderrWarning(stderr: string, maxChars = 200): string | undefined {
  for (const line of stderr.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed
  }
  return undefined
}

/**
 * The error text of a failed CONTENT search answer, or `undefined` when the
 * answer is a result (hits, or simply no matches).
 *
 * The command wrapper now exits with the search tool's OWN status and forwards
 * its stderr, so this is what keeps the two non-zero exits apart: `grep`/`rg`
 * exit 1 for "no match" with an empty stderr (a result), while an invalid regex
 * or a missing scope exits 2 with a diagnosis. Partial hits alongside a warning
 * stay results (`stderrWarning` renders the warning above them).
 */
export function contentSearchError(
  result: Pick<RemoteExecResult, 'success' | 'stdout' | 'stderr'> & { timedOut?: boolean; error?: string },
): string | undefined {
  if (result.success) return undefined
  if (result.stdout.trim() !== '') return undefined
  const clean = stripSearchToolMarker(result.stderr).trim()
  if (clean !== '') return clean
  // No tool diagnosis but the round trip itself failed (timeout / channel):
  // previously that fell through to "no results" just like the swallowed exit
  // status did. Surface it when the exec result carries the reason.
  const transport = result.error?.trim() ?? ''
  if (transport !== '') return transport
  return result.timedOut === true ? 'search timed out' : undefined
}

/**
 * What clicking one NAME result should do.
 *
 * `find` can report a DIRECTORY, and `store.openFile()` has no type guard: a
 * click used to hand the directory path to the editor (the Host answered
 * "not a file: … is a directory" and the surface was switched for nothing).
 */
export function nameHitAction(hit: { isDir: boolean }): 'reveal' | 'open' {
  return hit.isDir ? 'reveal' : 'open'
}

/** True when a rejection is a user cancel (not a failure to report). */
export function isSearchCancellation(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) return true
  return error instanceof Error && error.name === 'AbortError'
}

/** Set once the Host proved it has no exec-stream route (older Host fallback). */
let contentSearchStreamUnsupported = false
/** Cap for the streamed content-search output (the parser caps hits anyway). */
const CONTENT_STREAM_ACCUM_CAP = 8 * 1024 * 1024

/**
 * One content search over the STREAMING exec route.
 *
 * `api.exec` cannot be cancelled: a replaced query left the remote `grep`
 * running for its whole 120 s budget while the client ignored the answer.
 * `execStream` carries an AbortSignal and the Host kills the remote process
 * group when the response closes, so a cancelled search really stops. The
 * route forwards output as SSE frames instead of `stdout`/`stderr`, so they are
 * accumulated here and handed to the same parser as before. A Host without the
 * route (404/405) is remembered and served by `api.exec` from then on.
 */
export async function runContentSearch(alias: string, command: string, signal: AbortSignal): Promise<RemoteExecResult> {
  if (contentSearchStreamUnsupported) return api.exec(alias, command, 120_000)
  let stdout = ''
  let stderr = ''
  const append = (stream: 'out' | 'err', text: string): void => {
    if (stdout.length + stderr.length >= CONTENT_STREAM_ACCUM_CAP) return
    if (stream === 'out') stdout += text
    else stderr += text
  }
  try {
    const result = await api.execStream(alias, command, 120_000, {
      signal,
      onData: (stream, text) => append(stream === 'out' ? 'out' : 'err', text),
    })
    return { ...result, stdout, stderr }
  } catch (error) {
    if (isSearchCancellation(error, signal)) throw error
    if (error instanceof RemoteApiError && (error.status === 404 || error.status === 405)) {
      contentSearchStreamUnsupported = true
      return api.exec(alias, command, 120_000)
    }
    throw error
  }
}

export function SearchView(): ReactNode {
  const store = useExplorer()
  const { t, alias, root, roots, repoRoot } = store
  const [mode, setModeState] = useState<Mode>(readMode)
  const [query, setQuery] = useState('')
  /** Absolute remote directory the search runs in ('' = workspace root). */
  const [scope, setScope] = useState('')
  const [options, setOptions] = useState<ContentOptions>(readOptions)
  /**
   * What the scope box SHOWS while it is being typed.
   *
   * The box used to render a value DERIVED from `scope` and write `scope` on
   * every keystroke; each character was re-normalized into a different string,
   * so the caret jumped and the field could not be typed into at all (the
   * reported 「范围…没法手动输入」). Typing now edits this draft, and Enter/blur
   * commits it through `resolveScopeInput`.
   */
  const [scopeDraft, setScopeDraft] = useState(() => (scope === '' ? '' : relativeTo(root, scope)))
  /** Same draft/commit split for the exclusion patterns (one comma-separated line). */
  const [excludesDraft, setExcludesDraft] = useState(() => formatExcludeList(options.excludes))
  /** The remote directory picker (double-click the scope box, or its folder button). */
  const [showScopePicker, setShowScopePicker] = useState(false)
  /**
   * The same picker, raised from the EXCLUDES field.
   *
   * A separate flag rather than a "which field asked" string: the two pickers
   * are never open together, and `onPick` is the only place that needs to know
   * which field it is filling.
   */
  const [showExcludesPicker, setShowExcludesPicker] = useState(false)

  const [nameHits, setNameHits] = useState<SearchHit[]>([])
  const [nameTruncated, setNameTruncated] = useState(false)
  const [contentHits, setContentHits] = useState<ContentHit[]>([])
  const [contentTruncated, setContentTruncated] = useState(false)
  const [linesClipped, setLinesClipped] = useState(false)
  const [busy, setBusy] = useState(false)
  const [ran, setRan] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  /** Non-fatal stderr from the last answered content search. */
  const [warning, setWarning] = useState<string | undefined>(undefined)
  /**
   * Tool the last content search actually used.
   *
   * `undefined` until an answer arrives (or when an older Host does not report
   * it). It gates the "path exclusions do not work here" note: that note is only
   * true when `grep` ran, and showing it on a host WITH ripgrep was pure noise.
   */
  const [searchTool, setSearchTool] = useState<'rg' | 'grep' | undefined>(undefined)
  const seq = useRef(0)
  /** Aborts the in-flight content search when the query changes/clears. */
  const runAbort = useRef<AbortController | undefined>(undefined)
  const menu = useContextMenu()

  /** Nothing may keep streaming after the panel is gone. */
  useEffect(() => () => { runAbort.current?.abort() }, [])

  /** Directory label for a hit: relative to its owning root (prefixed outside the primary). */
  const hitDirLabel = (path: string): string => {
    for (const r of roots) {
      const rel = relativeTo(r.path, path)
      if (rel !== path) {
        return roots.length > 1 && r.id !== 'main'
          ? `${baseName(r.path)}${rel === '' ? '' : `/${rel}`}`
          : rel
      }
    }
    return relativeTo(root, path)
  }

  const effectiveScope = scope === '' ? root : scope
  const scopeLabel = useMemo(() => {
    if (effectiveScope === '' || root === '') return ''
    if (effectiveScope === root) return root
    return relativeTo(root, effectiveScope)
  }, [effectiveScope, root])

  /**
   * Keep the draft in step with the scope when something ELSE moves it: a
   * "Find in Folder…" request from the tree, or a workspace switch that resets a
   * scope the new root does not own.
   */
  useEffect(() => {
    setScopeDraft(scope === '' ? '' : relativeTo(root, scope))
  }, [scope, root])

  /** Commit the typed scope; an outside-the-workspace entry is refused. */
  const commitScope = useCallback((): void => {
    const next = resolveScopeInput(scopeDraft, root)
    if (next === undefined) {
      // Refused: put back what is actually in effect, so the box never claims a
      // scope the searches do not use.
      setScopeDraft(scope === '' ? '' : relativeTo(root, scope))
      return
    }
    setScope(next)
  }, [scopeDraft, root, scope])

  const setMode = useCallback((next: Mode): void => {
    setModeState(next)
    try {
      localStorage.setItem(MODE_KEY, next)
    } catch {
      // Private mode: ignore.
    }
  }, [])

  const setOption = useCallback((patch: Partial<ContentOptions>): void => {
    // Persist OUTSIDE the updater: a state updater must be pure, and React may
    // invoke it more than once for one update (StrictMode, replay), which
    // would repeat the localStorage write.
    setOptions(prev => {
      const next = { ...prev, ...patch }
      try {
        localStorage.setItem(OPTIONS_KEY, JSON.stringify(next))
      } catch {
        // Private mode: ignore.
      }
      return next
    })
  }, [])

  /** Commit the typed exclusion patterns (declared after `setOption` uses it). */
  const commitExcludes = useCallback((): void => {
    const next = parseExcludeList(excludesDraft)
    // No-op commits must not disturb anything: `setOption` stores a NEW array, and
    // the debounced run compares by identity — an unchanged blur would therefore
    // re-run a full remote search and rewrite localStorage for nothing.
    if (next.length === options.excludes.length
      && next.every((item, index) => item === options.excludes[index])) {
      setExcludesDraft(formatExcludeList(options.excludes))
      return
    }
    setOption({ excludes: next })
    setExcludesDraft(formatExcludeList(next))
  }, [excludesDraft, options.excludes, setOption])

  const run = useCallback(async (text: string, activeMode: Mode, dir: string, opts: ContentOptions): Promise<void> => {
    const trimmed = text.trim()
    if (trimmed === '' || alias === '' || dir === '') {
      // Invalidate any in-flight request BEFORE bailing out: otherwise the
      // sequence counter keeps its old value, a late response still matches
      // its own ticket, and results for a query the user already cleared (or
      // for the previous workspace) get rendered into the empty panel.
      seq.current += 1
      // Stop the remote grep instead of only ignoring its answer (it used to
      // keep a channel busy for the whole 120 s budget).
      runAbort.current?.abort()
      runAbort.current = undefined
      setBusy(false)
      setNameHits([])
      setContentHits([])
      setRan(false)
      setError(undefined)
      setWarning(undefined)
      // The truncation banners describe the answer that just went away; left
      // set, they would hang over an empty panel and read as a claim about the
      // cleared query. `visibleSearchBanners` is the other half of this guard
      // (it also keeps the content flags out of the name mode).
      setNameTruncated(false)
      setContentTruncated(false)
      setLinesClipped(false)
      return
    }
    const ticket = ++seq.current
    // D4-N3: supersede any in-flight search whichever mode this run is. The
    // abort used to live only in the content branch, so switching
    // content -> name left the old grep/rg running out its 120 s budget in
    // the background (its result was seq-ignored, but the slot/CPU was spent).
    runAbort.current?.abort()
    runAbort.current = undefined
    setBusy(true)
    setError(undefined)
    setWarning(undefined)
    // A banner must never outlive the answer it describes: clear the ones this
    // run is about to refresh, so switching modes/queries cannot show the
    // previous answer's "truncated" while the new one is still on the wire.
    if (activeMode === 'name') setNameTruncated(false)
    else {
      setContentTruncated(false)
      setLinesClipped(false)
    }
    try {
      // Multi-root fan-out only for the unscoped (whole-workspace) case: an
      // explicit scope already names exactly one tree.
      const fanOut = scope === '' && roots.length > 1
      if (activeMode === 'name') {
        if (fanOut) {
          // One root failing must not blank the roots that answered (the
          // content fan-out degrades the same way): keep the successes,
          // surface the failures as a warning; all-failed stays an error.
          const settled = await Promise.allSettled(roots.map(r => searchFiles(alias, r.path, trimmed)))
          if (seq.current !== ticket) return
          const failures: string[] = []
          const succeeded: { root: (typeof roots)[number]; result: Awaited<ReturnType<typeof searchFiles>> }[] = []
          settled.forEach((outcome, index) => {
            const r = roots[index] as (typeof roots)[number]
            if (outcome.status === 'fulfilled') succeeded.push({ root: r, result: outcome.value })
            else failures.push(`${r.path}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`)
          })
          if (succeeded.length === 0) throw failures[0] !== undefined ? new Error(failures[0]) : new Error('search failed')
          setNameHits(succeeded.flatMap(({ root: r, result }) =>
            result.hits.map(hit => ({
              ...hit,
              rootId: r.id,
              dir: r.id === 'main' ? hit.dir : hit.dir === '' ? baseName(r.path) : `${baseName(r.path)}/${hit.dir}`,
            }))))
          setNameTruncated(succeeded.some(({ result }) => result.truncated) || failures.length > 0)
          if (failures.length > 0) setWarning(failures.join(' '))
        } else {
          const result = await searchFiles(alias, dir, trimmed)
          if (seq.current !== ticket) return
          setNameHits(result.hits)
          setNameTruncated(result.truncated)
        }
        setContentHits([])
      } else {
        // Replace (not just ignore) the previous search: abort first so the
        // remote process group stops, then run this one with its own controller.
        // (Explicit ref type: flow narrowing above has already seen
        // `current` as undefined on another path, which would make a plain
        // `runAbort.current?.abort()` a `never` here.)
        ;(runAbort as { current: AbortController | undefined }).current?.abort()
        const controller = new AbortController()
        runAbort.current = controller
        // Unscoped multi-root searches fan out per root (sequentially, one
        // remote grep at a time); a scoped or single-root search is the
        // original one-shot path through the same loop with one target.
        const targets = fanOut ? roots.map(r => ({ path: r.path, workspaceRoot: r.path })) : [{ path: dir, workspaceRoot: root }]
        const mergedHits: ContentHit[] = []
        const failures: string[] = []
        const warnings: string[] = []
        let anyTruncated = false
        let anyClipped = false
        let tool: 'rg' | 'grep' | undefined
        for (const target of targets) {
          if (seq.current !== ticket || controller.signal.aborted) return
          const command = contentSearchCommand(target.path, trimmed, {
            ...DEFAULT_CONTENT_OPTIONS,
            caseSensitive: opts.caseSensitive,
            wholeWord: opts.wholeWord,
            regex: opts.regex,
            respectGitignore: opts.respectGitignore,
            excludes: opts.excludes,
            // The builder turns each pattern into the glob `rg` can actually match
            // (a leading double-star anchor for a relative path — see `excludeGlobFor`), and needs
            // the workspace root to fold an absolute pattern first.
            workspaceRoot: target.workspaceRoot,
          })
          const result = await runContentSearch(alias, command, controller.signal)
          if (seq.current !== ticket) return
          // The tool that ran decides whether path-shaped exclusions applied at
          // all, so record it (and keep the marker out of the prose below).
          tool ??= searchToolFromStderr(result.stderr)
          const cleanStderr = stripSearchToolMarker(result.stderr)
          const failure = contentSearchError(result)
          if (failure !== undefined) {
            // grep/rg exit 1 when nothing matched — that is a result, not a
            // failure, so only a non-empty stderr with no output counts as an
            // error. The command wrapper exits with the tool's real status.
            // One root failing does not blank the others' hits (see below).
            failures.push(failure)
            continue
          }
          // Pass the same caps the command above was built with, so the
          // "line clipped" flag reflects the real `cut` width.
          // Fan-out merges under the same total cap.
          const remaining = DEFAULT_CONTENT_OPTIONS.maxResults - mergedHits.length
          const parsed = remaining > 0
            ? parseContentHits(result.stdout, remaining, DEFAULT_CONTENT_OPTIONS.maxLineChars)
            : { hits: [] as ContentHit[], truncated: true, linesClipped: false }
          mergedHits.push(...parsed.hits)
          if (parsed.truncated) anyTruncated = true
          if (parsed.linesClipped) anyClipped = true
          // Warnings with hits used to be dropped on the floor by the `else`
          // branch: keep them visible above the results.
          const warningText = stderrWarning(cleanStderr)
          if (warningText !== undefined) warnings.push(warningText)
        }
        if (runAbort.current === controller) runAbort.current = undefined
        setSearchTool(tool)
        if (failures.length === targets.length) {
          // Every target failed: the original error surface, unchanged.
          setContentHits([])
          setContentTruncated(false)
          setLinesClipped(false)
          setError(failures[0] as string)
        } else {
          setContentHits(mergedHits)
          setContentTruncated(anyTruncated || mergedHits.length >= DEFAULT_CONTENT_OPTIONS.maxResults)
          setLinesClipped(anyClipped)
          setNameHits([])
          const notes = [...warnings, ...failures]
          setWarning(notes.length > 0 ? notes.join(' ') : undefined)
        }
      }
      setRan(true)
    } catch (caught) {
      if (seq.current !== ticket) return
      // A cancelled search is not an error: the ticket already moved on.
      if (isSearchCancellation(caught, activeMode === 'content' ? runAbort.current?.signal : undefined)) {
        setBusy(false)
        return
      }
      setError(caught instanceof Error ? caught.message : String(caught))
      setContentHits([])
      setNameHits([])
      setRan(true)
    } finally {
      if (seq.current === ticket) setBusy(false)
    }
  // `root` is a dependency because the exclusion patterns are normalized against
  // it; leaving it out of the array would let a workspace switch keep running
  // with the previous root's prefix stripping. `roots`/`scope` join it for
  // the multi-root fan-out decision.
  }, [alias, root, roots, scope])

  // Debounced run on every input change (query, mode, scope, toggles).
  useEffect(() => {
    const timer = setTimeout(() => { void run(query, mode, effectiveScope, options) }, 350)
    timer.unref?.()
    return () => clearTimeout(timer)
  }, [query, mode, effectiveScope, options, run])

  // A scoped request from the tree ("Find in Folder…").
  const request = store.searchRequest
  useEffect(() => {
    if (request === undefined) return
    setMode(request.mode)
    setScope(request.scope === root ? '' : request.scope)
    setQuery(request.query)
  }, [request?.id])

  /**
   * A workspace switch invalidates an absolute scope.
   *
   * The scope is an absolute remote path from the previous workspace; running
   * `find`/`grep` with it against the NEW alias searches a tree that host may
   * not have (or a different one at the same spelling). Reset to the workspace
   * root instead of sending the stale path. The scope setter and this effect
   * cannot fight: the request effect above runs first, and a scope that belongs
   * to the new root is left alone.
   */
  useEffect(() => {
    if (scope !== '' && !roots.some(r => scopeBelongsToRoot(scope, r.path))) setScope('')
  }, [scope, root, roots, alias])

  /**
   * A hit ALWAYS opens the file.
   *
   * It used to open the diff instead whenever the file had a status mark, which
   * is wrong for a search result: the user is looking for the file, not for its
   * change, and for a path the index knows nothing about (untracked, or a mark
   * that belongs to another repository root) that "diff" rendered EMPTY — the
   * panel called it "no differences" and there was no way to see the content,
   * not even by double-clicking. The diff has its own entry points (the source
   * control panel and the change review dock).
   */
  const openHit = (path: string, line?: number): void => {
    store.openFile(path, line === undefined ? undefined : { line })
  }

  /** Absolute path of one NAME hit, plus the DIRECTORY a menu action should use. */
  const nameHitPaths = (hit: SearchHit): { abs: string; dir: string } => {
    // Fan-out hits are relative to THEIR root, not the primary: absolutize
    // against the owning root or a non-primary hit silently opens the
    // primary root's same-named file.
    const hitRoot = hit.rootId !== undefined ? roots.find(r => r.id === hit.rootId)?.path : undefined
    const base = (hitRoot ?? effectiveScope).replace(/\/+$/, '')
    const abs = `${base}/${hit.path}`
    // A directory hit (only the `find` fallback reports those) is its own
    // folder; a file hit's actions target the folder it lives in.
    const dir = hit.isDir ? abs : (abs.slice(0, abs.lastIndexOf('/')) || '/')
    return { abs, dir }
  }

  /** Download one found path (a file, or a directory as a `.tar.gz`). */
  const downloadHit = (hit: SearchHit): void => {
    const { abs } = nameHitPaths(hit)
    startDownload(alias, abs, { name: baseName(abs), directory: hit.isDir })
  }

  /**
   * Right-click on a name result: what one does with a found path.
   *
   * "Relative" is relative to the REPOSITORY when the workspace sits inside one
   * (the same relative form the tree's own menu copies), else absolute — which
   * is what makes the copied value paste straight into a shell that already ran
   * `cd` into the repo. Directories only get the copy/reveal/terminal entries:
   * there is no file to open in the editor.
   */
  const openHitMenu = (event: React.MouseEvent, hit: SearchHit): void => {
    event.preventDefault()
    event.stopPropagation()
    const { abs, dir } = nameHitPaths(hit)
    const rel = repoRelative(repoRoot, abs) || abs
    menu.open(event.clientX, event.clientY, [
      { label: t('files.copyAbs'), onSelect: () => { void copyText(abs); toast(t('files.copiedClipboard')) } },
      { label: t('files.copyRel'), onSelect: () => { void copyText(rel); toast(t('files.copiedClipboard')) } },
      { label: t('files.download'), onSelect: () => { downloadHit(hit) } },
      {
        label: t('files.openInFloat'),
        onSelect: () => { store.openInFloatEditor(abs) },
        disabled: !store.floatAvailable || hit.isDir,
        separated: true,
      },
      { label: t('search.revealInExplorer'), onSelect: () => { store.revealInExplorer(dir) } },
      { label: t('search.openInTerminal'), onSelect: () => { store.openTerminalAt(dir) } },
    ])
  }

  const groups = useMemo(() => groupHits(contentHits), [contentHits])

  /**
   * The content query, compiled ONCE per (text, flags) instead of once per
   * result row.
   *
   * `splitMatches` compiles a `RegExp` on every call, and it is called from
   * inside the row's JSX — so a 400-hit result rebuilt 400 regexes on every
   * render, and this panel re-renders on every store publish (it subscribes to
   * the whole store). Passing the compiled pattern down makes that one
   * compile per query change. A pattern that does not compile yields null, and
   * `splitMatches` falls back to the literal match it already implements.
   */
  const contentPattern = useMemo(() => {
    const text = query.trim()
    if (text === '' || !options.regex) return null
    try {
      return new RegExp(text, options.caseSensitive ? 'g' : 'gi')
    } catch {
      return null
    }
  }, [query, options.regex, options.caseSensitive])

  const toggle = (title: string, active: boolean, onClick: () => void, body: ReactNode): ReactNode => (
    <button
      type="button"
      className={`rvs-toggle${active ? ' active' : ''}`}
      title={title}
      aria-pressed={active}
      onClick={onClick}
    >
      {body}
    </button>
  )

  const count = mode === 'name' ? nameHits.length : contentHits.length
  // One rule for "may this banner be on screen": answered, in this mode, and
  // the flag belongs to the answer that is actually visible.
  const banners = visibleSearchBanners({ mode, ran, nameTruncated, contentTruncated, linesClipped })

  /** Exclusion patterns the `grep` fallback cannot honour (reported above the list). */
  const grepUnsupported = useMemo(
    () => unsupportedForGrep(options.excludes, root),
    [options.excludes, root],
  )

  return (
    <div className="rvs-pane grow">
      <div className="rvs-header">
        <span className="rvs-title">{t('tab.search')}</span>
        {busy && <MiniSpinner />}
        <span className="rvs-count">{count > 0 ? count : ''}</span>
      </div>

      <div className="rvs-search-row">
        <span className="rvs-node-icon" title={mode === 'name' ? t('search.modeNameHint') : t('search.modeContentHint')}>
          {mode === 'name' ? <IconFileSearch size={15} /> : <IconContentSearch size={15} />}
        </span>
        <Segmented<Mode>
          value={mode}
          onChange={setMode}
          options={[
            { id: 'name', label: t('search.modeName'), title: t('search.modeNameHint') },
            { id: 'content', label: t('search.modeContent'), title: t('search.modeContentHint') },
          ]}
        />
      </div>

      <div className="rvs-search-row" style={{ borderBottom: mode === 'content' ? 'none' : undefined }}>
        <input
          className="rvs-input"
          placeholder={mode === 'name' ? t('search.placeholder') : t('search.placeholderContent')}
          value={query}
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // An IME candidate window uses Enter to pick a character and Escape
            // to drop it. Searching then would submit a half-composed query,
            // and clearing the field would wipe the composing text; skipping
            // preventDefault keeps the candidate commit alive. `isComposing` is
            // the platform-agnostic signal; `keyCode === 229` is the fallback
            // for engines that dispatch compositionend before this keydown
            // (Chrome), so that one Enter cannot run twice.
            if (e.nativeEvent.isComposing === true || e.keyCode === 229) return
            if (e.key === 'Enter') {
              e.preventDefault()
              void run(query, mode, effectiveScope, options)
            } else if (e.key === 'Escape') {
              setQuery('')
            }
          }}
        />
        {mode === 'content' && (
          <span className="rvs-toggles">
            {toggle(t('search.matchCase'), options.caseSensitive, () => setOption({ caseSensitive: !options.caseSensitive }), <IconCase size={14} />)}
            {toggle(t('search.wholeWord'), options.wholeWord, () => setOption({ wholeWord: !options.wholeWord }), <IconWholeWord size={14} />)}
            {toggle(t('search.useRegex'), options.regex, () => setOption({ regex: !options.regex }), <IconRegex size={14} />)}
          </span>
        )}
      </div>

      {/*
        The scope row is shown in BOTH modes: "search only in this folder" is as
        useful for a file-name search as for a content one, and hiding it in the
        name mode was the reported gap.

        It edits a DRAFT (`scopeDraft`) and commits on Enter/blur. Rendering a
        derived value and writing the scope on every keystroke re-normalized each
        character into a different string, so the caret jumped and the field
        could not be typed into — the other half of the report.
      */}
      <div className="rvs-search-row rvs-search-row-tight">
        <span className="rvs-scope-label" title={t('search.inFolderHint')}>{t('search.inFolder')}</span>
        <input
          className="rvs-input"
          placeholder={t('search.inFolderPlaceholder')}
          value={scopeDraft}
          spellCheck={false}
          // Double-click opens the remote directory picker. The typed path stays
          // the primary way to set a scope (it is what the user asked to be able
          // to type); browsing is the fallback for "I don't remember the path".
          title={t('search.scopeDoubleClickHint')}
          onDoubleClick={() => setShowScopePicker(true)}
          onChange={(e) => setScopeDraft(e.target.value)}
          onBlur={commitScope}
          onKeyDown={(e) => {
            // An IME candidate window owns Enter while composing.
            if (e.nativeEvent.isComposing === true || e.keyCode === 229) return
            if (e.key === 'Enter') {
              e.preventDefault()
              commitScope()
            } else if (e.key === 'Escape') {
              setScopeDraft('')
              setScope('')
            }
          }}
        />
        <button
          type="button"
          className="rvs-hbtn"
          title={t('search.browseScope')}
          aria-label={t('search.browseScope')}
          onClick={() => setShowScopePicker(true)}
        >
          <IconFindInFolder size={14} />
        </button>
        <button
          type="button"
          className="rvs-hbtn"
          title={t('search.resetScope')}
          aria-label={t('search.resetScope')}
          onClick={() => { setScopeDraft(''); setScope('') }}
        >
          <IconClose size={13} />
        </button>
      </div>

      {mode === 'content' && (
        <>
          <div className="rvs-search-row rvs-search-row-tight">
            <span className="rvs-scope-label" title={t('search.excludesHint')}>{t('search.excludes')}</span>
            <input
              className="rvs-input"
              placeholder={t('search.excludesPlaceholder')}
              value={excludesDraft}
              spellCheck={false}
              title={t('search.excludesHint')}
              // Same affordance as the scope field: the two rows look identical,
              // so a double-click that works in one and does nothing in the other
              // reads as a broken control (the reported gap).
              onDoubleClick={() => setShowExcludesPicker(true)}
              onChange={(e) => setExcludesDraft(e.target.value)}
              onBlur={commitExcludes}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing === true || e.keyCode === 229) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commitExcludes()
                } else if (e.key === 'Escape') {
                  setExcludesDraft(formatExcludeList(options.excludes))
                }
              }}
            />
            <button
              type="button"
              className="rvs-hbtn"
              title={t('search.browseExcludes')}
              aria-label={t('search.browseExcludes')}
              onClick={() => setShowExcludesPicker(true)}
            >
              <IconFindInFolder size={14} />
            </button>
          </div>
          {/*
            A real checkbox, not the `.rvs-toggle` button: that style belongs to
            the grouped `Aa / ab_ / .*` strip (22 px tall, right border only), so
            standalone it was shorter than the inputs next to it and showed a
            stray edge — the reported 「没对齐」. A checkbox also states the state
            the user is choosing ("is the ignore list followed?"), which the
            previous 「忽略清单」 label did not.
          */}
          <label className="rvs-check" title={t('search.respectGitignoreHint')}>
            <input
              type="checkbox"
              checked={options.respectGitignore}
              onChange={(e) => setOption({ respectGitignore: e.target.checked })}
            />
            <span>{t('search.respectGitignore')}</span>
          </label>
        </>
      )}

      {error !== undefined && <div className="rvs-banner error">{error}</div>}
      {warning !== undefined && <div className="rvs-banner warn">{t('search.stderrWarn').replace('{detail}', warning)}</div>}
      {banners.contentTruncated && <div className="rvs-banner warn">{t('search.truncated')}</div>}
      {banners.linesClipped && <div className="rvs-banner warn">{t('search.linesClipped')}</div>}

      {/*
        Only when the search REALLY fell back to `grep`: it compares basenames
        only, so a path-shaped exclusion cannot be expressed there. This note used
        to be shown whenever such a pattern existed — on hosts with ripgrep too,
        where it was a caveat about a fallback nobody used (reported as 「显示的
        这一行是啥意思」). Saying it when it applies beats both alternatives:
        silently applying a shorter list, or silently over-excluding by the last
        segment.
      */}
      {mode === 'content' && searchTool === 'grep' && grepUnsupported.length > 0 && (
        <div className="rvs-banner warn">
          {t('search.excludesNoGrepFallback').replace('{count}', String(grepUnsupported.length))}
        </div>
      )}

      <div className="rvs-scroll">
        {!ran && query.trim() === '' && (
          <div className="rvs-empty">{mode === 'name' ? t('search.hint') : t('search.hintContent')}</div>
        )}

        {mode === 'name' && (
          <>
            {ran && nameHits.length === 0 && query.trim() !== '' && <div className="rvs-empty">{t('search.empty')}</div>}
            {nameHits.map(hit => (
              <button
                key={`${hit.rootId ?? ''}:${hit.path}`}
                type="button"
                className="rvs-hit"
                title={hit.path}
                onClick={() => {
                  // A `find` hit can be a DIRECTORY: opening it as a file asks
                  // the Host to read a directory and switches the surface for
                  // nothing. Reveal it in the explorer instead (same action the
                  // right-click menu offers for directories).
                  const { abs } = nameHitPaths(hit)
                  if (nameHitAction(hit) === 'reveal') store.revealInExplorer(abs)
                  else openHit(abs)
                }}
                onContextMenu={(event) => { openHitMenu(event, hit) }}
              >
                <span className="rvs-node-icon">
                  {hit.isDir ? <span style={{ color: 'var(--rvs-fg3)' }}>▸</span> : <FileIcon path={hit.path} size={14} />}
                </span>
                <span className="rvs-hit-name">{hit.name}</span>
                {hit.dir !== '' && <span className="rvs-hit-dir">{hit.dir}</span>}
              </button>
            ))}
            {banners.nameTruncated && <div className="rvs-empty">{t('search.truncated')}</div>}
          </>
        )}

        {mode === 'content' && (
          <>
            {ran && contentHits.length === 0 && query.trim() !== '' && error === undefined && (
              <div className="rvs-empty">{t('search.emptyContent').replace('{scope}', scopeLabel || root)}</div>
            )}
            {groups.map(group => (
              <div key={group.path}>
                <button
                  type="button"
                  className="rvs-hit rvs-hit-file"
                  title={group.path}
                  onClick={() => openHit(group.path, group.hits[0]?.line)}
                >
                  <span className="rvs-node-icon"><FileIcon path={group.path} size={14} /></span>
                  <span className="rvs-hit-name">{baseName(group.path)}</span>
                  <span className="rvs-hit-dir">{hitDirLabel(group.path)}</span>
                  <span className="rvs-hit-count">{group.hits.length}</span>
                </button>
                {group.hits.map(hit => (
                  <button
                    key={hit.line}
                    type="button"
                    className="rvs-hit rvs-hit-line"
                    title={`${group.path}:${hit.line}`}
                    onClick={() => openHit(group.path, hit.line)}
                  >
                    <span className="rvs-hit-lineno">{hit.line}</span>
                    <span className="rvs-hit-text">
                      {splitMatches(hit.text, query.trim(), options.regex, options.caseSensitive, contentPattern).map((part, index) => (
                        part.hit
                          ? <mark key={index} className="rvs-mark">{part.text}</mark>
                          : <span key={index}>{part.text}</span>
                      ))}
                    </span>
                  </button>
                ))}
              </div>
            ))}
          </>
        )}
      </div>
      {menu.menu !== undefined && (
        <ContextMenu x={menu.menu.x} y={menu.menu.y} entries={menu.menu.entries} onClose={menu.close} />
      )}
      {/*
        The browse fallback for the scope box: the same remote directory picker
        the workspace wizard uses, so "pick a folder" looks and behaves the same
        everywhere in this plugin. A picked folder becomes the scope; picking the
        workspace root means "the whole workspace", which is the empty scope.
      */}
      <RemoteDirectoryPicker
        t={t}
        open={showScopePicker}
        title={t('search.browseScopeTitle')}
        alias={alias}
        initialPath={effectiveScope === '' ? root : effectiveScope}
        onPick={(picked) => {
          setShowScopePicker(false)
          const next = picked === root.replace(/\/+$/, '') ? '' : picked
          setScope(next)
          setScopeDraft(next === '' ? '' : relativeTo(root, next))
        }}
        onCancel={() => setShowScopePicker(false)}
      />
      {/* Same picker, filling the exclusion list instead of the scope. */}
      <RemoteDirectoryPicker
        t={t}
        open={showExcludesPicker}
        title={t('search.browseExcludesTitle')}
        alias={alias}
        initialPath={effectiveScope === '' ? root : effectiveScope}
        onPick={(picked) => {
          setShowExcludesPicker(false)
          /**
           * A picked FOLDER is added as its WORKSPACE-RELATIVE path — the
           * spelling the tree shows, and the one `excludeGlobFor` anchors with
           * a leading double-star anchor when it builds the glob.
           *
           * Measured (rg 15.2.0, absolute directory argument as the command
           * sends): a multi-segment relative pattern matches NOTHING against
           * `rg`'s absolute output (`v_sys/frameworks/base` was the reported
           * bug), while the same pattern prefixed with a double-star anchor matches, and a bare
           * name matches by basename at any depth. So the stored form stays the
           * human spelling and the COMMAND converts it.
           *
           * Added to what is TYPED, not to the last committed list: the field may
           * hold edits that were never applied (blur is the commit).
           */
          const relative = relativeTo(root, picked)
          if (relative === undefined || relative === '') return
          const typed = parseExcludeList(excludesDraft)
          // Append to the parsed list directly — do NOT join the two and parse
          // again: re-parsing splits any pattern containing the separator, so a
          // picked folder whose name contains a space became two broken entries.
          const next = typed.includes(relative) ? typed : [...typed, relative]
          setOption({ excludes: next })
          setExcludesDraft(formatExcludeList(next))
        }}
        onCancel={() => setShowExcludesPicker(false)}
      />
    </div>
  )
}
