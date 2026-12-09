/**
 * SSH connection-pool section shown on the monitor page, right under the
 * process table.
 *
 * The pool is where "why is this slow" has an actual answer: one shared TCP
 * connection per host carries exec/git traffic, terminals and port forwards dial
 * their own, file operations ride a third, long-lived agent shells a fourth,
 * monitoring a fifth, and each lane has a
 * channel budget. When a budget is full the work QUEUES — and that is invisible
 * from the file tree, where a slow listing just looks like a slow remote. So
 * the page prints the lanes, their channel counts, the slot occupancy and
 * the route the shared connection took.
 *
 * Cost rules, the same ones the process section above follows:
 *  - collapsed by default; a collapsed section issues ZERO requests, because a
 *    closed diagnostic panel must not become the plugin's traffic source;
 *  - sampling happens only while the section is EXPANDED, the monitor panel is
 *    the visible view AND the page is in the foreground. There is no second
 *    throttle: the panel's own interval (and its pause control) is the cadence.
 *
 * Degradation: a Host that predates the route answers 404. That is not an error
 * — the section keeps its header and prints ONE muted line saying so, instead of
 * an error banner or an empty pool that would read as "nothing is connected".
 * After it has said that it stops asking: the answer cannot change without an
 * upgrade and a page reload.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  RemoteHostPoolStats,
  RemoteHostSummary,
  RemotePoolLane,
  RemotePoolStatsResult,
} from '../protocol.ts'
import { api, RemoteApiError } from './api.ts'
import { egressTitleLine } from './connection.ts'
import { MiniSpinner } from './vsc/kit.tsx'

/** Fallback cadence when the panel has no interval of its own. */
export const POOL_POLL_MS = 5_000

/**
 * Rounds waiting for a channel on ANY budget of one host.
 *
 * Every budget is a queue the user can be stuck behind, so the badge, the
 * summary and the "a queue sorts first" rank count them together; which budget
 * is full is the per-line detail below the lanes.
 */
export function queuedOf(host: RemoteHostPoolStats): number {
  return host.slots.queued
    + (host.sftpSlots?.queued ?? 0)
    + (host.netSlots?.queued ?? 0)
    + (host.gitSlots?.queued ?? 0)
    + (host.monitorSlots?.queued ?? 0)
    + (host.procSlots?.queued ?? 0)
}

/**
 * Channels riding that host's lanes (the header summary's "N connections").
 *
 * The helper counts too: it is its own SSH connection with one channel, and a
 * summary that said "0 connections" while a helper session was up would be the
 * one number on the page that lies. Its lane is absent when the Host cannot
 * report it, and then it contributes nothing.
 */
export function channelsOf(host: RemoteHostPoolStats): number {
  const lanes = host.connections
  return lanes.shared.channels + lanes.pty.channels + lanes.forward.channels + lanes.sftp.channels
    + (lanes.monitor?.channels ?? 0)
    + (lanes.proc?.channels ?? 0)
    + (lanes.helper?.channels ?? 0)
}

/**
 * Host order: the CURRENT host first, then a queue, then alias.
 *
 * The current host is the one the workspace is bound to, so its numbers are the
 * answer to "why is what I am doing slow" — it belongs at the top even when it
 * has nothing queued. Everything below keeps the rules this list was built on:
 * a queued host outranks an idle one, and the rest is alias order.
 *
 * The host with work waiting behind a full budget is the one the user is
 * looking for, so "has a queue" is the only promotion. The rank is a BOOLEAN on
 * purpose: ranking by the queue DEPTH made rows swap places between polls (a
 * host draining from 3 queued to 1 slid under a host at 2 — the same two hosts,
 * a different order, nothing the user could have come to read). Everything else
 * keeps a fixed order; the number itself is on the row's badge and in the
 * summary. Aliases compare by code unit, not `localeCompare`: the order must
 * not depend on the browser's locale.
 */
export function sortPoolHosts(
  hosts: readonly RemoteHostPoolStats[],
  currentAlias = '',
): RemoteHostPoolStats[] {
  return [...hosts].sort((left, right) => {
    // `currentAlias` is '' when no workspace is bound: nothing matches, so no
    // host is promoted by identity (an alias is never the empty string).
    const current = Number(right.alias === currentAlias) - Number(left.alias === currentAlias)
    if (current !== 0) return current
    const rank = Number(queuedOf(right) > 0) - Number(queuedOf(left) > 0)
    if (rank !== 0) return rank
    return left.alias < right.alias ? -1 : left.alias > right.alias ? 1 : 0
  })
}

/**
 * One connection kind: its name, dialled-or-not, and how many channels ride it.
 * `egress` is passed for the shared lane only — it is the route that connection
 * took, already worded by `connection.ts` — `fallback` for the file-transfer
 * lane, which says the files are riding the shared connection instead of their
 * own, and `inFlight` for the helper lane, whose `held` counts RPC calls inside
 * the connection rather than a queue (so it is a clause, not a budget line).
 */
function PoolLane(props: {
  t: (key: string) => string
  label: string
  lane: RemotePoolLane
  egress?: string | undefined
  fallback?: string | undefined
  inFlight?: string | undefined
}): ReactNode {
  const t = props.t
  return (
    <div className="rvs-pool-lane">
      <span className="rvs-pool-lane-name">{props.label}</span>
      <span className={props.lane.open ? 'rvs-pool-lane-state open' : 'rvs-pool-lane-state'}>
        {props.lane.open ? t('pool.laneOpen') : t('pool.laneClosed')}
        {' · '}
        {t('pool.channels').replace('{channels}', String(props.lane.channels))}
        {props.inFlight !== undefined && (<>{' · '}{props.inFlight}</>)}
      </span>
      {props.egress !== undefined && (
        <span className="rvs-pool-egress" title={props.egress}>{props.egress}</span>
      )}
      {props.fallback !== undefined && (
        <span className="rvs-pool-fallback" title={props.fallback}>{props.fallback}</span>
      )}
    </div>
  )
}

/** One host's pool: the lanes, then its channel budget(s). */
function PoolHost(props: { t: (key: string) => string; host: RemoteHostPoolStats }): ReactNode {
  const t = props.t
  const host = props.host
  const queued = queuedOf(host)
  // The live route of the held shared connection, worded once by `connection.ts`
  // (an absent egress means the shared connection is not dialled — say nothing
  // rather than guess a route).
  const egress = host.egress === undefined ? undefined : egressTitleLine({ egress: host.egress }, t)
  // A host that refused its own SFTP connection still serves files, over the
  // shared connection. Without this line the "file transfer: closed, 0 channels"
  // row would read as "files are down", which is the opposite of the truth.
  const fallback = host.sftpFallback === true ? t('pool.sftpFallback') : undefined
  // The same sentence for the monitor lane: a refused extra connection means the
  // samples ride the shared one, which is exactly when a 5 s poll can arrive late.
  const monitorFallback = host.monitorFallback === true ? t('pool.monitorFallback') : undefined
  // Same sentence for the agent-subprocess lane: the shells work, they just hold
  // shared exec slots again (the pre-lane behaviour).
  const procFallback = host.procFallback === true ? t('pool.procFallback') : undefined
  /**
   * The SSH helper (the p2 transport: the file/Git fast path).
   *
   * It dials from `p2/worlds.ts`, not from the pool, so the key is OPTIONAL — a
   * Host that cannot report it omits it rather than claiming "closed" — and its
   * `held` counts RPC calls IN FLIGHT, not work waiting for a channel. That
   * difference is load-bearing in two places:
   *  - it is a clause on the row (`3 calls in flight`), never a budget line: the
   *    helper has no channel limit to compare `active/limit` against;
   *  - it is NOT part of `queuedOf`, so a busy helper never paints a queue badge,
   *    never promotes its host in the ordering and never inflates the summary's
   *    queue count. A saturated helper is busy, not blocked.
   */
  const helper = host.connections.helper
  const helperInFlight = helper === undefined || helper.held <= 0
    ? undefined
    : t('pool.helperInFlight').replace('{count}', String(helper.held))
  return (
    <div className="rvs-pool-host" role="group" aria-label={host.alias}>
      <div className="rvs-pool-host-head">
        <span className="rvs-pool-host-alias" title={host.alias}>{host.alias}</span>
        {queued > 0 && (
          <span className="rvs-pool-queue">{t('pool.queued').replace('{queued}', String(queued))}</span>
        )}
      </div>
      <PoolLane t={t} label={t('pool.shared')} lane={host.connections.shared} egress={egress} />
      <PoolLane t={t} label={t('pool.pty')} lane={host.connections.pty} />
      <PoolLane t={t} label={t('pool.forward')} lane={host.connections.forward} />
      <PoolLane t={t} label={t('pool.sftp')} lane={host.connections.sftp} fallback={fallback} />
      {/* The monitor lane sits with the pool lanes (the pool owns it): its own
          connection when the host accepts one, the shared one otherwise. Only
          rendered when the Host reports it, so an older Host keeps the old table. */}
      {host.connections.monitor !== undefined && (
        <PoolLane
          t={t}
          label={t('pool.monitor')}
          lane={host.connections.monitor}
          fallback={monitorFallback}
        />
      )}
      {/* Long-lived agent channels (one per bash process / streaming download).
          Optional for an older Host, like the monitor lane above. */}
      {host.connections.proc !== undefined && (
        <PoolLane
          t={t}
          label={t('pool.proc')}
          lane={host.connections.proc}
          fallback={procFallback}
        />
      )}
      {/* Last, and after the pool lanes on purpose: the pool owns those,
          the p2 layer owns this one, and an absent key means "no helper to
          report" rather than "closed". */}
      {helper !== undefined && (
        <PoolLane t={t} label={t('pool.helper')} lane={helper} inFlight={helperInFlight} />
      )}
      <div className="rvs-pool-slots">
        {t('pool.slots')
          .replace('{active}', String(host.slots.active))
          .replace('{limit}', String(host.slots.limit))
          .replace('{queued}', String(host.slots.queued))}
      </div>
      {host.sftpSlots !== undefined && (
        <div className="rvs-pool-slots">
          {t('pool.sftpSlots')
            .replace('{active}', String(host.sftpSlots.active))
            .replace('{limit}', String(host.sftpSlots.limit))
            .replace('{queued}', String(host.sftpSlots.queued))}
        </div>
      )}
      {/* Network verbs (git fetch/pull/push) hold a channel for the whole network
          timeout, so they have their own small budget; the line only appears while
          one is running, which is also when the shared budget is NOT the thing
          holding them up. */}
      {host.netSlots !== undefined && (
        <div className="rvs-pool-slots">
          {t('pool.netSlots')
            .replace('{active}', String(host.netSlots.active))
            .replace('{limit}', String(host.netSlots.limit))
            .replace('{queued}', String(host.netSlots.queued))}
        </div>
      )}
      {/* Git commands (the `git status`/`diff`/`log` reads, the ledger's own
          scans, and the SCM panel's local writes) take seconds on a big tree, so
          they have a budget of their own rather than eating the exec slots the
          monitor and agent tools need. Printed only while one is running or
          waiting, like the two budgets above. */}
      {host.gitSlots !== undefined && (
        <div className="rvs-pool-slots">
          {t('pool.gitSlots')
            .replace('{active}', String(host.gitSlots.active))
            .replace('{limit}', String(host.gitSlots.limit))
            .replace('{queued}', String(host.gitSlots.queued))}
        </div>
      )}
      {/* The monitor connection's own budget (two slots): printed while a sample
          is in flight, so "the monitor is sampling" is a number on the page
          rather than an assumption. A sample that fell back spends the SHARED
          budget instead, so this line is absent then by design. */}
      {host.monitorSlots !== undefined && (
        <div className="rvs-pool-slots">
          {t('pool.monitorSlots')
            .replace('{active}', String(host.monitorSlots.active))
            .replace('{limit}', String(host.monitorSlots.limit))
            .replace('{queued}', String(host.monitorSlots.queued))}
        </div>
      )}
      {host.procSlots !== undefined && (
        <div className="rvs-pool-slots">
          {t('pool.procSlots')
            .replace('{active}', String(host.procSlots.active))
            .replace('{limit}', String(host.procSlots.limit))
            .replace('{queued}', String(host.procSlots.queued))}
        </div>
      )}
    </div>
  )
}

export function ConnectionsSection(props: {
  t: (key: string) => string
  hosts: RemoteHostSummary[]
  visible: boolean
  paused: boolean
  intervalMs: number
  /** Alias of the host this workspace is bound to (sorted first). */
  currentAlias?: string
}): ReactNode {
  const t = props.t
  const [expanded, setExpanded] = useState(false)
  const [result, setResult] = useState<RemotePoolStatsResult | undefined>(undefined)
  /** The Host answered 404: the route does not exist in this version. */
  const [unsupported, setUnsupported] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  /** One request at a time: an interval tick cannot open a second channel. */
  const inFlight = useRef(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const load = useCallback(async (): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    try {
      const next = await api.getPoolStats()
      if (!alive.current) return
      // `undefined` is the Host saying "I do not know this route" (404). Keep
      // the header, say it once, and stop sampling (see the module docstring).
      if (next === undefined) {
        setUnsupported(true)
        return
      }
      setResult(next)
      setError(undefined)
    } catch (caught) {
      if (!alive.current) return
      setError(caught instanceof RemoteApiError ? caught.message : String(caught))
    } finally {
      inFlight.current = false
    }
  }, [])

  // The ONLY sampling sites: the immediate first sample plus the interval. Same
  // guards as the process section above — expanded, panel visible, page not
  // paused — and the tick itself re-checks `document.hidden`, so a background
  // tab stops asking immediately instead of after the next interval.
  useEffect(() => {
    if (!expanded || !props.visible || props.paused || unsupported) return
    const tick = (): void => {
      if (document.hidden) return
      void load()
    }
    tick()
    const timer = window.setInterval(tick, Math.max(2_000, props.intervalMs || POOL_POLL_MS))
    return () => window.clearInterval(timer)
  }, [expanded, props.visible, props.paused, unsupported, load, props.intervalMs])

  useEffect(() => {
    if (!expanded || !props.visible || props.paused || unsupported) return
    const onVisible = (): void => {
      if (!document.hidden) void load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [expanded, props.visible, props.paused, unsupported, load])

  const currentAlias = props.currentAlias ?? ''
  const hosts = useMemo(
    () => sortPoolHosts(result?.hosts ?? [], currentAlias),
    [result, currentAlias],
  )
  const summary = useMemo(() => {
    if (result === undefined) return undefined
    return {
      hosts: hosts.length,
      connections: hosts.reduce((total, host) => total + channelsOf(host), 0),
      queued: hosts.reduce((total, host) => total + queuedOf(host), 0),
    }
  }, [result, hosts])

  // Nothing to diagnose before the first host exists; the panel's own "no hosts"
  // banner already explains the empty page.
  if (props.hosts.length === 0) return null

  const loading = expanded && !unsupported && error === undefined && result === undefined

  return (
    <section className={expanded ? 'rvs-pool expanded' : 'rvs-pool'} aria-label={t('pool.title')}>
      <div className="rvs-pool-head">
        <button
          type="button"
          className="rvs-pool-toggle"
          aria-expanded={expanded}
          onClick={() => { setExpanded(value => !value) }}
          title={expanded ? t('pool.collapse') : t('pool.expand')}
        >
          <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        </button>
        <span className="rvs-pool-title">{t('pool.title')}</span>
        {summary !== undefined && (
          // `aria-live` lives HERE, not on the list: the numbers above are one
          // short sentence whose change is worth announcing (a queue appeared,
          // a channel was freed), while the table below re-renders every 5 s —
          // a live region around it makes a screen reader re-read every lane on
          // each poll.
          <span className="rvs-pool-summary" aria-live="polite">
            {t('pool.summary')
              .replace('{hosts}', String(summary.hosts))
              .replace('{connections}', String(summary.connections))
              .replace('{queued}', String(summary.queued))}
          </span>
        )}
      </div>
      {!expanded && <div className="rvs-pool-collapsed">{t('pool.collapsedHint')}</div>}
      {expanded && unsupported && <div className="rvs-pool-note">{t('pool.unsupported')}</div>}
      {expanded && !unsupported && error !== undefined && <div className="rvs-pool-note error">{error}</div>}
      {loading && (
        <div className="rvs-pool-note">
          <MiniSpinner /> {t('pool.loading')}
        </div>
      )}
      {expanded && !unsupported && result !== undefined && hosts.length === 0 && (
        <div className="rvs-pool-note">{t('pool.empty')}</div>
      )}
      {expanded && hosts.length > 0 && (
        <div className="rvs-pool-list rvs-scroll">
          {hosts.map(host => <PoolHost key={host.alias} t={t} host={host} />)}
        </div>
      )}
    </section>
  )
}
