/**
 * Where a clicked file reference should open when the owning session lives in
 * a remote workspace (pure — no React, no fetch, so the gate can drive it).
 *
 * DSH renders every file reference as a `dsh-resource://file/…` address and
 * opens it through its own right-sidebar preview. That preview resolves the
 * address path against the SESSION WORKSPACE ROOT. A model that quotes a path
 * relative to its CURRENT directory (e.g. `_xfer/reports/x.md` while working
 * in `<workspace>/<inner-repo>`) therefore misses by one segment, and a
 * remote session's workspace root only exists as an EMPTY local alias dir —
 * the click dies with the host-side ENOENT the user sees.
 *
 * This module answers "which binding, which remote paths to try" for the
 * client interceptor:
 *  - relative paths are tried against the workspace root first and the
 *    session's current working directory second (the model's usual writing
 *    base), which is what makes the one-segment miss heal;
 *  - absolute spellings (local alias, POSIX remote, drive-qualified alias)
 *    are folded back onto the binding;
 *  - anything that does not name a known binding answers `undefined`, so the
 *    native preview keeps handling local sessions and unknown addresses.
 */
import { shellQuote } from './shell.ts'

/** One remote binding as the client store exposes it. */
export interface RemoteOpenBinding {
  id: string
  alias: string
  /** Absolute POSIX workspace root on the remote host (primary root mirror). */
  remotePath: string
  /** Ordered roots when known (multi-root bindings); absent = primary only. */
  roots?: readonly { id: string; path: string }[]
}

/** Client-side binding table (store snapshot projection). */
export interface RemoteOpenBindings {
  bindings: readonly RemoteOpenBinding[]
  /** Binding id -> materialized local alias directory (primary root). */
  aliasPaths: Readonly<Record<string, string>>
  /** Binding id -> root id -> materialized local alias directory. */
  aliasRoots?: Readonly<Record<string, Readonly<Record<string, string>>>>
}

/** One click resolved to a binding plus the remote paths to try, in order. */
export interface RemoteOpenTarget {
  binding: RemoteOpenBinding
  candidates: readonly string[]
}

/** Decoded `dsh-resource://file/…` address. */
export type ParsedFileAddress =
  | { scope: 'session'; sessionId: string; path: string }
  | { scope: 'absolute'; path: string }

const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

function stripQueryAndFragment(address: string): string {
  const end = address.search(/[?#]/)
  return end === -1 ? address : address.slice(0, end)
}

function decodeSegments(segments: readonly string[]): string[] | undefined {
  try {
    return segments.map(segment => decodeURIComponent(segment))
  } catch {
    return undefined
  }
}

/**
 * Decode one file address the way `dsh-util-workspace-path` writes it: the
 * scope names the first segment, `session` carries the id then a path, and
 * `absolute` carries one path. Anything else — another scheme, an unknown
 * scope, bad percent-encoding — answers `undefined` and the caller delegates.
 */
export function parseFileAddress(address: string): ParsedFileAddress | undefined {
  if (!address.startsWith(FILE_ADDRESS_PREFIX)) return undefined
  const segments = stripQueryAndFragment(address.slice(FILE_ADDRESS_PREFIX.length)).split('/')
  const scope = segments[0]
  if (scope === 'session') {
    const [id, ...rest] = segments.slice(1)
    if (id === undefined || id === '') return undefined
    const path = decodeSegments(rest)
    if (path === undefined || path.length === 0) return undefined
    return { scope, sessionId: id, path: path.join('/') }
  }
  if (scope === 'absolute') {
    const rest = segments.slice(1)
    // A UNC path keeps one empty first segment (`absolute//server/share`).
    const unc = rest[0] === '' && rest.length > 1
    const path = decodeSegments(unc ? rest.slice(1) : rest)
    if (path === undefined || path.length === 0 || path[0] === '') return undefined
    if (unc) return { scope, path: `//${path.join('/')}` }
    // A drive-qualified first segment (`C:`) is already absolute without a
    // leading slash; a POSIX path is rooted.
    const firstSegment = path[0]
    if (firstSegment === undefined) return undefined
    const drive = /^[A-Za-z]:$/.test(firstSegment)
    return { scope, path: drive ? path.join('/') : `/${path.join('/')}` }
  }
  return undefined
}

/** Slash spelling used inside the resolver (the alias side is Windows). */
function slashes(value: string): string {
  return value.replace(/\\/g, '/')
}

/** Trim trailing separators, preserving a bare POSIX root. */
function trimTrailing(value: string): string {
  if (value === '/') return value
  return value.replace(/\/+$/, '')
}

/** Case-insensitive only for Windows-style spellings; POSIX stays exact. */
function foldCase(value: string): string {
  return /^[A-Za-z]:\//.test(value) || value.startsWith('//') ? value.toLowerCase() : value
}

function samePath(left: string, right: string): boolean {
  return foldCase(trimTrailing(slashes(left))) === foldCase(trimTrailing(slashes(right)))
}

/** True when `child` is at/inside `parent` (boundary-aware, case per spelling). */
function contains(parent: string, child: string): boolean {
  const root = trimTrailing(foldCase(slashes(parent)))
  const target = trimTrailing(foldCase(slashes(child)))
  return target === root || (root === '/' ? target.startsWith('/') : target.startsWith(`${root}/`))
}

/** The part of `child` below `parent`, slash-separated ('' when equal). */
function relativeTo(parent: string, child: string): string {
  const root = trimTrailing(foldCase(slashes(parent)))
  const target = trimTrailing(slashes(child))
  const folded = foldCase(target)
  if (folded === root) return ''
  return folded.startsWith(`${root}/`) ? target.slice(root.length + 1) : ''
}

function isWindowsAbsolute(path: string): boolean {
  return /^[A-Za-z]:\//.test(path) || path.startsWith('//')
}

function remoteJoin(base: string, rel: string): string {
  const root = trimTrailing(base)
  if (rel === '') return root
  return root === '/' ? `/${rel}` : `${root}/${rel}`
}

/** The local alias directory of one binding id, normalized for comparison. */
function aliasDirById(table: RemoteOpenBindings, bindingId: string): string | undefined {
  const dir = table.aliasPaths[bindingId]
  return typeof dir === 'string' && dir !== '' ? trimTrailing(slashes(dir)) : undefined
}

/** The local alias directory of one binding, normalized for comparison. */
function aliasDirOf(table: RemoteOpenBindings, binding: RemoteOpenBinding): string | undefined {
  return aliasDirById(table, binding.id)
}

/** Roots of one binding (legacy single-path fallback when `roots` is absent). */
function rootsOfBinding(binding: RemoteOpenBinding): { id: string; path: string }[] {
  return binding.roots?.length
    ? binding.roots.filter(root => typeof root.id === 'string' && root.id !== '' && typeof root.path === 'string' && root.path !== '')
    : [{ id: 'main', path: binding.remotePath }]
}

/** Every (root, alias dir) pair of one binding, normalized for comparison. */
function aliasDirsOf(
  table: RemoteOpenBindings,
  binding: RemoteOpenBinding,
): { rootId: string; path: string; dir: string }[] {
  const perRoot = table.aliasRoots?.[binding.id]
  if (perRoot !== undefined) {
    return rootsOfBinding(binding).flatMap(root => {
      const dir = perRoot[root.id]
      return typeof dir === 'string' && dir !== ''
        ? [{ rootId: root.id, path: root.path, dir: trimTrailing(slashes(dir)) }]
        : []
    })
  }
  const dir = aliasDirOf(table, binding)
  return dir === undefined ? [] : [{ rootId: 'main', path: binding.remotePath, dir }]
}

/**
 * Binding whose local alias directory IS the given workspace path.
 *
 * This is the session→binding gate: the host's `workspaces` list says which
 * workspace a session belongs to, and that workspace path is the alias dir the
 * routing layer materialized for exactly one binding. Exact match, no guessing.
 */
export function bindingForWorkspacePath(
  table: RemoteOpenBindings,
  workspacePath: string | undefined,
): RemoteOpenBinding | undefined {
  if (workspacePath === undefined || workspacePath === '') return undefined
  const target = trimTrailing(slashes(workspacePath))
  for (const binding of table.bindings) {
    if (aliasDirsOf(table, binding).some(candidate => samePath(candidate.dir, target))) return binding
  }
  return undefined
}

/** True for a remote POSIX absolute path (the only spelling bindings use). */
function isRemoteAbsolute(path: string | undefined): path is string {
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//')
}

/**
 * The binding that owns one REMOTE path: the alias narrows the host, the remote
 * path decides between the bindings on it.
 *
 * One alias routinely carries SEVERAL bindings (the same host mounted at
 * `/srv/one/…` and `/srv/two/…`), so an alias-only match hands
 * back whichever was created first: the editor then opens the file the caller
 * named while the sidebar, the tree and the workspace selector stay on the
 * other workspace. The remote root the caller already holds (`summary.root`, a
 * session cwd) is therefore the deciding evidence — an exact root match wins,
 * then the deepest binding root that contains the file, and only then the
 * alias's first binding (the historical fallback, for a caller that knows
 * nothing but the alias).
 *
 * @param table - client bindings plus their alias directories.
 * @param options.alias - host alias, when known (a hard filter).
 * @param options.remoteRoot - absolute remote workspace root, when known.
 * @param options.filePath - absolute remote file path, when known.
 * @returns the owning binding, or `undefined` when the alias matches nothing.
 */
export function bindingForRemoteFile(
  table: RemoteOpenBindings,
  options: { alias?: string | undefined; remoteRoot?: string | undefined; filePath?: string | undefined },
): RemoteOpenBinding | undefined {
  const alias = options.alias?.trim()
  const pool = alias === undefined || alias === ''
    ? [...table.bindings]
    : table.bindings.filter(binding => binding.alias === alias)
  if (pool.length === 0) return undefined

  const root = options.remoteRoot === undefined ? '' : trimTrailing(slashes(options.remoteRoot))
  if (root !== '') {
    const exact = pool.filter(binding => rootsOfBinding(binding).some(candidate => samePath(candidate.path, root)))
    if (exact.length === 1) return exact[0]
    // The same remote root on two bindings is exactly the ambiguity the
    // host refuses to guess through (worlds.aliasFor stays local): mirror
    // it — evidence that ties answers undefined, never the first binding.
    if (exact.length > 1) return undefined
  }

  const probe = isRemoteAbsolute(options.filePath)
    ? options.filePath
    : isRemoteAbsolute(options.remoteRoot) ? options.remoteRoot : undefined
  if (probe !== undefined) {
    let best: { binding: RemoteOpenBinding; length: number } | undefined
    let tied = false
    for (const binding of pool) {
      for (const candidateRoot of rootsOfBinding(binding)) {
        const candidate = trimTrailing(candidateRoot.path)
        if (!contains(candidate, probe)) continue
        if (best === undefined || candidate.length > best.length) {
          best = { binding, length: candidate.length }
          tied = false
        } else if (candidate.length === best.length && binding.id !== best.binding.id) {
          tied = true
        }
      }
    }
    if (tied) return undefined
    if (best !== undefined) return best.binding
    // Evidence was present but names no known root: refuse rather than
    // guess pool[0] (the alias-only fallback below is for NO evidence).
    return undefined
  }

  return pool[0]
}

/**
 * The binding one change-panel row belongs to.
 *
 * The panel holds the session's own remote root (`summary.root`) and the row's
 * absolute remote path, which is exactly what separates two bindings sharing an
 * alias. Keeping the three-field call in one named function is what the gate
 * drives — the dock is a one-liner around it.
 */
export function bindingForChangedFile(
  table: RemoteOpenBindings,
  summary: { alias: string; root: string },
  filePath: string,
): RemoteOpenBinding | undefined {
  return bindingForRemoteFile(table, { alias: summary.alias, remoteRoot: summary.root, filePath })
}

/** Why the workspace selector kept the binding it already had. */
export type WorkspaceFollowHold =
  /** No session is on screen (or the id is empty). */
  | 'no-session'
  /** This session was already followed: a later manual pick must stand. */
  | 'already-followed'
  /** The session's binding is not resolvable yet (table empty/stale). */
  | 'unresolved'

/** What the workspace selector should do about the session on screen. */
export type WorkspaceFollowDecision =
  | { action: 'keep'; reason: WorkspaceFollowHold }
  | { action: 'select'; bindingId: string; followedSession: string }

/**
 * Decide whether the sidebar should switch to the binding a session works in.
 *
 * Pure, so the wiring (`selectWorkspace`) stays a one-liner in the store while
 * the policy is drivable by the gate:
 *  - a session is followed ONCE — after that the user's manual pick stands
 *    until another session takes the seat (so the selector never yanks itself
 *    back while the user is browsing another workspace);
 *  - an unresolved binding keeps the CURRENT selection: a session whose
 *    workspace is not in the table yet must not blank the sidebar or move it
 *    somewhere arbitrary.
 *
 * @param options.sessionId - the session on screen, when known.
 * @param options.followedSession - the session already followed, if any.
 * @param options.bindingId - the binding resolved for that session, if any.
 */
export function decideWorkspaceFollow(options: {
  sessionId: string | undefined
  followedSession: string | undefined
  bindingId: string | undefined
}): WorkspaceFollowDecision {
  const sessionId = options.sessionId
  if (sessionId === undefined || sessionId === '') return { action: 'keep', reason: 'no-session' }
  if (options.followedSession === sessionId) return { action: 'keep', reason: 'already-followed' }
  const bindingId = options.bindingId
  if (bindingId === undefined || bindingId === '') return { action: 'keep', reason: 'unresolved' }
  return { action: 'select', bindingId, followedSession: sessionId }
}

/**
 * Resolve the session's binding from whatever the caller knows, then decide.
 *
 * The whole follow policy lives here — the store's `followSessionWorkspace` is
 * a three-line applier around it (`selectWorkspace` + remembering the session),
 * and the gate drives THIS function with stubs, so a policy change cannot pass
 * the gate by being mirrored there.
 *
 * @param options.table - client bindings plus their alias directories.
 * @param options.sessionId - the session on screen, when known.
 * @param options.workspacePath - the session's host workspace path (alias dir).
 * @param options.alias - host alias the session is routed to, when known.
 * @param options.remoteRoot - absolute remote root of the session's workspace.
 * @param options.sessionCwd - the session's CURRENT working directory (either
 *   spelling), when known; it is the last resort, for a caller that holds no
 *   workspace membership at all (the change panel before its first scan).
 * @param options.followedSession - the session already followed, if any.
 */
export function planWorkspaceFollow(options: {
  table: RemoteOpenBindings
  sessionId: string | undefined
  workspacePath?: string | undefined
  alias?: string | undefined
  remoteRoot?: string | undefined
  sessionCwd?: string | undefined
  followedSession: string | undefined
}): WorkspaceFollowDecision {
  // The host's own workspace path is the strongest evidence (it IS the alias
  // dir of exactly one binding). Without it, the remote root the caller holds
  // still separates two bindings sharing an alias. With NEITHER, the session's
  // own working directory is consulted (it may be a sub-directory of the alias
  // dir, or the remote spelling) — and with that also unknown, nothing is
  // resolved: never "the first binding".
  const binding = bindingForWorkspacePath(options.table, options.workspacePath)
    ?? (options.alias === undefined && options.remoteRoot === undefined
      ? undefined
      : bindingForRemoteFile(options.table, { alias: options.alias, remoteRoot: options.remoteRoot }))
    ?? bindingForSessionCwd(options.table, options.sessionCwd)
  return decideWorkspaceFollow({
    sessionId: options.sessionId,
    followedSession: options.followedSession,
    bindingId: binding?.id,
  })
}

/**
 * Whether the views' CURRENT selection is the binding resolved for the session
 * being followed.
 *
 * This is the gate the change panel asks before it hands the host a repository
 * sub-directory: that string is stored PER BINDING, so sending the selected
 * workspace's sub-directory while the selection is not (or not yet known to be)
 * the session's own binding describes a repository that does not exist under
 * the session root — which the host answers with `session directory is missing
 * on the host` (exit 90), the panel loses its summary, and the retry loop
 * repeats the same wrong guess forever.
 *
 * Conservative by construction: without a session, without a resolved binding
 * for THAT session, or without a selection, the answer is `false` (so the
 * caller sends nothing and the host falls back to its own probing).
 *
 * @param options.table - client bindings plus their alias directories.
 * @param options.sessionId - the session on screen, when known.
 * @param options.followedSession - the session a binding was resolved for.
 * @param options.followedBindingId - that binding's id.
 * @param options.selectedId - the binding the views are on right now.
 */
export function selectionIsSessionBinding(options: {
  table: RemoteOpenBindings
  sessionId: string | undefined
  followedSession: string | undefined
  followedBindingId: string | undefined
  selectedId: string | undefined
}): boolean {
  const sessionId = options.sessionId
  if (sessionId === undefined || sessionId === '') return false
  if (options.followedSession !== sessionId) return false
  const followedBindingId = options.followedBindingId
  if (followedBindingId === undefined || followedBindingId === '') return false
  const selectedId = options.selectedId
  if (selectedId === undefined || selectedId === '') return false
  if (selectedId === followedBindingId) return true
  // A binding re-created under a new id still names the same alias directory
  // (any root's — a recreated binding keeps every root alias dir).
  const followed = options.table.bindings.find(binding => binding.id === followedBindingId)
  const selected = options.table.bindings.find(binding => binding.id === selectedId)
  if (followed === undefined || selected === undefined) return false
  return aliasDirsOf(options.table, followed).some(f =>
    aliasDirsOf(options.table, selected).some(s => samePath(f.dir, s.dir)))
}

/** Binding whose local alias directory CONTAINS the given host path. */
function bindingForHostPath(
  table: RemoteOpenBindings,
  hostPath: string,
): RemoteOpenBinding | undefined {
  const target = trimTrailing(slashes(hostPath))
  let best: { binding: RemoteOpenBinding; length: number } | undefined
  for (const binding of table.bindings) {
    for (const candidate of aliasDirsOf(table, binding)) {
      if (!contains(candidate.dir, target)) continue
      if (best === undefined || candidate.dir.length > best.length) best = { binding, length: candidate.dir.length }
    }
  }
  return best?.binding
}

/**
 * The binding a session's CURRENT working directory belongs to.
 *
 * `bindingForWorkspacePath` answers only for the workspace path ITSELF (exact
 * alias-dir match). A session cwd is weaker evidence: the model cd'ed into a
 * project sub-directory, and the host commits whichever spelling the session
 * ran in — the local alias dir (`C:\…\aliases\<alias>\src`) or the REMOTE
 * path (`/srv/one/src`). Both are still inside exactly
 * one binding, so the deepest containing alias dir / remote root decides.
 *
 * No fallback to "the first binding": a cwd that names no known binding answers
 * `undefined`, and the caller then keeps the selection it already had.
 *
 * @param table - client bindings plus their alias directories.
 * @param cwd - the session's working directory, either spelling, when known.
 */
export function bindingForSessionCwd(
  table: RemoteOpenBindings,
  cwd: string | undefined,
): RemoteOpenBinding | undefined {
  if (cwd === undefined || cwd === '') return undefined
  const exact = bindingForWorkspacePath(table, cwd)
  if (exact !== undefined) return exact
  const path = slashes(cwd)
  if (isRemoteAbsolute(path)) {
    // A remote spelling: the deepest binding root that contains it. A
    // cross-binding tie at the deepest length is the host's deliberate
    // ambiguity case (same remote path on two aliases) — answer undefined
    // (stay local) instead of guessing the first binding.
    const target = trimTrailing(path)
    let best: { binding: RemoteOpenBinding; length: number } | undefined
    let tied = false
    for (const binding of table.bindings) {
      for (const candidateRoot of rootsOfBinding(binding)) {
        const root = trimTrailing(candidateRoot.path)
        if (!contains(root, target)) continue
        if (best === undefined || root.length > best.length) {
          best = { binding, length: root.length }
          tied = false
        } else if (root.length === best.length && binding.id !== best.binding.id) {
          tied = true
        }
      }
    }
    return tied ? undefined : best?.binding
  }
  // A local spelling: the deepest alias directory that contains it.
  return bindingForHostPath(table, path)
}

/**
 * Bounded remote search for a clicked path that no candidate resolved.
 *
 * The model's final answer may quote a PROJECT-relative path (`_xfer/reports/
 * r.md`) while its shell `cd` happened INSIDE each command — the session cwd
 * never moved, so no cwd candidate exists. A unique file whose path ENDS with
 * the clicked relative spelling is then the only sane answer; the search is
 * only issued after every direct candidate missed, so the normal click stays
 * one stat call.
 *
 * @param remoteRoot - the binding's absolute remote workspace root.
 * @param relative - the clicked path, slash-separated and workspace-relative.
 * @returns the `find` command line, or `undefined` for an unusable path.
 */
export function suffixFindCommand(remoteRoot: string, relative: string): string | undefined {
  const clean = slashes(relative).replace(/^(?:\.\/)+/, '')
  if (clean === '' || clean.startsWith('/') || clean.split('/').some(part => part === '' || part === '.' || part === '..')) {
    return undefined
  }
  const base = clean.split('/').pop()
  if (base === undefined || base === '') return undefined
  const root = trimTrailing(remoteRoot)
  return `find ${shellQuote(root)} -maxdepth 6 -type f -name ${shellQuote(base)} -print 2>/dev/null | head -40`
}

/** Pick the unique search hit whose path ends with the clicked spelling. */
export function uniqueSuffixMatch(remoteRoot: string, relative: string, stdout: string): string | undefined {
  const clean = slashes(relative).replace(/^(?:\.\/)+/, '')
  const suffix = `/${trimTrailing(clean)}`
  const root = trimTrailing(remoteRoot)
  const hits: string[] = []
  for (const line of stdout.split('\n')) {
    const candidate = trimTrailing(slashes(line.trim()))
    if (candidate === '' || !contains(root, candidate)) continue
    if (!candidate.endsWith(suffix)) continue
    if (!hits.includes(candidate)) hits.push(candidate)
  }
  return hits.length === 1 ? hits[0] : undefined
}

/**
 * Resolve one clicked address to a remote binding and its candidate paths.
 *
 * @param address - the clicked `dsh-resource://file/…` address.
 * @param table - client bindings plus their alias directories.
 * @param sessionWorkspacePath - the clicked session's workspace path (the
 *   `workspaces` snapshot's item path); the binding is matched on it.
 * @param sessionCwd - the session's CURRENT working directory when known; it
 *   supplies the second, model-cwd-relative candidate.
 * @returns the binding and ordered remote candidates, or `undefined` when the
 *   click is not a remote-workspace file (the caller keeps the native path).
 */
export function resolveRemoteOpenTarget(options: {
  address: string
  table: RemoteOpenBindings
  sessionWorkspacePath?: string | undefined
  sessionCwd?: string | undefined
}): RemoteOpenTarget | undefined {
  const parsed = parseFileAddress(options.address)
  if (parsed === undefined) return undefined

  if (parsed.scope === 'absolute') {
    const binding = bindingForHostPath(options.table, parsed.path)
    if (binding === undefined) return undefined
    const owning = aliasDirsOf(options.table, binding)
      .filter(candidate => contains(candidate.dir, parsed.path))
      .sort((a, b) => b.dir.length - a.dir.length)[0]
    if (owning === undefined) return undefined
    const rel = relativeTo(owning.dir, parsed.path)
    if (rel === '' || !contains(owning.dir, parsed.path)) return undefined
    return { binding, candidates: [remoteJoin(owning.path, rel)] }
  }

  const binding = bindingForWorkspacePath(options.table, options.sessionWorkspacePath)
  if (binding === undefined) return undefined
  const aliasDir = aliasDirOf(options.table, binding)
  if (aliasDir === undefined) return undefined
  const bindingRoots = rootsOfBinding(binding)
  const bindingAliasDirs = aliasDirsOf(options.table, binding)

  const candidates: string[] = []
  const push = (value: string | undefined): void => {
    if (value === undefined || value === '') return
    const normalized = trimTrailing(value)
    if (normalized !== '' && !candidates.includes(normalized)) candidates.push(normalized)
  }
  const path = slashes(parsed.path)

  if (path.startsWith('/')) {
    // POSIX absolute: either a remote spelling under any of the binding's
    // roots itself, or an alias spelling that happens to be POSIX-rooted on
    // another host (not meaningful here).
    if (bindingRoots.some(root => contains(root.path, path))) push(path)
    return candidates.length === 0 ? undefined : { binding, candidates }
  }
  if (isWindowsAbsolute(path)) {
    const owningPath = bindingAliasDirs
      .filter(candidate => contains(candidate.dir, path))
      .sort((a, b) => b.dir.length - a.dir.length)[0]
    if (owningPath === undefined) return undefined
    const rel = relativeTo(owningPath.dir, path)
    if (rel === '') return undefined
    return { binding, candidates: [remoteJoin(owningPath.path, rel)] }
  }

  // Relative path: root-relative spellings in binding order, with the
  // session-cwd spelling inserted right after ITS owning root's guess.
  // The model usually quotes relative to where it actually worked, so the
  // cwd candidate must not lose to another root's same-named file (roots
  // /a + /b, cwd /a/proj, path `src/x.ts`: /b/src/x.ts must not win over
  // /a/proj/src/x.ts). Single-root order stays [root-relative, cwd].
  // The current directory may arrive in EITHER spelling — the host commits a
  // remote path when the session cd'ed, while a GUI-born session carries the
  // local alias — so both are folded onto the binding.
  const relative = path.replace(/^(?:\.\/)+/, '')
  if (relative === '') return undefined
  let cwdCandidate: string | undefined
  let cwdRootId: string | undefined
  const cwd = options.sessionCwd
  if (cwd !== undefined) {
    const current = trimTrailing(slashes(cwd))
    const workspace = options.sessionWorkspacePath
    if (workspace !== undefined && contains(workspace, current)) {
      // The cwd sits under the session's own alias dir: fold it through the
      // root that owns that alias dir, not blindly the primary.
      const relCwd = relativeTo(workspace, current)
      const owning = bindingAliasDirs.find(candidate => samePath(candidate.dir, trimTrailing(slashes(workspace))))
      if (relCwd !== '' && owning !== undefined) {
        cwdCandidate = remoteJoin(remoteJoin(owning.path, relCwd), relative)
        cwdRootId = owning.rootId
      }
    } else {
      const remoteOwner = bindingRoots.find(root => contains(root.path, current))
      if (remoteOwner !== undefined) {
        cwdCandidate = remoteJoin(current, relative)
        cwdRootId = remoteOwner.id
      } else {
        const aliasOwner = bindingAliasDirs.find(candidate => contains(candidate.dir, current))
        if (aliasOwner !== undefined) {
          cwdCandidate = remoteJoin(remoteJoin(aliasOwner.path, relativeTo(aliasOwner.dir, current)), relative)
          cwdRootId = aliasOwner.rootId
        }
      }
    }
  }
  let cwdInserted = false
  for (const root of bindingRoots) {
    push(remoteJoin(root.path, relative))
    if (!cwdInserted && cwdCandidate !== undefined && root.id === cwdRootId) {
      push(cwdCandidate)
      cwdInserted = true
    }
  }
  if (!cwdInserted && cwdCandidate !== undefined) push(cwdCandidate)
  return candidates.length === 0 ? undefined : { binding, candidates }
}
