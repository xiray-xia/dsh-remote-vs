/**
 * Remote git action layer: every SCM verb the UI can trigger, expressed as
 * one remote command through the existing exec route.
 *
 * Nothing here needs a host-side change: the command builders live in
 * `src/git-ops.ts` (asserted + single-quoted, so a file name can never escape
 * into shell syntax), the parsers are pure, and errors are translated to the
 * messages a user can act on (missing identity, no upstream, conflicts, ...).
 */
import { REMOTE_API } from '../../protocol.ts';
import type { GitBranch, GitCommit, GitCommitFile, GitRemote, GitStash, GitStatusDetail, RemoteExecResult, RemoteFileEntry, RemoteRead } from '../../protocol.ts';
import { type PatchKind } from '../../git-ops.ts';
export type { PatchKind } from '../../git-ops.ts';
import { type BlameLine, type FileHistoryCommit } from '../blame-model.ts';
import { type ExecLane } from '../api.ts';
import { type PushTarget } from '../exec-output.ts';
/** Error carrying a message already fit for the UI. */
export declare class GitOpError extends Error {
}
/** Join a remote directory with a repo-relative path. */
export declare function joinRemote(dir: string, rel: string): string;
/**
 * Per-command options for {@link run} / {@link tryRun}.
 *
 * `background` puts the command on the request gate's git channel: it waits
 * while a foreground request is in flight and only one such command runs at a
 * time. ONLY the repository-wide READ paths use it (`probeRepoRoot`,
 * `loadStatusDetail`, `loadHead`), because those are the walks a workspace
 * switch starts and the ones that must never make the directory listing queue
 * behind them. Every verb the user is waiting on (stage, commit, push, the
 * bounded probes, the search) stays foreground and is unaffected.
 *
 * `signal` cancels the command: the HTTP request is aborted (and, while still
 * queued, is taken out of the queue) — the store's `readGit` uses it to release
 * the connections of a workspace the user just left.
 */
export interface RunOptions {
    background?: boolean;
    signal?: AbortSignal;
    /**
     * Which HOST channel budget this command spends.
     *
     * The default for everything in this file is `'git'` — the git-command budget,
     * where a big tree's `git status` is allowed 300 s and a git command used to
     * park one of the shared exec slots for that whole time. It covers the local
     * writes too (`commit`, `stage`, `discard`, branch verbs): they are git commands
     * with a git timeout, and they must not compete with the monitor and the agent
     * tools for the exec slots either. `'network'` is for the fetch/pull/push family,
     * whose budget is even longer (20 minutes). Omitted means "the default above",
     * and only a command that is NOT a git command may ask for `'exec'` — there is
     * none in this module today.
     *
     * Deliberately NOT part of {@link RequestOptions}: that bag drives the local
     * request gate and the fetch, while this is a body field the host's pool reads.
     */
    lane?: ExecLane;
}
/** The repository that encloses a workspace directory (undefined when none). */
export declare function resolveRepoRoot(alias: string, workspaceRoot: string): Promise<string | undefined>;
/**
 * The same probe, telling "not a repository" apart from "the probe failed".
 *
 * `git rev-parse --show-toplevel` exits non-zero BOTH when the directory is not
 * inside a work tree and for every way a remote command can fail (host gone,
 * budget blown, sshd refusing, no answer at all). `resolveRepoRoot` folds the two
 * into `undefined`, which is right for the workspace wizard — there "unknown" and
 * "none" both mean "nothing to offer". The SCM panel cannot take that shortcut:
 * treating a failed probe as "no repository" writes an EMPTY snapshot over the
 * cached change list and tells the user their workspace has no git repository.
 * That is exactly the blank state the snapshot cache exists to prevent, so this
 * variant asks a command that KEEPS the answer (`repoProbeDetailCommand`: exit
 * code + merged streams, `LC_ALL=C`) and reports the failure to the caller.
 */
export type RepoRootProbe = {
    kind: 'repo';
    root: string;
} | {
    kind: 'none';
} | {
    kind: 'failed';
    error: string;
};
/** The repository root, or WHY the probe could not answer. */
export declare function probeRepoRoot(alias: string, workspaceRoot: string, signal?: AbortSignal): Promise<RepoRootProbe>;
/** Repositories under a workspace root (the workspace itself sorts first). */
export declare function findRepos(alias: string, workspaceRoot: string): Promise<string[]>;
/** Every changed path plus the ignored half. */
export declare function loadStatusDetail(alias: string, root: string, signal?: AbortSignal): Promise<GitStatusDetail>;
/**
 * Pathspec-limited status probe: the raw `-z` stdout for JUST these paths.
 *
 * The verification half of a stage/unstage. It deliberately does not go through
 * `loadStatusDetail`: that command walks the whole repository (minutes on a
 * large one), while this one is bounded by the paths handed to it — which is
 * what lets the panel confirm an optimistic stage immediately.
 *
 * The budget is the read-path one (60 s), not the git budget: a probe that
 * hangs must not hold the panel for the full git timeout.
 *
 * @param alias - host alias.
 * @param root - absolute remote repository root (git runs here).
 * @param paths - repo-relative paths that were just staged/unstaged.
 * @returns the raw `-z` porcelain stdout ('' when nothing was asked).
 */
export declare function probeStatusPaths(alias: string, root: string, paths: readonly string[]): Promise<string>;
/**
 * Expand ONE untracked directory row: the raw `-z` stdout for what is inside.
 *
 * `-uall` is what makes the contents visible at all (the panel's own status call
 * uses `-u normal`, which collapses a directory into one row), and the pathspec
 * keeps the cost bounded by that directory — this must never become a
 * repository-wide walk.
 */
export declare function probeStatusDir(alias: string, root: string, dir: string): Promise<string>;
/** Current branch with its ahead/behind counters (detached HEAD tolerated). */
export declare function loadHead(alias: string, root: string, signal?: AbortSignal): Promise<{
    branch: string;
    detached: boolean;
    ahead: number;
    behind: number;
}>;
/** Both sides of a diff plus the diff itself. */
export interface DiffPayload {
    diff: string;
    oldText: string;
    newText: string;
    /**
     * RAW after-side text for the EDITABLE working-tree pane — trailing newline
     * included, exactly the bytes the read returned.
     *
     * `newText` is the DISPLAY projection (trailing newline stripped so the line
     * model does not gain a phantom last line). Mounting the editor / comparing
     * dirty / saving must use this raw text instead: starting from the stripped
     * projection made every save from the diff's 变更后 pane delete the file's
     * final newline (and a second trailing newline lost a blank line).
     *
     * Only an unstaged working-tree diff (and an untracked file) has an editable
     * after side; staged and commit payloads are read-only and leave this absent.
     */
    editText?: string;
    /** True when either side is binary (the view refuses to render it). */
    unsupported: boolean;
    /**
     * True when the WORKING-TREE side hit the read cap (8 MiB), so `newText` is a
     * prefix of the file. The after pane must then be read-only: saving it would
     * write the truncated prefix back over the real file.
     */
    truncated?: boolean;
    /**
     * True when the DIFF TEXT itself hit `GIT_CAP` (2 MB): `diffCommand` /
     * `commitFileDiffCommand` pipe through `head -c`, so the patch can stop in the
     * middle of a hunk. This is a DIFFERENT fact from `truncated` (the after-side
     * read cap): only a cut PATCH makes the old→new line mapping untrustworthy,
     * so only this flag reaches `buildDiffModel` (see `store.diffModelOf`).
     *
     * An untracked file has no diff at all (`diff: ''`), so it never sets this —
     * its `newText` prefix must still render through the ordinary model, not be
     * mistaken for a cut patch (which showed "no differences" for >8 MiB files).
     */
    diffTruncated?: boolean;
    /**
     * The working-tree VERSION `newText` was read from (mtime in ms + size).
     *
     * The after pane of a working-tree diff is editable and saving it writes the
     * real file, so it needs the same save-conflict baseline the file editor gets.
     * It has to come from the SAME read that produced `newText` — a separate stat
     * would describe whatever the file became afterwards, and the guard would then
     * accept bytes the user never saw (or refuse a version they did see).
     * Absent for staged/commit diffs, which are read-only.
     */
    mtime?: number;
    size?: number;
}
/**
 * Load a file's diff with both full revisions.
 *
 * `origPath` is the rename/copy source of a STAGED row (S-22). It only ever
 * applies to the staged side: git pairs the rename only when BOTH paths are
 * named (`diffCommand` with two paths adds the detection flags), and the old
 * side is `HEAD:<origPath>` -- the new path does not exist in HEAD, so the
 * old single-path read failed and the pane painted a whole-file addition.
 * The new side stays `:0:<path>` (the index blob at the new name). For a
 * WORKTREE diff an RM row's index side already IS the new path, so origPath
 * is ignored there on purpose; untracked files have no source either.
 */
export declare function loadDiff(alias: string, root: string, path: string, staged: boolean, untracked?: boolean, origPath?: string): Promise<DiffPayload>;
/** Files touched by one commit. */
export declare function loadCommitFiles(alias: string, root: string, hash: string): Promise<GitCommitFile[]>;
/**
 * Diff of one path inside a commit (the editor drill-down).
 *
 * `origPath` is the rename source: `git show -M -- <old> <new>` needs BOTH
 * paths or git cannot pair them and a 100% rename renders as a fully-added
 * file. A root commit has no `^` revision — `git show <hash>` already diffs
 * against the empty tree, and the failed old-side read degrades to ''.
 */
export declare function loadCommitFileDiff(alias: string, root: string, hash: string, path: string, origPath?: string): Promise<DiffPayload>;
/** Raw message of one commit, split into its subject line and the body. */
export declare function loadCommitMessage(alias: string, root: string, hash: string): Promise<{
    subject: string;
    body: string;
}>;
/**
 * Whole patch of one commit (the commit header is stripped: starts at
 * `diff --git`).
 *
 * `truncated` answers whether the read hit `commitPatchCommand`'s BYTE cap.
 * The cap is applied with `head -c` (bytes) while the string length counts
 * UTF-16 code units, so the comparison must measure BYTES too — a CJK-heavy
 * patch capped at 2,000,000 bytes is only ~667k characters, and a char-length
 * check silently reported "complete" for a cut patch.
 */
export declare function loadCommitPatch(alias: string, root: string, hash: string): Promise<{
    text: string;
    truncated: boolean;
}>;
/** One viewport window of `git blame` for a repo-relative path. */
export declare function loadBlame(alias: string, root: string, path: string, from: number, to: number, options?: RunOptions): Promise<BlameLine[]>;
/**
 * Commits that touched one path. `--follow` makes renames visible as history
 * of the CURRENT name, which is exactly what the editor's file-history menu
 * promises; the rows use the same shape as the repository log.
 */
export declare function loadFileHistory(alias: string, root: string, path: string, max?: number): Promise<FileHistoryCommit[]>;
/** One commit header when the hash is older than the loaded log window. */
export declare function loadCommit(alias: string, root: string, hash: string): Promise<GitCommit | undefined>;
/** Local + remote-tracking branches. */
export declare function loadBranches(alias: string, root: string, current: string): Promise<GitBranch[]>;
/** Configured remotes. */
export declare function loadRemotes(alias: string, root: string): Promise<GitRemote[]>;
/** The stash stack. */
export declare function loadStashes(alias: string, root: string): Promise<GitStash[]>;
/**
 * Initialize a repository in place (`git init`).
 *
 * The panel's "not a repository" state used to be a dead end (the only offer
 * was "browse somewhere else") while the command builder had no caller at all.
 * The caller refreshes the status afterwards — that read re-probes the
 * directory, so the panel moves to the normal view without another discovery.
 */
export declare function initRepo(alias: string, root: string): Promise<string>;
/** Stage paths (additions, edits, deletions, renames). */
export declare function stagePaths(alias: string, root: string, paths: readonly string[]): Promise<void>;
/** Unstage paths without touching the worktree. */
export declare function unstagePaths(alias: string, root: string, paths: readonly string[]): Promise<void>;
/**
 * Discard worktree edits. Untracked paths are DELETED (the caller confirms
 * first); tracked paths are restored from the index.
 */
export declare function discardPaths(alias: string, root: string, tracked: readonly string[], untracked: readonly string[]): Promise<void>;
/**
 * Apply one hunk: into the index (`stage`), out of the index (`unstage`), out
 * of the worktree (`revert`), or back into the worktree (`forward`, the
 * block-redo replay of a just-reverted patch). The patch travels as a temp
 * file because the exec route has no stdin channel — which also keeps the
 * patch text away from shell quoting entirely.
 *
 * S-07 (SEC-S-7): the temp file used to be `/tmp/dsh-rvs-<ts>-<rand>.patch`
 * (shared `/tmp`, default 0644, left behind when the transfer/exec died). The
 * patch carries repository source, so it now lives in a per-operation PRIVATE
 * directory: `mktemp -d` creates it 0700 (only this SSH user can traverse it)
 * and the directory is removed in `finally`. The mktemp answer is the one bit
 * of remote shell output this code acts on, so it is validated against the
 * exact template before it becomes a path.
 */
export declare function applyHunk(alias: string, root: string, patch: string, mode: 'stage' | 'unstage' | 'revert' | 'forward'): Promise<void>;
/** Create a commit. */
export declare function commitAll(alias: string, root: string, message: string, amend?: boolean): Promise<string>;
/** Last commit message (drives the amend flow). */
export declare function lastCommitMessage(alias: string, root: string): Promise<string>;
/**
 * fetch / pull / push / sync.
 *
 * Every branch here is a NETWORK verb (`{ lane: 'network' }`): each one can hold a
 * channel for `networkBudgetMs`, so it spends the host's small network budget
 * rather than the repository-read one the rest of this module uses.
 */
export declare function syncRepo(alias: string, root: string, kind: 'fetch' | 'pull' | 'push' | 'sync'): Promise<string>;
/**
 * Push to an explicit remote with an explicit refspec (Gerrit review flow:
 * `HEAD:refs/for/<branch>`). Same timeout budget as the other network verbs.
 */
export declare function pushWithRefspec(alias: string, root: string, remote: string, refspec: string): Promise<string>;
export interface NetworkStreamHandlers {
    onData?: (stream: 'out' | 'err', text: string) => void;
    signal?: AbortSignal;
}
/**
 * Run one network verb over the STREAMING exec route and accumulate its log.
 *
 * Stops at the first failing step (a sync whose pull failed must not push a
 * half-merged tree). The caller owns the live panel; this returns only once the
 * whole verb has settled, with `output` capped to its tail.
 */
export declare function streamNetworkVerb(alias: string, root: string, kind: 'fetch' | 'pull' | 'push' | 'sync', push: PushTarget, handlers?: NetworkStreamHandlers): Promise<{
    result: RemoteExecResult;
    output: string;
}>;
/** Normalise a user-typed patch file name, or refuse it. */
export declare function patchFileName(input: string): string | undefined;
/** What an lstat answer says is at the patch destination. */
export type PatchTargetKind = 'file' | 'symlink' | 'directory' | 'other';
/** Classify one `fileOp.stat` (lstat) answer for a patch destination. */
export declare function patchTargetKind(entry: Pick<RemoteFileEntry, 'isDir' | 'isSymlink' | 'mode'>): PatchTargetKind;
/**
 * True only when the host's stat failure positively means "no such file".
 *
 * A timeout, a permission error or a dropped link says nothing about whether
 * something already exists at the path — reading those as "absent" skipped the
 * overwrite confirmation entirely and let the command replace the file.
 */
export declare function isMissingStatError(error: unknown): boolean;
/** Outcome of the preflight `fileOp.stat` before a patch is generated. */
export type PatchTargetProbe = {
    kind: 'missing';
} | {
    kind: 'file';
} | {
    kind: 'refused';
    reason: Exclude<PatchTargetKind, 'file'>;
} | {
    kind: 'error';
    error: string;
};
/**
 * Preflight a patch destination with the host's lstat (`fileOp.stat`).
 *
 * A successful answer is classified: a regular file is the only node the user
 * may be asked to overwrite, while a symlink, directory or other type is
 * refused (a plain `>` redirect followed the link and truncated its target).
 * Only a stat failure that positively says "no such file" is treated as
 * absent; every other failure is returned as `error`, so the caller aborts
 * instead of asking "overwrite?" or silently skipping the question. The
 * generated command repeats the lstat checks on the host because this answer
 * can go stale.
 */
export declare function probePatchTarget(alias: string, path: string): Promise<PatchTargetProbe>;
/**
 * Generate a patch file through the STREAMING exec route (the panel shows
 * the command's own output live, like fetch/pull). Unary fallback for older
 * Hosts without the stream route goes through `runPatchGenerate`.
 */
export declare function streamPatchGenerate(alias: string, root: string, kind: PatchKind, fileName: string, handlers?: NetworkStreamHandlers): Promise<{
    result: RemoteExecResult;
    output: string;
}>;
/** Unary patch generation (older Hosts without the streaming route). */
export declare function runPatchGenerate(alias: string, root: string, kind: PatchKind, fileName: string): Promise<string>;
/** Branch verbs. */
export declare function branchOp(alias: string, root: string, op: {
    kind: 'checkout';
    ref: string;
} | {
    kind: 'create';
    name: string;
    from?: string;
} | {
    kind: 'delete';
    name: string;
    force: boolean;
} | {
    kind: 'rename';
    from: string;
    to: string;
} | {
    kind: 'merge';
    ref: string;
} | {
    kind: 'publish';
    name: string;
    remote: string;
}): Promise<string>;
/** Remote verbs. */
export declare function remoteOp(alias: string, root: string, op: {
    kind: 'add';
    name: string;
    url: string;
} | {
    kind: 'remove';
    name: string;
} | {
    kind: 'setUrl';
    name: string;
    url: string;
}): Promise<string>;
/** Stash verbs. */
export declare function stashOp(alias: string, root: string, op: {
    kind: 'save';
    message: string;
    includeUntracked: boolean;
} | {
    kind: 'apply';
    ref: string;
} | {
    kind: 'pop';
    ref: string;
} | {
    kind: 'drop';
    ref: string;
}): Promise<string>;
/** Check out one commit (detached HEAD; the UI warns first). */
export declare function checkoutCommit(alias: string, root: string, hash: string): Promise<string>;
/** One file-name search hit. */
export interface SearchHit {
    /** Workspace-root-relative path (relative to the root it was found under). */
    path: string;
    name: string;
    dir: string;
    isDir: boolean;
    /** Owning root id when a multi-root fan-out tagged the hit. */
    rootId?: string;
}
/**
 * Name search under a remote directory: `rg` when the host has it, `find` when
 * it does not — decided BY THE HOST inside one command, so there is no probe
 * round trip and no per-alias cache to invalidate.
 *
 * Why the fallback exists at all: the previous implementation was `find` with a
 * hard `-maxdepth 6`, and that cap silently hid real files — in a monorepo of a
 * few million files, a source file ten levels down is simply invisible to it.
 * Measured on such a tree: `find -maxdepth 6` → 0 hits (2.0 s), `find -maxdepth
 * 12` → the hit, but 13.5 s, an uncapped `find` → does not finish at all, and
 * `rg --files --iglob` → the hit in ~4 s with no depth limit, because it walks
 * the tree once with a prefiltered glob instead of stat-ing every entry.
 *
 * Coverage: `--no-ignore --hidden` keeps what `find` did — it never consulted
 * .gitignore — so a generated or ignored file is still findable by name. The
 * fallback keeps a cap (raised from 6 to 12) because an uncapped walk is not
 * viable on a tree that size.
 *
 * The query is a GLOB fragment (as it always was): `*.java` still works as a
 * pattern, and `--iglob` matches case-insensitively like `find -iname`.
 */
export declare function searchFiles(alias: string, root: string, query: string, limit?: number, depth?: number): Promise<{
    hits: SearchHit[];
    truncated: boolean;
}>;
/** Read a remote file as text/base64 (used by the previews). */
export declare function readRemoteFile(alias: string, fullPath: string): Promise<RemoteRead>;
/** The terminal API base (kept here so both halves agree on the route table). */
export { REMOTE_API };
