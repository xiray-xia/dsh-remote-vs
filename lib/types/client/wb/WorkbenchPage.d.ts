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
import type { Context } from '@deepseek-ai/cordis';
import { type ReactNode } from 'react';
import './workbench.css';
/** Translate function handed to the page. */
type TFn = (key: string) => string;
export interface WorkbenchPageProps {
    ctx: Context;
    t: TFn;
    /** The on-screen session (undefined until the shell mounts one). */
    sessionId: string | undefined;
    /** True while this rail page is actually on screen (pauses polling). */
    visible: boolean;
}
/**
 * Render the workbench page.
 *
 * @param props - client plugin context, copy table, the on-screen session and
 *   whether the page is visible.
 * @returns the whole page.
 */
export declare function WorkbenchPage(props: WorkbenchPageProps): ReactNode;
export {};
