/**
 * Remote CONTENT search: command builder + output parser for a recursive
 * `grep` over the workspace (the file-NAME search lives in
 * `client/scm/actions.ts`).
 *
 * Pure string work — the command runs through the existing exec route, so no
 * host change is needed. The query never reaches the shell unquoted, output is
 * bounded twice (per line, and per result count), and binary files are skipped
 * so a kernel tree full of `.ko` files cannot flood the wire.
 */
import { assertRemoteDir, shQuote } from './git-format.ts'

/** Directory names always pruned from a recursive search. */
const PRUNE_DIRS = [
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.idea',
  '.gradle',
]

export interface ContentSearchOptions {
  /** Regex (ERE) instead of a literal substring. */
  regex: boolean
  /** Case-sensitive match (grep defaults to sensitive; the UI defaults to off). */
  caseSensitive: boolean
  /** Match whole words only. */
  wholeWord: boolean
  /** Maximum result lines returned (a `head` cap, plus a truncation marker). */
  maxResults: number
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
  respectGitignore: boolean
  /**
   * Extra EXCLUSION patterns (globs such as `*.min.js` or `vendor`).
   *
   * Applied on top of {@link PRUNE_DIRS}: those are always pruned, these are the
   * user's own. Each entry is quoted before it reaches the shell.
   */
  excludes: readonly string[]
  /**
   * Workspace root, used to turn an ABSOLUTE exclusion pattern into the
   * workspace-relative spelling `rg` can anchor (see {@link excludeGlobFor}).
   *
   * Optional: without it, absolute patterns are dropped as unusable rather than
   * emitted in a form that matches nothing.
   */
  workspaceRoot?: string
  maxLineChars: number
  /** Extra directory names to prune. */
  prune?: readonly string[]
}

export const DEFAULT_CONTENT_OPTIONS: ContentSearchOptions = {
  regex: false,
  caseSensitive: false,
  wholeWord: false,
  maxResults: 400,
  maxLineChars: 500,
  respectGitignore: true,
  excludes: [],
}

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
export function contentLineCutColumns(lineChars: number): number {
  const cap = Math.min(Math.max(Math.floor(lineChars), 80), 4000)
  return 4096 + 64 + (cap + 1) * 4
}

/** Most exclusion patterns one search may carry (a wall of globs is a mistake). */
export const MAX_EXCLUDE_PATTERNS = 32

/** Longest single exclusion pattern accepted. */
export const MAX_EXCLUDE_PATTERN_LENGTH = 200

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
export function parseExcludeList(raw: string): string[] {
  if (typeof raw !== 'string' || raw === '') return []
  const out: string[] = []
  const seen = new Set<string>()
  // COMMA-separated only. Splitting on whitespace as well silently shredded a
  // real path: a remote folder named `dir with space` became four patterns
  // (`dir`, `with`, `space`) that match nothing, and the same list was re-split
  // on every reload. A space is a legal character in a POSIX path, so it cannot
  // double as a separator.
  for (const piece of raw.split(',')) {
    let pattern = piece.trim().replace(/^!+/, '')
    if (pattern === '') continue
    if (/[\0-\x1f\x7f]/.test(pattern)) continue
    // Refuse an over-long pattern instead of truncating it: a truncated glob is
    // a DIFFERENT pattern that quietly matches the wrong files.
    if (pattern.length > MAX_EXCLUDE_PATTERN_LENGTH) continue
    if (seen.has(pattern)) continue
    seen.add(pattern)
    out.push(pattern)
    if (out.length >= MAX_EXCLUDE_PATTERNS) break
  }
  return out
}

/** Render the persisted patterns back into the single input line. */
export function formatExcludeList(patterns: readonly string[]): string {
  return patterns.join(', ')
}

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
export function excludeGlobFor(pattern: string, workspaceRoot: string): string | undefined {
  const clean = pattern.trim()
  if (clean === '') return undefined
  // A Windows-style path (`C:\x`, `C:/x`) is not a remote POSIX path. Refusing it
  // beats emitting a glob that can never match: the old code turned `C:\x` into a
  // search for a directory literally named `C:\x` and answered "nothing found".
  if (/^[A-Za-z]:[\\/]/.test(clean) || clean.includes('\\')) return undefined
  const strip = (value: string): string => (value === '/' ? '' : value.replace(/\/+$/, ''))
  const root = strip(workspaceRoot)
  // Absolute inside the workspace → workspace-relative, so the `**/` rule below
  // applies. Outside it, nothing can match: refuse rather than emit a dead glob.
  if (clean.startsWith('/')) {
    const target = strip(clean)
    if (root === '') return target.startsWith('/') ? target.slice(1) : undefined
    if (target === root) return undefined
    if (!target.startsWith(`${root}/`)) return undefined
    return excludeGlobFor(target.slice(root.length + 1), workspaceRoot)
  }
  // Already anchored, or a bare name / glob with no path separator: as typed.
  if (clean.startsWith('**/') || !clean.includes('/')) return clean
  return `**/${clean}`
}

/**
 * The `grep` fallback's flags for one exclusion pattern.
 *
 * `grep` has no concept of a path-anchored exclusion: `--exclude-dir` compares
 * DIRECTORY BASENAMES, and `--exclude` compares FILE basenames. A multi-segment
 * pattern therefore cannot be honoured and returns `[]` — the caller reports the
 * limitation instead of pretending (excluding every folder that shares the last
 * segment would hide files the user asked to search).
 */
export function grepExcludeFlags(pattern: string): string[] {
  const clean = pattern.trim()
  if (clean === '' || clean.includes('/')) return []
  return [`--exclude=${clean}`, `--exclude-dir=${clean}`]
}

/**
 * The patterns the `grep` fallback cannot honour.
 *
 * Judged by what they become for `rg`: anything path-shaped needs the leading
 * double-star anchor, which `grep` cannot express. The UI reports the count so a
 * fallback host does not silently apply a shorter exclusion list than the field
 * shows.
 */
export function unsupportedForGrep(patterns: readonly string[], workspaceRoot: string): string[] {
  return patterns.filter(pattern => {
    const glob = excludeGlobFor(pattern, workspaceRoot)
    return glob !== undefined && glob.includes('/')
  })
}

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
export function resolveScopeInput(raw: string, root: string): string | undefined {
  const text = raw.trim()
  const base = root.replace(/\/+$/, '')
  if (text === '') return ''
  if (base === '') return undefined
  if (/[\0\n\r]/.test(text)) return undefined
  const absolute = text.startsWith('/')
    ? text
    : `${base}/${text.replace(/^\.\//, '').replace(/^\/+/, '')}`
  const normalized = normalizeScopePath(absolute)
  if (normalized === base) return ''
  if (!normalized.startsWith(`${base}/`)) return undefined
  return normalized
}

/** Collapse `//`, drop `.` segments and resolve `..` (never above the root). */
function normalizeScopePath(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** Assert a search query (printable, bounded, no NUL/newline). */
export function assertQuery(query: string): string {
  if (typeof query !== 'string') throw new Error('invalid query')
  if (/[\0\n\r]/.test(query)) throw new Error('query contains control characters')
  const trimmed = query.trim()
  if (trimmed === '') throw new Error('empty query')
  if (trimmed.length > 256) throw new Error('query too long')
  return trimmed
}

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
export function contentSearchCommand(dir: string, query: string, options: ContentSearchOptions = DEFAULT_CONTENT_OPTIONS): string {
  const pattern = assertQuery(query)
  const max = Math.min(Math.max(Math.floor(options.maxResults), 1), 2000)
  const lineChars = Math.min(Math.max(Math.floor(options.maxLineChars), 80), 4000)
  const prune = [...PRUNE_DIRS, ...(options.prune ?? [])]
  // The user's own exclusion patterns, de-duplicated and quoted for the shell.
  // `!`-prefixed forms are stripped by the parser, so one leading `!` is what
  // the tools expect here.
  const workspaceRoot = options.workspaceRoot ?? ''
  const excludes = [...new Set((options.excludes ?? []).filter(item => item !== ''))]
  const grepParts = [
    'grep -rIn --null --binary-files=without-match',
    ...prune.map(name => `--exclude-dir=${shQuote(name)}`),
    // grep has no ignore-file support, so `respectGitignore` cannot change this
    // branch. Its exclusions are BASENAME matches only: a path-shaped pattern
    // cannot be expressed and is skipped (reported by `unsupportedForGrep`)
    // rather than over-excluded by dropping to its last segment.
    ...excludes.flatMap(item => grepExcludeFlags(item).map(flag => shQuote(flag))),
    options.caseSensitive ? '' : '-i',
    options.wholeWord ? '-w' : '',
    options.regex ? '-E' : '-F',
    `-e ${shQuote(pattern)}`,
    '--',
    shQuote(assertRemoteDir(dir)),
  ].filter(part => part !== '')
  const rgParts = [
    'rg -n --no-heading --null --color=never --with-filename --hidden',
    ...prune.map(name => `-g ${shQuote(`!**/${name}/**`)}`),
    // `--no-ignore` is exactly the opt-out the toggle offers; the default stays
    // "honour the ignore files" (see the option's docs).
    options.respectGitignore ? '' : '--no-ignore',
    // Each pattern goes through `excludeGlobFor`: a relative multi-segment path
    // needs the double-star anchor or it matches nothing against `rg`'s absolute
    // output (the reported bug). Unusable ones are dropped, never emitted dead,
    // and two spellings of the same path collapse after conversion.
    ...[...new Set(excludes
      .map(item => excludeGlobFor(item, workspaceRoot))
      .filter((glob): glob is string => glob !== undefined))]
      .map(glob => `-g ${shQuote(`!${glob}`)}`),
    options.caseSensitive ? '' : '-i',
    options.wholeWord ? '-w' : '',
    // rg is regex by default, so literal mode is the one that needs a flag.
    options.regex ? '' : '-F',
    `-e ${shQuote(pattern)}`,
    shQuote(assertRemoteDir(dir)),
  ].filter(part => part !== '')
  const grep = grepParts.join(' ')
  const rg = rgParts.join(' ')
  // The chosen tool is announced on stderr, OUTSIDE the tool's own captured
  // stderr: the panel has to know whether `rg` actually ran, because some
  // exclusion patterns are only expressible there. Without this the warning was
  // shown even on a host with ripgrep — a caveat about a fallback nobody used.
  const announce = (tool: string): string => `printf '${SEARCH_TOOL_PREFIX}${tool}\\n' >&2;`
  /**
   * Keep the tool's real exit status AND its diagnostics.
   *
   * The old `… 2>/dev/null | cut | head` pipeline reported `head`'s exit 0 for
   * every failure, so an invalid regex / a missing scope came back as "no
   * results" with the diagnosis discarded. The tool now writes its stderr to a
   * temp file and its `$?` to a status file while its stdout still runs through
   * the `cut`/`head` caps (head can stop a runaway search early). The wrapper
   * then forwards stderr, exits with the tool's OWN status, and the client can
   * tell "no match" (rg/grep exit 1, stderr empty) from a real error (exit 2 +
   * stderr). `trap` removes the temp directory when the search is aborted.
   */
  return [
    `d=$(mktemp -d) || exit 1`,
    `trap 'rm -rf "$d"' 0 1 2 15`,
    `if command -v rg >/dev/null 2>&1; then`,
    `  ${announce('rg')}`,
    `  { ${rg} 2>"$d/err"; printf '%s' $? > "$d/st"; } | cut -c1-${contentLineCutColumns(lineChars)} | head -n ${max + 1}`,
    `else`,
    `  ${announce('grep')}`,
    `  { ${grep} 2>"$d/err"; printf '%s' $? > "$d/st"; } | cut -c1-${contentLineCutColumns(lineChars)} | head -n ${max + 1}`,
    `fi`,
    `cat "$d/err" >&2`,
    `st=$(cat "$d/st" 2>/dev/null)`,
    `[ -n "$st" ] || st=1`,
    `rm -rf "$d"`,
    `exit "$st"`,
  ].join('\n')
}

/**
 * Stderr marker naming the tool the search actually used.
 *
 * Out of band on purpose: the stdout caps (`cut`/`head`) cannot eat it, and the
 * client can tell "this exclusion list is fully honoured" from "it fell back to
 * grep, where path-shaped exclusions do not work".
 */
const SEARCH_TOOL_PREFIX = 'RV-SEARCH-TOOL '

/** Which tool ran, from the stderr marker; `undefined` when it was not reported. */
export function searchToolFromStderr(stderr: string): 'rg' | 'grep' | undefined {
  for (const line of stderr.split('\n')) {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line
    if (!clean.startsWith(SEARCH_TOOL_PREFIX)) continue
    const tool = clean.slice(SEARCH_TOOL_PREFIX.length).trim()
    return tool === 'rg' || tool === 'grep' ? tool : undefined
  }
  return undefined
}

/** Stderr with the tool marker removed (it is protocol, not prose for the user). */
export function stripSearchToolMarker(stderr: string): string {
  return stderr
    .split('\n')
    .filter(line => !line.replace(/\r$/, '').startsWith(SEARCH_TOOL_PREFIX))
    .join('\n')
}

/** One content-search hit. */
export interface ContentHit {
  /** Absolute remote path. */
  path: string
  /** 1-based line number. */
  line: number
  /** The matching line (possibly truncated by the per-line cap). */
  text: string
}

export interface ContentSearchResult {
  hits: ContentHit[]
  /** True when the result cap cut the listing short. */
  truncated: boolean
  /** True when the per-line cap truncated at least one line. */
  linesClipped: boolean
}

/**
 * Trim one hit's text to `cap` Unicode code points; report whether it was longer.
 *
 * Counting code points (not UTF-16 units) keeps astral characters (emoji)
 * intact: slicing UTF-16 at the cap could split a surrogate pair, and counting
 * units would halve the visible allowance for them.
 */
function capContentText(text: string, cap: number): { text: string; clipped: boolean } {
  if (text.length <= cap) return { text, clipped: false }
  let units = 0
  let count = 0
  for (const character of text) {
    if (count >= cap) return { text: text.slice(0, units), clipped: true }
    units += character.length
    count += 1
  }
  return { text, clipped: false }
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
export function parseContentHits(
  stdout: string,
  maxResults = DEFAULT_CONTENT_OPTIONS.maxResults,
  maxLineChars = DEFAULT_CONTENT_OPTIONS.maxLineChars,
): ContentSearchResult {
  const hits: ContentHit[] = []
  const max = Math.max(1, Math.floor(maxResults))
  // Same range the command clamps `maxLineChars` to, so the parser cannot
  // disagree with the cut budget when a caller passes an out-of-range option.
  const charCap = Math.min(Math.max(Math.floor(maxLineChars), 80), 4000)
  // Real output is bounded by the command's cut budget; a larger raw record is
  // not one of our lines (truncated/garbled transport) and ends parsing.
  // `raw.length` counts UTF-16 units: a byte-counting `cut` yields at most
  // `cut` units, but a character-counting BSD `cut` can yield up to twice that
  // many (astral characters), so allow 2× before treating a record as foreign
  // (follow-up F3). Parsing still applies the real cap to the decoded text.
  const rawBudget = contentLineCutColumns(charCap) * 2 + 8
  let truncated = false
  let linesClipped = false
  for (const raw of stdout.split('\n')) {
    if (raw === '') continue
    if (raw.length > rawBudget) break
    let path = ''
    let rest = ''
    const nul = raw.indexOf('\0')
    if (nul >= 0) {
      path = raw.slice(0, nul)
      rest = raw.slice(nul + 1)
    } else {
      // Fallback (a grep without --null): split on the first `:<digits>:`.
      const match = /^(.*?):(\d+):(.*)$/.exec(raw)
      if (match === null) continue
      path = match[1] as string
      rest = `${match[2]}:${match[3]}`
    }
    const colon = rest.indexOf(':')
    if (colon <= 0) continue
    const line = Number(rest.slice(0, colon))
    if (!Number.isFinite(line) || line <= 0) continue
    const capped = capContentText(rest.slice(colon + 1), charCap)
    if (capped.clipped) linesClipped = true
    const text = capped.text
    if (hits.length >= max) {
      truncated = true
      break
    }
    hits.push({ path, line, text })
  }
  return { hits, truncated, linesClipped }
}

/** Group hits by file for display (keeps hit order). */
export function groupHits(hits: readonly ContentHit[]): { path: string; hits: ContentHit[] }[] {
  const groups: { path: string; hits: ContentHit[] }[] = []
  const index = new Map<string, number>()
  for (const hit of hits) {
    const at = index.get(hit.path)
    if (at === undefined) {
      index.set(hit.path, groups.length)
      groups.push({ path: hit.path, hits: [hit] })
    } else {
      (groups[at] as { path: string; hits: ContentHit[] }).hits.push(hit)
    }
  }
  return groups
}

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
export function splitMatches(
  text: string,
  query: string,
  regex: boolean,
  caseSensitive: boolean,
  compiled?: RegExp | null,
): { text: string; hit: boolean }[] {
  const trimmed = query
  if (trimmed === '') return [{ text, hit: false }]
  let pattern: RegExp
  try {
    pattern = compiled ?? (regex
      ? new RegExp(trimmed, caseSensitive ? 'g' : 'gi')
      : new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi'))
  } catch {
    pattern = new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi')
  }
  // A shared pattern carries `lastIndex` between calls, and this loop leaves it
  // wherever the last match ended — so a reused regex would start mid-line on
  // the next row and silently drop that row's earlier matches.
  pattern.lastIndex = 0
  const out: { text: string; hit: boolean }[] = []
  let last = 0
  let guard = 0
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (match[0] === '') {
      pattern.lastIndex += 1
      continue
    }
    if (guard++ > 200) break
    if (match.index > last) out.push({ text: text.slice(last, match.index), hit: false })
    out.push({ text: match[0], hit: true })
    last = match.index + match[0].length
  }
  if (last < text.length) out.push({ text: text.slice(last), hit: false })
  return out.length === 0 ? [{ text, hit: false }] : out
}
