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
import { type ReactNode } from 'react';
import type { RemoteHostPoolStats, RemoteHostSummary } from '../protocol.ts';
/** Fallback cadence when the panel has no interval of its own. */
export declare const POOL_POLL_MS = 5000;
/**
 * Rounds waiting for a channel on ANY budget of one host.
 *
 * Every budget is a queue the user can be stuck behind, so the badge, the
 * summary and the "a queue sorts first" rank count them together; which budget
 * is full is the per-line detail below the lanes.
 */
export declare function queuedOf(host: RemoteHostPoolStats): number;
/**
 * Channels riding that host's lanes (the header summary's "N connections").
 *
 * The helper counts too: it is its own SSH connection with one channel, and a
 * summary that said "0 connections" while a helper session was up would be the
 * one number on the page that lies. Its lane is absent when the Host cannot
 * report it, and then it contributes nothing.
 */
export declare function channelsOf(host: RemoteHostPoolStats): number;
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
export declare function sortPoolHosts(hosts: readonly RemoteHostPoolStats[], currentAlias?: string): RemoteHostPoolStats[];
export declare function ConnectionsSection(props: {
    t: (key: string) => string;
    hosts: RemoteHostSummary[];
    visible: boolean;
    paused: boolean;
    intervalMs: number;
    /** Alias of the host this workspace is bound to (sorted first). */
    currentAlias?: string;
}): ReactNode;
