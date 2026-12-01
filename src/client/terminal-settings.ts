/**
 * Terminal view preferences (font size), shared by every terminal surface.
 *
 * Why a separate store from the editor's
 * --------------------------------------
 * The EDITOR font size is persisted per editor surface (the floating window keeps
 * its own), but a terminal is the same terminal wherever it is shown: resizing
 * the type in one tab must move every tab, including the ones that are mounted
 * while hidden (`TerminalView` keeps one `XTerm` per tab alive so switching tabs
 * does not reconnect). That is cross-tree state, so it lives here as a module
 * store consumed through `useSyncExternalStore`, exactly like
 * `vsc/editor-settings.ts` — but with its own key and its own value, because
 * "big code" and "big terminal output" are different wishes.
 *
 * The size GRID (px range, half-pixel snapping, one-step rule) is the editor's,
 * deliberately reused: two independent clamps would drift, and 9–28px means the
 * same thing in both places.
 *
 * Module-level and React/DOM-free on purpose (same reason as the editor half):
 * the pure parse/serialize state above the store must be importable in Node by
 * the self-check gates, so nothing here may touch `localStorage` at module load
 * (private mode throws on `getItem`).
 */
import {
  parseFontSize,
  stepFontSize,
} from './vsc/editor-settings.ts'

/** One shared terminal view preference set. */
export interface TerminalSettings {
  /** Terminal type size in px (0.5 px steps are legal). */
  fontSize: number
}

/** localStorage key: ONE JSON object, so future fields cannot drift apart. */
export const TERMINAL_SETTINGS_KEY = 'dsh-remote-vs.term.settings'

/** The size terminal output looked right at before anyone changed it. */
export const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = { fontSize: 13 }

/**
 * Parse the persisted JSON.
 *
 * Anything damaged (not JSON, not an object, wrong field types) falls back to
 * the defaults: this data only affects presentation, and a dirty localStorage
 * entry must never keep the page from starting.
 */
export function parseTerminalSettings(raw: string | null | undefined): TerminalSettings {
  if (typeof raw !== 'string' || raw === '') return DEFAULT_TERMINAL_SETTINGS
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return DEFAULT_TERMINAL_SETTINGS
  }
  if (typeof parsed !== 'object' || parsed === null) return DEFAULT_TERMINAL_SETTINGS
  const record = parsed as Record<string, unknown>
  const stored = record.fontSize
  // Zero and negatives are not "a very small size", they are damage: clamping
  // them would honour a corrupt entry by opening an unreadable 9px terminal,
  // so they fall back to the default like every other broken field.
  if (typeof stored === 'number' && stored <= 0) return DEFAULT_TERMINAL_SETTINGS
  return { fontSize: parseFontSize(stored) ?? DEFAULT_TERMINAL_SETTINGS.fontSize }
}

/** Serialize only the known fields (never whatever else the caller passed). */
export function serializeTerminalSettings(settings: TerminalSettings): string {
  return JSON.stringify({ fontSize: settings.fontSize })
}

// ------------------------------------------------------------------ store

const listeners = new Set<() => void>()
/** Lazy current value; undefined = localStorage not read yet. */
let current: TerminalSettings | undefined

function readFromStorage(): TerminalSettings {
  try {
    return parseTerminalSettings(localStorage.getItem(TERMINAL_SETTINGS_KEY))
  } catch {
    // Private mode / storage disabled: the defaults still work this session.
    return DEFAULT_TERMINAL_SETTINGS
  }
}

function persist(settings: TerminalSettings): void {
  try {
    localStorage.setItem(TERMINAL_SETTINGS_KEY, serializeTerminalSettings(settings))
  } catch {
    // Same as above: failing to persist does not affect this session.
  }
}

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // One broken surface must not starve the others.
    }
  }
}

/** Current snapshot (identity-stable while unchanged, safe for useSyncExternalStore). */
export function terminalSettingsSnapshot(): TerminalSettings {
  if (current === undefined) current = readFromStorage()
  return current
}

/** Subscribe to preference changes; returns the unsubscribe. */
export function subscribeTerminalSettings(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Change the terminal font size and persist it.
 *
 * The new size is clamped BEFORE the "did it change" comparison: without that,
 * every click on a "+" already at the cap would re-render every mounted terminal
 * (and re-fit its PTY) for nothing.
 */
export function updateTerminalSettings(patch: Partial<TerminalSettings>): void {
  const before = terminalSettingsSnapshot()
  const fontSize = patch.fontSize === undefined
    ? before.fontSize
    : parseFontSize(patch.fontSize) ?? before.fontSize
  if (fontSize === before.fontSize) return
  const next: TerminalSettings = { fontSize }
  current = next
  persist(next)
  emit()
}

/** One zoom step from the CURRENT stored size, already clamped. */
export function stepTerminalFontSize(direction: -1 | 1): number {
  return stepFontSize(terminalSettingsSnapshot().fontSize, direction)
}
