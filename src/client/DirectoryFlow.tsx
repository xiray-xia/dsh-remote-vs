/**
 * Phase 4 native directory-flow occupant: a Local/Remote tabbed dialog that
 * shadows the stock picker (registered at priority -1 into both
 * directory-flow holes).
 *
 * - Local leg: dual-mode. When the Host serves the browse capability, a
 *   compact in-app browser drives uiWorkspace.listDirectory/createDirectory.
 *   When it serves native (this Windows machine), one button opens the OS
 *   chooser via uiWorkspace.pickDirectory. The mode is probed once per open:
 *   a working list() means browse, `directory-picker/unavailable` means
 *   native, anything else is an inline error with retry.
 * - Remote leg: the shared WorkspaceWizard; on save the materialized alias
 *   path goes to onPicked and the owner adopts it as a real workspace
 *   (its title was already set to `<server> > <base>` by syncWorkspaces).
 *
 * The occupant never drives the owner's onError arm: every failure stays
 * inside the dialog (stock BrowseDirectoryFlow does the same), and Cancel is
 * always available. If this entry ever crashes, slot shadowing retires it and
 * the stock picker renders (graceful fallback, no dead surface).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { DirectoryListing } from '@deepseek-ai/dsh-host-directory-picker/types'
import type { RemoteHostSummary } from '../protocol.ts'
import { RemoteApiError, api } from './api.ts'
import { RemoteDirectoryPicker } from './RemoteDirectoryPicker.tsx'
import { WorkspaceWizard } from './WorkspaceWizard.tsx'
import { detectLang, makeT } from './i18n.ts'
import { refreshAll } from './store.tsx'
import { Btn, Notice } from './ui.tsx'
import { useModalFocus } from './vsc/kit.tsx'

/**
 * Opt-in trace for the directory flow, silent unless the operator sets
 * `localStorage['dsh-remote-vs.debug'] = '1'` and reopens the dialog.
 *
 * The native-chooser interaction crosses three parties — this dialog, the stock
 * owner that adopts the path, and the host-side OS chooser — so "the dialog did
 * not close" needs to say WHICH stage was reached before it can be diagnosed.
 * Without this the only observable is the symptom.
 */
function traceFlow(...parts: unknown[]): void {
  try {
    if (typeof localStorage === 'undefined' || localStorage.getItem('dsh-remote-vs.debug') !== '1') return
  } catch {
    return
  }
  console.info('[rvs-flow]', ...parts)
}

/** Injected face: uiWorkspace directory primitives (bound in apply's closure). */
export interface DirectoryFlowInjected {
  listDirectory: (path?: string, signal?: AbortSignal) => Promise<DirectoryListing>
  createDirectory: (path: string, name: string) => Promise<string>
  pickDirectory: () => Promise<string | null>
}

function errText(e: unknown): string {
  if (e !== null && typeof e === 'object' && 'rpcError' in e) {
    const rpc = (e as { rpcError: unknown }).rpcError
    if (rpc !== null && typeof rpc === 'object' && 'message' in rpc && typeof (rpc as { message: unknown }).message === 'string') {
      return (rpc as { message: string }).message
    }
  }
  return e instanceof Error ? e.message : String(e)
}

/** True when the failure is "this backend serves no browse primitives". */
export function isUnavailable(e: unknown): boolean {
  if (e !== null && typeof e === 'object' && 'rpcError' in e) {
    const rpc = (e as { rpcError: unknown }).rpcError
    if (rpc !== null && typeof rpc === 'object' && 'code' in rpc) {
      return (rpc as { code: unknown }).code === 'directory-picker/unavailable'
    }
  }
  // Only the protocol token, never a generic word: "remote host temporarily
  // unavailable" is a real failure to show/retry, not "this backend serves no
  // browse primitives" (using the native picker for it hid the actual error).
  return errText(e).includes('directory-picker/unavailable')
}

function LocalLeg(props: {
  t: (k: string) => string
  busy: boolean
  injected: DirectoryFlowInjected
  /** Monotonic id of the open request this leg belongs to (shared across remounts). */
  flowEpoch: { current: number }
  onPicked: (path: string) => void
}): ReactNode {
  const { t, busy, injected } = props
  const [mode, setMode] = useState<'probing' | 'browse' | 'native' | 'failed'>('probing')
  const [listing, setListing] = useState<DirectoryListing | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [mkdirOpen, setMkdirOpen] = useState(false)
  const [mkdirName, setMkdirName] = useState('')
  const generation = useRef(0)

  const browse = async (dir: string | undefined): Promise<void> => {
    const gen = ++generation.current
    setLoading(true)
    setError(undefined)
    try {
      const level = await injected.listDirectory(dir)
      if (gen !== generation.current) return
      setListing(level)
      setDraft(level.path)
      setMode('browse')
    } catch (e) {
      if (gen !== generation.current) return
      if (isUnavailable(e)) {
        traceFlow('browse unavailable -> native')
        setMode('native')
      } else {
        traceFlow('browse failed', errText(e))
        setMode(mode === 'browse' ? 'browse' : 'failed')
        setError(errText(e))
      }
    } finally {
      if (gen === generation.current) setLoading(false)
    }
  }

  const go = (): void => {
    const target = draft.trim()
    if (target !== '') void browse(target)
  }

  const mkdir = (): void => {
    const name = mkdirName.trim()
    const parent = listing?.path
    if (name === '' || parent === undefined) return
    const gen = ++generation.current
    setLoading(true)
    setError(undefined)
    injected.createDirectory(parent, name).then(
      (created) => {
        if (gen !== generation.current) return
        setMkdirOpen(false)
        setMkdirName('')
        setLoading(false)
        void browse(created)
      },
      (e: unknown) => {
        if (gen !== generation.current) return
        setLoading(false)
        setError(errText(e))
      },
    )
  }

  const nativePick = (): void => {
    const gen = ++generation.current
    // The open request this pick belongs to. A REMOUNT (same request) must still
    // deliver its result — the OS chooser can take long enough for an unrelated
    // re-render to replace this instance — while a result from a PREVIOUS open
    // must be dropped. `generation` cannot tell those apart; the flow epoch can.
    const epoch = props.flowEpoch.current
    setLoading(true)
    setError(undefined)
    setNotice(undefined)
    traceFlow('native chooser requested')
    injected.pickDirectory().then(
      (picked) => {
        if (props.flowEpoch.current !== epoch) {
          traceFlow('native chooser result dropped (another open request)', picked)
          return
        }
        if (gen !== generation.current) traceFlow('native chooser result adopted after remount', picked)
        traceFlow('native chooser returned', picked === null ? 'cancelled' : picked)
        setLoading(false)
        if (picked === null) {
          setNotice(t('flow.nativeCancelled'))
        } else {
          props.onPicked(picked)
        }
      },
      (e: unknown) => {
        if (props.flowEpoch.current !== epoch) return
        traceFlow('native chooser failed', errText(e))
        setLoading(false)
        setError(errText(e))
      },
    )
  }

  useEffect(() => {
    generation.current += 1
    setListing(undefined)
    setError(undefined)
    setNotice(undefined)
    setMode('probing')
    void browse(undefined)
    return () => {
      generation.current += 1
    }
    // Probe once per mount (the flow remounts per open).
  }, [])

  const disabled = busy || loading
  const blocked = busy || loading || mode === 'probing'

  if (mode === 'probing' && listing === undefined && error === undefined) {
    return <div style={{ padding: 12, opacity: 0.6, fontSize: 12 }}>{t('common.loading')}</div>
  }

  if (mode === 'native') {
    return (
      <div style={{ padding: '4px 0' }}>
        <div style={{ fontSize: 12, opacity: 0.75, marginBottom: 10 }}>{t('flow.nativeHint')}</div>
        {notice !== undefined && <Notice kind="info">{notice}</Notice>}
        {error !== undefined && <Notice kind="error">{error}</Notice>}
        <Btn kind="primary" onClick={nativePick} disabled={disabled}>{t('flow.nativePick')}</Btn>
      </div>
    )
  }

  if (mode === 'failed' && listing === undefined) {
    return (
      <div style={{ padding: '4px 0' }}>
        {error !== undefined && <Notice kind="error">{error}</Notice>}
        <Btn onClick={() => { setMode('probing'); void browse(undefined) }} disabled={disabled}>{t('flow.retry')}</Btn>
      </div>
    )
  }

  const current = listing?.path ?? ''
  const parent = listing !== undefined && listing.crumbs.length >= 2
    ? listing.crumbs[listing.crumbs.length - 2]?.path
    : undefined
  const home = listing?.home

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // IME candidate Enter must not navigate to a half-composed path.
            if (e.nativeEvent.isComposing === true || e.keyCode === 229) return
            if (e.key === 'Enter') go()
          }}
          disabled={blocked}
          spellCheck={false}
          onFocus={(e) => { e.currentTarget.style.borderColor = 'rgba(77,107,254,.85)' }}
          onBlur={(e) => { e.currentTarget.style.borderColor = 'rgba(127,127,127,.35)' }}
          style={{ flex: 1, background: 'rgba(127,127,127,.12)', color: 'inherit', border: '1px solid rgba(127,127,127,.35)', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: 'inherit' }}
        />
        <Btn onClick={go} disabled={blocked || draft.trim() === ''}>{t('dirPicker.go')}</Btn>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
        <Btn onClick={() => home !== undefined && void browse(home)} disabled={blocked || home === undefined}>{t('dirPicker.home')}</Btn>
        <Btn onClick={() => parent !== undefined && void browse(parent)} disabled={blocked || parent === undefined}>{t('dirPicker.up')}</Btn>
        <code style={{ fontSize: 12, opacity: 0.75, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{current}</code>
      </div>
      <div style={{ minHeight: 120, maxHeight: 240, overflowY: 'auto', border: '1px solid rgba(127,127,127,.3)', borderRadius: 6, padding: 4 }}>
        {(listing?.entries ?? []).filter((e) => !e.hidden).map((entry) => (
          <div
            key={entry.path}
            // Same fix as the standalone picker (audit I-10): Enter/Space enter
            // the directory. While a browse is in flight the row is inert, so it
            // is taken out of the tab order instead of silently doing nothing.
            role="button"
            tabIndex={blocked ? -1 : 0}
            aria-disabled={blocked === true ? true : undefined}
            onClick={() => { if (!blocked) void browse(entry.path) }}
            onKeyDown={(e) => {
              if (blocked) return
              if (e.key !== 'Enter' && e.key !== ' ') return
              e.preventDefault()
              void browse(entry.path)
            }}
            title={entry.path}
            style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '3px 8px', borderRadius: 4, cursor: blocked ? 'default' : 'pointer', fontSize: 13 }}
            onMouseEnter={(e) => {
              if (!blocked) e.currentTarget.style.background = 'rgba(77,107,254,.18)'
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'transparent'
            }}
          >
            <span>📁</span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.name}</span>
          </div>
        ))}
        {!loading && (listing?.entries ?? []).length === 0 && error === undefined && (
          <div style={{ padding: 8, opacity: 0.6, fontSize: 12 }}>{t('dirPicker.empty')}</div>
        )}
        {loading && <div style={{ padding: 8, opacity: 0.6, fontSize: 12 }}>{t('common.loading')}</div>}
      </div>
      {listing?.truncated === true && (
        <div style={{ fontSize: 12, opacity: 0.6, marginTop: 4 }}>{t('flow.truncated')}</div>
      )}
      {error !== undefined && <Notice kind="error">{error}</Notice>}
      {mkdirOpen
        ? (
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <input
              value={mkdirName}
              onChange={(e) => setMkdirName(e.target.value)}
              onKeyDown={(e) => {
                // IME candidate Enter must not create a folder from a half-composed name.
                if (e.nativeEvent.isComposing === true || e.keyCode === 229) return
                if (e.key === 'Enter') mkdir()
              }}
              placeholder={t('flow.mkdirName')}
              disabled={disabled}
              spellCheck={false}
              onFocus={(e) => { e.currentTarget.style.borderColor = 'rgba(77,107,254,.85)' }}
              onBlur={(e) => { e.currentTarget.style.borderColor = 'rgba(127,127,127,.35)' }}
              style={{ flex: 1, background: 'rgba(127,127,127,.12)', color: 'inherit', border: '1px solid rgba(127,127,127,.35)', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: 'inherit' }}
            />
            <Btn kind="primary" onClick={mkdir} disabled={disabled || mkdirName.trim() === ''}>{t('flow.create')}</Btn>
            <Btn onClick={() => { setMkdirOpen(false); setMkdirName('') }} disabled={disabled}>{t('hosts.cancel')}</Btn>
          </div>
        )
        : (
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <Btn onClick={() => setMkdirOpen(true)} disabled={blocked || current === ''}>{t('flow.mkdir')}</Btn>
            <span style={{ flex: 1 }} />
            <Btn kind="primary" onClick={() => props.onPicked(current)} disabled={blocked || current === ''}>{t('flow.open')}</Btn>
          </div>
        )}
    </div>
  )
}

function RemoteLeg(props: {
  t: (k: string) => string
  busy: boolean
  onPicked: (aliasPath: string) => void
  onCancel: () => void
}): ReactNode {
  const { t } = props
  const [hosts, setHosts] = useState<RemoteHostSummary[] | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [done, setDone] = useState(false)

  useEffect(() => {
    let live = true
    api.getHosts().then(
      (rows) => {
        if (live) setHosts(rows)
      },
      (e: unknown) => {
        if (live) setError(e instanceof RemoteApiError ? e.message : String(e))
      },
    )
    return () => {
      live = false
    }
  }, [])

  if (error !== undefined) {
    return (
      <div style={{ padding: '4px 0' }}>
        <Notice kind="error">{error}</Notice>
      </div>
    )
  }
  if (hosts === undefined) {
    return <div style={{ padding: 12, opacity: 0.6, fontSize: 12 }}>{t('common.loading')}</div>
  }
  if (hosts.length === 0) {
    return (
      <div style={{ padding: '4px 0' }}>
        <Notice kind="info">{t('flow.noHosts')}</Notice>
      </div>
    )
  }
  if (done || props.busy) {
    return <div style={{ padding: 12, opacity: 0.6, fontSize: 12 }}>{t('common.loading')}</div>
  }
  return (
    <div style={{ maxHeight: 420, overflowY: 'auto', paddingRight: 2 }}>
      <WorkspaceWizard
        t={t}
        hosts={hosts}
        onDone={() => undefined}
        onCancel={props.onCancel}
        onSaved={(_workspace, aliasPath) => {
          setDone(true)
          traceFlow('remote wizard saved', aliasPath)
          // The workbench store (hosts + bindings + routing) is module state
          // bootstrapped once per page; adopting a NEW binding through this
          // stock-owner dialog used to leave it stale, so the Remote panel's
          // 「工作区」 list did not show the workspace the user just created
          // until a page reload. The panel's own wizard refreshes through
          // `onDone`; this path has no such hook, so it refreshes here.
          refreshAll()
          props.onPicked(aliasPath)
        }}
      />
    </div>
  )
}

function DirectoryFlowShell(props: DirectoryFlowOwnerProps & DirectoryFlowInjected & {
  renderRemote: (finish: (path: string) => void, t: (k: string) => string, epoch: number) => ReactNode
}): ReactNode {
  const [t] = useState(() => makeT(detectLang()))
  const [tab, setTab] = useState<'local' | 'remote'>('local')
  const [epoch, setEpoch] = useState(0)
  /** Mirrors `epoch` without a render lag; the local leg compares it on resolve. */
  const epochRef = useRef(0)

  /**
   * Hand the picked path to the owner and close the dialog in one step.
   *
   * The owner adopts a picked path asynchronously (`createWorkspace`), and only
   * then flips `open` back to false. For the in-app browser that round trip is
   * a local listing, but the native chooser makes the operator wait for the OS
   * dialog to return and for the host to create the Workspace — and until the
   * owner's state lands, this dialog sits on screen. Operators reported it as
   * "the dialog only disappears after I click or press a key": that next input
   * is what re-rendered the owner's surface. `onCancel` is the same owner's
   * "withdraw the request / just close the flow" signal, so sending it with the
   * path closes immediately and independently of adoption timing; the owner's
   * own close is then a no-op. Cancel goes first so the dialog closes even if
   * the owner's picked-handler throws.
   */
  const finish = (path: string): void => {
    traceFlow('finish', path)
    props.onCancel()
    props.onPicked(path)
  }

  const wasOpen = useRef(false)
  useEffect(() => {
    if (props.open && !wasOpen.current) {
      setTab('local')
      epochRef.current += 1
      setEpoch(epochRef.current)
    }
    traceFlow('open', props.open)
    wasOpen.current = props.open
  }, [props.open])

  /**
   * Keyboard/focus for the occupied directory-flow dialog.
   *
   * Escape used to be an `onKeyDown` on the inner box, so it only worked while
   * focus was already inside the dialog (right after opening it was not); and
   * closing left focus nowhere. A document-level listener while open fixes both
   * without touching the owner's dialog contract.
   *
   * The dialog also declared `aria-modal` without a Tab trap (audit S-33), so
   * focus could walk out to the controls behind the overlay. `useModalFocus`
   * adds the trap and keeps the existing contract: Escape is ignored while the
   * owner reports `busy` (a write in flight), and closing returns focus to
   * whatever opened the dialog.
   */
  const boxRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef(props.onCancel)
  cancelRef.current = props.onCancel
  const busyRef = useRef(props.busy)
  busyRef.current = props.busy
  useModalFocus({
    open: props.open,
    boxRef,
    onClose: () => { if (!busyRef.current) cancelRef.current() },
  })

  if (!props.open) return null

  const injected: DirectoryFlowInjected = {
    listDirectory: props.listDirectory,
    createDirectory: props.createDirectory,
    pickDirectory: props.pickDirectory,
  }

  // Portal to <body> above the host overlay layer: this flow also opens
  // FROM host dialogs (the native Edit-workspace dialog directory hole),
  // and inline at zIndex 1000 it rendered UNDER that dialog, unusable.
  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      style={{ position: 'fixed', inset: 0, zIndex: 100000, display: 'grid', placeItems: 'center', background: 'rgba(0,0,0,.45)' }}
      role="dialog"
      aria-modal="true"
      aria-label={t('flow.title')}
      onClick={() => {
        if (!props.busy) props.onCancel()
      }}
    >
      <div
        ref={boxRef}
        style={{
          width: 'min(600px, calc(100vw - 32px))',
          maxHeight: 'min(680px, calc(100vh - 32px))',
          display: 'flex',
          flexDirection: 'column',
          background: 'Canvas',
          color: 'CanvasText',
          border: '1px solid rgba(127,127,127,.4)',
          borderRadius: 8,
          padding: 14,
          fontSize: 13,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 }}>
          <strong>{t('flow.title')}</strong>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            onClick={() => setTab('local')}
            disabled={props.busy}
            style={{
              background: tab === 'local' ? 'rgba(77,107,254,.25)' : 'rgba(127,127,127,.12)',
              color: 'inherit',
              border: `1px solid ${tab === 'local' ? 'rgba(77,107,254,.6)' : 'rgba(127,127,127,.3)'}`,
              borderRadius: 6,
              padding: '4px 12px',
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            {t('flow.local')}
          </button>
          <button
            type="button"
            onClick={() => setTab('remote')}
            disabled={props.busy}
            style={{
              background: tab === 'remote' ? 'rgba(77,107,254,.25)' : 'rgba(127,127,127,.12)',
              color: 'inherit',
              border: `1px solid ${tab === 'remote' ? 'rgba(77,107,254,.6)' : 'rgba(127,127,127,.3)'}`,
              borderRadius: 6,
              padding: '4px 12px',
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            {t('flow.remote')}
          </button>
        </div>
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
          {tab === 'local'
            ? <LocalLeg key={`local-${epoch}`} t={t} busy={props.busy} injected={injected} flowEpoch={epochRef} onPicked={finish} />
            : props.renderRemote(finish, t, epoch)}
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
          <Btn onClick={props.onCancel} disabled={props.busy}>{t('hosts.cancel')}</Btn>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/**
 * Edit-mode remote leg: pick a host + remote directory and materialize its
 * alias dir WITHOUT creating a binding. The path goes back to the native
 * Edit-workspace dialog, whose save adopts it into that workspace's
 * environment; the next syncWorkspaces then adopts the loose dir as a root
 * of the owning binding (see RemoteWorlds.adoptLooseRoots).
 */
function MaterializeLeg(props: {
  t: (k: string) => string
  busy: boolean
  onPicked: (aliasPath: string) => void
}): ReactNode {
  const { t } = props
  const [hosts, setHosts] = useState<RemoteHostSummary[] | undefined>(undefined)
  const [alias, setAlias] = useState('')
  const [path, setPath] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [busyLocal, setBusyLocal] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => {
    let live = true
    api.getHosts().then(
      rows => {
        if (!live) return
        setHosts(rows)
        setAlias(prev => prev === '' ? rows[0]?.alias ?? '' : prev)
      },
      (e: unknown) => { if (live) setError(e instanceof RemoteApiError ? e.message : String(e)) },
    )
    return () => { live = false }
  }, [])

  const confirm = (): void => {
    if (alias === '' || path.trim() === '') return
    setBusyLocal(true)
    setError(undefined)
    api.materializeRoot(alias, path.trim()).then(
      r => { setBusyLocal(false); props.onPicked(r.aliasPath) },
      (e: unknown) => { setBusyLocal(false); setError(errText(e)) },
    )
  }

  if (error !== undefined && hosts === undefined) {
    return <div style={{ padding: '4px 0' }}><Notice kind="error">{error}</Notice></div>
  }
  if (hosts === undefined) {
    return <div style={{ padding: 12, opacity: 0.6, fontSize: 12 }}>{t('common.loading')}</div>
  }
  if (hosts.length === 0) {
    return <div style={{ padding: '4px 0' }}><Notice kind="info">{t('flow.noHosts')}</Notice></div>
  }
  const disabled = props.busy || busyLocal
  return (
    <div>
      {error !== undefined && <Notice kind="error">{error}</Notice>}
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <select
          className="rvs-dropdown"
          value={alias}
          disabled={disabled}
          onChange={e => setAlias(e.target.value)}
          style={{ padding: '4px 8px', fontSize: 13, width: 'auto', flex: 1 }}
        >
          {hosts.map(h => <option key={h.alias} value={h.alias}>{h.alias} ({h.user}@{h.host})</option>)}
        </select>
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <input
          value={path}
          disabled={disabled}
          onChange={e => setPath(e.target.value)}
          placeholder="/home/user/project"
          style={{ flex: 1, fontSize: 13 }}
        />
        <Btn onClick={() => setPickerOpen(true)} disabled={disabled}>{t('ws.browse')}</Btn>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
        <Btn kind="primary" onClick={confirm} disabled={disabled || alias === '' || path.trim() === ''}>
          {busyLocal ? t('common.loading') : t('flow.addToWorkspace')}
        </Btn>
      </div>
      <RemoteDirectoryPicker
        t={t}
        open={pickerOpen}
        title={t('dirPicker.title')}
        alias={alias}
        initialPath={path}
        onPick={picked => { setPickerOpen(false); setPath(picked) }}
        onCancel={() => setPickerOpen(false)}
      />
    </div>
  )
}

/** Create-mode occupant (hero/sidebar holes): the remote leg creates a binding. */
export function RemoteDirectoryFlow(props: DirectoryFlowOwnerProps & DirectoryFlowInjected): ReactNode {
  return (
    <DirectoryFlowShell
      {...props}
      renderRemote={(finish, t, epoch) => <RemoteLeg key={`remote-${epoch}`} t={t} busy={props.busy} onPicked={finish} onCancel={props.onCancel} />}
    />
  )
}

/**
 * Edit-mode occupant (native Edit-workspace dialog hole): the remote leg
 * only materializes a directory; the dialog adopts the returned path as a
 * workspace folder and the next host sync claims it as a root.
 */
export function EditDirectoryFlow(props: DirectoryFlowOwnerProps & DirectoryFlowInjected): ReactNode {
  return (
    <DirectoryFlowShell
      {...props}
      renderRemote={(finish, t, epoch) => <MaterializeLeg key={`materialize-${epoch}`} t={t} busy={props.busy} onPicked={finish} />}
    />
  )
}
