/**
 * Pure model for the host monitor panel.
 *
 * Kept free of React and DOM so the node gate can drive it: history windows,
 * sparkline geometry, number formatting and the health tone all live here.
 * The panel only renders what these functions return.
 *
 * Honesty rules carried by this module:
 * - a null measurement is never formatted as a number (the panel shows "—");
 * - a flat series still draws a line (a flat 30 °C history is a real answer,
 *   not "no data");
 * - history windows are bounded (`HISTORY_POINTS`), so a panel left open for
 *   hours cannot grow the page's memory.
 */
import type { RemoteHostMetrics } from '../protocol.ts';
/**
 * How many samples one sparkline keeps.
 *
 * 150 so the shortest supported cadence (2 s) still shows 5 minutes of history
 * (at 5 s it is 12.5 minutes, at 30 s an hour and a quarter). The panels are
 * drawn from arrays, so this costs a few hundred numbers per host — not a DOM
 * node — and the y-domain is computed per render anyway.
 */
export declare const HISTORY_POINTS = 150;
/** One host's rolling history, oldest first. */
export interface MetricHistory {
    cpu: number[];
    mem: number[];
    netRx: number[];
    netTx: number[];
    temp: number[];
}
/** A fresh, empty window (a new array each call: the panel owns its history). */
export declare function emptyHistory(): MetricHistory;
/**
 * The snapshot the panel shows when a request failed before the Host answered.
 *
 * Every value is null on purpose: an HTTP failure is not "0% CPU", and the
 * reason line says what actually happened.
 */
export declare function placeholderMetrics(alias: string, state: 'unknown' | 'error', reason: string, sampledAt?: number): RemoteHostMetrics;
/** Append one sample, dropping the oldest past `HISTORY_POINTS` (identity when unchanged). */
export declare function pushPoint(points: number[], value: number | null): number[];
/** One metrics answer → the next history (same object when nothing changed). */
export declare function appendMetrics(history: MetricHistory, metrics: RemoteHostMetrics): MetricHistory;
/** One shared y-domain for two series (so RX and TX are comparable). */
export interface SparkDomain {
    min: number;
    max: number;
}
/**
 * The y-domain covering BOTH series.
 *
 * Two series drawn on independent auto-scales look identical even when one is
 * 100× the other (the RX/TX bug this exists to prevent). Null when neither
 * series has a finite value.
 */
export declare function combineDomain(first: readonly number[], second?: readonly number[]): SparkDomain | undefined;
/**
 * SVG path for a sparkline inside a `width × height` viewBox.
 *
 * The y axis is auto-scaled to the window's own min/max unless `domain` is
 * supplied; a flat window draws a line through the middle instead of dividing
 * by zero. A one-point window draws a dot-sized path on the right edge (the
 * line grows as samples arrive). Returns '' only when there is no finite value
 * at all.
 */
export declare function sparklinePath(values: readonly number[], width: number, height: number, domain?: SparkDomain): string;
/** `1536` → `1.5 KB`; `0` stays `0 B` (bytes are integers, not fractions). */
export declare function formatBytes(bytes: number): string;
/**
 * `used / total` in ONE unit, for a tile's sub line.
 *
 * `formatBytes` on each side doubles the unit ("5.1 GB / 16 GB"), which is
 * longer than the narrow tile can show and gets ellipsised exactly where the
 * capacity matters. This picks the total's unit for both numbers.
 */
export declare function formatCapacity(usedBytes: number, totalBytes: number): string;
/** `42.4` → `42%`. Percentages are whole numbers in this panel. */
export declare function formatPercent(value: number): string;
/** `1536` B/s → `1.5 KB/s`. */
export declare function formatRate(bytesPerSecond: number): string;
/** `3600 * 26 + 120` → `1d 2h`; short so it fits a narrow tile. */
export declare function formatUptime(seconds: number): string;
/** `42.1` → `42.1 °C`. */
export declare function formatTemperature(celsius: number): string;
/**
 * `24 / 3` → `TCP 24 · UDP 3`; a side the host did not answer keeps the panel's
 * unknown word instead of a zero (a socket count is not "0" when it is unknown).
 */
export declare function formatSockets(tcp: number | null, udp: number | null, unknown: string): string;
/**
 * Swap as the card prints it: a host WITHOUT swap says so, never "0 %".
 *
 * The order of the checks is the whole function: a zero total means "no swap"
 * (a fact), while a null total means "could not read /proc/meminfo" (unknown).
 * Testing the percentage first would send a swap-less host down the unknown
 * branch, because a 0-total has no percentage at all (`usedPercent` refuses it).
 */
export declare function formatSwap(totalBytes: number | null, percent: number | null, unknown: string, noSwap: string): string;
/** What the all-host list knows about one alias right now. */
export type MonitorRowState = 'ok' | 'unknown' | 'error' | 'pending';
/**
 * All-host row order: the rows that need attention come first.
 *
 * Rank is `error` < `unknown` < everything else (`ok` and `pending` share a rank
 * on purpose: a row must not jump to the bottom merely because it is still
 * loading, and it must not jump when its first sample lands). Within a rank the
 * INPUT order is kept — the host list arrives in the user's configured order, and
 * quietly re-alphabetising it is a change nobody asked for — and never a live
 * percentage: rows that reorder every 5 s because two hosts swapped 11 % and 12 %
 * are rows the eye cannot follow (the same lesson the connection section's queue
 * rank learned). The one signal worth a promotion is "this host is not healthy".
 */
export declare function sortMonitorAliases(aliases: readonly string[], stateOf: (alias: string) => MonitorRowState): string[];
/**
 * The next "last healthy" map for one sample.
 *
 * Only a HEALTHY sample moves the timestamp: writing it on every sample would
 * turn the panel's "last healthy 3h ago" into "last sampled just now", which is
 * the exact story a failing host must not be able to tell. Identity is preserved
 * when nothing changes so a poll does not churn React state.
 */
export declare function recordLastOk(previous: Readonly<Record<string, number>>, alias: string, state: MonitorRowState, sampledAt: number): Record<string, number>;
/**
 * The last healthy time a ROW may show: nothing for a healthy row (the sample age
 * already answers it) and nothing when no healthy sample was ever seen.
 */
export declare function lastOkFor(lastOk: Readonly<Record<string, number>>, alias: string, state: MonitorRowState): number | undefined;
/**
 * Drop timestamps for aliases that are no longer configured.
 *
 * Without this a deleted host re-created under the same alias inherits the old
 * machine's "last healthy" time until its first successful sample.
 */
export declare function pruneLastOk(previous: Readonly<Record<string, number>>, aliases: readonly string[]): Record<string, number>;
/** Age of a sample, short form for "updated … ago" (`12s`, `3m`, `2h`). */
export declare function formatAgeShort(ms: number): string;
export type MetricTone = 'ok' | 'warn' | 'hot';
/** Bar tone: quiet below 75%, amber 75–89%, red from 90%. */
export declare function metricTone(percent: number | null): MetricTone;
