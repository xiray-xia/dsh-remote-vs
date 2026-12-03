/**
 * Formatting helpers of the fleet view (numbers, clocks, durations, avatars).
 *
 * Ported from the reference implementation (dsh-context, Apache-2.0) so the
 * formation panels keep the exact same figures: `1.0B` tokens, `11h47m`
 * durations, `HH:MM:SS` clocks, and the two-line CJK avatar labels.
 */
import type { CommsRole, FleetDelegationRow, SettledVariant } from './types.ts';
/** Compact number (`1.0B`, `20.2M`, `1.2k`, `847`); `—` for nothing. */
export declare function fmt(n: number | null | undefined): string;
/** Byte size (`1.2 MB`). */
export declare function fmtBytes(n: number | null | undefined): string;
/** Two-decimal percentage string of `part / total`. */
export declare function cacheHitPercent(reads: number, billed: number): string | null;
/** `HH:MM:SS` clock of an epoch-ms timestamp. */
export declare function fmtTime(t: number): string;
/** `YYYY/MM/DD HH:MM:SS` clock of an epoch-ms timestamp. */
export declare function fmtDateTime(t: number): string;
/** One-decimal share string (`12.3%`). */
export declare function fmtShare(part: number, total: number): string;
/** Elapsed time: `847ms`, `12.3s`, `25m00s`, `11h47m`. */
export declare function fmtDuration(ms: number): string;
/** One-line plain-text preview of markdown-ish message text. */
export declare function previewOf(text: string): string;
/** One or two initials of a name (CJK keeps two glyphs). */
export declare function initialsOf(name: string): string;
/** How one avatar glyph splits into 1-2 lines. */
export interface AvatarLabel {
    lines: readonly string[];
    condensed: boolean;
}
/** Line split of an avatar label (`reviewer-b3` -> `reviewer` / `b3`). */
export declare function avatarLabelOf(label: string): AvatarLabel;
/** Unique avatar labels for a set of agents (collisions get a numeric suffix). */
export declare function avatarLabelsOf(entries: Iterable<{
    id: string;
    name: string;
}>): ReadonlyMap<string, string>;
/** Display name of one participant (the lead is shown as 「主控」). */
export declare function avatarNameOf(name: string, role: CommsRole, t: (key: string) => string): string;
/** How a settled subagent notice ended, from its English tail sentence. */
export declare function settledVariantOf(text: string): SettledVariant | null;
/** Filter bucket of a message row (`settled` is a report, everything else a message). */
export declare function kindGroupOf(row: {
    kind: 'relay' | 'mailbox' | 'settled';
}): Exclude<import('./types.ts').CommsKindFilter, 'all'>;
/** Name prefix used when a message names its sender but has no session id. */
export declare const NAME_PARTY_PREFIX = "@name:";
/** Party id of a message whose sender is unknown. */
export declare const UNKNOWN_PARTY = "@unknown";
/** Party id of a message's sender. */
export declare function fromPartyOf(row: {
    from?: string;
    fromName?: string;
}): string;
/** The name behind a `@name:` party id. */
export declare function nameOfParty(party: string): string | undefined;
/** Row keys of one delegation list, stable across polls. */
export declare function delegationKeysOf(rows: readonly FleetDelegationRow[]): string;
