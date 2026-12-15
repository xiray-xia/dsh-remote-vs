/**
 * The「工作台」rail page: ONE view, THREE blocks stacked top-to-bottom —
 * 「Agent 看板」(the agent network of the current session), 「事件检查」(the
 * cross-agent event stream with its inspector) and 「后台任务」(the background
 * jobs DSH owns).
 *
 * WHY THIS LIVES HERE (and not only in that plugin): every block reads
 * HOST-side DSH facts — the session family, its projections, the cross-agent
 * messages, and the `ctx.jobs` registry. None of it touches the remote host, so
 * a remote session can show exactly the same page; the sibling plugin refuses remote
 * sessions outright at its page root, which is why this plugin carries its own
 * copy instead of forwarding to it.
 *
 * ONE POLL FEEDS ALL THREE. The three blocks are sections of a single page, so
 * a per-block poller would read the same session family two or three times per
 * tick — and the family snapshot is the most expensive call here (subagent
 * catalog + event fold + background cold reads). `useWorkbenchPoll` therefore
 * fetches the family and the job list together, once every 3 s, only while this
 * page is on screen and the browser tab is visible.
 *
 * VISUAL PARITY with the original formation view is deliberate: the panels are
 * the same components (ported, MIT, same author), so `.lc-*` class names match
 * and only the page root prefix differs (`.rvs-fleet-root` here,
 * `.dsb-fleet-root` there). That namespace split is load-bearing — both plugins
 * are usually installed, and one shared prefix would let either stylesheet
 * repaint the other.
 */
import type { Context } from '@deepseek-ai/cordis'
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { TasksFleetResult } from '../../protocol.ts'
import { tOr } from '../i18n.ts'
import { FleetEvents } from './events.tsx'
import { FleetGraph } from './graph.tsx'
import { WorkbenchJobs } from './jobs.tsx'
import { fleetModelOf } from './model.ts'
import { fmtTime } from './format.ts'
import { readFullMessage, useWorkbenchPoll } from './data.ts'
import './workbench.css'

/** Translate function handed to the page. */
type TFn = (key: string) => string

/**
 * The two ported panels are MEMOIZED, and neither takes the clock.
 *
 * The page runs a 1 s clock because the job block counts elapsed time. Without
 * memo the tick re-rendered the graph (40 cards plus every SVG link) and the
 * event stream (up to 200 rows) once a second for nothing — neither panel reads
 * the clock, and on a narrow, always-visible rail that is a permanently visible
 * cost. The clock is therefore passed ONLY to the job block.
 */
const MemoFleetGraph = memo(FleetGraph)
const MemoFleetEvents = memo(FleetEvents)

/** Duration clock tick: running agents keep counting between polls. */
const CLOCK_TICK_MS = 1000

export interface WorkbenchPageProps {
  ctx: Context
  t: TFn
  /** The on-screen session (undefined until the shell mounts one). */
  sessionId: string | undefined
  /** True while this rail page is actually on screen (pauses polling). */
  visible: boolean
}

/**
 * Open one session in the shell.
 *
 * Uses the same public client service the product's own session links use; a
 * host without it leaves the click inert instead of throwing.
 */
function openSession(ctx: Context, id: string): boolean {
  try {
    const workspace = ctx.get('uiWorkspace') as { openSession?: (sessionId: string) => void } | undefined
    if (typeof workspace?.openSession === 'function') {
      workspace.openSession(id)
      return true
    }
  } catch {
    // Soft service: absent is a normal composition.
  }
  return false
}

/**
 * Render the workbench page.
 *
 * @param props - client plugin context, copy table, the on-screen session and
 *   whether the page is visible.
 * @returns the whole page.
 */
export function WorkbenchPage(props: WorkbenchPageProps): ReactNode {
  const { ctx, t, sessionId } = props

  // Browser-tab visibility: `visible` only says the rail page is on screen, so a
  // page left open in a background tab would keep polling forever.
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState !== 'hidden')
  useEffect(() => {
    const onChange = (): void => setPageVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', onChange)
    return () => document.removeEventListener('visibilitychange', onChange)
  }, [])
  const active = props.visible && pageVisible

  // One clock for every elapsed-time cell (cards keep counting between polls).
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(timer)
  }, [active])

  const poll = useWorkbenchPoll(sessionId, active)
  const snapshot: TasksFleetResult | undefined = poll.fleet
  const model = useMemo(() => (snapshot === undefined ? undefined : fleetModelOf(snapshot)), [snapshot])

  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  /** A kill/copy failure reported by the job block (the page shows it). */
  const [jobError, setJobError] = useState<string | undefined>(undefined)

  // A session switch clears every per-session bit, including the page-level
  // ones: a failed kill in the previous conversation must not sit on the new
  // one's page until the next successful kill happens to clear it.
  useEffect(() => {
    setSelectedAgentId(null)
    setSelectedKey(null)
    setJobError(undefined)
  }, [sessionId])

  // A vanished agent must not stay selected across polls.
  useEffect(() => {
    if (selectedAgentId === null || model === undefined) return
    if (!model.agents.has(selectedAgentId)) setSelectedAgentId(null)
  }, [model, selectedAgentId])

  const onOpenSession = useCallback((id: string): void => {
    if (openSession(ctx, id)) return
    // No shell navigation service: the id is still useful (it is what a human
    // pastes into a follow-up prompt), so copy it instead of failing silently.
    void navigator.clipboard?.writeText(id).catch(() => undefined)
  }, [ctx])

  /** Read one excerpted message's full body on demand (see `data.ts`). */
  const readFull = useCallback(
    (key: string) => readFullMessage(sessionId, key),
    [sessionId],
  )

  if (sessionId === undefined) {
    return (
      <div className="rvs-fleet-root">
        <div className="lc-empty">{t('wb.emptyNoSession')}</div>
        <div className="rvs-wb-hint">{t('wb.emptyNoSessionHint')}</div>
      </div>
    )
  }

  const warnings = model?.warnings ?? []
  // The host's `truncated` flag used to be ignored: a >400-message or >200-task
  // family looked complete. Keep the host warnings (now ALL of them, not the
  // first two) and say plainly that rows are missing.
  const truncated = model?.snapshot.truncated === true
  const error = poll.error ?? jobError

  return (
    <div className="rvs-fleet-root">
      <header className="rvs-wb-head">
        <div className="rvs-wb-heading">
          <h2>{t('wb.title')}</h2>
          <p>{t('wb.desc')}</p>
        </div>
        <div className="rvs-wb-head-actions">
          <span className="lc-card-sub">
            {poll.generatedAt === undefined ? '' : `${t('wb.updatedAt')} ${fmtTime(poll.generatedAt)}`}
            {poll.refreshing ? ' · …' : ''}
          </span>
          <button
            type="button"
            className="lc-gran-btn"
            onClick={poll.refresh}
            disabled={poll.refreshing}
          >
            {poll.refreshing ? t('wb.refreshing') : t('wb.refresh')}
          </button>
        </div>
      </header>

      {error !== undefined && (
        <div className="lc-card rvs-wb-error-card">
          <div className="rvs-wb-error" role="status">{error}</div>
        </div>
      )}

      {(truncated || warnings.length > 0) && (
        <div className="rvs-wb-warning" role="status">
          {truncated ? tOr(t, 'flow.truncated', '条目过多，仅显示前一部分。') : null}
          {truncated && warnings.length > 0 ? ' · ' : null}
          {warnings.join(' · ')}
        </div>
      )}

      {/*
        Blocks 1 and 2 are the ported panels THEMSELVES: each already renders its
        own `.lc-card` root and its own card title (「Agent 看板」/「事件检查」),
        so wrapping them in another card produced a card inside a card with the
        heading printed twice. They also own their internal layout, so a plain
        fragment is the correct container.
      */}
      {model === undefined
        ? (
          <>
            <div className="rvs-wb-skel" aria-busy="true" aria-label={t('wb.section.board')} />
            <div className="rvs-wb-skel" aria-busy="true" aria-label={t('wb.section.events')} />
          </>
        )
        : (
          <>
            {/* ---- block 1: Agent 看板 ---- */}
            <MemoFleetGraph
              model={model}
              t={t}
              selectedAgentId={selectedAgentId}
              onSelectAgent={setSelectedAgentId}
              onOpenSession={onOpenSession}
            />
            {/* ---- block 2: 事件检查 ---- */}
            <MemoFleetEvents
              model={model}
              t={t}
              selectedKey={selectedKey}
              onSelectEvent={setSelectedKey}
              selectedAgentId={selectedAgentId}
              onSelectAgent={setSelectedAgentId}
              onOpenSession={onOpenSession}
              readFullMessage={readFull}
            />
          </>
        )}

      {/* ---- block 3: 后台任务 ------------------------------------------ */}
      <WorkbenchJobs
        t={t}
        sessionId={sessionId}
        active={active}
        jobs={poll.jobs?.jobs ?? []}
        truncated={poll.jobs?.truncated === true}
        now={now}
        refresh={poll.refresh}
        onError={setJobError}
      />
    </div>
  )
}
