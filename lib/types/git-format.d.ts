/**
 * Shared git helpers: shell-safe command builders + output parsers. Pure
 * functions, zero dependencies — imported by the browser half (git over the
 * existing exec route) and reusable by any host-side caller.
 */
import type { GitBranch, GitCommit, GitShow, GitStatus } from './protocol.ts';
/** Maximum commits per log call. */
export declare const GIT_LOG_MAX = 200;
/** Wrap a value for POSIX sh single-quote context. */
export declare function shQuote(value: string): string;
/** Assert an absolute POSIX path (no shell escapes possible after shQuote). */
export declare function assertRemoteDir(path: string): string;
/** Assert a safe git ref/branch/hash (strict charset, no shell metachars). */
export declare function assertRef(ref: string): string;
/** Branch + porcelain status in one call. */
export declare function statusCommand(workdir: string): string;
/**
 * Structured log for the graph renderer.
 *
 * `skip` is the raw offset of the page being read (`--skip=`): the history
 * panel reads the newest page first, then pages in older commits as the user
 * scrolls to the end, instead of stopping at the first page forever. A
 * non-positive or non-finite offset emits no `--skip` at all, so the plain
 * first-page command stays byte-identical to what it was before paging.
 */
export declare function logCommand(workdir: string, max: number, branch?: string, skip?: number): string;
/** Local branch list. */
export declare function branchesCommand(workdir: string): string;
/** Full message of one commit. */
export declare function messageCommand(workdir: string, ref: string): string;
/** Diffstat of one commit. */
export declare function statCommand(workdir: string, ref: string): string;
/** True when stderr reports a non-repository / missing git. */
export declare function gitFailed(stderr: string): string | undefined;
/**
 * Parse the `-b` header line of `status --porcelain=v1`.
 *
 * The branch name runs up to the first whitespace or the `...` upstream
 * separator — NOT through a character class that excludes dots. `release.1.2026`,
 * `v1.2.3` and `feature/x.y` are ordinary branch names, and stopping at the
 * first `.` also left the `...upstream` part and the `[ahead/behind]` block
 * unmatched, so ahead/behind silently stayed 0 for those branches.
 *
 * Shapes git emits (all of them are covered here):
 *   ## main
 *   ## main...origin/main
 *   ## main...origin/main [ahead 1, behind 2]
 *   ## main...origin/main [gone]
 *   ## HEAD (no branch)          (detached HEAD)
 *   ## No commits yet on master  (empty repository)
 */
export declare function parseStatusHead(head: string): {
    branch: string;
    detached: boolean;
    ahead: number;
    behind: number;
};
/**
 * Reverse git's C-style quoting of one porcelain path.
 *
 * `git status --porcelain` (without `-z`) quotes any path containing whitespace,
 * a quote, a backslash or a control character, and escapes the specials inside:
 * `"a\"b.txt"`, `"plain space.txt"`, `"ctl\001name.txt"`. Passing that field on
 * as if it were the path made every such file unusable in the SCM panel
 * (open/diff/stage asked for a literal filename with quotes in it) — and a space
 * in a name is common, not an exotic edge (2026-10 audit, A18-b).
 *
 * Unquoted input is returned unchanged. Octal escapes are decoded as BYTES and
 * only then interpreted as UTF-8: a multi-byte character can arrive as several
 * `\NNN` escapes and failing to group them would corrupt it.
 */
export declare function unquoteGitPath(path: string): string;
/** Parse `status --porcelain=v1 -b` into branch + file rows. */
export declare function parseStatus(stdout: string): GitStatus;
/** Parse the \x1f/\x1e log format into commits. */
export declare function parseLog(stdout: string): GitCommit[];
/**
 * Append one older log page to the commits already on screen, dropping any
 * hash that is already there.
 *
 * Pages are read by raw offset (`--skip=`), so a commit landing between two
 * page reads shifts the window and the boundary commit arrives twice; the
 * dedupe keeps the row order (and the React key) stable. The caller tracks
 * the raw offset separately — this list's length is NOT that offset once a
 * duplicate was dropped.
 */
export declare function appendLogPage(existing: readonly GitCommit[], page: readonly GitCommit[]): GitCommit[];
/**
 * Merge a refreshed first page into a list that was already paged deeper.
 *
 * When the fresh page is hash-for-hash the prefix of the list on screen, HEAD
 * has not moved since those rows were read, so the older tail is still the
 * continuation of the same log and stays (a plain replace would throw away
 * every page the user scrolled in). Any head movement breaks the prefix and
 * the fresh page wins outright — splicing a moved head onto an old tail
 * could interleave branch commits in the wrong topo order.
 */
export declare function mergeLogRefresh(fresh: readonly GitCommit[], existing: readonly GitCommit[]): GitCommit[];
/** Parse for-each-ref branch lines. */
export declare function parseBranches(stdout: string, current: string): GitBranch[];
/** Split a raw `%B` message into its subject line and the body below it. */
export declare function parseMessage(text: string): {
    subject: string;
    body: string;
};
/** Assemble commit detail from message + stat outputs. */
export declare function parseShow(hash: string, message: string, stat: string): GitShow;
