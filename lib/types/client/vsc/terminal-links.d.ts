/**
 * Terminal path links: find path-like tokens in a terminal line and turn them
 * into absolute remote paths (pure, no xterm/DOM).
 *
 * The terminal prints paths constantly (compiler errors, `ls`, `grep`, logs) and
 * the tree already knows how to reveal a folder over SFTP, so the missing piece
 * is only "which text is a path, and what absolute path does it mean". Both
 * questions are decided here; the xterm link provider and the store action are
 * thin wiring on top.
 *
 * Scope decisions (kept deliberately conservative — a wrong jump is worse than a
 * missing one):
 *  - absolute (`/opt/src/a.c`), home-relative (`~/build.log`) and relative
 *    tokens that contain a `/` (`v_sys/system/core.c`) are offered;
 *  - a `:line` / `:line:col` suffix is stripped (`src/a.ts:12:5` → `src/a.ts`);
 *  - URLs, flags (`--opt/x`) and pure numbers are not links;
 *  - a line the terminal WRAPPED is read as one logical line (a long path spans
 *    several buffer rows, and the click must still mean the whole path);
 *  - resolution never guesses silently: it returns a CANDIDATE list, and the
 *    caller validates each candidate against the host before acting.
 */
/** One path-looking range inside a terminal line. */
export interface TerminalPathToken {
    /** 0-based index of the first character. */
    start: number;
    /** 0-based index of the LAST character (inclusive). */
    end: number;
    /** The path itself, with any `:line(:col)` suffix removed. */
    path: string;
}
/** One PHYSICAL buffer row of a logical terminal line (xterm wraps long output). */
export interface TerminalRow {
    /** 0-based buffer line number of the row. */
    line: number;
    /** The row's text, with its trailing blanks already trimmed. */
    text: string;
}
/** One clickable piece of a path: the part of it that sits on ONE physical row. */
export interface TerminalPathLink {
    /** The whole path, even when xterm split it over several rows. */
    path: string;
    /** 0-based buffer line number of the piece. */
    line: number;
    /** 0-based column of the piece's first character inside that row. */
    start: number;
    /** 0-based column of the piece's LAST character (inclusive). */
    end: number;
}
/**
 * The parts of xterm's buffer/line API this module needs, stated structurally so
 * the wrapping rules stay testable without a terminal (xterm's own `IBuffer`
 * satisfies it).
 */
export interface TerminalBufferLike {
    /** Number of buffer lines (scrollback included). */
    readonly length: number;
    getLine(index: number): {
        readonly isWrapped: boolean;
        translateToString(trimRight?: boolean): string;
    } | undefined;
}
/** Everything {@link resolutionCandidates} may use to anchor a relative token. */
export interface PathResolutionContext {
    /** Remote home directory, when knowable (derived from the SSH user). */
    home?: string;
    /** Shell working directory, when the shell reports it (OSC 7). */
    cwd?: string;
    /** Remote workspace roots on this host, most specific first. */
    roots?: readonly string[];
}
/** Collapse `//`, resolve `.`/`..` and drop a trailing slash (POSIX semantics). */
export declare function normalizeRemotePath(path: string): string;
/** Join a base directory and a relative token (POSIX, no trailing slash). */
export declare function joinRemotePath(base: string, token: string): string;
/** The parent directory of an absolute path (`/a/b/c` → `/a/b`; `/a` → `/`). */
export declare function parentDirectoryOf(path: string): string;
/** Whether `path` is `root` itself or lives under it. */
export declare function isWithinRoot(path: string, root: string): boolean;
/**
 * Every path-looking token of one terminal line, in order.
 *
 * Trailing sentence punctuation is trimmed rather than excluded beforehand, so
 * `see /opt/src/a.c.` links `a.c`; a location suffix is removed before that trim
 * so `a.c:12` links `a.c` (not `a.c:12`).
 */
export declare function findTerminalPathTokens(text: string): TerminalPathToken[];
/**
 * The physical rows of the LOGICAL line a buffer row belongs to, in order.
 *
 * xterm wraps output wider than the window into several buffer rows and flags
 * every continuation with `isWrapped`; the link provider is asked once per row
 * (`provideLinks(bufferLineNumber)`), so a row in the middle of a wrapped path
 * has to walk BACK to the line's first row before its text means anything.
 * `trimRight` keeps each row's columns aligned with its pieces — trailing
 * blanks are not part of the line, and a continuation row is full-width anyway.
 *
 * @param buffer - the terminal's active buffer (see `TerminalBufferLike`).
 * @param lineNumber - 1-based buffer line number xterm asked about.
 */
export declare function logicalTerminalRows(buffer: TerminalBufferLike, lineNumber: number): TerminalRow[];
/**
 * Path links for one LOGICAL line, split where xterm physically wrapped it.
 *
 * A terminal prints one logical line into several buffer rows when the text is
 * wider than the window, and xterm asks the link provider once per ROW. Reading
 * only the hovered row (what the provider used to do) offered the visible
 * fragment of a long path as a link: `jumpToTerminalPath` then stat'ed a path
 * that does not exist and the click answered "not found" — the wrapped-path bug.
 * Concatenating the rows reconstructs the printed line, so the token IS the path
 * the user sees; each piece keeps its own row and columns so link ranges (and
 * the hover underline) stay on the glyphs that make it up.
 *
 * @param rows - one logical line's physical rows, in printing order (`line` is
 *   the buffer line number; `text` is that row's content, trailing blanks
 *   trimmed). The caller collects them by following xterm's `isWrapped` flags.
 */
export declare function terminalPathLinks(rows: readonly TerminalRow[]): TerminalPathLink[];
/**
 * Absolute candidates for one token, in the order they should be validated.
 *
 * The caller stats each in turn (bounded) and acts on the first hit, which is
 * why the order matters: the shell's reported cwd beats a workspace-root guess,
 * and the home directory is the last resort (most relative paths a shell prints
 * are relative to where the user is).
 */
export declare function resolutionCandidates(token: string, ctx?: PathResolutionContext): string[];
