/**
 * Durable store for dsh-remote-vs: hosts + workspace bindings in
 * $DSH_HOME/dsh-remote.json (0600, atomic tmp+rename writes).
 */
import { existsSync, statSync, openSync, readFileSync, renameSync, writeSync, closeSync, fsyncSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { aliasRoot, ensurePrivateDir, keysDir, storePath } from './paths.ts'
import { normalizeProxy, type ProxyConfig } from './proxy.ts'
import type {
  RemoteDeployState,
  RemoteHostEntry,
  RemoteHostProxySetting,
  RemoteHostProxyView,
  RemoteProxyMode,
  RemoteProxySetting,
  RemoteProxySettingsPatch,
  RemoteProxySettingsView,
  RemoteProxyTargetView,
  RemoteHostSummary,
  RemoteWorkspaceBinding,
} from './protocol.ts'

/** Profile-wide proxy default as stored (absent = direct). */
interface StoredDefaultProxy {
  mode: 'direct' | 'proxy'
  /** Endpoint for `mode: 'proxy'`; kept when switching back to direct. */
  proxy?: ProxyConfig
}

/** On-disk document shape. */
interface StoreDoc {
  version: 1
  hosts: RemoteHostEntry[]
  workspaces: RemoteWorkspaceBinding[]
  /** Removed alias dirs (fail-closed tombstones; never auto-deleted). */
  tombstones: string[]
  /**
   * Profile-wide proxy default (the "upper" level hosts may `inherit`).
   *
   * Optional so every pre-existing file keeps loading; absent means direct, which
   * is the behaviour an upgrade must not change.
   */
  defaultProxy?: StoredDefaultProxy
  /**
   * Pinned SSH host-key fingerprints (alias -> sha256 base64 of the key), the
   * TOFU record `RemotePool.hostVerifierFor` enforces.
   *
   * Optional so every pre-existing file keeps loading (absent = trust on first
   * use, then record). A host edit/delete clears its entry, so re-adding the
   * alias seeds a fresh fingerprint instead of inheriting a stale pin.
   */
  hostFingerprints?: Record<string, string>
  /**
   * Materialized alias dirs not (yet) owned by a binding, keyed by alias-dir
   * basename: the native Edit-workspace dialog flow picks a remote directory
   * before any binding claims it, so the materialized dir waits here until
   * syncWorkspaces adopts it into the binding whose native workspace lists
   * it as a folder. Losing an entry only loses adoptability (the dir stays
   * unmanaged), never routing safety, so load sanitizes tolerantly.
   */
  looseRoots?: Record<string, { alias: string; remotePath: string }>
}

/** Empty document. */
function emptyDoc(): StoreDoc {
  return { version: 1, hosts: [], workspaces: [], tombstones: [] }
}

/**
 * Placeholder for a pinned fingerprint that cannot be trusted.
 *
 * S-03 (SEC-S-3): `loadDoc` used to DROP a malformed `hostFingerprints[alias]`
 * entry, which turned a corrupt pin into "this host was never seen" — the next
 * dial then recorded (and accepted) whatever key arrived. Keeping the fact that
 * a pin EXISTED is what makes the verifier fail closed: this marker is not valid
 * base64, so it can never equal a computed SHA-256 fingerprint. Only an endpoint
 * change / host removal discards it, the same lifecycle as a real pin.
 */
export const CORRUPT_HOST_FINGERPRINT = '!corrupt'

/** What a fingerprint string must look like to be trusted as a SHA-256 pin. */
function isValidHostFingerprint(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9+/]+={0,2}$/.test(value)
}

/** The proxy modes a stored host decision may name. */
const PROXY_MODES: readonly RemoteProxyMode[] = ['inherit', 'direct', 'proxy', 'jump']

/** Narrow an untrusted value to a declared mode (garbage falls back to `inherit`). */
function proxyModeOf(mode: unknown): RemoteProxyMode {
  return PROXY_MODES.includes(mode as RemoteProxyMode) ? (mode as RemoteProxyMode) : 'inherit'
}

/** Message of an error without assuming it is an `Error`. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read a stored default-proxy block, tolerating hand-edited garbage.
 *
 * A malformed value is DROPPED (→ direct) rather than throwing: a store file an
 * older version or a text editor touched must still load, and "direct" is the
 * behaviour an upgrade would have had anyway.
 */
function sanitizeDefaultProxy(value: unknown): StoredDefaultProxy | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as { mode?: unknown; proxy?: unknown }
  if (raw.proxy === undefined) return { mode: raw.mode === 'proxy' ? 'proxy' : 'direct' }
  try {
    return { mode: raw.mode === 'proxy' ? 'proxy' : 'direct', proxy: normalizeProxy(raw.proxy) }
  } catch {
    return { mode: 'direct' }
  }
}

/** Identity of the store file at one point in time; `null` = the file is absent. */
type FileStamp = { mtimeMs: number; size: number } | null

/** Same file identity (both absent counts as same). */
function sameStamp(left: FileStamp, right: FileStamp): boolean {
  if (left === null || right === null) return left === right
  return left.mtimeMs === right.mtimeMs && left.size === right.size
}

/** Alias grammar: 1-64 chars of letters/digits/._- */
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function assertAlias(alias: unknown): asserts alias is string {
  if (typeof alias !== 'string' || !ALIAS_RE.test(alias)) {
    throw new Error('alias must match [A-Za-z0-9._-]{1,64} and start with an alphanumeric')
  }
}

/**
 * Replays one read-modify-write before giving up. Two processes sharing
 * `$DSH_HOME` (desktop + `dsh web`) can each land an edit between the other's
 * read and write; a single retry almost always settles it, and the third attempt
 * fails loud instead of silently dropping someone's change.
 */
const MUTATION_ATTEMPTS = 3

/**
 * Validate the SHAPE of an `auth` patch before it is merged.
 *
 * `update()` used to treat anything whose `kind` was not `'key'` as a password
 * patch: `{kind:'garbage'}` silently kept the stored password (HTTP 200), and
 * `auth: null` threw an engine TypeError. The merge below (and `normalize()`)
 * must only ever see the two declared kinds, with a real object to read from.
 */
function assertAuthPatch(auth: unknown): asserts auth is HostPayload['auth'] {
  if (typeof auth !== 'object' || auth === null) throw new Error('auth must be an object')
  const kind = (auth as { kind?: unknown }).kind
  if (kind !== 'key' && kind !== 'password') throw new Error('auth.kind must be key or password')
}

/** Payload accepted by create/update (secrets included, host-side only). */
export interface HostPayload {
  alias: string
  host: string
  port?: number
  user: string
  auth: { kind: 'key' | 'password'; keyPath?: string; passphrase?: string; password?: string }
  /** How this host reaches the network; omitted = `inherit` (back-compat). */
  proxy?: RemoteHostProxySetting
  description?: string
  tags?: string[]
}

export interface WorkspacePayload {
  name: string
  alias: string
  remotePath: string
  /** Ordered remote roots (paths); when present the first must equal `remotePath`. */
  roots?: string[]
}

/** Hard cap on roots per binding: each root is a tree, a watcher set and a scan loop. */
export const MAX_REMOTE_ROOTS = 8

/**
 * Canonicalize an absolute POSIX root path segment by segment: collapse
 * redundant separators and `.` segments, resolve `..` without escaping the
 * filesystem root, and drop trailing slashes. Never returns an empty string
 * (`//` and `/` both become `/`, the catch-all root).
 */
export function normalizeRootPath(path: string): string {
  const segments: string[] = []
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.length === 0 ? '/' : `/${segments.join('/')}`
}

/** Boundary-aware POSIX containment: true when `child` is strictly under `parent`. */
function rootContains(parent: string, child: string): boolean {
  if (parent === '/') return child !== '/'
  return child.startsWith(`${parent}/`)
}

/**
 * Validate a root path list for create/setRoots and return it normalized.
 * Throws with the exact problem; callers surface it verbatim.
 */
export function validateRootPaths(paths: readonly string[]): string[] {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('at least one remote root is required')
  if (paths.length > MAX_REMOTE_ROOTS) throw new Error(`at most ${MAX_REMOTE_ROOTS} remote roots per workspace`)
  const normalized = paths.map(path => {
    if (typeof path !== 'string' || path.trim() === '') throw new Error('remote root must be a non-empty absolute POSIX path')
    const trimmed = path.trim()
    if (!trimmed.startsWith('/')) throw new Error(`remote root must be an absolute POSIX path: ${trimmed}`)
    return normalizeRootPath(trimmed)
  })
  for (let i = 0; i < normalized.length; i += 1) {
    for (let j = i + 1; j < normalized.length; j += 1) {
      const a = normalized[i] as string
      const b = normalized[j] as string
      if (a === b) throw new Error(`duplicate remote root: ${a}`)
      if (rootContains(a, b)) throw new Error(`remote roots must not nest: ${a} contains ${b}`)
      if (rootContains(b, a)) throw new Error(`remote roots must not nest: ${b} contains ${a}`)
    }
  }
  return normalized
}

/**
 * Derive a binding's roots from its stored shape: a valid stored list wins;
 * anything else falls back to the legacy single `remotePath` as the primary.
 * Tolerant by design (load path): an unusable record keeps the legacy field
 * untouched rather than failing the whole store.
 */
function sanitizeBindingRoots(binding: RemoteWorkspaceBinding): RemoteWorkspaceBinding {
  const raw = (binding as { roots?: unknown }).roots
  if (Array.isArray(raw) && raw.length > 0) {
    const roots: { id: string; path: string }[] = []
    const seenPaths = new Set<string>()
    const seenIds = new Set<string>()
    for (const entry of raw) {
      if (roots.length >= MAX_REMOTE_ROOTS) break
      if (typeof entry !== 'object' || entry === null) continue
      const { id, path } = entry as { id?: unknown; path?: unknown }
      // Root ids become path segments under the alias root, so the charset
      // is a traversal guard, not decoration (`../../x` must never load).
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) continue
      if (typeof path !== 'string' || !path.startsWith('/')) continue
      const normalized = normalizeRootPath(path)
      if (seenPaths.has(normalized)) continue
      // The first accepted root IS the primary; force its id to `main` so
      // the alias-dir mapping (routes aliasPaths vs aliasRoots) cannot drift.
      const rootId = roots.length === 0 ? 'main' : id
      if (seenIds.has(rootId)) continue
      seenPaths.add(normalized)
      seenIds.add(rootId)
      roots.push({ id: rootId, path: normalized })
    }
    if (roots.length > 0) {
      // Nesting violations (hand-edited legacy files) degrade to the primary
      // root alone instead of failing the load: the primary stays routable
      // and the offending extras simply stay unmanaged.
      try {
        validateRootPaths(roots.map(root => root.path))
        return { ...binding, roots, remotePath: (roots[0] as { path: string }).path }
      } catch {
        const primary = roots[0] as { path: string }
        return { ...binding, roots: [{ id: 'main', path: primary.path }], remotePath: primary.path }
      }
    }
  }
  if (typeof binding.remotePath === 'string' && binding.remotePath.startsWith('/')) {
    const path = normalizeRootPath(binding.remotePath)
    return { ...binding, remotePath: path, roots: [{ id: 'main', path }] }
  }
  return { ...binding, roots: [] }
}

/**
 * The effective network route one dial must take (see `resolveProxy`).
 *
 * `source` is kept because "the profile default sent me through a proxy" and "this
 * host says so" are different answers to the same question in `remote_hosts`.
 */
export type ResolvedProxy =
  | { kind: 'direct' }
  | { kind: 'proxy'; proxy: ProxyConfig; source: 'host' | 'default' }
  | { kind: 'jump'; viaAlias: string }

export class RemoteStore {
  private readonly file: string
  private doc: StoreDoc
  /** File identity when `doc` was read from disk (undefined = `doc` is not known fresh). */
  private stamp: FileStamp | undefined

  constructor(file?: string) {
    this.file = file ?? storePath()
    // `doc` starts empty and `reload()` fills it: `stamp` is undefined, so the
    // first read always takes the real path (missing file -> empty doc).
    this.doc = emptyDoc()
    this.reload()
  }

  /**
   * Absolute path of the JSON document.
   *
   * Diagnostics only: a corrupt file must name itself in the error a surface
   * shows, otherwise the user only sees "the request failed".
   */
  get filePath(): string {
    return this.file
  }

  /**
   * Reload from disk (picks up external edits).
   *
   * Re-reading on every access is deliberate: the root fs router asks this store
   * 2-4 times per routed file operation, and an edit made by another process
   * must be visible without a restart. A stat is orders of magnitude cheaper
   * than read + parse, so the file's identity (mtime + size) decides instead —
   * unchanged means the cached doc is already the file's content. The stamp is
   * taken BEFORE the read: a write landing in between leaves the older stamp
   * behind, so the next access re-reads rather than trusting a stale doc. The
   * one edit this cannot see is a same-length rewrite inside the filesystem's
   * mtime granularity (sub-ms on NTFS/ext4).
   */
  reload(): void {
    const stamp = this.stampOf()
    if (stamp !== undefined && this.stamp !== undefined && sameStamp(stamp, this.stamp)) return
    this.doc = this.loadDoc()
    this.stamp = stamp
  }

  /**
   * File identity right now: `null` when the file is absent, `undefined` when it
   * cannot be statted at all. Both cases fall through to a full load, so the
   * missing-file and unreadable-file paths behave exactly as they did before.
   */
  private stampOf(): FileStamp | undefined {
    try {
      const stat = statSync(this.file, { throwIfNoEntry: false })
      return stat === undefined ? null : { mtimeMs: stat.mtimeMs, size: stat.size }
    } catch {
      return undefined
    }
  }

  private loadDoc(): StoreDoc {
    if (!existsSync(this.file)) return emptyDoc()
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8'))
    } catch (error) {
      throw new Error(`cannot parse ${this.file}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (typeof parsed !== 'object' || parsed === null) throw new Error(`${this.file}: root must be an object`)
    const doc = parsed as Partial<StoreDoc>
    if (doc.version !== 1) throw new Error(`${this.file}: unsupported version ${(doc as { version?: unknown }).version}`)
    if (!Array.isArray(doc.hosts) || !Array.isArray(doc.workspaces)) {
      throw new Error(`${this.file}: hosts/workspaces must be arrays`)
    }
    // Unknown top-level fields survive a load/save round trip (a downgrade
    // to a binary that does not know `looseRoots` yet must not silently
    // drop it from disk on its next save — and symmetrically here).
    const { version: _v, hosts: _h, workspaces: _w, tombstones: _t, defaultProxy: _dp, hostFingerprints: _hf, looseRoots: _lr, ...rest } = doc as Record<string, unknown>
    return {
      ...(rest as Record<string, unknown>),
      version: 1,
      hosts: doc.hosts,
      workspaces: doc.workspaces.map(binding => sanitizeBindingRoots(binding)),
      tombstones: Array.isArray(doc.tombstones) ? doc.tombstones.filter(t => typeof t === 'string') : [],
      ...(() => {
        const defaultProxy = sanitizeDefaultProxy((doc as { defaultProxy?: unknown }).defaultProxy)
        return defaultProxy === undefined ? {} : { defaultProxy }
      })(),
      ...(() => {
        const raw = (doc as { hostFingerprints?: unknown }).hostFingerprints
        // Absent means "no pin was ever recorded" (a pre-TOFU file): that is
        // the only shape allowed to fall back to an empty table. A PRESENT but
        // malformed container (null/array/string/…) is store corruption, not
        // "no pins": silently reading it as `{}` would drop the whole table and
        // the next dial would accept a changed key as first use (review SS-1).
        // Fail closed like a bad root/version — `hostFingerprint` throws, the
        // verifier refuses, and the route reports store-corrupt.
        if (raw === undefined) return {}
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          throw new Error(`${this.file}: hostFingerprints must be an object`)
        }
        const clean: Record<string, string> = {}
        for (const [alias, fingerprint] of Object.entries(raw)) {
          // An unusable record is kept as a marker, never dropped: dropping it
          // would make the verifier treat the host as first-use (S-03).
          clean[alias] = isValidHostFingerprint(fingerprint) ? fingerprint : CORRUPT_HOST_FINGERPRINT
        }
        return Object.keys(clean).length > 0 ? { hostFingerprints: clean } : {}
      })(),
      ...(() => {
        const raw = (doc as { looseRoots?: unknown }).looseRoots
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
        const clean: Record<string, { alias: string; remotePath: string }> = {}
        for (const [dirName, entry] of Object.entries(raw)) {
          if (typeof entry !== 'object' || entry === null) continue
          const { alias, remotePath } = entry as { alias?: unknown; remotePath?: unknown }
          if (typeof alias !== 'string' || alias === '' || typeof remotePath !== 'string' || !remotePath.startsWith('/')) continue
          clean[dirName] = { alias, remotePath: normalizeRootPath(remotePath) }
        }
        return Object.keys(clean).length > 0 ? { looseRoots: clean } : {}
      })(),
    }
  }

  private save(): void {
    // The caller already mutated `doc`, so in-memory state is ahead of the file:
    // invalidate the stamp. A failed write must not pin the dirty doc in place
    // (the next read goes back to the file, as it always did), and a successful
    // one is picked up by that same re-read, which re-arms the fast path.
    this.stamp = undefined
    const payload = JSON.stringify(this.doc, null, 2)
    const dir = dirname(this.file)
    // A fresh $DSH_HOME may not exist yet: the first host/workspace write must
    // not fail with ENOENT. The directory holds plaintext credentials, so it
    // is tightened to 0700 (best effort on Windows) instead of the mkdir
    // default — `ensurePrivateDir` is the same helper the keys dir uses.
    ensurePrivateDir(dir)
    const tmp = `${this.file}.${process.pid}.tmp`
    // 0600 from creation (Windows: best effort, mode is advisory there).
    const fd = openSync(tmp, 'w', 0o600)
    try {
      writeSync(fd, payload)
      // Flush the bytes BEFORE the rename: a power loss/blue screen must not
      // leave the store empty or half written (the next boot refuses to load
      // that). Best effort — an OS refusing fsync must not fail the save.
      try {
        fsyncSync(fd)
      } catch {
        // Durability is improved, not guaranteed.
      }
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, this.file)
    // Make the rename itself durable (POSIX directory fsync). Windows cannot
    // open a directory for fsync, so it keeps the file-level flush above.
    if (process.platform !== 'win32') {
      let dirFd: number | undefined
      try {
        dirFd = openSync(dir, 'r')
        fsyncSync(dirFd)
      } catch {
        // Best effort.
      } finally {
        if (dirFd !== undefined) {
          try {
            closeSync(dirFd)
          } catch {
            // Teardown is best-effort: the resource is going away either way.
          }
        }
      }
    }
  }

  /**
   * Re-read, mutate, then write only while the file has not changed underneath.
   *
   * Every mutation here rewrites the WHOLE document, so a plain
   * read-modify-write let the last writer win: desktop and `dsh web` share
   * `$DSH_HOME/dsh-remote.json` by design, and one side's host edit could
   * disappear without any error. Re-reading at the start plus a stamp re-check
   * right before the write turns that into a replay on fresh content.
   *
   * `apply` must only touch `this.doc` and return a value (no I/O, no logging):
   * a conflicting attempt is executed again against the reloaded document.
   * The final rename window is still unguarded (a real lock needs blocking I/O);
   * this narrows the lost-update window from a whole user edit to microseconds.
   */
  private mutate<T>(apply: (doc: StoreDoc) => T): T {
    for (let attempt = 0; attempt < MUTATION_ATTEMPTS; attempt += 1) {
      this.reload()
      const base: FileStamp = this.stamp ?? null
      const before = JSON.stringify(this.doc)
      const result = apply(this.doc)
      // Nothing changed (e.g. deleting an unknown alias): do not rewrite the file.
      if (JSON.stringify(this.doc) === before) return result
      if (!sameStamp(base, this.stampOf() ?? null)) continue
      this.save()
      return result
    }
    throw new Error(`${this.file}: another process keeps editing the store; retry the operation`)
  }

  // ------------------------------------------------------------- hosts
  // NOTE: reads revalidate the file first (one stat; the file is tiny and a
  // read + parse only happens when its identity changed), so routers + routes +
  // GUI still see fresh state without a watcher.

  list(): RemoteHostEntry[] {
    this.reload()
    return [...this.doc.hosts]
  }

  get(alias: string): RemoteHostEntry | undefined {
    this.reload()
    return this.doc.hosts.find(h => h.alias === alias)
  }

  require(alias: string): RemoteHostEntry {
    const entry = this.get(alias)
    if (entry === undefined) throw new Error(`unknown host alias: ${alias}`)
    return entry
  }

  create(payload: HostPayload): RemoteHostEntry {
    assertAlias(payload.alias)
    return this.mutate(() => {
      if (this.doc.hosts.some(host => host.alias === payload.alias)) {
        throw new Error(`alias already exists: ${payload.alias}`)
      }
      const entry = this.normalize(payload, undefined)
      this.doc.hosts.push(entry)
      // A fingerprint record left for this alias by an older/removal path must
      // not pin a brand-new host: the first dial re-seeds it.
      if (this.doc.hostFingerprints !== undefined) delete this.doc.hostFingerprints[payload.alias]
      return entry
    })
  }

  update(alias: string, patch: Partial<Omit<HostPayload, 'alias'>>): RemoteHostEntry {
    // The HTTP route casts an arbitrary JSON body here, so the SHAPE has to be
    // checked before the merge: otherwise an unknown `auth.kind` silently became
    // a password patch (and `auth: null` threw an engine TypeError).
    if (patch.auth !== undefined) assertAuthPatch(patch.auth)
    return this.mutate(() => {
      const index = this.doc.hosts.findIndex(h => h.alias === alias)
      if (index < 0) throw new Error(`unknown host alias: ${alias}`)
      const current = this.doc.hosts[index] as RemoteHostEntry
      // Empty auth materials mean "keep the stored one" (the browser never
      // echoes secrets back, so an untouched field arrives empty/omitted).
      let auth = patch.auth ?? current.auth
      if (patch.auth !== undefined) {
        if (patch.auth.kind === 'key') {
          const keyPath = (patch.auth.keyPath ?? '').trim()
          auth = {
            kind: 'key',
            keyPath: keyPath !== ''
              ? keyPath
              : current.auth.kind === 'key'
                ? (current.auth.keyPath as string)
                : '',
            ...(patch.auth.passphrase !== undefined
              ? { passphrase: patch.auth.passphrase }
              : current.auth.kind === 'key' && current.auth.passphrase !== undefined
                ? { passphrase: current.auth.passphrase }
                : {}),
          }
        } else {
          const password = patch.auth.password ?? ''
          auth = {
            kind: 'password',
            password: password !== ''
              ? password
              : current.auth.kind === 'password'
                ? (current.auth.password as string)
                : '',
          }
        }
      }
      const merged: HostPayload = {
        alias,
        host: patch.host ?? current.host,
        port: patch.port ?? current.port,
        user: patch.user ?? current.user,
        auth,
        // `undefined` keeps the stored decision; `{mode:'inherit'}` clears it
        // (the browser cannot send `null` through this payload shape).
        proxy: patch.proxy ?? current.proxy,
        description: patch.description ?? current.description,
        tags: patch.tags ?? current.tags,
      }
      const next = this.normalize(merged, current)
      /*
       * A host other hosts jump through must stay a SINGLE hop.
       *
       * Making it a `jump` host would turn every dependent into a two-hop chain
       * that `resolveProxy` refuses at dial time ("itself uses a jump host"), so
       * the change landed here and broke someone ELSE's dials later without a
       * word. Refusing it at save time is the only place the user can still see
       * which host is in the way. (The reverse direction — creating a host that
       * jumps through a jump host — stays allowed on purpose: that setting is new
       * and its own row says why it cannot work today.)
       */
      if (proxyModeOf(next.proxy?.mode) === 'jump' && proxyModeOf(current.proxy?.mode) !== 'jump') {
        const dependent = this.doc.hosts.find(
          host => host.alias !== alias
            && proxyModeOf(host.proxy?.mode) === 'jump'
            && host.proxy?.jump?.viaAlias === alias,
        )
        if (dependent !== undefined) {
          throw new Error(`host "${dependent.alias}" jumps through this host; change it first`)
        }
      }
      // The deploy record is a fact about the OLD destination+login: it names
      // a helper installed under the old $HOME, so changing host/port/user
      // invalidates it — drop it in this SAME write (with the fingerprint
      // below on an endpoint change) and the next helper dial re-runs the
      // auto-deploy pipeline against the new endpoint instead of exec'ing
      // coordinates that do not exist there (S-04/D2-04). A cosmetic or
      // credential-only edit (description/tags/auth, incl. the keygen
      // bootstrap flip) keeps it: the installed helper does not care how
      // this side authenticates.
      const endpointChanged = current.host !== next.host || current.port !== next.port
      const identityChanged = endpointChanged || current.user !== next.user
      if (identityChanged) delete next.deploy
      this.doc.hosts[index] = next
      // Only a DESTINATION change (host/port) is a new identity claim: drop the
      // pinned fingerprint in the SAME write so the next dial re-seeds from
      // whatever key the new destination presents. Changing HOW the SAME host is
      // reached (per-host proxy/jump), a cosmetic edit (description/tags) or a
      // credential flip against the SAME destination (keygen bootstrap) keeps
      // the pin — the server's host key belongs to the destination, not to the
      // route (audit S-04), so re-seeding there would reopen the first-use
      // window for no reason. (pool.forget() clears only its in-memory copy;
      // the persisted pin's lifecycle lives here.)
      if (endpointChanged && this.doc.hostFingerprints !== undefined) delete this.doc.hostFingerprints[alias]
      return next
    })
  }

  /**
   * Delete one host AND its workspace bindings.
   *
   * The cascade has to keep the tombstone contract (see `removeWorkspace`): a
   * binding that disappears while its alias dir stays on disk is no longer
   * routed, but DSH's workspace registry still lists that dir, so a session
   * rooted there would quietly execute LOCALLY against an empty folder instead
   * of failing closed. Every cascaded binding is therefore tombstoned in the
   * SAME atomic write as the removal — there is no on-disk state where the
   * binding is gone but its tombstone is missing.
   */
  remove(alias: string): boolean {
    return this.mutate(() => {
      const hosts = this.doc.hosts.filter(h => h.alias !== alias)
      // Unknown alias: do not mutate (and do not record tombstones for nothing).
      if (hosts.length === this.doc.hosts.length) return false
      this.doc.hosts = hosts
      // The identity pin goes with the host: re-adding the alias must not be
      // judged against the deleted host's key.
      if (this.doc.hostFingerprints !== undefined) delete this.doc.hostFingerprints[alias]
      for (const binding of this.doc.workspaces) {
        if (binding.alias !== alias) continue
        // Every root gets its tombstone (same rule as removeWorkspace):
        // an untombstoned secondary alias dir would route LOCAL afterwards
        // and silently run tools in an empty local folder.
        const current = sanitizeBindingRoots(binding)
        this.recordTombstone(join(aliasRoot(), binding.id))
        for (const root of current.roots) {
          if (root.id !== 'main') this.recordTombstone(join(aliasRoot(), `${binding.id}~${root.id}`))
        }
      }
      // Loose sidecars die with their host: the dirs stay on disk, but no
      // future sync will adopt a root for a host that no longer exists.
      if (this.doc.looseRoots !== undefined) {
        const kept = Object.fromEntries(Object.entries(this.doc.looseRoots).filter(([, entry]) => entry.alias !== alias))
        this.doc.looseRoots = Object.keys(kept).length > 0 ? kept : undefined
      }
      this.doc.workspaces = this.doc.workspaces.filter(w => w.alias !== alias)
      return true
    })
  }

  private normalize(payload: HostPayload, current: RemoteHostEntry | undefined): RemoteHostEntry {
    if (typeof payload.host !== 'string' || payload.host.trim() === '') throw new Error('host must be a non-empty string')
    const port = payload.port ?? 22
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port must be an integer 1-65535')
    if (typeof payload.user !== 'string' || payload.user.trim() === '') throw new Error('user must be a non-empty string')
    const auth = payload.auth
    if (auth === undefined || (auth.kind !== 'key' && auth.kind !== 'password')) {
      throw new Error('auth.kind must be key or password')
    }
    if (auth.kind === 'key') {
      if (typeof auth.keyPath !== 'string' || auth.keyPath.trim() === '') throw new Error('auth.keyPath is required for key auth')
      if (auth.passphrase !== undefined && typeof auth.passphrase !== 'string') throw new Error('auth.passphrase must be a string when provided')
    } else {
      if (typeof auth.password !== 'string' || auth.password === '') throw new Error('auth.password must be a non-empty string for password auth')
    }
    if (payload.description !== undefined && typeof payload.description !== 'string') throw new Error('description must be a string when provided')
    if (payload.tags !== undefined && (!Array.isArray(payload.tags) || payload.tags.some(t => typeof t !== 'string'))) {
      throw new Error('tags must be string[] when provided')
    }
    // `inherit` is the absence of a decision, so it is stored as absence
    // (an older file keeps loading, and a client that ignores the field is right).
    const proxy = payload.proxy === undefined
      ? undefined
      : this.validateHostProxy(payload.proxy, payload.alias, current)
    const now = Date.now()
    return {
      alias: payload.alias,
      host: payload.host.trim(),
      port,
      user: payload.user.trim(),
      auth: {
        kind: auth.kind,
        ...(auth.keyPath !== undefined ? { keyPath: auth.keyPath } : {}),
        ...(auth.passphrase !== undefined ? { passphrase: auth.passphrase } : {}),
        ...(auth.password !== undefined ? { password: auth.password } : {}),
      },
      ...(proxy === undefined ? {} : { proxy }),
      ...(payload.description !== undefined ? { description: payload.description } : {}),
      tags: payload.tags ?? [],
      ...(current?.deploy !== undefined ? { deploy: current.deploy } : {}),
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    }
  }

  /**
   * Validate one host's stored proxy decision.
   *
   * The rules are the ones the two-level model needs to stay explainable:
   * - the mode is one of the four declared values;
   * - `proxy` needs an endpoint, `jump` needs another EXISTING alias (a host
   *   cannot jump through itself, and a chain is impossible to resolve with one
   *   pooled hop);
   * - fields that the chosen mode does not use are DROPPED rather than stored, so
   *   switching modes cannot leave a stale endpoint behind that a later reader
   *   would take for the active one.
   *
   * @returns the normalized setting, or undefined for `inherit` (stored as the
   *   field's absence, which is what older files have).
   */
  private validateHostProxy(
    input: RemoteHostProxySetting,
    alias: string,
    current: RemoteHostEntry | undefined,
  ): RemoteHostProxySetting | undefined {
    if (typeof input !== 'object' || input === null) throw new Error('proxy must be an object')
    const mode = input.mode
    if (!PROXY_MODES.includes(mode)) {
      throw new Error('proxy.mode must be inherit, direct, proxy or jump')
    }
    if (mode === 'inherit') return undefined
    if (mode === 'direct') return { mode }
    if (mode === 'proxy') {
      if (input.proxy === undefined) throw new Error('proxy.mode "proxy" requires a proxy endpoint')
      /*
       * The browser never receives the stored password back, so an untouched
       * egress decision arrives WITHOUT one — and a PATCH that only changes the
       * description resends that decision. Merging here (the same rule
       * `mergeProxyTarget` applies to the profile default) is what keeps the
       * password alive: without it, editing any field wiped it and the next dial
       * failed with 407. An empty/omitted password keeps the stored one; the way
       * to clear it is to leave `proxy` mode (which drops the endpoint).
       */
      return { mode, proxy: this.mergeProxyTarget(input.proxy, current?.proxy?.proxy) }
    }
    const viaAlias = input.jump?.viaAlias
    if (typeof viaAlias !== 'string' || viaAlias === '') {
      throw new Error('proxy.mode "jump" requires proxy.jump.viaAlias')
    }
    if (viaAlias === alias) throw new Error('proxy.jump.viaAlias must name another host, not this one')
    if (!this.doc.hosts.some(host => host.alias === viaAlias)) {
      throw new Error(`proxy.jump.viaAlias: unknown host alias ${viaAlias}`)
    }
    return { mode, jump: { viaAlias } }
  }

  /**
   * Why a host's proxy decision cannot be used, when it cannot.
   *
   * Reads NEVER throw for this: a host that points at a deleted jump host must
   * still be listed (with the reason on its row) instead of making the whole host
   * list fail. The dial path asks {@link resolveProxy}, which does fail closed.
   */
  private proxyProblem(entry: RemoteHostEntry, mode: RemoteProxyMode): string | undefined {
    const setting = entry.proxy
    if (mode === 'proxy') {
      if (setting?.proxy === undefined) return 'proxy mode is selected but no proxy endpoint is configured'
      try {
        normalizeProxy(setting.proxy)
        return undefined
      } catch (error) {
        return messageOf(error)
      }
    }
    if (mode !== 'jump') return undefined
    const viaAlias = setting?.jump?.viaAlias
    if (viaAlias === undefined || viaAlias === '') return 'jump mode is selected but no jump host is configured'
    if (viaAlias === entry.alias) return 'a host cannot jump through itself'
    const via = this.doc.hosts.find(host => host.alias === viaAlias)
    if (via === undefined) return `jump host "${viaAlias}" is not configured`
    if (proxyModeOf(via.proxy?.mode) === 'jump') return `jump host "${viaAlias}" itself uses a jump host (one hop only)`
    return undefined
  }

  /** Secret-free view of one stored proxy endpoint. */
  private targetView(setting: RemoteProxySetting | ProxyConfig): RemoteProxyTargetView {
    return {
      kind: setting.kind,
      host: setting.host,
      port: setting.port,
      ...(setting.username === undefined || setting.username === '' ? {} : { username: setting.username }),
      hasPassword: typeof setting.password === 'string' && setting.password !== '',
    }
  }

  /** Secret-free view of one host's proxy decision (always present). */
  private proxyView(entry: RemoteHostEntry): RemoteHostProxyView {
    const mode = proxyModeOf(entry.proxy?.mode)
    const view: RemoteHostProxyView = { mode }
    if (entry.proxy?.proxy !== undefined) {
      try {
        view.target = this.targetView(normalizeProxy(entry.proxy.proxy))
      } catch {
        // The problem string below carries the reason.
      }
    }
    if (entry.proxy?.jump?.viaAlias !== undefined) view.jumpVia = entry.proxy.jump.viaAlias
    const problem = this.proxyProblem(entry, mode)
    if (problem !== undefined) view.problem = problem
    return view
  }

  /** Secret-free projection for browser/agent surfaces. */
  summarize(entry: RemoteHostEntry): RemoteHostSummary {
    let keyReady = false
    if (entry.auth.kind === 'key' && entry.auth.keyPath !== undefined) {
      try {
        keyReady = existsSync(entry.auth.keyPath)
      } catch {
        keyReady = false
      }
    }
    return {
      alias: entry.alias,
      host: entry.host,
      port: entry.port,
      user: entry.user,
      auth: entry.auth.kind,
      keyReady,
      managedKey: entry.auth.kind === 'key'
        && entry.auth.keyPath !== undefined
        && entry.auth.keyPath.startsWith(keysDir() + (process.platform === 'win32' ? '\\' : '/')),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      tags: [...entry.tags],
      proxy: this.proxyView(entry),
      ...(entry.deploy !== undefined ? { deploy: entry.deploy } : {}),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    }
  }

  // ------------------------------------------------------ proxy defaults

  /** Secret-free view of the profile-wide proxy default (read-only). */
  getDefaultProxy(): RemoteProxySettingsView {
    this.reload()
    return this.defaultProxyView()
  }

  /** View of the in-memory document (no reload: callers already reloaded). */
  private defaultProxyView(): RemoteProxySettingsView {
    const stored = this.doc.defaultProxy
    const view: RemoteProxySettingsView = { defaultMode: stored?.mode === 'proxy' ? 'proxy' : 'direct' }
    if (stored?.proxy !== undefined) {
      try {
        view.target = this.targetView(normalizeProxy(stored.proxy))
      } catch {
        // A malformed stored endpoint is not addressable: report direct instead of
        // echoing a target nobody could dial (the dial path fails closed too).
        view.defaultMode = 'direct'
      }
    } else if (view.defaultMode === 'proxy') {
      // "proxy" without an endpoint is not a usable default; the upgrade-safe
      // answer is direct until the user (or a patch) supplies one.
      view.defaultMode = 'direct'
    }
    return view
  }

  /**
   * Patch the profile-wide proxy default.
   *
   * `target` semantics follow the host form: omitted keeps the stored endpoint,
   * `null` clears it, an object replaces it — and an EMPTY PASSWORD keeps the
   * stored one, because the browser never receives secrets back.
   */
  patchDefaultProxy(patch: RemoteProxySettingsPatch): RemoteProxySettingsView {
    if (typeof patch !== 'object' || patch === null) throw new Error('proxy settings patch must be an object')
    return this.mutate(() => {
      const current: StoredDefaultProxy = this.doc.defaultProxy ?? { mode: 'direct' }
      let proxy = current.proxy
      if (patch.target === null) {
        proxy = undefined
      } else if (patch.target !== undefined) {
        proxy = this.mergeProxyTarget(patch.target, current.proxy)
      }
      const mode = patch.defaultMode ?? current.mode
      if (mode !== 'direct' && mode !== 'proxy') throw new Error("defaultMode must be 'direct' or 'proxy'")
      if (mode === 'proxy' && proxy === undefined) {
        throw new Error('defaultMode "proxy" requires a proxy target')
      }
      this.doc.defaultProxy = { mode, ...(proxy === undefined ? {} : { proxy }) }
      return this.defaultProxyView()
    })
  }

  /**
   * Normalize a patched endpoint, keeping the stored password on an empty one.
   *
   * "Empty means keep" is only sound for the SAME endpoint: the browser never
   * receives the secret back, so every PATCH of a proxied host arrives without
   * one — but when kind/host/port/username changed, the stored password is a
   * credential for a DIFFERENT server, and carrying it over would send the old
   * secret to a new address (a 407 at best, a leaked credential at worst). A
   * changed endpoint therefore drops it and the user re-enters it.
   */
  private mergeProxyTarget(target: RemoteProxySetting, current: ProxyConfig | undefined): ProxyConfig {
    const next = normalizeProxy(target)
    const password = typeof target.password === 'string' ? target.password : ''
    if (password === '') {
      const sameEndpoint = current !== undefined
        && current.kind === next.kind
        && current.host === next.host
        && current.port === next.port
        && (current.username ?? '') === (next.username ?? '')
      if (sameEndpoint && current.password !== undefined) next.password = current.password
      else delete next.password
    }
    return next
  }

  /**
   * Resolve one host's EFFECTIVE route, in the precedence the UI describes:
   * the host's own decision, else the profile default, else direct.
   *
   * Unlike {@link summarize}, this FAILS CLOSED for an unusable jump: dialing
   * through a deleted host (or a second jump) cannot work, and the caller must say
   * why instead of silently connecting some other way.
   */
  resolveProxy(alias: string): ResolvedProxy {
    const entry = this.require(alias)
    const mode = proxyModeOf(entry.proxy?.mode)
    if (mode === 'direct') return { kind: 'direct' }
    if (mode === 'proxy') {
      const stored = entry.proxy?.proxy
      if (stored === undefined) {
        throw new Error(`host ${alias}: proxy mode is selected but no proxy endpoint is configured`)
      }
      return { kind: 'proxy', proxy: this.requireStoredProxy(stored, alias), source: 'host' }
    }
    if (mode === 'jump') {
      const viaAlias = entry.proxy?.jump?.viaAlias
      if (viaAlias === undefined || viaAlias === '') {
        throw new Error(`host ${alias}: jump mode is selected but no jump host is configured`)
      }
      if (viaAlias === alias) throw new Error(`host ${alias}: a host cannot jump through itself`)
      const via = this.get(viaAlias)
      if (via === undefined) throw new Error(`host ${alias}: jump host "${viaAlias}" is not configured`)
      if (proxyModeOf(via.proxy?.mode) === 'jump') {
        throw new Error(`host ${alias}: jump host "${viaAlias}" itself uses a jump host (one hop only)`)
      }
      return { kind: 'jump', viaAlias }
    }
    const storedDefault = this.doc.defaultProxy
    if (storedDefault?.mode === 'proxy' && storedDefault.proxy !== undefined) {
      return { kind: 'proxy', proxy: this.requireStoredProxy(storedDefault.proxy, alias), source: 'default' }
    }
    return { kind: 'direct' }
  }

  private requireStoredProxy(stored: RemoteProxySetting | ProxyConfig, alias: string): ProxyConfig {
    try {
      return normalizeProxy(stored)
    } catch (error) {
      throw new Error(`host ${alias}: invalid proxy configuration (${messageOf(error)})`)
    }
  }

  setDeploy(alias: string, state: RemoteDeployState): void {
    this.mutate(() => {
      const entry = this.doc.hosts.find(h => h.alias === alias)
      if (entry === undefined) throw new Error(`unknown host alias: ${alias}`)
      entry.deploy = state
      entry.updatedAt = Date.now()
    })
  }

  // ------------------------------------------------------ host fingerprints

  /**
   * Every pinned host-key fingerprint (alias -> sha256 base64); `{}` when none.
   *
   * An entry that could not be trusted as a fingerprint is reported with
   * {@link CORRUPT_HOST_FINGERPRINT} instead of being dropped, so callers can
   * tell "no pin" from "a pin exists but is unusable" (see `RemotePool.hostVerifierFor`).
   */
  hostFingerprints(): Record<string, string> {
    this.reload()
    return { ...this.doc.hostFingerprints }
  }

  /** The pinned fingerprint for one alias, or undefined when none is recorded. */
  hostFingerprint(alias: string): string | undefined {
    this.reload()
    return this.doc.hostFingerprints?.[alias]
  }

  /**
   * Record the fingerprint a first dial presented (TOFU), durably.
   *
   * Same-value writes are a no-op (the mutation layer compares before/after
   * and skips the rewrite), so a verifier that re-presents the recorded key
   * never touches disk.
   */
  setHostFingerprint(alias: string, fingerprint: string): void {
    if (!isValidHostFingerprint(fingerprint)) throw new Error('invalid host fingerprint')
    this.mutate(() => {
      if (this.doc.hostFingerprints === undefined) this.doc.hostFingerprints = {}
      this.doc.hostFingerprints[alias] = fingerprint
    })
  }

  /** Forget one alias's pinned fingerprint; a missing record is a no-op. */
  clearHostFingerprint(alias: string): void {
    this.mutate(() => {
      if (this.doc.hostFingerprints !== undefined) delete this.doc.hostFingerprints[alias]
    })
  }

  // -------------------------------------------------------- workspaces

  listWorkspaces(): RemoteWorkspaceBinding[] {
    this.reload()
    return [...this.doc.workspaces]
  }

  createWorkspace(payload: WorkspacePayload): RemoteWorkspaceBinding {
    if (typeof payload.name !== 'string' || payload.name.trim() === '') throw new Error('name must be a non-empty string')
    const paths = validateRootPaths(payload.roots ?? [payload.remotePath])
    if (payload.roots !== undefined && payload.remotePath !== undefined
      && typeof payload.remotePath === 'string' && payload.remotePath.startsWith('/')) {
      if (normalizeRootPath(payload.remotePath) !== paths[0]) {
        throw new Error('remotePath must equal the primary (first) root')
      }
    }
    return this.mutate(() => {
      if (!this.doc.hosts.some(host => host.alias === payload.alias)) {
        throw new Error(`unknown host alias: ${payload.alias}`)
      }
      const roots = paths.map((path, index) => ({ id: index === 0 ? 'main' : `r${index + 1}`, path }))
      const binding: RemoteWorkspaceBinding = {
        id: randomUUID().slice(0, 8),
        name: payload.name.trim(),
        alias: payload.alias,
        remotePath: (roots[0] as { path: string }).path,
        roots,
        createdAt: Date.now(),
      }
      this.doc.workspaces.push(binding)
      return binding
    })
  }

  /**
   * Replace a binding's root list. The primary root (first) is immutable —
   * changing it would re-home the native workspace record and every session
   * in it — but additional roots may be appended or removed. Existing paths
   * keep their root ids; removed roots get a tombstone per alias dir so
   * sessions parked in a removed root fail closed instead of going local.
   */
  setWorkspaceRoots(id: string, paths: readonly string[]): RemoteWorkspaceBinding {
    const normalized = validateRootPaths(paths)
    return this.mutate(() => {
      const binding = this.doc.workspaces.find(w => w.id === id)
      if (binding === undefined) throw new Error(`unknown workspace: ${id}`)
      const current = sanitizeBindingRoots(binding)
      const primaryPath = current.roots[0]?.path
      if (primaryPath === undefined) {
        throw new Error(`workspace ${id} has no usable primary root (corrupt remotePath); fix the store record first`)
      }
      if (normalized[0] !== primaryPath) {
        throw new Error('the primary root cannot change; create a new workspace to re-home it')
      }
      const kept = new Set(normalized)
      for (const root of current.roots) {
        if (root.id === 'main' || kept.has(root.path)) continue
        this.recordTombstone(join(aliasRoot(), `${id}~${root.id}`))
      }
      // Root ids are never reused — not within this call and not across
      // calls: a removed root's alias dir stays tombstoned under its id
      // forever, and a later root inheriting that id would route into the
      // tombstone and fail closed. Reserve ids from current roots AND from
      // this binding's tombstoned alias dirs.
      const tombstoneIds = new Set<string>()
      for (const tombstone of this.doc.tombstones) {
        const base = tombstone.split(/[\\/]/).pop() ?? ''
        if (base.startsWith(`${id}~`)) tombstoneIds.add(base.slice(id.length + 1))
      }
      const usedIds = new Set<string>()
      const roots = normalized.map(path => {
        const existing = current.roots.find(root => root.path === path)
        if (existing !== undefined) {
          usedIds.add(existing.id)
          return { id: existing.id, path }
        }
        let n = 2
        while (usedIds.has(`r${n}`) || tombstoneIds.has(`r${n}`) || current.roots.some(root => root.id === `r${n}`)) n += 1
        usedIds.add(`r${n}`)
        return { id: `r${n}`, path }
      })
      binding.roots = roots
      binding.remotePath = (roots[0] as { path: string }).path
      return binding
    })
  }

  /** Alias-dir basename -> the remote root it was materialized for (adoption sidecar). */
  listLooseRoots(): Record<string, { alias: string; remotePath: string }> {
    this.reload()
    return { ...this.doc.looseRoots }
  }

  recordLooseRoot(dirName: string, alias: string, remotePath: string): void {
    this.mutate(() => {
      this.doc.looseRoots = { ...this.doc.looseRoots, [dirName]: { alias, remotePath: normalizeRootPath(remotePath) } }
    })
  }

  dropLooseRoot(dirName: string): void {
    this.mutate(() => {
      if (this.doc.looseRoots?.[dirName] === undefined) return
      const next = { ...this.doc.looseRoots }
      delete next[dirName]
      this.doc.looseRoots = next
    })
  }

  removeWorkspace(id: string): boolean {
    return this.mutate(() => {
      const victim = this.doc.workspaces.find(w => w.id === id)
      if (victim === undefined) return false
      // Tombstone every root alias BEFORE dropping the binding (history stays
      // readable, new tool calls fail closed instead of silently running locally).
      const current = sanitizeBindingRoots(victim)
      this.recordTombstone(join(aliasRoot(), id))
      for (const root of current.roots) {
        if (root.id !== 'main') this.recordTombstone(join(aliasRoot(), `${id}~${root.id}`))
      }
      this.doc.workspaces = this.doc.workspaces.filter(w => w.id !== id)
      return true
    })
  }

  /**
   * Record one tombstone without writing (idempotent).
   *
   * The caller owns `save()` so a change covering several bindings lands in ONE
   * atomic write: a crash between two writes must never leave a binding removed
   * while its tombstone is still missing.
   */
  private recordTombstone(aliasPath: string): void {
    if (!this.doc.tombstones.includes(aliasPath)) this.doc.tombstones.push(aliasPath)
  }

  /** Record a removed alias path (idempotent). */
  addTombstone(aliasPath: string): void {
    this.mutate(() => {
      this.recordTombstone(aliasPath)
    })
  }

  listTombstones(): string[] {
    this.reload()
    return [...this.doc.tombstones]
  }
}
