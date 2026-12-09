/**
 * Formatting helpers of the fleet view (numbers, clocks, durations, avatars).
 *
 * Ported from this author's MIT formation view so the panels keep the exact
 * same figures: `1.0B` tokens, `11h47m` durations, `HH:MM:SS` clocks, and the
 * two-line CJK avatar labels.
 */
import { detectLang, type Lang } from '../i18n.ts'
import type { CommsRole, FleetDelegationRow, SettledVariant } from './types.ts'

/** Compact number (`1.0B`, `20.2M`, `1.2k`, `847`); `—` for nothing. */
export function fmt(n: number | null | undefined): string {
  if (n === undefined || n === null || Number.isNaN(n)) return '—'
  const sign = n < 0 ? '-' : ''
  const a = Math.abs(n)
  if (a >= 1e9) return sign + (a / 1e9).toFixed(1) + 'B'
  if (a >= 1e6) return sign + (a / 1e6).toFixed(1) + 'M'
  if (a >= 1000) return sign + (a / 1000).toFixed(1) + 'k'
  return sign + String(Math.round(a))
}

/** Byte size (`1.2 MB`). */
export function fmtBytes(n: number | null | undefined): string {
  if (n === undefined || n === null || Number.isNaN(n) || n < 0) return '—'
  if (n >= 1e6) return (n / 1e6).toFixed(1) + ' MB'
  if (n >= 1000) return (n / 1000).toFixed(1) + ' kB'
  return String(Math.round(n)) + ' B'
}

/** Two-decimal percentage string of `part / total`. */
export function cacheHitPercent(reads: number, billed: number): string | null {
  if (!(billed > 0)) return null
  const scaled = Math.trunc((reads / billed) * 100 * 100 + 1e-9)
  return `${Math.floor(scaled / 100)}.${String(scaled % 100).padStart(2, '0')}`
}

/**
 * Clock formatters follow the UI language (audit NIT-8): zh renders the
 * `zh-CN` shape, en keeps the `en-GB` 24-hour shape it always had. Cached
 * per language — `Intl.DateTimeFormat` construction is not free and these
 * run per row. `hourCycle: 'h23'` pins 00–23 in both locales (plain
 * `hour12: false` may still take the locale's AM/PM-flavoured cycle).
 */
let clockCache: { lang: Lang; time: Intl.DateTimeFormat; dateTime: Intl.DateTimeFormat } | undefined

function clockFormats(): { time: Intl.DateTimeFormat; dateTime: Intl.DateTimeFormat } {
  const lang = detectLang()
  if (clockCache === undefined || clockCache.lang !== lang) {
    const locale = lang === 'zh' ? 'zh-CN' : 'en-GB'
    clockCache = {
      lang,
      time: new Intl.DateTimeFormat(locale, { hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      dateTime: new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hourCycle: 'h23',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    }
  }
  return clockCache
}

/** `HH:MM:SS` clock of an epoch-ms timestamp. */
export function fmtTime(t: number): string {
  const d = new Date(t)
  if (Number.isNaN(d.getTime())) return '—'
  return clockFormats().time.format(d)
}

/** Locale-shaped date-time clock of an epoch-ms timestamp. */
export function fmtDateTime(t: number): string {
  const d = new Date(t)
  if (Number.isNaN(d.getTime())) return '—'
  return clockFormats().dateTime.format(d)
}

/** One-decimal share string (`12.3%`). */
export function fmtShare(part: number, total: number): string {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return '—'
  if (part <= 0) return '0.0%'
  const pct = Math.min(1, part / total) * 100
  if (pct < 0.1) return '<0.1%'
  return `${pct.toFixed(1)}%`
}

/** Elapsed time: `847ms`, `12.3s`, `25m00s`, `11h47m`. */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const totalSec = Math.floor(ms / 1000)
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  if (ms < 3_600_000) return `${m}m${s}s`
  return `${Math.floor(m / 60)}h${m % 60}m`
}

const PREVIEW_MAX = 600

/** One-line plain-text preview of markdown-ish message text. */
export function previewOf(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}[-*+]\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const out = plain !== '' ? plain : text.replace(/\s+/g, ' ').trim()
  return out.length > PREVIEW_MAX ? out.slice(0, PREVIEW_MAX) + '…' : out
}

/** One or two initials of a name (CJK keeps two glyphs). */
export function initialsOf(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return '?'
  const chars = Array.from(trimmed)
  const firstChar = chars[0]
  if (firstChar !== undefined && /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(firstChar)) {
    return chars.filter(char => !/\s/.test(char)).slice(0, 2).join('')
  }
  const words = trimmed.split(/[\s._-]+/).filter(word => word !== '')
  const firstWord = words[0]
  const secondWord = words[1]
  if (words.length >= 2 && firstWord !== undefined && secondWord !== undefined) {
    const a = Array.from(firstWord)[0] ?? ''
    const b = Array.from(secondWord)[0] ?? ''
    return (a + b).toUpperCase()
  }
  const word = words[0] ?? ''
  if (word === '') return '?'
  return Array.from(word).slice(0, 2).join('').toUpperCase()
}

const AVATAR_LINE_MAX = 3

/** How one avatar glyph splits into 1-2 lines. */
export interface AvatarLabel {
  lines: readonly string[]
  condensed: boolean
}

/** Line split of an avatar label (`reviewer-b3` -> `reviewer` / `b3`). */
export function avatarLabelOf(label: string): AvatarLabel {
  const glyphs = Array.from(label)
  if (glyphs.length <= AVATAR_LINE_MAX) {
    return { lines: [label], condensed: glyphs.length === AVATAR_LINE_MAX }
  }
  const parts = /^(\D+)(\d+)$/.exec(label)
  const head = parts?.[1]
  const tail = parts?.[2]
  if (head !== undefined && tail !== undefined) return { lines: [head, tail], condensed: false }
  const breakAt = Math.ceil(glyphs.length / 2)
  return { lines: [glyphs.slice(0, breakAt).join(''), glyphs.slice(breakAt).join('')], condensed: false }
}

/** Unique avatar labels for a set of agents (collisions get a numeric suffix). */
export function avatarLabelsOf(entries: Iterable<{ id: string; name: string }>): ReadonlyMap<string, string> {
  const groups = new Map<string, string[]>()
  for (const entry of entries) {
    const base = initialsOf(entry.name)
    const ids = groups.get(base)
    if (ids === undefined) groups.set(base, [entry.id])
    else if (!ids.includes(entry.id)) ids.push(entry.id)
  }
  const labels = new Map<string, string>()
  for (const [base, ids] of groups) {
    const onlyId = ids[0]
    if (ids.length === 1 && onlyId !== undefined) labels.set(onlyId, base)
    else ids.sort().forEach((id, index) => labels.set(id, `${base}${index + 1}`))
  }
  return labels
}

/** Display name of one participant (the lead is shown as 「主控」). */
export function avatarNameOf(name: string, role: CommsRole, t: (key: string) => string): string {
  return role === 'lead' ? t('fleet.role.lead') : name
}

/** How a settled subagent notice ended, from its English tail sentence. */
export function settledVariantOf(text: string): SettledVariant | null {
  const summary = text.trim()
  if (summary.endsWith('finished and will do no further work unless you send it more.')) return 'finished'
  if (summary.endsWith('finished. It cannot receive follow-up messages.')) return 'finishedFinal'
  if (summary.endsWith('was stopped before it finished.')) return 'stopped'
  if (summary.endsWith('ran out of room before it finished.')) return 'outOfRoom'
  if (summary.endsWith('declined the task.')) return 'declined'
  if (summary.endsWith('failed before it finished.')) return 'failed'
  return null
}

/** Filter bucket of a message row (`settled` is a report, everything else a message). */
export function kindGroupOf(row: { kind: 'relay' | 'mailbox' | 'settled' }): Exclude<import('./types.ts').CommsKindFilter, 'all'> {
  return row.kind === 'settled' ? 'report' : 'message'
}

/** Name prefix used when a message names its sender but has no session id. */
export const NAME_PARTY_PREFIX = '@name:'
/** Party id of a message whose sender is unknown. */
export const UNKNOWN_PARTY = '@unknown'

/** Party id of a message's sender. */
export function fromPartyOf(row: { from?: string; fromName?: string }): string {
  if (row.from !== undefined) return row.from
  if (row.fromName !== undefined) return NAME_PARTY_PREFIX + row.fromName
  return UNKNOWN_PARTY
}

/** The name behind a `@name:` party id. */
export function nameOfParty(party: string): string | undefined {
  return party.startsWith(NAME_PARTY_PREFIX) ? party.slice(NAME_PARTY_PREFIX.length) : undefined
}

/** Row keys of one delegation list, stable across polls. */
export function delegationKeysOf(rows: readonly FleetDelegationRow[]): string {
  return rows.map(row => row.key).join(',')
}
