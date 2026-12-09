/**
 * The window-level Ctrl/Cmd+S shortcut.
 *
 * `CodeEditor` owns that keystroke only while its CodeMirror view has focus (the
 * editor's keymap), so after clicking the tab strip, the info row, the find box
 * or any sidebar panel the very same keystroke did nothing at all — silently,
 * while the UI advertises Ctrl+S as the save key (the save button's title and
 * the empty-pane hint). A missed save is invisible until the tab is closed.
 *
 * Two rules make a global listener safe here:
 *
 *  - BUBBLE phase plus `defaultPrevented`: CodeMirror handles its own keydown
 *    first and calls `preventDefault()` when a keymap binding matches (its event
 *    dispatch does exactly that), so this listener must step aside then — one
 *    press may never save twice.
 *  - the CALLER decides what "save" means: `resolve()` returns undefined when the
 *    surface on screen has nothing of ours to save (a diff tab is `DiffView`'s own
 *    contract, a themed dialog owns its input, a terminal owns its keys).
 *
 * Contract boundary (audit SHOULD-1): these window listeners deliberately
 * register NOTHING with the host shortcut registry, and that is a settled
 * decision, not an oversight. The host's editable-command API
 * (`ctx.shortcuts.register()` in `@deepseek-ai/dsh-client-shortcuts`) rejects
 * browser-reserved combinations on the Web runtime — its Web binding whitelist
 * admits no primary-only `KeyS`/`KeyP` and no `Alt+O` — so registering Ctrl+S /
 * Ctrl+P there either throws at registration time or forces different keys on
 * Web than the ones this UI advertises; neither is behaviour-equivalent. The
 * fixed-command face (`registerFixed` + `observeFixedInput`) keeps the keys but
 * has no resolver, no modal identity for the non-modal-menu exception below,
 * and no answer to several mounted panes, so the arbitration here would still
 * be hand-written — only the transport would change, at the price of a hard
 * dependency on a service this plugin's manifest does not declare. Until the
 * host admits these bindings, the contract stays: bubble phase,
 * `defaultPrevented` yield, modal-layer gate, foreign-target yield, the
 * terminal keeps its keys, one listener, newest surface wins. The known,
 * accepted gap is discoverability/rebinding in the host's shortcut settings.
 *
 * Dependency-free on purpose (no React, no CodeMirror): the gate drives it with
 * real `KeyboardEvent`s in jsdom, so the rule is testable without mounting the
 * whole editor.
 */
/** The fields `isSaveShortcut` reads — a structural type keeps it testable. */
export interface SaveShortcutEvent {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    isComposing?: boolean | undefined;
    /** Legacy IME marker (229 while composing; covers engines/timings that lose `isComposing`). */
    keyCode?: number | undefined;
    defaultPrevented: boolean;
    target: EventTarget | null;
}
/**
 * Areas where Ctrl+S belongs to somebody else.
 *
 * A terminal (xterm) forwards keys to the remote shell and a themed dialog's
 * input is mid-edit; hijacking the key there would be a surprise, and for the
 * shell it would also steal a control character (`^S`).
 *
 * Exported so the plugin's OTHER window-level shortcut (Ctrl+P in `RemoteRoot`)
 * draws the same line instead of re-inventing a narrower one — it used to
 * exclude only `.xterm` and hijacked the host's chat composer.
 */
export declare const FOREIGN_TARGET = ".xterm, textarea, input, [contenteditable=\"true\"]";
/**
 * Is this the save shortcut this module should act on?
 *
 * Pure: the caller passes the event's fields, so the gate can pin every rule
 * without a DOM.
 */
export declare function isSaveShortcut(event: SaveShortcutEvent): boolean;
/** A registered save target: `undefined` = this surface has nothing to save. */
export type SaveShortcutResolver = () => (() => void) | undefined;
/**
 * Is a modal layer (host approval / settings, our own dialog, an open menu) on
 * screen right now?
 *
 * Called from the DOM listener entry points only: `isSaveShortcut` stays a pure
 * predicate on the event. Without it Ctrl+S silently saved the remote file
 * underneath a pending host approval dialog — a write the user never confirmed.
 */
export declare function isModalLayerOpen(): boolean;
/**
 * Install the window-level save shortcut for one surface.
 *
 * Re-entrant by design: the FIRST call installs the one window listener, later
 * calls only register their resolver (no second listener), and the last disposer
 * removes it.
 *
 * @param resolve - What to save RIGHT NOW; return the save action, or undefined
 *   when this surface is not ours to save. Called once per candidate keypress, so
 *   it always sees the current state.
 * @returns the disposer (unregisters this resolver; removes the listener when the
 *   last surface is gone).
 */
export declare function installSaveShortcut(resolve: SaveShortcutResolver): () => void;
