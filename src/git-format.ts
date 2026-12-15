/**
 * Shared git helpers: shell-safe command builders + output parsers. Pure
 * functions, zero dependencies — imported by the browser half (git over the
 * existing exec route) and reusable by any host-side caller.
 */
import type { GitBranch, GitCommit, GitShow, GitStatus } from './protocol.ts'

/** Maximum commits per log call. */
export const GIT_LOG_MAX = 200

/** Cap on status file rows (each side). */
const STATUS_ROW_CAP = 200

/** Wrap a value for POSIX sh single-quote context. */
export function shQuote(value: string): string {
  if (value.includes('\0')) throw new Error('NUL byte in shell argument')
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Assert an absolute POSIX path (no shell escapes possible after shQuote). */
export function assertRemoteDir(path: string): string {
  if (typeof path !== 'string' || path === '' || path.includes('\0')) throw new Error('path must be a non-empty string')
  const normalized = path.replace(/\\/g, '/')
  if (!normalized.startsWith('/') || normalized.split('/').some(seg => seg === '..')) {
    throw new Error('remote path must be absolute and free of ..')
  }
  return normalized
}

/**
 * A bare ref name plus an optional revision suffix: `^`, `^2`, `^^`, `~`,
 * `~3`, `^2~1`. The suffix is restricted to `^`/`~`/digits, so no shell
 * metacharacter and no `{` can ride in — `@{...}` (reflog, an injection
 * surface) is rejected separately below.
 */
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/@-]*(?:\^(?:\d+)?|~\d*)*$/

/** Assert a safe git ref/branch/hash (strict charset, no shell metachars). */
export function assertRef(ref: string): string {
  if (typeof ref !== 'string' || ref === '' || ref.length > 128) throw new Error(`invalid ref: ${ref}`)
  if (ref === 'HEAD') return ref
  if (!REF_RE.test(ref) || ref.includes('..') || ref.includes('@{')) {
    throw new Error(`invalid ref: ${ref}`)
  }
  return ref
}

function gitBase(workdir: string): string {
  return `git -C ${shQuote(assertRemoteDir(workdir))} -c core.quotepath=false`
}

/**
 * Byte cap on one read-only builder's stdout (the same value as `git-ops.ts`'s
 * GIT_CAP — duplicated rather than imported, because git-ops.ts already imports
 * this module).
 *
 * The host's exec route caps what it ACCUMULATES (`pool.appendCapped`,
 * `OUTPUT_CAP`), but that only stops the string growing on this side: without a
 * cap in the command the remote `git` still produces the whole output and ships
 * every byte. `head -c` closes the pipe, so a huge status / diffstat kills the
 * remote git with SIGPIPE instead — which `appendCapped` cannot do.
 *
 * Read-only builders only. A shell pipeline reports its LAST command's status,
 * so a capped command reports `head`'s 0 with an empty stdout instead of its own
 * failure (a missing `git` stops looking like an error to `result.success`).
 * Where the exit code IS the answer, `git-ops.ts` has `statusOk()`: it captures
 * git's status, then emits the same capped bytes and exits with that status.
 */
const GIT_CAP = 2_000_000

function capped(command: string): string {
  return `${command} | head -c ${GIT_CAP}`
}

/** Branch + porcelain status in one call. */
export function statusCommand(workdir: string): string {
  return capped(`${gitBase(workdir)} status --porcelain=v1 -b --untracked-files=normal`)
}

/**
 * Structured log for the graph renderer.
 *
 * `skip` is the raw offset of the page being read (`--skip=`): the history
 * panel reads the newest page first, then pages in older commits as the user
 * scrolls to the end, instead of stopping at the first page forever. A
 * non-positive or non-finite offset emits no `--skip` at all, so the plain
 * first-page command stays byte-identical to what it was before paging.
 */
export function logCommand(workdir: string, max: number, branch?: string, skip?: number): string {
  const count = Math.min(Math.max(Math.floor(max), 20), 500)
  const offset = skip !== undefined && Number.isFinite(skip) ? Math.max(0, Math.floor(skip)) : 0
  const ref = branch !== undefined && branch !== '' ? ` ${assertRef(branch)}` : ''
  const skipArg = offset > 0 ? ` --skip=${offset}` : ''
  return `${gitBase(workdir)} log --topo-order --pretty=format:'%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1e'${skipArg} -n ${count}${ref} --`
}

/** Local branch list. */
export function branchesCommand(workdir: string): string {
  return capped(`${gitBase(workdir)} for-each-ref --format='%(refname:short)%x1f%(objectname:short)%x1f%(upstream:short)%x1f%(HEAD)' refs/heads`)
}

/** Full message of one commit. */
export function messageCommand(workdir: string, ref: string): string {
  return capped(`${gitBase(workdir)} log -1 --pretty=%B ${assertRef(ref)} --`)
}

/** Diffstat of one commit. */
export function statCommand(workdir: string, ref: string): string {
  return capped(`${gitBase(workdir)} show --color=never --stat --oneline ${assertRef(ref)} --`)
}

/** True when stderr reports a non-repository / missing git. */
export function gitFailed(stderr: string): string | undefined {
  if (stderr.includes('not a git repository')) return 'not a git repository'
  if (/git: (command )?not found|cannot run git/i.test(stderr)) return 'git is not installed on the remote host'
  return undefined
}

// ------------------------------------------------------------- parsers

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
export function parseStatusHead(head: string): { branch: string; detached: boolean; ahead: number; behind: number } {
  if (!head.startsWith('## ')) return { branch: '', detached: false, ahead: 0, behind: 0 }
  let rest = head.slice(3)
  let counts = ''
  const bracket = /^(.*?) \[([^\]]*)\]$/.exec(rest)
  if (bracket !== null) {
    rest = bracket[1] as string
    counts = bracket[2] as string
  }
  // `[ahead 1]`, `[behind 2]`, `[ahead 1, behind 2]` and `[gone]` (no counts at
  // all). Any other token in the block is ignored on purpose, exactly like git's
  // own extra flags.
  const aheadMatch = /(?:^|, )ahead (\d+)/.exec(counts)
  const behindMatch = /(?:^|, )behind (\d+)/.exec(counts)
  const ahead = aheadMatch === null ? 0 : Number(aheadMatch[1])
  const behind = behindMatch === null ? 0 : Number(behindMatch[1])
  const noCommits = /^No commits yet on (\S+)$/.exec(rest)
  if (noCommits !== null) return { branch: noCommits[1] as string, detached: false, ahead, behind }
  if (rest === 'HEAD (no branch)') return { branch: 'HEAD (detached)', detached: true, ahead: 0, behind: 0 }
  // A refname cannot contain `..`, so the first `...` is always the separator.
  const name = rest.split('...')[0] as string
  if (name === 'HEAD') return { branch: 'HEAD (detached)', detached: true, ahead: 0, behind: 0 }
  return { branch: name, detached: false, ahead, behind }
}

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
export function unquoteGitPath(path: string): string {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) return path
  const body = path.slice(1, -1)
  let out = ''
  let bytes: number[] = []
  const flushBytes = (): void => {
    if (bytes.length === 0) return
    // `TextDecoder` exists in both halves (browser bundle + Node), unlike Buffer.
    out += new TextDecoder().decode(Uint8Array.from(bytes))
    bytes = []
  }
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string
    if (char !== '\\') {
      flushBytes()
      out += char
      continue
    }
    const escaped = body[index + 1]
    if (escaped === undefined) {
      flushBytes()
      out += '\\'
      break
    }
    index += 1
    switch (escaped) {
      case 'a': flushBytes(); out += '\x07'; break
      case 'b': flushBytes(); out += '\b'; break
      case 'f': flushBytes(); out += '\f'; break
      case 'n': flushBytes(); out += '\n'; break
      case 'r': flushBytes(); out += '\r'; break
      case 't': flushBytes(); out += '\t'; break
      case 'v': flushBytes(); out += '\v'; break
      case '"': flushBytes(); out += '"'; break
      case '\\': flushBytes(); out += '\\'; break
      default: {
        const octal = /^[0-7]{1,3}/.exec(body.slice(index))?.[0]
        if (octal === undefined) {
          flushBytes()
          out += escaped
          break
        }
        bytes.push(Number.parseInt(octal, 8))
        index += octal.length - 1
      }
    }
  }
  flushBytes()
  return out
}

/**
 * The path of one porcelain row (`XY PATH`, or `XY OLD -> NEW` for renames).
 *
 * Each side is quoted independently, so a rename may mix quoted and plain names.
 * A quoted name can itself contain ` -> `, hence the closing quote is located
 * before looking for the arrow (an unquoted name containing the same bytes keeps
 * the old, ambiguous behaviour — unchanged by this fix).
 */
function statusRowPath(raw: string): string {
  if (raw.startsWith('"')) {
    let index = 1
    while (index < raw.length) {
      if (raw[index] === '\\') {
        index += 2
        continue
      }
      if (raw[index] === '"') break
      index += 1
    }
    const rest = raw.slice(index + 1)
    const arrow = rest.indexOf(' -> ')
    return unquoteGitPath(arrow >= 0 ? rest.slice(arrow + 4).trim() : raw)
  }
  const arrow = raw.indexOf(' -> ')
  return unquoteGitPath(arrow >= 0 ? raw.slice(arrow + 4) : raw)
}

/** Parse `status --porcelain=v1 -b` into branch + file rows. */
export function parseStatus(stdout: string): GitStatus {
  const lines = stdout.split('\n')
  const head = lines[0] ?? ''
  const { branch, detached, ahead, behind } = parseStatusHead(head)
  const staged: GitStatus['staged'] = []
  const unstaged: GitStatus['unstaged'] = []
  const untracked: string[] = []
  let truncated = false
  let kept = 0
  for (const line of lines.slice(1)) {
    if (line.length < 4) continue
    const x = line[0] as string
    const y = line[1] as string
    const path = statusRowPath(line.slice(3))
    if (x === '?' && y === '?') {
      if (untracked.length < STATUS_ROW_CAP) untracked.push(path)
      else truncated = true
      continue
    }
    if (kept >= STATUS_ROW_CAP * 2) {
      truncated = true
      continue
    }
    kept += 1
    const row = { path, staged: x, unstaged: y }
    if (x !== ' ' && x !== '?') staged.push(row)
    if (y !== ' ' && y !== '?') unstaged.push(row)
  }
  return { branch, detached, ahead, behind, staged, unstaged, untracked, truncated }
}

/** Parse the \x1f/\x1e log format into commits. */
export function parseLog(stdout: string): GitCommit[] {
  const commits: GitCommit[] = []
  for (const record of stdout.split('\x1e')) {
    const text = record.startsWith('\n') ? record.slice(1) : record
    if (text.trim() === '') continue
    const fields = text.split('\x1f')
    if (fields.length < 7) continue
    const [hash, parents, author, email, date, refs, subject] = fields as [string, string, string, string, string, string, string]
    if (!/^[0-9a-f]{4,40}$/.test(hash.trim())) continue
    commits.push({
      hash: hash.trim(),
      parents: parents.trim() === '' ? [] : parents.trim().split(' '),
      author: author.trim(),
      email: email.trim(),
      date: Number(date.trim()) || 0,
      refs: refs.split(',').map(r => r.trim()).filter(r => r !== ''),
      subject: subject.trim(),
    })
  }
  return commits
}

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
export function appendLogPage(existing: readonly GitCommit[], page: readonly GitCommit[]): GitCommit[] {
  const seen = new Set(existing.map(commit => commit.hash))
  const merged = [...existing]
  for (const commit of page) {
    if (!seen.has(commit.hash)) {
      seen.add(commit.hash)
      merged.push(commit)
    }
  }
  return merged
}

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
export function mergeLogRefresh(fresh: readonly GitCommit[], existing: readonly GitCommit[]): GitCommit[] {
  if (existing.length <= fresh.length) return [...fresh]
  if (!fresh.every((commit, index) => existing[index]?.hash === commit.hash)) return [...fresh]
  return [...fresh, ...existing.slice(fresh.length)]
}

/** Parse for-each-ref branch lines. */
export function parseBranches(stdout: string, current: string): GitBranch[] {
  const branches: GitBranch[] = []
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const fields = line.split('\x1f')
    if (fields.length < 4) continue
    const [name, short, upstream, head] = fields as [string, string, string, string]
    branches.push({ name: name.trim(), short: short.trim(), upstream: upstream.trim(), head: head.trim() === '*' || name.trim() === current })
  }
  branches.sort((a, b) => (a.head === b.head ? a.name.localeCompare(b.name) : a.head ? -1 : 1))
  return branches
}

/** Split a raw `%B` message into its subject line and the body below it. */
export function parseMessage(text: string): { subject: string; body: string } {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  return { subject: (lines[0] ?? '').trim(), body: lines.slice(1).join('\n').trim() }
}

/** Assemble commit detail from message + stat outputs. */
export function parseShow(hash: string, message: string, stat: string): GitShow {
  const { subject, body } = parseMessage(message)
  return { hash, subject, body, stat: stat.trim() }
}
