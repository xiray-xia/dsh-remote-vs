/**
 * The /api/dsh-remote route family: hosts, test, key bootstrap, exec, files,
 * workspaces, deploy pipeline, importers, and the WebSocket PTY upgrade.
 * Every route carries the loopback-only trust fence.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import { readJsonBodyResult, scopeHostNotices, writeJson, writeRouteError } from './http.ts'
import { isLoopbackRequest } from './loopback.ts'
import {
  EXTRACT_CONFIRM_REQUIRED,
  REMOTE_API,
  MAX_SELECTION_DOWNLOAD,
  selectionDownloadName,
  type ExecStreamEvent,
  type ImportReport,
  type RemoteProcessesResult,
  type RemoteHostMetrics,
  type RemoteTimeouts,
  type WorkbenchMethod,
} from './protocol.ts'
import type { HostPayload, RemoteStore } from './store.ts'
import type { RemotePool } from './pool.ts'
import type { RemoteWorlds } from './p2/worlds.ts'
import { RemoteFiles, WriteConflictError, attachmentHeader } from './sftp.ts'
import { directoryArchiveCommand, directoryArchiveName, selectionArchiveCommand } from './archive.ts'
import { bootstrap } from './keygen.ts'
import { helperAvailability, probe, pushPipeline } from './deploy.ts'
import { migrateDshSsh, parseSshConfig, readDefaultSshConfig, type ParsedImport } from './importers.ts'
import { TERMINAL_MAX_FRAME_BYTES, TerminalSessionRegistry } from './terminal.ts'
import { ForwardManager, validateForwardRequest } from './forward.ts'
import { LISTEN_PORTS_TIMEOUT_MS, listenPortsCommand, parseListenPorts } from './listen-ports.ts'
import { HostMonitor } from './monitor.ts'
import { PROCESSES_TIMEOUT_MS, assertProcessPid, isKillSignal, killCommand, parseProcesses, processesCommand } from './processes.ts'
import type { SessionChanges } from './changes/recorder.ts'
import { DEFAULT_TIMEOUTS, DeadlineError, clampExecTimeout } from './timeouts.ts'
import { RemoteViewSettingsStore } from './view-settings.ts'
import { RateMeter, TransferCancelled } from './transfer.ts'
import {
  compressCommand,
  compressSelectionCommand,
  extractCommand,
  extractDirOf,
  freeArchiveName,
  isExtractableArchive,
} from './compress.ts'
import { WorkbenchBadRequest, WorkbenchNotFound, WorkbenchUnavailable } from './workbench/errors.ts'

/**
 * One workbench request body: the method plus its own params.
 *
 * A single POST endpoint (not one URL per method) because every call shares the
 * same envelope, and because the page asks for a whole family snapshot every
 * three seconds — one route keeps the request log readable.
 */
interface WorkbenchRequest {
  method?: string
  /** The viewed session: the family scope and the job-list caller. */
  sessionId?: string
  params?: Record<string, unknown>
}

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)
  return value === null ? undefined : value
}

/**
 * Host alias a request URL names (`?alias=`), or `null` when it names none.
 *
 * Only the routes know what a request is about; the response writer needs that
 * in order to attach only THIS host's notices (see `scopeHostNotices`).
 */
function urlAliasOf(req: IncomingMessage): string | null {
  const alias = new URL(req.url ?? '/', 'http://localhost').searchParams.get('alias')
  return alias === null || alias === '' ? null : alias
}

/** Host alias a parsed JSON body names, or `null` when it names none. */
function bodyAliasOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null
  const alias = (value as { alias?: unknown }).alias
  return typeof alias === 'string' && alias !== '' ? alias : null
}

/**
 * Which channel budget an exec request asks for, from the two accepted spellings.
 *
 * `lane` is the current field (`'network'` for fetch/pull/push, `'git'` for git
 * commands — reads and local writes alike) and `network: true` is the flag from
 * before the git budget existed — kept because a browser tab can run an OLD client
 * bundle against this host. An explicit `lane` wins when both are sent, and
 * anything else (a typo, `'exec'`, a number) is IGNORED so a bad value can never
 * move traffic onto a smaller budget than the caller meant.
 *
 * An empty object means "no lane": the command spends the shared exec budget,
 * which is what every caller that predates the lanes gets.
 */
function execLaneOf(body: { lane?: unknown; network?: unknown }): { lane?: 'network' | 'git' } {
  if (body.lane === 'network' || body.lane === 'git') return { lane: body.lane }
  if (body.network === true) return { lane: 'network' }
  return {}
}

/**
 * A caller mistake the route can name: well-formed HTTP, unusable payload.
 *
 * `/files` used to throw plain Errors for missing fields and map EVERY failure
 * to 502, so "your request had no path" was reported as "the remote host
 * failed". The class keeps that distinction at the HTTP status.
 */
class BadRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BadRequestError'
  }
}

/**
 * One required string field of a workbench request body.
 *
 * Throws the WORKBENCH class, not the host-side `BadRequestError`: a missing or
 * empty field is the caller's mistake, and the workbench handler's catch maps
 * only `Workbench*` onto its four statuses — anything else falls through to 502.
 * Using the host class here was the same defect as the unknown-method branch
 * above (one caller error reported as "the host is broken"), just on the
 * parameter path.
 */
function requireWorkbenchString(params: Record<string, unknown>, name: string): string {
  const value = params[name]
  if (typeof value !== 'string' || value === '') throw new WorkbenchBadRequest(`${name} is required`)
  return value
}

/**
 * Reject an oversized JSON body BEFORE reading it.
 *
 * A known Content-Length lets the route answer 413 without draining the body at
 * all (the GUI always sends one). A chunked body without the header is caught by
 * `readJsonBodyResult` after the read and answered with the same 413, so this
 * preflight is only the cheap path — not the only one.
 */
function bodyTooLarge(req: IncomingMessage, maxBytes: number): boolean {
  const raw = req.headers['content-length']
  if (typeof raw !== 'string') return false
  const length = Number(raw)
  return Number.isFinite(length) && length > maxBytes
}

/** Answer 413 and drain the rest of the body so the socket is not reset mid-response. */
function writePayloadTooLarge(req: IncomingMessage, res: ServerResponse, maxBytes: number): void {
  writeJson(res, 413, { error: `request body exceeds ${maxBytes} bytes` }, { connection: 'close' })
  req.resume()
}

/**
 * Read one JSON request body, answering the outcomes every route shares the same
 * way: an oversized body is a 413 (the connection closes), malformed JSON is a
 * 400. `{ ok: false }` means a response was already written — the handler returns.
 *
 * An EMPTY body still arrives as `null`, so each route keeps its own "missing
 * object" answer, and `objectOnly` is passed through unchanged.
 */
async function readBodyOrError<T>(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { maxBytes?: number; objectOnly?: boolean } = {},
): Promise<{ ok: true; body: T | null } | { ok: false }> {
  const result = await readJsonBodyResult(req, opts)
  if (result.kind === 'too-large') {
    writeJson(res, 413, { error: `request body exceeds ${result.maxBytes} bytes` }, { connection: 'close' })
    return { ok: false }
  }
  if (result.kind === 'invalid') {
    writeJson(res, 400, { error: 'invalid JSON body' })
    return { ok: false }
  }
  // POST routes name their host in the BODY, which the URL cannot tell us: mark
  // the response here so its one-shot notices bind to that host.
  if (result.kind === 'ok') {
    const alias = bodyAliasOf(result.value)
    if (alias !== null) scopeHostNotices(res, alias)
  }
  return { ok: true, body: result.kind === 'ok' ? (result.value as T) : null }
}

/** Body cap of the /files route (base64/UTF-8 file content). */
const FILES_BODY_LIMIT = 10 * 1024 * 1024

/**
 * Body cap of the multi-selection download route (audit S-13).
 *
 * The paths ride in the POST body now, so the REQUEST LINE stays bare; this
 * cap is what bounds the request instead. 100 entries at PATH_MAX (4096 B)
 * each are ~0.4 MiB as JSON — even pessimistic escaping stays well under
 * 4 MiB, and anything past it is a 413, not a read of an unbounded body.
 */
const DOWNLOAD_MANY_BODY_LIMIT = 4 * 1024 * 1024

/**
 * Short-lived ticket that lets a multi-selection archive be fetched with a
 * short GET URL (overall audit follow-up N2).
 *
 * Without a save-file picker the browser must own large downloads through an
 * anchor click, which can only issue a GET. The selection itself stays in the
 * POST body (S-13) and only an opaque token rides in that GET URL. Tickets are
 * loopback-only like every route, unguessable (192 random bits), bounded in
 * number, expire quickly and allow a few redemptions. A ticket only has to
 * cover the short window until its GET starts: when the fallback's 64 MiB
 * probe crosses the buffer cap it cancels that read and mints a FRESH ticket
 * for the browser handoff (F1, `handoffLink` in download.ts), so a slow probe
 * can never outlive the link the browser is given. Nothing is written to disk;
 * a Host restart simply invalidates outstanding links.
 *
 * Capacity/lifetime (F4-R): an UNUSED link lives {@link SELECTION_TICKET_TTL_MS}
 * and is protected from eviction for {@link SELECTION_TICKET_UNUSED_GRACE_MS};
 * a link whose GET has started is kept only for a short idle window
 * ({@link SELECTION_TICKET_IDLE_MS}) so a legacy page can still anchor with
 * the same URL after its probe. Completed small selections and fresh-ticket
 * handoffs therefore do not occupy slots for the full TTL. At capacity only an
 * abandoned unused ticket older than the grace is evicted; otherwise the new
 * request gets 503 (never silently displacing a pending link).
 */
const SELECTION_TICKET_TTL_MS = 5 * 60_000
const SELECTION_TICKET_IDLE_MS = 30_000
const SELECTION_TICKET_UNUSED_GRACE_MS = 60_000
const SELECTION_TICKET_MAX_USES = 3
const SELECTION_TICKET_CAP = 32

interface SelectionTicket {
  alias: string
  /** Validated selection (paths are length-capped in readSelectionBody, so
   * the map stays bounded); the shell command is rebuilt on redemption. */
  paths: string[]
  name: string
  /** Issued time; the unused-eviction grace (F4-R) is measured from here. */
  createdAt: number
  /** Hard TTL until first use, then a sliding idle window after each GET start. */
  expiresAt: number
  usesLeft: number
}

/** Body cap of the ssh_config import route (pasted config text). */
const SSH_CONFIG_BODY_LIMIT = 1024 * 1024

/**
 * Total budget for one archive stream (directory or multi-selection download).
 *
 * A hung remote `tar` (a stalled mount, a failing disk, a huge tree) otherwise
 * pins the Host channel until the CLIENT disconnects, and `channel.close()`
 * alone cannot stop a tar that is blocked on a read. Enforced on the remote side
 * so it survives a dead HTTP socket too.
 */
const ARCHIVE_TIMEOUT_SECONDS = 600

/**
 * Wrap one archive command in a remote-side deadline.
 *
 * The command is a single `tar` invocation with already-quoted operands
 * (`archive.ts` builders), so prefixing is syntactically safe and makes tar the
 * direct child of `timeout` — TERM (then KILL after 3 s) reaches tar itself, no
 * process-group id is needed (2026-10 audit, A16-1). Hosts without GNU `timeout`
 * (BSD/macOS) fall back to today's behaviour instead of failing the download.
 */
export function archiveCommandWithDeadline(command: string): string {
  return `if command -v timeout >/dev/null 2>&1; then timeout -k 3 ${ARCHIVE_TIMEOUT_SECONDS} ${command}; else ${command}; fi`
}

/**
 * Error for a failed archive stream.
 *
 * GNU `timeout` reports 124 when TERM sufficed and 137 when KILL was needed;
 * both mean "the remote budget ran out", which is more actionable than
 * `tar failed (124): no stderr`.
 */
export function archiveFailureMessage(exitCode: number | null | undefined, stderr: string): Error {
  // DeadlineError, not a plain Error: 124/137 mean the REMOTE budget ran out
  // (GNU `timeout` TERM/KILL), so the wire must keep `code: 'deadline'` for
  // the client to tell a slow tar from a dead link (S-06). The message text
  // is unchanged — only its type now carries the classification.
  if (exitCode === 124 || exitCode === 137) return new DeadlineError(`archive timed out after ${ARCHIVE_TIMEOUT_SECONDS}s`)
  const detail = stderr.trim() === '' ? 'no stderr' : stderr.trim().slice(0, 400)
  const code = exitCode === null || exitCode === undefined ? 'signal' : exitCode
  return new Error(`tar failed (${code}): ${detail}`)
}

/**
 * The message for a finished compress/extract run, or undefined on success.
 *
 * These runs go through `pool.exec`, which enforces the budget ITSELF: on a
 * timeout it closes the channel and reports `timedOut: true` with a null exit
 * code. Feeding that into {@link archiveFailureMessage} would print
 * `tar failed (signal)` — the one reading that is both wrong and unactionable,
 * since the user's real problem is that the operation did not finish in time
 * (2026-12-02 review, SHOULD).
 */
export function archiveRunFailure(result: {
  success: boolean
  exitCode: number | null
  timedOut: boolean
  stderr: string
  error?: string
}): string | undefined {
  if (result.success) return undefined
  if (result.timedOut) return `archive timed out after ${ARCHIVE_TIMEOUT_SECONDS}s`
  if (result.error !== undefined) return result.error
  return archiveFailureMessage(result.exitCode, result.stderr).message
}

/**
 * The typed form of {@link archiveRunFailure}, for the wire.
 *
 * The string mapper cannot carry the one distinction the client is built
 * on: a budget that ran out (`timedOut`, or GNU `timeout`'s 124/137) must
 * answer `code: 'deadline'` so the browser keeps the chip green and the
 * editor editable, while every other tar failure stays a plain failure
 * (S-06). Routing through the string mapper first keeps the two forms'
 * wording in ONE place; the timeout shapes are exactly the ones that
 * mapper already renders as `archive timed out ...`.
 */
export function archiveRunError(result: {
  success: boolean
  exitCode: number | null
  timedOut: boolean
  stderr: string
  error?: string
}): Error | undefined {
  const failure = archiveRunFailure(result)
  if (failure === undefined) return undefined
  if (result.timedOut || result.exitCode === 124 || result.exitCode === 137) return new DeadlineError(failure)
  return new Error(failure)
}

/** SFTP status code for "no such file or directory" (ssh2 sets `error.code`). */
const SFTP_NO_SUCH_FILE = 2

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether a failed `files.stat` is the server's definitive "nothing here".
 *
 * Only that answer may be read as "the destination does not exist yet". A
 * timeout, a dead link or a permission failure says nothing about the path —
 * treating it as absent would skip the type check and the confirmation below.
 */
function isMissingSftpError(error: unknown): boolean {
  if ((error as { code?: number } | undefined)?.code === SFTP_NO_SUCH_FILE) return true
  // Some SFTP servers answer a generic status with the textual reason; keep
  // the same conservative reading the client applies to `/files stat`.
  return error instanceof Error && /no such file/i.test(error.message)
}

type ExtractDestinationInspection =
  | { kind: 'missing' | 'directory' }
  | { kind: 'refused'; status: 409 | 502; message: string }

/**
 * Inspect the derived extraction destination before ANY command runs.
 *
 * `into` is the one path the whole operation writes through, and `tar -C`
 * follows a symlink there (its `--no-overwrite-dir` only protects directory
 * permissions). So the final component is accepted in exactly two states:
 * absent, or a REAL directory. A symlink — dangling or not — and every other
 * existing type is refused.
 *
 * When `into` is absent its parent must resolve to a directory: `mkdir -p`
 * would otherwise create the tree somewhere unexpected. Ancestor symlinks are
 * legitimate (e.g. `/tmp` on macOS), so a symlinked parent is followed by
 * listing it (readdir succeeds only when the link resolves to a directory).
 * Races between this inspection and `tar` remain (the command re-checks `-L`
 * before `mkdir` and again before `tar`; a full TOCTOU close is separate work).
 */
async function inspectExtractDestination(
  files: RemoteFiles,
  alias: string,
  into: string,
): Promise<ExtractDestinationInspection> {
  let entry: Awaited<ReturnType<RemoteFiles['stat']>> | undefined
  try {
    entry = await files.stat(alias, into)
  } catch (error) {
    if (!isMissingSftpError(error)) {
      return { kind: 'refused', status: 502, message: `cannot verify extraction destination ${into}: ${errorText(error)}` }
    }
  }
  if (entry !== undefined) {
    if (entry.isSymlink) {
      return { kind: 'refused', status: 409, message: `refusing to extract into a symbolic link: ${into}` }
    }
    if (!entry.isDir) {
      return { kind: 'refused', status: 409, message: `extraction destination is not a directory: ${into}` }
    }
    return { kind: 'directory' }
  }
  const parent = posix.dirname(into)
  let parentEntry: Awaited<ReturnType<RemoteFiles['stat']>>
  try {
    parentEntry = await files.stat(alias, parent)
  } catch (error) {
    if (isMissingSftpError(error)) {
      return { kind: 'refused', status: 409, message: `extraction destination parent does not exist: ${parent}` }
    }
    return { kind: 'refused', status: 502, message: `cannot verify extraction destination parent ${parent}: ${errorText(error)}` }
  }
  if (parentEntry.isDir) return { kind: 'missing' }
  if (parentEntry.isSymlink) {
    // Follow the link only far enough to prove it resolves to a directory.
    try {
      await files.list(alias, parent)
      return { kind: 'missing' }
    } catch {
      return { kind: 'refused', status: 409, message: `extraction destination parent is not a directory: ${parent}` }
    }
  }
  return { kind: 'refused', status: 409, message: `extraction destination parent is not a directory: ${parent}` }
}

/** This plugin's version from the shipped package.json (Settings display). */
let cachedVersion: string | undefined

function pluginVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion
  try {
    // Walk up from lib/: the first package.json on the way may belong to an
    // enclosing project (profile dir, workspace root), so the name gate is
    // load-bearing — never report a foreign version.
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let depth = 0; depth < 4; depth += 1) {
      const pkg = join(dir, 'package.json')
      try {
        if (existsSync(pkg)) {
          const raw = JSON.parse(readFileSync(pkg, 'utf8')) as { name?: unknown; version?: unknown }
          if (raw.name === 'dsh-remote-vs' && typeof raw.version === 'string' && raw.version !== '') {
            cachedVersion = raw.version
            return cachedVersion
          }
        }
      } catch {
        // Keep walking.
      }
      dir = dirname(dir)
    }
  } catch {
    // Fall through to unknown.
  }
  cachedVersion = 'unknown'
  return cachedVersion
}

export interface RemoteRoutesDeps {
  store: RemoteStore
  pool: RemotePool
  worlds: RemoteWorlds
  /** Host context (soft reads only: loader/settings for the routing route). */
  ctx: Context
  /**
   * Effective timeouts, read per request so a `volatile()` config edit applies
   * live. Absent in tests and older wiring: the shared defaults then stand.
   */
  timeouts?: () => RemoteTimeouts
  /** Session change ledger, when the host half mounted one. */
  changes?: SessionChanges
  /**
   * Live local port forwards. Absent only in route-only probes (the gates build
   * `makeRoutes` with the minimum they need): the port routes then answer 503
   * instead of pretending the feature exists.
   */
  forwards?: ForwardManager
  /**
   * Client view preferences. Absent in route-only probes, which then get a
   * store on the real path — its first touch is a read, so constructing one
   * costs nothing until a request actually asks.
   */
  viewSettings?: RemoteViewSettingsStore
  /**
   * Session-domain workbench services (the「Agent 看板」/「事件检查」/「后台任务」
   * page). Both are HOST-side facades: they read the agent family and the
   * background jobs of the viewed session and never touch a remote host.
   *
   * Optional so a route-only probe (the gates build `makeRoutes` with the
   * minimum they need, and a profile may disable the page) answers 503
   * `unavailable` instead of pretending the feature exists.
   */
  workbench?: {
    fleet?: { fleet(sessionId: string | undefined): Promise<unknown>; message(sessionId: string | undefined, key: string): Promise<unknown> }
    jobs?: {
      list(sessionId?: string): Promise<unknown>
      output(sessionId: string | undefined, id: string): Promise<unknown>
      kill(sessionId: string | undefined, id: string): Promise<unknown>
    }
  }
}

/** Package name our loader row is mounted from (ns discovery key). */
const REMOTE_PACKAGE_NAME = 'dsh-remote-vs'

/**
 * The working directory of one LIVE session, or undefined.
 *
 * Soft reads only: a composition without `agents`/`workingDirectory` answers
 * undefined instead of throwing, and the callers treat that as "unknown".
 *
 * A session with no live agent — a FINISHED subagent the user just opened,
 * whose agent was disposed at settlement — falls back to its attached
 * session header's cwd. That is the session's ORIGINAL directory: for a
 * remote binding session it is the alias dir (the plugin's own invariant),
 * which is exactly the binding evidence the callers need. A session that is
 * not attached at all has no Session object yet and still answers undefined;
 * the client retries once it attaches.
 */
function liveSessionCwd(ctx: Context, sessionId: string): string | undefined {
  try {
    const agents = ctx.get('agents') as { get?: (id: string) => unknown } | undefined
    const workingDirectory = ctx.get('workingDirectory') as
      | { get?: (session: unknown) => unknown }
      | undefined
    const agent = agents?.get?.(sessionId) as { session?: unknown } | undefined
    if (agent?.session !== undefined && typeof workingDirectory?.get === 'function') {
      const value = workingDirectory.get(agent.session)
      if (typeof value === 'string' && value !== '') return value
    }
  } catch {
    // Soft read.
  }
  try {
    const sessions = ctx.get('sessions') as { get?: (id: string) => unknown } | undefined
    const header = (sessions?.get?.(sessionId) as { header?: { cwd?: unknown } } | undefined)?.header
    if (typeof header?.cwd === 'string' && header.cwd !== '') return header.cwd
  } catch {
    // Soft read.
  }
  return undefined
}

/**
 * This plugin's own loader entry id (the settings-form namespace).
 *
 * Settings are addressed by profile entry id, which is a mount choice, not
 * a package property — an aggregate bundle may mount this package under any
 * id. So the row is identified by package name plus fiber identity, with an
 * enabled same-name row as fallback (the dsh-better-sidebar pattern). All
 * reads are soft: unknown compositions answer undefined instead of throwing.
 */
function ownSettingsNs(ctx: Context): string | undefined {
  let fallback: string | undefined
  try {
    const loader = ctx.get('loader') as
      | { entries?: () => Iterable<{ options: { id?: unknown; name?: unknown }; fiber?: unknown; disabled?: unknown }> }
      | undefined
    if (typeof loader?.entries !== 'function') return undefined
    const self = (ctx as unknown as { fiber?: unknown }).fiber
    for (const entry of loader.entries()) {
      const id = entry.options.id
      if (entry.options.name !== REMOTE_PACKAGE_NAME || typeof id !== 'string' || id === '') continue
      if (self !== undefined && entry.fiber === self) return id
      if (entry.disabled !== true && fallback === undefined) fallback = id
    }
  } catch {
    return undefined
  }
  return fallback
}

export function makeRoutes(deps: RemoteRoutesDeps): {
  routes: WebRoute[]
  upgrade: WebUpgradeRoute
  terminalSessions: TerminalSessionRegistry
  /** Close the terminal upgrade server (plugin unload); idempotent. */
  close: () => void
} {
  const { store, pool, worlds, ctx } = deps
  /** Timeouts for this request (a volatile config edit must apply live). */
  const timeouts = (): RemoteTimeouts => deps.timeouts?.() ?? DEFAULT_TIMEOUTS
  // S-13: the Host's effective `readTimeoutMs` is the SFTP read budget. Read
  // per call (a getter, not a snapshot) so a volatile settings edit applies to
  // the next read; old call sites that pass no budget keep the 60 s default.
  const files = new RemoteFiles(pool, { readTimeoutMs: () => timeouts().readMs })
  const terminalSessions = new TerminalSessionRegistry(pool)
  /**
   * Session-domain workbench services (the「Agent 看板」/「事件检查」/「后台任务」
   * page), taken from the caller rather than constructed here.
   *
   * That split is load-bearing for `FleetService`: it subscribes to
   * `session/event` and keeps incremental folds, so a SECOND instance would
   * double the event handling and split the cache. `index.ts` therefore owns
   * exactly one of each (behind a fiber effect that disposes them) and passes
   * them in. A route-only probe passes nothing and the page answers 503.
   */
  const workbenchFleet = deps.workbench?.fleet
  const workbenchJobs = deps.workbench?.jobs
  /**
   * Answer one workbench method.
   *
   * Split out of the route handler so the dispatch table reads as a table and
   * the HTTP concerns (fence, method, body) stay in one place above it.
   */
  const dispatchWorkbench = async (
    method: string,
    sessionId: string | undefined,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    switch (method as WorkbenchMethod) {
      case 'workbench.fleet': {
        if (workbenchFleet === undefined) throw new WorkbenchUnavailable('the workbench is not mounted')
        return await workbenchFleet.fleet(sessionId)
      }
      case 'workbench.message': {
        if (workbenchFleet === undefined) throw new WorkbenchUnavailable('the workbench is not mounted')
        const key = requireWorkbenchString(params, 'key')
        const found = await workbenchFleet.message(sessionId, key)
        // A key that no longer names a row (a rotated log window, a family that
        // changed) is a normal miss: the client keeps the excerpt it already has.
        if (found === undefined) throw new WorkbenchNotFound('that message is no longer readable')
        return found
      }
      case 'workbench.jobs': {
        if (workbenchJobs === undefined) throw new WorkbenchUnavailable('the job list is not mounted')
        return await workbenchJobs.list(sessionId)
      }
      case 'workbench.jobsOutput': {
        if (workbenchJobs === undefined) throw new WorkbenchUnavailable('the job list is not mounted')
        return await workbenchJobs.output(sessionId, requireWorkbenchString(params, 'id'))
      }
      case 'workbench.jobsKill': {
        if (workbenchJobs === undefined) throw new WorkbenchUnavailable('the job list is not mounted')
        const outcome = await workbenchJobs.kill(sessionId, requireWorkbenchString(params, 'id'))
        return { ok: true, outcome }
      }
      default:
        // MUST be the WORKBENCH error class. This dispatch's catch maps only
        // `Workbench*` onto 4xx/503 and treats everything else as a host
        // failure, so throwing the host-side `BadRequestError` here answered 502
        // — reporting an old client bundle (the most likely cause of an unknown
        // method) as "the host is broken".
        throw new WorkbenchBadRequest(`unknown workbench method: ${method}`)
    }
  }
  // Cache/counters only (no timers, no listeners): a route rebuild losing it
  // costs one extra sample, so it is safe to construct here instead of owning a
  // fiber-scoped effect like the forward manager.
  const monitor = new HostMonitor(pool)
  /**
   * Last process snapshot per alias. The kill route validates against this
   * table, so a browser cannot construct a `kill` for an arbitrary PID; a stale
   * entry is refreshed before validation rather than trusted indefinitely.
   */
  const processSnapshots = new Map<string, { at: number; result: RemoteProcessesResult }>()
  /** One probe per alias at a time; a second reader joins the in-flight one. */
  const processInflight = new Map<string, Promise<RemoteProcessesResult>>()
  /**
   * Bumped by `forgetProcesses`. A probe that started before a host edit/delete
   * must not write its answer into the snapshot afterwards — the table belongs
   * to the old host, and for the next seconds a GET would serve it as current
   * (audit S-21; the same guard `HostMonitor` carries for its samples).
   */
  const processGenerations = new Map<string, number>()
  const forgetProcesses = (alias: string): void => {
    processSnapshots.delete(alias)
    processInflight.delete(alias)
    processGenerations.set(alias, (processGenerations.get(alias) ?? 0) + 1)
  }
  const readProcesses = async (alias: string, maxAgeMs: number): Promise<RemoteProcessesResult> => {
    const cached = processSnapshots.get(alias)
    if (maxAgeMs > 0 && cached !== undefined && Date.now() - cached.at < maxAgeMs) return cached.result
    const joined = processInflight.get(alias)
    if (joined !== undefined) return joined
    const task = (async (): Promise<RemoteProcessesResult> => {
      const generation = processGenerations.get(alias) ?? 0
      const result = await pool.exec(alias, processesCommand(), { timeoutMs: PROCESSES_TIMEOUT_MS })
      let parsed: RemoteProcessesResult
      if (result.error !== undefined) {
        parsed = { tool: 'unknown', processes: [], truncated: false, error: result.error }
      } else if (result.timedOut) {
        parsed = { tool: 'unknown', processes: [], truncated: false, error: `the process probe did not finish within ${PROCESSES_TIMEOUT_MS / 1000}s` }
      } else if (result.exitCode === null) {
        parsed = { tool: 'unknown', processes: [], truncated: false, error: 'the process probe ended without an exit status' }
      } else {
        parsed = parseProcesses(result.stdout, result.exitCode)
      }
      // A host mutation during the probe invalidates its cache slot (and an
      // `unknown` answer must not delete a NEWER snapshot either). The caller
      // still receives the answer it asked for; the next request re-probes.
      if ((processGenerations.get(alias) ?? 0) === generation) {
        if (parsed.tool === 'gnu' || parsed.tool === 'bsd') {
          processSnapshots.set(alias, { at: Date.now(), result: parsed })
        } else {
          processSnapshots.delete(alias)
        }
      }
      return parsed
    })()
    processInflight.set(alias, task)
    void task.then(
      () => { if (processInflight.get(alias) === task) processInflight.delete(alias) },
      () => { if (processInflight.get(alias) === task) processInflight.delete(alias) },
    )
    return task
  }
  const forwards = deps.forwards
  const viewSettings = deps.viewSettings ?? new RemoteViewSettingsStore()

  /**
   * One noServer WebSocket server for terminal upgrades (RFC 6455).
   *
   * `maxPayload` is the authoritative frame bound: without it ws buffers up to
   * its 100 MiB default before the handler ever sees the message, in the
   * process that also runs the agent. Terminal frames are small JSON control
   * messages.
   *
   * It belongs to the route set, not to the module: as a module-level singleton
   * a plugin unload (and every later reload with a fresh module instance) left
   * the old server object alive forever. It must NOT close per route rebuild —
   * live PTYs survive a settings edit, and ws answers an upgrade on a closed
   * server with 503 — so teardown is bound to the fiber (the unload boundary);
   * a later load builds a fresh instance.
   */
  const terminalWss = new WebSocketServer({ noServer: true, maxPayload: TERMINAL_MAX_FRAME_BYTES })
  /** Idempotent teardown of the terminal upgrade server (plugin unload). */
  const close = (): void => {
    try {
      terminalWss.close()
    } catch {
      // Already closed.
    }
  }
  // Route-only probes build `makeRoutes` with a bare ctx (no fiber): they own
  // no server lifetime and their process ends with the probe.
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => close, 'dsh-remote-vs: terminal websocket server')
  }

  /**
   * A corrupt store is a service-side failure with a path the user can repair.
   *
   * `store.list()`/`listWorkspaces()` re-read the JSON file, and a bad file
   * threw straight out of the route: the host webserver answered a bare 400
   * with no body, so the GUI could only report "request failed" and the path
   * that needs fixing never reached the person who could fix it.
   */
  const writeStoreError = (res: ServerResponse, error: unknown): void => {
    writeJson(res, 503, {
      code: 'store-corrupt',
      error: error instanceof Error ? error.message : String(error),
      path: store.filePath,
    })
  }

  /** Did the store's own JSON parse/validate fail? (`store.filePath` names it.) */
  const isStoreError = (error: unknown): boolean =>
    error instanceof Error && error.message.includes(store.filePath)

  /** Outstanding multi-selection download links (bounded; see SELECTION_TICKET_*). */
  const selectionTickets = new Map<string, SelectionTicket>()

  /** Validate one multi-selection POST body; answers 4xx itself and returns undefined. */
  const readSelectionBody = async (req: IncomingMessage, res: ServerResponse): Promise<{ alias: string; paths: string[] } | undefined> => {
    const read = await readBodyOrError<{ alias?: unknown; paths?: unknown }>(req, res, { objectOnly: true, maxBytes: DOWNLOAD_MANY_BODY_LIMIT })
    if (!read.ok) return undefined
    const body = read.body
    if (body === null || typeof body.alias !== 'string' || body.alias === '' || !Array.isArray(body.paths) || body.paths.length === 0) {
      writeJson(res, 400, { error: 'alias and at least one path are required' })
      return undefined
    }
    if (!body.paths.every(path => typeof path === 'string' && path !== '')) {
      writeJson(res, 400, { error: 'each path must be a non-empty string' })
      return undefined
    }
    const paths = body.paths as string[]
    if (paths.length > MAX_SELECTION_DOWNLOAD) {
      writeJson(res, 400, { error: `too many entries: ${paths.length} (max ${MAX_SELECTION_DOWNLOAD})` })
      return undefined
    }
    for (const path of paths) {
      if (!path.startsWith('/')) {
        writeJson(res, 400, { error: `path must be absolute: ${path}` })
        return undefined
      }
      // Memory cap for stored tickets (F4): Linux PATH_MAX is 4096 BYTES incl.
      // the NUL, and UTF-16 units never outnumber UTF-8 bytes for a valid
      // Unicode string, so a real Linux path is at most 4095 units. The check
      // is in UTF-16 units and is a deliberate upper bound: a non-Linux SFTP
      // server allowing longer paths would need a larger cap (NIT-1).
      if (path.length > 4096) {
        writeJson(res, 400, { error: `path too long: ${path.length} UTF-16 units (max 4096)` })
        return undefined
      }
    }
    return { alias: body.alias, paths }
  }

  /** Stat every selected entry before archiving; reports the Host error itself. */
  const statSelection = async (alias: string, paths: readonly string[], res: ServerResponse): Promise<boolean> => {
    try {
      for (const path of paths) await files.stat(alias, path)
      return true
    } catch (error) {
      writeRouteError(res, error)
      return false
    }
  }

  /**
   * Stream one remote `tar -czf -` command into a `.tar.gz` download response.
   *
   * Shared by the directory and multi-selection routes (they differ only in the
   * command and the attachment name). The archive is produced remotely; the
   * response has no length, backpressure pauses the channel, and a non-zero tar
   * exit destroys the response with the stderr tail.
   */
  const streamArchive = async (alias: string, command: string, res: ServerResponse, downloadName: string): Promise<void> => {
    let channel: Awaited<ReturnType<typeof pool.execChannel>>
    try {
      channel = await pool.execChannel(alias, archiveCommandWithDeadline(command))
    } catch (error) {
      writeRouteError(res, error)
      return
    }
    res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-disposition': attachmentHeader(downloadName),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    // Send the headers now so the browser's save/stream starts immediately instead
    // of waiting for the remote tar to produce its first byte (A16-2).
    res.flushHeaders()
    let closed = false
    /** `undefined` until the remote process reports one. */
    let exitCode: number | null | undefined
    let stderr = ''
    /** Finish once: end on success, destroy on failure, close the remote channel either way. */
    const stop = (error?: Error): void => {
      if (closed) return
      closed = true
      try {
        channel.close()
      } catch {
        // Channel already gone.
      }
      if (error === undefined) {
        try {
          res.end()
        } catch {
          // Already gone.
        }
        return
      }
      res.destroy(error)
    }
    channel.stdout.on('data', (chunk: Buffer) => {
      if (closed) return
      try {
        // Backpressure reaches the remote tar via the channel window.
        if (!res.write(chunk)) channel.stdout.pause()
      } catch (error) {
        stop(error instanceof Error ? error : new Error(String(error)))
      }
    })
    res.on('drain', () => {
      if (!closed) {
        try {
          channel.stdout.resume()
        } catch {
          // Already closed.
        }
      }
    })
    channel.stderr.on('data', (chunk: Buffer) => {
      // Keep a bounded tail: it explains a non-zero tar exit to the client.
      if (stderr.length < 16_384) stderr += chunk.toString('utf8')
    })
    channel.on('error', (error: Error) => stop(error))
    ;(channel as unknown as { on(event: 'exit', listener: (code: number | null, signal?: string) => void): void })
      .on('exit', (code) => {
        exitCode = code
      })
    channel.on('close', () => {
      if (closed) return
      if (exitCode !== 0) {
        stop(archiveFailureMessage(exitCode, stderr))
        return
      }
      stop()
    })
    res.on('close', () => stop())
  }

  /**
   * Apply parsed import payloads; per-entry errors become skips.
   *
   * Two rounds, jump rows LAST, because a `jump` decision names ANOTHER host and
   * `store.create` refuses a `viaAlias` that is not stored yet. Payload order is
   * the order of the source file, which is not a dependency order: a config that
   * writes `Host target` (`ProxyJump bastion`) before `Host bastion` used to
   * import the bastion and silently drop the host that needs it, reported only as
   * `proxy.jump.viaAlias: unknown host alias bastion`. One hop is the supported
   * shape (a jump host is never itself a jump host), so two rounds always
   * suffice; whatever is still unknown in round two is a host this import did
   * not create (it was skipped for its own reason, which the report already
   * carries), and stays a skip with the store's own wording.
   */
  const applyImport = (parsed: ParsedImport): ImportReport => {
    const imported: string[] = []
    const skipped = [...parsed.skipped]
    const create = (payload: HostPayload): void => {
      if (store.get(payload.alias) !== undefined) {
        skipped.push({ alias: payload.alias, reason: 'alias already exists' })
        return
      }
      try {
        store.create(payload)
        imported.push(payload.alias)
      } catch (error) {
        skipped.push({ alias: payload.alias, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    for (const payload of parsed.payloads.filter(entry => entry.proxy?.mode !== 'jump')) create(payload)
    for (const payload of parsed.payloads.filter(entry => entry.proxy?.mode === 'jump')) create(payload)
    return { imported, skipped }
  }

  const routes: WebRoute[] = [
    // ------------------------------------------------------------ hosts
    {
      kind: 'exact',
      path: REMOTE_API.hosts,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const method = req.method ?? 'GET'
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (method === 'GET') {
          try {
            writeJson(res, 200, {
              hosts: store.list().map((h) => {
                const summary = store.summarize(h)
                // S-01: the row needs the refused key's was/now to show it and to
                // offer an explicit trust; the store summary itself stays pure.
                const issue = typeof pool.hostKeyIssue === 'function' ? pool.hostKeyIssue(h.alias) : undefined
                return issue === undefined ? summary : { ...summary, hostKeyIssue: issue }
              }),
            })
          } catch (error) {
            writeStoreError(res, error)
          }
          return
        }
        if (method === 'POST') {
          const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true })
          if (!read.ok) return
          const body = read.body
          if (body === null) {
            writeJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          try {
            const entry = store.create(body as unknown as HostPayload)
            writeJson(res, 201, { host: store.summarize(entry) })
          } catch (error) {
            // A corrupt store is the service's fault (503 + path), not the
            // caller's (400): same mapping as GET /hosts (D3-09).
            if (isStoreError(error)) writeStoreError(res, error)
            else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (method !== 'PATCH' && method !== 'DELETE') {
          writeJson(res, 405, { error: `method not allowed: ${method}` })
          return
        }
        const alias = queryParam(url, 'alias')
        if (alias === undefined || alias === '') {
          writeJson(res, 400, { error: 'alias query parameter is required' })
          return
        }
        if (method === 'DELETE') {
          // A deleted host has no panel row left to stop its forwards from, so
          // their listeners would keep the local ports bound until the Host
          // restarts. Close them BEFORE the connection they ride on goes away.
          forwards?.stopAlias(alias)
        pool.forget(alias)
        monitor.forget(alias)
        forgetProcesses(alias)
        void worlds.dropHost(alias).catch(() => undefined)
        // Wrapped (D3-09): a corrupt store must answer the same JSON
        // 503 + path as every other store route, never throw out of the
        // handler into the host webserver's bare 400.
        let removed: boolean
        try {
          removed = store.remove(alias)
        } catch (error) {
          if (isStoreError(error)) writeStoreError(res, error)
          else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
          return
        }
        if (!removed) {
          writeJson(res, 404, { error: `unknown host alias: ${alias}` })
          return
        }
        // Awaited: the cascade removed this host's bindings, so the sync pass
        // prunes their native Workspace registrations before we report success
        // (the sidebar row is gone when the client refreshes its list).
        await worlds.syncWorkspaces().catch(() => undefined)
        writeJson(res, 200, { ok: true })
        return
      }
        const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null) {
          writeJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        try {
          const entry = store.update(alias, body as Partial<HostPayload>)
          // Drop AFTER the update lands, never before. The other order leaves a
          // window where a concurrent dial (the status poll, a background op)
          // opens a connection with the OLD egress — the jump route it was
          // configured for a moment ago — and `forget` has already run past it,
          // so nothing ever closes it: the old route keeps serving until idle
          // eviction. Observed in the field as a direct TCP to the target while
          // the host was configured to reach it through a jump host. Dropping
          // last means the new configuration is in force before anything is
          // torn down, and the dials that raced this request go with the rest.
          pool.forget(alias)
          monitor.forget(alias)
          forgetProcesses(alias)
          void worlds.dropHost(alias).catch(() => undefined)
          writeJson(res, 200, { host: store.summarize(entry) })
        } catch (error) {
          // A corrupt store is a 503 with its path (D3-09); the host did NOT
          // change either way, so its connections must stay.
          if (isStoreError(error)) writeStoreError(res, error)
          else {
            // The update itself was refused (400/404), so the stored host did NOT
            // change: its connections still match the configuration and must stay.
            const status = (error instanceof Error ? error.message : '').startsWith('unknown host alias') ? 404 : 400
            writeJson(res, status, { error: error instanceof Error ? error.message : String(error) })
          }
        }
      },
    },
    // -------------------------------------------------------- host key trust
    // Explicit trust for a CHANGED host key (audit S-01). The verifier refuses a
    // changed key and records was/now plus the destination it was observed
    // against. Only this loopback-only, user-confirmed request may trust it, and
    // only while the stored pin is still `was` and the destination is unchanged
    // (an expired refusal must not clear a pin that was fixed/rotated since).
    // Accept PINS `now` directly instead of clearing the pin: the old key or any
    // third key that dials first is still refused, with no first-use window.
    // Corrupt/unreadable pins are fail-closed states (S-03): they cannot be
    // "accepted", only fixed in the store or removed with the host.
    {
      kind: 'exact',
      path: REMOTE_API.hostKey,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null) {
          writeJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        const alias = body.alias
        if (typeof alias !== 'string' || alias === '') {
          writeJson(res, 400, { error: 'alias is required' })
          return
        }
        if (body.accept !== true) {
          writeJson(res, 400, { error: 'accept: true is required to trust a changed host key' })
          return
        }
        const fingerprint = body.fingerprint
        if (typeof fingerprint !== 'string' || fingerprint === '') {
          writeJson(res, 400, { error: 'fingerprint is required' })
          return
        }
        try {
          const issue = typeof pool.hostKeyIssue === 'function' ? pool.hostKeyIssue(alias) : undefined
          // Unknown alias is always a 404. A whole-store read failure lands in the
          // catch below, where an unreadable issue still answers the actionable 409.
          if (store.get(alias) === undefined) {
            writeJson(res, 404, { error: `unknown host alias: ${alias}` })
            return
          }
          if (issue === undefined) {
            writeJson(res, 409, { code: 'no-host-key-issue', error: 'no host key issue is pending for this host' })
            return
          }
          if (issue.kind !== 'changed') {
            // S-03 fail-closed: a corrupt/unreadable pin has no "new key" to
            // trust; accepting it would silently reopen first-use.
            writeJson(res, 409, {
              code: `host-key-${issue.kind}`,
              error: `the pinned host key is ${issue.kind}; repair the stored fingerprint instead of trusting a key`,
            })
            return
          }
          if (fingerprint !== issue.now) {
            writeJson(res, 400, {
              code: 'host-key-fingerprint-mismatch',
              error: 'fingerprint does not match the changed key that was refused',
            })
            return
          }
          // A refusal is only valid while the state it judged is still current.
          // Re-read the pin: a sibling/desktop process may have repaired or
          // rotated it since (or a corrupt marker replaced it). Clearing that pin
          // would reopen first-use; report the stale issue instead.
          const pinned = store.hostFingerprint(alias)
          if (pinned !== issue.was) {
            writeJson(res, 409, {
              code: 'host-key-issue-stale',
              error: 'the pinned host key changed since this refusal was recorded; refresh the host list and retry',
            })
            return
          }
          // Same for the destination: a host edit to a new host/port (even if a
          // sibling re-pinned it to the same `was` value) makes this issue stale.
          const currentHost = store.get(alias)
          if (currentHost === undefined
            || currentHost.host !== issue.endpoint.host
            || currentHost.port !== issue.endpoint.port) {
            writeJson(res, 409, {
              code: 'host-key-issue-stale',
              error: 'the host destination changed since this refusal was recorded; refresh the host list and retry',
            })
            return
          }
          // Pin exactly the fingerprint the user verified, THEN drop the pool's
          // in-memory verdict/issue. A dial that arrives next (old key A, a third
          // key C, or the accepted B) is judged against this pin, so only B wins;
          // a restart sees the same pin.
          store.setHostFingerprint(alias, issue.now)
          pool.forget(alias)
          writeJson(res, 200, { ok: true })
        } catch (error) {
          // S-03 fail-closed: an unreadable store may not even answer `store.get`,
          // but the verifier already recorded that fact. Prefer the actionable 409
          // (repair the store) over a generic store error; nothing is written.
          const issue = typeof pool.hostKeyIssue === 'function' ? pool.hostKeyIssue(alias) : undefined
          if (issue !== undefined && issue.kind === 'unreadable') {
            writeJson(res, 409, {
              code: 'host-key-unreadable',
              error: 'the pinned host key cannot be read; repair the stored fingerprint instead of trusting a key',
            })
            return
          }
          if (isStoreError(error)) writeStoreError(res, error)
          else writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    // ----------------------------------------------------------- status
    // Connection health for the browser's status chip. Read-only and dial-free:
    // it reports what the pool already knows, so polling it never opens a
    // connection or wakes a sleeping host.
    {
      kind: 'exact',
      path: REMOTE_API.status,
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        writeJson(res, 200, { connections: pool.status() })
      },
    },
    // ------------------------------------------------------ pool shape
    // The live pool per host: the five connection lanes, their open channels and
    // every channel budget. Same contract as `status` (read-only, dial-free) —
    // it answers "why is this slow" with numbers instead of a hunch, which is
    // what the monitor page needs.
    {
      kind: 'exact',
      path: REMOTE_API.connections,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        try {
          const hosts = pool.stats()
          // The helper owns the fifth lane but dials outside the pool, so its
          // record is merged in here. A host without one keeps the key absent —
          // "cannot say" must not read as "closed". `helperLane` never dials
          // (see its docstring), so a monitor poll cannot bring a helper up.
          await Promise.all(hosts.map(async host => {
            // One host whose record misbehaves must not cost the whole page its
            // data: the diagnostic value of the other hosts is the point.
            const lane = await worlds.helperLane(host.alias).catch(() => undefined)
            if (lane !== undefined) host.connections.helper = lane
          }))
          writeJson(res, 200, { hosts })
        } catch (error) {
          writeRouteError(res, error)
        }
      },
    },
    // ------------------------------------------------------------- test
    {
      kind: 'exact',
      path: REMOTE_API.test,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const read = await readBodyOrError<{ alias?: unknown }>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null || typeof body.alias !== 'string') {
          writeJson(res, 400, { error: 'alias is required' })
          return
        }
        writeJson(res, 200, await pool.test(body.alias))
      },
    },
    // ----------------------------------------------------------- keygen
    {
      kind: 'exact',
      path: REMOTE_API.keygen,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const read = await readBodyOrError<{ alias?: unknown }>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null || typeof body.alias !== 'string') {
          writeJson(res, 400, { error: 'alias is required' })
          return
        }
        try {
          const result = await bootstrap(pool, store, body.alias)
          writeJson(res, 200, result)
        } catch (error) {
          // A corrupt store is a 503 with its path (D3-09), not a keygen failure.
          if (isStoreError(error)) writeStoreError(res, error)
          else {
            const message = error instanceof Error ? error.message : String(error)
            // An unknown alias is the caller's mistake; everything else failed while
            // generating the keypair or pushing it to the host.
            writeJson(res, message.startsWith('unknown host alias') ? 404 : 502, { error: message })
          }
        }
      },
    },
    // -------------------------------------------------------------- exec
    {
      kind: 'exact',
      path: REMOTE_API.exec,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const read = await readBodyOrError<{
          alias?: unknown
          command?: unknown
          timeoutMs?: unknown
          network?: unknown
          lane?: unknown
        }>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null || typeof body.alias !== 'string' || typeof body.command !== 'string' || body.command === '') {
          writeJson(res, 400, { error: 'alias and a non-empty command are required' })
          return
        }
        const timeoutMs = clampExecTimeout(body.timeoutMs)
        // `lane` (network verbs / git commands) with the older `network: true`
        // flag still honoured — see `execLaneOf`.
        const lane = execLaneOf(body)
        /** The client closed the request: its response is never read. */
        let clientGone = false
        /** The client asked to stop: kill the remote even if the read is still opening. */
        let cancelRequested = false
        /** The cancel handle was invoked (only once). */
        let cancelSent = false
        let cancel: (() => void) | undefined
        /**
         * Stop the remote process group exactly once.
         *
         * Same latch as the streaming route: the disconnect may land while
         * `pool.exec` is still acquiring the channel (slot queue, setsid probe,
         * connect), where no handle exists yet — the request is remembered and
         * fired the moment `onCancel` supplies one. Without this the command kept
         * running to its timeout after a page refresh, holding a channel slot and
         * remote CPU for nobody.
         */
        const abortRemote = (): void => {
          cancelRequested = true
          if (cancel === undefined || cancelSent) return
          cancelSent = true
          cancel()
        }
        res.on('close', () => {
          // Also fires after a normal response; the run is settled by then and the
          // cancel is a no-op.
          clientGone = true
          abortRemote()
        })
        try {
          const result = await pool.exec(body.alias, body.command, {
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
            ...lane,
            onCancel: (handle) => {
              cancel = handle
              if (cancelRequested && !cancelSent) {
                cancelSent = true
                handle()
              }
            },
          })
          // Writing onto a closed socket is pointless (and the caller is gone).
          if (!clientGone) writeJson(res, 200, result)
        } catch (error) {
          // The caller may have disconnected while the command was being set up:
          // do not write a 502 onto a closed socket either.
          if (!clientGone) writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    // ----------------------------------------------------- exec (streaming)
    {
      kind: 'exact',
      path: REMOTE_API.execStream,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const read = await readBodyOrError<{
          alias?: unknown
          command?: unknown
          timeoutMs?: unknown
          network?: unknown
          lane?: unknown
        }>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null || typeof body.alias !== 'string' || typeof body.command !== 'string' || body.command === '') {
          writeJson(res, 400, { error: 'alias and a non-empty command are required' })
          return
        }
        const timeoutMs = clampExecTimeout(body.timeoutMs)
        // Same resolution as the unary route: `lane` first, `network: true` for
        // older clients (`execLaneOf`), nothing means the exec budget.
        const lane = execLaneOf(body)
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          // A reverse proxy must not buffer an event stream into uselessness.
          'X-Accel-Buffering': 'no',
        })
        // Headers must leave NOW: the client `fetch()` only resolves once they
        // arrive, and a silent command (a push waiting on the far end) would
        // otherwise keep the request unresolved until the first event or the
        // 15 s heartbeat (A16-2).
        res.flushHeaders()
        /** No more events to the client (finished, or the socket broke). */
        let outputClosed = false
        /** `res.end` already called. */
        let ended = false
        /** The client asked to stop: kill the remote even if the read is still opening. */
        let cancelRequested = false
        /** The cancel handle was invoked (only once). */
        let cancelSent = false
        let cancel: (() => void) | undefined
        /** Server-side forward cap: the client shows a scrolling tail anyway. */
        let sent = 0
        const FORWARD_CAP = 4 * 1024 * 1024
        /**
         * Set once output was dropped past the cap (D3-08): the exit frame
         * carries truncated:true and one truncated frame announces it live,
         * so the client's tail is honestly labelled as the FIRST
         * FORWARD_CAP bytes rather than passed off as the real tail. The
         * extra wire fields ride outside the ExecStreamEvent union
         * (protocol.ts is outside this change's write scope); older clients
         * ignore unknown frame types and fields.
         */
        let truncated = false
        let truncationNoted = false
        const noteTruncated = (): void => {
          truncated = true
          if (truncationNoted) return
          truncationNoted = true
          send({ t: 'truncated', truncated: true } as unknown as ExecStreamEvent)
        }
        /**
         * Stop the remote process group exactly once.
         *
         * The disconnect may happen while `pool.exec` is still acquiring the
         * channel (slot queue, setsid probe, connect) — the handle does not exist
         * yet then, so the request is latched and fired the moment `onCancel`
         * arrives; otherwise a push would finish unseen and uncancellable.
         */
        const abortRemote = (): void => {
          cancelRequested = true
          if (cancel === undefined || cancelSent) return
          cancelSent = true
          cancel()
        }
        const send = (event: ExecStreamEvent): void => {
          if (outputClosed) return
          try {
            res.write(`data: ${JSON.stringify(event)}\n\n`)
          } catch {
            // A broken socket means the client is gone: stop the remote git too.
            outputClosed = true
            abortRemote()
          }
        }
        const heartbeat = setInterval(() => {
          if (outputClosed) return
          try {
            // SSE comment: keeps an idle connection alive without inventing data.
            res.write(': ping\n\n')
          } catch {
            outputClosed = true
            abortRemote()
          }
        }, 15_000)
        heartbeat.unref?.()
        const stop = (): void => {
          if (ended) return
          ended = true
          outputClosed = true
          clearInterval(heartbeat)
          try {
            res.end()
          } catch {
            // Already gone.
          }
        }
        res.on('close', () => {
          // Client aborted (tab closed / cancel button / broken socket): stop the
          // remote git, not just our socket. Fires after a normal end too, where
          // it is a no-op because the run already settled.
          abortRemote()
          stop()
        })
        try {
          const result = await pool.exec(body.alias, body.command, {
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
            ...lane,
            onData: (stream, text) => {
              if (outputClosed) return
              if (sent >= FORWARD_CAP) {
                noteTruncated()
                return
              }
              sent += Buffer.byteLength(text, 'utf8')
              send({ t: stream, d: text })
              // The chunk that crosses the cap is forwarded whole (existing
              // behaviour); everything after it is dropped and now MARKED.
              if (sent > FORWARD_CAP) noteTruncated()
            },
            onCancel: (handle) => {
              cancel = handle
              if (cancelRequested && !cancelSent) {
                cancelSent = true
                handle()
              }
            },
          })
          if (outputClosed) return
          send({
            t: 'exit',
            success: result.success,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            durationMs: result.durationMs,
            ...(truncated ? { truncated: true } : {}),
            ...(result.error === undefined ? {} : { error: result.error }),
          } as ExecStreamEvent)
        } catch (error) {
          send({
            t: 'exit',
            success: false,
            exitCode: null,
            timedOut: false,
            durationMs: 0,
            error: error instanceof Error ? error.message : String(error),
          })
        } finally {
          stop()
        }
      },
    },
    // ------------------------------------------------------------- files
    {
      kind: 'exact',
      path: REMOTE_API.files,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        if (bodyTooLarge(req, FILES_BODY_LIMIT)) {
          writePayloadTooLarge(req, res, FILES_BODY_LIMIT)
          return
        }
        const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true, maxBytes: FILES_BODY_LIMIT })
        if (!read.ok) return
        const body = read.body
        if (body === null || typeof body.op !== 'string' || typeof body.alias !== 'string') {
          writeJson(res, 400, { error: 'op and alias are required' })
          return
        }
        const alias = body.alias as string
        try {
          switch (body.op) {
            case 'list': {
              if (typeof body.path !== 'string') throw new BadRequestError('path is required')
              writeJson(res, 200, { entries: await files.list(alias, body.path) })
              return
            }
            case 'stat': {
              if (typeof body.path !== 'string') throw new BadRequestError('path is required')
              writeJson(res, 200, { entry: await files.stat(alias, body.path) })
              return
            }
            case 'read': {
              if (typeof body.path !== 'string') throw new BadRequestError('path is required')
              writeJson(res, 200, await files.read(alias, body.path))
              return
            }
            case 'write': {
              if (typeof body.path !== 'string' || typeof body.content !== 'string') throw new BadRequestError('path and content are required')
              const encoding = body.encoding === 'base64' ? 'base64' : 'utf8'
              /**
               * Optional optimistic lock. `expectMtime` is the version the client
               * loaded; when present the Host refuses a file that changed since.
               * Requests without it (helpers, deploy, the agent's write tool)
               * keep the old unconditional semantics — the guard protects a
               * human's buffer, it must not make programmatic writes fail.
               */
              const expectMtime = body.expectMtime
              const expectSize = body.expectSize
              /**
               * A malformed baseline is a CALLER mistake, not "no baseline".
               *
               * Silently dropping it would turn `{expectMtime: "123"}` (a client
               * bug, a serializer change) into an UNGUARDED write — the exact
               * overwrite the caller was asking to be protected from, reported as
               * a success.
               */
              if (expectMtime !== undefined && (typeof expectMtime !== 'number' || !Number.isFinite(expectMtime))) {
                throw new BadRequestError('expectMtime must be a finite number')
              }
              if (expectSize !== undefined && (typeof expectSize !== 'number' || !Number.isFinite(expectSize))) {
                throw new BadRequestError('expectSize must be a finite number')
              }
              // A size-only baseline is not a lock the write engine can honour
              // (sftp.ts checks the guard under expectMtime): accepting it
              // would silently turn a guarded save into an unguarded write
              // (D3-07). Refuse it as the caller mistake it is.
              if (expectSize !== undefined && expectMtime === undefined) {
                throw new BadRequestError('expectSize requires expectMtime: a size-only guard would be silently dropped')
              }
              const guard = typeof expectMtime === 'number'
                ? { expectMtime, ...(typeof expectSize === 'number' ? { expectSize } : {}) }
                : undefined
              writeJson(res, 200, await files.write(alias, body.path, body.content, encoding, guard))
              return
            }
            case 'mkdir': {
              if (typeof body.path !== 'string') throw new BadRequestError('path is required')
              await files.mkdir(alias, body.path)
              writeJson(res, 200, { ok: true })
              return
            }
            case 'rm': {
              if (typeof body.path !== 'string') throw new BadRequestError('path is required')
              await files.remove(alias, body.path, body.recursive === true)
              writeJson(res, 200, { ok: true })
              return
            }
            case 'rename': {
              if (typeof body.from !== 'string' || typeof body.to !== 'string') throw new BadRequestError('from and to are required')
              await files.rename(alias, body.from, body.to)
              writeJson(res, 200, { ok: true })
              return
            }
            default:
              writeJson(res, 400, { error: `unknown op: ${body.op}` })
          }
        } catch (error) {
          /**
           * A save the remote side refused because the file moved on.
           *
           * 409, not 502: the operation did not fail, it was DECLINED — and the
           * client needs the current version to offer overwrite / reload / see
           * the difference. Collapsing this into the generic remote-error path
           * is how a silent overwrite becomes a red toast nobody can act on.
           */
          if (error instanceof WriteConflictError) {
            writeJson(res, 409, { error: error.message, code: 'conflict', conflict: error.conflict })
            return
          }
          // Caller mistakes are 400; only the remote side deserves 502.
          // Everything else goes through writeRouteError so a DeadlineError
          // keeps `code: 'deadline'` (S-06): hand-writing `{error}` here
          // dropped the marker, and the client then classified the timeout
          // by its message text as a transport failure — one slow read
          // painted the chip red and downgraded the editor to read-only.
          if (error instanceof BadRequestError) {
            writeJson(res, 400, { error: error.message })
            return
          }
          writeRouteError(res, error)
        }
      },
    },
    // ------------------------------------------------------------- upload
    // Streaming binary upload for the explorer's drag & drop and "Upload…"
    // actions. The body IS the file (no base64, no JSON envelope): a dropped
    // file must not hit the 10 MiB JSON cap, pay the 33 % base64 tax, or be
    // buffered whole in Host memory.
    {
      kind: 'exact',
      path: REMOTE_API.upload,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = url.searchParams.get('alias') ?? ''
        const path = url.searchParams.get('path') ?? ''
        const overwrite = url.searchParams.get('overwrite') === '1'
        if (alias === '' || path === '') {
          writeJson(res, 400, { error: 'alias and path query parameters are required' })
          return
        }
        if (!path.startsWith('/')) {
          // The client joins absolute remote paths itself; anything else is a
          // caller bug, and writing it would land relative to the SFTP home.
          writeJson(res, 400, { error: `path must be absolute: ${path}` })
          return
        }
        try {
          if (!overwrite) {
            // The client asks once per batch and then retries with overwrite=1;
            // a 409 carrying `exists` lets it count conflicts without a second
            // round trip per file.
            const exists = await files.stat(alias, path).then(() => true, () => false)
            if (exists) {
              writeJson(res, 409, { error: `${path} already exists`, exists: true })
              return
            }
          }
          const written = await files.upload(alias, path, req, undefined, overwrite)
          writeJson(res, 200, { ok: true, size: written.size })
        } catch (error) {
          writeRouteError(res, error)
        }
      },
    },
    // ----------------------------------------------------------- download
    // Streaming binary download (the upload route's mirror): the response body
    // IS the file, so a multi-GB file never passes through base64 or Host
    // memory. The stat preflight lives in the client (`files` op=stat) so an
    // error keeps a readable JSON body instead of a saved error page.
    {
      kind: 'exact',
      path: REMOTE_API.download,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = url.searchParams.get('alias') ?? ''
        const path = url.searchParams.get('path') ?? ''
        if (alias === '' || path === '') {
          writeJson(res, 400, { error: 'alias and path query parameters are required' })
          return
        }
        if (!path.startsWith('/')) {
          // The client passes an absolute remote path; a relative one would
          // silently resolve against the SFTP home and download some other file.
          writeJson(res, 400, { error: `path must be absolute: ${path}` })
          return
        }
        try {
          await files.download(alias, path, res)
        } catch (error) {
          // The stat/stream start can still fail before any byte goes out, and
          // then the client expects its JSON error; once the body started (or
          // the connection is already gone) the only honest answer is closing
          // the connection.
          if (!res.headersSent && !res.destroyed) writeRouteError(res, error)
          else res.destroy(error instanceof Error ? error : undefined)
        }
      },
    },
    // ---------------------------------------------- download (directory)
    // A directory has no byte stream of its own: the archive is produced ON the
    // remote host (`tar -czf -`) and piped straight into the response, so the
    // Host never builds it in memory or on disk. The size is unknown (chunked),
    // which the client renders as an indeterminate progress bar; the stat
    // preflight keeps a missing path a JSON error instead of a truncated .tar.gz.
    {
      kind: 'exact',
      path: REMOTE_API.downloadDir,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = url.searchParams.get('alias') ?? ''
        const path = url.searchParams.get('path') ?? ''
        if (alias === '' || path === '') {
          writeJson(res, 400, { error: 'alias and path query parameters are required' })
          return
        }
        if (!path.startsWith('/')) {
          writeJson(res, 400, { error: `path must be absolute: ${path}` })
          return
        }
        let command: string
        try {
          const entry = await files.stat(alias, path)
          if (!entry.isDir) {
            writeJson(res, 400, { error: `not a directory: ${path}` })
            return
          }
          command = directoryArchiveCommand(path)
        } catch (error) {
          writeRouteError(res, error)
          return
        }
        await streamArchive(alias, command, res, directoryArchiveName(path))
      },
    },
    // ---------------------------------------- download (multi selection)
    // A selection is archived on the remote host as ONE tar stream. The paths
    // ride in the POST body (`{alias, paths}`, bounded by
    // DOWNLOAD_MANY_BODY_LIMIT): in the GET query they built a request line
    // Node refused with 431 long before this route ran (audit S-13). Every
    // entry is validated before the response starts, so the client shows one
    // save dialog instead of N downloads and a missing entry is a JSON error
    // rather than a truncated archive.
    {
      kind: 'exact',
      path: REMOTE_API.downloadMany,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const selection = await readSelectionBody(req, res)
        if (selection === undefined) return
        const { alias, paths } = selection
        // Validate every entry BEFORE the archive starts: a vanished/renamed
        // entry would otherwise surface as a truncated download.
        if (!(await statSelection(alias, paths, res))) return
        let command: string
        try {
          // Build the normalized command INSIDE the error fence: a path that
          // stats fine can still normalize to the remote root (`/`, `/..`) and
          // must answer the Host's JSON error (502), not reject the handler
          // into the webserver's bare 400 (F2).
          command = selectionArchiveCommand(paths)
        } catch (error) {
          writeRouteError(res, error)
          return
        }
        await streamArchive(alias, command, res, selectionDownloadName(paths.length))
      },
    },
    // ----------------------------------- download (multi selection ticket, N2)
    // POST `{alias, paths}` validates the selection in the bounded JSON body
    // and answers a short-lived GET URL; GET `?ticket=` streams the archive.
    // This gives the anchor-click fallback a GET to hand to the browser (large
    // archives without a save picker) while the paths never enter a URL.
    {
      kind: 'exact',
      path: REMOTE_API.downloadManyTicket,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method === 'GET') {
          const token = new URL(req.url ?? '', 'http://localhost').searchParams.get('ticket') ?? ''
          if (token === '') {
            writeJson(res, 400, { error: 'ticket is required' })
            return
          }
          const now = Date.now()
          for (const [key, entry] of selectionTickets) {
            if (entry.expiresAt <= now || entry.usesLeft <= 0) selectionTickets.delete(key)
          }
          const ticket = selectionTickets.get(token)
          if (ticket === undefined) {
            writeJson(res, 410, { error: 'download link expired; start the selection download again' })
            return
          }
          let command: string
          try {
            command = selectionArchiveCommand(ticket.paths)
          } catch (error) {
            writeRouteError(res, error)
            return
          }
          ticket.usesLeft -= 1
          if (ticket.usesLeft <= 0) selectionTickets.delete(token)
          // Every GET start slides the expiry to a short idle window: enough
          // for a legacy page to anchor with the same ticket after its probe,
          // but completed selections do not hold a slot for the full TTL
          // (F4-R). An already-running stream is unaffected by expiry.
          else ticket.expiresAt = now + SELECTION_TICKET_IDLE_MS
          await streamArchive(ticket.alias, command, res, ticket.name)
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const selection = await readSelectionBody(req, res)
        if (selection === undefined) return
        if (!(await statSelection(selection.alias, selection.paths, res))) return
        try {
          // Validate/normalize before a ticket exists: root-like selections
          // must answer the Host JSON error (F2) and never be ticketed. The
          // command itself is rebuilt from the stored paths on redemption.
          selectionArchiveCommand(selection.paths)
        } catch (error) {
          writeRouteError(res, error)
          return
        }
        const now = Date.now()
        for (const [key, entry] of selectionTickets) {
          if (entry.expiresAt <= now || entry.usesLeft <= 0) selectionTickets.delete(key)
        }
        if (selectionTickets.size >= SELECTION_TICKET_CAP) {
          // F4-R: only an ABANDONED unused ticket (older than the grace) may
          // be displaced. A freshly issued link, a probe, or a fresh handoff
          // ticket waiting for its anchor is never evicted; if every slot is
          // occupied the new request gets 503 instead of silently breaking a
          // download that is already in flight.
          let evicted = false
          for (const [key, entry] of selectionTickets) {
            if (entry.usesLeft === SELECTION_TICKET_MAX_USES && now - entry.createdAt >= SELECTION_TICKET_UNUSED_GRACE_MS) {
              selectionTickets.delete(key)
              evicted = true
              break
            }
          }
          if (!evicted) {
            writeJson(res, 503, { error: 'too many recent selection downloads; retry in a few seconds' })
            return
          }
        }
        const token = randomBytes(24).toString('base64url')
        selectionTickets.set(token, {
          alias: selection.alias,
          paths: selection.paths,
          name: selectionDownloadName(selection.paths.length),
          createdAt: now,
          expiresAt: now + SELECTION_TICKET_TTL_MS,
          usesLeft: SELECTION_TICKET_MAX_USES,
        })
        writeJson(res, 200, {
          ticket: token,
          url: `${REMOTE_API.downloadManyTicket}?ticket=${encodeURIComponent(token)}`,
          expiresInMs: SELECTION_TICKET_TTL_MS,
        })
      },
    },
    // ---------------------------------------------------------- transfer
    {
      kind: 'exact',
      path: REMOTE_API.transfer,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const read = await readBodyOrError<{
          sourceAlias?: unknown
          targetAlias?: unknown
          into?: unknown
          sources?: unknown
          overwrite?: unknown
        }>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null
          || typeof body.sourceAlias !== 'string' || body.sourceAlias === ''
          || typeof body.targetAlias !== 'string' || body.targetAlias === ''
          || typeof body.into !== 'string' || body.into === ''
          || !Array.isArray(body.sources)) {
          writeJson(res, 400, { error: 'sourceAlias, targetAlias, into and sources are required' })
          return
        }
        if (!body.into.startsWith('/')) {
          writeJson(res, 400, { error: `into must be absolute: ${body.into}` })
          return
        }
        // The shape is validated entry by entry: a malformed element would
        // otherwise travel into the planner and be reported as a path error.
        const sources: Array<{ path: string; isDir: boolean }> = []
        for (const raw of body.sources) {
          if (typeof raw !== 'object' || raw === null) {
            writeJson(res, 400, { error: 'each source must be an object with path and isDir' })
            return
          }
          const entry = raw as { path?: unknown; isDir?: unknown }
          if (typeof entry.path !== 'string' || entry.path === '' || typeof entry.isDir !== 'boolean') {
            writeJson(res, 400, { error: 'each source needs a non-empty path and a boolean isDir' })
            return
          }
          sources.push({ path: entry.path, isDir: entry.isDir })
        }
        try {
          // A cross-host copy runs for minutes: the reply is an SSE stream so the
          // panel can show the file, the byte count and the live rate instead of
          // a spinner. The final `done` frame carries the same summary a JSON
          // reply would have, so a client that ignores progress still works.
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            // A reverse proxy must not buffer an event stream into uselessness.
            'X-Accel-Buffering': 'no',
          })
          res.flushHeaders()
          let closed = false
          let ended = false
          /** Set when the client went away: the copy must stop, not run blind. */
          let cancelled = false
          const send = (event: unknown): void => {
            if (closed) return
            try {
              res.write(`data: ${JSON.stringify(event)}\n\n`)
            } catch {
              closed = true
              cancelled = true
            }
          }
          const heartbeat = setInterval(() => {
            if (closed) return
            try {
              res.write(': ping\n\n')
            } catch {
              closed = true
              cancelled = true
            }
          }, 15_000)
          heartbeat.unref?.()
          const stop = (): void => {
            if (ended) return
            ended = true
            closed = true
            clearInterval(heartbeat)
            try {
              res.end()
            } catch {
              // Already gone.
            }
          }
          res.on('close', () => {
            // Tab closed / cancel: stop the copy at the next chunk boundary
            // rather than finishing a transfer nobody is watching.
            cancelled = true
            stop()
          })
          // The rate is measured over a short window so it describes the link
          // NOW; a whole-transfer average starts at the handshake and ends at the
          // tail of the last file, i.e. it is never the current speed.
          const meter = new RateMeter()
          let lastSent = 0
          try {
            const result = await files.transferBetween(
              body.sourceAlias,
              body.targetAlias,
              sources,
              body.into,
              {
                overwrite: body.overwrite === true,
                cancelled: () => cancelled,
                onProgress: (progress) => {
                  // Throttle to ~10/s: a per-chunk frame (256 KiB) would flood
                  // the socket on a fast link without telling the user anything
                  // the next frame does not.
                  const now = Date.now()
                  if (now - lastSent < 100) return
                  lastSent = now
                  send({ t: 'progress', ...progress, rate: meter.record(progress.bytes) })
                },
              },
            )
            send({ t: 'done', ok: result.failed.length === 0, ...result })
          } catch (error) {
            // A cancel is an ANSWER, not a failure: sending `error` made the
            // client raise "HTTP 500" for a copy the user themselves stopped,
            // and it had to sniff `controller.signal.aborted` to tell the two
            // apart — which it cannot do when the socket drops before the ✕.
            if (error instanceof TransferCancelled || cancelled) {
              send({ t: 'cancelled' })
            } else {
              send({
                t: 'error',
                error: error instanceof Error ? error.message : String(error),
              })
            }
          } finally {
            stop()
          }
        } catch (error) {
          writeRouteError(res, error)
        }
      },
    },
    // ----------------------------------------------------------- archive
    {
      kind: 'exact',
      path: REMOTE_API.archive,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const read = await readBodyOrError<{
          op?: unknown
          alias?: unknown
          path?: unknown
          paths?: unknown
          into?: unknown
          confirm?: unknown
        }>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null || typeof body.alias !== 'string' || body.alias === '') {
          writeJson(res, 400, { error: 'alias is required' })
          return
        }
        const archiveAlias = body.alias
        try {
          if (body.op === 'compress') {
            // A single path may be a file or a directory; `paths` is the
            // multi-selection form. Both end in ONE `.tar.gz` next to the
            // selection, named after it (or after the single entry).
            const raw = body.paths !== undefined
              ? body.paths
              : (typeof body.path === 'string' ? [body.path] : undefined)
            if (!Array.isArray(raw) || raw.length === 0 || !raw.every(entry => typeof entry === 'string' && entry !== '')) {
              writeJson(res, 400, { error: 'path (or a non-empty paths array) is required' })
              return
            }
            const sources = raw as string[]
            for (const source of sources) await files.stat(archiveAlias, source)
            // The archive lands beside the FIRST entry, named after it. A
            // multi-selection spanning directories uses that same parent: the
            // members keep their own trees inside the archive, so the file's
            // location is the only sensible place to put it.
            const first = sources[0] as string
            const parent = first.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/'
            const base = sources.length === 1
              ? (first.replace(/\/+$/, '').split('/').slice(-1)[0] || 'archive')
              : 'archive'
            // Never overwrite an existing archive — a silent replace is data
            // loss. The existence probe is a `stat` per candidate rather than a
            // directory listing: `list` is capped (and says nothing when it
            // truncates), so a huge directory could hide the archive and this
            // would hand back a taken name.
            // ONE join for this route: `freeArchiveName` answers with a NAME, and
            // the same expression turns it into the path that is both probed and
            // used, so the probe can never test a different path than the one the
            // command writes.
            const at = (name: string): string => (parent === '/' ? `/${name}` : `${parent}/${name}`)
            const target = await freeArchiveName(parent, base, async (name) => {
              return files.stat(archiveAlias, at(name)).then(
                () => true,
                () => false,
              )
            })
            const command = sources.length === 1
              ? compressCommand(first, target)
              : compressSelectionCommand(sources, target)
            const result = await pool.exec(archiveAlias, command, { timeoutMs: ARCHIVE_TIMEOUT_SECONDS * 1_000 })
            const failure = archiveRunError(result)
            if (failure !== undefined) {
              // A timeout answers 502 + `code: 'deadline'` via writeRouteError
              // (S-06, like every remote deadline); any other tar failure
              // keeps the historical 500 with no deadline marker.
              if (failure instanceof DeadlineError) writeRouteError(res, failure)
              else writeJson(res, 500, { error: failure.message })
              return
            }
            writeJson(res, 200, { ok: true, archive: target })
            return
          }
          if (body.op === 'extract') {
            if (typeof body.path !== 'string' || body.path === '') {
              writeJson(res, 400, { error: 'path is required' })
              return
            }
            const archivePath = body.path
            // Refuse before running anything: a directory named `x.tar.gz` is not
            // an archive, and an unsupported suffix would fail inside tar with a
            // message about gzip rather than about the file.
            if (!isExtractableArchive(archivePath)) {
              writeJson(res, 400, { error: `not a supported archive: ${archivePath}` })
              return
            }
            const entry = await files.stat(archiveAlias, archivePath)
            if (entry.isDir) {
              writeJson(res, 400, { error: `not an archive: ${archivePath} is a directory` })
              return
            }
            /**
             * The destination is ALWAYS derived here.
             *
             * `body.into` used to be accepted from the caller, which made a
             * second, unvalidated entry point for the one value the safety of the
             * whole operation rests on — and no client ever sent it. The client
             * asks `extractTarget` for the derivation instead, so there is exactly
             * one rule in exactly one place (2026-12-02 review, SHOULD).
             */
            const into = extractDirOf(archivePath)
            /**
             * The destination is inspected BEFORE anything runs, on the
             * confirmed request as well: `confirm` never skips this check, it
             * only says the user agreed to write into an existing real
             * directory. A symlink at `into` made `mkdir -p` succeed through
             * the link and `tar -C` chdir into its target, overwriting files
             * there without any confirmation box (2026-12-15 review, MUST).
             */
            const destination = await inspectExtractDestination(files, archiveAlias, into)
            if (destination.kind === 'refused') {
              writeJson(res, destination.status, { error: destination.message })
              return
            }
            // An existing REAL directory is written into only after the user
            // confirmed it. The client asks, then retries with `confirm: true`;
            // a stale client that omits the flag fails closed here instead of
            // silently merging. A missing destination needs no confirmation.
            if (destination.kind === 'directory' && body.confirm !== true) {
              writeJson(res, 409, {
                error: `extraction destination already exists; confirmation required: ${into}`,
                code: EXTRACT_CONFIRM_REQUIRED,
              })
              return
            }
            const command = extractCommand(archivePath, into)
            const result = await pool.exec(archiveAlias, command, { timeoutMs: ARCHIVE_TIMEOUT_SECONDS * 1_000 })
            const failure = archiveRunError(result)
            if (failure !== undefined) {
              // A timeout answers 502 + `code: 'deadline'` via writeRouteError
              // (S-06, like every remote deadline); any other tar failure
              // keeps the historical 500 with no deadline marker.
              if (failure instanceof DeadlineError) writeRouteError(res, failure)
              else writeJson(res, 500, { error: failure.message })
              return
            }
            writeJson(res, 200, { ok: true, into })
            return
          }
          if (body.op === 'extractTarget') {
            // The destination the client shows BEFORE confirming. It runs no
            // command: one derivation lives here, and the client asks for it
            // rather than keeping a second copy that can drift.
            if (typeof body.path !== 'string' || body.path === '') {
              writeJson(res, 400, { error: 'path is required' })
              return
            }
            if (!isExtractableArchive(body.path)) {
              writeJson(res, 400, { error: `not a supported archive: ${body.path}` })
              return
            }
            writeJson(res, 200, { ok: true, into: extractDirOf(body.path) })
            return
          }
          writeJson(res, 400, { error: `unknown op: ${String(body.op)}` })
        } catch (error) {
          writeRouteError(res, error)
        }
      },
    },
    // -------------------------------------------------------- workspaces
    {
      kind: 'exact',
      path: REMOTE_API.workspaces,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const method = req.method ?? 'GET'
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (method === 'GET') {
          try {
            const bindings = store.listWorkspaces()
            const aliasPaths: Record<string, string> = {}
            const aliasRoots: Record<string, Record<string, string>> = {}
            for (const b of bindings) {
              aliasPaths[b.id] = worlds.aliasPathFor(b.id)
              aliasRoots[b.id] = Object.fromEntries(worlds.rootsOf(b).map(root => [root.id, root.aliasPath]))
            }
            // Lazy registry ensure: a boot-time sync may have run before the
            // workspace registry was ready (soft-skipped); the GUI always GETs
            // on load, long after readiness, so re-sync here best-effort.
            void worlds.syncWorkspaces().catch(() => undefined)
            writeJson(res, 200, {
              workspaces: bindings,
              mode: worlds.mode,
              aliasPaths,
              aliasRoots,
              tombstones: store.listTombstones(),
              version: pluginVersion(),
              // The client's own deadlines must match what this Host would allow,
              // otherwise a raised `gitTimeoutMs` still died at the client's 45 s
              // deadline (2026-10-19: large-repo `git status` looked like a hang).
              timeouts: timeouts(),
            })
          } catch (error) {
            writeStoreError(res, error)
          }
          return
        }
        if (method === 'POST') {
          const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true })
          if (!read.ok) return
          const body = read.body
          if (body === null) {
            writeJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          try {
            const binding = store.createWorkspace(
              body as unknown as { name: string; alias: string; remotePath: string; roots?: string[] },
            )
            // Phase 4: the native directory-flow occupant needs the alias path
            // synchronously (it hands it to onPicked for Host adoption), so
            // materialize before responding instead of fire-and-forget. The
            // alias dir itself is created DIRECTLY here (in-try, loud errors):
            // syncWorkspaces stays best-effort for registry entries, but a
            // missing dir must never surface downstream as a cryptic owner
            // ENOENT again (2026-10-13 post-restart incident).
            const aliasPath = worlds.aliasPathFor(binding.id)
            try {
              for (const root of worlds.rootsOf(binding)) mkdirSync(root.aliasPath, { recursive: true })
            } catch (error) {
              throw new Error(`cannot materialize alias dir ${aliasPath}: ${error instanceof Error ? error.message : String(error)}`)
            }
            await worlds.syncWorkspaces().catch(() => undefined)
            writeJson(res, 201, {
              workspace: binding,
              aliasPath,
              aliasRoots: Object.fromEntries(worlds.rootsOf(binding).map(root => [root.id, root.aliasPath])),
            })
          } catch (error) {
            if (isStoreError(error)) writeStoreError(res, error)
            else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (method === 'PATCH') {
          // Replace a binding's root list (primary immutable, enforced in the
          // store). New roots' alias dirs materialize before the sync, same
          // loud-in-try rule as POST create.
          const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true })
          if (!read.ok) return
          const body = read.body
          const id = typeof body?.id === 'string' ? body.id : ''
          const roots = Array.isArray(body?.roots) && body.roots.every((r): r is string => typeof r === 'string')
            ? body.roots
            : undefined
          if (id === '' || roots === undefined || roots.length === 0) {
            writeJson(res, 400, { error: 'PATCH workspaces requires { id, roots: string[] }' })
            return
          }
          try {
            const binding = store.setWorkspaceRoots(id, roots)
            // The store write already landed (roots + tombstones), so a mkdir
            // failure here must not masquerade as a rejected request: the next
            // syncWorkspaces retries materialization. Report it as a warning.
            let warning: string | undefined
            try {
              for (const root of worlds.rootsOf(binding)) mkdirSync(root.aliasPath, { recursive: true })
            } catch (error) {
              warning = `roots saved but an alias dir could not be created yet: ${error instanceof Error ? error.message : String(error)}`
            }
            await worlds.syncWorkspaces().catch(() => undefined)
            writeJson(res, 200, {
              workspace: binding,
              aliasRoots: Object.fromEntries(worlds.rootsOf(binding).map(root => [root.id, root.aliasPath])),
              ...(warning === undefined ? {} : { warning }),
            })
          } catch (error) {
            if (isStoreError(error)) writeStoreError(res, error)
            else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (method !== 'DELETE') {
          writeJson(res, 405, { error: `method not allowed: ${method}` })
          return
        }
        const id = queryParam(url, 'id')
        if (id === undefined || id === '') {
          writeJson(res, 400, { error: 'id query parameter is required' })
          return
        }
        // Wrapped (D3-09): a corrupt store answers the same JSON 503 +
        // path as every other store route, never a bare host 400.
        let removed: boolean
        try {
          removed = store.removeWorkspace(id)
        } catch (error) {
          if (isStoreError(error)) writeStoreError(res, error)
          else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
          return
        }
        if (!removed) {
          writeJson(res, 404, { error: `unknown workspace id: ${id}` })
          return
        }
        // Awaited so the response means "unbound": the sync pass prunes the
        // stale native Workspace registration (see worlds.syncWorkspaces), so
        // the sidebar row is already gone when the client refreshes.
        await worlds.syncWorkspaces().catch(() => undefined)
        writeJson(res, 200, { ok: true })
      },
    },
    // ------------------------------------- materialize loose root
    // The native Edit-workspace dialog's directory flow (dialogs hole) picks
    // a remote directory without creating a binding: materialize an unowned
    // alias dir + sidecar record, hand the path back, and let the next
    // syncWorkspaces adopt it into whichever binding's workspace saved it.
    {
      kind: 'exact',
      path: REMOTE_API.materializeRoot,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if ((req.method ?? 'GET') !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method ?? 'GET'}` })
          return
        }
        const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true })
        if (!read.ok) return
        const alias = typeof read.body?.alias === 'string' ? read.body.alias : ''
        const remotePath = typeof read.body?.remotePath === 'string' ? read.body.remotePath : ''
        if (alias === '' || remotePath === '') {
          writeJson(res, 400, { error: 'materialize-root requires { alias, remotePath }' })
          return
        }
        try {
          const materialized = worlds.materializeLooseRoot(alias, remotePath)
          writeJson(res, 201, { aliasPath: materialized.aliasPath, dirName: materialized.dirName })
        } catch (error) {
          if (isStoreError(error)) writeStoreError(res, error)
          else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    // ------------------------------------- session cwd (click resolution)
    // A file reference the model prints is usually relative to the directory
    // the model actually worked in, while DSH resolves the click against the
    // SESSION WORKSPACE ROOT — one cd away and the click misses. The client
    // interceptor asks for the live session's current directory here so it can
    // try the model-relative spelling as a second candidate. Reads are soft:
    // a non-live/unknown session answers an empty body, and the client keeps
    // the plain workspace-root base (the previous behaviour).
    {
      kind: 'exact',
      path: REMOTE_API.sessionCwd,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if ((req.method ?? 'GET') !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method ?? 'GET'}` })
          return
        }
        const read = await readBodyOrError<{ sessionId?: unknown }>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
        if (sessionId === '') {
          writeJson(res, 400, { error: 'sessionId must be a non-empty string' })
          return
        }
        const cwd = liveSessionCwd(ctx, sessionId)
        writeJson(res, 200, { cwd })
      },
    },
    // ------------------------------------------- session change ledger
    // What one live session changed on its remote host. The ledger itself is
    // fed by turn events (see index.ts); the browser only ever reads it, which
    // is why all three ops are side-effect free and answer null instead of 404 when
    // the session has no ledger yet (the panel shows its pending/absent state).
    {
      kind: 'exact',
      path: REMOTE_API.changes,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if ((req.method ?? 'GET') !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method ?? 'GET'}` })
          return
        }
        const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
        const op = typeof body?.op === 'string' ? body.op : ''
        if (sessionId === '' || (op !== 'list' && op !== 'diff' && op !== 'turnDiff')) {
          writeJson(res, 400, { error: 'op (list|diff|turnDiff) and a non-empty sessionId are required' })
          return
        }
        const ledger = deps.changes
        if (ledger === undefined) {
          writeJson(res, 200, { summary: null, diff: null })
          return
        }
        // The repository directory the Source Control panel stores is an explicit
        // user choice, so it outranks anything the ledger would infer.
        if (typeof body?.repoSubdir === 'string' || body?.repoSubdir === null) {
          ledger.useRepoSubdir(sessionId, typeof body.repoSubdir === 'string' ? body.repoSubdir : undefined)
        }
        if (op === 'list') {
          // A session with no ledger yet is not a dead end. The ledger is created
          // by turn events, so a conversation that was already mid-turn when this
          // Host started (or one resumed from an older process) has none — and
          // the panel would then sit empty for the rest of that turn. Attaching
          // here costs one `git status` and makes the panel work immediately.
          if (ledger.summary(sessionId) === null) {
            const cwd = liveSessionCwd(ctx, sessionId)
            if (cwd !== undefined) ledger.beginTurn({ sessionId, cwd })
          }
          // Three refresh intents, deliberately different in COST:
          // - `force` = the panel's ⟳ button: tracked scan now AND re-arm the slow
          //   new-file walk (clears its write-off). A human click can afford it.
          // - `trackedOnly` = the panel's "back to the page" refresh: tracked files
          //   now, but the slow walk keeps its cadence and its written-off verdict.
          //   A window focus can happen every few seconds, and re-arming an 11s
          //   (cold: minutes) walk on each one would multiply remote load.
          // - neither = the ordinary poll, which self-heals once data is stale.
          if (body?.force === true) ledger.rescan(sessionId)
          else if (body?.trackedOnly === true) ledger.touch(sessionId, 0)
          else ledger.touch(sessionId)
          writeJson(res, 200, { summary: ledger.summary(sessionId) })
          return
        }
        const path = typeof body?.path === 'string' ? body.path : ''
        if (path === '') {
          writeJson(res, 400, { error: `path is required for op=${op}` })
          return
        }
        try {
          // `turnDiff` answers the same shape from the ledger's last completed
          // turn (cached hunks, plus a `stale` verdict when the file moved on);
          // a numeric `turn` in the body names one specific retained turn and
          // is simply omitted by clients that only know the latest.
          const turn = typeof body?.turn === 'number' && Number.isFinite(body.turn) ? body.turn : undefined
          writeJson(res, 200, {
            diff: op === 'turnDiff'
              ? await ledger.turnDiff(sessionId, path, turn)
              : await ledger.diff(sessionId, path),
          })
        } catch (error) {
          // Reading the diff is a remote (git) round trip: it failed upstream.
          writeRouteError(res, error)
        }
      },
    },
    // --------------------------------------------- routing mode (volatile)
    // The Settings UI flips off/shadow/enforce here instead of editing the
    // profile patch by hand. The write goes through the official settings
    // service (same channel the Settings dialog uses): it validates against
    // our Config schema, persists to the profile patch, and volatile
    // reconciliation applies it live — no restart, survives restarts.
    {
      kind: 'exact',
      path: REMOTE_API.routing,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if ((req.method ?? 'GET') !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method ?? 'GET'}` })
          return
        }
        const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        const mode = body?.mode
        if (mode !== 'off' && mode !== 'shadow' && mode !== 'enforce') {
          writeJson(res, 400, { error: `mode must be one of off/shadow/enforce (got ${JSON.stringify(mode) ?? 'missing'})` })
          return
        }
        try {
          const settings = ctx.get('settings') as
            | { update?: (ns: string, patch: Record<string, unknown>) => Promise<void> }
            | undefined
          if (typeof settings?.update !== 'function') {
            writeJson(res, 503, { error: 'settings service unavailable (cannot persist routing mode)' })
            return
          }
          const ns = ownSettingsNs(ctx) ?? 'remote-vs'
          await settings.update(ns, { routingMode: mode })
          writeJson(res, 200, { mode: worlds.mode })
        } catch (error) {
          writeRouteError(res, error)
        }
      },
    },
    // ------------------------------------------------- view preferences
    // The two Settings → 远程主机 controls at the bottom of the page: auto-open
    // the plugin's right-panel page for a remote session, and the share of the
    // frame width that page takes. Flat PATCH semantics (unknown keys ignored),
    // persisted host-side so every window of this profile follows the same
    // answer — see `RemoteViewSettingsStore`.
    {
      kind: 'exact',
      path: REMOTE_API.viewSettings,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const method = req.method ?? 'GET'
        if (method === 'GET') {
          try {
            writeJson(res, 200, { settings: viewSettings.get() })
          } catch (error) {
            // A corrupt preferences file is a real failure the page should name
            // (the alternative — silently answering the defaults — hides it and
            // then overwrites the user's file on the next save).
            writeRouteError(res, error)
          }
          return
        }
        if (method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${method}` })
          return
        }
        const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true })
        if (!read.ok) return
        try {
          writeJson(res, 200, { settings: viewSettings.patch(read.body ?? {}) })
        } catch (error) {
          writeRouteError(res, error)
        }
      },
    },
    // ------------------------------------------- proxy default (profile)
    // The profile-wide "upper" of the two proxy levels: hosts set to `inherit`
    // (which is every pre-existing host) use this decision. `direct` is the
    // default default, so a fresh profile dials exactly as it always did.
    {
      kind: 'exact',
      path: REMOTE_API.proxySettings,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const method = req.method ?? 'GET'
        if (method === 'GET') {
          try {
            writeJson(res, 200, { settings: store.getDefaultProxy() })
          } catch (error) {
            // A corrupt store is a real failure the page should name: answering
            // the defaults would hide it and the next save would overwrite it.
            writeStoreError(res, error)
          }
          return
        }
        if (method !== 'POST' && method !== 'PATCH') {
          writeJson(res, 405, { error: `method not allowed: ${method}` })
          return
        }
        const read = await readBodyOrError<Record<string, unknown>>(req, res, { objectOnly: true })
        if (!read.ok) return
        try {
          writeJson(res, 200, { settings: store.patchDefaultProxy(read.body ?? {}) })
        } catch (error) {
          // A rejected patch is the caller's fault (bad mode, missing target); a
          // corrupt/unwritable store is the service's, and names its path.
          if (isStoreError(error)) {
            writeStoreError(res, error)
            return
          }
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    // ------------------------------------------------------------ deploy
    {
      kind: 'exact',
      path: REMOTE_API.deploy,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const method = req.method ?? 'GET'
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (method === 'GET') {
          const alias = queryParam(url, 'alias')
          const view = queryParam(url, 'view') ?? 'status'
          if (alias === undefined || alias === '') {
            writeJson(res, 400, { error: 'alias query parameter is required' })
            return
          }
          if (view === 'probe') {
            try {
              writeJson(res, 200, await probe(pool, alias))
            } catch (error) {
              writeRouteError(res, error)
            }
            return
          }
          if (view === 'status') {
            try {
              const entry = store.require(alias)
              writeJson(res, 200, { deploy: entry.deploy ?? { status: 'not-deployed' }, helpers: helperAvailability() })
            } catch (error) {
              // An unreadable store is NOT "unknown alias": report it as the
              // service failure it is, with the path the user can repair.
              if (isStoreError(error)) writeStoreError(res, error)
              else writeJson(res, 404, { error: error instanceof Error ? error.message : String(error) })
            }
            return
          }
          writeJson(res, 400, { error: `unknown view: ${view}` })
          return
        }
        if (method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${method}` })
          return
        }
        const read = await readBodyOrError<{ alias?: unknown; version?: unknown }>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null || typeof body.alias !== 'string') {
          writeJson(res, 400, { error: 'alias is required' })
          return
        }
        try {
          writeJson(res, 200, await pushPipeline(pool, store, body.alias, typeof body.version === 'string' ? { version: body.version } : {}))
        } catch (error) {
          writeRouteError(res, error)
        }
      },
    },
    // --------------------------------------------------- import ssh_config
    {
      kind: 'exact',
      path: REMOTE_API.importSshConfig,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        if (bodyTooLarge(req, SSH_CONFIG_BODY_LIMIT)) {
          writePayloadTooLarge(req, res, SSH_CONFIG_BODY_LIMIT)
          return
        }
        const read = await readBodyOrError<{ text?: unknown }>(req, res, { maxBytes: SSH_CONFIG_BODY_LIMIT })
        if (!read.ok) return
        const body = read.body
        try {
          const text = body !== null && typeof body.text === 'string' ? body.text : readDefaultSshConfig()
          writeJson(res, 200, applyImport(parseSshConfig(text)))
        } catch (error) {
          if (isStoreError(error)) { writeStoreError(res, error); return }
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    // --------------------------------------------------- import dsh-ssh
    {
      kind: 'exact',
      path: REMOTE_API.importDshSsh,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        try {
          writeJson(res, 200, applyImport(migrateDshSsh()))
        } catch (error) {
          if (isStoreError(error)) { writeStoreError(res, error); return }
          writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    // ---------------------------------------------- terminal close
    {
      kind: 'exact',
      path: REMOTE_API.terminalClose,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const read = await readBodyOrError<{ id?: unknown }>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null || typeof body.id !== 'string' || body.id === '') {
          writeJson(res, 400, { error: 'id is required' })
          return
        }
        writeJson(res, 200, { ok: terminalSessions.close(body.id) })
      },
    },
    // ---------------------------------------------- port forwards
    // Local TCP forwards (`ssh -L`): the listener lives in the ForwardManager
    // (its own fiber-scoped lifecycle), so this route family is a thin CRUD
    // face plus the remote listening-port probe. Local ports are loopback-only;
    // see `src/forward.ts` for why.
    {
      kind: 'exact',
      path: REMOTE_API.forwards,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (forwards === undefined) {
          writeJson(res, 503, { error: 'port forwarding is not available in this composition' })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (req.method === 'GET') {
          const alias = queryParam(url, 'alias')
          writeJson(res, 200, { forwards: forwards.list(alias === undefined || alias === '' ? undefined : alias) })
          return
        }
        if (req.method === 'DELETE') {
          const id = queryParam(url, 'id')
          if (id === undefined || id === '') {
            writeJson(res, 400, { error: 'id query parameter is required' })
            return
          }
          writeJson(res, 200, { ok: forwards.stop(id) })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const read = await readBodyOrError<unknown>(req, res, { objectOnly: true })
        if (!read.ok) return
        const validated = validateForwardRequest(read.body)
        if (!validated.ok) {
          writeJson(res, 400, { error: validated.error })
          return
        }
        try {
          writeJson(res, 200, { forward: await forwards.start(validated.value) })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          // Caller-actionable refusals get 409: a taken local port, a privileged
          // port this process may not bind, and the per-alias rule ceiling
          // ("already has 16 local forwards; stop one first") — all three are
          // fixed by stopping/changing something locally. Everything else here
          // is the ssh side refusing or failing to connect: 502.
          const local = /EADDRINUSE|EACCES|already in use|already has \d+ local forwards|permission denied|not permitted/i.test(message)
          writeJson(res, local ? 409 : 502, { error: message })
        }
      },
    },
    // ------------------------------------------------ remote listen ports
    {
      kind: 'exact',
      path: REMOTE_API.listenPorts,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = queryParam(url, 'alias')
        if (alias === undefined || alias === '') {
          writeJson(res, 400, { error: 'alias query parameter is required' })
          return
        }
        try {
          const result = await pool.exec(alias, listenPortsCommand(), { timeoutMs: LISTEN_PORTS_TIMEOUT_MS })
          // `exec` answers transport failures as a RESULT; only a real command
          // run can be parsed. A missing tool is the command's own answer
          // (`@@RVS-PORTS none`), not an error.
          if (result.error !== undefined) {
            writeJson(res, 502, { error: result.error })
            return
          }
          // A capped/dead run must not be parsed as a complete one: `timedOut`
          // means the exec deadline cut the command (a partial `ss` table would
          // read as "these are all the ports"), and a null exit code means the
          // channel closed without telling us how the command ended. Both are
          // "cannot enumerate", which the panel renders as an explanation.
          if (result.timedOut) {
            writeJson(res, 200, {
              tool: 'unknown',
              ports: [],
              error: `the remote probe did not finish within ${LISTEN_PORTS_TIMEOUT_MS / 1000}s`,
            })
            return
          }
          if (result.exitCode === null) {
            writeJson(res, 200, {
              tool: 'unknown',
              ports: [],
              error: 'the remote probe ended without an exit status (the SSH channel closed)',
            })
            return
          }
          writeJson(res, 200, parseListenPorts(result.stdout, result.exitCode))
        } catch (error) {
          // A corrupt store during `alias` lookup is a 503 with the path, not a
          // 502 "remote host failed".
          if (isStoreError(error)) writeStoreError(res, error)
          else writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    // -------------------------------------------------- remote processes
    {
      kind: 'exact',
      path: REMOTE_API.processes,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const method = req.method ?? 'GET'
        if (method !== 'GET' && method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${method}` })
          return
        }
        try {
          if (method === 'GET') {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const alias = queryParam(url, 'alias')
            if (alias === undefined || alias === '') {
              writeJson(res, 400, { error: 'alias query parameter is required' })
              return
            }
            if (store.get(alias) === undefined) {
              writeJson(res, 404, { error: `unknown host alias: ${alias}` })
              return
            }
            writeJson(res, 200, await readProcesses(alias, queryParam(url, 'refresh') === '1' ? 0 : 3_000))
            return
          }
          const read = await readBodyOrError<{ alias?: unknown; pid?: unknown; signal?: unknown }>(req, res, { objectOnly: true })
          if (!read.ok) return
          const body = read.body ?? {}
          const alias = typeof body.alias === 'string' ? body.alias : ''
          if (alias === '') {
            writeJson(res, 400, { error: 'alias is required' })
            return
          }
          let pid: number
          try {
            pid = assertProcessPid(body.pid)
          } catch (error) {
            writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          if (!isKillSignal(body.signal)) {
            writeJson(res, 400, { error: 'signal must be TERM or KILL' })
            return
          }
          // The snapshot is the authorization list: a PID that is not in the
          // current remote table cannot be signalled, even if it is numeric.
          const snapshot = await readProcesses(alias, 0)
          const target = snapshot.processes.find(process => process.pid === pid)
          if (target === undefined) {
            writeJson(res, 400, { error: `process ${pid} is not in the current remote snapshot` })
            return
          }
          const result = await pool.exec(alias, killCommand(pid, body.signal), { timeoutMs: 10_000 })
          if (result.error !== undefined || result.exitCode !== 0) {
            const message = result.error ?? result.stderr.trim() ?? ''
            writeJson(res, 502, { error: message === '' ? `kill failed [exit code: ${result.exitCode ?? '?'}]` : message })
            return
          }
          // The next GET must not serve the pre-kill snapshot. `forgetProcesses`
          // (not a bare delete) also bumps the generation, so a probe that
          // started just before the kill cannot write its pre-kill table back.
          forgetProcesses(alias)
          writeJson(res, 200, { ok: true, pid, signal: body.signal })
        } catch (error) {
          if (isStoreError(error)) writeStoreError(res, error)
          else writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    // ------------------------------------------------------- host metrics
    // Live CPU/RAM/disk/net/temperature for the monitor panel. One bounded
    // POSIX probe per host (no helper, no Python on the remote); `HostMonitor`
    // caches a sample for a few seconds and diffs the CPU/net counters, so a
    // poll storm costs one channel and the first sample honestly says "unknown"
    // for the two deltas instead of inventing numbers.
    //
    // `alias` selects one host and is the ONLY shape that samples: a GET must
    // not have a dial side effect, and a bare `GET /metrics` used to sample
    // every configured host (waking sleeping machines for a listing nobody
    // asked to probe). Without `alias` it answers the cached samples only;
    // `all=1` asks for the real batch sample explicitly. Loopback-fenced like
    // every other route.
    {
      kind: 'exact',
      path: REMOTE_API.metrics,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = queryParam(url, 'alias')
        const refresh = queryParam(url, 'refresh') === '1'
        /** Explicit opt-in to sampling every configured host (tooling/debug). */
        const all = queryParam(url, 'all') === '1'
        try {
          let hosts: RemoteHostMetrics[]
          if (alias !== undefined && alias !== '') {
            if (store.get(alias) === undefined) {
              writeJson(res, 404, { error: `unknown host alias: ${alias}` })
              return
            }
            hosts = [await monitor.sample(alias, refresh)]
          } else if (all) {
            const aliases = store.list().map(host => host.alias)
            hosts = await Promise.all(aliases.map(host => monitor.sample(host, refresh)))
          } else {
            hosts = monitor.cached()
          }
          writeJson(res, 200, { hosts })
        } catch (error) {
          // A corrupt store is a 503 with its path (D3-09), not a failed
          // remote probe: naming the file is what lets the user repair it.
          if (isStoreError(error)) writeStoreError(res, error)
          else writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    // -------------------------------------------------------- workbench
    // The「Agent 看板」/「事件检查」/「后台任务」page: ONE POST endpoint with the
    // method in the body, because every call is session-domain and shares the
    // same envelope (session id + params).
    //
    // Nothing here touches a remote host. The agent family of a session and the
    // background jobs it owns are HOST-side DSH facts, which is why this page
    // can show them for a remote session at all: it binds no workspace and
    // never opens SSH.
    //
    // Every method is fenced by `isLoopbackRequest` like the rest of this route
    // family, and the session id is only ever used to scope a READ (a job kill
    // additionally has to resolve inside that session's visible list).
    {
      kind: 'exact',
      path: REMOTE_API.workbench,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        const read = await readBodyOrError<WorkbenchRequest>(req, res, { objectOnly: true })
        if (!read.ok) return
        const body = read.body
        if (body === null || typeof body.method !== 'string') {
          writeJson(res, 400, { error: 'method is required' })
          return
        }
        const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined
        const params = typeof body.params === 'object' && body.params !== null
          ? body.params as Record<string, unknown>
          : {}
        try {
          const result = await dispatchWorkbench(body.method, sessionId, params)
          writeJson(res, 200, { ok: true, result })
        } catch (error) {
          // Four outcomes, four statuses: a request the caller got wrong (400),
          // a row that aged out of the log/registry (404 — the panel keeps what
          // it already renders), a feature this profile did not compose (503),
          // and a genuine host-side failure (502). Collapsing the middle two into
          // 502 is what makes a version skew look like a broken host.
          if (error instanceof WorkbenchNotFound) {
            writeJson(res, 404, { error: error.message, code: 'not-found' })
            return
          }
          if (error instanceof WorkbenchUnavailable) {
            writeJson(res, 503, { error: error.message, code: 'unavailable' })
            return
          }
          if (error instanceof WorkbenchBadRequest) {
            writeJson(res, 400, { error: error.message, code: error.code })
            return
          }
          // Anything else is a genuine host-side failure.
          writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
  ]

  // ---------------------------------------------- terminal (upgrade)
  const upgrade: WebUpgradeRoute = {
    path: REMOTE_API.terminal,
    handler: (req, socket, head) => {
      if (!isLoopbackRequest(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const alias = queryParam(url, 'alias')
      const sessionId = queryParam(url, 'session')
      if (alias === undefined && sessionId === undefined) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const cols = Number.parseInt(queryParam(url, 'cols') ?? '80', 10)
      const rows = Number.parseInt(queryParam(url, 'rows') ?? '24', 10)
      const size = {
        cols: Number.isFinite(cols) && cols > 0 ? Math.min(cols, 500) : 80,
        rows: Number.isFinite(rows) && rows > 0 ? Math.min(rows, 200) : 24,
      }
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        if (sessionId !== undefined) {
          if (terminalSessions.attach(ws, sessionId, size.cols, size.rows)) return
          try {
            ws.send(JSON.stringify({ t: 'error', message: 'terminal session expired' }))
          } catch {
            // Socket raced away.
          }
          try {
            ws.close(1000)
          } catch {
            // Already closed.
          }
          return
        }
        void terminalSessions.open(ws, alias as string, size.cols, size.rows).then(
          () => undefined,
          () => undefined,
        )
      })
    },
  }

  /**
   * Mark every response with the host it is about before the handler runs.
   *
   * `writeJson` attaches notices only for the alias recorded here (or, for a
   * POST, the one its parsed body names): one window may then never display —
   * and consume — another host's one-shot helper-push notice. A request that
   * names no host (the hosts/workspaces listings) marks `null` and leaves the
   * queue alone.
   */
  const scopedRoutes: WebRoute[] = routes.map(route => ({
    ...route,
    handler: (req, res) => {
      scopeHostNotices(res, urlAliasOf(req))
      return route.handler(req, res)
    },
  }))

  return { routes: scopedRoutes, upgrade, terminalSessions, close }
}
