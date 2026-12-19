/**
 * Remote command builders and reply parsers for the session change ledger.
 *
 * Why this module exists: `@deepseek-ai/dsh-workspace-changes` (and the first
 * cut of this plugin) answer "what did this session change?" by staging the
 * whole worktree (`git add --all`) and diffing two trees. On a monorepo the
 * staging step alone ran past 40s without finishing, so the panel never left
 * "正在统计". Measured on a real AOSP checkout with a warm cache, same repo:
 *
 * | command                                      | time   |
 * | -------------------------------------------- | ------ |
 * | `git diff-files --name-status -z`            | 1.40s  |
 * | `git status --porcelain -z -uno`             | 1.67s  |
 * | `git ls-files --others --exclude-standard -z`| 11.25s |
 * | `git add --all` (the old baseline)           | >40s   |
 *
 * So the cheap path is: ask git *which* paths changed (status), read only those
 * paths' bytes, and diff locally. Cost becomes proportional to what the session
 * touched instead of to the size of the repository.
 *
 * Everything here is pure string in / string out — no pool, no fs, no DSH
 * import — so the recorder owns all the IO and this half stays testable.
 *
 * ## Paths, quoting, exit codes
 *
 * Every path is a POSIX absolute path on the host and every shell word is
 * single-quoted ({@link shq}); a path that reaches a shell unquoted is a bug.
 * A command exits `0` when it produced a reply, `90` when its root directory
 * does not exist (a stale alias), `92` when the host has no `base64`, and
 * otherwise with git's own exit status. The per-file problems of the read
 * commands (missing, unreadable, too big) are *not* failures: they are flags
 * inside a successful reply.
 *
 * ## Read reply wire format
 *
 * One block per requested path, in request order:
 *
 * ```
 * @@RVS-FILE <base64(path)> ok@@
 * <base64(content)>
 * @@RVS-FILE <base64(path)> big@@
 * @@RVS-FILE <base64(path)> absent@@
 * ```
 *
 * - Paths travel base64-encoded in the marker so spaces, quotes, CJK and even
 *   newlines cannot break the framing; content travels base64-encoded on the
 *   single line after the marker so NUL bytes and `\r\n` survive a text-only
 *   transport (one line, no wrapping — the shell strips base64's newlines).
 * - `ok` is followed by exactly one content line. An empty file is an empty
 *   content line (a bare `\n` after the marker line).
 * - `big` means "not transferred": the file alone is over `capBytes`, or the
 *   running total would pass `totalCapBytes`.
 * - `absent` means the path is not there *or* could not be read (permissions,
 *   a directory, a dangling blob); the recorder treats both as "no content".
 *
 * Binary detection is deliberately done in {@link parseReads} (any NUL byte in
 * the decoded content) rather than in the shell: one definition of "binary" for
 * every caller, and no dependence on `grep`/`od` behaviour across hosts.
 */

/** What happened to one path in this session. */
export type ChangeStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U' | '?'

/** One changed path, relative to the session root. */
export interface StatusEntry {
  path: string
  status: ChangeStatus
  /**
   * Where a rename/copy came FROM, when git reported one.
   *
   * The new path alone makes the file read as a whole-file creation (the old
   * content sits at the old path); with the source recorded the recorder can
   * take the `before` side from there and diff the rename like an edit.
   */
  oldPath?: string
}

/** What one read asked for and what came back. */
export interface ReadResult {
  /** Decoded text, or null when nothing usable was transferred. */
  text: string | null
  /** Withheld because of a size cap (single file or the running total). */
  truncated: boolean
  /** The content contains a NUL byte, so it is not text. */
  binary: boolean
  /** Not there, or unreadable. */
  absent: boolean
  /**
   * Modification time in whole seconds (worktree reads only).
   *
   * A large file whose bytes were withheld can still be compared by mtime: two
   * equal mtimes mean the session did not touch it, which is the difference
   * between a clean list and one padded with every big file the checkout
   * happens to carry. Zero when the host could not answer.
   */
  mtime?: number
  /** Size in bytes, when known (`0` for a missing path). */
  size?: number
}

/** Exit statuses of the read commands (git's own statuses pass through as-is). */
export const READ_EXIT = {
  /** The reported root does not exist on the host (stale alias). */
  noRoot: 90,
  /**
   * No `base64` on the host. Probed up front because without it every read
   * would come back empty and look like "this file has no content", which is a
   * far worse failure than a clear refusal.
   */
  noBase64: 92,
} as const

/** Marker that starts one file block in a read reply. */
const FILE_MARKER = '@@RVS-FILE '

/**
 * Strict UTF-8 decoder — one instance, reused.
 *
 * A file's bytes are only "text" if they decode as UTF-8; anything else used to be
 * decoded lossily into U+FFFD, which made the panel show mojibake with counts that
 * were pure fiction AND made every revert fail (the patch's context lines could
 * never match the real bytes). "Not decodable" is reported as binary instead — the
 * one honest answer, and the one the undo path already refuses to touch.
 *
 * `ignoreBOM: true` is required, despite the confusing name: with the default
 * (false) the decoder CONSUMES a leading UTF-8 BOM, while the editor's read path
 * (`sftp.ts` → `Buffer.toString('utf8')`) keeps it. Stripping it here would make
 * the ledger's text one code point shorter than the file on disk; the patch the
 * undo path builds from that text then lacks the BOM on the first line and
 * `git apply -R` rejects it (fail-closed, but the revert is unusable), and the
 * first-line inline marks shift by one column.
 */
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Decode strict UTF-8, or undefined when the bytes are not valid UTF-8. */
function decodeUtf8Strict(bytes: Buffer): string | undefined {
  try {
    return strictUtf8.decode(bytes)
  } catch {
    return undefined
  }
}

/** POSIX single-quote one shell word. Throws on NUL, which no shell can carry. */
function shq(word: string): string {
  if (word.includes('\0')) throw new Error('NUL byte in shell word')
  return `'${word.replace(/'/g, `'\\''`)}'`
}

/** `base64` of a UTF-8 string, for the marker's path field. */
function pathToken(path: string): string {
  return Buffer.from(path, 'utf8').toString('base64')
}

/** `cd` into the root, or exit with {@link READ_EXIT.noRoot}. */
function cdLine(root: string): string {
  return `cd ${shq(root)} || exit ${READ_EXIT.noRoot}`
}

/** A cap is a byte count: non-negative, integral, and never NaN. */
function capOf(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.floor(value))
}

/**
 * Tracked paths that changed, HEAD/index vs worktree, staged changes included.
 *
 * `-uno` is what keeps this cheap: untracked detection is the expensive half
 * (11s above) and it is answered by {@link untrackedCommand} instead. `-- .`
 * scopes the walk to the session root, so a session sitting in one package of
 * a monorepo does not pay for the rest.
 *
 * @param root - remote absolute POSIX directory (the session cwd).
 * @returns a `sh` script printing NUL-separated porcelain v1 records.
 */
export function trackedStatusCommand(root: string): string {
  return [cdLine(root), 'git --no-pager status --porcelain -z -uno -- .'].join('\n')
}

/**
 * The path of `root` inside its repository (`''` at the top, `sub/` below it).
 *
 * `git status --porcelain` prints REPOSITORY-relative paths even from a
 * subdirectory, while every other command here (`ls-files`, the worktree
 * reads) speaks cwd-relative paths. The recorder re-relativizes the tracked
 * entries by this prefix so `entry.path` is always relative to the ledger
 * root; {@link readHeadCommand} likewise needs it because `HEAD:<path>` is
 * resolved from the repository top, not from the cwd.
 */
export function repoPrefixCommand(root: string): string {
  return [cdLine(root), 'git rev-parse --show-prefix'].join('\n')
}

/** Whether an absolute directory exists on the host (`test -d`). */
export function directoryExistsCommand(path: string): string {
  return `test -d ${shq(path)}`
}

/**
 * Directory names the ledger does not count as session changes.
 *
 * Build output and dependency caches are the two things a build leaves behind,
 * and neither is this session's work. `--exclude-standard` only covers what the
 * repository's own ignore rules name, so a checkout whose build directory is NOT
 * ignored pays twice: thousands of paths fill the 500-row list (sorted, and
 * `build/`/`out/` sort BEFORE `src/`, so the real changes get truncated away) and
 * every listed path costs a read out of the 8 MiB transfer budget.
 *
 * The names mirror the three lists the plugin already prunes by elsewhere
 * (`client/quickopen-model.ts` `EXCLUDED_DIRECTORIES`, `p2/file-refs.ts`
 * `REMOTE_FILE_SEARCH_EXCLUDED_DIRECTORIES`, `search-ops.ts` `PRUNE_DIRS`). One
 * vocabulary, four consumers: fold them into a shared module when one of those
 * surfaces is next touched, instead of adding a fifth spelling here.
 */
export const UNTRACKED_EXCLUDED_DIRECTORIES: readonly string[] = [
  '.git', 'node_modules', 'dist', 'build', 'out', 'coverage', 'target',
  '.next', '.nuxt', '.turbo', '.venv', '__pycache__', '.pytest_cache',
  '.mypy_cache', '.gradle',
]

/** Ceiling on the pathspecs one command carries (a cap, not a policy). */
const MAX_EXCLUDE_DIRS = 32

/**
 * Keep only directory names a pathspec may name safely.
 *
 * A value that is absolute, carries a separator, walks up or looks like a flag
 * is DROPPED rather than rejected: the list is configuration, and one bad entry
 * must not stop the scan — the scan's job is to say what changed, not to police
 * a setting. Dropping is also the conservative direction: a name that is not
 * excluded is merely visible, while a malformed pathspec would hide paths the
 * user never asked to hide (or turn `--exclude` into another flag).
 *
 * @param dirs - candidate names (undefined = none).
 * @returns the usable names, deduplicated, in the given order.
 */
export function excludeDirNames(dirs: readonly string[] | undefined): string[] {
  const kept: string[] = []
  for (const raw of dirs ?? []) {
    const name = raw.trim()
    if (name === '' || name === '.' || name === '..') continue
    if (name.includes('/') || name.includes('\\') || name.includes('\0')) continue
    // A pathspec is a PATTERN: `a*b` would exclude far more than the name says,
    // and the panel would report that pattern as if it were a directory.
    if (/[*?[\]]/.test(name)) continue
    // A leading `-` would reach git as a flag, not a pathspec.
    if (name.startsWith('-')) continue
    if (kept.includes(name)) continue
    if (kept.length >= MAX_EXCLUDE_DIRS) break
    kept.push(name)
  }
  return kept
}

/**
 * New files git is not tracking yet (the ones a session usually creates).
 *
 * `--directory` is the load-bearing flag. Without it git descends into every
 * untracked directory and prints one path per FILE: measured on the reference
 * monorepo that is 11.25s warm, and on a cold AOSP checkout past a minute. With
 * it, an untracked directory is reported ONCE as `dir/` (trailing slash) and git
 * stops descending — a build tree or an un-ignored dependency tree costs one
 * record instead of thousands of `stat`s. The scan still has to walk the tracked
 * part of the tree, but the expensive half is exactly the part that is skipped.
 *
 * The semantic cost is that the answer now names directories; the caller expands
 * the ones it still wants files for with {@link untrackedExpandCommand}, within
 * bounds of its own (see `UNTRACKED_EXPAND_DIRS` in `recorder.ts`). A file that
 * git reports directly is already the final answer.
 *
 * The exclusions are pushed down as pathspecs (`:(exclude)out`) rather than
 * filtered after the fact, so those paths never cross the wire and never enter
 * the 500-row cap. Measured on a tree with 3000 build outputs + 300 sources:
 * 3300 records / 61.5 KB unfiltered versus 300 records / 6.8 KB with two
 * exclusions.
 *
 * @param root - remote absolute POSIX directory (the session cwd).
 * @param excludeDirs - directory names to leave out (see {@link excludeDirNames}).
 * @returns a `sh` script printing NUL-separated paths.
 */
export function untrackedCommand(root: string, excludeDirs: readonly string[] = []): string {
  const excludes = excludeDirNames(excludeDirs).map(name => shq(`:(exclude)${name}`))
  const pathspec = ['--', '.', ...excludes].join(' ')
  return [cdLine(root), `git ls-files --others --exclude-standard -z --directory ${pathspec}`].join('\n')
}

/**
 * Whether a `--directory` record names a collapsed DIRECTORY.
 *
 * git marks one with a trailing slash; a record without it is a file, which is
 * already the final answer and must not be expanded again.
 */
export function isUntrackedDirectoryPath(path: string): boolean {
  return path.endsWith('/')
}

/**
 * List the files inside EVERY directory a {@link untrackedCommand} walk
 * collapsed, in ONE command.
 *
 * Same walk, same exclusions, minus `--directory`: the caller gets file paths
 * again. One command for all of them on purpose — git also collapses directories
 * that hold nothing but IGNORED files (`build/` full of gitignored output) and
 * empty ones, so a per-directory loop would spend a whole round trip (and one of
 * the expansion slots) proving that such a directory has no visible file inside.
 * Batched, an empty directory costs nothing and cannot push a real one out of
 * the slot budget.
 *
 * Every directory comes from git's own output, but each still crosses a shell, so
 * each goes through {@link shq} — a directory named `it's a 目录` is one quoted
 * argument, never a second command or a flag.
 *
 * The trailing slash the fast walk adds is dropped: the pathspec names the
 * directory either way, and a bare path keeps this builder from ever emitting
 * `-- ''` (which would mean "the whole repository").
 *
 * M-01 follow-up (audit N-1 / NB-1): a collapsed directory name is repository
 * content and may literally be a pathspec magic signature (`:(glob)*`,
 * `:(exclude)x`). Each target therefore carries the per-pathspec `:(literal)`
 * magic so git matches the name literally. A global `--literal-pathspecs`
 * would also turn the `:(exclude)` entries below into literal names, so the
 * per-pathspec prefix is the form that keeps those exclusions working.
 *
 * @param root - remote absolute POSIX directory (the session cwd).
 * @param dirs - collapsed directories from {@link untrackedCommand}, with or
 *   without their trailing slashes.
 * @param excludeDirs - the same exclusions the fast walk used (nested build
 *   output inside a collapsed directory must stay out too).
 */
export function untrackedExpandCommand(root: string, dirs: readonly string[], excludeDirs: readonly string[] = []): string {
  const targets = dirs.map(dir => dir.replace(/\/+$/, '')).filter(dir => dir !== '')
  if (targets.length === 0) throw new Error('untracked expand needs at least one directory path')
  const excludes = excludeDirNames(excludeDirs).map(name => shq(`:(exclude)${name}`))
  const pathspec = [...targets.map(dir => shq(`:(literal)${dir}`)), ...excludes].join(' ')
  return [cdLine(root), `git ls-files --others --exclude-standard -z -- ${pathspec}`].join('\n')
}

/**
 * Parse `git status --porcelain -z -uno` output.
 *
 * Porcelain v1 with `-z` writes `XY <path>\0`, and for a rename or copy the
 * source path follows as its own record: `R  <new>\0<old>\0` (verified against
 * git 2.x: the NEW path comes first). The source record is consumed as the
 * entry's {@link StatusEntry.oldPath}, not parsed as its own entry; the new
 * path stays `path` — the only path the editor can open.
 *
 * The two status columns mean "index vs HEAD" (X) and "worktree vs index" (Y);
 * one letter is reported, chosen for how the file reads in a session review:
 * conflict > deleted > renamed > copied > added > typechange > modified.
 *
 * @param stdout - raw reply of {@link trackedStatusCommand}.
 */
export function parseStatusZ(stdout: string): StatusEntry[] {
  const entries: StatusEntry[] = []
  const records = stdout.split('\0')
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    // Shortest legal record is "XY p": two status columns, a space, one byte.
    if (record === undefined || record.length < 4) continue
    const x = record.charAt(0)
    const y = record.charAt(1)
    if (record.charAt(2) !== ' ') continue
    const path = record.slice(3)
    if (path === '') continue
    let oldPath: string | undefined
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      // The next record is the source half of the rename/copy.
      index += 1
      const source = records[index]
      if (source !== undefined && source !== '') oldPath = source
    }
    entries.push(oldPath === undefined ? { path, status: statusOf(x, y) } : { path, status: statusOf(x, y), oldPath })
  }
  return entries
}

/** Collapse porcelain's two columns into the one letter a review panel shows. */
function statusOf(x: string, y: string): ChangeStatus {
  const both = `${x}${y}`
  // Untracked: only reachable if a caller stops using `-uno`.
  if (x === '?' || y === '?') return '?'
  // Unmerged: 'U' on either side, or the both-added / both-deleted shapes.
  if (x === 'U' || y === 'U' || both === 'AA' || both === 'DD') return 'U'
  // Deleted beats everything else: the file is gone, and that is what the panel
  // must say (a rename-then-delete or add-then-delete still leaves nothing).
  if (x === 'D' || y === 'D') return 'D'
  if (x === 'R' || y === 'R') return 'R'
  if (x === 'C' || y === 'C') return 'C'
  if (x === 'A' || y === 'A') return 'A'
  if (x === 'T' || y === 'T') return 'T'
  return 'M'
}

/**
 * Parse `git ls-files --others --exclude-standard -z` output into untracked
 * entries. Git already filtered ignored files out, and its paths are never
 * quoted in `-z` mode.
 */
export function parseUntrackedZ(stdout: string): StatusEntry[] {
  const entries: StatusEntry[] = []
  for (const record of stdout.split('\0')) {
    if (record === '') continue
    entries.push({ path: record, status: '?' })
  }
  return entries
}

/**
 * Read several worktree files in one remote run.
 *
 * One `sh` script walks the paths in order and emits a {@link ReadResult} block
 * per path. Sizes come from `wc -c` before anything is transferred, so a 4GB
 * build artifact costs one `stat` instead of 5GB of base64; the running total
 * stops the reply from growing past `totalCapBytes`, after which the remaining
 * paths are reported `big` without being read.
 *
 * A symlink reports its target as content, because that is what git stores for
 * mode 120000 — catting the link's target file would diff the wrong bytes.
 *
 * @param root - remote absolute POSIX directory (the session cwd).
 * @param paths - paths relative to `root`.
 * @param capBytes - per-file cap; larger files are reported `big`.
 * @param totalCapBytes - cap on the sum of transferred content bytes.
 */
export function readWorktreeCommand(
  root: string,
  paths: readonly string[],
  capBytes: number,
  totalCapBytes: number,
): string {
  const script = [
    'set -u',
    `command -v base64 >/dev/null 2>&1 || exit ${READ_EXIT.noBase64}`,
    cdLine(root),
    `rvs_cap=${capOf(capBytes)}`,
    `rvs_ttl=${capOf(totalCapBytes)}`,
    'rvs_total=0',
    '# rvs_one <base64(path)> <path>: emit one @@RVS-FILE block.',
    'rvs_one() {',
    '  rvs_b=$1',
    '  rvs_p=$2',
    '  rvs_src=missing',
    '  rvs_n=0',
    '  if [ -L "$rvs_p" ]; then',
    '    if rvs_v=$(readlink -- "$rvs_p" 2>/dev/null); then',
    '      rvs_src=symlink',
    '      # Bytes, not characters: the caps below are byte budgets.',
    '      rvs_n=$(printf "%s" "$rvs_v" | wc -c | tr -d " ")',
    '    fi',
    '  elif [ -f "$rvs_p" ] && [ -r "$rvs_p" ]; then',
    '    rvs_n=$(wc -c < "$rvs_p" 2>/dev/null | tr -d " ")',
    '    case $rvs_n in',
    '      ""|*[!0-9]*) rvs_n=0 ;;',
    '      *) rvs_src=file ;;',
    '    esac',
    '  fi',
    '  if [ "$rvs_src" = missing ]; then',
    '    printf \'@@RVS-FILE %s %s 0 0@@\\n\' "$rvs_b" absent',
    '    return 0',
    '  fi',
    '  # mtime is what lets a caller rule out "unchanged" for a file whose bytes',
    '  # were withheld by the caps below.',
    '  rvs_m=$(stat -c %Y -- "$rvs_p" 2>/dev/null || echo 0)',
    '  case $rvs_m in ""|*[!0-9]*) rvs_m=0 ;; esac',
    '  if [ "$rvs_n" -gt "$rvs_cap" ] || [ "$((rvs_total + rvs_n))" -gt "$rvs_ttl" ]; then',
    '    printf \'@@RVS-FILE %s %s %s %s@@\\n\' "$rvs_b" big "$rvs_m" "$rvs_n"',
    '    return 0',
    '  fi',
    '  if [ "$rvs_src" = symlink ]; then',
    '    rvs_e=$(printf "%s" "$rvs_v" | base64 | tr -d "\\n")',
    '  else',
    '    rvs_e=$(base64 < "$rvs_p" 2>/dev/null | tr -d "\\n")',
    '    # A non-empty file that produced no bytes vanished under us.',
    '    if [ -z "$rvs_e" ] && [ "$rvs_n" -gt 0 ]; then',
    '      printf \'@@RVS-FILE %s %s 0 0@@\\n\' "$rvs_b" absent',
    '      return 0',
    '    fi',
    '  fi',
    '  printf \'@@RVS-FILE %s %s %s %s@@\\n%s\\n\' "$rvs_b" ok "$rvs_m" "$rvs_n" "$rvs_e"',
    '  rvs_total=$((rvs_total + rvs_n))',
    '  return 0',
    '}',
    ...paths.map(path => `rvs_one ${shq(pathToken(path))} ${shq(path)}`),
  ]
  return script.join('\n')
}

/**
 * Read several `HEAD:<path>` blobs in one remote run — the "before" side of a
 * file that was already committed and clean when the session started.
 *
 * `git cat-file -s` answers existence *and* size before any bytes move, so the
 * caps are exact, and a path that is not in `HEAD` (a new file, a repository
 * with no commit yet, a submodule gitlink) is reported `absent` rather than
 * failing the whole read. `cat-file blob` is used instead of `show` on purpose:
 * no textconv, no filters, no pager — the bytes git will diff.
 *
 * @param root - remote absolute POSIX directory (the session cwd).
 * @param paths - paths relative to `root`.
 * @param capBytes - per-file cap; larger blobs are reported `big`.
 * @param totalCapBytes - cap on the sum of transferred content bytes.
 * @param repoPrefix - `root`'s path inside the repository (see
 *   {@link repoPrefixCommand}); `''` when `root` IS the top, which is the
 *   common case and keeps the command byte-identical to the unprefixed form.
 */
export function readHeadCommand(
  root: string,
  paths: readonly string[],
  capBytes: number,
  totalCapBytes: number,
  repoPrefix = '',
): string {
  // `HEAD:<path>` resolves from the repository top, so a ledger rooted in a
  // subdirectory must name the blob `<prefix><path>`. The prefix travels as a
  // single-quoted shell variable: its VALUE is never re-expanded inside the
  // double-quoted spec, so a directory named `$(...)` stays inert.
  const blobSpec = repoPrefix === '' ? 'HEAD:$rvs_p' : 'HEAD:${rvs_pre}$rvs_p'
  const script = [
    'set -u',
    `command -v base64 >/dev/null 2>&1 || exit ${READ_EXIT.noBase64}`,
    cdLine(root),
    ...(repoPrefix === '' ? [] : [`rvs_pre=${shq(repoPrefix)}`]),
    `rvs_cap=${capOf(capBytes)}`,
    `rvs_ttl=${capOf(totalCapBytes)}`,
    'rvs_total=0',
    '# rvs_one <base64(path)> <path>: emit one @@RVS-FILE block.',
    'rvs_one() {',
    '  rvs_b=$1',
    '  rvs_p=$2',
    '  rvs_n=',
    `  if ! rvs_n=$(git cat-file -s "${blobSpec}" 2>/dev/null); then`,
    '    printf \'@@RVS-FILE %s absent 0 0@@\\n\' "$rvs_b"',
    '    return 0',
    '  fi',
    '  rvs_n=$(printf "%s" "$rvs_n" | tr -d " ")',
    '  case $rvs_n in',
    '    ""|*[!0-9]*)',
    '      printf \'@@RVS-FILE %s absent 0 0@@\\n\' "$rvs_b"',
    '      return 0',
    '      ;;',
    '  esac',
    '  if [ "$rvs_n" -gt "$rvs_cap" ] || [ "$((rvs_total + rvs_n))" -gt "$rvs_ttl" ]; then',
    '    printf \'@@RVS-FILE %s big 0 %s@@\\n\' "$rvs_b" "$rvs_n"',
    '    return 0',
    '  fi',
    `  rvs_e=$(git cat-file blob "${blobSpec}" 2>/dev/null | base64 | tr -d "\\n")`,
    '  # Non-empty blob but no bytes decoded: not a blob (a tree or a gitlink).',
    '  if [ -z "$rvs_e" ] && [ "$rvs_n" -gt 0 ]; then',
    '    printf \'@@RVS-FILE %s absent 0 0@@\\n\' "$rvs_b"',
    '    return 0',
    '  fi',
    // A blob carries no mtime: the 0 means "this side cannot prove anything by
    // time", which is exactly how the ledger reads it.
    '  printf \'@@RVS-FILE %s ok 0 %s@@\\n%s\\n\' "$rvs_b" "$rvs_n" "$rvs_e"',
    '  rvs_total=$((rvs_total + rvs_n))',
    '  return 0',
    '}',
    ...paths.map(path => `rvs_one ${shq(pathToken(path))} ${shq(path)}`),
  ]
  return script.join('\n')
}

/**
 * Name every immediate subdirectory that is a git repository.
 *
 * A session working directory is often a CONTAINER for repositories (a root
 * that holds another repository inside it), and
 * `git status` at the container answers 128. This is a one-level `ls`-style
 * probe — bounded work, no `find` — so it can never become the expensive part
 * of a scan.
 *
 * It prints ALL matches on purpose: a workspace with several repositories has no
 * single right answer, and the caller must refuse to guess rather than pick the
 * first one. The SCM panel's explicit repository directory is the real answer.
 *
 * @param root - remote absolute POSIX directory (the session cwd).
 */
export function reposBelowCommand(root: string): string {
  return [
    'set -u',
    `cd ${shq(root)} || exit ${READ_EXIT.noRoot}`,
    'for rvs_d in */; do',
    '  [ -d "$rvs_d/.git" ] || continue',
    '  printf \'%s\\n\' "${rvs_d%/}"',
    'done',
  ].join('\n')
}

/**
 * Wording of the marker the pool appends when a command's stdout passes its
 * output cap (`appendCapped` in `pool.ts`). The limit in the middle is part of
 * the text (`2 MiB`, `9 MiB`, `120 KiB`, `512 bytes`), so this matches the
 * sentence and its closing bracket rather than the default size. Base64 and
 * the `@@RVS-FILE` framing cannot contain `[`, `]` or spaces, so a real block
 * can never trip this by accident.
 */
const OUTPUT_TRUNCATED_RE = /\[\.\.\. truncated: output exceeded [^\]\n]*\]/

/** What one {@link parseReads} reply carried, and whether it is a whole answer. */
export interface ReadReply {
  /** Decoded blocks, keyed by the requested path. */
  reads: Map<string, ReadResult>
  /**
   * False when the reply was cut by the exec output cap, or when any path in
   * `expectedPaths` has no block.
   *
   * A caller must not publish an incomplete reply as a snapshot: an `after`
   * side that is simply missing would read as "the file became empty" (a
   * whole-file deletion), a missing `head` side as "the file did not exist"
   * (a whole-file addition). The blocks that DID land before a cut are still
   * returned (with the cut one marked `truncated:true`), for diagnostics; the
   * `complete` flag is what licenses using them.
   */
  complete: boolean
  /** Requested paths that got no block at all (empty when complete). */
  missing: string[]
}

/**
 * Parse a {@link readWorktreeCommand} / {@link readHeadCommand} reply.
 *
 * Keys are the decoded paths, exactly as requested. A marker without its
 * content line can only mean the reply was cut short (a timeout killing the
 * pipe); such a path is reported truncated rather than as an empty file, so an
 * aborted read never masquerades as "the file is empty".
 *
 * The reply also carries the pool's output-cap marker when the exec hit its
 * stdout limit (`appendCapped`). That marker, and any requested path that has
 * no block, make the reply **incomplete** (`complete:false`) — half a base64
 * line is never decoded into a shorter "complete" text, and the caller is told
 * the map is not a snapshot. An `ok` block also has to account for exactly the
 * `size` bytes its header announced; a line that does not add up is reported
 * truncated (protection for a reply cut without a marker, e.g. a dead pipe).
 *
 * @param stdout - raw reply of either read command.
 * @param expectedPaths - the paths the command was asked for. Any one of them
 *   missing from the reply sets `complete:false`; omit only for a standalone
 *   parse with no expectation (marker detection still applies).
 */
export function parseReads(stdout: string, expectedPaths: readonly string[] = []): ReadReply {
  const results = new Map<string, ReadResult>()
  /** A block was cut / failed its size check: the reply is not a whole answer. */
  let cutBlock = false
  const marker = OUTPUT_TRUNCATED_RE.exec(stdout)
  const cutAt = marker === null ? -1 : marker.index
  // The marker is appended on its own line. Drop that leading newline before
  // splitting, so a block the cap cut in the middle of its content line still
  // looks unterminated to the checks below (instead of decoding the cut prefix).
  const body = cutAt < 0
    ? stdout
    : stdout.slice(0, cutAt > 0 && stdout[cutAt - 1] === '\n' ? cutAt - 1 : cutAt)
  const lines = body.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === undefined || !line.startsWith(FILE_MARKER)) continue
    const fields = line.slice(FILE_MARKER.length)
    if (!fields.endsWith('@@')) continue
    const parts = fields.slice(0, -2).split(' ')
    if (parts.length < 2) continue
    const token = parts[0] ?? ''
    const flags = parts[1] ?? ''
    const path = Buffer.from(token, 'base64').toString('utf8')
    if (path === '') continue
    // `<mtime> <size>` are optional so a reply from an older half still parses;
    // a missing pair simply means "no evidence from time or size".
    const mtime = parts.length > 3 ? Number.parseInt(parts[2] ?? '', 10) : Number.NaN
    const size = parts.length > 3 ? Number.parseInt(parts[3] ?? '', 10) : Number.NaN
    const stats = {
      ...(Number.isSafeInteger(mtime) && mtime > 0 ? { mtime } : {}),
      ...(Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
    }
    if (flags !== 'ok') {
      results.set(path, flags === 'big'
        ? { text: null, truncated: true, binary: false, absent: false, ...stats }
        : { text: null, truncated: false, binary: false, absent: true, ...stats })
      continue
    }
    const encoded = lines[index + 1]
    // A well-formed block always ends with the content line plus its newline, so
    // a block whose content line is the very last element was cut short: an
    // aborted read must never masquerade as an empty file.
    if (encoded === undefined || index + 1 === lines.length - 1) {
      cutBlock = true
      results.set(path, { text: null, truncated: true, binary: false, absent: false, ...stats })
      break
    }
    index += 1
    const bytes = Buffer.from(encoded, 'base64')
    // An `ok` block promises exactly `size` bytes, and base64 of that is
    // `4 * ceil(size / 3)` characters. A line that is shorter (or longer) was
    // cut or corrupted: report truncated rather than decoding a shorter text.
    if (stats.size !== undefined
      && (encoded.length !== 4 * Math.ceil(stats.size / 3) || bytes.length !== stats.size)) {
      cutBlock = true
      results.set(path, { text: null, truncated: true, binary: false, absent: false, ...stats })
      continue
    }
    if (bytes.includes(0)) {
      results.set(path, { text: null, truncated: false, binary: true, absent: false, ...stats })
      continue
    }
    // Not valid UTF-8 (a legacy-encoded source, a truncated multibyte char, a
    // non-text payload): report it as binary rather than pretending the lossy
    // decode is the file's text. See `strictUtf8`.
    const text = decodeUtf8Strict(bytes)
    if (text === undefined) {
      results.set(path, { text: null, truncated: false, binary: true, absent: false, ...stats })
      continue
    }
    results.set(path, { text, truncated: false, binary: false, absent: false, ...stats })
  }
  const missing = expectedPaths.filter(path => !results.has(path))
  return { reads: results, complete: cutAt < 0 && !cutBlock && missing.length === 0, missing }
}
