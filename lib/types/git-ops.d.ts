import type { GitCommitFile, GitRemote, GitStash, GitStatusDetail, UnifiedDiffFile } from './protocol.ts';
/** Byte cap on captured output (protects one exec round trip). */
export declare const GIT_CAP = 2000000;
/** Assert a repo-relative path (no `..`, no leading `/`, no control chars). */
export declare function assertRepoPath(path: string): string;
/** Single-quote one or more asserted repo paths for the command line. */
export declare function relPaths(paths: readonly string[]): string;
/** Assert a `stash@{n}` reference (assertRef rejects braces by design). */
export declare function assertStashRef(ref: string): string;
/** Assert a branch name (same charset as a ref, plus the git branch rules we care about). */
export declare function assertBranchName(name: string): string;
/** Assert a remote name (`origin`, `upstream`, ...). */
export declare function assertRemoteName(name: string): string;
/**
 * Assert a remote URL (anything printable without control characters).
 *
 * Two shapes are refused on top of that: a leading `-` (git would parse the
 * URL as an option once it reaches a command line) and the `ext::`/`fd::`
 * transports, which make the LATER fetch/push execute an arbitrary command
 * on the remote — quoting at `remote add` time cannot contain either.
 */
export declare function assertRemoteUrl(url: string): string;
/**
 * Assert a push refspec (`HEAD:refs/for/master`, `+refs/heads/x:refs/heads/y`).
 *
 * The charset is the union git accepts on the two sides of the optional colon,
 * plus the force marker and the `{}`/`~`/`^`/`*` revision syntax. `assertRef`
 * cannot be reused: it deliberately rejects `:`, and the whole point of a
 * custom refspec is the destination side (Gerrit's `refs/for/<branch>`).
 */
export declare function assertPushRefspec(refspec: string): string;
/** Resolve the enclosing repository root (fails outside a work tree). */
export declare function repoProbeCommand(workdir: string): string;
/**
 * Repository probe that keeps the ANSWER (exit code + both streams) on stdout.
 *
 * `repoProbeCommand` throws the exit code and stderr away — everything that is
 * not a root line reads as "nothing". That is fine for the workspace wizard
 * ("nothing to offer") but not for the SCM panel, where "this is not a
 * repository" and "git could not answer" are DIFFERENT states: the first is a
 * fact that may be cached, the second must keep the last known change list and
 * report the reason. So this command always exits 0 and prints
 *
 *     RVS_RC=<git exit code>
 *     <everything git wrote, stderr merged>
 *
 * `LC_ALL=C` pins git's wording (the client matches `not a git repository`; a
 * localized host would otherwise read as a failure), and merging the streams is
 * what makes that message survive — git writes it to stderr, which the plain
 * probe discards.
 */
export declare function repoProbeDetailCommand(workdir: string): string;
/** Discover repositories under a workspace root (depth-capped). */
export declare function repoDiscoveryCommand(root: string): string;
/**
 * Branch + ahead/behind + every entry with its ignored half, NUL separated.
 *
 * `--untracked-files=normal` (not `all`) is deliberate: an untracked DIRECTORY
 * then arrives as a single `dir/` record instead of every file inside it,
 * which is what keeps this call fast on a remote tree that also contains
 * node_modules or a build output directory. `--ignored=matching` reports
 * ignored paths one level deep for the tree's greying, under the same bound.
 */
export declare function statusDetailCommand(workdir: string): string;
/**
 * Pathspec-limited porcelain status: the SAME `-z` record shape as
 * `statusDetailCommand`, restricted to the given paths.
 *
 * This is the cheap half of a stage/unstage. A full `git status` costs the
 * repository's whole index/worktree walk — minutes on the AOSP monorepo the
 * report came from — while a pathspec-limited call only visits the paths it was
 * given, so its cost tracks the touched paths instead of the repository size.
 * That is what makes it usable as an immediate verification of a local
 * (optimistic) stage.
 *
 * `--untracked-files=no` is deliberate: the untracked walk is the expensive
 * part, and it cannot answer the question this call exists for. Verified
 * against real git — an untracked path yields NO record, a path that just
 * entered the index is reported as `A ` (and a staged rename as `R  new\0old`)
 * — so absence means "not in the index", which is all the caller needs.
 */
export declare function statusPathsCommand(workdir: string, paths: readonly string[]): string;
/**
 * Pathspec-limited status INCLUDING untracked files, for ONE directory row.
 *
 * `-u normal` (the panel's performance mode) collapses an untracked directory
 * into a single `dir/` row, so the files inside it are invisible. This is the
 * command that opens it up: `-uall` lists those files individually (measured —
 * files in nested folders arrive as their own paths, never as `sub/` rows),
 * while the pathspec keeps the cost bounded by that directory instead of the
 * repository.
 *
 * The trailing slash is deliberate: it makes the pathspec name the directory
 * itself, so the call cannot match a sibling FILE that happens to share the
 * name.
 */
export declare function statusDirCommand(workdir: string, dir: string): string;
/** Branch header only (`## branch...upstream [ahead N, behind M]`), NUL safe. */
export declare function branchHeaderCommand(workdir: string): string;
/** Full message of the current HEAD commit. */
export declare function headMessageCommand(workdir: string): string;
export interface DiffRequest {
    /** Diff the index against HEAD instead of the worktree against the index. */
    staged?: boolean;
    /** Diff this revision instead of HEAD/index. */
    ref?: string;
    /** Restrict to one repo-relative path. */
    path?: string;
    /**
     * Restrict to several repo-relative paths (wins over `path` when set).
     * Two DISTINCT paths are the rename/copy case (S-22): git only pairs the
     * sides when both ride along, so a multi-path request also asks for
     * rename AND copy detection (`-M -C --find-copies-harder` -- the harder
     * flag is what makes an UNMODIFIED copy source a candidate at all; with
     * plain `-M -C` a staged copy still renders as a whole-file addition,
     * measured with real git). One path (or the same path twice) keeps the
     * old single-path shape with no detection flags.
     */
    paths?: readonly string[];
    /** Context lines (default git's 3). */
    context?: number;
    /** `--stat` instead of a patch. */
    stat?: boolean;
}
/** Unified diff (or a diffstat) for one side of the working tree. */
export declare function diffCommand(workdir: string, request?: DiffRequest): string;
/** Which change set a generated patch file captures. */
export type PatchKind = 'unstaged' | 'staged' | 'all';
/**
 * Assert a patch destination: one plain file name in the repository root.
 *
 * The client's `patchFileName` already normalises what the user typed; this
 * builder is the second check inside the SAME client bundle. It is NOT a
 * server-side boundary: the command is generated in the browser, `lib/client.js`
 * is cached by the host snapshot, and `/exec` accepts any command. An old cached
 * client bundle keeps sending the old command until the page is refreshed, and a
 * direct exec caller could run anything anyway — so this protects only callers
 * running this refreshed bundle. Release notes must say "refresh/reload the page".
 */
export declare function assertPatchFileName(name: string): string;
/**
 * Write a patch file into the repository root, atomically.
 *
 * `git diff` goes into a fresh same-directory temp file (`mktemp`, O_EXCL), so
 * a failing diff leaves the previous patch — and anything else at the
 * destination — untouched. Only after git exits 0 is the destination checked:
 * a symlink, directory or any other non-regular node is refused, because the
 * old `> name` redirect followed symlinks and truncated their target. A
 * checked regular file (or an absent path) is then replaced with `mv`
 * (rename): renaming over a symlink replaces the link itself and never writes
 * through it. Those checks repeat in the command, because the client's stat
 * preflight is a separate round trip and can go stale. Like every command here
 * they ship inside `lib/client.js`: a browser still holding the previous bundle
 * (before a refresh) sends the previous command and is NOT covered, and the
 * generic host `/exec` has no patch-specific check. The builder also asks for
 * `mv -T` when the remote `mv` supports it (GNU / newer BusyBox), closing the
 * final check→rename window; the probe and its portable fallback are below.
 *
 * Deliberately NOT `capped()`: the read-only builders cap their captured
 * stdout for the sidebar, and a capped patch file would be silently
 * truncated. `--binary` embeds binary blobs as base85 instead of a "Binary
 * files differ" stub, so the patch stays APPLYABLE for binaries too, and
 * `--no-ext-diff` keeps a repository-configured external diff tool out of the
 * run. The trailing `wc -c` gives the output panel one honest line (the byte
 * count that actually landed after the rename).
 */
export declare function patchGenerateCommand(workdir: string, kind: PatchKind, fileName: string): string;
/**
 * Files touched by one commit (`--name-status`, no patch body).
 *
 * `--first-parent` is what makes a MERGE commit show anything: plain
 * `git show --name-status <merge>` prints no file rows at all (measured), so
 * the pane said "这个提交没有改动文件" for every merge. With it, the diff is
 * against the first parent — the merge's own contribution — and non-merge
 * commits are byte-for-byte unchanged.
 */
export declare function commitFilesCommand(workdir: string, ref: string): string;
/**
 * Whole patch of one commit, with the commit header stripped (`--format=`), so
 * the output starts at the first `diff --git` line and parses as a plain
 * unified diff. Capped like every read-only builder: a commit that rewrites a
 * generated file would otherwise ship megabytes for one sidebar pane.
 * `--first-parent` makes merge commits readable (see `commitFilesCommand`).
 */
export declare function commitPatchCommand(workdir: string, ref: string): string;
/**
 * One changed file's patch inside a commit, with rename detection
 * (`-M`) across BOTH sides of the path.
 *
 * The plain `git diff <hash>^ -- <newPath>` the editor drill-down used to run
 * is wrong for a rename: the old path never matches, so a 100% rename renders
 * as an all-added file. Passing both paths to `git show -M` lets git report
 * the rename the commit actually recorded. Restricted to `paths` so a giant
 * commit still ships one file.
 *
 * `--first-parent` is required for MERGE commits: without it `git show` prints
 * a combined diff, which does not match a single path subtree at all (measured:
 * the same merge that lists `b.txt` in `commitFilesCommand` answers an EMPTY
 * patch here). The old-side read in `loadCommitFileDiff` already uses `${hash}^`
 * (the first parent), so both sides agree.
 */
export declare function commitFileDiffCommand(workdir: string, ref: string, paths: readonly string[]): string;
/** One file's content at a revision (`rev` may also be `:0` for the index). */
export declare function fileAtRevCommand(workdir: string, rev: string, path: string): string;
/**
 * One inclusive line window of `git blame` for a repo-relative file.
 *
 * The window is part of the command (not a post-filter): blame is one of the
 * reads that can be very expensive on a large file, and the editor only ever
 * needs the lines around the viewport. `--line-porcelain` repeats the commit
 * header for every line, so the parser is stateless (see `blame-model.ts`).
 */
export declare function blameCommand(workdir: string, path: string, from: number, to: number): string;
/**
 * Commits that touched one file, newest first, with rename following.
 *
 * `--follow` works only for a single path; the format matches `parseLog`, so
 * the existing history row type is reused without a second parser.
 */
export declare function fileHistoryCommand(workdir: string, path: string, max?: number): string;
/** One commit's header fields, even when it is older than the log window. */
export declare function commitMetaCommand(workdir: string, ref: string): string;
/** Local + remote-tracking branches with their upstream and tip. */
export declare function allBranchesCommand(workdir: string): string;
/** Every configured remote with its URLs. */
export declare function remotesCommand(workdir: string): string;
/** Stash stack, newest first. */
export declare function stashListCommand(workdir: string): string;
/** Stage paths (additions, modifications, deletions and renames). */
export declare function stageCommand(workdir: string, paths: readonly string[]): string;
/** Unstage paths (index back to HEAD, worktree untouched). */
export declare function unstageCommand(workdir: string, paths: readonly string[]): string;
/** Discard worktree edits for tracked paths (irreversible). */
export declare function restoreWorktreeCommand(workdir: string, paths: readonly string[]): string;
/** Delete untracked paths from disk (irreversible; the UI confirms first). */
export declare function cleanUntrackedCommand(workdir: string, paths: readonly string[]): string;
export interface CommitRequest {
    /** Commit message (multi-line through a single -m is fine). */
    message: string;
    /** Amend the previous commit instead of adding one. */
    amend?: boolean;
    /** Skip hooks (the UI never uses this; kept for parity). */
    noVerify?: boolean;
}
/** Create a commit with the given message. */
export declare function commitCommand(workdir: string, request: CommitRequest): string;
/** Check out an existing ref (branch, tag or hash). */
export declare function checkoutCommand(workdir: string, ref: string): string;
/** Create (and check out) a branch, optionally from a start point. */
export declare function createBranchCommand(workdir: string, name: string, from?: string): string;
/** Delete a branch (`force` maps to -D). */
export declare function deleteBranchCommand(workdir: string, name: string, force: boolean): string;
/** Rename a branch. */
export declare function renameBranchCommand(workdir: string, from: string, to: string): string;
/** Merge a ref into the current branch (no editor prompt). */
export declare function mergeCommand(workdir: string, ref: string): string;
/** Publish a branch to a remote and set its upstream. */
export declare function publishBranchCommand(workdir: string, branch: string, remote: string): string;
/**
 * Fetch every remote, pruning deleted tracking refs.
 *
 * NOTE: the four NETWORK verbs deliberately do NOT use `statusOk()`. That
 * wrapper buffers git's output in temp files and cats them back only after the
 * command exits, which made the live-output panel sit on "waiting…" for the
 * whole run and then dump everything at once (measured: a 59 s push produced
 * 0.2 s of output after completion). No pipe is involved here, so the shell
 * returns git's own exit status directly, and `--progress` forces the progress
 * lines even though the remote side is not a TTY.
 */
export declare function fetchCommand(workdir: string): string;
/** Pull the current branch (merge, no editor prompt). */
export declare function pullCommand(workdir: string): string;
/** Push the current branch. */
export declare function pushCommand(workdir: string): string;
/**
 * Push to an explicit remote with an explicit refspec.
 *
 * This is the Gerrit shape (`git push origin HEAD:refs/for/master`): the plain
 * `git push` above only ever talks to the branch's upstream, so a review
 * workflow had to drop into a terminal. The remote is explicit because a
 * refspec says nothing about which remote it belongs to.
 */
export declare function pushRefspecCommand(workdir: string, remote: string, refspec: string): string;
/** Stash the working tree (optionally including untracked files). */
export declare function stashSaveCommand(workdir: string, message: string, includeUntracked: boolean): string;
/** Apply (and keep) a stash entry. */
export declare function stashApplyCommand(workdir: string, ref: string): string;
/** Apply and drop a stash entry. */
export declare function stashPopCommand(workdir: string, ref: string): string;
/** Drop a stash entry (irreversible). */
export declare function stashDropCommand(workdir: string, ref: string): string;
/** Register a remote. */
export declare function addRemoteCommand(workdir: string, name: string, url: string): string;
/** Remove a remote. */
export declare function removeRemoteCommand(workdir: string, name: string): string;
/** Point an existing remote at a new URL. */
export declare function setRemoteUrlCommand(workdir: string, name: string, url: string): string;
/** Initialize a repository in place. */
export declare function initCommand(workdir: string): string;
export declare function applyPatchCommand(workdir: string, patchPath: string, mode: 'stage' | 'unstage' | 'revert' | 'forward'): string;
/** Enclosing repository root from `rev-parse --show-toplevel`. */
export declare function parseRepoRoot(stdout: string): string | undefined;
/** One strict probe's answer (see `repoProbeDetailCommand`). */
export type RepoProbeAnswer = {
    kind: 'repo';
    root: string;
} | {
    kind: 'none';
} | {
    kind: 'failed';
    error: string;
};
/**
 * Parse `repoProbeDetailCommand`'s output into the three states the panel needs.
 *
 * "not a git repository" is matched on git's own message rather than on the exit
 * code: `rev-parse` exits 128 for that AND for a directory it cannot enter, so
 * the code alone cannot separate the two. The message is guaranteed English by
 * the command's `LC_ALL=C`.
 */
export declare function parseRepoProbe(stdout: string): RepoProbeAnswer;
/** Repository dirs found under a workspace root. */
export declare function parseRepoDiscovery(stdout: string): string[];
/**
 * Normalize a workspace-relative repository directory. `''` means "the workspace
 * root itself", which is what a workspace whose root IS the repository uses.
 *
 * Pure and host-free so the client can persist exactly what the host will later
 * resolve: leading/trailing separators drop, `.` segments drop, and a `..`
 * segment pops its parent — so a picker can never address anything above the
 * workspace root (a leading `..` pops nothing).
 */
export declare function normalizeRepoSubdir(input: string): string;
/** The absolute directory git commands run in for one workspace + subdir. */
export declare function repoWorkdir(workspaceRoot: string, subdir: string): string;
/**
 * A directory expressed relative to a workspace root, or undefined when it sits
 * outside it. Turns a probed repository root back into the stored subdir, so
 * choosing a directory INSIDE a repository settles on that repository's root.
 */
export declare function repoSubdirOf(workspaceRoot: string, dir: string): string | undefined;
/**
 * Porcelain v1 in `-z` form: `XY PATH\0` records, rename/copy records carry
 * `XY NEW\0OLD\0` (the field order is reversed versus the arrow form), and
 * ignored entries arrive as `!! PATH`.
 */
export declare function parseStatusDetail(stdout: string): GitStatusDetail;
/** Split one unified diff into per-file blocks. */
export declare function parseUnifiedDiff(text: string): UnifiedDiffFile[];
/** `git show --name-status` body → per-file rows (status letters + paths). */
export declare function parseCommitFiles(stdout: string): GitCommitFile[];
/** `git remote -v` → one row per URL (fetch/push). */
export declare function parseRemotes(stdout: string): GitRemote[];
/** `stash list --pretty=format:'%gd%x1f%gs%x1f%ct%x1e'` → entries. */
export declare function parseStashList(stdout: string): GitStash[];
/** `for-each-ref refs/heads refs/remotes` → branches (remote ones flagged). */
export declare function parseAllBranches(stdout: string, current: string): import('./protocol.ts').GitBranch[];
/** Friendly text for the git failures the UI can explain better than git does. */
export declare function gitErrorHint(stderr: string): string | undefined;
