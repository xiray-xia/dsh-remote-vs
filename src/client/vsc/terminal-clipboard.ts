/**
 * Terminal clipboard chords and the paste fallback, as testable logic.
 *
 * Why this module exists
 * ----------------------
 * The terminal's copy/paste handling used to be an inline `attachCustomKeyEventHandler`
 * with three problems the UI tests could not see:
 *
 * 1. **Double paste on Ctrl+Shift+V.** The handler pasted through
 *    `navigator.clipboard.readText()` and returned `false`, but returning false only
 *    stops xterm's own handling — the browser still performed its default paste
 *    (Chrome maps Ctrl+Shift+V to "paste as plain text"), so both paths inserted the
 *    text. Handled chords must call `preventDefault()` themselves.
 * 2. **Ctrl+V depended entirely on the browser's native paste.** When the host page
 *    or a wrapper swallows the paste event (desktop shells, non-standard clipboard
 *    permissions), the terminal silently received nothing. It now falls back to the
 *    Clipboard API only when no paste event arrived shortly after the key press.
 * 3. **Right-click copied/pasted immediately with no visible affordance.** It is now
 *    a small menu (copy / paste / select all) so the action is discoverable and the
 *    copy item can be disabled when nothing is selected.
 *
 * The chord table and the fallback watcher are pure so a gate can pin all of it.
 */

/** What one key press asks the terminal to do. */
export type TerminalClipboardChord =
  /** Copy the current selection, then clear it (menu action). */
  | 'copy'
  /** Paste immediately through the Clipboard API. */
  | 'paste'
  /** Let the browser's native paste run; fall back to the Clipboard API when no paste event arrives. */
  | 'paste-native'
  /** Plain Ctrl+C: copy when a selection exists, otherwise stay SIGINT. */
  | 'copy-interrupt'

/** The keyboard state the chord table reads. */
export interface TerminalChordInput {
  key: string
  ctrl: boolean
  shift: boolean
  alt: boolean
  meta: boolean
}

/** True when the key is the letter (layout-aware `code` is not required: xterm gives `key`). */
function isLetter(input: TerminalChordInput, letter: string): boolean {
  return input.key.toLowerCase() === letter
}

/**
 * Map one keydown to a clipboard chord.
 *
 * Conventions: Ctrl+Shift+C / Ctrl+Insert / Cmd+C copy, Ctrl+Shift+V / Cmd+V /
 * Shift+Insert paste. Plain Ctrl+V is left to the browser first (`paste-native`),
 * and plain Ctrl+C always stays SIGINT.
 */
export function clipboardChordFor(input: TerminalChordInput): TerminalClipboardChord | undefined {
  const ctrl = input.ctrl,
    shift = input.shift,
    meta = input.meta,
    alt = input.alt
  if (alt) return undefined
  if (!meta && ctrl && shift && isLetter(input, 'c')) return 'copy'
  if (!meta && ctrl && !shift && input.key === 'Insert') return 'copy'
  if (meta && !ctrl && !shift && isLetter(input, 'c')) return 'copy'
  if (!meta && ctrl && shift && isLetter(input, 'v')) return 'paste'
  if (!meta && !ctrl && shift && input.key === 'Insert') return 'paste'
  if (meta && !ctrl && !shift && isLetter(input, 'v')) return 'paste'
  if (!meta && ctrl && !shift && isLetter(input, 'v')) return 'paste-native'
  // Plain Ctrl+C only means COPY when there is a selection; without one it must
  // stay SIGINT. The chord therefore only says "look at the selection".
  if (!meta && ctrl && !shift && isLetter(input, 'c')) return 'copy-interrupt'
  return undefined
}

/** Copy and paste chords take the key over; the native-paste chord must not. */
export function chordTakesKey(chord: TerminalClipboardChord): boolean {
  return chord !== 'paste-native'
}

/**
 * Map ONE keyboard event to a terminal clipboard command.
 *
 * xterm calls its custom key handler for keydown, keyup AND keypress. Only the
 * keydown PRESS is a command: handling keyup too ran every chord twice, which is
 * what made Shift+Insert paste the clipboard twice (reported 2026-11-23) — two
 * Clipboard-API reads and two input frames for one gesture, with no native paste
 * event involved.
 *
 * Pure, so the gate can pin the "keyup is not a command" rule directly instead
 * of matching source text.
 */
export function terminalKeyCommand(
  input: TerminalChordInput & { type: string },
): TerminalClipboardChord | undefined {
  if (input.type !== 'keydown') return undefined
  return clipboardChordFor(input)
}

/** Dependencies of {@link createPasteFallback}. */
export interface PasteFallbackDeps {
  /** Clipboard read; `undefined` when the browser denies it. */
  read: () => Promise<string | undefined>
  /** Insert text into the terminal. */
  paste: (text: string) => void
  /** Report a denied clipboard read (shown in the terminal). */
  onDenied: () => void
  /** Timer injection (tests use a fake clock). */
  schedule?: (run: () => void, ms: number) => unknown
}

/** How long to wait for a native paste event before falling back to the API. */
export const PASTE_FALLBACK_MS = 180

/**
 * Watches one Ctrl+V press: the browser's native paste wins when its event arrives,
 * otherwise the Clipboard API inserts the text after {@link PASTE_FALLBACK_MS}.
 *
 * The watcher is a single slot: arming again (a held/repeated key) replaces the
 * pending window instead of stacking pastes.
 */
export function createPasteFallback(deps: PasteFallbackDeps): {
  arm: () => void
  /** The terminal saw a native paste for this window: cancel the fallback. */
  observed: () => void
} {
  const schedule = deps.schedule
    ?? ((run, ms) => {
      const timer = setTimeout(run, ms)
      // Never keep a Host-alike or a page alive for a clipboard probe.
      ;(timer as unknown as { unref?: () => void }).unref?.()
      return timer
    })
  let pending: { cancelled: boolean } | undefined
  return {
    arm: () => {
      if (pending !== undefined) pending.cancelled = true
      const token = { cancelled: false }
      pending = token
      schedule(() => {
        if (token.cancelled) return
        token.cancelled = true
        if (pending === token) pending = undefined
        void deps.read().then((text) => {
          if (text === undefined) {
            deps.onDenied()
            return
          }
          deps.paste(text)
        })
      }, PASTE_FALLBACK_MS)
    },
    observed: () => {
      if (pending !== undefined) pending.cancelled = true
      pending = undefined
    },
  }
}

/** Menu entry state for the right-click menu. */
export function terminalMenuState(input: { hasSelection: boolean }): {
  copyDisabled: boolean
} {
  return { copyDisabled: !input.hasSelection }
}

// ------------------------------------------------- bracketed-paste handling

/** Start/end markers a terminal wraps around a bracketed paste. */
const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'

/** The body of ONE fully wrapped paste, or `undefined` when not fully wrapped. */
function bracketedPasteBody(data: string): string | undefined {
  if (data.length < PASTE_START.length + PASTE_END.length) return undefined
  if (!data.startsWith(PASTE_START) || !data.endsWith(PASTE_END)) return undefined
  return data.slice(PASTE_START.length, data.length - PASTE_END.length)
}

/**
 * Decide what one `onData` chunk may look like on its way to the PTY (S-18).
 *
 * xterm wraps `Terminal.paste()`/native pastes while the remote application has
 * bracketed paste enabled (DECSET 2004 — on by default in bash 5.1+/readline).
 * The wrapper is the shell's protection for a multi-line paste: with it, the
 * text is INSERTED and nothing runs until the user presses Enter; without it,
 * every line break reaches the PTY as Enter and each pasted line executes at
 * once. Stripping the wrapper unconditionally (the old behaviour) therefore
 * destroyed exactly the protection the mode exists to give, so a wrapped
 * payload containing a line break is now forwarded WITH its markers intact.
 *
 * A wrapped SINGLE-LINE payload keeps the older strip: with no line break
 * there is no execution risk, and stripping still heals the stale-mode case
 * (an app enabled the mode, then died without resetting it, leaving the
 * wrapper to be displayed literally as `^[[200~...^[[201~` — a field
 * screenshot showed exactly that). Anything not fully wrapped is untouched.
 */
export function stripBracketedPasteMarkers(data: string): string {
  const body = bracketedPasteBody(data)
  if (body === undefined) return data
  // A line break inside the wrapper is precisely what the wrapper guards.
  if (/[\r\n]/.test(body)) return data
  return body
}

/** Split `text` into pieces of at most `cap` UTF-16 units, on code points. */
function chunkByCodePoint(text: string, cap: number): string[] {
  const pieces: string[] = []
  let piece = ''
  for (const character of text) {
    if (piece !== '' && piece.length + character.length > cap) {
      pieces.push(piece)
      piece = ''
    }
    piece += character
  }
  if (piece !== '') pieces.push(piece)
  return pieces
}

/**
 * Split one input chunk for the wire, keeping a bracketed-paste wrapper whole.
 *
 * The host refuses oversized frames, so a large paste is framed in pieces —
 * but a piece boundary must never fall INSIDE a paste marker or reorder the
 * sequence: the remote application parses the markers out of the byte stream,
 * so the start marker rides whole at the front of the first piece, the end
 * marker whole at the tail of the last piece, and only the BODY is split
 * (surrogate pairs kept intact, pieces joined in order). Joining the result
 * always reproduces the forwarded input exactly. Unwrapped input is chunked
 * as plain text, untouched — closing bracketed paste upstream changes
 * nothing here except that no markers are present to preserve.
 */
export function chunkTerminalInput(data: string, maxChars: number): string[] {
  if (data === '') return []
  const cap = Math.max(1, Math.floor(maxChars) || 1)
  const body = bracketedPasteBody(data)
  const preserved = body !== undefined && /[\r\n]/.test(body)
  const text = preserved ? (body as string) : stripBracketedPasteMarkers(data)
  if (text === '') return []
  if (!preserved) return chunkByCodePoint(text, cap)
  // Reserve room for both markers so every piece stays within the cap
  // whenever the cap can hold them at all (the production cap is 64 Ki). A
  // cap too small to hold both markers is raised to reserve+1 for the body
  // chunking of the middle pieces: the markers stay whole either way, and
  // joining the pieces still reproduces the forwarded input exactly.
  const reserve = PASTE_START.length + PASTE_END.length
  const effectiveCap = Math.max(cap, reserve + 1)
  const pieces = chunkByCodePoint(text, effectiveCap - reserve)
  if (pieces.length === 0) return [PASTE_START + PASTE_END]
  pieces[0] = PASTE_START + pieces[0]
  pieces[pieces.length - 1] = pieces[pieces.length - 1] + PASTE_END
  return pieces
}
