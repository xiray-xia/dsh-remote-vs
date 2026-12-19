export interface ContentSearchOptions {
    /** Regex (ERE) instead of a literal substring. */
    regex: boolean;
    /** Case-sensitive match (grep defaults to sensitive; the UI defaults to off). */
    caseSensitive: boolean;
    /** Match whole words only. */
    wholeWord: boolean;
    /** Maximum result lines returned (a `head` cap, plus a truncation marker). */
    maxResults: number;
    /** Per-line character cap: a minified file must not carry megabytes of one line. */
    /**
     * Honour the repository's ignore files (`.gitignore`, `.ignore`).
     *
     * ON by default, which is what keeps build output and vendored trees out of an
     * interactive search. Turning it OFF passes `--no-ignore` to `rg` so an
     * ignored file can still be found (the reason someone asks for this at all).
     *
     * `grep` has no ignore-file concept, so the fallback branch behaves the same
     * either way — stated here because "the toggle does nothing on that host" must
     * not look like a bug later.
     */
    respectGitignore: boolean;
    /**
     * Extra EXCLUSION patterns (globs such as `*.min.js` or `vendor`).
     *
     * Applied on top of {@link PRUNE_DIRS}: those are always pruned, these are the
     * user's own. Each entry is quoted before it reaches the shell.
     */
    excludes: readonly string[];
    /**
     * Workspace root, used to turn an ABSOLUTE exclusion pattern into the
     * workspace-relative spelling `rg` can anchor (see {@link excludeGlobFor}).
     *
     * Optional: without it, absolute patterns are dropped as unusable rather than
     * emitted in a form that matches nothing.
     */
    workspaceRoot?: string;
    maxLineChars: number;
    /** Extra directory names to prune. */
    prune?: readonly string[];
}
export declare const DEFAULT_CONTENT_OPTIONS: ContentSearchOptions;
/**
 * Columns/bytes the per-line `cut` must allow for `path\0line:text`.
 *
 * The old cap (`lineChars + 1` on the WHOLE line) counted the path, NUL and
 * line number against the visible text budget: a 21-byte path left ~480
 * characters, a 33-byte one ~470, and the parser could never see a text longer
 * than the declared cap, so `linesClipped` stayed false while lines were cut
 * (D4-N4 follow-up, overall audit N1). Budget for the worst-case POSIX pathname
 * (PATH_MAX 4096 bytes), the small line-number prefix, and four UTF-8 bytes
 * for every code point the text cap may keep plus one sentinel code point.
 *
 * GNU `cut -c` counts BYTES even in UTF-8 locales; BSD `cut -c` counts
 * characters. Both are safe here: the budget is an upper bound on bytes, so a
 * character-counting cut keeps even more, and `parseContentHits` applies the
 * real cap to the decoded text by code point. A line whose text exceeds the
 * cap therefore always arrives with more than `lineChars` code points (no
 * matter how long the path is, up to PATH_MAX), while a line within the cap
 * arrives whole. The sentinel code point is what turns "at the cap" into a
 * true (unclipped) line and "one past" into a detected clip, without relying
 * on a column boundary that a multibyte character could straddle.
 */
export declare function contentLineCutColumns(lineChars: number): number;
/** Most exclusion patterns one search may carry (a wall of globs is a mistake). */
export declare const MAX_EXCLUDE_PATTERNS = 32;
/** Longest single exclusion pattern accepted. */
export declare const MAX_EXCLUDE_PATTERN_LENGTH = 200;
/**
 * Parse the exclude field into clean glob patterns.
 *
 * One line in the UI, comma or whitespace separated (`*.min.js, vendor`). The
 * returned list is safe to quote and hand to both tools:
 * - a leading `!` is stripped, because every entry here EXCLUDES by definition
 *   and `rg -g '!!x'` would silently match nothing;
 * - control characters are refused by dropping the entry (a newline would split
 *   the pattern into a second, unintended one);
 * - duplicates collapse, order is kept (stable for the persisted preference),
 *   and both the count and the length are capped.
 */
export declare function parseExcludeList(raw: string): string[];
/** Render the persisted patterns back into the single input line. */
export declare function formatExcludeList(patterns: readonly string[]): string;
/**
 * Render one exclusion pattern as the glob `rg` actually needs.
 *
 * The measured rules (rg 15.2.0, and the reason the reported bug happened):
 *
 * 1. There is NO `cd` into the scope — `contentSearchCommand` passes an ABSOLUTE
 *    directory argument, and the remote shell's cwd is the login home. So `rg`
 *    prints ABSOLUTE paths, and a glob is matched against that spelling.
 * 2. A glob WITHOUT `/` is matched against the basename at any depth, which is
 *    why a bare `base` excludes every `base` directory (and the user's
 *    `v_sys/frameworks/base` — a multi-segment relative path — matched nothing).
 * 3. A relative multi-segment glob must therefore carry a leading double-star anchor:
 *    `**` + `/` + `base/services` excludes it; without the anchor it does not. (A trailing
 *    is NOT the fix: `base/**` excludes nothing either.)
 * 4. Absolute patterns did not match on Windows in my measurements, so nothing
 *    is emitted in absolute form: an absolute pattern inside the workspace is
 *    first converted to workspace-relative, then anchored like any other.
 *
 * The consequence is that a pattern matches that path SUFFIX anywhere in the
 * tree, not only under one scope. That is deliberate: it is the only spelling
 * both tools' glob engines honour, and the alternative (silently excluding
 * nothing) is exactly the defect being fixed.
 *
 * @returns the glob to hand to `rg`, or `undefined` when the pattern cannot be
 *   expressed (an absolute path outside the workspace never matches a search
 *   that runs inside it).
 */
export declare function excludeGlobFor(pattern: string, workspaceRoot: string): string | undefined;
/**
 * The `grep` fallback's flags for one exclusion pattern.
 *
 * `grep` has no concept of a path-anchored exclusion: `--exclude-dir` compares
 * DIRECTORY BASENAMES, and `--exclude` compares FILE basenames. A multi-segment
 * pattern therefore cannot be honoured and returns `[]` — the caller reports the
 * limitation instead of pretending (excluding every folder that shares the last
 * segment would hide files the user asked to search).
 */
export declare function grepExcludeFlags(pattern: string): string[];
/**
 * The patterns the `grep` fallback cannot honour.
 *
 * Judged by what they become for `rg`: anything path-shaped needs the leading
 * double-star anchor, which `grep` cannot express. The UI reports the count so a
 * fallback host does not silently apply a shorter exclusion list than the field
 * shows.
 */
export declare function unsupportedForGrep(patterns: readonly string[], workspaceRoot: string): string[];
/**
 * Resolve what the user typed in the "范围" field into an absolute scope.
 *
 * The field is a DRAFT in the UI (typing re-derived the value on every keystroke
 * and the cursor jumped, so the box could not be typed into at all — the
 * reported bug). Committing happens on Enter/blur and goes through this function:
 * - empty (or the root itself) means "the whole workspace" (`''`);
 * - a relative entry is joined to the workspace root;
 * - an entry outside the workspace is REFUSED (`undefined`): the tree cannot
 *   search another host's path, and silently clamping it to the root would run
 *   the query somewhere the user did not ask for.
 *
 * @returns the absolute scope, or `undefined` when the input must be rejected.
 */
export declare function resolveScopeInput(raw: string, root: string): string | undefined;
/** Assert a search query (printable, bounded, no NUL/newline). */
export declare function assertQuery(query: string): string;
/**
 * Recursive content search under one absolute remote directory: `rg` when the
 * host has it, `grep -r` when it does not.
 *
 * Measured on a monorepo of a few million files (two kernel source trees among
 * them): the `grep` form was still running when a 300 s timeout killed it, while
 * the same query scoped to one subtree answers in milliseconds — on a tree that
 * size the SCOPE matters more than the tool, but rg is the faster one, so it is
 * preferred, with the previous grep command kept verbatim as the fallback so
 * behaviour can never get worse than today.
 *
 * Two deliberate differences on the rg path:
 *   - it honours .gitignore (grep never did), which is what keeps build outputs
 *     and kernel artifacts out of an interactive search — the same default VS
 *     Code ships, and the reason `--no-ignore` is NOT passed here;
 *   - `--hidden` keeps dotfiles searchable (`.github/workflows/*.yml`), with
 *     `.git` excluded explicitly so `--hidden` cannot walk a nested repository.
 *
 * The output SHAPE is identical either way (`path\0line:text`, verified byte for
 * byte against both tools on a real host), so `parseContentHits` is unchanged.
 *
 * `--null` puts a NUL between the path and the `line:text` half so a path
 * containing `:` still parses; `cut` bounds each line and `head` bounds the
 * result count (asked for one more than the cap so "truncated" is detectable).
 * The `cut` width is {@link contentLineCutColumns}, NOT `lineChars + 1`: the
 * path prefix precedes the text on the wire, so cutting `lineChars + 1`
 * columns from the whole line let the path eat into the visible cap (D4-N4
 * follow-up). The parser enforces the real per-text cap.
 */
export declare function contentSearchCommand(dir: string, query: string, options?: ContentSearchOptions): string;
/** Which tool ran, from the stderr marker; `undefined` when it was not reported. */
export declare function searchToolFromStderr(stderr: string): 'rg' | 'grep' | undefined;
/** Stderr with the tool marker removed (it is protocol, not prose for the user). */
export declare function stripSearchToolMarker(stderr: string): string;
/** One content-search hit. */
export interface ContentHit {
    /** Absolute remote path. */
    path: string;
    /** 1-based line number. */
    line: number;
    /** The matching line (possibly truncated by the per-line cap). */
    text: string;
}
export interface ContentSearchResult {
    hits: ContentHit[];
    /** True when the result cap cut the listing short. */
    truncated: boolean;
    /** True when the per-line cap truncated at least one line. */
    linesClipped: boolean;
}
/**
 * Parse the NUL-separated grep output (tolerating a fallback colon format).
 *
 * `maxLineChars` is the visible per-text cap, applied HERE to the decoded text
 * of every hit (the command's `cut` only bounds the wire with enough headroom
 * for the path prefix; see {@link contentLineCutColumns}). `linesClipped` is
 * therefore true exactly when at least one hit's text held more than
 * `maxLineChars` code points before trimming — independent of path length and
 * of how many bytes CJK/emoji take.
 */
export declare function parseContentHits(stdout: string, maxResults?: number, maxLineChars?: number): ContentSearchResult;
/** Group hits by file for display (keeps hit order). */
export declare function groupHits(hits: readonly ContentHit[]): {
    path: string;
    hits: ContentHit[];
}[];
/**
 * Split a line around every match of the query, for highlighting.
 * A regex that does not compile degrades to a literal match.
 *
 * `compiled` is for callers that split MANY lines with one query: compiling a
 * `RegExp` per call costs a few microseconds, which is invisible for one line
 * and adds up to milliseconds for the up-to-400 result rows a content search
 * renders. Pass the same pattern the flags describe (`g`/`gi`, regex mode); a
 * caller that passes nothing keeps the old behaviour.
 */
export declare function splitMatches(text: string, query: string, regex: boolean, caseSensitive: boolean, compiled?: RegExp | null): {
    text: string;
    hit: boolean;
}[];
