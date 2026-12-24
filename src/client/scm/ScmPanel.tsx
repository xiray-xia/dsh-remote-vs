/**
 * Source control panel: commit box, changes (unstaged + untracked), staged
 * changes, stash stack, and the repository block (branch, ahead/behind, sync,
 * branches and remotes).
 *
 * All verbs go to the remote host through `scm/actions`; destructive ones
 * (discard, delete branch, drop stash, push) raise the themed confirm first,
 * and every successful write refreshes the shared status so the tree markers
 * and the change list never disagree.
 */
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode } from 'react'
import type { GitBranch, GitRemote, GitStash, RemoteExecResult } from '../../protocol.ts'
import { dropUntrackedDirPaths, gitReadSettleMs, gitState, shallowEqual, useExplorerSelector, type ExplorerValue } from '../store.tsx'
import { RemoteApiError, gitTimeoutMs } from '../api.ts'
import {
  branchOp,
  commitAll,
  discardPaths,
  GitOpError,
  initRepo,
  loadBranches,
  loadRemotes,
  loadStashes,
  lastCommitMessage,
  patchFileName,
  probePatchTarget,
  pushWithRefspec,
  remoteOp,
  runPatchGenerate,
  stashOp,
  streamNetworkVerb,
  streamPatchGenerate,
  syncRepo,
  type PatchKind,
} from './actions.ts'
import { appendExecOutput, formatElapsed, networkBudgetMs, type PushTarget } from '../exec-output.ts'
import { ExecPanel, type ExecPanelState } from './ExecPanel.tsx'
import type { ChangeEntry } from './status-map.ts'
import { rowVerb } from './status-map.ts'
import { ReadQueue } from './read-queue.ts'
import { setVisibleStageRepository } from './stage-queue.ts'
import { readScmExtras, repoCacheKey, writeScmExtras, type ScmExtrasSnapshot } from './panel-cache.ts'
import { RepoPicker } from './RepoPicker.tsx'
import {
  IconBranch,
  IconButton,
  IconCheck,
  IconChevronRight,
  IconClose,
  IconDiff,
  IconFolder,
  IconPlus,
  IconRefresh,
  IconSync,
  IconTrash,
  IconUndo,
  ContextMenu,
  ExplorerFileIcon,
  ExplorerFolderIcon,
  MiniSpinner,
  baseName,
  confirmDialog,
  fullTime,
  gitStatusClass,
  gitLetter,
  isPreviewOnlyFile,
  promptDialog,
  relTime,
  toast,
  useContextMenu,
} from '../vsc/kit.tsx'

const MSG_KEY = 'dsh-remote-vs.commitMsg'
/** Remembered custom push refspec (Gerrit shape); absent = never customized. */
const PUSH_REFSPEC_KEY = 'dsh-remote-vs.pushRefspec'

/**
 * 折叠分区标题栏：真正的 `<button aria-expanded>` + 平级 actions。
 *
 * 原来整行是 `<div onClick>`：鼠标能折，键盘既不能聚焦也不知道当前是展开还是收起
 * （审核 S-34）。标题按钮与动作按钮必须平级 —— `IconButton` 不能嵌进 `<button>`
 * 里（交互元素嵌套既无效又会被读屏读乱），所以 `actions` 由调用方传入、渲染在
 * 按钮旁边。`.rvs-scm-head` 仍是原来的 flex 行（hover 底色/高度/内边距不动），
 * 按钮只做无边框透明的复位并占满剩余宽度，整行看上去仍是可点的标题栏。
 */
export function ScmSectionHead(props: {
  title: string
  count?: string | number | undefined
  collapsed: boolean
  actions: ReactNode
  onToggle: () => void
}): ReactNode {
  const { title, count, collapsed, actions, onToggle } = props
  return (
    <div className="rvs-scm-head">
      <button
        type="button"
        className="rvs-scm-head-toggle"
        aria-expanded={!collapsed}
        onClick={onToggle}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          flex: 1,
          minWidth: 0,
          height: '100%',
          padding: 0,
          border: 'none',
          background: 'transparent',
          color: 'inherit',
          font: 'inherit',
          textAlign: 'left',
          cursor: 'pointer',
        }}
      >
        <span className={`rvs-chevron${collapsed ? '' : ' open'}`}><IconChevronRight size={12} /></span>
        <span>{title}</span>
      </button>
      <span className="rvs-scm-head-actions">{actions}</span>
      {count !== undefined && count !== '' && count !== 0 && <span className="rvs-count">{count}</span>}
    </div>
  )
}

function readPushRefspec(): string {
  try {
    return localStorage.getItem(PUSH_REFSPEC_KEY) ?? ''
  } catch {
    return ''
  }
}

function writePushRefspec(value: string): void {
  try {
    if (value === '') localStorage.removeItem(PUSH_REFSPEC_KEY)
    else localStorage.setItem(PUSH_REFSPEC_KEY, value)
  } catch {
    // Ignore: a blocked localStorage must not break the push flow.
  }
}

/** Auto-refresh interval (seconds) for the panel; `0` = off. */
const REFRESH_SEC_KEY = 'dsh-remote-vs.scmRefreshSec'

function readRefreshSec(): number {
  try {
    const value = Number(localStorage.getItem(REFRESH_SEC_KEY))
    return value === 15 || value === 30 || value === 60 ? value : 0
  } catch {
    return 0
  }
}

/**
 * One extras read per repository at a time.
 *
 * The panel can ask for the same three lists twice at once — the visibility
 * effect when it comes back on screen and the ⟳ refresh — and two identical
 * `for-each-ref` / `stash list` walks of a monorepo are pure waste. Same
 * contracts as the git reads (`scm/read-queue.ts`): `join` for the automatic
 * path, `fresh` for a manual refresh.
 */
const extrasReads = new ReadQueue()

/** Stable empty lists: "this repository's side lists are not loaded (yet)". */
const NO_STASHES: GitStash[] = []
const NO_BRANCHES: GitBranch[] = []
const NO_REMOTES: GitRemote[] = []

function messageOf(error: unknown): string {
  return error instanceof GitOpError || error instanceof Error ? error.message : String(error)
}

/**
 * How often the live exec panel repaints its log tail and running clock.
 *
 * The tail is accumulated in a REF by the SSE callback (`execLog`), so this
 * cadence is the only thing that decides how often the panel paints: a
 * per-chunk setState would repaint for every line git prints.
 */
const EXEC_TICK_MS = 250

/**
 * The same tick while the SIDEBAR is parked.
 *
 * The exec panel is portaled to `<body>` (a running push must stay reachable
 * with its stop button even when another rail view is selected), so it is still
 * on screen and must keep moving — it just does not need 4 Hz for a log the user
 * is not looking at. Slowing down is what keeps that guarantee while parked.
 */
const EXEC_TICK_PARKED_MS = 1000

/**
 * The network verb's panel, ticking on ITS OWN state instead of the panel's.
 *
 * Why this is a component: the clock and the log tail are the only things that
 * change while a fetch/push runs, but the timer used to live in `ScmPanel` and
 * call `setExecPanel` — so every 250 ms the WHOLE source-control panel (up to
 * 4000 change rows, plus the repository/stash/branch sections) re-rendered for
 * a clock that belongs to one portaled box. Here the tick re-renders this small
 * component only; the parent still hears about the run exactly twice (start and
 * final status), which is the moment its own sections actually change.
 */
function LiveExecPanel(props: {
  state: ExecPanelState
  /** Reads the log the stream callback has accumulated so far (no state per chunk). */
  readLog: () => string
  onCancel: () => void
  onClose: () => void
  /** `false` = the SCM panel is parked (the portal itself stays visible). */
  visible: boolean
  t: (key: string) => string
}): ReactNode {
  const { state, readLog, visible, t } = props
  const running = state.status === 'running'
  const [output, setOutput] = useState(state.output)
  /** Revision counter only: `Date.now()` below is what the clock paints. */
  const [, bumpClock] = useState(0)
  /** The finished state carries the final log; only a running one grows. */
  const shown = running ? output : state.output
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => {
      const tail = readLog()
      // Same string = same log: keep the previous value so the fold/render
      // memo in `ExecPanel` is not invalidated by an identical copy.
      setOutput(previous => (previous === tail ? previous : tail))
      bumpClock(step => step + 1)
    }, visible ? EXEC_TICK_MS : EXEC_TICK_PARKED_MS)
    return () => window.clearInterval(timer)
  }, [running, visible, readLog])
  return (
    <ExecPanel
      state={{
        ...state,
        output: shown,
        // A finished run keeps the duration it ended with; a running one counts.
        elapsedMs: running ? Date.now() - state.startedAt : state.elapsedMs,
      }}
      onCancel={props.onCancel}
      onClose={props.onClose}
      t={t}
    />
  )
}

/**
 * Handlers a change row needs, held in a REF (the same pattern as
 * `ExplorerRowView` in the file tree).
 *
 * The panel rebuilds these closures on every render, and a render happens on
 * every store publish; passing them as props would make the memo on the row
 * pointless. The row reads them at CLICK time, so the current render's state is
 * what a click acts on.
 */
interface ChangeRowActions {
  activate: (entry: ChangeEntry, isStaged: boolean) => void
  openMenu: (event: ReactMouseEvent, entry: ChangeEntry) => void
  stage: (entry: ChangeEntry, isStaged: boolean) => void
  discard: (entry: ChangeEntry) => void
}

interface ChangeRowProps {
  entry: ChangeEntry
  isStaged: boolean
  depth: number
  /** An untracked-directory row whose files are already expanded below it. */
  expanded: boolean
  /** Any remote verb is running: every row's buttons are disabled together. */
  busy: boolean
  t: (key: string) => string
  actions: MutableRefObject<ChangeRowActions>
}

/**
 * One change row.
 *
 * Memoized on primitives, because the panel re-renders on every store publish
 * (an editor save is 3-4 publishes) and rebuilding a 4000-row list means ~8
 * elements per row every time. `entry` is a stable object from the store's
 * status buckets, so an unchanged row now skips its own render entirely.
 *
 * `depth > 0` means it is a file inside an expanded untracked directory: same
 * row, indented, and still fully actionable (staging such a file adds it to
 * "staged changes" — see `store.applyLocalStage`). An UNTRACKED DIRECTORY row
 * (`dir/`) is the one row whose click does not open a diff: it expands instead,
 * because `-u normal` reported the directory alone and its files are otherwise
 * invisible.
 */
const ChangeRowView = memo(function ChangeRowView(props: ChangeRowProps): ReactNode {
  const { entry, isStaged, depth, expanded, busy, t, actions } = props
  const expandable = !isStaged && entry.path.endsWith('/')
  const activate = (): void => { actions.current.activate(entry, isStaged) }
  return (
    <div
      className="rvs-scm-item"
      role="button"
      tabIndex={0}
      style={depth === 0 ? undefined : { paddingLeft: `${22 + depth * 12}px` }}
      title={expandable ? `${entry.path}\n${t('scm.dirToggle')}` : `${entry.path}\n${t('scm.openHint')}`}
      onClick={activate}
      onContextMenu={(event) => actions.current.openMenu(event, entry)}
      onKeyDown={(e) => {
        // Inner controls (the stage/discard IconButtons) own their keys: a
        // button Enter/Space must activate ONLY the button, not also bubble
        // here and open the diff / expand the directory (D6-S6).
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate() }
      }}
    >
      {/* The chevron slot is reserved on EVERY row (11px), so a directory row
          and its files stay in one column instead of shifting by an icon. */}
      <span className={`rvs-chevron${expanded ? ' open' : ''}`} style={{ width: 11 }} aria-hidden="true">
        {expandable ? <IconChevronRight size={11} /> : null}
      </span>
      {/* The rows carry the same themed artwork as the explorer tree: a changed
          file list is where "what kind of file is this" is scanned at a glance
          (a 40-row AOSP change set is unreadable as identical grey sheets). The
          host icon service and the light/dark skin still win, because this is
          the explorer tier, not the neutral chrome glyphs. */}
      <span className="rvs-node-icon">{expandable
        ? <ExplorerFolderIcon path={entry.path} open={expanded} size={14} />
        : <ExplorerFileIcon path={entry.path} size={14} />}</span>
      <span className="rvs-scm-path">{entry.path}</span>
      {(entry.oldPath ?? '') !== '' && <span className="rvs-scm-dir">← {entry.oldPath}</span>}
      <span className={`rvs-file-status rvs-letter-${gitStatusClass(entry.status)}`}>{gitLetter(entry.status)}</span>
      <span className="rvs-scm-actions">
        <IconButton
          title={isStaged ? t('scm.unstage') : t('scm.stage')}
          disabled={busy}
          onClick={() => actions.current.stage(entry, isStaged)}
        >
          {isStaged ? <IconClose size={12} /> : <IconPlus size={13} />}
        </IconButton>
        {!isStaged && (
          <IconButton
            title={entry.status === '?' ? t('scm.deleteUntracked') : t('scm.discard')}
            danger
            disabled={busy}
            onClick={() => actions.current.discard(entry)}
          >
            <IconTrash size={13} />
          </IconButton>
        )}
      </span>
    </div>
  )
})

/**
 * The store fields the panel reads — and ONLY those.
 *
 * The panel used to subscribe to the whole snapshot (`useExplorer()`), so every
 * publish repainted it: a save in the editor (3-4 publishes), a git refresh, a
 * rail switch. With the change list allowed to reach 4000 rows, that meant
 * rebuilding the whole list for a change in a field this panel does not read.
 * `useExplorerSelector` + `shallowEqual` re-render it only when one of the
 * fields below actually changed.
 *
 * Module-level so the selector identity is stable: between publishes the hook's
 * cache answers without running it. Actions are module-level functions in the
 * store (`build()` copies the same references every time), and `t`/`lang` are
 * constants, so they never invalidate the slice.
 */
const selectScmStore = (snapshot: ExplorerValue) => ({
  t: snapshot.t,
  lang: snapshot.lang,
  buckets: snapshot.buckets,
  head: snapshot.head,
  alias: snapshot.alias,
  root: snapshot.root,
  repoRoot: snapshot.repoRoot,
  repoSubdir: snapshot.repoSubdir,
  repoRootId: snapshot.repoRootId,
  scmRoot: snapshot.scmRoot,
  roots: snapshot.roots,
  repoWorkdir: snapshot.repoWorkdir,
  repoMissing: snapshot.repoMissing,
  gitBusy: snapshot.gitBusy,
  gitError: snapshot.gitError,
  gitCached: snapshot.gitCached,
  gitDeadlineMs: snapshot.gitDeadlineMs,
  untrackedDirs: snapshot.untrackedDirs,
  floatAvailable: snapshot.floatAvailable,
  afterWrite: snapshot.afterWrite,
  setRepoSubdir: snapshot.setRepoSubdir,
  setScmRoot: snapshot.setScmRoot,
  stageOptimistic: snapshot.stageOptimistic,
  toggleUntrackedDir: snapshot.toggleUntrackedDir,
  openFile: snapshot.openFile,
  openDiff: snapshot.openDiff,
  openDiffInFloatEditor: snapshot.openDiffInFloatEditor,
  openInFloatEditor: snapshot.openInFloatEditor,
})

export function ScmPanel(props: { onOpenHistory: () => void; visible: boolean }): ReactNode {
  const store = useExplorerSelector(selectScmStore, shallowEqual)
  const { t, buckets, head, alias, repoRoot } = store
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  /** Live log of the running network verb (undefined = panel closed). */
  const [execPanel, setExecPanel] = useState<ExecPanelState | undefined>(undefined)
  const execAbort = useRef<AbortController | undefined>(undefined)
  const execLog = useRef('')
  /**
   * Stable reader for the live log tail, handed to `LiveExecPanel`.
   *
   * The stream appends into the ref (a setState per chunk would repaint the
   * panel for every line git prints); the panel's own component polls this on
   * its tick and owns the paint cadence.
   */
  const readExecLog = useCallback((): string => execLog.current, [])
  /**
   * Current change-row handlers, read at click time by the memoized rows (see
   * `ChangeRowActions`). Assigned after the closures are defined.
   */
  const changeActions = useRef<ChangeRowActions>({
    activate: () => {},
    openMenu: () => {},
    stage: () => {},
    discard: () => {},
  })
  const [message, setMessage] = useState<string>(() => {
    try {
      return localStorage.getItem(MSG_KEY) ?? ''
    } catch {
      return ''
    }
  })
  const [busy, setBusy] = useState<string | undefined>(undefined)
  /** Auto-refresh interval in seconds (`0` = off); persisted across sessions. */
  const [refreshSec, setRefreshSec] = useState<number>(readRefreshSec)
  /**
   * When the panel last completed a refresh, keyed by repository.
   *
   * `undefined` (never refreshed, or a different repository is on screen) =
   * nothing to show. The key is what keeps a stamp minted against one
   * repository from being read as another's after a switch.
   */
  const [lastRefresh, setLastRefresh] = useState<{ key: string; at: number } | undefined>(undefined)
  const [stashes, setStashes] = useState<GitStash[]>([])
  const [branches, setBranches] = useState<GitBranch[]>([])
  const [remotes, setRemotes] = useState<GitRemote[]>([])
  /**
   * The repository the three lists above belong to (`repoCacheKey`).
   *
   * The setState that adopts a repository's lists lands one paint AFTER the
   * switch, so a render-time merge (see `extras` below) is what keeps the
   * PREVIOUS repository's stash rows off the screen — their buttons act through
   * the CURRENT `repoRoot`, i.e. on the wrong repository.
   */
  const [listedRepoKey, setListedRepoKey] = useState('')
  const [branchOpen, setBranchOpen] = useState(false)
  const [remoteOpen, setRemoteOpen] = useState(false)
  const [newBranch, setNewBranch] = useState('')
  const [remoteForm, setRemoteForm] = useState({ name: '', url: '' })
  const [picker, setPicker] = useState(false)
  /** Right-click menu of one change row (the floating-editor entry). */
  const menu = useContextMenu()

  const fold = (id: string): void => setFolded(prev => ({ ...prev, [id]: prev[id] !== true }))

  /**
   * Tell the stage coordinator which repository this panel is showing.
   *
   * A stage click applies locally at once and is verified ~250 ms later (plus the
   * write's own round trip). If the user switches repository inside that window,
   * the correction names paths relative to the OLD root; `stage-queue.ts` drops
   * such results instead of applying them to the wrong rows — but it can only do
   * that if it knows what is on screen now, which is what this reports.
   *
   * Declared here (not in the coordinator) because the panel is the only surface
   * that knows the visible repository; the store keeps its own selection state
   * and must not grow a second source of truth for this guard.
   */
  useEffect(() => {
    setVisibleStageRepository(repoRoot === undefined ? undefined : { alias, root: repoRoot })
    return () => { setVisibleStageRepository(undefined) }
  }, [alias, repoRoot])

  useEffect(() => {
    try {
      localStorage.setItem(MSG_KEY, message)
    } catch {
      // Private mode: ignore.
    }
  }, [message])

  /**
   * The repository the extras on screen belong to (`repoCacheKey`).
   *
   * A read that is still in flight when the workspace changes must not paint its
   * answer over the new repository's lists: the panel is kept alive across
   * switches, so the response needs to be checked against where the panel is
   * NOW, not where it was when the request went out.
   */
  const extrasKeyRef = useRef('')

  const loadExtras = useCallback(async (mode: 'join' | 'fresh' = 'join'): Promise<boolean> => {
    if (alias === '' || repoRoot === undefined) {
      extrasKeyRef.current = ''
      setListedRepoKey('')
      setStashes(NO_STASHES)
      setBranches(NO_BRANCHES)
      setRemotes(NO_REMOTES)
      return false
    }
    const repoKey = repoCacheKey(alias, repoRoot)
    extrasKeyRef.current = repoKey
    try {
      const snapshot = await extrasReads.run(repoKey, async (): Promise<ScmExtrasSnapshot> => {
        const [stashList, branchList, remoteList] = await Promise.all([
          loadStashes(alias, repoRoot),
          loadBranches(alias, repoRoot, head?.branch ?? ''),
          loadRemotes(alias, repoRoot),
        ])
        const answer: ScmExtrasSnapshot = { stashes: stashList, branches: branchList, remotes: remoteList, at: Date.now() }
        // Remember the answer: coming back to this repository repaints these
        // lists immediately instead of blanking three sections again.
        writeScmExtras(repoKey, answer)
        return answer
      }, mode, gitReadSettleMs())
      if (extrasKeyRef.current !== repoKey) return false
      setListedRepoKey(repoKey)
      setStashes(snapshot.stashes)
      setBranches(snapshot.branches)
      setRemotes(snapshot.remotes)
      return true
    } catch {
      // The panel degrades: status stays usable without the extras. The
      // caller is told it failed (`false`) — swallowing it silently would
      // let the refresh stamp claim a success that never happened.
      return false
    }
  }, [alias, repoRoot, head?.branch])

  /**
   * What the extras are keyed by: the three values `loadExtras` is built from.
   * Keying this effect on `status` instead re-ran all three remote git commands
   * on EVERY write made through the plugin — a successful refresh always mints
   * a fresh status object, so saving in the editor reloaded the stash / branch /
   * remote lists. The panel's own verbs still refresh them explicitly
   * (`refreshAll`).
   */
  const extrasKey = JSON.stringify([alias, repoRoot ?? '', head?.branch ?? ''])
  const listedExtras = useRef('')
  useEffect(() => {
    // A parked panel stays MOUNTED behind `display:none`: it may not spend three
    // remote git commands getting ready for a view it is not in. It catches up
    // on the way back — the key is only recorded while it IS on screen, so a
    // change made while parked still reads as pending.
    if (props.visible === false || listedExtras.current === extrasKey) return
    listedExtras.current = extrasKey
    const repoKey = repoRoot === undefined ? '' : repoCacheKey(alias, repoRoot)
    extrasKeyRef.current = repoKey
    // Repaint the cached lists of this repository BEFORE the read: a switch back
    // must not blank the stash / branch / remote sections while their own three
    // git commands run (see `scm/panel-cache.ts`).
    const cached = repoKey === '' ? undefined : readScmExtras(repoKey)
    if (cached !== undefined) {
      setListedRepoKey(repoKey)
      setStashes(cached.stashes)
      setBranches(cached.branches)
      setRemotes(cached.remotes)
    }
    void loadExtras('join')
  }, [extrasKey, loadExtras, props.visible, alias, repoRoot])

  /** The repository the panel is showing the side lists of. */
  const extrasRepoKey = repoRoot === undefined ? '' : repoCacheKey(alias, repoRoot)
  /** Its cached lists, when it was read before (stable across paints). */
  const cachedExtras = useMemo(
    () => (extrasRepoKey === '' ? undefined : readScmExtras(extrasRepoKey)),
    [extrasRepoKey],
  )
  /**
   * What THIS frame may show.
   *
   * A setState adopting a repository's lists lands one paint after the switch, so
   * the merge is what stops the PREVIOUS repository's stash/branch rows (whose
   * buttons run against the CURRENT `repoRoot`) from ever appearing under the
   * new repository. This repository's cache, when present, fills that frame;
   * otherwise the sections are simply empty until its own read adopts them.
   */
  const extras = listedRepoKey === extrasRepoKey
    ? { stashes, branches, remotes }
    : (cachedExtras ?? { stashes: NO_STASHES, branches: NO_BRANCHES, remotes: NO_REMOTES })

  const refreshAll = useCallback(async (): Promise<void> => {
    // The ⟳ / post-verb refresh must describe the state as of NOW: `afterWrite`
    // runs a `fresh` status read and the extras are forced to re-read as well.
    const repoKey = repoRoot === undefined ? '' : repoCacheKey(alias, repoRoot)
    await store.afterWrite()
    const extrasOk = await loadExtras('fresh')
    // Stamp at the END, and only on success: `afterWrite` swallows read
    // failures into `gitError` (the panel degrades instead of throwing), so
    // reaching this line is not proof enough — the slice still has to be
    // error-free. It is read back through `gitState()` because the selector
    // snapshot captured above predates this refresh. The extras reads fail
    // the same swallowed way (`loadExtras` reports via its boolean), so the
    // stamp waits for that too.
    if (repoKey !== '' && extrasOk && gitState().gitError === undefined) {
      setLastRefresh({ key: repoKey, at: Date.now() })
    }
  }, [store, loadExtras, alias, repoRoot])

  // Latest-at-tick-time readers for the auto-refresh interval below. Reassigned
  // on every render ON PURPOSE (the `changeActions` pattern): the interval must
  // skip a busy git and call the CURRENT refresh, without being recreated —
  // and its timer restarted — every time either changes.
  const refreshAllRef = useRef(refreshAll)
  refreshAllRef.current = refreshAll
  const gitBusyRef = useRef(store.gitBusy)
  gitBusyRef.current = store.gitBusy

  const changeRefreshSec = (value: number): void => {
    setRefreshSec(value)
    try {
      localStorage.setItem(REFRESH_SEC_KEY, String(value))
    } catch {
      // Private mode: the choice lasts this session only.
    }
  }

  /**
   * Optional panel auto-refresh.
   *
   * A parked panel stays MOUNTED behind `display:none` (`props.visible` false),
   * so the interval only exists while the panel is on screen — a hidden panel
   * must not spend remote git commands on a view nobody is looking at. A tick
   * that lands while git is busy (or the tab is hidden) is SKIPPED, not queued:
   * the next period re-reads anyway, and stacking reads behind a slow one is
   * how a parked panel ends up hammering the host. Cleanup (unmount, switch
   * repository, select off) clears the timer.
   */
  useEffect(() => {
    if (refreshSec === 0 || props.visible === false) return
    const id = setInterval(() => {
      if (document.hidden || gitBusyRef.current) return
      // No toast here: a periodic tick must not nag every period, and both
      // callees already swallow read failures into `gitError`.
      void refreshAllRef.current().catch(() => {})
    }, refreshSec * 1000)
    return () => { clearInterval(id) }
  }, [refreshSec, props.visible, alias, repoRoot])

  /**
   * How much of the repository a verb's success invalidates.
   *
   * `all` used to be the answer for EVERY write, which cost three
   * repository-wide git commands (stash list, branches, remotes) per click even
   * when none of them could have changed — on a large repository that is the
   * difference between a click and a coffee break. The extras are reloaded
   * where they can actually change: a stash / branch / remote verb, a sync
   * (which moves ahead/behind), the panel's own ⟳, or the first paint after a
   * repository switch.
   *
   * `status` is for the verbs that move the working tree but touch nothing the
   * extras hold (commit, amend, discard). Stage / unstage do not come through
   * here at all: the store moves the row locally and ONE path-limited status
   * confirms it (see `stageOptimistic`).
   */
  const guard = async (
    action: string,
    body: () => Promise<void>,
    refresh: 'all' | 'status' = 'all',
  ): Promise<void> => {
    setBusy(action)
    try {
      await body()
      if (refresh === 'all') await refreshAll()
      else if (refresh === 'status') await store.afterWrite()
    } catch (error) {
      toast(messageOf(error), true)
    } finally {
      setBusy(undefined)
    }
  }

  const discardOne = async (entry: ChangeEntry): Promise<void> => {
    if (repoRoot === undefined) return
    const ok = await confirmDialog({
      title: entry.status === '?' ? t('scm.deleteUntrackedTitle') : t('scm.discardTitle'),
      text: (entry.status === '?' ? t('scm.deleteUntrackedText') : t('scm.discardText')).replace('{path}', entry.path),
      danger: true,
      okText: entry.status === '?' ? t('files.delete') : t('scm.discard'),
    })
    if (!ok) return
    // A discard moves worktree rows only: the stash / branch / remote lists
    // cannot have changed, so the extras stay out of it.
    await guard('discard', async () => {
      if (entry.status === '?') {
        await discardPaths(alias, repoRoot, [], [entry.path])
        // D6-N1: the directory row is still untracked, so the next status
        // adoption would keep the whole expansion — deleted child included.
        // The delete just succeeded; its row leaves the expansion with it.
        dropUntrackedDirPaths([entry.path])
      } else await discardPaths(alias, repoRoot, [entry.path], [])
      toast(t('scm.discarded'))
    }, 'status')
  }

  /**
   * `git init` in the directory git was pointed at.
   *
   * The "not a repository" state was a dead end: the command existed in the
   * action layer but no surface offered it. `status` (not `all`) is enough here:
   * the refresh re-probes the directory and the extras effect reloads the three
   * side lists as soon as `repoRoot` appears (they are still empty right now).
   */
  const initRepository = async (): Promise<void> => {
    if (alias === '' || store.repoWorkdir === '') return
    const ok = await confirmDialog({
      title: t('scm.initRepo'),
      text: t('scm.initRepoText').replace('{path}', store.repoWorkdir),
      okText: t('scm.initRepo'),
    })
    if (!ok) return
    await guard('init', async () => {
      await initRepo(alias, store.repoWorkdir)
      toast(t('scm.initRepoDone'))
    }, 'status')
  }

  /**
   * Stage / unstage, the fast way: the row moves between sections at once and
   * ONE path-limited `git status` confirms it — no repository-wide status, no
   * extras (see `store.stageOptimistic`).
   *
   * Deliberately NOT wrapped in `guard`: that helper holds `busy` — and with it
   * every row's buttons — until its refresh is done, which is exactly what made
   * a click feel like a freeze. It would also stop the next click from reaching
   * the same debounce window, so a burst of files could never coalesce into one
   * check. The optimistic move IS the feedback; a verb that failed is rolled
   * back by the store and reported here.
   *
   * The verb is a NAME, not a boolean: `store.stageOptimistic` takes the target
   * state, and a row handler that passed its own section flag straight through
   * would silently invert the action (see `rowVerb`).
   */
  const applyStage = (paths: readonly string[], verb: 'stage' | 'unstage'): void => {
    if (repoRoot === undefined || paths.length === 0) return
    void store.stageOptimistic(paths, verb === 'stage').catch((error: unknown) => { toast(messageOf(error), true) })
  }

  /** The row's own button: `isStaged` is the section it is in, so the verb is the other one. */
  const stageOne = (entry: ChangeEntry, isStaged: boolean): void => {
    applyStage([entry.path], rowVerb(isStaged))
  }

  /** Open one change: previews for images, diffs otherwise. */
  const openChange = (entry: ChangeEntry): void => {
    // A directory row has no single diff. Untracked ones expand instead (see
    // `changeRow`); a STAGED one (which real git reports per file, never as
    // `dir/`) has nothing to open, so the click stays a no-op rather than
    // opening an empty diff pane.
    if (entry.path.endsWith('/')) return
    // A conflicted path has no single diff: `git diff` prints a combined
    // `diff --cc` block with `@@@` hunks, which the unified-diff parsers do
    // not recognise. The result was worse than "no diff" — with no hunks and
    // no stage-0 side to read, the projection marked EVERY line as added and
    // the pane claimed the whole file was new. Send the user to the file
    // instead, where the conflict markers can actually be resolved.
    if (entry.status === 'U') {
      store.openFile(`${repoRoot?.replace(/\/+$/, '') ?? store.root}/${entry.path}`)
      toast(t('scm.conflictOpen'), false)
      return
    }
    if (isPreviewOnlyFile(entry.path)) {
      store.openFile(`${repoRoot?.replace(/\/+$/, '') ?? store.root}/${entry.path}`)
      return
    }
    // S-22: a staged rename/copy row carries its source; the diff must pair
    // HEAD:<oldPath> with the new path or it paints a whole-file addition.
    // (The float entry below keeps the 3-argument call: the store recovers
    // the same source from the staged bucket for those callers.)
    store.openDiff(entry.path, entry.staged, entry.status === '?', entry.oldPath)
  }

  /**
   * The same destination as `openChange`, but in the floating editor.
   *
   * Kept in step with `openChange` on purpose: a conflicted path and a
   * preview-only file are opened as FILES (there is no usable diff), everything
   * else as the working-tree diff the row click would show.
   */
  const openChangeInFloat = (entry: ChangeEntry): void => {
    if (entry.path.endsWith('/')) return
    const abs = `${repoRoot?.replace(/\/+$/, '') ?? store.root}/${entry.path}`
    if (entry.status === 'U' || isPreviewOnlyFile(entry.path)) {
      store.openInFloatEditor(abs)
      // Same explanation the row click gives: a conflicted path has no single
      // diff, so the file itself is what opened.
      if (entry.status === 'U') toast(t('scm.conflictOpen'), false)
      return
    }
    store.openDiffInFloatEditor(entry.path, entry.staged, entry.status === '?')
  }

  /** Right-click on one change row: the floating-editor entry. */
  const openRowMenu = (event: ReactMouseEvent, entry: ChangeEntry): void => {
    event.preventDefault()
    event.stopPropagation()
    menu.open(event.clientX, event.clientY, [
      {
        label: t('files.openInFloat'),
        onSelect: () => openChangeInFloat(entry),
        disabled: !store.floatAvailable || entry.path.endsWith('/'),
      },
    ])
  }

  const doCommit = async (): Promise<void> => {
    // D6-N4: the busy gate lives HERE, in the one entry point the button and
    // the Ctrl+Enter shortcut share — the button's `disabled` cannot stop
    // the shortcut (or a second press before the re-render), so the verb
    // itself must refuse to launch a second commit over a running one.
    if (busy !== undefined || repoRoot === undefined || message.trim() === '') return
    // A commit is a real state transition and the user expects to wait for it:
    // the full status stays. The extras do not — a commit changes no stash,
    // branch or remote.
    await guard('commit', async () => {
      await commitAll(alias, repoRoot, message)
      setMessage('')
      try {
        localStorage.removeItem(MSG_KEY)
      } catch {
        // Storage unavailable (private mode): this session keeps working without it.
      }
      toast(t('scm.committed'))
    }, 'status')
  }

  const amend = async (): Promise<void> => {
    if (repoRoot === undefined) return
    const previous = await lastCommitMessage(alias, repoRoot)
    const next = await promptDialog({
      title: t('scm.amendTitle'),
      text: t('scm.amendText'),
      initial: previous,
      okText: t('scm.commit'),
    })
    if (next === undefined || next.trim() === '') return
    // Same as a commit: a real state transition, no extras involved.
    await guard('amend', async () => {
      await commitAll(alias, repoRoot, next, true)
      toast(t('scm.committed'))
    }, 'status')
  }

  /**
   * The remote a push goes to: the current branch's upstream remote, else
   * `origin`. A refspec names no remote, so the panel has to pick one.
   */
  const pushRemote = (): string => {
    const current = branches.find(item => item.head) ?? branches.find(item => item.name === head?.branch)
    const upstream = current?.upstream ?? ''
    const slash = upstream.indexOf('/')
    return slash > 0 ? upstream.slice(0, slash) : 'origin'
  }

  const doSync = async (kind: 'fetch' | 'pull' | 'push' | 'sync'): Promise<void> => {
    if (repoRoot === undefined) return
    /** Empty = the plain `git push` (upstream) this action used to run. */
    let refspec = ''
    let remote = 'origin'
    if (kind === 'push') {
      // Gerrit-style review needs a destination refspec (`refs/for/<branch>`);
      // a bare `git push` can never produce one. The prompt is the confirmation
      // AND the destination field, with the last custom value remembered.
      const current = branches.find(item => item.head) ?? branches.find(item => item.name === head?.branch)
      const branchName = head?.detached === true || head === undefined
        ? (current?.name ?? 'master')
        : head.branch
      remote = pushRemote()
      const remembered = readPushRefspec()
      const answer = await promptDialog({
        title: t('scm.pushTitle'),
        text: t('scm.pushText'),
        initial: remembered !== '' ? remembered : `HEAD:refs/for/${branchName}`,
        placeholder: t('scm.pushRefspecPlaceholder'),
        okText: t('scm.push'),
      })
      if (answer === undefined) return
      refspec = answer.trim()
      writePushRefspec(refspec)
    } else if (kind === 'sync') {
      const ok = await confirmDialog({
        title: t('scm.syncTitle'),
        text: t('scm.syncText'),
        okText: t('scm.sync'),
      })
      if (!ok) return
    }
    const baseTitle = kind === 'push'
      ? t('scm.pushTitle')
      : kind === 'sync'
        ? t('scm.syncTitle')
        : kind === 'fetch'
          ? t('scm.fetch')
          : t('scm.pull')
    // The destination belongs in the panel title: "push" alone hides whether
    // Gerrit review or a plain branch push is running.
    const title = kind === 'push' ? `${baseTitle} · ${refspec === '' ? 'git push' : refspec}` : baseTitle
    await runNetwork(kind, title, { refspec, remote })
  }

  /**
   * Stop the running network verb: confirm first.
   *
   * The stop button kills the remote process group, so `sync` can end with the
   * pull applied and the push never attempted, and `pull` can leave a
   * half-merged tree. One confirmation is the honest price of that.
   */
  const cancelNetwork = (): void => {
    void (async () => {
      const ok = await confirmDialog({
        title: t('exec.cancel'),
        text: t('exec.cancelHint'),
        danger: true,
        okText: t('exec.cancel'),
      })
      if (ok) execAbort.current?.abort()
    })()
  }

  /**
   * Run one network verb with its live output on screen.
   *
   * `streamNetworkVerb` speaks the SSE route; an older Host that has no such
   * route falls back to the unary verb and shows the complete result in the same
   * panel. The log tail and the running clock are accumulated in `execLog` and
   * painted by `LiveExecPanel`'s own tick — a per-chunk setState (or a timer
   * owned by THIS panel) would re-render the whole SCM panel for every line git
   * prints. Only the start and the final status pass through `execPanel`.
   */
  const runNetwork = async (
    kind: 'fetch' | 'pull' | 'push' | 'sync',
    title: string,
    target: PushTarget,
  ): Promise<void> => {
    if (repoRoot === undefined) return
    const startedAt = Date.now()
    const controller = new AbortController()
    execAbort.current = controller
    execLog.current = ''
    setExecPanel({ title, output: '', status: 'running', startedAt, elapsedMs: 0 })
    setBusy(kind)
    /** True when the unary fallback answered (no exit code was observed then). */
    let fallbackUsed = false
    /** Cancel: no refresh storm while the user is just stopping a run. */
    let cancelledByUser = false
    try {
      let result: RemoteExecResult
      let output = ''
      try {
        const streamed = await streamNetworkVerb(alias, repoRoot, kind, target, {
          signal: controller.signal,
          onData: (_stream, text) => {
            execLog.current = appendExecOutput(execLog.current, text)
          },
        })
        result = streamed.result
        output = streamed.output
        execLog.current = output
      } catch (error) {
        if (controller.signal.aborted) throw error
        // Fall back ONLY when the route itself is absent (older Host: 404/405
        // before any output). A stream that broke AFTER the push started must
        // not be retried unary — that would run `git push` a second time.
        const routeMissing = error instanceof RemoteApiError
          && (error.status === 404 || error.status === 405)
          && execLog.current === ''
        if (!routeMissing) throw error
        fallbackUsed = true
        output = kind === 'push' && target.refspec !== ''
          ? await pushWithRefspec(alias, repoRoot, target.remote, target.refspec)
          : await syncRepo(alias, repoRoot, kind)
        execLog.current = appendExecOutput('', output)
        result = {
          success: true,
          // No stream → no observed exit code. Claiming 0 in the footer would be
          // a lie; the footer wording below drops the code for this path.
          exitCode: null,
          timedOut: false,
          stdout: output,
          stderr: '',
          durationMs: Date.now() - startedAt,
        }
      }
      const budgetMin = Math.round(networkBudgetMs(gitTimeoutMs()) / 60_000)
      // Keep the verb-specific success wording in the panel footer (the toast
      // that used to carry it would cover this very footer).
      const doneLabel = result.success
        ? kind === 'sync'
          ? t('scm.syncDone')
          : kind === 'push' && target.refspec !== ''
            ? t('scm.pushRefspecDone').replace('{refspec}', target.refspec)
            : ''
        : ''
      const exitText = fallbackUsed
        ? `${t('exec.unaryResult')} · ${formatElapsed(result.durationMs)}`
        : result.timedOut
          ? `${t('exec.timedOut')} · ${budgetMin} min`
          : `${doneLabel === '' ? '' : `${doneLabel} · `}${t('exec.exitCode')} ${result.exitCode ?? '?'} · ${formatElapsed(result.durationMs)}${
            result.error === undefined ? '' : ` · ${result.error}`
          }`
      setExecPanel(prev => (prev === undefined
        ? prev
        : {
          ...prev,
          output: execLog.current,
          elapsedMs: Date.now() - startedAt,
          status: result.success ? 'done' : 'error',
          exitText,
        }))
      // The panel IS the feedback now: a toast would land exactly on the panel's
      // exit-code footer (toast z-index 100001 vs panel 45) — only failures
      // still raise one.
      if (!result.success) toast(result.timedOut ? t('exec.timedOut') : t('exec.failed'), true)
    } catch (error) {
      if (controller.signal.aborted) {
        cancelledByUser = true
        setExecPanel(prev => (prev === undefined
          ? prev
          : { ...prev, output: execLog.current, status: 'cancelled', elapsedMs: Date.now() - startedAt }))
        return
      }
      setExecPanel(prev => (prev === undefined
        ? prev
        : {
          ...prev,
          output: execLog.current,
          status: 'error',
          elapsedMs: Date.now() - startedAt,
          exitText: `${t('exec.unknownResult')} · ${messageOf(error)}`,
        }))
      toast(t('exec.unknownResult'), true)
    } finally {
      execAbort.current = undefined
      setBusy(undefined)
      // A cancel already stopped the command; a full status+extras refresh would
      // only pile three more remote git runs onto the user's intent.
      if (!cancelledByUser) await refreshAll()
    }
  }

  /**
   * Generate a patch file for one change set into the repository root, with
   * the live output panel (the same ExecPanel lifecycle as the network verbs:
   * streamed route first, unary fallback only when the route is absent and
   * nothing ran yet).
   *
   * The destination is preflighted with lstat before anything runs: a symlink
   * or directory is refused (the link target is never written), and a failed
   * stat is reported and aborts instead of being read as "no file". The
   * command itself writes to a same-directory temp file and renames it over a
   * re-checked regular/absent destination, so a git failure cannot truncate
   * the old patch and a racing symlink cannot be followed.
   */
  const generatePatch = async (kind: PatchKind): Promise<void> => {
    if (repoRoot === undefined || busy !== undefined) return
    const answer = await promptDialog({
      title: t('scm.patchTitle'),
      text: t('scm.patchHint'),
      initial: kind === 'staged' ? 'staged.patch' : kind === 'all' ? 'all-changes.patch' : 'unstaged.patch',
      okText: t('scm.patchGenerate'),
    })
    if (answer === undefined) return
    const fileName = patchFileName(answer)
    if (fileName === undefined) {
      toast(t('scm.patchBadName'), true)
      return
    }
    const rootBase = repoRoot.replace(/\/+$/, '')
    const target = await probePatchTarget(alias, `${rootBase}/${fileName}`)
    if (target.kind === 'error') {
      toast(t('scm.patchStatFailed').replace('{name}', fileName).replace('{error}', () => target.error), true)
      return
    }
    if (target.kind === 'refused') {
      const message = target.reason === 'symlink' ? t('scm.patchTargetSymlink') : t('scm.patchTargetNotFile')
      toast(message.replace('{name}', fileName), true)
      return
    }
    if (target.kind === 'file') {
      const ok = await confirmDialog({
        title: t('scm.patchExistsTitle'),
        text: t('scm.patchExistsText').replace('{name}', fileName),
        danger: true,
        okText: t('scm.patchOverwrite'),
      })
      if (!ok) return
    }
    const startedAt = Date.now()
    const controller = new AbortController()
    execAbort.current = controller
    execLog.current = ''
    setExecPanel({ title: t('scm.patchTitle'), output: '', status: 'running', startedAt, elapsedMs: 0 })
    setBusy('patch')
    let fallbackUsed = false
    let cancelledByUser = false
    try {
      let result: RemoteExecResult
      let output = ''
      try {
        const streamed = await streamPatchGenerate(alias, repoRoot, kind, fileName, {
          signal: controller.signal,
          onData: (_stream, text) => {
            execLog.current = appendExecOutput(execLog.current, text)
          },
        })
        result = streamed.result
        output = streamed.output
        execLog.current = output
      } catch (error) {
        if (controller.signal.aborted) throw error
        const routeMissing = error instanceof RemoteApiError
          && (error.status === 404 || error.status === 405)
          && execLog.current === ''
        if (!routeMissing) throw error
        fallbackUsed = true
        output = await runPatchGenerate(alias, repoRoot, kind, fileName)
        execLog.current = appendExecOutput('', output)
        result = {
          success: true,
          exitCode: null,
          timedOut: false,
          stdout: output,
          stderr: '',
          durationMs: Date.now() - startedAt,
        }
      }
      const doneLabel = result.success ? t('scm.patchDone').replace('{name}', fileName) : ''
      const exitText = fallbackUsed
        ? `${t('scm.patchDone').replace('{name}', fileName)} · ${t('exec.unaryResult')} · ${formatElapsed(result.durationMs)}`
        : result.timedOut
          ? `${t('exec.timedOut')} · ${formatElapsed(result.durationMs)}`
          : `${doneLabel === '' ? '' : `${doneLabel} · `}${t('exec.exitCode')} ${result.exitCode ?? '?'} · ${formatElapsed(result.durationMs)}${
            result.error === undefined ? '' : ` · ${result.error}`
          }`
      setExecPanel(prev => (prev === undefined
        ? prev
        : {
          ...prev,
          output: execLog.current,
          elapsedMs: Date.now() - startedAt,
          status: result.success ? 'done' : 'error',
          exitText,
        }))
      if (!result.success) toast(result.timedOut ? t('exec.timedOut') : t('exec.failed'), true)
    } catch (error) {
      if (controller.signal.aborted) {
        cancelledByUser = true
        setExecPanel(prev => (prev === undefined
          ? prev
          : { ...prev, output: execLog.current, status: 'cancelled', elapsedMs: Date.now() - startedAt }))
        return
      }
      setExecPanel(prev => (prev === undefined
        ? prev
        : {
          ...prev,
          output: execLog.current,
          status: 'error',
          elapsedMs: Date.now() - startedAt,
          exitText: `${t('exec.unknownResult')} · ${messageOf(error)}`,
        }))
      toast(t('exec.unknownResult'), true)
    } finally {
      execAbort.current = undefined
      setBusy(undefined)
      if (!cancelledByUser) await refreshAll()
    }
  }

  const saveStash = async (): Promise<void> => {
    if (repoRoot === undefined) return
    const text = await promptDialog({
      title: t('scm.stashSaveTitle'),
      text: t('scm.stashSaveText'),
      initial: '',
      okText: t('scm.stashSave'),
    })
    if (text === undefined) return
    await guard('stash', async () => {
      await stashOp(alias, repoRoot, { kind: 'save', message: text, includeUntracked: true })
      toast(t('scm.stashSaved'))
    })
  }

  /**
   * Rename one LOCAL branch (`git branch -m`).
   *
   * Remote-tracking rows (`refs/remotes/...`) are excluded: their name is the
   * remote side's, and `git branch -m` does not rename them. The prompt is
   * prefilled with the current name, and the write refreshes the extras because
   * the branch list (and HEAD's own name when it is the current branch) changed.
   */
  const renameBranch = async (branch: GitBranch): Promise<void> => {
    if (repoRoot === undefined) return
    const answer = await promptDialog({
      title: t('scm.renameBranch'),
      text: t('scm.renameBranchText').replace('{branch}', branch.name),
      initial: branch.name,
      okText: t('scm.renameBranch'),
    })
    if (answer === undefined) return
    const next = answer.trim()
    // Empty and unchanged are the two answers that cannot be a rename; say so
    // instead of running a command git would refuse (or that would be a no-op).
    if (next === '' || next === branch.name) {
      toast(t('scm.renameBranchInvalid'), true)
      return
    }
    await guard('branch', async () => {
      await branchOp(alias, repoRoot, { kind: 'rename', from: branch.name, to: next })
      toast(t('scm.renameBranchDone'))
    })
  }

  /**
   * Point an existing remote at another URL.
   *
   * Only the `fetch` row gets the entry: `git remote set-url` without `--push`
   * rewrites the fetch URL, and a `push` row's URL is a separate (usually equal)
   * one — editing it would silently need a flag this action does not expose.
   * The prompt is prefilled with the current URL so a typo can be fixed in place.
   */
  const setRemoteUrl = async (remote: GitRemote): Promise<void> => {
    if (repoRoot === undefined) return
    const answer = await promptDialog({
      title: t('scm.setRemoteUrl'),
      text: t('scm.setRemoteUrlText').replace('{name}', remote.name),
      initial: remote.url,
      okText: t('scm.setRemoteUrl'),
    })
    if (answer === undefined) return
    const url = answer.trim()
    if (url === '') {
      toast(t('scm.remoteUrlEmpty'), true)
      return
    }
    // The same URL is not a change: skip the remote git write (and its refresh).
    if (url === remote.url) return
    await guard('remote', async () => {
      await remoteOp(alias, repoRoot, { kind: 'setUrl', name: remote.name, url })
      toast(t('scm.setRemoteUrlDone'))
    })
  }

  const changes = buckets.changes
  const staged = buckets.staged
  const conflicts = buckets.conflicts
  const aheadBehind = head !== undefined && (head.ahead > 0 || head.behind > 0)
    ? `↑${head.ahead} ↓${head.behind}`
    : ''

  const section = (
    id: string,
    title: string,
    count: string | number | undefined,
    actions: ReactNode,
    body: () => ReactNode,
  ): ReactNode => {
    const collapsed = folded[id] === true
    return (
      <div className={`rvs-scm-section${collapsed ? ' collapsed' : ''}`}>
        <ScmSectionHead title={title} count={count} collapsed={collapsed} actions={actions} onToggle={() => fold(id)} />
        {/*
          `body` is a thunk, and neither a folded nor a parked section calls it.
          As a plain argument the whole change list — up to the 4000 entries
          `git-ops.ts` stops at, ~8 elements each, a `fileIcon` service call per
          row — was constructed before `section` was even entered, so collapsing
          only hid it with CSS while React kept rebuilding every row on every
          publish (the panel is keep-alive and subscribes to the whole store).
        */}
        {collapsed || props.visible === false ? null : body()}
      </div>
    )
  }

  /**
   * What a row's click does, as one callback the memoized rows can call.
   *
   * A directory row toggles its files (an untracked directory has no single
   * diff to open); everything else opens its file/diff. Kept in the parent
   * because it is the same behaviour for every row and must not re-render one.
   */
  const activateRow = (entry: ChangeEntry, isStaged: boolean): void => {
    if (!isStaged && entry.path.endsWith('/')) {
      void store.toggleUntrackedDir(entry.path).catch((error: unknown) => { toast(messageOf(error), true) })
      return
    }
    openChange(entry)
  }

  // The world a memoized row sees. Reassigned on every render ON PURPOSE: the
  // closures carry this render's `busy`/repository/selection, and a row only
  // holds the ref (not the closures), so refreshing it is free.
  changeActions.current = {
    activate: activateRow,
    openMenu: openRowMenu,
    stage: stageOne,
    discard: (entry) => { void discardOne(entry) },
  }

  /**
   * One row element. The component behind it is memoized (`ChangeRowView`), so
   * this wrapper only decides its props — a publish that changes nothing about
   * a row no longer rebuilds that row's ~8 elements.
   */
  const changeRow = (entry: ChangeEntry, isStaged: boolean, depth = 0, expanded = false): ReactNode => (
    <ChangeRowView
      key={`${isStaged ? 's' : 'u'}:${entry.path}`}
      entry={entry}
      isStaged={isStaged}
      depth={depth}
      expanded={expanded}
      busy={busy !== undefined}
      t={t}
      actions={changeActions}
    />
  )

  /**
   * Rows plus the contents of any expanded untracked directory, in place.
   *
   * The depth cap is defensive: `-uall` answers with files (measured), so a
   * directory row can only appear nested if a future git answers differently —
   * the renderer then recurses on the same rule instead of looping forever.
   */
  const changeRows = (entries: readonly ChangeEntry[], depth = 0): ReactNode =>
    entries.map(entry => (
      <Fragment key={`${depth}:${entry.path}`}>
        {changeRow(
          entry,
          false,
          depth,
          entry.path.endsWith('/') && store.untrackedDirs.has(entry.path),
        )}
        {depth < 8
          ? changeRows(store.untrackedDirs.get(entry.path) ?? [], depth + 1)
          : null}
      </Fragment>
    ))

  return (
    <div className="rvs-pane grow">
      {execPanel !== undefined && (
        <LiveExecPanel
          // A new run starts a fresh clock/log; without the key the previous
          // run's tail would be on screen until the first tick.
          key={execPanel.startedAt}
          state={execPanel}
          readLog={readExecLog}
          visible={props.visible}
          onCancel={cancelNetwork}
          onClose={() => { setExecPanel(undefined) }}
          t={t}
        />
      )}
      <div className="rvs-header">
        <span className="rvs-title">{t('scm.title')}</span>
        {store.gitBusy && <MiniSpinner />}
        {/*
          A cached slice is shown so the switch is instant, and the background
          read can take minutes on a monorepo: saying so is what stops an old
          change list from being read as the current one. The actions stay
          enabled — they target this binding's repository, cache or not.
        */}
        {store.gitCached && (
          <span className="rvs-pill rvs-pill-cached" title={t('scm.cachedHint')}>
            {store.gitBusy ? t('scm.cachedRefreshing') : t('scm.cached')}
          </span>
        )}
        <IconButton title={t('scm.refresh')} onClick={() => { void refreshAll() }} disabled={store.gitBusy}>
          <IconRefresh size={14} />
        </IconButton>
        {/* No clock tick of its own: the label repaints on the store publishes
            this panel already gets (every refresh, every save), which is
            enough for a relative stamp. */}
        {lastRefresh !== undefined && lastRefresh.key === extrasRepoKey && extrasRepoKey !== '' && (
          <span
            style={{ fontSize: 11.5, opacity: 0.75, whiteSpace: 'nowrap' }}
            title={fullTime(Math.floor(lastRefresh.at / 1000))}
          >
            {t('scm.lastRefresh').replace('{time}', relTime(Math.floor(lastRefresh.at / 1000), store.lang))}
          </span>
        )}
        <select
          className="rvs-select"
          style={{ flex: 'none', width: 62, padding: '2px 4px' }}
          title={t('scm.autoRefresh')}
          aria-label={t('scm.autoRefresh')}
          value={refreshSec}
          onChange={(e) => { changeRefreshSec(Number(e.target.value)) }}
        >
          <option value={0}>{t('scm.autoRefreshOff')}</option>
          <option value={15}>15s</option>
          <option value={30}>30s</option>
          <option value={60}>60s</option>
        </select>
      </div>
      {/* Git answers for the directory it runs in, so a binding whose repository
          sits in a sub-directory needs this row (the workspace picker above only
          names the binding). */}
      <div className="rvs-repo-bar" title={store.repoWorkdir === '' ? undefined : store.repoWorkdir}>
        <span className="rvs-repo-bar-label">{t('scm.repoDir')}</span>
        <button
          type="button"
          className="rvs-repo-bar-path"
          title={t('scm.repoDirHint')}
          onClick={() => setPicker(true)}
        >
          {store.repoSubdir === '' ? t('scm.repoDirRoot') : store.repoSubdir}
        </button>
        {store.repoSubdir !== '' && (
          <IconButton
            title={t('scm.repoDirReset')}
            disabled={store.gitBusy}
            onClick={() => {
              void store.setRepoSubdir('').then(() => toast(t('scm.repoDirSwitched')))
            }}
          >
            <IconClose size={12} />
          </IconButton>
        )}
        <IconButton title={t('scm.browse')} onClick={() => setPicker(true)}>
          <IconFolder size={14} />
        </IconButton>
      </div>
      {picker && (
        <RepoPicker
          alias={alias}
          root={store.scmRoot.path}
          current={store.repoRootId === store.scmRoot.id ? store.repoSubdir : ''}
          roots={store.roots}
          activeRootId={store.scmRoot.id}
          onRootChange={(rootId) => store.setScmRoot(rootId)}
          onClose={() => setPicker(false)}
          onPick={(subdir) => {
            setPicker(false)
            void store.setRepoSubdir(subdir).then(() => toast(t('scm.repoDirSwitched')))
          }}
        />
      )}
      {/* A failed background read keeps the last good / cached list on screen
          (see `paintGit`); the reason has to be visible, or the panel would look
          current while nothing is being refreshed. */}
      {repoRoot !== undefined && store.gitError !== undefined && (
        <div className="rvs-banner error">{t('scm.refreshFailed')} {store.gitError}</div>
      )}
      {/* A capped listing must not read as a complete one: counts and the
          staged set below may be partial (D6-S4). */}
      {repoRoot !== undefined && buckets.truncated === true && (
        <div className="rvs-banner warn">{t('scm.statusTruncated')}</div>
      )}
      <div className="rvs-scroll">
        {repoRoot === undefined && (
          <div className="rvs-empty">
            {/* A failed refresh has to say WHY. Keying this purely off
                repoMissing/repoRoot meant a failing `git status` (huge repo,
                dubious ownership, locked index) rendered "Loading…" forever
                while the reason sat unread in store.gitError. The budget is
                part of that honesty: on a large remote tree the wait is
                minutes, and a bare "Loading…" reads as a hang. */}
            {store.gitError !== undefined
              ? store.gitError
              : store.repoMissing
                ? t('git.hint')
                : `${t('common.loading')} ${store.gitBusy ? `— ${t('scm.loadingSlow')} (≤${Math.round(store.gitDeadlineMs / 1000)}s)` : ''}`}
            {store.repoMissing && (
              <div className="rvs-repo-bar-fix" style={{ gap: 6 }}>
                <button type="button" className="rvs-chip" onClick={() => setPicker(true)}>{t('scm.browse')}</button>
                {/* The not-a-repository state offers the one verb that turns it
                    into a repository: `git init` right here. */}
                <button
                  type="button"
                  className="rvs-chip primary"
                  disabled={busy !== undefined || store.gitBusy}
                  onClick={() => { void initRepository() }}
                >
                  {t('scm.initRepo')}
                </button>
              </div>
            )}
          </div>
        )}
        {repoRoot !== undefined && (
          <>
            {conflicts.length > 0 && section(
              'conflicts',
              t('scm.conflicts'),
              conflicts.length,
              <IconButton
                title={t('scm.stageAll')}
                disabled={busy !== undefined}
                onClick={() => { void applyStage(conflicts.map(item => item.path), 'stage') }}
              >
                <IconPlus size={13} />
              </IconButton>,
              () => <div>{conflicts.map(entry => changeRow(entry, false))}</div>,
            )}

            <div className="rvs-commit-box">
              <textarea
                className="rvs-commit-input"
                placeholder={head === undefined ? t('scm.commitPlaceholder') : `${t('scm.commitPlaceholder')} (${head.branch})`}
                value={message}
                spellCheck={false}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing === true || e.keyCode === 229) return
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault()
                    void doCommit()
                  }
                }}
              />
              <div className="rvs-commit-row">
                <button
                  type="button"
                  className="rvs-commit-btn"
                  disabled={busy !== undefined || message.trim() === '' || staged.length === 0}
                  title={t('scm.commitHint')}
                  onClick={() => { void doCommit() }}
                >
                  {busy === 'commit' ? `${t('scm.committing')}…` : t('scm.commit')}
                </button>
                <button
                  type="button"
                  className="rvs-chip"
                  title={t('scm.amend')}
                  disabled={busy !== undefined}
                  onClick={() => { void amend() }}
                >
                  <IconUndo size={13} />
                </button>
              </div>
              {staged.length === 0 && changes.length > 0 && !buckets.truncated && (
                <div style={{ marginTop: 6, fontSize: 11, color: 'var(--rvs-fg3)' }}>{t('scm.commitNeedsStage')}</div>
              )}
              {/* Zero staged rows proves nothing on a truncated listing — the
                  staged half may be exactly what the cap cut away (D6-S4). */}
              {staged.length === 0 && buckets.truncated && (
                <div style={{ marginTop: 6, fontSize: 11, color: 'var(--rvs-fg3)' }}>{t('scm.statusTruncated')}</div>
              )}
            </div>

            {section(
              'changes',
              t('scm.changes'),
              changes.length,
              <>
                {changes.length > 0 && (
                  <>
                    <IconButton
                      title={t('scm.patchAll')}
                      disabled={busy !== undefined}
                      onClick={() => { void generatePatch('all') }}
                    >
                      <IconDiff size={13} />
                    </IconButton>
                    <IconButton
                      title={t('scm.patchUnstaged')}
                      disabled={busy !== undefined}
                      onClick={() => { void generatePatch('unstaged') }}
                    >
                      <IconDiff size={13} />
                    </IconButton>
                  </>
                )}
                {changes.length > 0 && (
                  <IconButton
                    title={t('scm.stageAll')}
                    disabled={busy !== undefined}
                    onClick={() => { void applyStage(changes.map(item => item.path), 'stage') }}
                  >
                    <IconPlus size={13} />
                  </IconButton>
                )}
                {changes.length > 0 && (
                  <IconButton
                    title={t('scm.discardAll')}
                    danger
                    disabled={busy !== undefined}
                    onClick={() => {
                      void (async () => {
                        const ok = await confirmDialog({
                          title: t('scm.discardAllTitle'),
                          text: t('scm.discardAllText').replace('{count}', String(changes.length)),
                          danger: true,
                          okText: t('scm.discard'),
                        })
                        if (!ok) return
                        await guard('discardAll', async () => {
                          const tracked = changes.filter(item => item.status !== '?').map(item => item.path)
                          const untracked = changes.filter(item => item.status === '?').map(item => item.path)
                          await discardPaths(alias, repoRoot, tracked, untracked)
                          // D6-N1: same prune as the single-row discard above.
                          dropUntrackedDirPaths(untracked)
                          toast(t('scm.discarded'))
                        })
                      })()
                    }}
                  >
                    <IconTrash size={13} />
                  </IconButton>
                )}
              </>,
              () => (changes.length === 0
                ? <div className="rvs-empty">{t('scm.noChanges')}</div>
                : <div>{changeRows(changes)}</div>),
            )}

            {staged.length > 0 && section(
              'staged',
              t('scm.staged'),
              staged.length,
              <>
                <IconButton
                  title={t('scm.patchStaged')}
                  disabled={busy !== undefined}
                  onClick={() => { void generatePatch('staged') }}
                >
                  <IconDiff size={13} />
                </IconButton>
                <IconButton
                  title={t('scm.unstageAll')}
                  disabled={busy !== undefined}
                  onClick={() => { void applyStage(staged.map(item => item.path), 'unstage') }}
                >
                  <IconClose size={12} />
                </IconButton>
              </>,
              () => <div>{staged.map(entry => changeRow(entry, true))}</div>,
            )}

            {section(
              'stash',
              t('scm.stashes'),
              extras.stashes.length,
              <>
                <IconButton title={t('scm.stashSave')} disabled={busy !== undefined} onClick={() => { void saveStash() }}>
                  <IconPlus size={13} />
                </IconButton>
                <IconButton title={t('scm.refresh')} disabled={busy !== undefined} onClick={() => { void loadExtras('fresh') }}>
                  <IconRefresh size={13} />
                </IconButton>
              </>,
              () => (extras.stashes.length === 0
                ? <div className="rvs-empty">{t('scm.noStash')}</div>
                : (
                  <div>
                    {extras.stashes.map(item => (
                      <div key={item.ref} className="rvs-scm-item" style={{ cursor: 'default' }} title={`${item.ref}  ${fullTime(item.date)}`}>
                        <span className="rvs-node-icon"><IconCheck size={13} /></span>
                        <span className="rvs-scm-path">{item.message === '' ? item.ref : item.message}</span>
                        <span className="rvs-scm-actions" style={{ display: 'flex' }}>
                          <IconButton
                            title={t('scm.stashApply')}
                            disabled={busy !== undefined}
                            onClick={() => { void guard('stash', async () => { await stashOp(alias, repoRoot, { kind: 'pop', ref: item.ref }); toast(t('scm.stashApplied')) }) }}
                          >
                            <IconUndo size={13} />
                          </IconButton>
                          <IconButton
                            title={t('scm.stashDrop')}
                            danger
                            disabled={busy !== undefined}
                            onClick={() => {
                              void (async () => {
                                const ok = await confirmDialog({
                                  title: t('scm.stashDropTitle'),
                                  text: item.ref,
                                  danger: true,
                                  okText: t('scm.stashDrop'),
                                })
                                if (!ok) return
                                await guard('stash', async () => { await stashOp(alias, repoRoot, { kind: 'drop', ref: item.ref }) })
                              })()
                            }}
                          >
                            <IconTrash size={13} />
                          </IconButton>
                        </span>
                      </div>
                    ))}
                  </div>
                )),
            )}

            {section(
              'repository',
              t('scm.repository'),
              aheadBehind,
              <>
                <IconButton title={t('scm.fetch')} disabled={busy !== undefined} onClick={() => { void doSync('fetch') }}>↓</IconButton>
                <IconButton title={t('scm.pull')} disabled={busy !== undefined} onClick={() => { void doSync('pull') }}>⇣</IconButton>
                <IconButton title={t('scm.push')} disabled={busy !== undefined} onClick={() => { void doSync('push') }}>↑</IconButton>
                <IconButton title={t('scm.sync')} disabled={busy !== undefined} onClick={() => { void doSync('sync') }}>
                  <IconSync size={14} />
                </IconButton>
              </>,
              () => <div style={{ paddingBottom: 8 }}>
                <div className="rvs-repo-item" style={{ cursor: 'default' }}>
                  <span className="rvs-node-icon" style={{ color: 'var(--rvs-brand)' }}><IconBranch size={14} /></span>
                  <span className="rvs-repo-name" style={{ direction: 'rtl', unicodeBidi: 'plaintext', textAlign: 'left' }} title={repoRoot}>{baseName(repoRoot)}</span>
                  <span className="rvs-repo-branch">{head?.branch ?? ''}</span>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', padding: '2px 10px 2px 12px' }}>
                  <span className="rvs-pill">⑂ {head?.detached === true ? t('scm.detached') : (head?.branch ?? '—')}</span>
                  <button type="button" className="rvs-chip" onClick={() => setBranchOpen(v => !v)}>{t('scm.branches')}</button>
                  <button type="button" className="rvs-chip" onClick={() => setRemoteOpen(v => !v)}>{t('scm.remotes')}</button>
                </div>

                {branchOpen && (
                  <div className="rvs-subpanel">
                    <div className="rvs-subpanel-head">
                      <span>{t('scm.branches')}</span>
                      <span className="rvs-einfo-spacer" />
                      <IconButton title={t('common.close')} onClick={() => setBranchOpen(false)}><IconClose size={11} /></IconButton>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="rvs-input"
                        placeholder={t('scm.newBranch')}
                        value={newBranch}
                        onChange={(e) => setNewBranch(e.target.value)}
                      />
                      <button
                        type="button"
                        className="rvs-chip primary"
                        disabled={newBranch.trim() === '' || busy !== undefined}
                        onClick={() => {
                          const name = newBranch.trim()
                          setNewBranch('')
                          void guard('branch', async () => { await branchOp(alias, repoRoot, { kind: 'create', name }) })
                        }}
                      >
                        {t('scm.create')}
                      </button>
                    </div>
                    <div style={{ marginTop: 6, maxHeight: 200, overflow: 'auto' }}>
                      {extras.branches.map(branch => (
                        <div key={branch.name} className="rvs-scm-item" style={{ cursor: 'default', paddingLeft: 4 }} title={branch.short}>
                          <span className="rvs-node-icon">{branch.head ? '➤' : ''}</span>
                          <span className="rvs-scm-path">
                            {branch.name}
                            {branch.remote === true && <span className="rvs-scm-dir"> · remote</span>}
                          </span>
                          <span className="rvs-scm-actions" style={{ display: 'flex' }}>
                            {/* Local branches only: a remote-tracking ref
                                (`refs/remotes/...`) carries the remote side's
                                name and `git branch -m` does not rename it. */}
                            {branch.remote !== true && (
                              <IconButton
                                title={t('scm.renameBranch')}
                                disabled={busy !== undefined}
                                onClick={() => { void renameBranch(branch) }}
                              >
                                ✎
                              </IconButton>
                            )}
                            {!branch.head && (
                              <IconButton
                                title={t('scm.checkout')}
                                disabled={busy !== undefined}
                                onClick={() => {
                                  void (async () => {
                                    const ok = await confirmDialog({
                                      title: t('scm.checkoutTitle'),
                                      text: t('scm.checkoutText').replace('{branch}', branch.name),
                                      okText: t('scm.checkout'),
                                    })
                                    if (!ok) return
                                    await guard('checkout', async () => {
                                      await branchOp(alias, repoRoot, { kind: 'checkout', ref: branch.name })
                                      toast(`${t('scm.checkedOut')} ${branch.name}`)
                                    })
                                  })()
                                }}
                              >
                                <IconCheck size={13} />
                              </IconButton>
                            )}
                            {!branch.head && branch.remote !== true && (
                              <IconButton
                                title={t('scm.merge')}
                                disabled={busy !== undefined}
                                onClick={() => { void guard('merge', async () => { await branchOp(alias, repoRoot, { kind: 'merge', ref: branch.name }) }) }}
                              >
                                ⤵
                              </IconButton>
                            )}
                            {/* Publish belongs on LOCAL branches: a remote-tracking row's name is `origin/x`, and pushing it creates refs/remotes/... without ever setting an upstream (D6-S2). */}
                            {branch.remote !== true && branch.upstream === '' && (
                              <IconButton
                                title={t('scm.publish')}
                                disabled={busy !== undefined}
                                onClick={() => { void guard('publish', async () => { await branchOp(alias, repoRoot, { kind: 'publish', name: branch.name, remote: 'origin' }) }) }}
                              >
                                ↑
                              </IconButton>
                            )}
                            {!branch.head && branch.remote !== true && (
                              <IconButton
                                title={t('scm.deleteBranch')}
                                danger
                                disabled={busy !== undefined}
                                onClick={() => {
                                  void (async () => {
                                    const ok = await confirmDialog({
                                      title: t('scm.deleteBranchTitle'),
                                      text: branch.name,
                                      danger: true,
                                      okText: t('files.delete'),
                                    })
                                    if (!ok) return
                                    await guard('branch', async () => {
                                      await branchOp(alias, repoRoot, { kind: 'delete', name: branch.name, force: false })
                                    })
                                  })()
                                }}
                              >
                                <IconTrash size={13} />
                              </IconButton>
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {remoteOpen && (
                  <div className="rvs-subpanel">
                    <div className="rvs-subpanel-head">
                      <span>{t('scm.remotes')}</span>
                      <span className="rvs-einfo-spacer" />
                      <IconButton title={t('common.close')} onClick={() => setRemoteOpen(false)}><IconClose size={11} /></IconButton>
                    </div>
                    {extras.remotes.map(remote => (
                      <div key={`${remote.name}:${remote.kind}`} className="rvs-scm-item" style={{ cursor: 'default', paddingLeft: 4 }}>
                        <span className="rvs-scm-path" title={remote.url}>{remote.name} <span className="rvs-scm-dir">{remote.kind}</span></span>
                        {remote.kind === 'fetch' && (
                          <span className="rvs-scm-actions" style={{ display: 'flex' }}>
                            <IconButton
                              title={t('scm.setRemoteUrl')}
                              disabled={busy !== undefined}
                              onClick={() => { void setRemoteUrl(remote) }}
                            >
                              ✎
                            </IconButton>
                            <IconButton
                              title={t('scm.removeRemote')}
                              danger
                              disabled={busy !== undefined}
                              onClick={() => {
                                void (async () => {
                                  // D6-N2: removing a remote drops its URL
                                  // config — same confirm as delete-branch /
                                  // drop-stash, reusing the existing keys.
                                  const ok = await confirmDialog({
                                    title: t('scm.removeRemote'),
                                    text: remote.name,
                                    danger: true,
                                    okText: t('files.delete'),
                                  })
                                  if (!ok) return
                                  await guard('remote', async () => { await remoteOp(alias, repoRoot, { kind: 'remove', name: remote.name }) })
                                })()
                              }}
                            >
                              <IconTrash size={13} />
                            </IconButton>
                          </span>
                        )}
                      </div>
                    ))}
                    <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                      <input
                        className="rvs-input"
                        placeholder={t('scm.remoteName')}
                        value={remoteForm.name}
                        onChange={(e) => setRemoteForm(prev => ({ ...prev, name: e.target.value }))}
                      />
                      <input
                        className="rvs-input"
                        placeholder={t('scm.remoteUrl')}
                        value={remoteForm.url}
                        onChange={(e) => setRemoteForm(prev => ({ ...prev, url: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="rvs-chip primary"
                        disabled={remoteForm.name.trim() === '' || remoteForm.url.trim() === '' || busy !== undefined}
                        onClick={() => {
                          const form = { name: remoteForm.name.trim(), url: remoteForm.url.trim() }
                          setRemoteForm({ name: '', url: '' })
                          void guard('remote', async () => { await remoteOp(alias, repoRoot, { kind: 'add', ...form }) })
                        }}
                      >
                        {t('scm.addRemote')}
                      </button>
                    </div>
                  </div>
                )}
              </div>,
            )}

            {section(
              'shortcut',
              t('scm.more'),
              undefined,
              undefined,
              () => <div style={{ padding: '4px 10px 10px' }}>
                <button type="button" className="rvs-chip" onClick={() => props.onOpenHistory()}>{t('tab.history')} →</button>
              </div>,
            )}
          </>
        )}
      </div>
      {menu.menu !== undefined && (
        <ContextMenu x={menu.menu.x} y={menu.menu.y} entries={menu.menu.entries} onClose={menu.close} />
      )}
    </div>
  )
}
