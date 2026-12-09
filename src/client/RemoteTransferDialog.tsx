/**
 * "Send to host…" dialog: pick a destination host, then a destination folder.
 *
 * Two steps in one dialog because they answer one question together ("where does
 * this go"): a separate host picker followed by a directory picker would let the
 * user land on a folder whose host they can no longer see. The header keeps the
 * chosen host visible in step 2 for exactly that reason.
 *
 * Directory browsing goes through `api.fileOp.list` on the CHOSEN host, so the
 * tree shown is the one the transfer will actually write into — never the source
 * host's.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { RemoteFileEntry, RemoteHostSummary } from '../protocol.ts'
import { RemoteApiError, api } from './api.ts'
import { Btn } from './ui.tsx'
import { attachWheelScroll } from './wheel-scroll.ts'

export interface TransferTarget {
  alias: string
  /** Absolute destination directory on `alias`. */
  path: string
}

export function RemoteTransferDialog(props: {
  t: (k: string) => string
  open: boolean
  hosts: RemoteHostSummary[]
  /** Host the selection lives on: never offered as a destination. */
  sourceAlias: string
  /** What is being sent, for the sentence at the top. */
  selectionLabel: string
  onPick: (target: TransferTarget) => void
  onCancel: () => void
}): ReactNode {
  const t = props.t
  /** Step 1 = choose a host, step 2 = choose a directory. */
  const [alias, setAlias] = useState<string | undefined>(undefined)
  const [path, setPath] = useState('/')
  const [draft, setDraft] = useState('/')
  const [entries, setEntries] = useState<RemoteFileEntry[]>([])
  const [home, setHome] = useState('')
  /** `$HOME` could not be resolved, so the browse starts at `/`. */
  const [homeFailed, setHomeFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const generation = useRef(0)
  const boxRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const cancelRef = useRef(props.onCancel)
  cancelRef.current = props.onCancel

  const candidates = props.hosts.filter(host => host.alias !== props.sourceAlias)

  const browse = async (into: string, target: string): Promise<void> => {
    const gen = ++generation.current
    setLoading(true)
    setError(undefined)
    try {
      const rows = await api.fileOp.list(into, target)
      if (gen !== generation.current) return
      setPath(target)
      setDraft(target)
      setEntries(rows.filter(row => row.isDir || row.isSymlink))
    } catch (e) {
      if (gen === generation.current) setError(e instanceof RemoteApiError ? e.message : String(e))
    } finally {
      if (gen === generation.current) setLoading(false)
    }
  }

  // Reset on every open: a dialog that remembers last time's host would send the
  // next selection somewhere the user never chose.
  useEffect(() => {
    if (!props.open) return
    generation.current += 1
    setAlias(undefined)
    setPath('/')
    setDraft('/')
    setEntries([])
    setHome('')
    setHomeFailed(false)
    setError(undefined)
  }, [props.open])

  /** Step 2's first listing: `$HOME` when it resolves, `/` otherwise. */
  useEffect(() => {
    if (!props.open || alias === undefined) return
    const gen = generation.current
    api.exec(alias, 'printf %s "$HOME"', 15000).then(
      (result) => {
        if (gen !== generation.current) return
        const resolved = result.success ? result.stdout.trim() : ''
        if (resolved.startsWith('/')) {
          setHome(resolved)
          void browse(alias, resolved)
        } else {
          // Falling back to `/` silently could send a tree into the host root.
          // The path is shown in the header anyway, but say WHY it starts there.
          setHomeFailed(true)
          void browse(alias, '/')
        }
      },
      () => {
        if (gen !== generation.current) return
        setHomeFailed(true)
        void browse(alias, '/')
      },
    )
    // Open-once per (open, alias): re-running on every render would re-list the
    // directory the user is already looking at.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, alias])

  /**
   * Focus, Escape and the Tab trap.
   *
   * Escape cancels from ANY position (it used to be an inner `onKeyDown`, which
   * only fired while focus was already inside the box); closing restores focus
   * to whatever opened the dialog.
   */
  useEffect(() => {
    if (!props.open) return
    openerRef.current = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing === true || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        cancelRef.current()
        return
      }
      if (e.key !== 'Tab') return
      const box = boxRef.current
      if (box === null) return
      const items = Array.from(box.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ))
      if (items.length === 0) return
      const first = items[0] as HTMLElement
      const last = items[items.length - 1] as HTMLElement
      const active = document.activeElement
      if (e.shiftKey && (active === first || active === null || !box.contains(active))) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && (active === last || active === null || !box.contains(active))) {
        e.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      const opener = openerRef.current
      if (opener !== null && document.body.contains(opener)) opener.focus()
    }
  }, [props.open])

  useEffect(() => {
    if (!props.open || alias === undefined) return
    const element = listRef.current
    if (element === null) return
    return attachWheelScroll(element)
  }, [props.open, alias, entries.length])

  if (!props.open) return null

  const parent = path !== '/' ? path.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/' : undefined
  const chosen = candidates.find(host => host.alias === alias)

  return (
    <div
      style={{ position: 'fixed', inset: 0, zIndex: 1000, display: 'grid', placeItems: 'center', background: 'rgba(0,0,0,.45)' }}
      role="dialog"
      aria-modal="true"
      aria-label={t('transfer.title')}
      onClick={props.onCancel}
    >
      <div
        ref={boxRef}
        className="rvs-transfer-dialog"
        style={{
          width: 'min(560px, calc(100vw - 32px))',
          maxHeight: 'min(640px, calc(100vh - 32px))',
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
        <div style={{ fontWeight: 600, marginBottom: 6 }}>{t('transfer.title')}</div>
        <div style={{ fontSize: 12, opacity: .8, marginBottom: 10, wordBreak: 'break-all' }}>
          {props.selectionLabel}
        </div>
        {alias === undefined
          ? (
            <>
              <div style={{ fontSize: 12, opacity: .8, marginBottom: 8 }}>{t('transfer.pickHost')}</div>
              {candidates.length === 0 && (
                // Only one host configured: there is nowhere to send to, and
                // saying so beats an empty list that looks broken.
                <div style={{ padding: 8, opacity: .7, fontSize: 12 }}>{t('transfer.noOtherHost')}</div>
              )}
              <div
                ref={listRef}
                className="rvs-dirlist"
                style={{ flex: 1, minHeight: 100, maxHeight: 320, overflowY: 'auto', border: '1px solid rgba(127,127,127,.3)', borderRadius: 6, padding: 4 }}
              >
                {candidates.map(host => (
                  <div
                    key={host.alias}
                    role="button"
                    tabIndex={0}
                    title={`${host.user}@${host.host}:${host.port}`}
                    onClick={() => setAlias(host.alias)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter' && e.key !== ' ') return
                      e.preventDefault()
                      setAlias(host.alias)
                    }}
                    style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '4px 8px', borderRadius: 4, cursor: 'pointer', fontSize: 13 }}
                    onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(77,107,254,.18)' }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
                  >
                    <span>🖥</span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{host.alias}</span>
                    <span style={{ opacity: .65, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {`${host.user}@${host.host}:${host.port}`}
                    </span>
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
                <Btn onClick={props.onCancel}>{t('hosts.cancel')}</Btn>
              </div>
            </>
          )
          : (
            <>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                {/* The host stays on screen in step 2: the folder list belongs to
                    it, and a user who loses track of that sends to the wrong box. */}
                <span style={{ fontSize: 12, opacity: .8 }}>{t('transfer.targetHost')}</span>
                <code style={{ fontSize: 12 }}>{chosen === undefined ? alias : `${alias} · ${chosen.user}@${chosen.host}`}</code>
                <Btn onClick={() => setAlias(undefined)}>{t('transfer.changeHost')}</Btn>
              </div>
              <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                <input
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    // IME candidate Enter must not navigate to a half-composed path.
                    if (e.nativeEvent.isComposing === true || e.keyCode === 229) return
                    if (e.key === 'Enter' && draft.trim() !== '') void browse(alias, draft.trim())
                  }}
                  placeholder="/home/user/target"
                  spellCheck={false}
                  onFocus={(e) => { e.currentTarget.style.borderColor = 'rgba(77,107,254,.85)' }}
                  onBlur={(e) => { e.currentTarget.style.borderColor = 'rgba(127,127,127,.35)' }}
                  style={{ flex: 1, background: 'rgba(127,127,127,.12)', color: 'inherit', border: '1px solid rgba(127,127,127,.35)', borderRadius: 6, padding: '4px 8px', fontSize: 13, fontFamily: 'inherit' }}
                />
                <Btn onClick={() => draft.trim() !== '' && void browse(alias, draft.trim())} disabled={loading || draft.trim() === ''}>
                  {t('dirPicker.go')}
                </Btn>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
                <Btn onClick={() => home !== '' && void browse(alias, home)} disabled={loading || home === ''}>{t('dirPicker.home')}</Btn>
                <Btn onClick={() => parent !== undefined && void browse(alias, parent)} disabled={loading || parent === undefined}>{t('dirPicker.up')}</Btn>
                <code style={{ fontSize: 12, opacity: .75, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{path}</code>
                {homeFailed && (
                  <span style={{ fontSize: 11, opacity: .6, whiteSpace: 'nowrap' }}>{t('transfer.homeFailed')}</span>
                )}
              </div>
              <div
                ref={listRef}
                className="rvs-dirlist"
                style={{ flex: 1, minHeight: 140, maxHeight: 320, overflowY: 'auto', border: '1px solid rgba(127,127,127,.3)', borderRadius: 6, padding: 4 }}
              >
                {entries.map(entry => (
                  <div
                    key={entry.path}
                    role="button"
                    tabIndex={0}
                    onClick={() => void browse(alias, entry.path)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter' && e.key !== ' ') return
                      e.preventDefault()
                      void browse(alias, entry.path)
                    }}
                    title={entry.path}
                    style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '3px 8px', borderRadius: 4, cursor: 'pointer', fontSize: 13 }}
                    onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(77,107,254,.18)' }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
                  >
                    <span>{entry.isSymlink ? '🔗' : '📁'}</span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.name}</span>
                  </div>
                ))}
                {!loading && entries.length === 0 && error === undefined && (
                  <div style={{ padding: 8, opacity: .6, fontSize: 12 }}>{t('dirPicker.empty')}</div>
                )}
                {loading && <div style={{ padding: 8, opacity: .6, fontSize: 12 }}>{t('common.loading')}</div>}
              </div>
              {error !== undefined && (
                <div style={{ marginTop: 8, padding: '6px 10px', borderRadius: 6, fontSize: 12, background: 'rgba(200,60,60,.15)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {error}
                </div>
              )}
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
                <Btn onClick={props.onCancel}>{t('hosts.cancel')}</Btn>
                <Btn kind="primary" onClick={() => props.onPick({ alias, path })} disabled={loading || path === ''}>
                  {t('transfer.send')}
                </Btn>
              </div>
            </>
          )}
      </div>
    </div>
  )
}
