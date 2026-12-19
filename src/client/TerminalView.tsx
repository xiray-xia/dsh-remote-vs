/**
 * Terminal view: a tab strip of independent remote shells under the host
 * picker. Each tab owns its own WebSocket and xterm instance, so several
 * sessions (or several hosts) can run side by side; hidden tabs stay MOUNTED,
 * which is what keeps their scrollback and running command alive. The layout
 * buttons put the first 1/2/4 tabs on screen at once (single / side-by-side /
 * stacked / quad) with draggable dividers; tabs past the slot count stay
 * connected off-screen, exactly like a hidden tab today.
 *
 * A tab is refresh-safe: the server session id is persisted, so reloading the
 * GUI reattaches to the still-running shell instead of spawning a new one.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import type { RemoteHostSummary } from '../protocol.ts'
import { api } from './api.ts'
import { XTerm } from './XTerm.tsx'
import { TerminalSnippets } from './TerminalSnippets.tsx'
import { pasteIntoTerminal } from './terminal-input.ts'
import {
  stepTerminalFontSize,
  subscribeTerminalSettings,
  terminalSettingsSnapshot,
  updateTerminalSettings,
} from './terminal-settings.ts'
import { FONT_MAX, FONT_MIN } from './vsc/editor-settings.ts'
import { cdCommand } from './shell.ts'
import {
  DEFAULT_SPLIT_STATE,
  SPLIT_GUTTER_PX,
  SPLIT_KEY_STEP,
  SPLIT_MAX_FRACTION,
  SPLIT_MIN_FRACTION,
  clampSplitFraction,
  paneTabIds,
  parseSplitState,
  splitDividerRect,
  splitFractionFromDrag,
  splitPaneRect,
  splitSlotCount,
  type TermLayout,
  type TermSplitState,
} from './terminal-split.ts'
import { jumpToTerminalPath, type TerminalRequest } from './store.tsx'
import { optionStyle } from './ui.tsx'
import {
  IconButton,
  IconClose,
  IconCopy,
  IconLayoutCols,
  IconLayoutQuad,
  IconLayoutRows,
  IconLayoutSingle,
  IconPlus,
  IconTerminal,
  confirmDialog,
  copyText,
  toast,
} from './vsc/kit.tsx'

const ALIAS_KEY = 'dsh-remote-vs.term.alias'
const TABS_KEY = 'dsh-remote-vs.term.tabs'
const SPLIT_KEY = 'dsh-remote-vs.term.split'

/** Layout-mode button titles, in toolbar order (literal t() calls so the
 *  i18n gate's used-key scan can see every key). */
function layoutButtonTitle(layout: TermLayout, t: (key: string) => string): string {
  if (layout === 'cols') return t('term.layoutCols')
  if (layout === 'rows') return t('term.layoutRows')
  if (layout === 'quad') return t('term.layoutQuad')
  return t('term.layoutSingle')
}

const LAYOUT_ORDER: readonly TermLayout[] = ['single', 'cols', 'rows', 'quad']

function readSplitState(): TermSplitState {
  try {
    const raw = localStorage.getItem(SPLIT_KEY)
    if (raw === null) return { ...DEFAULT_SPLIT_STATE }
    return parseSplitState(JSON.parse(raw) as unknown)
  } catch {
    return { ...DEFAULT_SPLIT_STATE }
  }
}

function layoutGlyph(layout: TermLayout): ReactNode {
  if (layout === 'cols') return <IconLayoutCols size={15} />
  if (layout === 'rows') return <IconLayoutRows size={15} />
  if (layout === 'quad') return <IconLayoutQuad size={15} />
  return <IconLayoutSingle size={15} />
}

interface TermTab {
  /** Local identity (React key + storage identity). */
  id: string
  alias: string
  /** Server session id once the shell is up (enables reattach). */
  session?: string
  /** Bumped to force a fresh connection (connect / reconnect). */
  nonce: number
  connected: boolean
  /** Command typed once the shell reports ready (a menu entry's `cd`). */
  initialCommand?: string
  /** Human-readable reason the tab is not connected. */
  note?: string
}

interface StoredTab {
  id: string
  alias: string
  session?: string
}

function readAlias(): string {
  try {
    return localStorage.getItem(ALIAS_KEY) ?? ''
  } catch {
    return ''
  }
}

function readStoredTabs(): StoredTab[] {
  try {
    const raw = localStorage.getItem(TABS_KEY)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: StoredTab[] = []
    for (const row of parsed) {
      if (typeof row !== 'object' || row === null) continue
      const { id, alias, session } = row as { id?: unknown; alias?: unknown; session?: unknown }
      if (typeof id !== 'string' || typeof alias !== 'string') continue
      out.push(session === undefined || typeof session !== 'string' ? { id, alias } : { id, alias, session })
    }
    return out
  } catch {
    return []
  }
}

function persistTabs(tabs: TermTab[]): void {
  try {
    const rows: StoredTab[] = tabs.map(tab => (tab.session === undefined
      ? { id: tab.id, alias: tab.alias }
      : { id: tab.id, alias: tab.alias, session: tab.session }))
    localStorage.setItem(TABS_KEY, JSON.stringify(rows))
  } catch {
    // Private mode: ignore.
  }
}

function newId(): string {
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * The last "open a terminal here" request this page already acted on.
 *
 * Module scope, not a component ref: the panel is normally kept mounted, but a
 * remount would reset a ref and re-open a tab for the SAME old request. A new
 * request always carries a larger id, so one counter serves both goals.
 */
let openedTerminalRequest = 0

/**
 * Which mounted terminal surface owns the view (one at a time).
 *
 * The native right-sidebar fallback mounts a `RemoteRoot` per session that
 * opened the remote page, so two `TerminalView`s can be alive at once. They
 * share one localStorage tab list and one module-level request counter, so
 * without an owner the hidden instance can steal an "open terminal here"
 * request (its tab is invisible), and both instances keep XTerm sockets for the
 * same stored session ids (duplicate input, last-writer-wins tabs). The owner is
 * the surface on screen; only it renders the terminal UI and persists the tab
 * list, so exactly one instance holds sockets for a given session.
 */
let terminalOwner: symbol | undefined
const terminalOwnerListeners = new Set<() => void>()

function publishTerminalOwner(next: symbol): void {
  if (terminalOwner === next) return
  terminalOwner = next
  for (const listener of [...terminalOwnerListeners]) listener()
}

function subscribeTerminalOwner(listener: () => void): () => void {
  terminalOwnerListeners.add(listener)
  return () => {
    terminalOwnerListeners.delete(listener)
  }
}

/** First mount claims the panel, so a single-surface profile renders at once. */
export function claimTerminalOwnerIfNone(id: symbol): void {
  if (terminalOwner === undefined) publishTerminalOwner(id)
}

/** Whether `id` is the surface that currently owns the terminal panel. */
export function terminalSurfaceOwnedBy(owner: symbol | undefined, id: symbol): boolean {
  return owner === id
}

/** Why a terminal connection ended — and therefore whether the shell may live on. */
export type TerminalExitKind =
  /** The socket went away; the Host keeps the PTY for 10 minutes and can reattach. */
  | 'reattach'
  /** The remote shell really exited (or refused the connection at the shell level). */
  | 'exited'
  /** The Host no longer knows this session id: drop it and open a fresh shell. */
  | 'expired'

/** Failures that are about the socket, not about the shell inside it. */
const SOCKET_LEVEL_MESSAGES = new Set(['websocket refused', 'websocket error'])

/**
 * Classify one terminal exit report.
 *
 * `XTerm` reports the ssh channel's exit code and, for socket-level problems, a
 * message with `code === null`. A socket that closes with neither (page reload,
 * network blip, laptop sleep) must NOT destroy the tab's `session` id: the Host
 * keeps the PTY for `EMPTY_SOCKET_TTL_MS`, so the right answer is "keep the id,
 * offer a reattach". Only a real exit (a code, or a shell-level error message)
 * ends the session.
 */
export function classifyTerminalExit(code: number | null, message: string | undefined): TerminalExitKind {
  if (message === 'terminal session expired') return 'expired'
  if (code !== null) return 'exited'
  if (message === undefined || SOCKET_LEVEL_MESSAGES.has(message)) return 'reattach'
  return 'exited'
}

/** What one tab should look like after an exit report. */
export interface TerminalExitState {
  connected: boolean
  /** Kept for `reattach`, cleared for `exited`/`expired`. */
  session: string | undefined
  kind: TerminalExitKind
  /** i18n key for the note, when the note is a fixed sentence. */
  noteKey?: 'term.disconnected' | 'term.closed'
  /** Literal note (exit code or a host message), when it is not a fixed sentence. */
  noteText?: string
}

/** Apply {@link classifyTerminalExit} to one tab. Pure, so the gate can pin it. */
export function terminalExitState(
  tab: { session?: string },
  code: number | null,
  message: string | undefined,
): TerminalExitState {
  const kind = classifyTerminalExit(code, message)
  if (kind === 'expired') return { connected: false, session: undefined, kind }
  if (kind === 'reattach') return { connected: false, session: tab.session, kind, noteKey: 'term.disconnected' }
  return {
    connected: false,
    session: undefined,
    kind,
    ...(code === null
      ? (message === undefined ? { noteKey: 'term.closed' as const } : { noteText: message })
      : { noteText: `exit ${code}` }),
  }
}

export function TerminalView(props: {
  t: (key: string) => string
  hosts: RemoteHostSummary[]
  visible: boolean
  /** A pending "open a terminal here" request from the search results' menu. */
  request?: TerminalRequest
  /**
   * The active workspace binding's host alias (follows session switches via
   * the store): the new-terminal default host adopts it when it changes.
   * Absent/'' = no binding to follow, the remembered pick stands.
   */
  followAlias?: string
}): ReactNode {
  const t = props.t
  /** This mounted surface's identity in the one-owner arbitration (see above). */
  const surfaceId = useRef<symbol>(Symbol('terminal-surface'))
  // First mount claims the panel before the first paint, so a profile with one
  // surface (the normal better-sidebar case) renders immediately.
  claimTerminalOwnerIfNone(surfaceId.current)
  const owner = useSyncExternalStore(
    subscribeTerminalOwner,
    () => terminalSurfaceOwnedBy(terminalOwner, surfaceId.current),
  )
  const [alias, setAlias] = useState<string>(() =>
    props.followAlias !== undefined && props.followAlias !== '' ? props.followAlias : readAlias())
  /**
   * Shared terminal type size (every tab follows it, hidden ones included).
   * Read through the store rather than local state: the terminal panel renders
   * one `XTerm` per tab, and the size must mean the same thing in all of them.
   */
  const terminalFont = useSyncExternalStore(subscribeTerminalSettings, terminalSettingsSnapshot)
  const [tabs, setTabs] = useState<TermTab[]>(() => readStoredTabs().map(row => ({
    id: row.id,
    alias: row.alias,
    ...(row.session === undefined ? {} : { session: row.session }),
    nonce: 0,
    connected: true,
  })))
  const [activeId, setActiveId] = useState<string | undefined>(() => tabs[0]?.id)
  /** Split layout + divider fractions, persisted like the tab list below. */
  const [split, setSplit] = useState<TermSplitState>(readSplitState)
  const splitBodyRef = useRef<HTMLDivElement>(null)
  /** In-flight divider drag: pointer origin + fraction when the drag began. */
  const splitDragRef = useRef<{ axis: 'col' | 'row'; startX: number; startY: number; startFraction: number } | undefined>(undefined)
  /** Last split state this instance wrote (starts at its mount-time snapshot). */
  const splitWrittenRef = useRef<TermSplitState>(split)
  /**
   * The "quick add snippet" request from Ctrl+B: a counter (so the same draft
   * repeated still opens the form) plus the draft to pre-fill.
   *
   * A value rather than a callback prop: the shortcut lives in `XTerm` while the
   * form lives in the header, and this is the one value both sides can share
   * without lifting xterm state into React.
   */
  const [snippetAdd, setSnippetAdd] = useState<{ id: number; content: string } | undefined>(undefined)

  /**
   * Per-tab "copy all output" provider, registered by each mounted `XTerm`
   * (see its `onRegisterCopyAll` prop). Keyed by tab id because every tab
   * mounts its own terminal while the header button is shared; entries are
   * dropped when the owning `XTerm` tears down.
   */
  const copyAllRef = useRef(new Map<string, () => string>())

  const effectiveAlias = (alias !== '' && props.hosts.some(host => host.alias === alias))
    ? alias
    : (props.hosts[0]?.alias ?? '')

  // The surface on screen takes the panel over from a hidden one (per-session
  // native pages mount several instances). Last-visible wins; the hidden one
  // stops rendering (and closes its sockets) instead of writing the same
  // localStorage tab list behind the owner's back.
  const wasOwner = useRef(false)
  useEffect(() => {
    if (!owner) {
      wasOwner.current = false
      return
    }
    // Regaining the panel: the sessions this surface knew about may still be
    // alive on the Host (10-minute reattach window), and their sockets were
    // closed when ownership left. Reattach them instead of making the user click
    // "Reconnect" for every tab; a tab whose shell really exited has no session
    // id and stays dead.
    const reclaim = !wasOwner.current
    wasOwner.current = true
    if (!reclaim) return
    // Adopt the layout the previous owner saved; this instance's snapshot may
    // predate it (see the changed-only write guard below).
    setSplit(readSplitState())
    setTabs(prev => prev.map(tab => (
      !tab.connected && tab.session !== undefined
        ? { ...tab, connected: true, nonce: tab.nonce + 1, note: undefined }
        : tab
    )))
  }, [owner])

  useEffect(() => {
    if (props.visible) publishTerminalOwner(surfaceId.current)
  }, [props.visible])

  useEffect(() => {
    if (!owner) return
    try {
      localStorage.setItem(ALIAS_KEY, effectiveAlias)
    } catch {
      // Storage unavailable (private mode): this session keeps working without it.
    }
  }, [effectiveAlias, owner])

  // Follow the session's workspace host: a session switch (which moves the
  // active binding, and with it `followAlias`) re-points the new-terminal
  // default even if the user picked another host here by hand. A manual
  // pick made AFTER the adopt sticks until the NEXT switch — so this
  // effect deliberately depends on `followAlias` alone, never on `alias`.
  useEffect(() => {
    if (props.followAlias !== undefined && props.followAlias !== '' && props.followAlias !== alias) {
      setAlias(props.followAlias)
    }
  }, [props.followAlias])

  useEffect(() => {
    // Only the owner persists: two instances writing one key is last-writer-wins
    // and can resurrect a hidden surface's stale list over the visible one.
    if (!owner) return
    persistTabs(tabs)
  }, [tabs, owner])

  useEffect(() => {
    if (!owner) return
    // Same owner-only rule as the tab list (one writer per storage key), plus
    // a changed-only guard: a non-owner instance holds its mount-time snapshot,
    // and writing that the moment it takes over would clobber the layout the
    // previous owner just saved. The reclaim path above re-reads storage, so
    // a takeover adopts the saved layout instead of overwriting it.
    const written = splitWrittenRef.current
    if (written.layout === split.layout && written.col === split.col && written.row === split.row) return
    splitWrittenRef.current = split
    try {
      localStorage.setItem(SPLIT_KEY, JSON.stringify(split))
    } catch {
      // Private mode: ignore.
    }
  }, [split, owner])

  // A restored tab whose host no longer exists cannot reattach.
  useEffect(() => {
    if (props.hosts.length === 0) return
    setTabs(prev => prev.filter(tab => props.hosts.some(host => host.alias === tab.alias)))
  }, [props.hosts])

  const patchTab = useCallback((id: string, next: Partial<TermTab>): void => {
    setTabs(prev => prev.map(tab => (tab.id === id ? { ...tab, ...next } : tab)))
  }, [])

  const openTab = useCallback((host: string, initialCommand?: string): void => {
    if (host === '') return
    const tab: TermTab = {
      id: newId(),
      alias: host,
      nonce: 0,
      connected: true,
      ...(initialCommand === undefined ? {} : { initialCommand }),
    }
    // In a split layout an empty slot takes the new tab and stays split. When
    // every slot is filled the new tab would land past the visible panes, so
    // fall back to single-pane: "+" must always show the terminal it opened.
    const fillsEmptySlot = split.layout !== 'single' && tabs.length < splitSlotCount(split.layout)
    setTabs(prev => [...prev, tab])
    setActiveId(tab.id)
    if (split.layout !== 'single' && !fillsEmptySlot) {
      setSplit(prev => ({ ...prev, layout: 'single' }))
    }
  }, [split.layout, tabs.length])

  /**
   * Tab-strip click. A tab inside the split slots just takes focus; a tab past
   * them is off-screen, so clicking it drops back to single-pane instead of
   * leaving the user staring at panes that did not change.
   */
  const selectTab = (tab: TermTab): void => {
    setActiveId(tab.id)
    if (split.layout !== 'single' && tabs.findIndex(item => item.id === tab.id) >= splitSlotCount(split.layout)) {
      setSplit(prev => ({ ...prev, layout: 'single' }))
    }
  }

  const beginSplitDrag = (axis: 'col' | 'row') => (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Pointer already gone; the move handler simply never fires.
    }
    splitDragRef.current = {
      axis,
      startX: event.clientX,
      startY: event.clientY,
      startFraction: axis === 'col' ? split.col : split.row,
    }
  }

  const moveSplitDrag = (axis: 'col' | 'row') => (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = splitDragRef.current
    const body = splitBodyRef.current
    if (drag === undefined || drag.axis !== axis || body === null) return
    // The rects divide (100% - gutter), so the drag track must subtract the
    // gutter too — otherwise the divider lags the pointer by up to gutter px.
    const track = (axis === 'col' ? body.clientWidth : body.clientHeight) - SPLIT_GUTTER_PX
    const delta = axis === 'col' ? event.clientX - drag.startX : event.clientY - drag.startY
    const fraction = splitFractionFromDrag(drag.startFraction, delta, track)
    setSplit(prev => ({ ...prev, [axis]: fraction }))
  }

  const endSplitDrag = (): void => {
    splitDragRef.current = undefined
  }

  const resetSplitAxis = (axis: 'col' | 'row') => (): void => {
    setSplit(prev => ({ ...prev, [axis]: 0.5 }))
  }

  const nudgeSplitAxis = (axis: 'col' | 'row') => (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const forward = axis === 'col' ? event.key === 'ArrowRight' : event.key === 'ArrowDown'
    const backward = axis === 'col' ? event.key === 'ArrowLeft' : event.key === 'ArrowUp'
    if (!forward && !backward) return
    event.preventDefault()
    setSplit(prev => ({ ...prev, [axis]: clampSplitFraction(prev[axis] + (forward ? SPLIT_KEY_STEP : -SPLIT_KEY_STEP)) }))
  }

  /**
   * "Open a terminal here" (a search result's menu): open one tab whose shell
   * lands in that folder, on the host the folder BELONGS to.
   *
   * The alias must come from the request, not from `effectiveAlias`: the panel
   * remembers whatever host the user last ran a shell on, so a menu action on a
   * workspace bound elsewhere used to open the shell on the wrong machine and
   * the `cd` failed with "No such file or directory" for a path that is fine on
   * its own host.
   *
   * The folder is reached by TYPING `cd` once the PTY reports ready (see
   * `XTerm`'s `initialInput`) — the host's terminal route has no "start in this
   * directory" parameter, and inventing one would mean a host-side change for a
   * display feature. The request id makes a repeat for the same folder still
   * open a second tab.
   */
  useEffect(() => {
    const request = props.request
    if (request === undefined || request.id === openedTerminalRequest) return
    // Only the surface actually on screen may consume the request: with several
    // per-session instances mounted, a hidden one consuming it opened the tab
    // where nobody could see it while the visible panel stayed empty. The
    // owner flag turns true together with `visible`, and this effect re-runs
    // when either changes, so the request is not lost — it is just owned by the
    // right surface.
    if (!owner || props.visible !== true) return
    openedTerminalRequest = request.id
    const target = request.alias !== '' && props.hosts.some(host => host.alias === request.alias)
      ? request.alias
      : effectiveAlias
    // Keep the header picker in step with the tab that just opened, so the next
    // "+" continues on the same host.
    if (target !== alias) setAlias(target)
    openTab(target, cdCommand(request.dir))
  }, [props.request, props.hosts, effectiveAlias, alias, openTab, owner, props.visible])

  const closeTab = useCallback(async (tab: TermTab): Promise<void> => {
    const ok = await confirmDialog({
      title: t('term.closeTitle'),
      text: `${tab.alias}${tab.session === undefined ? '' : ` · ${tab.session.slice(0, 8)}`}`,
      danger: true,
      okText: t('term.close'),
    })
    if (!ok) return
    if (tab.session !== undefined) {
      api.terminalClose(tab.session).catch(() => undefined)
    }
    // Compute the next tabs OUTSIDE the updater. A state updater must be pure:
    // React may run it more than once for the same update (StrictMode, or a
    // replay after a higher-priority render), and the old form dispatched
    // setState — and, in reconnect, a terminalClose network call — from inside
    // one, so those side effects can happen twice.
    setTabs(prev => prev.filter(item => item.id !== tab.id))
    const remaining = tabs.filter(item => item.id !== tab.id)
    setActiveId(current => (current === tab.id ? remaining[remaining.length - 1]?.id : current))
  }, [t, tabs])

  const reconnect = useCallback((id: string, fresh: boolean): void => {
    if (fresh) {
      const target = tabs.find(tab => tab.id === id)
      if (target?.session !== undefined) api.terminalClose(target.session).catch(() => undefined)
    }
    setTabs(prev => prev.map(tab => {
      if (tab.id !== id) return tab
      return {
        ...tab,
        nonce: tab.nonce + 1,
        connected: true,
        note: undefined,
        ...(fresh ? { session: undefined } : {}),
      }
    }))
  }, [tabs])

  const paneIds = paneTabIds(tabs.map(tab => tab.id), split.layout, activeId)
  const focusedId = paneIds.find(id => id === activeId) ?? paneIds[0]
  const focusedTab = tabs.find(tab => tab.id === focusedId)
  const isSplit = split.layout !== 'single'

  // One focus truth: in split layouts paneTabIds ignores activeId (first N
  // tabs), so an activeId past the panes would fork from the focused pane
  // the tab strip and copy-all actually use. Pull activeId back to it.
  useEffect(() => {
    if (focusedId !== undefined && focusedId !== activeId) setActiveId(focusedId)
  }, [focusedId, activeId])

  /**
   * Remote home of a tab's host, for `~/path` tokens printed in its terminal.
   *
   * The SSH user is the only honest source (the PTY protocol carries no home):
   * root lives in `/root`, everyone else in `/home/<user>`.
   */
  const homeFor = (hostAlias: string): string | undefined => {
    const host = props.hosts.find(item => item.alias === hostAlias)
    if (host === undefined) return undefined
    return host.user === 'root' ? '/root' : `/home/${host.user}`
  }

  const labelFor = (tab: TermTab): string => {
    const siblings = tabs.filter(item => item.alias === tab.alias)
    const index = siblings.findIndex(item => item.id === tab.id) + 1
    // `baseName` was a no-op here: host aliases are validated server-side
    // against [A-Za-z0-9._-]{1,64} (store.ts), so an alias can never contain a
    // slash for baseName to strip — and the `|| tab.alias` fallback was
    // unreachable. Reading it suggested aliases might be paths.
    const name = tab.alias
    return siblings.length > 1 ? `${name} #${index}` : name
  }

  /**
   * Copy the active terminal's whole scrollback to the clipboard.
   *
   * The text comes from the focused tab's registered dump (`XTerm` owns the
   * terminal); with no live terminal behind the tab (never connected, or
   * disconnected) there is nothing to copy and the existing "no terminal"
   * toast says so. The write goes through kit's `copyText`, which resolves
   * whether the text actually landed (clipboard API or the textarea
   * fallback's execCommand result) — the confirmation toast is only shown
   * on a real copy, so a denied clipboard cannot masquerade as success.
   */
  const copyAllOutput = (): void => {
    const dump = focusedTab === undefined ? undefined : copyAllRef.current.get(focusedTab.id)
    if (dump === undefined) {
      toast(t('term.snippetNoTerminal'), true)
      return
    }
    const text = dump()
    if (text.trim() === '') {
      toast(t('term.copyAllEmpty'), true)
      return
    }
    void copyText(text).then(copied => {
      if (copied) toast(t('term.copyAllDone'))
      else toast(t('term.copyAllFailed'), true)
    })
  }

  if (!owner) {
    // A hidden per-session surface: the visible one owns the terminal panel.
    // Rendering here would mount a second XTerm per stored session (duplicate
    // sockets/input) and its tab list would race the owner's on localStorage.
    return null
  }

  return (
    <div className="rvs-pane grow">
      <div className="rvs-header">
        <span className="rvs-title">{t('tab.terminal')}</span>
        {/* Terminal type size. Sits next to the title (not in a settings page):
            output that does not fit on screen is the reason to reach for it, and
            the reader is looking at the terminal when that happens. */}
        <IconButton
          title={t('term.fontSmaller')}
          onClick={() => updateTerminalSettings({ fontSize: stepTerminalFontSize(-1) })}
          disabled={terminalFont.fontSize <= FONT_MIN}
        >
          <span className="rvs-font-glyph">A−</span>
        </IconButton>
        <IconButton
          title={t('term.fontLarger')}
          onClick={() => updateTerminalSettings({ fontSize: stepTerminalFontSize(1) })}
          disabled={terminalFont.fontSize >= FONT_MAX}
        >
          <span className="rvs-font-glyph">A+</span>
        </IconButton>
        <IconButton
          title={t('term.copyAll')}
          onClick={copyAllOutput}
          disabled={focusedTab === undefined}
        >
          <IconCopy size={15} />
        </IconButton>
        {/* The "常用指令" library: a personal list of name+command pairs that
            paste into the active terminal without pressing Enter. */}
        <TerminalSnippets
          t={t}
          addRequest={snippetAdd?.id ?? 0}
          addContent={snippetAdd?.content ?? ''}
          onInsert={(command) => {
            if (pasteIntoTerminal(focusedTab?.id, command)) return true
            toast(t('term.snippetNoTerminal'), true)
            return false
          }}
        />
        <div className="rvs-term-layoutbtns">
          {LAYOUT_ORDER.map(layout => (
            // A native button, not IconButton: the pressed layout state must
            // be announced (aria-pressed) and IconButton cannot carry it.
            <button
              key={layout}
              type="button"
              className={`rvs-hbtn${split.layout === layout ? ' active' : ''}`}
              title={layoutButtonTitle(layout, t)}
              aria-label={layoutButtonTitle(layout, t)}
              aria-pressed={split.layout === layout}
              onClick={(e) => { e.stopPropagation(); setSplit(prev => ({ ...prev, layout })) }}
            >
              {layoutGlyph(layout)}
            </button>
          ))}
        </div>
        <select
          className="rvs-select"
          value={effectiveAlias}
          onChange={(e) => setAlias(e.target.value)}
          disabled={props.hosts.length === 0}
          title={t('term.selectHost')}
          style={{ flex: 1, minWidth: 90 }}
        >
          {props.hosts.map(host => (
            <option key={host.alias} value={host.alias} style={optionStyle}>
              {host.alias} ({host.user}@{host.host})
            </option>
          ))}
        </select>
        <IconButton
          title={t('term.new')}
          onClick={() => openTab(effectiveAlias)}
          disabled={effectiveAlias === ''}
        >
          <IconPlus size={15} />
        </IconButton>
      </div>

      {props.hosts.length === 0 && <div className="rvs-banner warn">{t('term.noHosts')}</div>}

      <div className="rvs-term-tabs" role="tablist">
        {tabs.map(tab => (
          // The close affordance is a SIBLING button, not a span inside the tab
          // button: a nested interactive element is invalid, and with
          // `role="presentation"` on it the only way to close a tab was the
          // mouse — no keyboard path existed at all. Split out, the tab keeps
          // role="tab" and the ✕ is a real focusable button.
          <span key={tab.id} className="rvs-term-tabwrap">
            <button
              type="button"
              role="tab"
              aria-selected={tab.id === focusedId}
              className={`rvs-term-tab${tab.id === focusedId ? ' active' : ''}${tab.note === undefined ? '' : ' dead'}`}
              title={`${tab.alias}${tab.session === undefined ? '' : `\n${tab.session}`}`}
              onClick={() => selectTab(tab)}
              onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); void closeTab(tab) } }}
            >
              <IconTerminal size={13} />
              <span className="rvs-term-name">{labelFor(tab)}</span>
            </button>
            <button
              type="button"
              className="rvs-etab-close"
              aria-label={t('term.close')}
              title={t('term.close')}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { void closeTab(tab) }}
            >
              <IconClose size={11} />
            </button>
          </span>
        ))}
        <button
          type="button"
          className="rvs-term-tab"
          title={t('term.new')}
          onClick={() => openTab(effectiveAlias)}
          disabled={effectiveAlias === ''}
          style={{ padding: '0 8px' }}
        >
          <IconPlus size={13} />
        </button>
      </div>

      <div ref={splitBodyRef} className="rvs-term-body">
        {tabs.length === 0 && !isSplit && (
          <div className="rvs-empty">{t('term.empty')}</div>
        )}
        {tabs.map(tab => {
          const slotIndex = paneIds.indexOf(tab.id)
          const inPanes = slotIndex >= 0
          const paneStyle = inPanes && isSplit ? splitPaneRect(split.layout, slotIndex, split.col, split.row) : undefined
          return (
          <div
            key={tab.id}
            className={isSplit && inPanes ? 'rvs-term-pane' + (tab.id === focusedId ? ' focused' : '') : 'rvs-term-slot'}
            style={inPanes ? paneStyle as CSSProperties | undefined : { display: 'none' }}
            {...(isSplit && inPanes ? { onMouseDown: () => setActiveId(tab.id) } : {})}
          >
            {isSplit && inPanes && (
              <div className="rvs-term-pane-head" title={tab.alias + (tab.session === undefined ? '' : ' · ' + tab.session.slice(0, 8))}>
                <IconTerminal size={12} />
                <span className="rvs-term-name">{labelFor(tab)}</span>
                {tab.note !== undefined && <span className="rvs-term-pane-dead">●</span>}
              </div>
            )}
            <div className="rvs-term-pane-body">
            {/* Seed only a FRESH shell: a tab that already knows its
                session id reattaches to the live shell, whose cwd may
                have moved since open — re-typing the opening cd would
                silently drag it back. */}
            {tab.connected ? (
              <XTerm
                key={`${tab.id}:${tab.nonce}`}
                wsUrl={api.terminalUrl({
                  ...(tab.session === undefined ? { alias: tab.alias } : { session: tab.session }),
                  cols: 80,
                  rows: 24,
                })}
                visible={props.visible && inPanes}
                focused={tab.id === focusedId}
                t={t}
                tabId={tab.id}
                onRegisterCopyAll={(fn) => {
                  if (fn === undefined) copyAllRef.current.delete(tab.id)
                  else copyAllRef.current.set(tab.id, fn)
                }}
                onQuickAddSnippet={(draft) => {
                  // Ctrl+B: pre-fill the form with what the user selected, else
                  // with the line reconstructed from this session's keystrokes.
                  const content = (draft.selection ?? draft.line ?? '').trim()
                  setSnippetAdd(previous => ({ id: (previous?.id ?? 0) + 1, content }))
                }}
                {...(homeFor(tab.alias) === undefined ? {} : { home: homeFor(tab.alias) })}
                onPathClick={(token, context) => {
                  // Ctrl+Click in the terminal: validated against the host, then
                  // revealed in the tree (see `jumpToTerminalPath`).
                  void jumpToTerminalPath(tab.alias, token, context)
                }}
                {...(tab.session === undefined && tab.initialCommand !== undefined ? { initialInput: tab.initialCommand } : {})}
                onReady={(id) => patchTab(tab.id, { session: id, connected: true, note: undefined })}
                onExit={(code, message) => {
                  // A socket that goes away is NOT the shell exiting: the Host
                  // keeps the PTY for 10 minutes, so keeping `session` is what
                  // makes the reconnect a reattach instead of a new shell. Only
                  // a real exit (or an expired id) drops it.
                  const exitState = terminalExitState(tab, code, message)
                  if (exitState.kind === 'expired') {
                    // Stale reattach: drop the id and retry once with a fresh shell.
                    patchTab(tab.id, { session: undefined, nonce: tab.nonce + 1, connected: true, note: undefined })
                    return
                  }
                  patchTab(tab.id, {
                    connected: exitState.connected,
                    session: exitState.session,
                    note: exitState.noteText ?? (exitState.noteKey === undefined ? undefined : t(exitState.noteKey)),
                  })
                }}
              />
            ) : (
              <div className="rvs-term-dead">
                {tab.note !== undefined && <div className="rvs-empty">{tab.note}</div>}
                <div className="rvs-commit-row" style={{ justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="rvs-chip primary"
                    // A tab that still knows its Host session id reattaches to
                    // the live shell; only a tab without one opens a fresh shell.
                    onClick={() => reconnect(tab.id, tab.session === undefined)}
                  >
                    {t('term.reconnect')}
                  </button>
                </div>
              </div>
            )}
            </div>
          </div>
          )
        })}
        {isSplit && Array.from({ length: Math.max(0, splitSlotCount(split.layout) - paneIds.length) }).map((_unused, emptyIndex) => {
          const slotIndex = paneIds.length + emptyIndex
          return (
            <div key={'empty-' + slotIndex} className="rvs-term-pane empty" style={splitPaneRect(split.layout, slotIndex, split.col, split.row) as CSSProperties}>
              <button type="button" className="rvs-chip primary" disabled={effectiveAlias === ''} onClick={() => openTab(effectiveAlias)}>
                <IconPlus size={13} /> {t('term.splitEmpty')}
              </button>
            </div>
          )
        })}
        {isSplit && (split.layout === 'cols' || split.layout === 'quad') && (
          <div
            className="rvs-term-divider col"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('term.splitResize')}
            aria-valuemin={Math.round(SPLIT_MIN_FRACTION * 100)}
            aria-valuemax={Math.round(SPLIT_MAX_FRACTION * 100)}
            aria-valuenow={Math.round(split.col * 100)}
            title={t('term.splitResize')}
            tabIndex={0}
            style={splitDividerRect('col', split.col) as CSSProperties}
            onPointerDown={beginSplitDrag('col')}
            onPointerMove={moveSplitDrag('col')}
            onPointerUp={endSplitDrag}
            onPointerCancel={endSplitDrag}
            onDoubleClick={resetSplitAxis('col')}
            onKeyDown={nudgeSplitAxis('col')}
          />
        )}
        {isSplit && (split.layout === 'rows' || split.layout === 'quad') && (
          <div
            className="rvs-term-divider row"
            role="separator"
            aria-orientation="horizontal"
            aria-label={t('term.splitResize')}
            aria-valuemin={Math.round(SPLIT_MIN_FRACTION * 100)}
            aria-valuemax={Math.round(SPLIT_MAX_FRACTION * 100)}
            aria-valuenow={Math.round(split.row * 100)}
            title={t('term.splitResize')}
            tabIndex={0}
            style={splitDividerRect('row', split.row) as CSSProperties}
            onPointerDown={beginSplitDrag('row')}
            onPointerMove={moveSplitDrag('row')}
            onPointerUp={endSplitDrag}
            onPointerCancel={endSplitDrag}
            onDoubleClick={resetSplitAxis('row')}
            onKeyDown={nudgeSplitAxis('row')}
          />
        )}
        {isSplit && tabs.length > paneIds.length && (
          <div className="rvs-term-splitmore">{t('term.splitMore')}</div>
        )}
      </div>
    </div>
  )
}
