/** One shared terminal view preference set. */
export interface TerminalSettings {
    /** Terminal type size in px (0.5 px steps are legal). */
    fontSize: number;
}
/** localStorage key: ONE JSON object, so future fields cannot drift apart. */
export declare const TERMINAL_SETTINGS_KEY = "dsh-remote-vs.term.settings";
/** The size terminal output looked right at before anyone changed it. */
export declare const DEFAULT_TERMINAL_SETTINGS: TerminalSettings;
/**
 * Parse the persisted JSON.
 *
 * Anything damaged (not JSON, not an object, wrong field types) falls back to
 * the defaults: this data only affects presentation, and a dirty localStorage
 * entry must never keep the page from starting.
 */
export declare function parseTerminalSettings(raw: string | null | undefined): TerminalSettings;
/** Serialize only the known fields (never whatever else the caller passed). */
export declare function serializeTerminalSettings(settings: TerminalSettings): string;
/** Current snapshot (identity-stable while unchanged, safe for useSyncExternalStore). */
export declare function terminalSettingsSnapshot(): TerminalSettings;
/** Subscribe to preference changes; returns the unsubscribe. */
export declare function subscribeTerminalSettings(listener: () => void): () => void;
/**
 * Change the terminal font size and persist it.
 *
 * The new size is clamped BEFORE the "did it change" comparison: without that,
 * every click on a "+" already at the cap would re-render every mounted terminal
 * (and re-fit its PTY) for nothing.
 */
export declare function updateTerminalSettings(patch: Partial<TerminalSettings>): void;
/** One zoom step from the CURRENT stored size, already clamped. */
export declare function stepTerminalFontSize(direction: -1 | 1): number;
