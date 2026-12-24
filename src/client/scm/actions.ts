/**
 * Remote git action layer: every SCM verb the UI can trigger, expressed as
 * one remote command through the existing exec route.
 *
 * Nothing here needs a host-side change: the command builders live in
 * `src/git-ops.ts` (asserted + single-quoted, so a file name can never escape
 * into shell syntax), the parsers are pure, and errors are translated to the
 * messages a user can act on (missing identity, no upstream, conflicts, ...).
 */
import { REMOTE_API } from '../../protocol.ts'
import type { GitBranch, GitCommit, GitCommitFile, GitRemote, GitStash, GitStatusDetail, RemoteExecResult, RemoteFileEntry, RemoteRead } from '../../protocol.ts'
import { assertRef, messageCommand, parseLog, parseMessage, parseStatusHead, shQuote } from '../../git-format.ts'
import {
  addRemoteCommand,
  allBranchesCommand,
  applyPatchCommand,
  blameCommand,
  branchHeaderCommand,
  checkoutCommand,
  cleanUntrackedCommand,
  commitCommand,
  commitMetaCommand,
  commitFileDiffCommand,
  commitFilesCommand,
  commitPatchCommand,
  createBranchCommand,
  deleteBranchCommand,
  diffCommand,
  fetchCommand,
  fileHistoryCommand,
  fileAtRevCommand,
  gitErrorHint,
  GIT_CAP,
  headMessageCommand,
  initCommand,
  mergeCommand,
  parseAllBranches,
  parseCommitFiles,
  parseRemotes,
  parseRepoDiscovery,
  parseRepoRoot,
  parseStashList,
  parseStatusDetail,
  patchGenerateCommand,
  type PatchKind,
  pullCommand,
  publishBranchCommand,
  pushCommand,
  pushRefspecCommand,
  remotesCommand,
  removeRemoteCommand,
  renameBranchCommand,
  repoDiscoveryCommand,
  repoProbeCommand,
  repoProbeDetailCommand,
  parseRepoProbe,
  restoreWorktreeCommand,
  setRemoteUrlCommand,
  stageCommand,
  stashApplyCommand,
  stashDropCommand,
  stashListCommand,
  stashPopCommand,
  stashSaveCommand,
  statusDetailCommand,
  statusDirCommand,
  statusPathsCommand,
  unstageCommand,
} from '../../git-ops.ts'
export type { PatchKind } from '../../git-ops.ts'
import { parseBlamePorcelain, parseFileHistory, type BlameLine, type FileHistoryCommit } from '../blame-model.ts'
import { api, gitTimeoutMs, type ExecLane, type RequestOptions } from '../api.ts'
import { isRequestAbort } from '../request-gate.ts'
import { appendExecOutput, networkBudgetMs, networkCommands, type PushTarget } from '../exec-output.ts'
import { timeoutSeconds } from '../../timeouts.ts'
import { diffByteLength } from '../ai-review.ts'

/** Error carrying a message already fit for the UI. */
export class GitOpError extends Error {}

/** Join a remote directory with a repo-relative path. */
export function joinRemote(dir: string, rel: string): string {
  const base = dir.replace(/\/+$/, '')
  const clean = rel.replace(/^\/+/, '')
  return clean === '' ? base : `${base}/${clean}`
}

/**
 * Per-command budgets.
 *
 * These were fixed (120 s normal / 300 s network) and were the reason a large
 * remote repository reported "git timed out" while git was still working: the
 * explorer's own client deadline cut in even earlier. Both now follow the
 * configured `gitTimeoutMs` (default 300 s), and the network verbs get at least
 * `DEFAULT_NETWORK_TIMEOUT_MS` (20 min) — or double the configured budget when
 * that is larger — capped by the Host route's 30-minute ceiling. A push waits
 * for the far end's hooks and pack transfer, so the old 10-minute cap killed
 * healthy Gerrit pushes.
 */
const normalTimeoutMs = (): number => gitTimeoutMs()
/** One formula for the network verbs, shared with the streamed path. */
const longTimeoutMs = (): number => networkBudgetMs(gitTimeoutMs())

/** The readable error for a failed exec result (`run` and the strict probe share it). */
function failureOf(result: RemoteExecResult, timeoutMs: number): GitOpError {
  if (result.timedOut) {
    return new GitOpError(`git timed out after ${timeoutSeconds(timeoutMs)} — the repository may be large or the host busy; raise gitTimeoutMs in the plugin settings`)
  }
  const hint = gitErrorHint(result.stderr) ?? gitErrorHint(result.stdout)
  const detail = result.stderr.trim() !== '' ? result.stderr.trim() : (result.stdout.trim() !== '' ? result.stdout.trim() : '')
  return new GitOpError(hint ?? detail ?? result.error ?? `git failed [exit code: ${result.exitCode ?? '?'}]`)
}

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
  background?: boolean
  signal?: AbortSignal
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
  lane?: ExecLane
}

/** Map {@link RunOptions} onto the HTTP layer's {@link RequestOptions}. */
function requestOptionsOf(options: RunOptions): RequestOptions {
  return {
    ...(options.background === true ? { background: true } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }
}

/**
 * The channel lane a command spends.
 *
 * Every command that flows through `run`/`tryRun` is a git command (a read or a
 * local write), so the default is the git-command budget (`'git'`); the network
 * verbs override it with `'network'`. Marking a local write as a network verb
 * would move a fast command onto the two-slot network lane, and leaving it on the
 * exec budget is exactly the bug this budget exists to fix — so the default is the
 * git lane and overrides are explicit at the call site.
 */
function laneOf(options: RunOptions): ExecLane {
  return options.lane ?? 'git'
}

/** Run one command, raising a readable error on a non-zero exit. */
async function run(
  alias: string,
  command: string,
  timeoutMs = normalTimeoutMs(),
  options: RunOptions = {},
): Promise<RemoteExecResult> {
  const result = await api.exec(alias, command, timeoutMs, requestOptionsOf(options), laneOf(options))
  if (result.success) return result
  throw failureOf(result, timeoutMs)
}

/** Run one command tolerating failure (returns '' instead). */
async function tryRun(
  alias: string,
  command: string,
  timeoutMs = normalTimeoutMs(),
  options: RunOptions = {},
): Promise<string> {
  try {
    const result = await api.exec(alias, command, timeoutMs, requestOptionsOf(options), laneOf(options))
    return result.success ? result.stdout : ''
  } catch (error) {
    // A cancelled command is not "no answer": swallowing it would let the
    // sibling half of a `Promise.all` land with a placeholder value (an aborted
    // HEAD write once cached `detached: true`).
    if (isRequestAbort(error)) throw error
    return ''
  }
}

// ------------------------------------------------------------- read paths

/** The repository that encloses a workspace directory (undefined when none). */
export async function resolveRepoRoot(alias: string, workspaceRoot: string): Promise<string | undefined> {
  const out = await tryRun(alias, repoProbeCommand(workspaceRoot), 60_000)
  return parseRepoRoot(out)
}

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
export type RepoRootProbe =
  | { kind: 'repo'; root: string }
  | { kind: 'none' }
  | { kind: 'failed'; error: string }

/** The repository root, or WHY the probe could not answer. */
export async function probeRepoRoot(
  alias: string,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<RepoRootProbe> {
  let result: RemoteExecResult
  try {
    result = await api.exec(alias, repoProbeDetailCommand(workspaceRoot), normalTimeoutMs(), {
      // The probe is the FIRST step of a workspace switch's background walk: on
      // a large tree it is a full `rev-parse` + `cd` over SSH, and it must yield
      // to the listing the user is waiting on.
      background: true,
      ...(signal === undefined ? {} : { signal }),
    // A repository READ (unlike the verbs that go through `run`, this one calls
    // the API directly, so it has to name its lane): the host's repository-read
    // budget, not the six exec slots the monitor and the agent tools poll on.
    }, 'git')
  } catch (error) {
    if (isRequestAbort(error)) throw error
    // The transport/route failed before any git exit code existed.
    return { kind: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
  if (!result.success) {
    // The exec route itself failed (timeout, transport, no answer): the command
    // never produced its status line, so nothing about the repository is known.
    return { kind: 'failed', error: failureOf(result, normalTimeoutMs()).message }
  }
  return parseRepoProbe(result.stdout)
}

/** Repositories under a workspace root (the workspace itself sorts first). */
export async function findRepos(alias: string, workspaceRoot: string): Promise<string[]> {
  const direct = await resolveRepoRoot(alias, workspaceRoot)
  if (direct !== undefined) return [direct]
  const out = await tryRun(alias, repoDiscoveryCommand(workspaceRoot), 90_000)
  return parseRepoDiscovery(out)
}

/** Every changed path plus the ignored half. */
export async function loadStatusDetail(alias: string, root: string, signal?: AbortSignal): Promise<GitStatusDetail> {
  // The walk itself: the expensive half of a switch (8–9 s on the reported AOSP
  // trees), so it runs on the git channel and yields to every foreground read.
  const out = await run(alias, statusDetailCommand(root), normalTimeoutMs(), {
    background: true,
    ...(signal === undefined ? {} : { signal }),
  })
  const detail = parseStatusDetail(out.stdout)
  // `head -c GIT_CAP` can cut on a clean record boundary, which the parser
  // cannot see: stdout AT the byte cap means the listing was cut short.
  return diffByteLength(out.stdout) >= GIT_CAP && !detail.truncated
    ? { ...detail, truncated: true }
    : detail
}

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
export async function probeStatusPaths(alias: string, root: string, paths: readonly string[]): Promise<string> {
  if (paths.length === 0) return ''
  const out = await run(alias, statusPathsCommand(root, paths), 60_000)
  return out.stdout
}

/**
 * Expand ONE untracked directory row: the raw `-z` stdout for what is inside.
 *
 * `-uall` is what makes the contents visible at all (the panel's own status call
 * uses `-u normal`, which collapses a directory into one row), and the pathspec
 * keeps the cost bounded by that directory — this must never become a
 * repository-wide walk.
 */
export async function probeStatusDir(alias: string, root: string, dir: string): Promise<string> {
  // `run` throws on a non-zero exit, and statusDirCommand keeps git's own
  // status (statusOk), so a failed probe surfaces instead of reading as an
  // empty directory (rc-scm N1).
  const out = await run(alias, statusDirCommand(root, dir), 60_000)
  // `head -c GIT_CAP` can cut on a clean record boundary: stdout AT the cap
  // means the listing was truncated. Expanding a partial listing would show
  // a subset of the directory as if it were whole, so refuse it the same way
  // loadStatusDetail flags its own cap (there the panel can carry the flag;
  // here the only honest answers are the full listing or an error).
  if (diffByteLength(out.stdout) >= GIT_CAP) {
    throw new GitOpError(`git status for ${dir} was truncated at the ${GIT_CAP}-byte cap — collapse and expand again, or expand a narrower directory`)
  }
  return out.stdout
}

/** Current branch with its ahead/behind counters (detached HEAD tolerated). */
export async function loadHead(
  alias: string,
  root: string,
  signal?: AbortSignal,
): Promise<{ branch: string; detached: boolean; ahead: number; behind: number }> {
  const out = await tryRun(alias, branchHeaderCommand(root), 60_000, {
    background: true,
    ...(signal === undefined ? {} : { signal }),
  })
  const first = out.split('\0')[0] ?? out.split('\n')[0] ?? ''
  // One parser for the `## …` header: the old local regex stopped at the first
  // '.', so `release.1.2026` parsed as `release` and its `[ahead/behind]` block
  // never matched (`git-format.parseStatusHead` already handled dots/unborn/
  // detached for `parseStatus`; `loadHead` now shares it instead of drifting).
  return parseStatusHead(first)
}

/** Both sides of a diff plus the diff itself. */
export interface DiffPayload {
  diff: string
  oldText: string
  newText: string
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
  editText?: string
  /** True when either side is binary (the view refuses to render it). */
  unsupported: boolean
  /**
   * True when the WORKING-TREE side hit the read cap (8 MiB), so `newText` is a
   * prefix of the file. The after pane must then be read-only: saving it would
   * write the truncated prefix back over the real file.
   */
  truncated?: boolean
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
  diffTruncated?: boolean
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
  mtime?: number
  size?: number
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
export async function loadDiff(alias: string, root: string, path: string, staged: boolean, untracked = false, origPath?: string): Promise<DiffPayload> {
  if (untracked) {
    const read = await api.fileOp.read(alias, joinRemote(root, path))
    if (read.binary) return { diff: '', oldText: '', newText: '', unsupported: true }
    // No diff exists for an untracked file, so `diffTruncated` is intentionally
    // absent: a capped read must keep the ordinary prefix model (the whole
    // `newText` shown as added), never the "only diff-reported rows" model.
    const text = read.text ?? ''
    return { diff: '', oldText: '', newText: text, editText: text, unsupported: false, truncated: read.truncated, mtime: read.mtime, size: read.size }
  }
  const renameFrom = staged && origPath !== undefined && origPath !== '' && origPath !== path ? origPath : undefined
  const diffOut = await run(alias, renameFrom !== undefined ? diffCommand(root, { staged, paths: [renameFrom, path] }) : diffCommand(root, { staged, path }))
  const diff = diffOut.stdout
  /**
   * `diffCommand` caps its stdout with `head -c GIT_CAP` (BYTES) and `run`
   * sees head's exit 0, so a cut patch would otherwise look complete. Measure
   * UTF-8 bytes, not string length: a CJK-heavy diff is ~3× shorter in code
   * units and a `.length` check would report "complete" for a cut patch.
   */
  const diffTruncated = diffByteLength(diff) >= GIT_CAP
  if (/^Binary files .* differ$/m.test(diff) || diff.includes('GIT binary patch')) {
    return { diff, oldText: '', newText: '', unsupported: true }
  }
  const oldRev = staged ? 'HEAD' : ':0'
  const oldText = await tryRun(alias, fileAtRevCommand(root, oldRev, renameFrom ?? path))
  let newText = ''
  let truncated = false
  let mtime: number | undefined
  let size: number | undefined
  if (staged) {
    newText = await tryRun(alias, fileAtRevCommand(root, ':0', path))
  } else {
    try {
      const read = await api.fileOp.read(alias, joinRemote(root, path))
      if (read.binary) return { diff, oldText, newText: '', unsupported: true }
      newText = read.text ?? ''
      truncated = read.truncated
      // The after pane's save baseline, from THIS read.
      mtime = read.mtime
      size = read.size
    } catch {
      // Deleted on the worktree: the right side is empty by definition.
      newText = ''
    }
  }
  // `git show` appends nothing; a missing blob means "new file" ('').
  return {
    diff,
    oldText: stripTrailingNewline(oldText),
    newText: stripTrailingNewline(newText),
    // The editable after side keeps the RAW read; `newText` above is only the
    // display projection. A staged diff is read-only, so it carries no edit text.
    ...(staged ? {} : { editText: newText }),
    unsupported: false,
    // Two separate facts: `truncated` is the after-side 8 MiB read cap (the
    // pane is read-only), `diffTruncated` is the 2 MB patch cap (the MODEL must
    // stop positionally guessing and hunk writes are refused). The store ORs
    // them onto `tab.truncated` for the view, but only `diffTruncated` may
    // change how the rows are built.
    truncated,
    diffTruncated,
    ...(mtime === undefined ? {} : { mtime, size }),
  }
}

/**
 * Display-only projection: drop ONE trailing newline from a side's text so the
 * diff line model does not gain a phantom last line. Never use the result as
 * an edit buffer or save baseline — `DiffPayload.editText` is the raw bytes.
 */
function stripTrailingNewline(text: string): string {
  return text.endsWith('\n') ? text.slice(0, -1) : text
}

/** Files touched by one commit. */
export async function loadCommitFiles(alias: string, root: string, hash: string): Promise<GitCommitFile[]> {
  const out = await run(alias, commitFilesCommand(root, hash), 60_000)
  return parseCommitFiles(out.stdout)
}

/**
 * Diff of one path inside a commit (the editor drill-down).
 *
 * `origPath` is the rename source: `git show -M -- <old> <new>` needs BOTH
 * paths or git cannot pair them and a 100% rename renders as a fully-added
 * file. A root commit has no `^` revision — `git show <hash>` already diffs
 * against the empty tree, and the failed old-side read degrades to ''.
 */
export async function loadCommitFileDiff(alias: string, root: string, hash: string, path: string, origPath?: string): Promise<DiffPayload> {
  const paths = origPath !== undefined && origPath !== path ? [origPath, path] : [path]
  const out = await run(alias, commitFileDiffCommand(root, hash, paths), 90_000)
  const oldText = await tryRun(alias, fileAtRevCommand(root, `${hash}^`, origPath ?? path))
  const newText = await tryRun(alias, fileAtRevCommand(root, hash, path))
  return {
    diff: out.stdout,
    oldText: stripTrailingNewline(oldText),
    newText: stripTrailingNewline(newText),
    unsupported: /^Binary files .* differ$/m.test(out.stdout),
    // Same `head -c` cap as the worktree diff: a commit with a huge file
    // patch arrives cut and must be marked read-only (S-16). This is the PATCH
    // flag — there is no after-side read here at all.
    diffTruncated: diffByteLength(out.stdout) >= GIT_CAP,
  }
}

/** Raw message of one commit, split into its subject line and the body. */
export async function loadCommitMessage(alias: string, root: string, hash: string): Promise<{ subject: string; body: string }> {
  const out = await run(alias, messageCommand(root, hash), 60_000)
  return parseMessage(out.stdout)
}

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
export async function loadCommitPatch(alias: string, root: string, hash: string): Promise<{ text: string; truncated: boolean }> {
  const out = await run(alias, commitPatchCommand(root, hash), 90_000)
  const bytes = typeof TextEncoder === 'undefined' ? out.stdout.length : new TextEncoder().encode(out.stdout).length
  return { text: out.stdout, truncated: bytes >= GIT_CAP }
}

/** One viewport window of `git blame` for a repo-relative path. */
export async function loadBlame(
  alias: string,
  root: string,
  path: string,
  from: number,
  to: number,
  options: RunOptions = {},
): Promise<BlameLine[]> {
  const result = await run(alias, blameCommand(root, path, from, to), 60_000, options)
  const rows = parseBlamePorcelain(result.stdout)
  // `capped()` pipes through `head`, so git's non-zero exit is hidden; a
  // `no such path` / `has only 0 lines` diagnosis still arrives on stderr and
  // must not be rendered as "this window has no blame data".
  if (rows.length === 0 && result.stderr.trim() !== '') {
    throw new GitOpError(gitErrorHint(result.stderr) ?? result.stderr.trim())
  }
  return rows
}

/**
 * Commits that touched one path. `--follow` makes renames visible as history
 * of the CURRENT name, which is exactly what the editor's file-history menu
 * promises; the rows use the same shape as the repository log.
 */
export async function loadFileHistory(
  alias: string,
  root: string,
  path: string,
  max = 100,
): Promise<FileHistoryCommit[]> {
  const result = await run(alias, fileHistoryCommand(root, path, max), 60_000)
  const rows = parseFileHistory(result.stdout, path)
  if (rows.length === 0 && result.stderr.trim() !== '') {
    throw new GitOpError(gitErrorHint(result.stderr) ?? result.stderr.trim())
  }
  return rows
}

/** One commit header when the hash is older than the loaded log window. */
export async function loadCommit(alias: string, root: string, hash: string): Promise<GitCommit | undefined> {
  const result = await run(alias, commitMetaCommand(root, hash), 60_000)
  const commit = parseLog(result.stdout)[0]
  if (commit === undefined && result.stderr.trim() !== '') {
    throw new GitOpError(gitErrorHint(result.stderr) ?? result.stderr.trim())
  }
  return commit
}

/** Local + remote-tracking branches. */
export async function loadBranches(alias: string, root: string, current: string): Promise<GitBranch[]> {
  const out = await run(alias, allBranchesCommand(root), 60_000)
  return parseAllBranches(out.stdout, current.replace(/ \(detached\)$/, ''))
}

/** Configured remotes. */
export async function loadRemotes(alias: string, root: string): Promise<GitRemote[]> {
  const out = await run(alias, remotesCommand(root), 60_000)
  return parseRemotes(out.stdout)
}

/** The stash stack. */
export async function loadStashes(alias: string, root: string): Promise<GitStash[]> {
  const out = await run(alias, stashListCommand(root), 60_000)
  return parseStashList(out.stdout)
}

// ------------------------------------------------------------ write paths

/**
 * Initialize a repository in place (`git init`).
 *
 * The panel's "not a repository" state used to be a dead end (the only offer
 * was "browse somewhere else") while the command builder had no caller at all.
 * The caller refreshes the status afterwards — that read re-probes the
 * directory, so the panel moves to the normal view without another discovery.
 */
export async function initRepo(alias: string, root: string): Promise<string> {
  return (await run(alias, initCommand(root), 60_000)).stdout
}

/** Stage paths (additions, edits, deletions, renames). */
export async function stagePaths(alias: string, root: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return
  await run(alias, stageCommand(root, paths))
}

/** Unstage paths without touching the worktree. */
export async function unstagePaths(alias: string, root: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return
  await run(alias, unstageCommand(root, paths))
}

/**
 * Discard worktree edits. Untracked paths are DELETED (the caller confirms
 * first); tracked paths are restored from the index.
 */
export async function discardPaths(
  alias: string,
  root: string,
  tracked: readonly string[],
  untracked: readonly string[],
): Promise<void> {
  if (tracked.length > 0) await run(alias, restoreWorktreeCommand(root, tracked))
  if (untracked.length > 0) await run(alias, cleanUntrackedCommand(root, untracked))
}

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
export async function applyHunk(
  alias: string,
  root: string,
  patch: string,
  mode: 'stage' | 'unstage' | 'revert' | 'forward',
): Promise<void> {
  if (patch.trim() === '') throw new GitOpError('empty patch')
  const remoteDir = await createPrivatePatchDir(alias)
  const remotePath = `${remoteDir}/hunk.patch`
  try {
    await api.fileOp.write(alias, remotePath, patch)
    await run(alias, applyPatchCommand(root, remotePath, mode), 60_000)
  } catch (error) {
    throw error instanceof GitOpError ? error : new GitOpError(String(error))
  } finally {
    // Best effort only: the patch file may not exist (transfer failed) and the
    // link may be gone, but the private directory must not accumulate. A failed
    // cleanup never overrides the real outcome.
    await run(alias, `rm -rf ${shQuote(remoteDir)}`, 30_000).catch(() => undefined)
  }
}

/** Template `mktemp` fills in; `mktemp -d` creates it with mode 0700. */
const PRIVATE_PATCH_DIR_TEMPLATE = '/tmp/dsh-rvs.XXXXXXXXXX'
const PRIVATE_PATCH_DIR_RE = /^\/tmp\/dsh-rvs\.[A-Za-z0-9]{10}$/

/**
 * Create the private directory one patch file lives in (see `applyHunk`).
 *
 * `mktemp -d` is the portable way to get a 0700 directory with an unpredictable
 * name (GNU/POSIX/BSD all create it owner-only). The printed path is validated
 * against the template: everything later in this function — the SFTP write and
 * the `rm -rf` — is derived from it.
 */
async function createPrivatePatchDir(alias: string): Promise<string> {
  const out = await run(alias, `mktemp -d ${PRIVATE_PATCH_DIR_TEMPLATE}`, 30_000)
  // The shell may print a banner/MOTD before mktemp's own line: accept only a
  // line that IS the template (the last one, which mktemp writes last).
  const candidates = out.stdout.split('\n').map(line => line.trim()).filter(line => PRIVATE_PATCH_DIR_RE.test(line))
  const dir = candidates.at(-1)
  if (dir === undefined) {
    throw new GitOpError(`unexpected mktemp output: ${JSON.stringify(out.stdout.slice(0, 80))}`)
  }
  return dir
}

/** Create a commit. */
export async function commitAll(alias: string, root: string, message: string, amend = false): Promise<string> {
  const out = await run(alias, commitCommand(root, { message, amend }))
  return out.stdout
}

/** Last commit message (drives the amend flow). */
export async function lastCommitMessage(alias: string, root: string): Promise<string> {
  return (await tryRun(alias, headMessageCommand(root), 30_000)).trim()
}

/**
 * fetch / pull / push / sync.
 *
 * Every branch here is a NETWORK verb (`{ lane: 'network' }`): each one can hold a
 * channel for `networkBudgetMs`, so it spends the host's small network budget
 * rather than the repository-read one the rest of this module uses.
 */
export async function syncRepo(alias: string, root: string, kind: 'fetch' | 'pull' | 'push' | 'sync'): Promise<string> {
  const network = { lane: 'network' } as const
  if (kind === 'fetch') return (await run(alias, fetchCommand(root), longTimeoutMs(), network)).stdout
  if (kind === 'pull') return (await run(alias, pullCommand(root), longTimeoutMs(), network)).stdout
  if (kind === 'push') return (await run(alias, pushCommand(root), longTimeoutMs(), network)).stdout
  const pulled = (await run(alias, pullCommand(root), longTimeoutMs(), network)).stdout
  const pushed = (await run(alias, pushCommand(root), longTimeoutMs(), network)).stdout
  return `${pulled}\n${pushed}`.trim()
}

/**
 * Push to an explicit remote with an explicit refspec (Gerrit review flow:
 * `HEAD:refs/for/<branch>`). Same timeout budget as the other network verbs.
 */
export async function pushWithRefspec(alias: string, root: string, remote: string, refspec: string): Promise<string> {
  // A refspec push is the review-upload path (Gerrit): same network verb, same
  // 20-minute budget, so it must not sit in an exec slot either.
  const out = await run(alias, pushRefspecCommand(root, remote, refspec), longTimeoutMs(), { lane: 'network' })
  return `${out.stdout}\n${out.stderr}`.trim()
}

export interface NetworkStreamHandlers {
  onData?: (stream: 'out' | 'err', text: string) => void
  signal?: AbortSignal
}

/**
 * Run one network verb over the STREAMING exec route and accumulate its log.
 *
 * Stops at the first failing step (a sync whose pull failed must not push a
 * half-merged tree). The caller owns the live panel; this returns only once the
 * whole verb has settled, with `output` capped to its tail.
 */
export async function streamNetworkVerb(
  alias: string,
  root: string,
  kind: 'fetch' | 'pull' | 'push' | 'sync',
  push: PushTarget,
  handlers: NetworkStreamHandlers = {},
): Promise<{ result: RemoteExecResult; output: string }> {
  const timeoutMs = networkBudgetMs(gitTimeoutMs())
  let output = ''
  let result: RemoteExecResult | undefined
  for (const command of networkCommands(root, kind, push)) {
    result = await api.execStream(alias, command, timeoutMs, {
      // A network verb for the HOST as well: its channel comes from the small
      // network budget, so a push that hangs for its whole 20-minute budget
      // cannot starve status refreshes / the monitor / the agent tools.
      lane: 'network',
      ...(handlers.signal === undefined ? {} : { signal: handlers.signal }),
      onData: (stream, text) => {
        output = appendExecOutput(output, text)
        handlers.onData?.(stream, text)
      },
    })
    if (!result.success) break
    if (kind === 'sync') output = appendExecOutput(output, '\n')
  }
  return { result: result as RemoteExecResult, output }
}

/** Normalise a user-typed patch file name, or refuse it. */
export function patchFileName(input: string): string | undefined {
  const name = input.trim()
  if (name === '' || name === '.' || name === '..') return undefined
  // A plain file name only: the patch lands in the repository root, so any
  // separator (or a control character that could smuggle a second shell
  // word past the quoting in patchGenerateCommand) refuses the name. DEL is
  // in the set on purpose: exactly `assertPatchFileName`'s classes (D6-N7),
  // so a name refused here is refused there and nowhere in between.
  if (/[/\\\u0000-\u001f\u007f]/.test(name)) return undefined
  return name.endsWith('.patch') ? name : `${name}.patch`
}

/** What an lstat answer says is at the patch destination. */
export type PatchTargetKind = 'file' | 'symlink' | 'directory' | 'other'

/** Classify one `fileOp.stat` (lstat) answer for a patch destination. */
export function patchTargetKind(entry: Pick<RemoteFileEntry, 'isDir' | 'isSymlink' | 'mode'>): PatchTargetKind {
  if (entry.isSymlink) return 'symlink'
  if (entry.isDir) return 'directory'
  // The destination is replaced by a rename, so only a regular file may be
  // overwritten; a FIFO/socket/device node is refused like a symlink.
  return (entry.mode & 0o170000) === 0o100000 ? 'file' : 'other'
}

/**
 * True only when the host's stat failure positively means "no such file".
 *
 * A timeout, a permission error or a dropped link says nothing about whether
 * something already exists at the path — reading those as "absent" skipped the
 * overwrite confirmation entirely and let the command replace the file.
 */
export function isMissingStatError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /no such file|no such directory|file not found|path not found|file does not exist|path does not exist|cannot find the file|\bENOENT\b/i.test(message)
}

/** Outcome of the preflight `fileOp.stat` before a patch is generated. */
export type PatchTargetProbe =
  | { kind: 'missing' }
  | { kind: 'file' }
  | { kind: 'refused'; reason: Exclude<PatchTargetKind, 'file'> }
  | { kind: 'error'; error: string }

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
export async function probePatchTarget(alias: string, path: string): Promise<PatchTargetProbe> {
  try {
    const kind = patchTargetKind(await api.fileOp.stat(alias, path))
    return kind === 'file' ? { kind: 'file' } : { kind: 'refused', reason: kind }
  } catch (error) {
    if (isMissingStatError(error)) return { kind: 'missing' }
    return { kind: 'error', error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Generate a patch file through the STREAMING exec route (the panel shows
 * the command's own output live, like fetch/pull). Unary fallback for older
 * Hosts without the stream route goes through `runPatchGenerate`.
 */
export async function streamPatchGenerate(
  alias: string,
  root: string,
  kind: PatchKind,
  fileName: string,
  handlers: NetworkStreamHandlers = {},
): Promise<{ result: RemoteExecResult; output: string }> {
  let output = ''
  const result = await api.execStream(alias, patchGenerateCommand(root, kind, fileName), longTimeoutMs(), {
    // The unary fallback goes through `run`, whose default lane is `git`; the
    // streamed path must name the same channel or it parks a shared exec slot
    // for the whole (up to 20-minute) patch budget.
    lane: 'git',
    ...(handlers.signal === undefined ? {} : { signal: handlers.signal }),
    onData: (stream, text) => {
      output = appendExecOutput(output, text)
      handlers.onData?.(stream, text)
    },
  })
  return { result, output }
}

/** Unary patch generation (older Hosts without the streaming route). */
export async function runPatchGenerate(
  alias: string,
  root: string,
  kind: PatchKind,
  fileName: string,
): Promise<string> {
  const out = await run(alias, patchGenerateCommand(root, kind, fileName), longTimeoutMs())
  return `${out.stdout}\n${out.stderr}`.trim()
}

/** Branch verbs. */
export async function branchOp(
  alias: string,
  root: string,
  op: { kind: 'checkout'; ref: string }
    | { kind: 'create'; name: string; from?: string }
    | { kind: 'delete'; name: string; force: boolean }
    | { kind: 'rename'; from: string; to: string }
    | { kind: 'merge'; ref: string }
    | { kind: 'publish'; name: string; remote: string },
): Promise<string> {
  switch (op.kind) {
    case 'checkout': return (await run(alias, checkoutCommand(root, op.ref), longTimeoutMs())).stdout
    case 'create': return (await run(alias, createBranchCommand(root, op.name, op.from), longTimeoutMs())).stdout
    case 'delete': return (await run(alias, deleteBranchCommand(root, op.name, op.force), 60_000)).stdout
    case 'rename': return (await run(alias, renameBranchCommand(root, op.from, op.to), 60_000)).stdout
    case 'merge': return (await run(alias, mergeCommand(root, op.ref), longTimeoutMs())).stdout
    // `publish` is `git push --set-upstream`: a network verb, so it spends the
    // network budget instead of an exec slot (the other branch verbs are local).
    case 'publish': {
      return (await run(alias, publishBranchCommand(root, op.name, op.remote), longTimeoutMs(), { lane: 'network' })).stdout
    }
    default: return ''
  }
}

/** Remote verbs. */
export async function remoteOp(
  alias: string,
  root: string,
  op: { kind: 'add'; name: string; url: string }
    | { kind: 'remove'; name: string }
    | { kind: 'setUrl'; name: string; url: string },
): Promise<string> {
  switch (op.kind) {
    case 'add': return (await run(alias, addRemoteCommand(root, op.name, op.url), 60_000)).stdout
    case 'remove': return (await run(alias, removeRemoteCommand(root, op.name), 60_000)).stdout
    case 'setUrl': return (await run(alias, setRemoteUrlCommand(root, op.name, op.url), 60_000)).stdout
    default: return ''
  }
}

/** Stash verbs. */
export async function stashOp(
  alias: string,
  root: string,
  op: { kind: 'save'; message: string; includeUntracked: boolean }
    | { kind: 'apply'; ref: string }
    | { kind: 'pop'; ref: string }
    | { kind: 'drop'; ref: string },
): Promise<string> {
  switch (op.kind) {
    case 'save': return (await run(alias, stashSaveCommand(root, op.message, op.includeUntracked), 60_000)).stdout
    case 'apply': return (await run(alias, stashApplyCommand(root, op.ref), 60_000)).stdout
    case 'pop': return (await run(alias, stashPopCommand(root, op.ref), 60_000)).stdout
    case 'drop': return (await run(alias, stashDropCommand(root, op.ref), 60_000)).stdout
    default: return ''
  }
}

/** Check out one commit (detached HEAD; the UI warns first). */
export async function checkoutCommit(alias: string, root: string, hash: string): Promise<string> {
  return (await run(alias, checkoutCommand(root, assertRef(hash)), longTimeoutMs())).stdout
}

// ------------------------------------------------------------------ search

/** One file-name search hit. */
export interface SearchHit {
  /** Workspace-root-relative path (relative to the root it was found under). */
  path: string
  name: string
  dir: string
  isDir: boolean
  /** Owning root id when a multi-root fan-out tagged the hit. */
  rootId?: string
}

/** Sanitize a name fragment for the remote `find` pattern. */
function assertQuery(query: string): string {
  const clean = query.replace(/['"\\\0\r\n]/g, '').trim()
  if (clean === '') throw new GitOpError('empty query')
  if (clean.length > 128) throw new GitOpError('query too long')
  return clean
}

/**
 * Directory names a NAME search never walks.
 *
 * The old `find` prune list plus one addition: `out` is build output (the
 * content search already prunes it), and on an AOSP tree with a populated `out/`
 * walking it would cost far more than the depth cap it replaces ever did.
 */
const NAME_PRUNE_DIRS = ['.git', 'node_modules', '.venv', 'dist', 'build', 'out']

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
export async function searchFiles(
  alias: string,
  root: string,
  query: string,
  limit = 120,
  depth = 12,
): Promise<{ hits: SearchHit[]; truncated: boolean }> {
  const clean = assertQuery(query)
  const cap = Math.min(Math.max(Math.floor(limit), 1), 400)
  const pattern = `*${clean}*`
  const prunes = NAME_PRUNE_DIRS.map(name => `-g ${shQuote(`!**/${name}/**`)}`).join(' ')
  const rg = `rg --files --no-ignore --hidden --iglob ${shQuote(pattern)} ${prunes} ${shQuote(root)}`
  // `-printf '%p\t%y'` carries the entry type, because `find -print` never emits
  // a trailing slash for directories — the old `line.endsWith('/')` test could
  // therefore never be true and every hit was reported as a file (so a directory
  // hit was routed into openFile). GNU/BusyBox find support -printf; the
  // content-search builder already depends on GNU grep flags. rg's `--files`
  // prints bare paths (files only), which the parser below already tolerates.
  const find = `find ${shQuote(root)} -maxdepth ${depth} `
    + `\\( ${NAME_PRUNE_DIRS.map(name => `-name ${shQuote(name)}`).join(' -o ')} \\) -prune -o `
    + `\\( -type f -o -type d \\) -iname ${shQuote(pattern)} -printf '%p\\t%y\\n'`
  /**
   * The old `… 2>/dev/null | head` reported head's exit 0 for every failure:
   * an invalid glob or a missing scope read as "no matching files". Keep the
   * cap (head still stops a huge walk early) but park the tool's own status in
   * a temp file, forward its stderr, and exit with THAT status — `searchFiles`
   * can then tell "no match" (rg exit 1, empty stderr) from a real error.
   */
  const command = [
    `d=$(mktemp -d) || exit 1`,
    `trap 'rm -rf "$d"' 0 1 2 15`,
    `if command -v rg >/dev/null 2>&1; then`,
    `  { ${rg} 2>"$d/err"; printf '%s' $? > "$d/st"; } | head -n ${cap + 1}`,
    `else`,
    `  { ${find} 2>"$d/err"; printf '%s' $? > "$d/st"; } | head -n ${cap + 1}`,
    `fi`,
    `cat "$d/err" >&2`,
    `st=$(cat "$d/st" 2>/dev/null)`,
    `[ -n "$st" ] || st=1`,
    `rm -rf "$d"`,
    `exit "$st"`,
  ].join('\n')
  const result = await api.exec(alias, command, 90_000, {}, 'git')
  const lines = result.stdout.split('\n').map(line => line.trim()).filter(line => line !== '')
  if (!result.success && lines.length === 0) {
    const detail = result.stderr.trim()
    // `rg` exits 1 when there is simply no match (stderr empty): that is a
    // result, not an error. A real diagnosis or a transport failure is thrown
    // so SearchView's catch shows it instead of "no matching files".
    if (detail !== '') throw new GitOpError(detail)
    if (result.exitCode !== 1) {
      throw new GitOpError(result.error ?? (result.timedOut ? 'search timed out' : `search failed [exit code: ${result.exitCode ?? '?'}]`))
    }
  }
  const truncated = lines.length > cap
  const base = root.replace(/\/+$/, '')
  const hits: SearchHit[] = []
  for (const raw of lines.slice(0, cap)) {
    const isDir = raw.endsWith('\td')
    const line = isDir || raw.endsWith('\tf') ? raw.slice(0, -2) : raw
    const rel = line.startsWith(`${base}/`) ? line.slice(base.length + 1) : line
    const cut = rel.lastIndexOf('/')
    hits.push({
      path: rel,
      name: cut < 0 ? rel : rel.slice(cut + 1),
      dir: cut < 0 ? '' : rel.slice(0, cut),
      isDir,
    })
  }
  return { hits, truncated }
}

/** Read a remote file as text/base64 (used by the previews). */
export async function readRemoteFile(alias: string, fullPath: string): Promise<RemoteRead> {
  return api.fileOp.read(alias, fullPath)
}

/** The terminal API base (kept here so both halves agree on the route table). */
export { REMOTE_API }
