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
import type { RemoteHostMetrics } from '../protocol.ts'

/**
 * How many samples one sparkline keeps.
 *
 * 150 so the shortest supported cadence (2 s) still shows 5 minutes of history
 * (at 5 s it is 12.5 minutes, at 30 s an hour and a quarter). The panels are
 * drawn from arrays, so this costs a few hundred numbers per host — not a DOM
 * node — and the y-domain is computed per render anyway.
 */
export const HISTORY_POINTS = 150

/** One host's rolling history, oldest first. */
export interface MetricHistory {
  cpu: number[]
  mem: number[]
  netRx: number[]
  netTx: number[]
  temp: number[]
}

/** A fresh, empty window (a new array each call: the panel owns its history). */
export function emptyHistory(): MetricHistory {
  return { cpu: [], mem: [], netRx: [], netTx: [], temp: [] }
}

/**
 * The snapshot the panel shows when a request failed before the Host answered.
 *
 * Every value is null on purpose: an HTTP failure is not "0% CPU", and the
 * reason line says what actually happened.
 */
export function placeholderMetrics(
  alias: string,
  state: 'unknown' | 'error',
  reason: string,
  sampledAt = Date.now(),
): RemoteHostMetrics {
  return {
    alias,
    state,
    reason,
    sampledAt,
    kernel: null,
    cpuCores: null,
    cpuModel: null,
    ip: null,
    distro: null,
    hostname: null,
    uptimeSeconds: null,
    load1: null,
    load5: null,
    load15: null,
    cpuPercent: null,
    memUsedBytes: null,
    memTotalBytes: null,
    memPercent: null,
    swapUsedBytes: null,
    swapTotalBytes: null,
    swapPercent: null,
    diskUsedBytes: null,
    diskTotalBytes: null,
    diskPercent: null,
    temperatureC: null,
    netRxBps: null,
    netTxBps: null,
    netRxBytes: null,
    netTxBytes: null,
    procCount: null,
    threadCount: null,
    tcpCount: null,
    udpCount: null,
  }
}

/** Append one sample, dropping the oldest past `HISTORY_POINTS` (identity when unchanged). */
export function pushPoint(points: number[], value: number | null): number[] {
  if (value === null || !Number.isFinite(value)) return points
  const next = [...points, value]
  if (next.length > HISTORY_POINTS) next.splice(0, next.length - HISTORY_POINTS)
  return next
}

/** One metrics answer → the next history (same object when nothing changed). */
export function appendMetrics(history: MetricHistory, metrics: RemoteHostMetrics): MetricHistory {
  const cpu = pushPoint(history.cpu, metrics.cpuPercent)
  const mem = pushPoint(history.mem, metrics.memPercent)
  const netRx = pushPoint(history.netRx, metrics.netRxBps)
  const netTx = pushPoint(history.netTx, metrics.netTxBps)
  const temp = pushPoint(history.temp, metrics.temperatureC)
  if (cpu === history.cpu && mem === history.mem && netRx === history.netRx
    && netTx === history.netTx && temp === history.temp) return history
  return { cpu, mem, netRx, netTx, temp }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** One shared y-domain for two series (so RX and TX are comparable). */
export interface SparkDomain {
  min: number
  max: number
}

/**
 * The y-domain covering BOTH series.
 *
 * Two series drawn on independent auto-scales look identical even when one is
 * 100× the other (the RX/TX bug this exists to prevent). Null when neither
 * series has a finite value.
 */
export function combineDomain(first: readonly number[], second: readonly number[] = []): SparkDomain | undefined {
  const all = [...first, ...second].filter(value => Number.isFinite(value))
  if (all.length === 0) return undefined
  let min = Math.min(...all)
  let max = Math.max(...all)
  if (min === max) {
    min -= 1
    max += 1
  }
  return { min, max }
}

/**
 * SVG path for a sparkline inside a `width × height` viewBox.
 *
 * The y axis is auto-scaled to the window's own min/max unless `domain` is
 * supplied; a flat window draws a line through the middle instead of dividing
 * by zero. A one-point window draws a dot-sized path on the right edge (the
 * line grows as samples arrive). Returns '' only when there is no finite value
 * at all.
 */
export function sparklinePath(
  values: readonly number[],
  width: number,
  height: number,
  domain?: SparkDomain,
): string {
  const points = values.filter(value => Number.isFinite(value))
  if (points.length === 0 || width <= 0 || height <= 0) return ''
  let min = domain === undefined ? Math.min(...points) : domain.min
  let max = domain === undefined ? Math.max(...points) : domain.max
  if (max === min) {
    // A flat series is a real answer: centre it instead of collapsing to a
    // division by zero (which used to render a blank chart).
    min -= 1
    max += 1
  }
  const step = points.length === 1 ? 0 : width / (points.length - 1)
  const coordinates = points.map((value, index) => {
    const x = points.length === 1 ? width : index * step
    const ratio = 1 - (value - min) / (max - min)
    const y = Math.max(0, Math.min(height, ratio * height))
    return `${round2(x)},${round2(y)}`
  })
  return `M${coordinates.join('L')}`
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** `1536` → `1.5 KB`; `0` stays `0 B` (bytes are integers, not fractions). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  if (unit === 0) return `${Math.round(value)} ${BYTE_UNITS[unit]}`
  return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10} ${BYTE_UNITS[unit]}`
}

/** Trim a scaled capacity to one decimal below 100 (the sub line must stay short). */
function scaledCapacity(bytes: number): { value: number; unit: string } {
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  // The loop keeps `unit` inside the table; `?? ''` only satisfies the checker.
  return { value, unit: BYTE_UNITS[unit] ?? '' }
}

/**
 * `used / total` in ONE unit, for a tile's sub line.
 *
 * `formatBytes` on each side doubles the unit ("5.1 GB / 16 GB"), which is
 * longer than the narrow tile can show and gets ellipsised exactly where the
 * capacity matters. This picks the total's unit for both numbers.
 */
export function formatCapacity(usedBytes: number, totalBytes: number): string {
  if (!Number.isFinite(usedBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0) return ''
  const total = scaledCapacity(totalBytes)
  const unitIndex = BYTE_UNITS.indexOf(total.unit as (typeof BYTE_UNITS)[number])
  const factor = 1024 ** unitIndex
  const usedValue = usedBytes / factor
  const trim = (value: number): string =>
    value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10)
  return `${trim(usedValue)} / ${trim(total.value)} ${total.unit}`
}

/** `42.4` → `42%`. Percentages are whole numbers in this panel. */
export function formatPercent(value: number): string {
  return `${Math.round(value)}%`
}

/** `1536` B/s → `1.5 KB/s`. */
export function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`
}

/** `3600 * 26 + 120` → `1d 2h`; short so it fits a narrow tile. */
export function formatUptime(seconds: number): string {
  const total = Math.floor(seconds)
  if (!Number.isFinite(total) || total <= 0) return '—'
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

/** `42.1` → `42.1 °C`. */
export function formatTemperature(celsius: number): string {
  return `${Math.round(celsius * 10) / 10} °C`
}

/**
 * `24 / 3` → `TCP 24 · UDP 3`; a side the host did not answer keeps the panel's
 * unknown word instead of a zero (a socket count is not "0" when it is unknown).
 */
export function formatSockets(tcp: number | null, udp: number | null, unknown: string): string {
  const left = tcp === null ? unknown : String(tcp)
  const right = udp === null ? unknown : String(udp)
  return `TCP ${left} · UDP ${right}`
}

/**
 * Swap as the card prints it: a host WITHOUT swap says so, never "0 %".
 *
 * The order of the checks is the whole function: a zero total means "no swap"
 * (a fact), while a null total means "could not read /proc/meminfo" (unknown).
 * Testing the percentage first would send a swap-less host down the unknown
 * branch, because a 0-total has no percentage at all (`usedPercent` refuses it).
 */
export function formatSwap(
  totalBytes: number | null,
  percent: number | null,
  unknown: string,
  noSwap: string,
): string {
  if (totalBytes === 0) return noSwap
  if (totalBytes === null || percent === null) return unknown
  return formatPercent(percent)
}

/** What the all-host list knows about one alias right now. */
export type MonitorRowState = 'ok' | 'unknown' | 'error' | 'pending'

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
export function sortMonitorAliases(
  aliases: readonly string[],
  stateOf: (alias: string) => MonitorRowState,
): string[] {
  const rank = (state: MonitorRowState): number => (state === 'error' ? 0 : state === 'unknown' ? 1 : 2)
  return aliases
    .map((alias, index) => ({ alias, index }))
    .sort((left, right) => rank(stateOf(left.alias)) - rank(stateOf(right.alias)) || left.index - right.index)
    .map(entry => entry.alias)
}

/**
 * The next "last healthy" map for one sample.
 *
 * Only a HEALTHY sample moves the timestamp: writing it on every sample would
 * turn the panel's "last healthy 3h ago" into "last sampled just now", which is
 * the exact story a failing host must not be able to tell. Identity is preserved
 * when nothing changes so a poll does not churn React state.
 */
export function recordLastOk(
  previous: Readonly<Record<string, number>>,
  alias: string,
  state: MonitorRowState,
  sampledAt: number,
): Record<string, number> {
  if (state !== 'ok') return previous as Record<string, number>
  if (previous[alias] === sampledAt) return previous as Record<string, number>
  return { ...previous, [alias]: sampledAt }
}

/**
 * The last healthy time a ROW may show: nothing for a healthy row (the sample age
 * already answers it) and nothing when no healthy sample was ever seen.
 */
export function lastOkFor(
  lastOk: Readonly<Record<string, number>>,
  alias: string,
  state: MonitorRowState,
): number | undefined {
  if (state === 'ok') return undefined
  return lastOk[alias]
}

/**
 * Drop timestamps for aliases that are no longer configured.
 *
 * Without this a deleted host re-created under the same alias inherits the old
 * machine's "last healthy" time until its first successful sample.
 */
export function pruneLastOk(
  previous: Readonly<Record<string, number>>,
  aliases: readonly string[],
): Record<string, number> {
  const keep = new Set(aliases)
  const keys = Object.keys(previous)
  if (keys.every(key => keep.has(key))) return previous as Record<string, number>
  const next: Record<string, number> = {}
  for (const key of keys) {
    const value = previous[key]
    if (keep.has(key) && value !== undefined) next[key] = value
  }
  return next
}

/** Age of a sample, short form for "updated … ago" (`12s`, `3m`, `2h`). */
export function formatAgeShort(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  return `${Math.floor(seconds / 3600)}h`
}

export type MetricTone = 'ok' | 'warn' | 'hot'

/** Bar tone: quiet below 75%, amber 75–89%, red from 90%. */
export function metricTone(percent: number | null): MetricTone {
  if (percent === null || !Number.isFinite(percent) || percent < 75) return 'ok'
  if (percent < 90) return 'warn'
  return 'hot'
}
