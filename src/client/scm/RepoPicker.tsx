/**
 * Repository directory picker (SCM): a workspace binding is often a container
 * (`/srv/sites`) while the repository sits one or more levels below it
 * (`/srv/sites/shop/.git`). Git only answers for the directory it runs in, so
 * this dialog browses the REMOTE tree under the workspace root and reports, per
 * directory, which repository it would resolve to before the user commits.
 *
 * Three ways in, because they cover different situations:
 *  - the discovered-repository list (one `find` under the workspace root, max
 *    depth 3) for the common case,
 *  - drilling through directories (dirs only, `..` included),
 *  - typing or pasting a path (relative or absolute inside the workspace) when
 *    the tree is deep.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { RemoteRootRef } from '../../protocol.ts'
import { api } from '../api.ts'
import { normalizeRepoSubdir, repoSubdirOf, repoWorkdir } from '../../git-ops.ts'
import { probeRepoRoot } from './actions.ts'
import { IconButton, IconChevronRight, IconClose, IconFolder, IconRefresh, FolderIcon, MiniSpinner, useModalFocus } from '../vsc/kit.tsx'
import { useExplorer } from '../store.tsx'

/** What git resolves to for the directory currently being browsed. */
type Probe =
  | { kind: 'loading' }
  | { kind: 'root' }
  | { kind: 'inside'; subdir: string }
  | { kind: 'none' }
  | { kind: 'error'; message: string }

export function RepoPicker(props: {
  alias: string
  /** Absolute workspace root (the tree the picker may browse). */
  root: string
  /** All roots of the binding (multi-root switcher); absent = single root. */
  roots?: RemoteRootRef[]
  activeRootId?: string
  onRootChange?: (rootId: string) => void
  /** Currently selected workspace-relative directory ('' = the root). */
  current: string
  onPick: (subdir: string) => void
  onClose: () => void
}): ReactNode {
  const store = useExplorer()
  const { t, discoverRepos } = store
  const [cwd, setCwd] = useState<string>(() => repoWorkdir(props.root, props.current))
  const [dirs, setDirs] = useState<{ name: string; path: string }[]>([])
  const [listing, setListing] = useState(false)
  const [probe, setProbe] = useState<Probe>({ kind: 'loading' })
  const [candidates, setCandidates] = useState<string[] | undefined>(undefined)
  const [finding, setFinding] = useState(false)
  const [typed, setTyped] = useState('')
  const [error, setError] = useState<string | undefined>(undefined)
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  /**
   * The same modal keyboard contract as the kit dialogs (audit S-32): opening
   * focuses the path field, Escape closes even if focus slipped outside, Tab is
   * trapped inside the picker, and closing hands focus back to the SCM button
   * that opened it. The picker used to be a bare `aria-modal` box with none of
   * that: Tab walked the SCM panel behind it and Escape did nothing.
   */
  useModalFocus({ open: true, boxRef, onClose: props.onClose, initialFocusRef: inputRef })

  const rel = repoSubdirOf(props.root, cwd) ?? ''
  const insideRoot = repoSubdirOf(props.root, cwd) !== undefined

  // Directory listing + repository probe for the browsed directory.
  useEffect(() => {
    let cancelled = false
    setListing(true)
    // D6-N5: a listing/typed-path error belongs to the directory it was
    // raised in; navigating must not keep showing it over the new directory.
    setError(undefined)
    setProbe({ kind: 'loading' })
    api.fileOp.list(props.alias, cwd).then(
      (entries) => {
        if (cancelled) return
        setDirs(
          entries
            .filter(entry => entry.isDir)
            .map(entry => ({ name: entry.name, path: entry.path }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        )
        setListing(false)
      },
      (e: unknown) => {
        if (cancelled) return
        setDirs([])
        setListing(false)
        setError(e instanceof Error ? e.message : String(e))
      },
    )
    // D6-N5: probeRepoRoot keeps "not a repository" apart from "the probe
    // failed" — resolveRepoRoot folds both into undefined, which showed a
    // timeout/host failure as this directory not being a git repository.
    probeRepoRoot(props.alias, cwd).then(
      (probe) => {
        if (cancelled) return
        if (probe.kind === 'failed') setProbe({ kind: 'error', message: probe.error })
        else if (probe.kind === 'none') setProbe({ kind: 'none' })
        else if (probe.root === cwd) setProbe({ kind: 'root' })
        else setProbe({ kind: 'inside', subdir: repoSubdirOf(props.root, probe.root) ?? probe.root })
      },
      (e: unknown) => {
        if (cancelled) return
        setProbe({ kind: 'error', message: e instanceof Error ? e.message : String(e) })
      },
    )
    return () => { cancelled = true }
  }, [props.alias, props.root, cwd])

  const find = useCallback(async (): Promise<void> => {
    setFinding(true)
    try {
      setCandidates(await discoverRepos())
    } finally {
      setFinding(false)
    }
  }, [discoverRepos])

  // Discovery runs once when the dialog opens, and again only when the dialog
  // is re-pointed at another binding: it is the shortest path for the "my
  // repository is in a subdirectory somewhere" case. The dependency used to be
  // the whole `store`, whose snapshot is a NEW object on every publish — so
  // every background git refresh under an open dialog re-ran a remote
  // `git rev-parse` (plus a `find -maxdepth 3` when the root is not a repo).
  // It does not depend on `cwd`: the scan starts at the workspace root.
  useEffect(() => { void find() }, [find, props.alias, props.root])

  // A root switch re-points the browser at the new root's selection —
  // unless the switch came from a candidate click, which already chose the
  // exact directory to land on (pendingCwdRef carries it past this reset).
  const rootRef = useRef(props.root)
  const pendingCwdRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (rootRef.current !== props.root) {
      rootRef.current = props.root
      const pending = pendingCwdRef.current
      pendingCwdRef.current = undefined
      setCwd(pending ?? repoWorkdir(props.root, props.current))
    }
  }, [props.root, props.current])

  const decodeCandidate = (dir: string): { rootId: string; subdir: string; rootPath: string } => {
    const match = /^([A-Za-z0-9_-]+):([\s\S]*)$/.exec(dir)
    const found = match ? props.roots?.find(r => r.id === match[1]) : undefined
    if (found !== undefined && match) return { rootId: found.id, subdir: match[2] ?? '', rootPath: found.path }
    // Bare candidates are the primary root's legacy spelling — never the
    // active browsing root's (encodeRepoChoice emits bare only for `main`).
    const primary = props.roots?.find(r => r.id === 'main')
    return primary !== undefined
      ? { rootId: 'main', subdir: dir, rootPath: primary.path }
      : { rootId: props.activeRootId ?? 'main', subdir: dir, rootPath: props.root }
  }

  const parent = useMemo(() => {
    if (!insideRoot) return undefined
    if (rel === '') return undefined
    const cut = rel.lastIndexOf('/')
    return repoWorkdir(props.root, cut === -1 ? '' : rel.slice(0, cut))
  }, [insideRoot, rel, props.root])

  const jump = (input: string): void => {
    const value = input.trim()
    if (value === '') return
    if (value.startsWith('/')) {
      const subdir = repoSubdirOf(props.root, value.replace(/\/+$/, ''))
      if (subdir === undefined) {
        setError(t('scm.pickOutside'))
        return
      }
      setError(undefined)
      setCwd(repoWorkdir(props.root, subdir))
      setTyped('')
      return
    }
    setError(undefined)
    setCwd(repoWorkdir(props.root, normalizeRepoSubdir(value)))
    setTyped('')
  }

  const crumbs = rel === '' ? [] : rel.split('/')

  return (
    <div className="rvs-modal-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) props.onClose() }}>
      <div ref={boxRef} className="rvs-modal-box rvs-repopick" role="dialog" aria-modal="true" aria-label={t('scm.pickTitle')}>
        <div className="rvs-modal-title">
          {t('scm.pickTitle')}
          <IconButton title={t('common.close')} onClick={props.onClose}><IconClose size={13} /></IconButton>
        </div>

        <div className="rvs-repopick-bar">
          {props.roots !== undefined && props.roots.length > 1 && props.onRootChange !== undefined && (
            <select
              className="rvs-dropdown"
              value={props.activeRootId ?? 'main'}
              onChange={e => props.onRootChange?.(e.target.value)}
              style={{ padding: '2px 6px', fontSize: 12, width: 'auto' }}
            >
              {props.roots.map(r => <option key={r.id} value={r.id}>{r.path}</option>)}
            </select>
          )}
          <button type="button" className="rvs-crumb" onClick={() => setCwd(props.root)}>{t('scm.repoDirRoot')}</button>
          {crumbs.map((part, index) => (
            <span key={`${part}-${index}`} className="rvs-crumb-wrap">
              <IconChevronRight size={11} />
              <button
                type="button"
                className="rvs-crumb"
                onClick={() => setCwd(repoWorkdir(props.root, crumbs.slice(0, index + 1).join('/')))}
              >
                {part}
              </button>
            </span>
          ))}
          {listing && <MiniSpinner />}
        </div>

        <div className={`rvs-repopick-probe ${probe.kind}`}>
          {probe.kind === 'loading' && t('common.loading')}
          {probe.kind === 'root' && `✓ ${t('scm.pickRoot')}`}
          {probe.kind === 'inside' && `${t('scm.pickInside')} ${probe.subdir === '' ? t('scm.repoDirRoot') : probe.subdir}`}
          {probe.kind === 'none' && t('scm.pickNone')}
          {probe.kind === 'error' && probe.message}
        </div>

        {candidates !== undefined && (
          <div className="rvs-repopick-found">
            <span className="rvs-repopick-found-label">{t('scm.discoverFound')}</span>
            {candidates.length === 0
              ? <span className="rvs-repopick-dim">{t('scm.discoverEmpty')}</span>
              : candidates.map(dir => {
                const decoded = decodeCandidate(dir)
                const foreign = decoded.rootId !== (props.activeRootId ?? 'main')
                const label = !foreign && decoded.subdir === ''
                  ? t('scm.repoDirRoot')
                  : foreign
                    ? (decoded.subdir === '' ? decoded.rootPath : `${decoded.rootPath}/${decoded.subdir}`)
                    : decoded.subdir
                return (
                  <button
                    key={dir === '' ? '.' : dir}
                    type="button"
                    className="rvs-chip"
                    title={repoWorkdir(decoded.rootPath, decoded.subdir)}
                    onClick={() => {
                      pendingCwdRef.current = repoWorkdir(decoded.rootPath, decoded.subdir)
                      if (foreign) props.onRootChange?.(decoded.rootId)
                      setCwd(repoWorkdir(decoded.rootPath, decoded.subdir))
                    }}
                  >
                    {label}
                  </button>
                )
              })}
            <IconButton title={t('scm.discover')} onClick={() => { void find() }} disabled={finding}>
              <IconRefresh size={12} />
            </IconButton>
          </div>
        )}

        <div className="rvs-repopick-list">
          {parent !== undefined && (
            <button type="button" className="rvs-repopick-row up" onClick={() => setCwd(parent)}>
              <IconFolder size={14} /><span>..</span>
            </button>
          )}
          {dirs.map(dir => (
            <button key={dir.path} type="button" className="rvs-repopick-row" title={dir.path} onClick={() => setCwd(dir.path)}>
              <FolderIcon path={dir.path} open={false} size={14} />
              <span>{dir.name}</span>
            </button>
          ))}
          {!listing && dirs.length === 0 && <div className="rvs-repopick-dim">{t('scm.pickEmptyDir')}</div>}
        </div>

        <form
          className="rvs-repopick-type"
          onSubmit={(e) => { e.preventDefault(); jump(typed) }}
        >
          <input
            ref={inputRef}
            className="rvs-input"
            value={typed}
            spellCheck={false}
            placeholder={t('scm.pickPathPlaceholder')}
            onChange={(e) => setTyped(e.target.value)}
          />
          <button type="submit" className="rvs-chip" disabled={typed.trim() === ''}>{t('scm.pickGo')}</button>
        </form>

        {error !== undefined && <div className="rvs-repopick-error">{error}</div>}

        <div className="rvs-modal-row">
          <button type="button" className="rvs-modal-btn" onClick={props.onClose}>{t('scm.pickCancel')}</button>
          <button
            type="button"
            className="rvs-modal-btn primary"
            disabled={!insideRoot}
            title={cwd}
            onClick={() => props.onPick(rel)}
          >
            {t('scm.pickChoose')}
          </button>
        </div>
      </div>
    </div>
  )
}
