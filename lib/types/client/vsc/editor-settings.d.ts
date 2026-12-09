/**
 * Editor view preferences (word wrap + font size), shared by every surface that
 * shows the editor (the sidebar pane, the conversation-view tab, the floating
 * window).
 *
 * Module-level, React/DOM-free on purpose: those three surfaces are three
 * different React trees, so React state cannot carry "I made the font bigger in
 * the floating window, dock it and the sidebar must show the same size" — which
 * is the whole point (it is ONE editor, only its mount changes).
 *
 * The pure parse/serialize half is exported because the self-check harness
 * imports this module in Node: it must not read localStorage at module load
 * (private mode throws on `getItem`).
 */
/** One shared view preference set. */
export interface EditorSettings {
    /** Soft wrap the long lines. */
    wrap: boolean;
    /** Editor type size in px (0.5 px steps are legal). */
    fontSize: number;
}
/** localStorage key: ONE JSON object, so the two fields cannot drift apart. */
export declare const EDITOR_SETTINGS_KEY = "dsh-remote-vs.editor.settings";
/** Legal font-size range, shared with the floating window's Ctrl+wheel zoom. */
export declare const FONT_MIN = 9;
export declare const FONT_MAX = 28;
export declare const FONT_STEP = 1;
/** Defaults used before anything was stored (matches the theme's 13px fallback). */
export declare const DEFAULT_EDITOR_SETTINGS: EditorSettings;
/** Clamp any input to a legal font size; non-numbers answer undefined. */
export declare function parseFontSize(value: unknown): number | undefined;
/** One zoom step (-1 = smaller, +1 = bigger), already clamped. */
export declare function stepFontSize(size: number, direction: -1 | 1): number;
/**
 * Parse the persisted JSON.
 *
 * Anything damaged (not JSON, not an object, wrong field types) falls back to
 * the defaults: this data only affects presentation, and a dirty localStorage
 * entry must never keep the page from starting.
 */
export declare function parseEditorSettings(raw: string | null | undefined): EditorSettings;
/** Serialize only the known fields (never whatever else the caller passed). */
export declare function serializeEditorSettings(settings: EditorSettings): string;
/** One lazy localStorage-backed module store (snapshot + subscribe + persist). */
export interface LocalStore<T> {
    /** Current snapshot (identity-stable while unchanged, safe for useSyncExternalStore). */
    snapshot(): T;
    /** Subscribe to changes; returns the unsubscribe. */
    subscribe(listener: () => void): () => void;
    /** Replace the value, persist it, and notify (the "did it change" check is the caller's). */
    set(value: T): void;
    /** Replace the value and drop every listener, without persisting or notifying (test seam). */
    reset(value: T): void;
}
/**
 * The settings-store scaffold every persisted client preference shares: a lazy
 * `localStorage` read through `parse`, a guarded write through `serialize`,
 * and a listener set whose broken member cannot starve the others. Storage
 * failures (private mode / disabled storage) degrade to `defaults` for the
 * session instead of throwing at page start.
 */
export declare function createLocalStore<T>(key: string, parse: (raw: string | null | undefined) => T, serialize: (value: T) => string, defaults: T): LocalStore<T>;
/** Current snapshot (identity-stable while unchanged, safe for useSyncExternalStore). */
export declare function editorSettingsSnapshot(): EditorSettings;
/** Subscribe to preference changes; returns the unsubscribe. */
export declare function subscribeEditorSettings(listener: () => void): () => void;
/**
 * Change one preference and persist it.
 *
 * Illegal values (out-of-range size) are clamped BEFORE the "did it change"
 * comparison: without that, every click on a "+" already at the cap would
 * re-render all three surfaces for nothing.
 */
export declare function updateEditorSettings(patch: Partial<EditorSettings>): void;
