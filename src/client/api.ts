/**
 * Typed fetch wrapper over the /api/dsh-remote JSON API (full P0 surface).
 */
import {
  REMOTE_API,
  type ExecStreamEvent,
  type GitBranch,
  type GitCommit,
  type GitShow,
  type GitStatus,
  type HelperAvailability,
  type ImportReport,
  type RemoteChangesDiff,
  type RemoteChangesListRequest,
  type RemoteChangesSummary,
  type RemoteConnectionStatus,
  type RemoteDeployState,
  type RemoteExecResult,
  type RemoteFileEntry,
  type RemoteForwardRequest,
  type RemoteForwardState,
  type RemoteHostProxySetting,
  type RemoteHostSummary,
  type RemoteListenPortsResult,
  type RemoteMetricsResult,
  type RemoteProcessKillResult,
  type RemoteProcessesResult,
  type RemotePluginMeta,
  type RemotePoolStatsResult,
  type RemoteProbe,
  type RemoteProxySettingsPatch,
  type RemoteProxySettingsView,
  type RemoteRead,
  type RemoteRoutingStatus,
  type RemoteTimeouts,
  type RemoteTransferProgress,
  type RemoteTransferResult,
  type RemoteViewSettings,
  type RemoteWorkspaceBinding,
  type RemoteWriteConflict,
  type RemoteWriteResult,
} from '../protocol.ts'
import { DEFAULT_TIMEOUTS, DEFAULT_WRITE_TIMEOUT_MS, clientDeadlineFor, normalizeTimeouts, timeoutSeconds } from '../timeouts.ts'
import { activeConnectionAlias, connectionStateOf, isConnectionFailure, noteConnectionFailure } from './connection.ts'
import { detectLang, makeT } from './i18n.ts'
import { dispatchHostNotices } from './notices.ts'
import { parseSseFrame, takeSseFrames } from './exec-output.ts'
import { requestGate } from './request-gate.ts'
import {
  branchesCommand,
  gitFailed,
  logCommand,
  messageCommand,
  parseBranches,
  parseLog,
  parseShow,
  parseStatus,
  statCommand,
  statusCommand,
} from '../git-format.ts'

export class RemoteApiError extends Error {
  /**
   * The request failed because the SSH link did, not because the remote said no.
   *
   * Carried as a flag because the message can be REWRITTEN to a localized
   * sentence for repeat failures; classification must survive that rewrite so
   * callers (toast quieting, offline banners) keep treating it as transport.
   */
  transport?: boolean
  /**
   * The operation ran out of its budget; the link itself was not proven bad.
   *
   * Set from the Host's `code: 'deadline'`. It keeps classification honest: one
   * slow request (a huge directory, an 8 MiB read on a thin link) must not flip
   * the chip to "connection error" or downgrade the editor to read-only, while
   * the operation still fails for the user with its readable reason.
   */
  deadline?: boolean
  /**
   * The remote file moved on since the version this buffer was based on.
   *
   * Carried as DATA, not prose: the editor has to offer overwrite / reload /
   * see-the-difference, and that needs what is there now (`mtime`, `size`)
   * without another round trip. The status is 409 for exactly this case — a
   * plain 502 would read as "the host failed", which is the opposite of what
   * happened (the Host successfully protected the file).
   */
  conflict?: RemoteWriteConflict
  /**
   * The Host's own words, kept when the message was rewritten for the user.
   *
   * Today only the loopback fence's `403 forbidden: loopback-only` takes this
   * path (see `loopbackFenceMessage`): the readable sentence explains what to do,
   * while this keeps the exact server string for diagnostics and logs.
   */
  detail?: string
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/**
 * The readable form of the loopback fence's refusal (audit S-34).
 *
 * Every `/api/dsh-remote/*` route refuses a request that is not loopback +
 * same-origin with `403 {error: 'forbidden: loopback-only'}`. That is the
 * security model working, not a fault — but through a remote Web UI
 * (`ds-harness-remote`, a tunnel) the whole plugin answers 403 and the raw
 * phrase told the user nothing. The plugin cannot relax the fence (and must
 * not), so it says what happened instead.
 *
 * Kept HERE rather than in `i18n.ts` only because that file was outside this
 * round's write scope; the pair should move into the dictionaries the next time
 * it is touched.
 */
const REMOTE_ACCESS_DENIED: Record<'zh' | 'en', string> = {
  zh: '插件 API 仅限本机访问：通过远程 Web UI（中继 / 隧道）打开 DSH 时该功能不可用，请在本机浏览器中打开 DSH。',
  en: 'The plugin API is only reachable from this machine: it is unavailable when DSH is opened through a remote Web UI (relay / tunnel). Open DSH locally instead.',
}

/**
 * Localize `403 forbidden: loopback-only`, or answer undefined for everything
 * else (the caller then keeps the server's own text).
 */
function loopbackFenceMessage(status: number, rawError: string | undefined): string | undefined {
  if (status !== 403 || rawError !== 'forbidden: loopback-only') return undefined
  return REMOTE_ACCESS_DENIED[detectLang()]
}

/**
 * Validate a 409 payload before believing it is a save conflict.
 *
 * A conflict the client cannot read (an older Host, a proxy that rewrote the
 * body) must fall back to the generic error path rather than produce a
 * half-populated prompt.
 */
function isWriteConflict(value: unknown): value is RemoteWriteConflict {
  if (typeof value !== 'object' || value === null) return false
  const shape = value as { mtime?: unknown; size?: unknown }
  const measured = (field: unknown): boolean => field === null || (typeof field === 'number' && Number.isFinite(field))
  return measured(shape.mtime) && measured(shape.size)
}

/**
 * Per-request scheduling options (the channel lives in `request-gate.ts`).
 *
 * Every call site that does NOT pass them keeps the pre-gate behaviour: a
 * foreground request that starts immediately and never waits.
 */
export interface RequestOptions {
  /**
   * Run this request on the BACKGROUND channel.
   *
   * Only repository-wide git walks use it (see `scm/actions.ts`): they can take
   * minutes on a large tree, and a workspace switch must not make the directory
   * listing queue behind them for a connection. Background requests start only
   * while no foreground request is in flight, one at a time.
   */
  background?: boolean
  /**
   * Cancels the request: a queued background entry leaves the queue, and a
   * request that already started is aborted at the fetch.
   */
  signal?: AbortSignal
  /**
   * Client-side deadline for THIS request, in milliseconds (audit S-10).
 *
   * Bounds the fetch itself, combined with `signal` (either one cancels).
   * Call sites whose SERVER budget is known and long (git commands, file
   * reads, archive runs, a helper push) pass their server budget PLUS the
   * pre-budget allowance here via `clientDeadlineForServerBudget`, so the
   * default foreground tier below never SHORTENS them. Absent means:
   * foreground requests get the path-tier default, while background requests
   * (the long git walks) keep waiting on the caller's signal alone — their
   * bound is the caller's own settle deadline.
   */
  timeoutMs?: number
}

/**
 * How long the Host may spend BEFORE a request's own server budget starts
 * (audit S-14). `clientDeadlineFor(ms)` adds only the 15 s margin, which is
 * right only when the budget starts on arrival; every pooled operation starts
 * it LATER:
 *
 * - a channel-slot queue waits up to `CHANNEL_WAIT_MS` = 30 s, then reports
 *   "host is busy" (pool.ts);
 * - a cold alias first pays the SSH dial: `READY_TIMEOUT_MS` 45 s + the 5 s
 *   dial guard;
 * - the first exec on an alias also runs the one-time setsid probe, itself
 *   under `CONTROL_TIMEOUT_MS` = 15 s;
 * - an SFTP operation queues, dials and opens its session
 *   (`SFTP_OP_TIMEOUT_MS` = 60 s) before the callback's budget starts.
 *
 * A client deadline built from `ms` alone therefore fires while the Host is
 * still inside its own budget. For unary `/exec` that is not a harmless
 * timeout: the browser abort closes the response, the route reads that as
 * "the client left" and group-kills the remote command. The client deadline
 * is only a BACKSTOP, so it must cover the worst pre-budget waits + the
 * server budget + the usual margin. Each constant mirrors the pool's ceiling;
 * keep them in step if those change.
 *
 * Residual (S-14): the unary route cannot tell a deadline abort from a user
 * cancel — both are just the response closing — so a request that still
 * outlives this padded deadline is group-killed exactly as before. The padding
 * moves that point past the Host's own timeout (which classifies the result);
 * distinguishing the two properly would need a protocol-level signal, not a
 * client-only change. Call sites that wrap a server budget in their own
 * `withDeadline` (store/EditorPane) must use this same helper, or their outer
 * timer pre-empts the padded api deadline.
 */
const SERVER_QUEUE_ALLOWANCE_MS = 30_000
const SERVER_DIAL_ALLOWANCE_MS = 50_000
const SERVER_CHANNEL_ALLOWANCE_MS = 10_000
const EXEC_PROBE_ALLOWANCE_MS = 15_000
const SFTP_OPEN_ALLOWANCE_MS = 60_000

/**
 * Client deadline for a server-side budget that begins only after the pool
 * queued for a slot and (on a cold host) dialed. Exported so a client call
 * site that wraps a server budget itself uses the same arithmetic.
 *
 * @param serverBudgetMs - the budget the Host starts once the operation runs.
 * @param extraPreBudgetMs - operation-specific setup (setsid probe, SFTP open).
 */
export function clientDeadlineForServerBudget(serverBudgetMs: number, extraPreBudgetMs = 0): number {
  return clientDeadlineFor(
    serverBudgetMs
      + SERVER_QUEUE_ALLOWANCE_MS
      + SERVER_DIAL_ALLOWANCE_MS
      + SERVER_CHANNEL_ALLOWANCE_MS
      + extraPreBudgetMs,
  )
}

/**
 * Client deadline for one exec: slot queue + cold dial + the one-time setsid
 * probe. Exported so the client's outer `withDeadline` guards (store /
 * EditorPane) use the same arithmetic as the `api.exec` call they wrap.
 */
export function execClientDeadlineMs(timeoutMs: number): number {
  return clientDeadlineForServerBudget(timeoutMs, EXEC_PROBE_ALLOWANCE_MS)
}

/**
 * Heartbeat interval of the exec-stream route (`: ping` SSE comments).
 * Mirrored here because the client cannot import the route constant.
 */
export const EXEC_STREAM_HEARTBEAT_MS = 15_000

/**
 * Client idle deadline for one streaming exec (audit D2-09).
 *
 * The route heartbeats every 15 s and the command itself carries the real
 * `timeoutMs` budget server-side, so an absolute client deadline derived
 * from that budget would either duplicate the server's (better-classified)
 * timeout or kill a legitimately long, live stream. What the client must
 * bound is SILENCE: no data and no heartbeat means the Host/socket is gone
 * (TCP half-open, wedged host loop) and no exit frame will ever arrive.
 * Six missed heartbeats (90 s) is generous against jitter yet finite;
 * the padded exec deadline caps it for tiny budgets.
 */
export function execStreamIdleTimeoutMs(timeoutMs: number): number {
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60_000
  return Math.min(6 * EXEC_STREAM_HEARTBEAT_MS, Math.max(2 * EXEC_STREAM_HEARTBEAT_MS, execClientDeadlineMs(budget)))
}

/**
 * Client deadline for one SFTP operation: slot queue + cold dial + session
 * open. Exported for the outer `withDeadline` guards around file reads.
 */
export function sftpClientDeadlineMs(timeoutMs: number): number {
  return clientDeadlineForServerBudget(timeoutMs, SFTP_OPEN_ALLOWANCE_MS)
}

/**
 * Default client-side wait for one FOREGROUND request with no explicit budget
 * (audit S-10; arithmetic re-derived for S-14).
 *
 * The client deadline is a backstop, never the primary limit: the server's
 * own (better-classified) error must win, so each tier is the server budget
 * plus the pre-budget allowance above. Before this, a foreground fetch could
 * sit in `request-gate`'s foreground count for the whole SERVER budget and
 * starve every background git walk behind it — background work only pumps
 * while `foregroundCount === 0` — so a tier must still exist, just one that
 * cannot pre-empt a legitimate server budget:
 *
 * - exec without a caller budget: pool exec default 60 s → 180 s here;
 * - files: SFTP callback 60 s after its session open → 225 s
 *   (the editor READ path and file WRITE pass their own explicit budgets);
 * - changes: a diff can read worktree and then the HEAD side (2 × 60 s plus
 *   the 5 s watchdog) → 130 s base → 235 s here;
 * - everything else (status/hosts polls, local reads, bounded 15–50 s
 *   probes such as keygen/deployProbe): 180 s backstop for a cold dial + queue.
 *
 * Long user-initiated operations that are not on these paths (archive
 * compress/extract at a 600 s server budget, a helper push) pass an explicit
 * `timeoutMs` at their call sites below instead of inheriting a tier.
 */
export function foregroundDeadlineMs(path: string): number {
  const route = path.split('?')[0]
  if (route === REMOTE_API.exec) return execClientDeadlineMs(60_000)
  if (route === REMOTE_API.files) return sftpClientDeadlineMs(60_000)
  if (route === REMOTE_API.changes) return clientDeadlineForServerBudget(130_000)
  return execClientDeadlineMs(60_000)
}

/**
 * Client wait for an archive compress/extract: the Host wraps `tar` in a
 * 600 s remote-side deadline (`ARCHIVE_TIMEOUT_SECONDS` in routes.ts) and
 * gives the exec the same budget. The exec may first queue and dial, so the
 * client covers that too instead of cutting a legitimate large-tree archive
 * at the tier.
 */
const ARCHIVE_CLIENT_DEADLINE_MS = execClientDeadlineMs(600_000)

/**
 * Client wait for one helper push (`deployPush`): the pipeline's own step
 * budgets (probe 30 s, manifest 15 s, helper install 180 s, rename/cleanup
 * 15 s each — see deploy.ts) sum to ~255 s in the worst case. Queue + dial +
 * the setsid probe are added on top; the tarball upload itself carries no
 * wall-clock budget server-side (idle watchdog only), so a pathological slow
 * link with every step near its cap can still outwait this bound; the retry's
 * skip-if-same makes that cheap.
 */
const DEPLOY_PUSH_CLIENT_DEADLINE_MS = clientDeadlineForServerBudget(300_000, EXEC_PROBE_ALLOWANCE_MS)

/**
 * Client wait for one file WRITE (editor save).
 *
 * The server budget is the shared {@link DEFAULT_WRITE_TIMEOUT_MS} (timeouts.ts
 * is the single source; sftp.write passes exactly it to the pool), and this
 * client wait adds the queue/open allowances on top, so the server's own
 * timeout error always wins instead of this generic deadline. The 225 s
 * `files` tier would cut a legitimate save on a thin link mid-flight, so
 * writes do not ride it; metadata ops (mkdir/rm/rename) still do. The
 * side-file + rename protocol means any failure leaves the original intact.
 */
const FILE_WRITE_CLIENT_DEADLINE_MS = sftpClientDeadlineMs(DEFAULT_WRITE_TIMEOUT_MS)

/**
 * Combine a caller signal with a self-imposed deadline.
 *
 * Uses `AbortSignal.timeout` + `AbortSignal.any` where the runtime has them
 * (all current browsers / Node ≥ 20.3 have both); otherwise composes manually
 * with an `AbortController`, forwarding the caller's own abort REASON so a
 * caller cancellation still surfaces as its original `AbortError`.
 *
 * `timedOut()` is how `call()` tells OUR deadline apart from a caller abort:
 * a caller cancel must propagate untouched (workspace switches rely on the
 * bare `AbortError`), while our own expiry becomes a readable deadline error.
 *
 * @param caller - the caller's signal, if any.
 * @param ms - the deadline in milliseconds.
 */
function withDeadlineSignal(
  caller: AbortSignal | undefined,
  ms: number,
): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const timeoutOf = (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout
  const anyOf = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  if (timeoutOf !== undefined && (caller === undefined || anyOf !== undefined)) {
    const timeoutSignal = timeoutOf(ms)
    return {
      signal: caller === undefined ? timeoutSignal : (anyOf as (signals: AbortSignal[]) => AbortSignal)([caller, timeoutSignal]),
      // A caller abort that lands in the same tick still wins: only a timeout
      // the caller did not also cause counts as OUR deadline.
      timedOut: () => timeoutSignal.aborted && caller?.aborted !== true,
      cleanup: () => {},
    }
  }
  const controller = new AbortController()
  let fired = false
  const timer = setTimeout(() => {
    fired = true
    controller.abort()
  }, ms)
  const onCallerAbort = (): void => controller.abort(caller?.reason)
  if (caller !== undefined) {
    if (caller.aborted) controller.abort(caller.reason)
    else caller.addEventListener('abort', onCallerAbort, { once: true })
  }
  return {
    signal: controller.signal,
    timedOut: () => fired,
    cleanup: () => {
      clearTimeout(timer)
      caller?.removeEventListener('abort', onCallerAbort)
    },
  }
}

/**
 * Race one stream step (the fetch establishment, or one `reader.read()`)
 * against an idle deadline. Any chunk — data or heartbeat comment —
 * resolves the read and re-arms the window on the next iteration, so a
 * live stream is never killed by the budget it is still spending; only
 * silence trips this. Expiry surfaces as a deadline-flagged 504 (our own
 * budget, not a proven-dead link), matching `call()`'s deadline errors.
 */
/**
 * Abort plumbing for one streamed fetch: forwards the caller's abort into
 * a controller the idle deadline can also fire, so an expiry cancels the
 * underlying fetch instead of merely abandoning the read (D2-09).
 */
function streamAbortController(caller: AbortSignal | undefined): { signal: AbortSignal; abort: () => void; forget: () => void } {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(caller?.reason)
  if (caller?.aborted) controller.abort(caller.reason)
  else caller?.addEventListener('abort', onAbort, { once: true })
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    forget: () => caller?.removeEventListener('abort', onAbort),
  }
}

async function withStreamIdleDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const failure = new RemoteApiError(504, `execStream timed out after ${timeoutSeconds(ms)} without data or a heartbeat`)
          failure.deadline = true
          reject(failure)
        }, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The host alias THIS request is about (audit S-07).
 *
 * A failure used to be noted against the VISIBLE workspace's alias, so a
 * dead host B painted host A's chip red (and downgraded A's editor to
 * read-only) while B itself looked healthy. The request's own alias wins:
 * the `?alias=` query where the wrapper puts it there (metrics, ports,
 * deploy status), else the JSON body's top-level `alias` field (files,
 * exec, archive, git — every wrapper that carries one sends it there).
 * A request that names no alias (host/workspace listings, session-scoped
 * changes reads) keeps the old behaviour and falls back to the active
 * alias, so purely local polls still paint the chip they belong to.
 *
 * Resolved only on the failure path, so the JSON parse costs nothing on
 * the happy path. `connection.ts` already keys its views by alias: noting
 * B while A is visible records B's error without touching A's snapshot,
 * and switching to B surfaces it.
 */
function requestAliasOf(path: string, init?: RequestInit): string {
  try {
    const alias = new URL(path, 'http://localhost').searchParams.get('alias')
    if (alias !== null && alias !== '') return alias
  } catch {
    // An unparseable path names no alias in its query; the body may still.
  }
  const body = init?.body
  if (typeof body === 'string' && body.trim() !== '') {
    try {
      const parsed = JSON.parse(body) as { alias?: unknown } | null
      if (typeof parsed?.alias === 'string' && parsed.alias !== '') return parsed.alias
    } catch {
      // A non-JSON body names no alias.
    }
  }
  return activeConnectionAlias()
}

async function call<T>(path: string, init?: RequestInit, opts?: RequestOptions): Promise<T> {
  // The signal both takes a queued background request out and cancels the fetch
  // itself; an `init.signal` from the caller counts the same way when no
  // explicit one is given. A client-side deadline (explicit `timeoutMs`, else
  // the foreground tier) is combined with it so no single foreground request
  // can hold the gate for a whole server budget (see `foregroundDeadlineMs`).
  const callerSignal = opts?.signal ?? init?.signal ?? undefined
  const explicitMs = opts?.timeoutMs
  const deadlineMs = explicitMs !== undefined && Number.isFinite(explicitMs) && explicitMs > 0
    ? explicitMs
    : opts?.background === true ? undefined : foregroundDeadlineMs(path)
  const deadline = deadlineMs === undefined ? undefined : withDeadlineSignal(callerSignal, deadlineMs)
  const signal = deadline?.signal ?? callerSignal
  const send = (): Promise<Response> => fetch(path, {
    ...init,
    ...(signal === undefined ? {} : { signal }),
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const deadlineError = (): RemoteApiError => {
    const failure = new RemoteApiError(504, `request timed out after ${timeoutSeconds(deadlineMs ?? 0)} (${path.split('?')[0]})`)
    failure.deadline = true
    return failure
  }
  let res: Response
  try {
    res = opts?.background === true
      ? await requestGate.runBackground(send, signal)
      : await requestGate.runForeground(send)
  } catch (error) {
    deadline?.cleanup()
    // OUR deadline fired (not a caller cancel): say so readably instead of
    // leaking a bare `AbortError`/`TimeoutError`, and flag it `deadline` so
    // classification keeps the chip green — the link was never proven bad,
    // one request merely outwaited its client budget.
    if (deadline !== undefined && deadlineMs !== undefined && deadline.timedOut()) {
      throw deadlineError()
    }
    throw error
  }
  let data: unknown = null
  try {
    // The deadline stays armed until the BODY has arrived: headers can beat
    // the budget while the payload stalls, and the manual composition's
    // timer must not be disarmed at header time (nor may a body abort fall
    // through to a silent `null` success below).
    data = await res.json()
  } catch (error) {
    if (deadline !== undefined && deadline.timedOut()) {
      throw deadlineError()
    }
    if (callerSignal?.aborted === true) throw error
    // Fall through to the status check with a generic message.
  } finally {
    deadline?.cleanup()
  }
  if (!res.ok) {
    const body = typeof data === 'object' && data !== null
      ? data as { error?: unknown; code?: unknown; conflict?: unknown }
      : undefined
    const rawMessage = typeof body?.error === 'string' ? body.error : `request failed: HTTP ${res.status}`
    // S-34: the one refusal that is the security fence, not a failure.
    const fenced = loopbackFenceMessage(res.status, typeof body?.error === 'string' ? body.error : undefined)
    const message = fenced ?? rawMessage
    const failure = new RemoteApiError(res.status, message)
    if (fenced !== undefined) {
      failure.detail = rawMessage
      console.debug('[dsh-remote-vs] remote access refused by the loopback fence:', rawMessage)
    }
    if (body?.code === 'deadline') failure.deadline = true
    // A refused save is not a link failure: keep its payload so the caller can
    // ask the user what to do with the current version.
    if (body?.code === 'conflict' && isWriteConflict(body.conflict)) failure.conflict = body.conflict
    // Classify the ERROR (not its text): the deadline flag has to be seen here,
    // or a slow request is mistaken for a dead link.
    if (isConnectionFailure(failure)) {
      failure.transport = true
      // Was the link already known to be down? The FIRST failure keeps its raw
      // diagnostic (that is how the user learns WHY); every later failure is a
      // repeat — the chip already explains it, so surfaces get one short
      // sentence instead of another ssh2 string. The raw text stays on the
      // console for anyone debugging the host.
      // Judge the repeat against the REQUEST's alias, not the visible
      // one: B's first failure keeps its raw diagnostic even when A is
      // already known-down, and only B's own repeats are shortened.
      const requestAlias = requestAliasOf(path, init)
      const repeat = connectionStateOf(requestAlias) === 'error'
      noteConnectionFailure(requestAlias, failure)
      if (repeat) {
        console.debug('[dsh-remote-vs] transport error:', message)
        // Translated at throw time (not module load): the message follows the
        // language the page is in when the failure happens.
        const localized = new RemoteApiError(res.status, makeT(detectLang())('connection.actionFailed'))
        localized.transport = true
        throw localized
      }
      throw failure
    }
    throw failure
  }
  // One-shot Host notices (an automatic helper push that THIS request
  // triggered) ride the response; render them here so the surface that needed
  // the helper reports it without the user opening Settings.
  dispatchHostNotices(data)
  return data as T
}

function post<T>(path: string, body: unknown, opts?: RequestOptions): Promise<T> {
  return call<T>(path, { method: 'POST', body: JSON.stringify(body ?? {}) }, opts)
}

/** Raise a friendly git error for a failed exec result. */
function throwIfGitFailed(r: RemoteExecResult, timeoutMs: number): void {
  if (r.success) return
  if (r.timedOut) {
    const timedOut = new RemoteApiError(502, `git timed out after ${timeoutSeconds(timeoutMs)} (big/slow repo — retry, it may be warm now; raise gitTimeoutMs in the plugin settings)`)
    // A command budget, not a link failure (the exec route reports a timeout as
    // a result, never as a transport error).
    timedOut.deadline = true
    throw timedOut
  }
  const friendly = gitFailed(r.stderr)
  throw new RemoteApiError(502, friendly ?? (r.stderr.trim() || r.error || `git failed [exit code: ${r.exitCode}]`))
}

/** Query for one remote terminal socket. */
export interface TerminalSocketQuery {
  alias?: string
  session?: string
  cols: number
  rows: number
}

/**
 * Origin the remote terminal socket dials.
 *
 * `dsh web` serves the app from the Host itself, so `location` already names the
 * Host. DSH Desktop serves the app from `dsh-app://app` and forwards HTTP to its
 * own loopback Host, publishing that Host's origin as
 * `__DSH_TRANSPORT__.streamBaseUrl` (the shell also attaches the Host cookie to
 * `ws://127.0.0.1/*` handshakes). Prefer a published origin; without one keep
 * the page origin, which is exactly the pre-Desktop behaviour.
 */
export function terminalSocketBase(): string {
  const transport = (globalThis as unknown as { __DSH_TRANSPORT__?: { streamBaseUrl?: unknown } }).__DSH_TRANSPORT__
  const published = transport?.streamBaseUrl
  if (typeof published === 'string' && /^https?:\/\//i.test(published)) return published
  return `${location.protocol}//${location.host}`
}

/** Absolute socket URL for one remote terminal, resolved against `base`. */
export function terminalSocketUrl(params: TerminalSocketQuery, base = terminalSocketBase()): string {
  const url = new URL(REMOTE_API.terminal, base)
  if (url.protocol === 'http:') url.protocol = 'ws:'
  else if (url.protocol === 'https:') url.protocol = 'wss:'
  if (params.alias !== undefined) url.searchParams.set('alias', params.alias)
  if (params.session !== undefined) url.searchParams.set('session', params.session)
  url.searchParams.set('cols', String(params.cols))
  url.searchParams.set('rows', String(params.rows))
  return url.toString()
}

/**
 * Effective remote timeouts (see `src/timeouts.ts`).
 *
 * Module state on purpose: the numbers come from the Host's workspaces answer
 * (a `volatile()` config edit) and every git/read call site reads them at call
 * time, so a settings change applies to the next command without any remount.
 * Before the first answer — or against an older Host that omits the field —
 * the shared defaults stand, and they are the RAISED ones, so a big repository
 * no longer dies at the old 45 s client deadline.
 */
let effectiveTimeouts: RemoteTimeouts = DEFAULT_TIMEOUTS

/** Apply the Host-provided pair (clamped; a malformed answer keeps defaults). */
export function configureTimeouts(value: unknown): RemoteTimeouts {
  effectiveTimeouts = normalizeTimeouts(value)
  return effectiveTimeouts
}

/** Current per-git-command timeout in milliseconds. */
export function gitTimeoutMs(): number {
  return effectiveTimeouts.gitMs
}

/** Current per-file-read timeout in milliseconds. */
export function fileReadTimeoutMs(): number {
  return effectiveTimeouts.readMs
}

/** Progress of one upload, in bytes as the browser reports them. */
export interface UploadProgress {
  loaded: number
  total: number
}

/**
 * Upload one file's bytes to an absolute remote path.
 *
 * XHR rather than `fetch`: only XHR reports UPLOAD progress, and a drag & drop
 * of a large file with no feedback is indistinguishable from a hang (the same
 * lesson the git timeouts taught). The body is the raw bytes — the host route
 * streams them into SFTP, so neither side buffers the whole file.
 *
 * @param options.alias - host alias.
 * @param options.path - absolute remote destination path.
 * @param options.blob - the file to send.
 * @param options.overwrite - replace an existing file (the route answers 409
 *   with `status === 409` otherwise, which the caller resolves per batch).
 * @param options.signal - cancels the transfer.
 * @param options.onProgress - called as the browser flushes body bytes.
 * @returns the byte count the host wrote.
 */
export function uploadFile(options: {
  alias: string
  path: string
  blob: Blob
  overwrite?: boolean
  signal?: AbortSignal
  onProgress?: (progress: UploadProgress) => void
}): Promise<{ size: number }> {
  return new Promise<{ size: number }>((resolve, reject) => {
    const query = new URLSearchParams({ alias: options.alias, path: options.path })
    if (options.overwrite === true) query.set('overwrite', '1')
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${REMOTE_API.upload}?${query.toString()}`)
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        reject(new RemoteApiError(0, 'upload cancelled'))
        return
      }
      options.signal.addEventListener('abort', () => xhr.abort(), { once: true })
    }
    if (options.onProgress !== undefined) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) options.onProgress?.({ loaded: event.loaded, total: event.total })
      }
    }
    xhr.onload = () => {
      let body: unknown = null
      try {
        body = JSON.parse(xhr.responseText)
      } catch {
        // Keep the status-based message below.
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        // The bytes are on the remote host now: the quick-open index is stale.
        noteRemoteWrite()
        // One-shot Host notices ride this JSON body exactly like call()
        // responses (D3-10): consuming them server-side without showing
        // them would silently eat e.g. a helper-push toast.
        dispatchHostNotices(body)
        const size = typeof body === 'object' && body !== null && typeof (body as { size?: unknown }).size === 'number'
          ? (body as { size: number }).size
          : options.blob.size
        resolve({ size })
        return
      }
      const rawError = typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : undefined
      // Same fence, same readable answer as the JSON path above (S-34).
      const fenced = loopbackFenceMessage(xhr.status, rawError)
      const failure = new RemoteApiError(xhr.status, fenced ?? (rawError ?? `upload failed: HTTP ${xhr.status}`))
      if (fenced !== undefined) {
        failure.detail = rawError
        console.debug('[dsh-remote-vs] remote access refused by the loopback fence:', rawError)
      }
      // Same honesty as call(): a deadline keeps its flag (chip stays green)
      // and a transport failure is noted against THIS upload's alias (S-07
      // follow-up; XHR cannot go through call()).
      if (typeof body === 'object' && body !== null && (body as { code?: unknown }).code === 'deadline') failure.deadline = true
      if (isConnectionFailure(failure)) {
        failure.transport = true
        const repeat = connectionStateOf(options.alias) === 'error'
        noteConnectionFailure(options.alias, failure)
        if (repeat) {
          console.debug('[dsh-remote-vs] transport error:', failure.message)
          const localized = new RemoteApiError(xhr.status, makeT(detectLang())('connection.actionFailed'))
          localized.transport = true
          reject(localized)
          return
        }
      }
      reject(failure)
    }
    xhr.onerror = () => {
      // Same attribution as the onload transport path above (rb-fu N2):
      // a network-layer failure is a link failure against THIS upload's
      // alias — flagged transport, noted on that alias, and shortened
      // to the localized sentence on repeats. A bare rejection here used
      // to leave the chip green and the editor editable over a dead link.
      const failure = new RemoteApiError(0, 'upload failed: connection error')
      failure.transport = true
      const repeat = connectionStateOf(options.alias) === 'error'
      noteConnectionFailure(options.alias, failure)
      if (repeat) {
        console.debug('[dsh-remote-vs] transport error:', failure.message)
        const localized = new RemoteApiError(0, makeT(detectLang())('connection.actionFailed'))
        localized.transport = true
        reject(localized)
        return
      }
      reject(failure)
    }
    xhr.onabort = () => reject(new RemoteApiError(0, 'upload cancelled'))
    xhr.send(options.blob)
  })
}

export interface HostForm {
  alias: string
  host: string
  port: number
  user: string
  auth: { kind: 'key' | 'password'; keyPath?: string; passphrase?: string; password?: string }
  description?: string
  tags?: string[]
  /**
   * How this host reaches the network (see `RemoteHostProxySetting`).
   *
   * Absent means "no opinion": a create then keeps the profile default, and an
   * update keeps whatever the host already had — which is what makes the field
   * backward compatible with a Host that never heard of it.
   */
  proxy?: RemoteHostProxySetting
}

export interface PushReportView {
  alias: string
  probe: RemoteProbe
  action: 'pushed' | 'skipped-same' | 'failed'
  detail: string
}

/**
 * How many remote WRITES this client session has issued.
 *
 * The quick-open file index is memory-only, so it has no filesystem watcher to
 * tell it the tree changed; a write is the only signal there is. A counter is
 * the smallest possible coupling: the writer does not know who caches, and a
 * reader compares the number it saw when it built (see `quickopen-model.ts`) — a
 * mismatch means rebuild.
 *
 * Bumped when the write actually LANDED (a rejected or conflicted write changed
 * nothing and must not cost a rebuild), which is why the call sites sit on the
 * success path.
 *
 * What bumps it:
 * - the panel's own file writes: `fileOp.write/mkdir/rm/rename` and uploads;
 * - the SCM verbs that change the WORKING TREE, detected in {@link execChangesWorktree}
 *   because those commands are built and issued outside this module
 *   (`scm/actions.ts`): discard (`restore` / `clean -fd`, which deletes untracked
 *   files), branch switches (`checkout` / `switch`), `reset`, `stash apply|pop`,
 *   patch/merge verbs and `pull`.
 *
 * Known boundary (deliberate, not an oversight): writes that do not come through
 * either of those paths — a command typed in the remote terminal, or one the
 * model runs through its own tooling — are invisible here. They are picked up on
 * the next panel write, the next SCM worktree verb, or a page reload.
 */
let remoteWriteSeq = 0

/** Record one landed remote write (see {@link remoteWriteSequence}). */
export function noteRemoteWrite(): void {
  remoteWriteSeq += 1
}

/** The counter a cached listing must match to still be considered fresh. */
export function remoteWriteSequence(): number {
  return remoteWriteSeq
}

/**
 * Git verbs that change the WORKING TREE, so a file index built before them may
 * list paths that no longer exist (or miss ones that now do).
 *
 * Deliberately narrow, and it reads the INDEX-ONLY variants out on purpose:
 * - `restore --staged` (unstage) and `apply --cached` (stage a hunk) touch the
 *   index only, so the file set is unchanged — invalidating on those would
 *   rebuild the index after every stage click;
 * - `stash drop` and `git branch -d` leave the worktree alone;
 * - read verbs (`status`, `log`, `diff`, `show`, `rev-parse`, `stash list`,
 *   `ls-files`, …) run constantly.
 * What DOES invalidate: discards (`restore`/`clean -fd`, which deletes untracked
 * files), branch switches (`checkout`/`switch`), `reset`, `stash` apply/pop and
 * `stash push`/`save`, patch/merge verbs (`apply` without `--cached`, `am`,
 * `merge`, `rebase`, `cherry-pick`, `revert`) and `pull`.
 */
const WORKTREE_WRITE_COMMAND =
  /\bgit\b[^\n]*?\s(?:restore(?!\s+--staged)|clean|checkout|switch|reset|merge|rebase|cherry-pick|revert|pull|am|apply(?!\s+--(?:cached|index))|stash\s+(?:apply|pop|push|save))\b/

/**
 * Does this remote command change the working tree?
 *
 * Exported so the gate can drive it directly: the SCM verbs do not pass through
 * `api.fileOp`, so this predicate is the only thing that makes discard/checkout/
 * stash invalidate the quick-open index at all.
 */
export function execChangesWorktree(command: string): boolean {
  return WORKTREE_WRITE_COMMAND.test(command)
}

/** Bump the counter for one landed command that changed the working tree. */
function afterRemoteCommand(command: string): void {
  if (execChangesWorktree(command)) noteRemoteWrite()
}

/** Promise helper: bump the counter when a write request resolved. */
function afterRemoteWrite<T>(value: T): T {
  noteRemoteWrite()
  return value
}

/**
 * Which HOST channel budget a command spends (see `api.exec`).
 *
 * The host keeps three budgets on the shared connection: the default exec one,
 * `network` for `git fetch/pull/push/sync` (they can hold a channel for the whole
 * 20-minute network timeout) and `git` for git commands — the reads
 * (`git status/diff/log` and the ledger's scans, 300 s by default) and the local
 * writes (commit / stage / discard / branch verbs). Both of those used to park an
 * exec slot for minutes, which is what starved the monitor, the process panel and
 * the agent tools.
 */
export type ExecLane = 'exec' | 'network' | 'git'

export const api = {
  // -- hosts
  getHosts: () => call<{ hosts: RemoteHostSummary[] }>(REMOTE_API.hosts).then(r => r.hosts),
  createHost: (payload: HostForm) =>
    call<{ host: RemoteHostSummary }>(REMOTE_API.hosts, { method: 'POST', body: JSON.stringify(payload) }).then(r => r.host),
  updateHost: (alias: string, patch: Partial<HostForm>) =>
    call<{ host: RemoteHostSummary }>(`${REMOTE_API.hosts}?alias=${encodeURIComponent(alias)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }).then(r => r.host),
  deleteHost: (alias: string) =>
    call<{ ok: boolean }>(`${REMOTE_API.hosts}?alias=${encodeURIComponent(alias)}`, { method: 'DELETE' }),
  /**
   * Explicitly trust a changed host key after the user checked the new
   * fingerprint (S-01). The Host only accepts `changed` issues whose `now`
   * matches this fingerprint; corrupt/unreadable pins are refused there.
   */
  acceptHostKey: (alias: string, fingerprint: string) =>
    post<{ ok: boolean }>(REMOTE_API.hostKey, { alias, accept: true, fingerprint }),
  testHost: (alias: string, opts?: RequestOptions) =>
    post<{ ok: boolean; error?: string; durationMs: number }>(REMOTE_API.test, { alias }, opts),
  /** Per-alias SSH connection health (Host pool's view; this is a local poll). */
  connectionStatus: () => call<{ connections: RemoteConnectionStatus[] }>(REMOTE_API.status).then(r => r.connections),
  bootstrap: (alias: string) => post<{ alias: string; keyPath: string; flipped: boolean; detail: string }>(REMOTE_API.keygen, { alias }),
  // -- files
  fileOp: {
    list: (alias: string, path: string) =>
      post<{ entries: RemoteFileEntry[] }>(REMOTE_API.files, { op: 'list', alias, path }).then(r => r.entries),
    stat: (alias: string, path: string) =>
      post<{ entry: RemoteFileEntry }>(REMOTE_API.files, { op: 'stat', alias, path }).then(r => r.entry),
    // The editor read path's client budget (S-10, arithmetic in S-14): the
    // configured read budget PLUS the slot queue, a cold dial and the SFTP
    // session open, passed explicitly so the default foreground tier can never
    // shorten it below the server's read budget.
    read: (alias: string, path: string) => post<RemoteRead>(
      REMOTE_API.files,
      { op: 'read', alias, path },
      { timeoutMs: sftpClientDeadlineMs(fileReadTimeoutMs()) },
    ),
    /**
     * Write one file, optionally guarded by the version it was based on.
     *
     * `guard` is the save-conflict lock: the Host refuses (409, `code:
     * 'conflict'`) when the remote file no longer matches, and the caller gets a
     * `RemoteApiError` carrying `conflict`. Omitting it keeps the old
     * unconditional write, which is what every programmatic caller wants.
     */
    write: (alias: string, path: string, content: string, guard?: { expectMtime?: number; expectSize?: number }) =>
      post<RemoteWriteResult>(REMOTE_API.files, {
        op: 'write',
        alias,
        path,
        content,
        encoding: 'utf8',
        ...(guard ?? {}),
      }, { timeoutMs: FILE_WRITE_CLIENT_DEADLINE_MS }).then(afterRemoteWrite),
    mkdir: (alias: string, path: string) =>
      post<{ ok: boolean }>(REMOTE_API.files, { op: 'mkdir', alias, path }).then(afterRemoteWrite),
    rm: (alias: string, path: string, recursive: boolean) =>
      post<{ ok: boolean }>(REMOTE_API.files, { op: 'rm', alias, path, recursive }).then(afterRemoteWrite),
    rename: (alias: string, from: string, to: string) =>
      post<{ ok: boolean }>(REMOTE_API.files, { op: 'rename', alias, from, to }).then(afterRemoteWrite),
  },
  /**
   * Compress a selection into one `.tar.gz`, on the remote host.
   *
   * The archive lands beside the selection and never replaces an existing file:
   * the host picks a free name (`x (1).tar.gz`) and answers with it, so the
   * caller never has to guess where the result went.
   */
  compress: (alias: string, paths: string[] | string) => {
    const body = typeof paths === 'string' ? { path: paths } : { paths }
    return post<{ ok: true; archive: string }>(REMOTE_API.archive, { op: 'compress', alias, ...body }, { timeoutMs: ARCHIVE_CLIENT_DEADLINE_MS })
      .then(afterRemoteWrite)
  },
  /**
   * Extract one `.tar.gz` into a directory beside it.
   *
   * The host ALWAYS derives the destination from the archive name (see
   * `extractDirOf`), which keeps a foreign archive from scattering its members
   * over the current directory. `confirm` is sent only after the user agreed
   * to write into an existing REAL directory: the host re-inspects the
   * destination on that request too, answers 409 `confirm-required` without
   * the flag, and refuses a symlink outright.
   */
  extract: (alias: string, path: string, options: { confirm?: boolean } = {}) =>
    post<{ ok: true; into: string }>(
      REMOTE_API.archive,
      { op: 'extract', alias, path, ...(options.confirm === true ? { confirm: true } : {}) },
      { timeoutMs: ARCHIVE_CLIENT_DEADLINE_MS },
    ).then(afterRemoteWrite),
  /**
   * Where `extract` WOULD put this archive, without extracting it.
   *
   * The confirmation prompt has to name the real destination, and the client
   * cannot derive that itself without a second copy of the host's rules — which
   * drifts on edge names and asks about one directory while extracting into
   * another (2026-12-02 review, SHOULD).
   */
  extractTarget: (alias: string, path: string) =>
    post<{ ok: true; into: string }>(REMOTE_API.archive, { op: 'extractTarget', alias, path })
      .then(result => result.into),
  /**
   * Copy a selection from the host being shown to a directory on ANOTHER host.
   *
   * The copy runs host-side, remote→remote: the files go straight from one SFTP
   * session to the other, so nothing transits this browser tab and no local disk
   * is involved. The reply names what landed, so a partial batch is reported as
   * a partial batch rather than as success.
   *
   * The route answers with an SSE stream (a cross-host copy of a real tree is a
   * minutes-long operation): `onProgress` receives the live file, byte count and
   * measured rate, and the promise settles on the final frame. Aborting
   * `signal` marks the copy cancelled host-side at its next chunk boundary.
   */
  transfer: (
    payload: {
      sourceAlias: string
      targetAlias: string
      into: string
      sources: Array<{ path: string; isDir: boolean }>
      overwrite?: boolean
    },
    handlers: {
      onProgress?: (progress: RemoteTransferProgress) => void
      signal?: AbortSignal
    } = {},
  ): Promise<RemoteTransferResult> => {
    const run = async (): Promise<RemoteTransferResult> => {
      const response = await requestGate.runForeground(() => fetch(REMOTE_API.transfer, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        ...(handlers.signal === undefined ? {} : { signal: handlers.signal }),
      }))
      if (!response.ok || response.body === null) {
        let message = `request failed: HTTP ${response.status}`
        let rawError: string | undefined
        let code: unknown
        try {
          const data = await response.json() as { error?: unknown; code?: unknown }
          if (typeof data.error === 'string') { message = data.error; rawError = data.error }
          code = data.code
        } catch {
          // Keep the status-based message.
        }
        // Same fence localization as call() (D3-10): this bare fetch used
        // to show the raw loopback refusal where every other path explains it.
        const fenced = loopbackFenceMessage(response.status, rawError)
        const failure = new RemoteApiError(response.status, fenced ?? message)
        if (fenced !== undefined) {
          failure.detail = rawError
          console.debug('[dsh-remote-vs] remote access refused by the loopback fence:', rawError)
        }
        if (code === 'deadline') failure.deadline = true
        throw failure
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let final: RemoteTransferResult | undefined
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const { frames, rest } = takeSseFrames(buffer)
        buffer = rest
        for (const frame of frames) {
          const parsed = parseSseFrame(frame)
          if (parsed === null || typeof parsed !== 'object') continue
          const event = parsed as { t?: unknown }
          if (event.t === 'progress') handlers.onProgress?.(parsed as RemoteTransferProgress)
          else if (event.t === 'done') {
            const { t: _t, ...rest } = parsed as { t: string } & RemoteTransferResult
            final = rest
          } else if (event.t === 'cancelled') {
            // The host stopped the copy because the batch was cancelled: report
            // it as an abort, not as a transport failure (a 500 here would make
            // "I pressed ✕" look like "the plugin broke").
            const abort = new Error('transfer cancelled')
            abort.name = 'AbortError'
            throw abort
          } else if (event.t === 'error') {
            const message = (parsed as { error?: unknown }).error
            throw new RemoteApiError(500, typeof message === 'string' ? message : 'transfer failed')
          }
        }
      }
      if (final === undefined) throw new RemoteApiError(502, 'transfer stream ended without a result')
      return final
    }
    return run().then((result) => {
      // Files landed on the target host, which the explorer may be looking at (a
      // second transfer into the same tree) — same invalidation as any other write.
      if (result.files > 0) noteRemoteWrite()
      return result
    })
  },
  // -- exec
  /**
   * One remote command (`/exec`), foreground unless `opts.background` asks for
   * the git channel. Reads the SCM panel builds stay foreground; the
   * repository-wide walks pass `{ background: true }` (see `scm/actions.ts`).
   *
   * `lane` picks the HOST's channel budget, and it is a separate argument on
   * purpose: `opts` is scheduling (request gate, abort) and never reaches the
   * body, while this one is a body field the pool reads. `'network'` is for
   * `git fetch/pull/push/sync` only — those can hold a channel for 20 minutes and
   * must not spend the slots every other command waits on. Omitted means the
   * shared exec budget, i.e. what all existing callers get.
   *
   * The same `timeoutMs` also bounds the CLIENT wait at that budget + the
   * pre-budget allowance (slot queue, cold dial, setsid probe) + margin (audit
   * S-10/S-14), unless `opts.timeoutMs` already says otherwise — a caller
   * that asked the Host for a long budget (a 300 s git walk, a 20-minute
   * network verb) must not be cut short by the default foreground tier, and a
   * unary abort must never group-kill a command the Host still budgets.
   * Background execs are exempt from the conversion: their client deadline
   * would start counting at ENQUEUE time, before the gate sends them, so a
   * busy foreground could get a queued walk killed by a budget it never
   * started spending.
   */
  exec: (alias: string, command: string, timeoutMs?: number, opts?: RequestOptions, lane?: ExecLane) =>
    post<RemoteExecResult>(
      REMOTE_API.exec,
      {
        alias,
        command,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        // `'exec'` is the host's default, so it is not sent: an older host that
        // knows no `lane` field keeps its pre-existing behaviour either way.
        ...(lane === undefined || lane === 'exec' ? {} : { lane }),
      },
      opts?.timeoutMs !== undefined || timeoutMs === undefined || opts?.background === true
        ? opts
        : { ...opts, timeoutMs: execClientDeadlineMs(timeoutMs) },
    )
      .then((result) => {
        // A worktree-changing git verb (discard / checkout / stash apply …) runs
        // through here rather than `fileOp`, so it is the one place an index
        // cache can learn about it (see `execChangesWorktree`).
        if (result.success) afterRemoteCommand(command)
        return result
      }),
  /**
   * Streaming exec: the network verbs' live log.
   *
   * The route answers as SSE frames; `onData` receives decoded text while the
   * command runs, and the promise settles on the `exit` frame. An aborted
   * `signal` cancels the remote process group on the host side (the route acts
   * on the closed response), so a cancel button can actually stop a push.
   *
   * `lane` marks the HOST budget exactly like `api.exec`'s fifth argument
   * (`'network'` for fetch/pull/push, `'git'` for git commands). It is a body
   * field, kept in this handlers bag because that bag IS the options object this
   * call already has (a fifth positional would read as `timeoutMs`). The older
   * `network: true` spelling is still accepted and means `lane: 'network'`, so a
   * caller written before the third budget keeps working.
   */
  execStream: async (
    alias: string,
    command: string,
    timeoutMs: number,
    handlers: {
      onData?: (stream: 'out' | 'err', text: string) => void
      signal?: AbortSignal
      lane?: ExecLane
      /** @deprecated use `lane: 'network'` */
      network?: boolean
    },
  ): Promise<RemoteExecResult> => {
    const lane = handlers.lane ?? (handlers.network === true ? 'network' : undefined)
    // A USER-initiated verb (fetch/pull/push, its own live panel), so it is
    // foreground — but only the RESPONSE ESTABLISHMENT is claimed: the SSE body
    // streams for minutes, and holding the foreground counter for that long
    // would starve every background git read (and make the panel's own refresh
    // wait for itself).
    const streamAbort = streamAbortController(handlers.signal)
    const forgetCaller = (): void => streamAbort.forget()
    let response: Response
    try {
      // Establishment: padded exec deadline. Body: heartbeat-aware idle (D2-09).
      response = await withStreamIdleDeadline(requestGate.runForeground(() => fetch(REMOTE_API.execStream, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          alias,
          command,
          timeoutMs,
          ...(lane === undefined || lane === 'exec' ? {} : { lane }),
        }),
        signal: streamAbort.signal,
      })), execClientDeadlineMs(timeoutMs))
    } catch (error) {
      forgetCaller()
      streamAbort.abort()
      throw error
    }
    if (!response.ok || response.body === null) {
      forgetCaller()
      let message = `request failed: HTTP ${response.status}`
      let rawError: string | undefined
      let code: unknown
      try {
        const data = await response.json() as { error?: unknown; code?: unknown }
        if (typeof data.error === 'string') { message = data.error; rawError = data.error }
        code = data.code
      } catch {
        // Keep the status-based message.
      }
      // Same fence localization as call() (D3-10): this bare fetch used to
      // show the raw loopback refusal where every other path explains it.
      const fenced = loopbackFenceMessage(response.status, rawError)
      const failure = new RemoteApiError(response.status, fenced ?? message)
      if (fenced !== undefined) {
        failure.detail = rawError
        console.debug('[dsh-remote-vs] remote access refused by the loopback fence:', rawError)
      }
      if (code === 'deadline') failure.deadline = true
      throw failure
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let exit: Extract<ExecStreamEvent, { t: 'exit' }> | undefined
    let exitTruncated = false
    // D3-08 honesty: past the host's 4 MiB forward cap the tail is DROPPED,
    // so what accumulated is the first 4 MiB — say so in the output itself.
    let truncationNoted = false
    const noteTruncated = (): void => {
      if (truncationNoted) return
      truncationNoted = true
      handlers.onData?.('err', '\n[dsh-remote-vs] output truncated at the host forwarding cap (4 MiB): the rest was dropped \u2014 what you see is the FIRST part, not the tail\n')
    }
    const idleMs = execStreamIdleTimeoutMs(timeoutMs)
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await withStreamIdleDeadline(reader.read(), idleMs)
      } catch (error) {
        forgetCaller()
        if (error instanceof RemoteApiError && error.deadline === true) {
          streamAbort.abort()
          void reader.cancel().catch(() => undefined)
        }
        throw error
      }
      const { done, value } = chunk
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const { frames, rest } = takeSseFrames(buffer)
      buffer = rest
      for (const frame of frames) {
        const payload = parseSseFrame(frame)
        if (payload === null || typeof payload !== 'object') continue
        const event = payload as ExecStreamEvent
        if (event.t === 'out' || event.t === 'err') handlers.onData?.(event.t, event.d)
        // Older hosts never send these; tolerate them structurally (the
        // protocol union lives outside this change's write scope).
        else if ((event as { t: string }).t === 'truncated') noteTruncated()
        else if (event.t === 'exit') {
          exit = event
          exitTruncated = (event as { truncated?: unknown }).truncated === true
          if (exitTruncated) noteTruncated()
        }
      }
    }
    forgetCaller()
    if (exit === undefined) throw new RemoteApiError(502, 'stream ended without an exit frame')
    // The streaming path carries `pull`/`sync`, which merge into the worktree:
    // same invalidation as the unary path above.
    if (exit.success) afterRemoteCommand(command)
    const result: RemoteExecResult & { truncated?: boolean } = {
      success: exit.success,
      exitCode: exit.exitCode,
      timedOut: exit.timedOut,
      stdout: '',
      stderr: '',
      durationMs: exit.durationMs,
      // Runtime-carried past the protocol type (outside this write scope):
      // callers that care can read it structurally today.
      ...(exitTruncated ? { truncated: true } : {}),
      ...(exit.error === undefined ? {} : { error: exit.error }),
    }
    return result
  },
  // -- workspaces
  getWorkspaces: () => call<{ workspaces: RemoteWorkspaceBinding[] } & RemoteRoutingStatus & RemotePluginMeta>(REMOTE_API.workspaces),
  createWorkspace: (payload: { name: string; alias: string; remotePath: string; roots?: string[] }) =>
    call<{ workspace: RemoteWorkspaceBinding; aliasPath: string; aliasRoots?: Record<string, string> }>(REMOTE_API.workspaces, { method: 'POST', body: JSON.stringify(payload) }),
  /** Materialize an unowned alias dir for a remote directory (Edit-workspace dialog flow). */
  materializeRoot: (alias: string, remotePath: string) =>
    call<{ aliasPath: string; dirName: string }>(REMOTE_API.materializeRoot, { method: 'POST', body: JSON.stringify({ alias, remotePath }) }),
  /** Replace a binding's root list (primary first and immutable). */
  updateWorkspaceRoots: (id: string, roots: string[]) =>
    call<{ workspace: RemoteWorkspaceBinding; aliasRoots?: Record<string, string> }>(REMOTE_API.workspaces, { method: 'PATCH', body: JSON.stringify({ id, roots }) }),
  deleteWorkspace: (id: string) =>
    call<{ ok: boolean }>(`${REMOTE_API.workspaces}?id=${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /**
   * Current working directory of one live session, for click resolution.
   *
   * A model quotes files relative to where it actually worked; the workspace
   * root alone misses that (see `remote-file-open-target.ts`). Unknown or
   * non-live sessions answer `undefined` and the caller keeps the root base.
   */
  sessionCwd: (sessionId: string) =>
    call<{ cwd?: string }>(REMOTE_API.sessionCwd, { method: 'POST', body: JSON.stringify({ sessionId }) }),
  /**
   * What one live session changed on its remote host.
   *
   * `list` is cheap — the host already holds the ledger — so the dock polls it;
   * `diff` costs one remote git run per file, so it is fetched only when a file
   * is opened for review.
   */
  changes: {
    /**
     * @param force - `⟳` semantics: tracked scan now AND re-arm the slow new-file
     *   walk (expensive; a deliberate click).
     * @param trackedOnly - "user came back to the page": tracked files now, but the
     *   slow walk keeps its cadence/write-off (see `RemoteChangesListRequest`).
     */
    list: (sessionId: string, force = false, repoSubdir = '', trackedOnly = false) => {
      const body: RemoteChangesListRequest = {
        op: 'list',
        sessionId,
        ...(force ? { force: true } : {}),
        ...(trackedOnly ? { trackedOnly: true } : {}),
        // Always sent, `''` included: omission means "no opinion" to the host,
        // so clearing the SCM repository directory back to the workspace root
        // (`''`) would never reach the ledger and it would stay on the old
        // subdir forever (review SHOULD-2). The host reads `''` as "back to
        // the session root".
        repoSubdir,
      }
      return post<{ summary: RemoteChangesSummary | null }>(REMOTE_API.changes, body)
        .then(r => r.summary ?? null)
    },
    diff: (sessionId: string, path: string, repoSubdir = '') =>
      post<{ diff: RemoteChangesDiff | null }>(REMOTE_API.changes, {
        op: 'diff',
        sessionId,
        path,
        repoSubdir,
      }).then(r => r.diff ?? null),
    /**
     * The same comparison, but against one completed turn's close instead of
     * the session baseline (the panel's 「本轮」 scope).
     *
     * Answers `unavailable` / `stale` (with a reason) instead of hunks when the
     * host has no cached per-turn contents (or no longer retains the named
     * turn), or the file moved on after the turn — the client must fall back
     * to `diff` (session view) rather than paint lines that no longer exist.
     *
     * @param turn - absolute turn number to serve; omitted = the latest
     *   completed turn (an older host simply never sees the field).
     */
    turnDiff: (sessionId: string, path: string, repoSubdir = '', turn?: number) =>
      post<{ diff: RemoteChangesDiff | null }>(REMOTE_API.changes, {
        op: 'turnDiff',
        sessionId,
        path,
        repoSubdir,
        ...(turn === undefined ? {} : { turn }),
      }).then(r => r.diff ?? null),
  },
  // -- routing mode (volatile, persists to the profile patch)
  setRoutingMode: (mode: 'off' | 'shadow' | 'enforce') =>
    post<{ mode: 'off' | 'shadow' | 'enforce' }>(REMOTE_API.routing, { mode }).then((r) => r.mode),
  // -- view preferences (auto-open remote page + its width share)
  getViewSettings: () =>
    call<{ settings: RemoteViewSettings }>(REMOTE_API.viewSettings).then((r) => r.settings),
  /** Flat patch: unknown keys are ignored, unusable values keep the stored one. */
  setViewSettings: (patch: Partial<RemoteViewSettings>) =>
    post<{ settings: RemoteViewSettings }>(REMOTE_API.viewSettings, patch).then((r) => r.settings),
  // -- profile-wide egress default (per-host overrides live on the host rows)
  /**
   * The default egress every `mode: 'inherit'` host follows.
   *
   * Answers the DEFAULTS on a fresh profile (`direct`), and a Host too old to
   * know the route answers 404 — callers treat that as "direct" and keep the
   * per-host form working (see `proxySummary`).
   */
  getProxySettings: () =>
    call<{ settings: RemoteProxySettingsView }>(REMOTE_API.proxySettings).then((r) => r.settings),
  /**
   * Patch the default egress.
   *
   * `target: null` clears the stored endpoint; omitting it keeps the stored one
   * (so flipping to `direct` and back does not lose the address), and an empty
   * password keeps the stored secret — the browser never sees it.
   */
  patchProxySettings: (patch: RemoteProxySettingsPatch) =>
    post<{ settings: RemoteProxySettingsView }>(REMOTE_API.proxySettings, patch).then((r) => r.settings),
  // -- deploy
  deployStatus: (alias: string) =>
    call<{ deploy: RemoteDeployState; helpers: HelperAvailability[] }>(
      `${REMOTE_API.deploy}?alias=${encodeURIComponent(alias)}&view=status`,
    ),
  deployProbe: (alias: string) =>
    call<RemoteProbe>(`${REMOTE_API.deploy}?alias=${encodeURIComponent(alias)}&view=probe`),
  deployPush: (alias: string) => post<PushReportView>(REMOTE_API.deploy, { alias }, { timeoutMs: DEPLOY_PUSH_CLIENT_DEADLINE_MS }),
  // -- importers
  importSshConfig: () => post<ImportReport>(REMOTE_API.importSshConfig, {}),
  importDshSsh: () => post<ImportReport>(REMOTE_API.importDshSsh, {}),
  // -- terminal
  terminalClose: (id: string) => post<{ ok: boolean }>(REMOTE_API.terminalClose, { id }),
  // -- port forwards (the port panel's `ssh -L` tunnels)
  /**
   * Live forwards, narrowed to one host when an alias is given.
   *
   * A purely LOCAL read: the Host already holds the tunnels, so the panel can
   * poll this every few seconds without spending a single remote command.
   */
  forwards: (alias?: string) =>
    call<{ forwards: RemoteForwardState[] }>(
      alias === undefined || alias === ''
        ? REMOTE_API.forwards
        : `${REMOTE_API.forwards}?alias=${encodeURIComponent(alias)}`,
    ).then(r => r.forwards),
  /**
   * Open one forward.
   *
   * 400 = the request is not a valid rule, 409 = the local port is taken, 502 =
   * the tunnel could not be established (a refused `direct-tcpip` included) —
   * all three arrive as a `RemoteApiError` whose `message` is the Host's own
   * explanation, which is what the panel shows.
   */
  startForward: (request: RemoteForwardRequest) =>
    post<{ forward: RemoteForwardState }>(REMOTE_API.forwards, request).then(r => r.forward),
  /** Close one forward by its rule id. */
  stopForward: (id: string) =>
    call<{ ok: boolean }>(`${REMOTE_API.forwards}?id=${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /**
   * One bounded probe of the remote host's listening TCP sockets.
   *
   * Costs one remote exec, so the panel asks rarely; `tool: 'none' | 'unknown'`
   * is an honest "cannot enumerate" answer and must not be rendered as "none
   * found" (see `RemoteListenPortsResult`).
   */
  listenPorts: (alias: string) =>
    call<RemoteListenPortsResult>(`${REMOTE_API.listenPorts}?alias=${encodeURIComponent(alias)}`),
  /** One bounded remote process table (per-host cache on the Host side). */
  processes: (alias: string, refresh = false) =>
    call<RemoteProcessesResult>(`${REMOTE_API.processes}?alias=${encodeURIComponent(alias)}${refresh ? '&refresh=1' : ''}`),
  /** Signal one PID from the latest snapshot; the route rejects unknown PIDs. */
  killProcess: (alias: string, pid: number, signal: 'TERM' | 'KILL') =>
    post<RemoteProcessKillResult>(REMOTE_API.processes, { alias, pid, signal }),
  /**
   * One host's live metrics sample.
   *
   * `refresh` bypasses the Host's few-second reuse window (manual refresh).
   * The route always answers one entry for `alias`; a host that disappeared
   * between the panel's host list and this call is a normal 404.
   */
  hostMetrics: (alias: string, refresh = false) =>
    call<RemoteMetricsResult>(
      `${REMOTE_API.metrics}?alias=${encodeURIComponent(alias)}${refresh ? '&refresh=1' : ''}`,
    ).then((result) => {
      const metrics = result.hosts.find(host => host.alias === alias) ?? result.hosts[0]
      if (metrics === undefined) throw new RemoteApiError(502, `no metrics for ${alias}`)
      return metrics
    }),
  /**
   * Live SSH pool shape of every host (connections, channels, slot occupancy).
   *
   * A purely LOCAL read of the Host's own pool — no remote command rides it, so
   * the monitor page can poll it while a section is open without spending a
   * channel. `undefined` means the Host does not know the route (404, an older
   * plugin): the caller degrades quietly instead of painting an error, the same
   * rule `proc.hostTooOld` follows for the process panel.
   */
  getPoolStats: async (): Promise<RemotePoolStatsResult | undefined> => {
    try {
      return await call<RemotePoolStatsResult>(REMOTE_API.connections)
    } catch (caught) {
      if (caught instanceof RemoteApiError && caught.status === 404) return undefined
      throw caught
    }
  },
  // -- git (over the exec route; parsed in the browser, no host changes)
  // Timeouts come from the effective setting: status/log on a huge cold tree
  // routinely exceed the old fixed 120 s, and the client deadline used to cut
  // in even earlier (see timeouts.ts).
  git: {
    async status(alias: string, path: string): Promise<GitStatus> {
      const timeoutMs = gitTimeoutMs()
      const r = await post<RemoteExecResult>(REMOTE_API.exec, { alias, command: statusCommand(path), timeoutMs }, { timeoutMs: execClientDeadlineMs(timeoutMs) })
      throwIfGitFailed(r, timeoutMs)
      return parseStatus(r.stdout)
    },
    async log(alias: string, path: string, max: number, branch?: string, skip?: number): Promise<GitCommit[]> {
      const timeoutMs = gitTimeoutMs()
      const r = await post<RemoteExecResult>(REMOTE_API.exec, { alias, command: logCommand(path, max, branch, skip), timeoutMs }, { timeoutMs: execClientDeadlineMs(timeoutMs) })
      throwIfGitFailed(r, timeoutMs)
      return parseLog(r.stdout)
    },
    async branches(alias: string, path: string, current: string): Promise<GitBranch[]> {
      const timeoutMs = gitTimeoutMs()
      const r = await post<RemoteExecResult>(REMOTE_API.exec, { alias, command: branchesCommand(path), timeoutMs }, { timeoutMs: execClientDeadlineMs(timeoutMs) })
      throwIfGitFailed(r, timeoutMs)
      return parseBranches(r.stdout, current)
    },
    async show(alias: string, path: string, ref: string): Promise<GitShow> {
      const timeoutMs = gitTimeoutMs()
      const [message, stat] = await Promise.all([
        post<RemoteExecResult>(REMOTE_API.exec, { alias, command: messageCommand(path, ref), timeoutMs }, { timeoutMs: execClientDeadlineMs(timeoutMs) }),
        post<RemoteExecResult>(REMOTE_API.exec, { alias, command: statCommand(path, ref), timeoutMs }, { timeoutMs: execClientDeadlineMs(timeoutMs) }),
      ])
      throwIfGitFailed(message, timeoutMs)
      throwIfGitFailed(stat, timeoutMs)
      return parseShow(ref, message.stdout, stat.stdout)
    },
  },
  // -- terminal socket URL (Desktop resolves it against its published Host origin)
  terminalUrl: (params: TerminalSocketQuery) => terminalSocketUrl(params),
}
