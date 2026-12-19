/**
 * xterm.js wrapper over the /api/dsh-remote/terminal WebSocket. Mount-once;
 * the parent remounts (key) to (re)connect. Reports the server session id
 * for refresh-safe reattach and the exit state for the view chrome.
 */
import '@xterm/xterm/css/xterm.css';
import { type ReactNode } from 'react';
export declare function XTerm(props: {
    wsUrl: string;
    onReady: (id: string) => void;
    onExit: (code: number | null, message?: string) => void;
    fontFamily?: string;
    /** When the parent sub-tab hides/shows this view without unmounting. */
    visible?: boolean;
    /**
     * The pane the user is interacting with. In split layouts several panes are
     * visible at once, so visibility alone must not focus: only the focused pane
     * takes keyboard focus, the others just refit around their new size.
     * Absent = focused (the single-pane case this grew from).
     */
    focused?: boolean;
    /**
     * Line typed into the fresh shell once its PTY reports ready (a menu entry's
     * `cd`). Sent ONCE per mount. The parent passes this only when the tab has
     * no known session id (a fresh shell): a reattach remount receives none,
     * so the line can never re-run inside a live shell whose cwd has moved.
     */
    initialInput?: string;
    /** Translator for the right-click menu (copy / paste / select all). */
    t: (key: string) => string;
    /** Tab identity, used by the snippet panel to target THIS terminal. */
    tabId: string;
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
    onQuickAddSnippet?: (draft: {
        selection?: string;
        line?: string;
    }) => void;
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
    onRegisterCopyAll?: (fn: (() => string) | undefined) => void;
    /**
     * Remote home directory of this tab's host, when known.
     *
     * Used to resolve a `~/x` token printed by the shell. The SSH user's home is
     * the only honest source — the terminal protocol carries no home directory.
     */
    home?: string;
    /**
     * Ctrl/Cmd + click on a path printed in the terminal.
     *
     * Receives the path AS PRINTED plus the hints that make sense of a relative
     * one: the shell's cwd when it reports it (OSC 7) and the remote home.
     */
    onPathClick?: (token: string, context: {
        cwd?: string;
        home?: string;
    }) => void;
}): ReactNode;
