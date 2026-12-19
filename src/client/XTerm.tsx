/**
 * xterm.js wrapper over the /api/dsh-remote/terminal WebSocket. Mount-once;
 * the parent remounts (key) to (re)connect. Reports the server session id
 * for refresh-safe reattach and the exit state for the view chrome.
 */
import '@xterm/xterm/css/xterm.css'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Terminal, type ILink, type ILinkProvider } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import * as addonSearch from '@xterm/addon-search'
import type { ISearchOptions } from '@xterm/addon-search'
import type { TerminalClientFrame } from '../protocol.ts'
import { isDarkScheme, subscribeColorScheme } from './theme.ts'
import { ContextMenu, IconButton, IconClose, useContextMenu, type MenuEntry } from './vsc/kit.tsx'
import {
  chunkTerminalInput,
  createPasteFallback,
  stripBracketedPasteMarkers,
  terminalKeyCommand,
  terminalMenuState,
} from './vsc/terminal-clipboard.ts'
import { terminalTheme } from './vsc/terminal-theme.ts'
import { logicalTerminalRows, terminalPathLinks } from './vsc/terminal-links.ts'
import { registerTerminalPaste } from './terminal-input.ts'
import { snippetCommandHasLineBreak } from './terminal-snippets.ts'
import { subscribeTerminalSettings, terminalSettingsSnapshot } from './terminal-settings.ts'
import { createTerminalWriter } from './vsc/terminal-writer.ts'
import { applyTerminalInput } from './vsc/terminal-line.ts'

/**
 * The `SearchAddon` constructor, reached through a namespace import: the
 * package's CJS entry puts the class on `module.exports` dynamically, which
 * Node's ESM loader cannot see as a named export (the terminal check scripts
 * import this module under Node, so a named import throws there). Bundlers
 * resolve the ESM entry and expose the named export directly; the `default`
 * fallback covers the CJS shape.
 */
const SearchAddonCtor: typeof addonSearch.SearchAddon = addonSearch.SearchAddon
  ?? (addonSearch as unknown as { default?: { SearchAddon?: typeof addonSearch.SearchAddon } }).default?.SearchAddon as typeof addonSearch.SearchAddon
type SearchAddonInstance = InstanceType<typeof addonSearch.SearchAddon>

/**
 * Shared search shape for the in-terminal find bar (Ctrl/Cmd+F): incremental so
 * typing extends the current match, and decorated so EVERY hit is highlighted
 * in the buffer (plus the overview ruler), not just the active one. The
 * `onDidChangeResults` event then reports the hit count for the bar.
 */
const TERM_SEARCH_OPTIONS: ISearchOptions = {
  incremental: true,
  decorations: {
    matchBackground: '#5c5c47',
    matchBorder: '#8a8a5f',
    matchOverviewRuler: '#a8a856',
    activeMatchBackground: '#b58900',
    activeMatchBorder: '#ffd700',
    activeMatchColorOverviewRuler: '#ffd700',
  },
}

/**
 * Send one frame; `false` means it was NOT handed to the socket.
 *
 * The caller that tracks "the PTY already knows this size" depends on that
 * answer (see `pushSize`): recording a size that never left is how a terminal
 * used to sit at the URL's 80x24 for the rest of its life.
 */
function send(ws: WebSocket, frame: TerminalClientFrame): boolean {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(frame))
      return true
    } catch {
      // Socket raced away.
      return false
    }
  }
  return false
}

/** Clipboard write with a legacy execCommand fallback (non-secure contexts). */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      return ok
    } catch {
      return false
    }
  }
}

/** Clipboard read; undefined when the browser denies it. */
async function readClipboard(): Promise<string | undefined> {
  try {
    return await navigator.clipboard.readText()
  } catch {
    return undefined
  }
}

export function XTerm(props: {
  wsUrl: string
  onReady: (id: string) => void
  onExit: (code: number | null, message?: string) => void
  fontFamily?: string
  /** When the parent sub-tab hides/shows this view without unmounting. */
  visible?: boolean
  /**
   * The pane the user is interacting with. In split layouts several panes are
   * visible at once, so visibility alone must not focus: only the focused pane
   * takes keyboard focus, the others just refit around their new size.
   * Absent = focused (the single-pane case this grew from).
   */
  focused?: boolean
  /**
   * Line typed into the fresh shell once its PTY reports ready (a menu entry's
   * `cd`). Sent ONCE per mount. The parent passes this only when the tab has
   * no known session id (a fresh shell): a reattach remount receives none,
   * so the line can never re-run inside a live shell whose cwd has moved.
   */
  initialInput?: string
  /** Translator for the right-click menu (copy / paste / select all). */
  t: (key: string) => string
  /** Tab identity, used by the snippet panel to target THIS terminal. */
  tabId: string
  /**
   * Ctrl/Cmd+B inside the terminal: open the "add snippet" form.
   *
   * Receives a best-effort draft so the form can pre-fill its command: the
   * current terminal SELECTION when there is one (the user picked exactly what
   * they want), else the line reconstructed from this session's keystrokes.
   *
   * Absent → the keystroke stays the shell's (readline's backward-char), which
   * is what a host that did not wire the panel should keep.
   */
  onQuickAddSnippet?: (draft: { selection?: string; line?: string }) => void
  /**
   * "Copy all output" for the header button in `TerminalView`.
   *
   * The button lives outside this component while the terminal lives inside
   * it, so the dump rides a registration callback (same shape as the snippet
   * panel's `registerTerminalPaste`, inverted): XTerm hands over a function
   * returning the whole scrollback as text once its terminal exists, and
   * calls back with `undefined` on teardown so the parent drops the stale
   * handle instead of copying from a disposed terminal.
   */
  onRegisterCopyAll?: (fn: (() => string) | undefined) => void
  /**
   * Remote home directory of this tab's host, when known.
   *
   * Used to resolve a `~/x` token printed by the shell. The SSH user's home is
   * the only honest source — the terminal protocol carries no home directory.
   */
  home?: string
  /**
   * Ctrl/Cmd + click on a path printed in the terminal.
   *
   * Receives the path AS PRINTED plus the hints that make sense of a relative
   * one: the shell's cwd when it reports it (OSC 7) and the remote home.
   */
  onPathClick?: (token: string, context: { cwd?: string; home?: string }) => void
}): ReactNode {
  const hostRef = useRef<HTMLDivElement>(null)
  const propsRef = useRef(props)
  propsRef.current = props
  const liveRef = useRef<{ refit: () => void } | undefined>(undefined)
  // The context menu lives at component level (portal); the mount-once effect
  // reaches it through refs, the same pattern the explorer row uses.
  const menu = useContextMenu()
  const openMenuRef = useRef(menu.open)
  openMenuRef.current = menu.open
  const tRef = useRef(props.t)
  tRef.current = props.t

  // In-terminal find bar (Ctrl/Cmd+F). The bar itself is ordinary React state;
  // the mount-once effect reaches it through the stable setters, the same way
  // it reaches the context menu through `openMenuRef`.
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findCount, setFindCount] = useState<{ index: number; total: number }>({ index: -1, total: 0 })
  const findInputRef = useRef<HTMLInputElement>(null)
  /** Mirror of `findQuery` for the key handler inside the mount-once effect. */
  const findQueryRef = useRef('')
  const termRef = useRef<Terminal | undefined>(undefined)
  const searchRef = useRef<SearchAddonInstance | undefined>(undefined)

  // Opening the bar moves keyboard focus into its input (all text selected, so
  // typing replaces a pre-filled query instead of appending to it).
  useEffect(() => {
    if (!findOpen) return
    findInputRef.current?.focus()
    findInputRef.current?.select()
  }, [findOpen])

  const closeFind = (): void => {
    setFindOpen(false)
    setFindCount({ index: -1, total: 0 })
    try {
      searchRef.current?.clearDecorations()
    } catch {
      // Search addon already disposed with the terminal.
    }
    // Hand focus back only when this pane is the focused one: closing a
    // background pane's find bar after switching panes must not steal the keys.
    if (propsRef.current.focused !== false) {
      try {
        termRef.current?.focus()
      } catch {
        // Terminal gone.
      }
    }
  }

  /**
   * Run one addon search without ever letting it throw into the caller.
   *
   * A decorated findNext used to throw on every call (proposed API disabled),
   * and because the throw sat BEFORE `setFindOpen(true)` in the Ctrl+F handler,
   * the bar could never open again once a query existed. The flag is fixed at
   * construction now; this guard is the belt to that suspenders — a search
   * failure degrades to "no results", never to a dead bar or a crashed handler.
   */
  const runFind = (run: () => void): void => {
    try {
      run()
    } catch {
      // Addon unavailable/degraded: the bar stays usable, counts read as none.
    }
  }

  const seekFind = (next: boolean): void => {
    if (findQuery === '') return
    runFind(() => {
      if (next) searchRef.current?.findNext(findQuery, TERM_SEARCH_OPTIONS)
      else searchRef.current?.findPrevious(findQuery, TERM_SEARCH_OPTIONS)
    })
  }

  // Shown again after being hidden: refit and push the size.
  useEffect(() => {
    if (props.visible === false) return
    liveRef.current?.refit()
  }, [props.visible])

  // Split layouts: becoming the focused pane is what earns keyboard focus.
  // (refit() above would fight over it when several panes show at once.)
  useEffect(() => {
    if (props.focused === false) return
    try {
      termRef.current?.focus()
    } catch {
      // Terminal gone.
    }
  }, [props.focused])

  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    const term = new Terminal({
      cursorBlink: true,
      // SearchAddon decorations call `registerDecoration`, a proposed API:
      // without this flag every decorated findNext THREW (and, sitting before
      // setFindOpen in the Ctrl+F handler, wedged the find bar shut forever).
      allowProposedApi: true,
      // Read once at mount: later changes arrive through the store subscription
      // below (this effect is mount-once, a re-mount would reconnect the PTY).
      fontSize: terminalSettingsSnapshot().fontSize,
      fontFamily: propsRef.current.fontFamily ?? 'var(--ds-font-family-code, ui-monospace, monospace)',
      minimumContrastRatio: 7,
      theme: terminalTheme(isDarkScheme()),
    })
    // Re-theme live when the user flips the DSH scheme.
    const unflip = subscribeColorScheme(() => {
      try {
        term.options.theme = terminalTheme(isDarkScheme())
      } catch {
        // Terminal gone.
      }
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    // Search follows the same lifecycle as fit: created with the terminal,
    // disposed by `term.dispose()` below, results pushed into the find bar.
    // Construction is guarded: if a future addon-search build changes shape
    // (its CJS entry already needs the namespace/default dance at the top of
    // this file), the terminal must degrade to search-less — with a warning
    // — instead of taking the whole mount down with it.
    let search: SearchAddonInstance | undefined
    try {
      const addon = new SearchAddonCtor()
      term.loadAddon(addon)
      search = addon
    } catch (error) {
      console.warn('[dsh-remote-vs] terminal search unavailable:', error)
    }
    termRef.current = term
    searchRef.current = search
    const searchResults = search?.onDidChangeResults((event) => {
      setFindCount({ index: event.resultIndex, total: event.resultCount })
    })
    term.open(host)
    fit.fit()

    /**
     * The shell's working directory, when it reports it.
     *
     * OSC 7 (`ESC ] 7 ; file://host/path BEL`) is the standard, prompt-hook-driven
     * way shells announce `pwd`; bash/zsh print it when their profile enables it.
     * It is the only trustworthy anchor for a RELATIVE path printed by a command:
     * without it the click falls back to the workspace roots (see
     * `jumpToTerminalPath`). Silent when absent — nothing to report.
     */
    let cwd: string | undefined
    const osc7 = term.parser.registerOscHandler(7, (data) => {
      const match = /^file:\/\/[^/]*(\/.*)$/.exec(data)
      if (match?.[1] !== undefined && match[1] !== '') {
        try {
          cwd = decodeURIComponent(match[1])
        } catch {
          // A malformed escape is not worth failing over; keep the raw bytes.
          cwd = match[1]
        }
      }
      return true
    })

    /**
     * Ctrl/Cmd + click on a path printed in the terminal jumps to that folder in
     * the directory tree (`jumpToTerminalPath` validates against the host first).
     *
     * Only paths the tokenizer accepts become links, and the modifier is checked
     * in `activate`: plain clicks keep their normal text-selection behaviour.
     *
     * The provider is asked once per buffer ROW, and xterm wraps long output into
     * several rows: the logical line is rebuilt for whatever row was asked about,
     * so a path wider than the window is offered as ONE link (its pieces live on
     * their own rows) instead of as unusable fragments.
     */
    const linkProvider: ILinkProvider = {
      provideLinks: (lineNumber, callback) => {
        if (propsRef.current.onPathClick === undefined) {
          callback(undefined)
          return
        }
        const links: ILink[] = terminalPathLinks(logicalTerminalRows(term.buffer.active, lineNumber))
          // Only the asked-about row's pieces: a link belongs to the row it is on.
          .filter(link => link.line === lineNumber - 1)
          .map(link => ({
            range: {
              start: { x: link.start + 1, y: link.line + 1 },
              end: { x: link.end + 1, y: link.line + 1 },
            },
            text: link.path,
            activate: (event: MouseEvent, linkText: string) => {
              // Ctrl (or Cmd on a Mac): a plain click stays a plain click, so
              // selecting text near a path is not hijacked.
              if (!event.ctrlKey && !event.metaKey) return
              propsRef.current.onPathClick?.(linkText, {
                ...(cwd === undefined ? {} : { cwd }),
                ...(propsRef.current.home === undefined ? {} : { home: propsRef.current.home }),
              })
            },
          }))
        callback(links.length === 0 ? undefined : links)
      },
    }
    const linkRegistration = term.registerLinkProvider(linkProvider)
    /**
     * The snippet panel's handle on THIS terminal: insert a command at the prompt
     * without pressing Enter (see `terminal-input.ts`).
     *
     * `term.paste` is the honest primitive — it goes through xterm's own bracketed
     * paste handling and the normal input path, so the shell sees typed text and
     * still decides when to run it.
     */
    const unregisterPaste = registerTerminalPaste(propsRef.current.tabId, (text: string) => {
      try {
        // S-17: a line break in a snippet would reach the shell as Enter per
        // line (xterm normalises `\n` to `\r` on paste), executing the whole
        // block on a click that promises "paste, do not send". Storage now
        // rejects such commands, but a row saved before that (or any other
        // caller of this registry) is refused HERE too — and told so in the
        // terminal, instead of being silently rewritten or silently run.
        if (snippetCommandHasLineBreak(text)) {
          term.write('\r\n[dsh-remote] multi-line snippet not inserted; snippets are single-line and nothing was sent\r\n')
          term.focus()
          return
        }
        term.paste(text)
        term.focus()
      } catch {
        // Terminal disposed mid-call.
      }
    })

    /**
     * Whole-scrollback dump for the header's "copy all output" button: every
     * row of the active buffer, right-trimmed, joined with `\n`. The buffer
     * is bounded by xterm's scrollback, so the joined string stays bounded
     * too; rows are read live, so the copy includes output printed up to the
     * click (including anything replayed on reattach).
     */
    const dumpAllOutput = (): string => {
      try {
        const buffer = term.buffer.active
        const lines: string[] = []
        for (let row = 0; row < buffer.length; row++) {
          // A row past the end of a shrinking buffer reads back undefined.
          lines.push(buffer.getLine(row)?.translateToString(true) ?? '')
        }
        // The buffer runs to the scrollback capacity, so the tail is usually
        // empty rows: drop them instead of pasting a screenful of blank lines.
        while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
        return lines.join('\n')
      } catch {
        // Terminal disposed mid-read: nothing honest left to copy.
        return ''
      }
    }
    propsRef.current.onRegisterCopyAll?.(dumpAllOutput)

    const ws = new WebSocket(propsRef.current.wsUrl)
    let opened = false
    /**
     * True once the HOST said `ready` for this socket.
     *
     * Frames sent before that are lost, not queued: the host only attaches its
     * message listener after the shell exists (a cold dial takes seconds), so a
     * `resize` sent on the WebSocket `open` event never reached the PTY — and
     * because the client had already recorded the size, the later push (once the
     * host was listening) was deduped away. The shell then stayed at the URL's
     * 80x24 for its whole life. Sizes are only sent after `ready`.
     */
    let hostReady = false
    /** The seeded line is typed at most once per mount; the parent only
     *  passes one for a fresh shell, never for a reattach (see the prop doc). */
    let seeded = false
    let exitReported = false
    const reportExit = (code: number | null, message?: string): void => {
      if (exitReported) return
      exitReported = true
      propsRef.current.onExit(code, message)
    }

    /**
     * Size last pushed to the PTY (`0` = nothing sent yet, so the first push
     * always goes). Declared BEFORE `pushSize` reads it: a `let` declared below
     * would be in its temporal dead zone on the first call.
     */
    let lastSize = { cols: 0, rows: 0 }
    const pushSize = (): void => {
      if (host.clientWidth < 20 || host.clientHeight < 20) return
      try {
        fit.fit()
      } catch {
        // Not laid out yet.
      }
      // Nothing may be sent before the host is listening (see `hostReady`); the
      // `ready` handler pushes the measured size itself.
      if (!hostReady) return
      // Only a CHANGED size is news: the observer fires on every pixel of a
      // window drag, and a resize frame per tick makes the remote shell re-run
      // SIGWINCH handling (full-screen apps redraw) for nothing.
      if (term.cols === lastSize.cols && term.rows === lastSize.rows) return
      // Record the size only once it really left: the observer can fire before
      // the socket is OPEN (and `send` then drops the frame), and remembering a
      // size the PTY never received left the shell at the URL's 80x24 until the
      // user dragged the window.
      const sent = send(ws, { t: 'resize', cols: term.cols, rows: term.rows })
      if (sent) lastSize = { cols: term.cols, rows: term.rows }
    }
    liveRef.current = {
      refit: () => {
        pushSize()
        // A visible-but-unfocused split pane must not steal the keyboard from
        // the pane the user is actually typing in.
        if (propsRef.current.focused === false) return
        try {
          term.focus()
        } catch {
          // The terminal may already be disposed; focusing it is best-effort.
        }
      },
    }

    /**
     * Font size is a SHARED preference (every terminal tab follows it), so it
     * cannot ride the props of a mount-once terminal: a prop change would have to
     * come through a re-mount, and re-mounting drops the PTY. Subscribing instead
     * keeps the session and still resizes the grid.
     *
     * The re-fit matters as much as the assignment: a bigger glyph means fewer
     * columns, and if the new size never reached the PTY the remote shell would
     * keep drawing at the old width (long lines wrap in the wrong place).
     */
    let appliedFontSize = term.options.fontSize
    const unsubscribeFontSize = subscribeTerminalSettings(() => {
      const next = terminalSettingsSnapshot().fontSize
      if (next === appliedFontSize) return
      appliedFontSize = next
      try {
        term.options.fontSize = next
      } catch {
        // Terminal disposed between the store change and this callback.
        return
      }
      // `pushSize` re-fits and only sends when the resulting grid really changed.
      pushSize()
    })

    /**
     * Terminal input, chunked because `onData` hands over a whole PASTE at
     * once: the host refuses frames past its own cap (it will not parse them),
     * so one large paste would otherwise drop the connection. Splitting on code
     * points keeps surrogate pairs whole; 64 Ki characters is at most 256 KiB of
     * UTF-8, and ~384 KiB once JSON escapes the worst case of control
     * characters — far under that cap either way, and far above a keystroke.
     */
    const INPUT_CHUNK_CHARS = 64 * 1024
    /**
     * Best-effort reconstruction of the line the user is typing, for Ctrl+B.
     *
     * Fed from the SAME `onData` stream that goes to the PTY (see
     * `vsc/terminal-line.ts`): printable text appends, backspace removes,
     * Enter/Ctrl+C/Ctrl+U clear, escape sequences are ignored. Used only to
     * pre-fill the snippet form, so an inexact line (history recall, cursor
     * movement) costs nothing.
     */
    let inputLine = ''
    const sendInput = (rawData: string): void => {
      // S-18: `stripBracketedPasteMarkers` no longer strips a MULTILINE
      // bracketed paste — its `\x1b[200~`/`\x1b[201~` wrapper is what stops
      // the remote shell from executing the pasted block line by line, so it
      // is forwarded to the PTY intact (a single-line wrapper still strips,
      // healing the stale-mode literal-marker display). The typed-line
      // reconstruction below is fed the same chunk: the markers are CSI
      // sequences, which `applyTerminalInput` already ignores, so they never
      // become visible text, and a pasted block leaves only its last line as
      // the "current" line.
      const data = stripBracketedPasteMarkers(rawData)
      if (data === '') return
      inputLine = applyTerminalInput(inputLine, data)
      // `chunkTerminalInput` splits only the body of a preserved wrapper (on
      // code points, markers whole at the two ends), so a large paste still
      // arrives as one ordered bracketed block under the frame cap.
      for (const chunk of chunkTerminalInput(data, INPUT_CHUNK_CHARS)) {
        send(ws, { t: 'in', d: chunk })
      }
    }
    term.onData(sendInput)

    /**
     * Output writer (see `vsc/terminal-writer.ts` for the full reasoning).
     *
     * Frames are appended to ONE ordered buffer and handed to xterm on a timer,
     * instead of one `term.write` per frame — and, importantly, NOT chained on
     * the xterm write callback. That callback waits for parse+render, which a
     * throttled/occluded window can delay indefinitely; the echo of what the user
     * types then sat in this queue with no echo on screen until the callback
     * finally fired. Nothing here waits for a write to finish.
     */
    const writer = createTerminalWriter({ write: (text) => { term.write(text) } })
    const writeOut = (text: string): void => {
      writer.push(text)
    }
    ws.addEventListener('open', () => {
      opened = true
      pushSize()
    })
    ws.addEventListener('message', (event) => {
      // Parse as unknown and verify the root before touching any field: a
      // null/array frame would otherwise throw outside the try. Malformed
      // frames are dropped exactly like unparsable ones.
      let parsed: unknown
      try {
        parsed = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      const frame = parsed as { t?: unknown; d?: unknown; id?: unknown; code?: unknown; message?: unknown }
      if (frame.t === 'ready' && typeof frame.id === 'string') {
        hostReady = true
        // The host is listening now: apply the size this client really has.
        pushSize()
        propsRef.current.onReady(frame.id)
        // The shell exists now: type the seeded line (a menu entry's `cd`), as a
        // normal input line so the shell echoes it and redraws its prompt.
        const seed = propsRef.current.initialInput
        if (!seeded && seed !== undefined && seed !== '') {
          seeded = true
          send(ws, { t: 'in', d: `${seed}\n` })
        }
      } else if (frame.t === 'out' && typeof frame.d === 'string') {
        writeOut(frame.d)
      } else if (frame.t === 'exit' && ((typeof frame.code === 'number' && Number.isFinite(frame.code)) || frame.code === null)) {
        reportExit(frame.code)
        try {
          ws.close()
        } catch {
          // Teardown is best-effort: the resource is going away either way.
        }
      } else if (frame.t === 'error' && typeof frame.message === 'string') {
        writeOut(`\r\n[dsh-remote] ${frame.message}\r\n`)
        reportExit(null, frame.message)
      }
    })
    const onClose = (): void => {
      if (!opened) reportExit(null, 'websocket refused')
      else reportExit(null)
    }
    ws.addEventListener('close', onClose)
    ws.addEventListener('error', () => {
      if (!opened) reportExit(null, 'websocket error')
    })

    const resizeObserver = new ResizeObserver(() => pushSize())
    resizeObserver.observe(host)
    const onWindowResize = (): void => pushSize()
    window.addEventListener('resize', onWindowResize)
    // Late layout (tab switch): refit shortly after mount too.
    const timer = window.setTimeout(pushSize, 300)

    // Clipboard (VS Code / Windows Terminal conventions; plain Ctrl+C stays SIGINT):
    // copy = Ctrl+Shift+C / Cmd+C / Ctrl+Insert, paste = Ctrl+Shift+V / Cmd+V /
    // Shift+Insert. Handled chords call preventDefault() THEMSELVES: returning
    // false only stops xterm, and the browser would then run its own default
    // (Chrome maps Ctrl+Shift+V to paste-as-plain-text, which double-pasted).
    // Plain Ctrl+V is left to the browser first; when no paste event arrives the
    // Clipboard API fallback fires (some shells swallow the native paste).
    const doCopy = (clear: boolean): void => {
      const selection = term.getSelection()
      if (selection === '') return
      void copyText(selection).then((ok) => {
        if (!ok) term.write('\r\n[dsh-remote] clipboard write denied by the browser\r\n')
        else if (clear) term.clearSelection()
      })
    }
    const doPaste = (): void => {
      void readClipboard().then((text) => {
        if (text === undefined) {
          term.write('\r\n[dsh-remote] clipboard read denied by the browser\r\n')
          return
        }
        term.paste(text)
      })
    }
    const pasteFallback = createPasteFallback({
      read: readClipboard,
      paste: (text) => { term.paste(text) },
      onDenied: () => { term.write('\r\n[dsh-remote] clipboard read denied by the browser\r\n') },
    })
    /**
     * All paste input converges here: one insertion per paste event.
     *
     * Capture phase + stopPropagation keeps xterm's own textarea handler from
     * inserting a second copy, and preventDefault stops the browser's remaining
     * default. The watcher is cancelled so the Clipboard-API fallback (for hosts
     * that never deliver this event) does not fire on top of it.
     */
    /**
     * Explicit paste chords (Ctrl+Shift+V / Cmd+V / Shift+Insert) insert through
     * the Clipboard API themselves. Some hosts still deliver the browser's native
     * paste afterwards even when the keydown was preventDefault-ed (observed with
     * Ctrl+Shift+V paste-as-plain-text), which pasted twice. This window swallows
     * that native delivery; plain Ctrl+V keeps the native path below.
     */
    let suppressNativePasteUntil = 0
    const onPasteEvent = (e: ClipboardEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      if (Date.now() < suppressNativePasteUntil) {
        // The explicit chord already inserted this paste through the API.
        suppressNativePasteUntil = 0
        return
      }
      const text = e.clipboardData?.getData('text/plain') ?? ''
      pasteFallback.observed()
      if (text !== '') term.paste(text)
    }
    host.addEventListener('paste', onPasteEvent, true)
    term.attachCustomKeyEventHandler((e) => {
      // `terminalKeyCommand` answers undefined for keyup/keypress: xterm invokes
      // this hook for all three, and acting on keyup pasted twice.
      const chord = terminalKeyCommand({
        type: e.type,
        key: e.key,
        ctrl: e.ctrlKey,
        shift: e.shiftKey,
        alt: e.altKey,
        meta: e.metaKey,
      })
      if (chord === undefined) {
        /**
         * Ctrl/Cmd+B opens "add snippet".
         *
         * Note the trade-off: in a plain readline, ^B is backward-char. The
         * shortcut is a user requirement, and it is only claimed while the panel
         * is wired (`onQuickAddSnippet` present) — the terminal's own Ctrl+F etc.
         * stay untouched because they go through xterm's keymap, not here.
         */
        if (
          e.type === 'keydown'
          && (e.ctrlKey || e.metaKey)
          && !e.shiftKey
          && !e.altKey
          && (e.key === 'b' || e.key === 'B')
          && propsRef.current.onQuickAddSnippet !== undefined
        ) {
          e.preventDefault()
          const selection = term.getSelection()
          propsRef.current.onQuickAddSnippet({
            ...(selection !== '' ? { selection } : {}),
            ...(inputLine !== '' ? { line: inputLine } : {}),
          })
          return false
        }
        // Ctrl/Cmd+F opens the in-terminal find bar (consumed here so the
        // shell never sees a stray ^F). A live selection pre-fills the query
        // (first line only — xterm matches within a row), like FindWidget.
        if (
          e.type === 'keydown'
          && (e.ctrlKey || e.metaKey)
          && !e.altKey
          && (e.key === 'f' || e.key === 'F')
        ) {
          e.preventDefault()
          // Open FIRST, search second: a throwing findNext must never be able
          // to wedge the bar shut (it did exactly that before runFind existed).
          setFindOpen(true)
          const picked = term.getSelection().split('\n')[0]?.trim() ?? ''
          const initial = picked !== '' ? picked : findQueryRef.current
          if (initial !== '') {
            findQueryRef.current = initial
            setFindQuery(initial)
            runFind(() => { search?.findNext(initial, TERM_SEARCH_OPTIONS) })
          }
          return false
        }
        return true
      }
      if (chord === 'copy-interrupt') {
        // Ctrl+C: with a selection the convention is COPY (never SIGINT); without
        // one the key falls through so the remote shell interrupts as usual.
        if (!term.hasSelection()) return true
        e.preventDefault()
        doCopy(false)
        return false
      }
      if (chord === 'paste') {
        // Explicit paste chord: insert ONCE through the Clipboard API and swallow
        // the browser's native delivery for this gesture (some hosts ignore the
        // keydown preventDefault and paste again).
        e.preventDefault()
        suppressNativePasteUntil = Date.now() + 600
        doPaste()
        return false
      }
      if (chord === 'paste-native') {
        // Plain Ctrl+V: the browser's native paste is the primary path; when the
        // host swallows it, the watcher falls back to the Clipboard API.
        pasteFallback.arm()
        return true
      }
      // Copy: with nothing selected the key belongs to the terminal/browser.
      if (!term.hasSelection()) return true
      e.preventDefault()
      doCopy(false)
      return false
    })
    const onContextMenu = (e: MouseEvent): void => {
      e.preventDefault()
      const hasSelection = term.hasSelection()
      const entries: MenuEntry[] = [
        {
          label: tRef.current('term.copy'),
          disabled: terminalMenuState({ hasSelection }).copyDisabled,
          onSelect: () => { doCopy(false); if (propsRef.current.focused !== false) term.focus() },
        },
        { label: tRef.current('term.paste'), onSelect: () => { doPaste(); if (propsRef.current.focused !== false) term.focus() } },
        { label: tRef.current('term.selectAll'), separated: true, onSelect: () => { term.selectAll(); if (propsRef.current.focused !== false) term.focus() } },
      ]
      openMenuRef.current(e.clientX, e.clientY, entries)
    }
    host.addEventListener('contextmenu', onContextMenu)

    // Mount-time focus only for the focused pane: in a split layout the
    // unfocused panes mount too, and they must not steal the keyboard.
    if (propsRef.current.focused !== false) term.focus()
    return () => {
      liveRef.current = undefined
      termRef.current = undefined
      searchRef.current = undefined
      searchResults?.dispose()
      propsRef.current.onRegisterCopyAll?.(undefined)
      unsubscribeFontSize()
      unflip()
      unregisterPaste()
      linkRegistration.dispose()
      osc7.dispose()
      window.clearTimeout(timer)
      window.removeEventListener('resize', onWindowResize)
      host.removeEventListener('paste', onPasteEvent, true)
      host.removeEventListener('contextmenu', onContextMenu)
      resizeObserver.disconnect()
      try {
        ws.close()
      } catch {
        // Teardown is best-effort: the resource is going away either way.
      }
      term.dispose()
    }
    // Mount-once: the parent remounts (key) to reconnect or switch sessions.
  }, [])

  return (
    // minHeight 0 (was 200): in a short split pane a 200px floor pushed the
    // bottom lines out of the overflow-hidden container. An unlaid-out host
    // is already guarded by pushSize's <20px check.
    <div style={{ position: 'relative', height: '100%', minHeight: 0 }}>
      <div ref={hostRef} style={{ height: '100%' }} />
      {findOpen && (
        <div className="rvs-find" role="search">
          <input
            ref={findInputRef}
            className="rvs-find-input"
            placeholder={props.t('find.placeholder')}
            value={findQuery}
            spellCheck={false}
            onChange={(event) => {
              const query = event.target.value
              findQueryRef.current = query
              setFindQuery(query)
              if (query === '') {
                setFindCount({ index: -1, total: 0 })
                try {
                  searchRef.current?.clearDecorations()
                } catch {
                  // Search addon already disposed with the terminal.
                }
                return
              }
              runFind(() => { searchRef.current?.findNext(query, TERM_SEARCH_OPTIONS) })
            }}
            onKeyDown={(event) => {
              // Same IME guard as the editor's FindWidget: an IME candidate
              // window uses Enter to pick a character and Escape to drop it.
              // Acting on them would seek to a half-composed query or close
              // the bar mid-composition, and preventDefault here can swallow
              // the candidate commit. `isComposing` is the platform-agnostic
              // signal; `keyCode === 229` is the fallback for engines that
              // dispatch compositionend before this keydown (Chrome), so one
              // Enter cannot seek twice.
              event.stopPropagation()
              if (event.nativeEvent.isComposing === true || event.nativeEvent.keyCode === 229) return
              if (event.key === 'Enter') {
                event.preventDefault()
                seekFind(!event.shiftKey)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                closeFind()
              } else if ((event.ctrlKey || event.metaKey) && (event.key === 'f' || event.key === 'F')) {
                // Ctrl+F while the bar is focused: re-select the query.
                event.preventDefault()
                event.currentTarget.select()
              }
            }}
          />
          <span className={findQuery !== '' && findCount.total === 0 ? 'rvs-find-count none' : 'rvs-find-count'}>
            {findQuery === ''
              ? ''
              : findCount.total === 0
                ? props.t('find.noResults')
                : `${findCount.index >= 0 ? findCount.index + 1 : findCount.total}/${findCount.total}`}
          </span>
          <IconButton title={props.t('find.prev')} onClick={() => seekFind(false)}>
            <span style={{ fontSize: 13 }}>↑</span>
          </IconButton>
          <IconButton title={props.t('find.next')} onClick={() => seekFind(true)}>
            <span style={{ fontSize: 13 }}>↓</span>
          </IconButton>
          <IconButton title={props.t('find.close')} onClick={closeFind}>
            <IconClose size={11} />
          </IconButton>
        </div>
      )}
      {menu.menu !== undefined && (
        <ContextMenu x={menu.menu.x} y={menu.menu.y} entries={menu.menu.entries} onClose={menu.close} />
      )}
    </div>
  )
}
