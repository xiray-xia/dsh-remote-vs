/**
 * Remote process table shown on the monitor page.
 *
 * One bounded snapshot per selected host, polled only while the monitor page and
 * the browser tab are both visible. Killing is always confirmed and always goes
 * through the Host route (which validates the PID against its own snapshot), so
 * the browser never builds a shell command from a process row.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { RemoteHostSummary, RemoteProcess, RemoteProcessesResult } from '../protocol.ts'
import { api, RemoteApiError } from './api.ts'
import { IconButton, IconRefresh, MiniSpinner, confirmDialog, toast } from './vsc/kit.tsx'

export const PROCESS_POLL_MS = 5_000

type SortKey = 'cpu' | 'mem' | 'pid'

function formatElapsed(seconds: number | null, t: (key: string) => string): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return t('proc.unknown')
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m`
  return `${Math.max(1, Math.floor(seconds))}s`
}

function percent(value: number): string {
  return `${value.toFixed(1)}%`
}

function sortRows(rows: readonly RemoteProcess[], key: SortKey): RemoteProcess[] {
  const copy = [...rows]
  if (key === 'pid') copy.sort((left, right) => left.pid - right.pid)
  else {
    const field = key === 'cpu' ? 'cpuPercent' : 'memPercent'
    copy.sort((left, right) => right[field] - left[field] || left.pid - right.pid)
  }
  return copy
}

export function ProcessesSection(props: {
  t: (key: string) => string
  hosts: RemoteHostSummary[]
  aliases: string[]
  visible: boolean
  paused: boolean
  intervalMs: number
}): ReactNode {
  const t = props.t
  const [alias, setAlias] = useState(props.aliases[0] ?? '')
  const [expanded, setExpanded] = useState(false)
  const [result, setResult] = useState<RemoteProcessesResult | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [filter, setFilter] = useState('')
  const [sortKey, setSortKey] = useState<SortKey>('cpu')
  const [killing, setKilling] = useState<number | undefined>(undefined)
  const [forcePid, setForcePid] = useState<number | undefined>(undefined)
  const inFlight = useRef<Set<string>>(new Set())
  const aliasRef = useRef(alias)
  aliasRef.current = alias
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  // The scope can change from "all hosts" to one host, or disappear entirely.
  useEffect(() => {
    if (props.aliases.includes(alias)) return
    setAlias(props.aliases[0] ?? '')
    setResult(undefined)
    setError(undefined)
    // S-19: a manual refresh for the outgoing host may still be in flight;
    // its finally must not (and does not) clear the spinner, so reset here.
    setLoading(false)
  }, [props.aliases, alias])

  const load = useCallback(async (force = false, manual = false): Promise<void> => {
    const requested = alias
    if (requested === '' || inFlight.current.has(requested)) return
    inFlight.current.add(requested)
    if (manual) setLoading(true)
    try {
      const next = await api.processes(requested, force)
      // The user may have switched hosts while this request was in flight: an
      // old host's table must never paint under (or be killed from) the new one.
      if (!alive.current || requested !== aliasRef.current) return
      setResult(next)
      setError(next.error)
    } catch (caught) {
      // S-19: same stale-host guard as the success path — the outgoing
      // host's failure must never paint under the newly selected one.
      if (!alive.current || requested !== aliasRef.current) return
      setError(
        caught instanceof RemoteApiError && caught.status === 404
          ? t('proc.hostTooOld')
          : caught instanceof RemoteApiError ? caught.message : String(caught),
      )
    } finally {
      inFlight.current.delete(requested)
      if (manual && alive.current && requested === aliasRef.current) setLoading(false)
    }
  }, [alias])

  useEffect(() => {
    if (!expanded || !props.visible || props.paused || alias === '') return
    const tick = (): void => {
      if (document.hidden) return
    void load(false, false)
    }
    tick()
    // `ps` is a heavier probe than the metrics one, so it does not follow the
    // monitor's 2 s high-frequency cadence: 5 s is its own floor. The pool/request
    // budgets already keep one sample in flight per alias, so this only bounds how
    // often the remote process table is rebuilt.
    const timer = window.setInterval(tick, Math.max(5_000, props.intervalMs || PROCESS_POLL_MS))
    return () => window.clearInterval(timer)
  }, [expanded, props.visible, props.paused, alias, load, props.intervalMs])

  useEffect(() => {
    if (!expanded || !props.visible || props.paused) return
    const onVisible = (): void => {
      if (!document.hidden) void load(false, false)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [expanded, props.visible, props.paused, load])

  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    const source = result?.processes ?? []
    const filtered = needle === ''
      ? source
      : source.filter(row => row.command.toLowerCase().includes(needle)
        || row.user.toLowerCase().includes(needle)
        || String(row.pid).includes(needle))
    return sortRows(filtered, sortKey)
  }, [result, filter, sortKey])

  const kill = async (row: RemoteProcess): Promise<void> => {
    const ok = await confirmDialog({
      title: t('proc.killTitle'),
      text: t('proc.killText')
        .replace('{host}', alias)
        .replace('{pid}', String(row.pid))
        .replace('{command}', row.command.slice(0, 120)),
      danger: true,
      okText: t('proc.kill'),
      cancelText: t('common.cancel'),
    })
    if (!ok) return
    setKilling(row.pid)
    try {
      await api.killProcess(alias, row.pid, 'TERM')
      toast(t('proc.killSent').replace('{pid}', String(row.pid)))
      await load(true, false)
    } catch (caught) {
      toast(caught instanceof RemoteApiError ? caught.message : String(caught), true)
      // TERM may be ignored (or the file may still be flushing): offer KILL as
      // a second, deliberately re-confirmed action instead of escalating
      // silently.
      setForcePid(row.pid)
    } finally {
      if (alive.current) setKilling(undefined)
    }
  }

  const forceKill = async (row: RemoteProcess): Promise<void> => {
    const ok = await confirmDialog({
      title: t('proc.killForceTitle'),
      text: t('proc.killForceText')
        .replace('{host}', alias)
        .replace('{pid}', String(row.pid))
        .replace('{command}', row.command.slice(0, 120)),
      danger: true,
      okText: t('proc.killForce'),
      cancelText: t('common.cancel'),
    })
    if (!ok) return
    setKilling(row.pid)
    try {
      await api.killProcess(alias, row.pid, 'KILL')
      toast(t('proc.killForceSent').replace('{pid}', String(row.pid)))
      setForcePid(undefined)
      await load(true, false)
    } catch (caught) {
      toast(caught instanceof RemoteApiError ? caught.message : String(caught), true)
    } finally {
      if (alive.current) setKilling(undefined)
    }
  }

  const host = props.hosts.find(item => item.alias === alias)
  const toolUnknown = result !== undefined && result.tool === 'unknown'

  return (
    <section className={expanded ? 'rvs-proc expanded' : 'rvs-proc'} aria-label={t('proc.title')}>
      <div className="rvs-proc-head">
        <button
          type="button"
          className="rvs-proc-toggle"
          aria-expanded={expanded}
          onClick={() => { setExpanded(value => !value) }}
          title={expanded ? t('proc.collapse') : t('proc.expand')}
        >
          <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        </button>
        <span className="rvs-proc-title">{t('proc.title')}</span>
        {props.aliases.length > 1 && (
          <select
            className="rvs-select rvs-proc-host"
            value={alias}
            onChange={(event) => { setAlias(event.target.value); setResult(undefined); setError(undefined); setLoading(false) }}
            aria-label={t('proc.host')}
          >
            {props.aliases.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
        )}
        {props.aliases.length === 1 && host !== undefined && (
          <span className="rvs-proc-host-label">{host.alias}</span>
        )}
        {expanded && (
          <>
            <input
              className="rvs-input rvs-proc-filter"
              value={filter}
              onChange={(event) => { setFilter(event.target.value) }}
              placeholder={t('proc.filter')}
              aria-label={t('proc.filter')}
            />
            <select
              className="rvs-select rvs-proc-sort"
              value={sortKey}
              onChange={(event) => { setSortKey(event.target.value as SortKey) }}
              aria-label={t('proc.sort')}
            >
              <option value="cpu">{t('proc.sortCpu')}</option>
              <option value="mem">{t('proc.sortMem')}</option>
              <option value="pid">{t('proc.sortPid')}</option>
            </select>
            <IconButton title={t('proc.refresh')} onClick={() => { void load(true, true) }} disabled={loading || alias === ''}>
              {loading ? <MiniSpinner /> : <IconRefresh size={13} />}
            </IconButton>
          </>
        )}
      </div>
      {!expanded && <div className="rvs-proc-collapsed">{t('proc.collapsedHint')}</div>}
      {expanded && error !== undefined && <div className="rvs-banner warn rvs-proc-banner">{toolUnknown ? t('proc.cannotEnumerate') : error}</div>}
      {expanded && result?.tool === 'none' && <div className="rvs-banner warn rvs-proc-banner">{t('proc.noPs')}</div>}
      {expanded && result?.truncated === true && (
        <div className="rvs-banner info rvs-proc-banner">{t('proc.truncated').replace('{count}', String(result.processes.length))}</div>
      )}
      {expanded && alias === '' && <div className="rvs-empty">{t('proc.noHost')}</div>}
      {expanded && alias !== '' && rows.length === 0 && !loading && error === undefined
        && result !== undefined && result.tool !== 'none' && result.tool !== 'unknown' && (
        <div className="rvs-empty">{t('proc.empty')}</div>
      )}
      {/* No live region on this table: the panel re-polls every few seconds, and a
          live table would make a screen reader re-read the whole table
          on every poll. Rows stay reachable by ordinary navigation. */}
      {expanded && rows.length > 0 && (
        <div className="rvs-proc-table rvs-scroll" role="table" aria-label={t('proc.title')}>
          <div className="rvs-proc-row rvs-proc-row-head" role="row">
            <span role="columnheader">PID</span>
            <span role="columnheader">PPID</span>
            <span role="columnheader">USER</span>
            <span role="columnheader" title={t('proc.cpuHint')}>CPU</span>
            <span role="columnheader">MEM</span>
            <span role="columnheader">{t('proc.elapsed')}</span>
            <span role="columnheader">{t('proc.command')}</span>
            <span aria-hidden="true" />
          </div>
          {rows.map(row => (
            <div className="rvs-proc-row" role="row" key={row.pid}>
              <span role="cell" className="rvs-proc-pid">{row.pid}</span>
              <span role="cell" className="rvs-proc-pid">{row.ppid === 0 ? '—' : row.ppid}</span>
              <span role="cell" className="rvs-proc-user" title={row.user}>{row.user}</span>
              <span role="cell" className="rvs-proc-num">{percent(row.cpuPercent)}</span>
              <span role="cell" className="rvs-proc-num">{percent(row.memPercent)}</span>
              <span role="cell" className="rvs-proc-elapsed">{formatElapsed(row.elapsedSeconds, t)}</span>
              <span role="cell" className="rvs-proc-command" title={row.command}>{row.command}</span>
              <span role="cell">
                <button
                  type="button"
                  className={forcePid === row.pid ? 'rvs-proc-kill danger' : 'rvs-proc-kill'}
                  title={forcePid === row.pid ? t('proc.killForceTitle') : t('proc.killTitle')}
                  aria-label={`${forcePid === row.pid ? t('proc.killForceTitle') : t('proc.killTitle')} PID ${row.pid}`}
                  disabled={killing === row.pid}
                  onClick={() => { void (forcePid === row.pid ? forceKill(row) : kill(row)) }}
                >
                  {killing === row.pid ? <MiniSpinner /> : (forcePid === row.pid ? t('proc.killForce') : t('proc.kill'))}
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
