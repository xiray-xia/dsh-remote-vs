/**
 * Persistent ssh2 connection pool: one long-lived connection per host alias,
 * dropped after 30 idle minutes. All remote ops (exec / shell / sftp) ride it.
 *
 * Trust model: host keys are accepted on first use (TOFU) and the fingerprint
 * is persisted in the store (`hostFingerprints`, seeded into `hostKeys` at
 * construction); a CHANGED key for a known host is refused (`hostVerifierFor`
 * returns false, so ssh2 aborts the handshake), logged with both fingerprints,
 * and recorded per alias as a `RemoteHostKeyIssue` so the UI can show was/now
 * and the user can explicitly trust the new key (`POST /api/dsh-remote/hostkey`).
 * Editing a host's DESTINATION (host/port) or deleting it clears the pin
 * (`forget` + the store write), so a re-added alias starts over; a per-host
 * proxy/jump change keeps the pin because the destination did not change
 * (audit S-04).
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import type { Duplex } from 'node:stream'
import { Client, type ClientChannel, type SFTPWrapper } from 'ssh2'
import { CORRUPT_HOST_FINGERPRINT, type RemoteStore, type ResolvedProxy } from './store.ts'
import { openProxySocket, ProxyError, type ProxyConfig, type ProxyFailure } from './proxy.ts'
import { DeadlineError, envTimeoutMs } from './timeouts.ts'
import { CONNECTION_ERROR_RE } from './protocol.ts'
import type {
  EgressInfo,
  RemoteConnectionStatus,
  RemoteExecResult,
  RemoteHostEntry,
  RemoteHostKeyEndpoint,
  RemoteHostKeyIssue,
  RemoteHostPoolStats,
  RemotePoolLane,
  RemotePoolSlots,
} from './protocol.ts'

/**
 * The budget-out type lives in `timeouts.ts` (both halves need it); re-exported
 * here because existing callers and the browse gate import it from the pool.
 */
export { DeadlineError }

/** Idle time after which a pooled connection is closed. */
const IDLE_MS = 30 * 60 * 1000

/**
 * How long a port forward waits for its DEDICATED connection before falling back.
 *
 * The dedicated connection is an optimization, so it must never become the reason
 * a local socket waits: a server that silently DROPS the extra connection (a very
 * common `MaxStartups` symptom) would otherwise cost the whole connect watchdog
 * (45s) per forward channel, with the user staring at a hanging page. Three
 * seconds is plenty for a second handshake to a host that is already reachable
 * (the shared connection is up by definition); past that, use the shared one and
 * let the abandoned dial finish in the background.
 *
 * Override with DSH_REMOTE_VS_FORWARD_BUDGET_MS (milliseconds, >= 10) so the gate
 * does not spend three seconds per case.
 */
const FORWARD_DEDICATED_BUDGET_MS = (() => {
  const raw = Number(process.env.DSH_REMOTE_VS_FORWARD_BUDGET_MS)
  return Number.isFinite(raw) && raw >= 10 ? raw : 3_000
})()

/**
 * How long a refused/timed-out dedicated forward connection is skipped per alias.
 *
 * A browser opens several forward channels per page; retrying the same refused
 * handshake for every one of them is exactly the waiting we just removed. One
 * minute covers the burst; `drop(alias)` (host edited/deleted) and a successful
 * dedicated connection clear it immediately.
 */
const FORWARD_DEDICATED_BLOCK_MS = 60_000

/**
 * How long a file operation waits for its DEDICATED SFTP connection before
 * falling back to the shared one.
 *
 * Same argument as {@link FORWARD_DEDICATED_BUDGET_MS}, and it binds harder
 * here: browsing fires one request per folder open (plus a stat per entry), so a
 * server that silently DROPS the extra connection would otherwise stall the
 * explorer for the whole connect watchdog on EVERY click. The dedicated
 * connection is an optimization; it must never be what the user waits on.
 *
 * Override with DSH_REMOTE_VS_SFTP_BUDGET_MS (milliseconds, >= 10).
 */
const SFTP_DEDICATED_BUDGET_MS = (() => {
  const raw = Number(process.env.DSH_REMOTE_VS_SFTP_BUDGET_MS)
  return Number.isFinite(raw) && raw >= 10 ? raw : 3_000
})()

/**
 * How long a refused dedicated SFTP connection is skipped per alias.
 *
 * Without it the fallback would be re-dialed by every browse request — the exact
 * waiting the dedicated budget above just removed. One minute covers a burst of
 * browsing; `drop(alias)` (host edited/deleted) and a successful dedicated
 * connection clear it immediately.
 */
const SFTP_DEDICATED_BLOCK_MS = 60_000

/**
 * How long one MONITOR sample waits for its DEDICATED connection before falling
 * back to the shared one.
 *
 * Same argument as {@link SFTP_DEDICATED_BUDGET_MS}, from the other side of the
 * request: the monitor polls on a timer while the panel is visible, so a server
 * that silently DROPS the extra connection must not make every sample wait out the
 * 45 s connect watchdog — the answer would arrive several poll intervals late and
 * the panel would read "unknown" for a host that is perfectly reachable. Past this
 * budget the probe rides the shared connection, which is exactly the behaviour
 * before the lane existed.
 *
 * Override with DSH_REMOTE_VS_MONITOR_BUDGET_MS (milliseconds, >= 10).
 */
const MONITOR_DEDICATED_BUDGET_MS = (() => {
  const raw = Number(process.env.DSH_REMOTE_VS_MONITOR_BUDGET_MS)
  return Number.isFinite(raw) && raw >= 10 ? raw : 3_000
})()

/**
 * How long a refused dedicated monitor connection is skipped per alias.
 *
 * Without it every poll (5 s by default) would re-dial the refused handshake. One
 * minute covers the burst; `drop(alias)` (host edited/deleted) and a successful
 * dedicated connection clear it immediately.
 */
const MONITOR_DEDICATED_BLOCK_MS = 60_000

/**
 * Channels the DEDICATED monitor connection may run at once.
 *
 * Two, for one concrete pair: the steady probe, plus the replacement started while
 * a probe whose promise was forgotten (`HostMonitor.forget` on a host edit) is
 * still in flight. The sampler's single-flight means a THIRD never happens in
 * practice; the budget is non-blocking for exactly that reason (a forgotten probe
 * must not make the next poll wait `CHANNEL_WAIT_MS`). This budget is NOT part of
 * the shared connection's 9+1 ceiling — it lives on a connection of its own, whose
 * `MaxSessions` (10) it does not share.
 *
 * A sample that FELL BACK to the shared connection does not spend this budget at
 * all: it spends the shared exec table, like any other exec, so the 9+1 ledger
 * stays true (`execMonitor` picks the table from the lane that actually runs).
 */
const MONITOR_CHANNEL_LIMIT = 2

/**
 * Channels the DEDICATED subprocess connection may run at once.
 *
 * Eight, chosen against the server's ten-channel ceiling rather than by taste:
 * every one of these channels is LONG-LIVED (an agent bash process from
 * `p2/ssh-proc.ts`, or a streaming archive download from `routes.ts`), so eight
 * concurrent background commands fit on the dedicated connection while the last
 * two `MaxSessions` slots stay free for the TRANSIENT control channels a cancel
 * needs (the TERM/KILL commands themselves, which ride this same link and must
 * never be refused). They used to spend one of the shared connection's four exec
 * slots for their whole lifetime, so four concurrent background shells filled the
 * budget and every short command (agent tools, the process panel, listening-port
 * enumeration) queued 30 s and answered "host is busy" — even though the shells
 * themselves were healthy.
 *
 * A channel that FELL BACK to the shared connection spends the shared exec
 * table, exactly like the pre-lane behaviour (`execChannel` picks the table from
 * the connection it actually rides), so the 9+1 ledger stays true.
 */
const PROC_CHANNEL_LIMIT = 8

/**
 * How many agent channels may OVERFLOW onto the shared connection at once.
 *
 * The dedicated budget is 8; a full one lets a new channel borrow a shared exec
 * slot instead of queueing (see `execChannel`). The borrow is deliberately
 * CAPPED at two: the shared table holds four exec slots, and the other two must
 * stay free for the short commands the whole lane split exists to protect (agent
 * tools, the process panel, port enumeration). Eight dedicated + two borrowed is
 * the worst case; the third overflow channel waits on the dedicated table rather
 * than turning the original "background jobs starve short commands" defect into a
 * 12-channel version of itself.
 */
const PROC_OVERFLOW_LIMIT = 2

/**
 * How long one subprocess channel waits for its DEDICATED connection before
 * falling back to the shared one.
 *
 * Same argument as {@link MONITOR_DEDICATED_BUDGET_MS}: a server that silently
 * drops the extra connection must not make every agent bash spawn pay the 45 s
 * connect watchdog. Past this budget the channel rides the shared connection,
 * which is the pre-lane behaviour.
 *
 * Override with DSH_REMOTE_VS_PROC_BUDGET_MS (milliseconds, >= 10).
 */
const PROC_DEDICATED_BUDGET_MS = (() => {
  const raw = Number(process.env.DSH_REMOTE_VS_PROC_BUDGET_MS)
  return Number.isFinite(raw) && raw >= 10 ? raw : 3_000
})()

/** How long a refused dedicated subprocess connection is skipped per alias. */
const PROC_DEDICATED_BLOCK_MS = 60_000

/**
 * Connection establishment timeout, including authentication.
 *
 * This was 15s, which is not a handshake budget so much as a CPU budget: on a
 * two-core host running a build, sshd could not complete a PASSWORD exchange
 * inside it, and every call failed with "Timed out while waiting for handshake"
 * while the banner was arriving in 15ms. Key auth fixed the common case (~1s),
 * but a loaded host is still slow enough to be worth headroom.
 *
 * Override with DSH_REMOTE_VS_CONNECT_TIMEOUT_MS (milliseconds, >= 1000;
 * clamped to the shared timeout ceiling so an absurd value cannot overflow
 * ssh2's timers).
 */
const READY_TIMEOUT_MS = (() => {
  // Empty/zero/negative means "not configured" → 45 s, never a 1 s clamp.
  return envTimeoutMs(process.env.DSH_REMOTE_VS_CONNECT_TIMEOUT_MS, 45_000)
})()

/**
 * Extra wall clock on top of `READY_TIMEOUT_MS` for the dial's own watchdog.
 *
 * `readyTimeout` only covers "the socket stays open and the handshake stalls":
 * ssh2 clears it as soon as the socket closes, and it only re-reports a close as
 * an `error` when the SSH banner never arrived (client.js `onDone`). The shape
 * left over is "no event at all", which used to leave the dial promise pending
 * forever and the caller holding a channel slot. Override with
 * DSH_REMOTE_VS_DIAL_GUARD_MS (milliseconds, >= 0); the dial gate keeps its case
 * fast that way.
 */
const DIAL_GUARD_MARGIN_MS = (() => {
  const raw = Number(process.env.DSH_REMOTE_VS_DIAL_GUARD_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : 5_000
})()

/**
 * Default per-stream output cap (stdout/stderr each); overflow truncates with
 * a marker. A caller that legitimately needs more raises it for that ONE call
 * through {@link ExecOptions.maxOutputBytes} (the session-change ledger's
 * base64 reads do — see `readPaths` in `changes/recorder.ts`).
 */
export const OUTPUT_CAP = 2 * 1024 * 1024

/**
 * Wall-clock cap for one SFTP callback body (and for opening the session). SSH
 * gives no request timeout of its own, so a server that never answers would hold
 * the session (and the pooled connection's hold count) open forever — the leak
 * that eventually exhausts the server's channel budget. The timeout rejects so
 * the caller's `finally` still ends the session and releases the connection.
 *
 * Override with DSH_REMOTE_VS_SFTP_TIMEOUT_MS (milliseconds, >= 100) so the
 * session-lifecycle gate can exercise the deadline without waiting a minute.
 */
const SFTP_OP_TIMEOUT_MS = (() => {
  const raw = Number(process.env.DSH_REMOTE_VS_SFTP_TIMEOUT_MS)
  return Number.isFinite(raw) && raw >= 100 ? raw : 60_000
})()

/**
 * No-progress budget for a bulk upload. Deliberately an *idle* timeout rather
 * than a wall clock: the point is to catch a stream that stopped moving, not
 * to give up on a large file that is transferring fine on a slow link.
 * `fastPut` resets it on every chunk via its `step` callback.
 */
const UPLOAD_IDLE_MS = 60_000

/**
 * Marker appended when a stream goes past its cap. The limit is part of the
 * text, so the default (2 MiB) stays byte-identical to the historical marker
 * while a raised cap names itself; readers match the sentence, not a size.
 */
function truncatedMarker(limit: number): string {
  return `\n[... truncated: output exceeded ${formatOutputLimit(limit)} ...]\n`
}

function formatOutputLimit(limit: number): string {
  if (limit >= 1024 * 1024 && limit % (1024 * 1024) === 0) return `${limit / (1024 * 1024)} MiB`
  if (limit >= 1024 && limit % 1024 === 0) return `${limit / 1024} KiB`
  return `${limit} bytes`
}

/** Leading line the session wrapper prints so the timeout can kill its group. */
const PGID_MARKER = 'RV_PID='

/** One-shot `setsid --wait` capability probe (see RemotePool.supportsSetsid). */
const SETSID_PROBE = "setsid --wait sh -c 'exit 7' 2>/dev/null; test $? -eq 7 && echo RV_SETSID=1"
const SETSID_PROBE_MARK = 'RV_SETSID=1'

/** Deadline for the probe and for a group kill; both are one tiny command. */
const CONTROL_TIMEOUT_MS = 15_000

/**
 * Bounded CONTROL (bare) channel lanes, per connection.
 *
 * The bare channels are the pool's own housekeeping: the one-shot `setsid`
 * capability probe, the group kill (TERM/KILL) on timeout/cancel, and the
 * subprocess runtime's `execControl` kill. They are NOT counted against the
 * exec/network/git tables (a kill must never queue behind the channels it is
 * trying to free), so they need their own bound or a burst of simultaneous
 * timeouts opens one channel per timeout and walks the connection past the
 * server's `MaxSessions` (10). A refused channel-open is silent for the kill
 * path, which leaked remote process groups.
 *
 * The bound is derived from the same `MaxSessions` 10 the counted budgets use:
 * - SHARED connection: 9 counted + at most 1 control = 10;
 * - PROC connection: 8 counted + at most 2 controls = 10.
 *
 * The `stats()` channel counter includes these channels, so the arithmetic is
 * also visible at runtime.
 */
const SHARED_CONTROL_LIMIT = 1
const PROC_CONTROL_LIMIT = 2

/**
 * How long a control command waits for the control lane before giving up.
 *
 * Only group kills / `execControl` queue: they must not be refused (a refused
 * kill leaks a remote process group), but waiting forever behind a wedged
 * control channel is no better. Kill commands normally finish in milliseconds;
 * the budget exists so a pathological connection still fails observably instead
 * of hanging the timeout path.
 *
 * Override with DSH_REMOTE_VS_CONTROL_WAIT_MS (milliseconds, >= 10).
 */
const CONTROL_WAIT_MS = (() => {
  const raw = Number(process.env.DSH_REMOTE_VS_CONTROL_WAIT_MS)
  return Number.isFinite(raw) && raw >= 10 ? raw : CONTROL_TIMEOUT_MS
})()

/**
 * How long a killed group gets to report its exit before TERM escalates to
 * KILL. Without the escalation a command that ignores TERM would survive the
 * timeout, which is the leak this kill exists to close (p2/ssh-proc.ts uses
 * the same grace before its own escalation).
 */
const GROUP_KILL_GRACE_MS = 3_000

/**
 * Concurrent EXEC channels the pool opens per alias on the SHARED connection.
 *
 * The server's own `MaxSessions` (10 on the hosts this was measured against) is
 * the real ceiling, and a channel past it is refused HARD — ssh2 reports
 * "administratively prohibited" and nobody retries, so the operation fails in a
 * way that looks like a broken host. Queueing is the readable alternative, which
 * is why every counted channel kind goes through a budget instead.
 *
 * The counting is now honest — every `conn.exec` channel takes a slot on the
 * connection it really rides:
 * - `runExec` (every ordinary command) on this budget;
 * - `execChannel` (the subprocess runtime's long-lived channels, and streaming
 *   archive downloads) on `procSlots`/its own connection — this budget only when
 *   that connection is refused (fallback) or its budget is full and the channel
 *   borrows one of the two overflow slots;
 * - network verbs ({@link NET_CHANNEL_LIMIT}) and git commands
 *   ({@link GIT_CHANNEL_LIMIT}), on their own budgets on the same connection.
 * PTY terminals, port forwards, SFTP sessions and agent subprocesses ride their
 * OWN connections, so they cannot exhaust this allowance at all.
 *
 * **The arithmetic (shared connection, measured `MaxSessions` 10)**:
 * counted channels are exec 4 + network 2 + git 3 = **9**. The tenth session is
 * the pool's own housekeeping (`bare` — the one-shot `setsid` capability probe
 * and the group kill). Those are transient, but they must never be refused,
 * because a refused probe silently degrades the timeout path and a refused kill
 * leaks a remote process. So 9 + 1 is a BOUNDED DESIGN, not spare headroom: a
 * tenth counted channel would put the sum at 10 only as long as nothing
 * transient ever fires — an assumption the pool cannot make. The 1 is enforced
 * by the control lane (`SHARED_CONTROL_LIMIT`): kills queue when it is busy and
 * a probe stands down rather than opening past the ceiling. The proc connection
 * has the same shape: 8 counted + at most 2 control = 10.
 *
 * **Why 4 and not more** — this is a deliberate split of the same nine, not a
 * reduction of it. The field call: "several workspaces / repositories scanning at
 * once" is the common shape, while "an agent running many exec commands at once"
 * is rarer, so one slot moved from exec to the git lane (git 2 → 3) and the
 * network lane stayed at two (push and pull must not serialize). The known cost:
 * exec concurrency drops from five to four, so agent tool commands plus the
 * process panel plus the listening-port enumeration can fill it and the fifth
 * waits — bounded at 30 s with a readable message, and
 * visible as `Shared 4/4 · N queued` in the monitor. If exec turns out to be the
 * real bottleneck, move the slot back; the total must stay 9.
 *
 * The budget is PER CONNECTION, and the pool holds up to six connections per
 * alias, so the other classes (PTY/forward/SFTP/monitor/subprocess) keep their
 * own ceilings.
 */
const CHANNEL_LIMIT = 4

/**
 * Concurrent SFTP sessions on the DEDICATED file connection.
 *
 * Deliberately its own number rather than {@link CHANNEL_LIMIT}: the shared
 * connection's ceiling is tight because three budgets share it with the bounded
 * control lane (1 transient `bare` probe/kill), while the file connection carries
 * nothing but SFTP sessions and has the whole `MaxSessions` (10) to itself. Six is what the transfer
 * measurement landed on (the extra channel windows a download may open), and it is
 * unchanged by the exec/network/git rebalance.
 */
const SFTP_CHANNEL_LIMIT = 6

/**
 * Concurrent NETWORK verbs (`git fetch` / `pull` / `push` / `sync`) per alias.
 *
 * They ride the SHARED connection (no fifth link: the traffic is not the problem,
 * the HOLD TIME is) but get their own budget, because their timeout is measured
 * in minutes — 20 by default. On the exec budget one stuck push pinned one of the
 * exec slots for the whole budget, and a couple of them filled the table: status
 * refreshes, the process panel, the monitor and every agent tool then queued 30 s
 * and failed with "host is busy". With a separate table that can no longer happen.
 *
 * Two is enough for the real concurrency (a push and a pull side by side; `sync`
 * runs its steps sequentially). A third verb waits, and says so in its own words
 * (see `budgetOf`). The full per-connection arithmetic lives on
 * {@link CHANNEL_LIMIT}: exec 4 + network 2 + git 3 = 9 counted, with one session
 * left for the transient `bare` probe/kill via the control lane.
 */
const NET_CHANNEL_LIMIT = 2

/**
 * Concurrent GIT commands (`git status` / `diff` / `log` reads AND the local
 * writes — commit, stage, discard, branch create/rename/delete, merge) per alias.
 *
 * Same argument as the network lane, from the other end of the timeout scale: a
 * big repository's `git status` alone is allowed 300 s by default
 * (`DEFAULT_GIT_TIMEOUT_MS`, up to 30 minutes), and every git command used to
 * hold one of the exec slots for its whole run — while the monitor, the process
 * panel, the ledger's own next scan and every agent tool queued behind it and
 * answered "host is busy" after 30 s.
 *
 * NOTE the lane is "git commands", not "repository reads": the SCM panel sends its
 * local writes (`git commit`, `git add`, `git restore`, branch verbs) here too,
 * because they are git commands with a git timeout. They are fast, and they no
 * longer occupy a slot out of the same few the monitor and the agent tools use.
 *
 * **Why three** (shared connection, measured `MaxSessions` 10):
 * - counted channels: exec 4 + network 2 + git 3 = 9, plus the one session kept
 *   free for the transient `bare` probe/kill — see {@link CHANNEL_LIMIT};
 * - three covers the load the field actually shows: several open workspaces or
 *   repositories scanning at once (each runs a tracked status AND, outside the
 *   client queue, an untracked walk), which is more common than an agent running
 *   many commands at the same instant — hence the extra slot came out of exec;
 * - four would make 10 counted with the probe reserve gone; the surplus channel
 *   past `MaxSessions` is refused HARD by sshd ("administratively prohibited", no
 *   retry) — the exact failure these budgets exist to replace with a bounded
 *   queue. Raising this further means taking the slot from exec again.
 */
const GIT_CHANNEL_LIMIT = 3

/**
 * How long an operation waits for a channel slot before failing. Bounded on
 * purpose: queueing forever behind a peer that never finishes is worse than a
 * readable error that tells the user to retry.
 *
 * Override with DSH_REMOTE_VS_CHANNEL_WAIT_MS (milliseconds, >= 10) so a gate can
 * assert the "busy" message without waiting the production 30 s.
 */
const CHANNEL_WAIT_MS = (() => {
  const raw = Number(process.env.DSH_REMOTE_VS_CHANNEL_WAIT_MS)
  return Number.isFinite(raw) && raw >= 10 ? raw : 30_000
})()

/**
 * Idle time after which the shared BROWSE SFTP session is closed.
 *
 * Browsing is bursty (open a folder, look around, edit for a while, browse
 * again), so a channel that survives only the burst costs one channel-open
 * round trip per burst and saves one per request inside it. Two minutes covers
 * the burst without keeping a channel slot parked for a five-minute pause. The
 * slot it holds is the one a per-request session took, so peak channel usage
 * against the server's MaxSessions does not change; the parked-slot trade-off
 * is spelled out in withBrowseSftp's docstring.
 */
const BROWSE_IDLE_MS = 2 * 60 * 1000

interface Pooled {
  conn: Client
  timer: ReturnType<typeof setTimeout> | undefined
  lastUse: number
  connecting: Promise<Client> | undefined
  /** Live users (channels/sessions); idle eviction only fires at zero. */
  held: number
  /**
   * SSH channels currently open on this connection (see `countChannel`).
   *
   * Tracked separately from `held` on purpose: the two happen to agree for the
   * dedicated PTY/forward/SFTP connections (one hold per channel), but they do
   * NOT for the shared one — a jump tunnel pins the jump host twice for its
   * single channel — and `held` would otherwise be reported as a channel count
   * that is simply wrong. Reported by `stats()`.
   */
  channels: number
  /**
   * The route THIS connection was opened through (set on a successful dial,
   * cleared with the entry). It answers "is this really going through the jump
   * host?" with evidence from the live link instead of the stored config.
   */
  egress?: EgressInfo
}

/**
 * The per-alias BROWSE SFTP session (see `withBrowseSftp`).
 *
 * `active` counts operations in flight; the idle timer only runs at zero.
 * `stale` means an operation hit its deadline, so the channel must not be
 * reused once the current operations drain — a session whose request never
 * answered is not worth trusting, and closing it under a peer still using it
 * would fail that peer instead.
 */
interface BrowseChannel {
  session: SFTPWrapper | undefined
  opening: Promise<SFTPWrapper> | undefined
  active: number
  stale: boolean
  /** This channel holds one channel slot and one connection hold. */
  leased: boolean
  /** The slot lease it was granted (released by identity in evictBrowse). */
  slotGrant: SlotGrant | undefined
  /**
   * Which connection class the lease sits on: the dedicated SFTP connection, or
   * the shared one when its dial was refused (the fallback). The slot table and
   * the hold map follow THIS, so a fallback session is accounted for on the
   * shared connection it really rides — never on both.
   */
  lane: SftpLane
  idle: ReturnType<typeof setTimeout> | undefined
}

/**
 * The two connection classes a file operation can ride.
 *
 * `sftp` is the dedicated connection (its own TCP link, its own channel budget);
 * `shared` is the fallback everything used to ride. The distinction is
 * load-bearing for accounting: hold, slot and health all depend on which one is
 * really in use.
 */
type SftpLane = 'sftp' | 'shared'

/**
 * Whether `error` is a transport-level failure worth showing as a link problem.
 *
 * The texts live in ONE place (`CONNECTION_ERROR_RE` in protocol.ts, audit
 * S-12): the browser applies the same classification locally, and the two
 * halves disagreeing about one message is how a healthy host gets painted
 * red — or a dead link gets missed.
 */
export function isConnectionFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message !== '' && CONNECTION_ERROR_RE.test(message)
}

/**
 * Per-alias connection health, kept OUTSIDE the pooled entry on purpose: a
 * failed dial deletes the entry, and the indicator still has to say why.
 *
 * `idle` is the initial/normal-closed state — the pool is lazy and closes a
 * connection after 30 idle minutes; the next operation dials again, so calling
 * that "disconnected" would make the indicator cry wolf.
 */
interface Health {
  state: 'ok' | 'error' | 'idle'
  okAt?: number
  errorAt?: number
  error?: string
}

/**
 * What the durable store says about one alias's pinned host key.
 *
 * `unreadable` is deliberately distinct from `absent`: only a definite "no pin
 * was ever recorded" may start the TOFU flow (S-03).
 */
type StoredFingerprint =
  | { state: 'pinned'; fingerprint: string }
  | { state: 'absent' }
  | { state: 'unreadable'; error: string }

export interface ExecOptions {
  timeoutMs?: number
  /**
   * Per-stream cap on the accumulated `stdout`/`stderr`, in characters. Omitted
   * (or invalid/zero) means {@link OUTPUT_CAP} (2 MiB). A caller whose command
   * legitimately returns more — the session-change ledger ships file bytes as
   * base64 at 4/3 their size — raises it for THAT call only. Overflow still
   * ends with the ordinary truncation marker, now naming the cap that cut it.
   */
  maxOutputBytes?: number
  /**
   * Live sink for the command's output (the streaming network verbs). Called
   * with already-decoded text so a multi-byte character split across ssh2
   * chunks is never mangled; the accumulated `stdout`/`stderr` on the result
   * keep the same bytes.
   */
  onData?: (stream: 'out' | 'err', text: string) => void
  /**
   * Receives a cancel handle BEFORE any wait (slot queue, setsid probe, cold
   * dial) and again when the channel-level handle is installed. Consumers must
   * accept repeated registrations: keep the latest handle and latch the actual
   * abort so it runs once.
   */
  onCancel?: (cancel: () => void) => void
  /**
   * Internal: send the line exactly as given — no session wrapper, and no group
   * kill when it times out. Only the two commands the pool sends on its own
   * behalf (the setsid probe and the group kill) use it; wrapping those would
   * recurse into the machinery that dispatched them.
   */
  bare?: boolean
  /**
   * Which channel budget this command spends. Omitted means the shared exec
   * budget — every caller that predates the split keeps that behaviour.
   *
   * `'network'` is for `git fetch/pull/push/sync`: those can hold a channel for
   * the whole network timeout (20 minutes by default), so they get
   * {@link NET_CHANNEL_LIMIT} slots of their own instead of eating the exec slots
   * the rest of the app (status polls, monitor, agent tools) depends on.
   *
   * `'git'` is for GIT COMMANDS — the repository reads (`git status/diff/log`, the
   * session ledger's scans) AND the local writes the SCM panel runs (`commit`,
   * `stage`, `discard`, branch verbs, `merge`): a big tree's `git status` is
   * allowed 300 s, so these get {@link GIT_CHANNEL_LIMIT} slots — otherwise one
   * slow command parks an exec slot for minutes and the monitor/process panel/
   * agent tools queue behind it.
   *
   * `'monitor'` is the host-metrics sampler: it rides the DEDICATED monitor
   * connection (with a fallback to the shared one) so a timer-driven probe never
   * queues behind agent commands, and it spends the monitor's own single slot
   * budget (one of its two slots) rather than one of the four exec slots. A sample
   * that falls back spends the SHARED exec budget instead — the budget follows the
   * connection that actually runs the probe.
    */
  lane?: 'exec' | 'network' | 'git' | 'monitor'
}

export interface ShellOptions {
  cols?: number
  rows?: number
}

/**
 * The transport one configured route hands to an ssh2 dial (see `openRoutedSocket`).
 *
 * `sock` is absent for a direct route, where ssh2 dials the target itself. When it
 * IS present ssh2 must be given `{ sock }` and NOT `host`/`port`: supplying both
 * lets ssh2 choose between "dial this host myself" and "ride the tunnel", and the
 * choice is an implementation detail, not a feature.
 *
 * `release` is idempotent and is the OWNER's to call — a proxy socket has to be
 * destroyed and a jump-host tunnel has to close its channel and give the jump
 * host's hold back, or the next dial finds a pinned connection.
 */
export interface RoutedDial {
  sock?: Duplex
  release: () => void
}

export interface SftpOptions {
  /**
   * Wall-clock cap for the callback body. `0` disables it for an operation that
   * is bounded by progress instead (a bulk upload: see putFile); a fixed wall
   * clock there only turns a healthy transfer on a slow link into a timeout.
   * Omitted means the per-operation default. The session-open deadline applies
   * either way, so a server that never answers cannot pin the connection.
   */
  timeoutMs?: number
}

/** One queued operation waiting for a channel slot. */
interface SlotWaiter {
  /** Claimed by whichever acts first, the handover or the timeout. */
  granted: boolean
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | undefined
}

interface Slots {
  /** Slots handed out and not yet given back. */
  active: number
  /** FIFO of operations waiting for one. */
  queue: SlotWaiter[]
}

/**
 * The identity of one channel-slot lease (see `acquireSlot`).
 *
 * `drop()` removes the alias' rows from every budget table and a later operation
 * creates NEW `Slots` objects for the same alias. A release must decrement the
 * object it was granted from — looking the row up by alias at release time is
 * how an old holder's `finally` used to hand a successor's waiter a fifth slot on
 * a four-slot table. The grant carries the table and the row object it came
 * from, so releasing an old grant can only ever touch the old (orphaned) row.
 */
interface SlotGrant {
  alias: string
  slots: Map<string, Slots>
  state: Slots
}

/** One queued control (bare) command waiting for the connection's control lane. */
interface ControlWaiter {
  granted: boolean
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | undefined
}

/**
 * The per-connection control (bare) lane: bounded, separate from every counted
 * channel budget. `active` is the number of bare `conn.exec` channels in flight
 * (setsid probe, group kill, execControl); `queue` holds group kills waiting for
 * one. Only kills queue — a probe stands down instead of waiting.
 */
interface ControlGate {
  active: number
  queue: ControlWaiter[]
}

/**
 * The control lane did not free up within {@link CONTROL_WAIT_MS}.
 *
 * Tagged (rather than matched by message text) because `execControl` must be
 * able to try the OTHER connection's reserved control lane when this one is
 * wedged: a cancel that only warns can leave the remote process group running.
 * A host edit while queued throws a plain `Error` instead — that kill belongs to
 * the OLD host and must not be re-sent down the next endpoint's link.
 */
class ControlLaneBusyError extends Error {}

export class RemotePool {
  private readonly conns = new Map<string, Pooled>()
  /**
   * Dedicated connections for PTY shells (one per alias).
   *
   * Why a SECOND connection instead of a channel on the shared one: ssh2
   * multiplexes channels over ONE TCP connection, and SSH has no per-channel
   * priority or flow control. A large SFTP transfer / git output on that
   * connection therefore delays everything else on it — including the echo of a
   * keystroke — which is exactly the "typing stutters when something else is
   * moving data" report. A terminal gets its own connection, so its bytes never
   * queue behind browse/exec traffic, and shells stop consuming the shared
   * connection's channel budget as well.
   *
   * Cost: one extra SSH handshake per alias the first time a terminal opens,
   * plus one held TCP connection per host with a terminal. `shell()` falls back
   * to the shared connection if this one cannot be established at all, so a host
   * that refuses extra connections still gets a working terminal.
   */
  private readonly shellConns = new Map<string, Pooled>()
  /**
   * Dedicated connections for `ssh -L` port forwards (one per alias).
   *
   * The other half of the same argument: a forwarded channel carries arbitrary
   * TCP (a database, an SSH tunnel, a whole browser page), so it is long-lived
   * and can move a lot of data. Multiplexed onto the shared connection it would
   * queue ahead of exec/SFTP channels (SSH has no per-channel priority), and a
   * remote service that stalls would hold the window `git status` needs. A
   * terminal already gets its own connection (`shellConns`); forward traffic gets
   * its own for exactly the same reason.
   *
   * Cost: one extra handshake per alias that actually receives a forwarded
   * connection, plus one held TCP connection while any of its forward channels is
   * open (the 30-minute idle eviction applies once the last one closes).
   * `forwardOut` falls back to the shared connection when this one cannot be
   * established (e.g. the server refuses extra connections), so a forward never
   * stops working because of it — it only loses the isolation.
   */
  private readonly forwardConns = new Map<string, Pooled>()
  /**
   * Dedicated connections for FILE operations (one per alias).
   *
   * The third instance of the same argument. Browse/read/write/upload/download
   * used to ride the shared connection, which meant a `git status` burst or a
   * long exec could sit in front of a directory refresh (SSH offers no
   * per-channel priority), AND that the shared link's channel budget was shared
   * with file I/O: a few in-flight git/search commands and the explorer could not
   * open a channel at all. A file operation is exactly the traffic a user is
   * watching (a folder must open, a save must land), so it gets its own
   * connection and its own channel budget (`sftpSlots`).
   *
   * Cost: one extra handshake per alias that touches files, plus one held TCP
   * connection while any of its channels is open (the 30-minute idle eviction
   * applies once the last one ends). `acquireSftp` falls back to the
   * shared connection when this one cannot be established — a host that refuses
   * extra connections still serves files, it only loses the isolation.
   */
  private readonly sftpConns = new Map<string, Pooled>()
  /** Aliases whose dedicated-SFTP downgrade was already logged (once per alias). */
  private readonly sftpFallbackNoted = new Set<string>()
  /** alias -> timestamp until which the dedicated SFTP connection is skipped. */
  private readonly sftpBlocked = new Map<string, number>()
  /**
   * Aliases whose file operations are DOWNGRADED right now (sticky until a
   * dedicated connection succeeds again or the host is edited).
   *
   * Purely diagnostic: `stats()` reports it so the monitor page can say "these
   * files are riding the shared connection" instead of leaving the user to
   * wonder why a browse refresh still queues behind git.
   */
  private readonly sftpFallback = new Set<string>()
  /** Aliases whose dedicated-forward downgrade was already logged (once per alias). */
  private readonly forwardFallbackNoted = new Set<string>()
  /** alias -> timestamp until which the dedicated forward connection is skipped. */
  private readonly forwardBlocked = new Map<string, number>()
  /**
   * Dedicated connections for the MONITOR probe (one per alias).
   *
   * The fourth instance of the same argument (PTY / forward / SFTP), with one twist
   * that decides its shape: monitoring is the only caller driven by a CLOCK, so it
   * is the one whose failure mode is visible as "the panel says the host is busy
   * while I am looking at it". The shared connection's exec budget (4) is spent by
   * agent tools and the process panel; a 5 s sampler queued behind four long execs
   * reports that as its own state. A dedicated connection gives the probe its own
   * channel budget and its own TCP window, and — unlike a monitor table on the
   * shared connection — it does not have to take a slot away from exec: the shared
   * link's 9+1 ceiling is untouched, this link has its own `MaxSessions`.
   *
   * Cost: one extra handshake per alias the first time its monitor samples, plus
   * one held TCP connection while the panel is visible (the 30-minute idle
   * eviction applies once the last probe ends). A server that refuses the extra
   * link is not a failure: `acquireMonitor` falls back to the shared connection,
   * exactly like the other dedicated lanes.
   */
  private readonly monitorConns = new Map<string, Pooled>()
  /** Aliases whose dedicated-monitor downgrade was already logged (once per alias). */
  private readonly monitorFallbackNoted = new Set<string>()
  /** alias -> timestamp until which the dedicated monitor connection is skipped. */
  private readonly monitorBlocked = new Map<string, number>()
  /**
   * Aliases whose monitor samples ride the SHARED connection right now.
   *
   * Diagnostic, like `sftpFallback`: the numbers still work, the isolation is
   * gone. `stats()` reports it so the monitor page can say why its own samples
   * are competing with agent commands again instead of leaving the user to
   * wonder why a 5 s timer sometimes arrives 30 s late.
   */
  private readonly monitorFallback = new Set<string>()
  /**
   * Dedicated connections for the SUBPROCESS runtime (one per alias).
   *
   * The fifth instance of the same argument (PTY / forward / SFTP / monitor), and
   * the one with the clearest victim: `execChannel` is the pool's only LONG-LIVED
   * exec channel. An agent bash process or a streaming archive download holds its
   * channel until the command ends, so while it rode the shared connection it also
   * held one of the four exec slots — four background shells and every short
   * command queued 30 s behind them. Their own connection gives these channels
   * their own `MaxSessions` and their own budget, and leaves the shared 9+1
   * ledger for the short commands it was sized for.
   *
   * Cost: one extra handshake per alias the first time the agent runs a shell,
   * plus one held TCP connection while any subprocess channel is open (the
   * 30-minute idle eviction applies once the last one closes). A server that
   * refuses the extra link is not a failure: `acquireProc` falls back to the
   * shared connection and the channel spends the shared exec budget again.
   */
  private readonly procConns = new Map<string, Pooled>()
  /** Aliases whose dedicated-subprocess downgrade was already logged (once per alias). */
  private readonly procFallbackNoted = new Set<string>()
  /** alias -> timestamp until which the dedicated subprocess connection is skipped. */
  private readonly procBlocked = new Map<string, number>()
  /**
   * Aliases whose subprocess channels ride the SHARED connection right now.
   *
   * Diagnostic, like `sftpFallback`: the shells still work, they just compete with
   * short commands again. `stats()` reports it so the monitor page can explain a
   * queue instead of leaving the user to guess.
   */
  private readonly procFallback = new Set<string>()
  /**
   * How many channels of one alias are CURRENTLY borrowing a shared exec slot
   * because the dedicated budget was full (capped at {@link PROC_OVERFLOW_LIMIT}).
   *
   * A counter, not a set: two overflow channels can be open at once, and the
   * third must queue on the dedicated table instead of eating the last shared
   * slots the short commands need.
   */
  private readonly procBorrowed = new Map<string, number>()
  /**
   * Per-alias "the host entry changed" counter, bumped by `drop()`.
   *
   * A monitor dial that is in flight when the host is edited/removed must not
   * write its verdicts (`monitorBlocked` / `monitorFallbackNoted`) back into a
   * host that no longer exists: `drop()` just cleared them, and the "refused"
   * story would be false for the NEXT host under the same alias. The generation
   * captured before the dial is compared on failure.
   */
  private readonly dropGenerations = new Map<string, number>()
  /**
   * TOFU fingerprints (alias -> sha256 base64): seeded from the store's
   * persisted `hostFingerprints` at construction, extended whenever a dial
   * presents an unrecorded key (and persisted back through the store).
   */
  private readonly hostKeys = new Map<string, string>()
  /**
   * Latest host-key refusal per alias, read by the hosts route to show was/now
   * and to gate the explicit trust (`POST /api/dsh-remote/hostkey`).
   *
   * Cleared when the key matches, a first-use key is recorded, or `forget` runs
   * (host edited/removed). A corrupt/unreadable pin stays fail-closed (S-03):
   * it is recorded for the UI but can never be accepted, only repaired.
   */
  private readonly keyIssues = new Map<string, RemoteHostKeyIssue>()
  /** Per-alias `setsid --wait` capability, probed once (see supportsSetsid). */
  private readonly setsidProbes = new Map<string, Promise<boolean>>()
  /**
   * Channel slots of the SHARED connection (see acquireSlot), and of the
   * dedicated SFTP connection.
   *
   * Two tables because the budget is per connection (`MaxSessions` counts
   * channels on one link): a fallback SFTP operation counts against the shared
   * table — the connection it really rides — and never against both.
   */
  private readonly slots = new Map<string, Slots>()
  private readonly sftpSlots = new Map<string, Slots>()
  /**
   * Channel budget of the NETWORK verbs (see {@link NET_CHANNEL_LIMIT}).
   *
   * A third table on the SHARED connection: unlike the SFTP lane this is not about
   * isolating bytes, it is about isolating TIME. A `git push` holds its channel
   * for minutes, and the failure mode it caused — a full exec table, so every
   * status refresh answered "host is busy" after 30 s — came from the two kinds
   * sharing one ceiling.
   */
  private readonly netSlots = new Map<string, Slots>()
  /**
   * Channel budget of the GIT COMMANDS (see {@link GIT_CHANNEL_LIMIT}).
   *
   * A fourth table on the SHARED connection, for the same reason as the network
   * one — hold TIME, not traffic: a `git status` on a big tree may run for
   * minutes, and a git command must not be the reason a monitor sample or an agent
   * tool waits.
   */
  private readonly gitSlots = new Map<string, Slots>()
  /**
   * Channel budget of the MONITOR connection (see {@link MONITOR_CHANNEL_LIMIT}).
   *
   * On its OWN connection, unlike the network/git tables: the shared connection's
   * ceiling is `MaxSessions` 10 and its 9+1 budget is deliberately full, so a
   * monitor table there would have to take a slot from exec. The dedicated
   * connection has its own allowance; this table only bounds the probe itself.
   */
  private readonly monitorSlots = new Map<string, Slots>()
  /**
   * Channel budget of the SUBPROCESS connection (see {@link PROC_CHANNEL_LIMIT}).
   *
   * On its own connection: these are long-lived channels, and the shared
   * connection's four exec slots are exactly what they must stop occupying.
   * A channel that fell back spends the shared table instead, never both.
   */
  private readonly procSlots = new Map<string, Slots>()
  /**
   * Control (bare) lanes keyed by the connection map they bound (see
   * `acquireControl`): the shared connection keeps 9 counted + 1 control, the
   * dedicated subprocess connection 8 + 2. A WeakMap because the connection maps
   * are stable objects owned by this pool.
   */
  private readonly controlGates = new WeakMap<Map<string, Pooled>, Map<string, ControlGate>>()
  /**
   * Holds that outlived their `Pooled` entry (evicted by `drop` or a link close
   * while an operation was in flight), keyed by connection map + alias in the
   * order the entries were evicted. `releaseIn` drains these BEFORE it touches
   * the current entry, so an old holder's `finally` cannot decrement a successor
   * connection's hold count (which used to arm a 30-minute idle timer under a
   * live user). The retired entries are garbage once their count reaches zero.
   */
  private readonly retiredHolds = new WeakMap<Map<string, Pooled>, Map<string, Pooled[]>>()
  /** Per-alias BROWSE SFTP session (see withBrowseSftp). */
  private readonly browsed = new Map<string, BrowseChannel>()
  /** Per-alias connection health for the browser's status chip (see status). */
  private readonly health = new Map<string, Health>()

  constructor(private readonly store: RemoteStore) {
    // Seed the durable TOFU record so a restart (or a second process sharing
    // the store file) still judges a changed key against the first-seen one,
    // instead of trusting whatever the next dial presents. Guarded because
    // gates drive the pool with partial fake stores. A failure here does NOT
    // open a first-use window: every verifier re-reads the pin through
    // `readStoredFingerprint`, and an unreadable store is refused there (S-03).
    try {
      const stored = typeof store.hostFingerprints === 'function' ? store.hostFingerprints() : undefined
      if (stored !== undefined) {
        for (const [alias, fingerprint] of Object.entries(stored)) {
          // A corrupt marker is not a pin: keep it OUT of memory so a fixed
          // store file takes effect on the next dial (the verifier still reads
          // and refuses it until then, per S-03).
          if (fingerprint !== CORRUPT_HOST_FINGERPRINT) this.hostKeys.set(alias, fingerprint)
        }
      }
    } catch {
      // Dials consult the store again and fail closed while it stays unreadable.
    }
  }

  /** Drop one pooled connection (call after host update/delete). */
  drop(alias: string): void {
    // Order matters: the open browse channel must give its slot and hold back
    // while the pooled entry still exists, or the release would be a no-op.
    this.evictBrowse(alias)
    // The host entry can change under an alias, so the capability answer goes
    // with the connection; the next exec probes again.
    this.setsidProbes.delete(alias)
    // All six connections belong to the host: an edit/removal must end all.
    // (A transient error on ONE of them uses `evictFrom` for that map only, so
    // a shared-connection blip does not take live terminals/forwards down with it.)
    this.evictFrom(this.conns, alias)
    this.evictFrom(this.shellConns, alias)
    this.evictFrom(this.forwardConns, alias)
    this.evictFrom(this.sftpConns, alias)
    this.evictFrom(this.monitorConns, alias)
    this.evictFrom(this.procConns, alias)
    // Verdicts about the OLD connection do not survive the host: an edited host
    // (now allowed, or with a new address) must be retried and may be reported.
    this.forwardBlocked.delete(alias)
    this.forwardFallbackNoted.delete(alias)
    this.sftpBlocked.delete(alias)
    this.sftpFallbackNoted.delete(alias)
    this.sftpFallback.delete(alias)
    this.monitorBlocked.delete(alias)
    this.monitorFallbackNoted.delete(alias)
    this.monitorFallback.delete(alias)
    this.procBlocked.delete(alias)
    this.procFallbackNoted.delete(alias)
    this.procFallback.delete(alias)
    this.dropGenerations.set(alias, (this.dropGenerations.get(alias) ?? 0) + 1)
    // Queued slot waiters belong to the old host identity: reject them now
    // instead of leaving them to sit out the full channel-wait window on an
    // orphaned budget row (the generation check in acquireSlot only covers
    // waiters a release happens to grant after the drop).
    for (const table of [this.slots, this.sftpSlots, this.netSlots, this.gitSlots, this.monitorSlots, this.procSlots]) {
      this.rejectSlotWaiters(alias, table)
    }
    // A kill queued for a control lane must not land on the NEXT host under the
    // same alias (the old channel belongs to the old connection): reject it now
    // and drop the old lane row. An in-flight control channel keeps its gate
    // reference and can only decrement that orphaned gate when it ends.
    for (const map of [this.conns, this.shellConns, this.forwardConns, this.sftpConns, this.monitorConns, this.procConns]) {
      this.rejectControlWaiters(alias, map)
    }
    // The old connection's channel budget goes with it too: this call ends the
    // connections, so their in-flight operations can only fail, and a budget row
    // left behind would make the NEXT connection start out looking busy.
    this.slots.delete(alias)
    this.sftpSlots.delete(alias)
    this.netSlots.delete(alias)
    this.gitSlots.delete(alias)
    this.monitorSlots.delete(alias)
    this.procSlots.delete(alias)
    this.procBorrowed.delete(alias)
  }

  /** Close every pooled connection. */
  dispose(): void {
    for (const alias of new Set([
      ...this.conns.keys(),
      ...this.shellConns.keys(),
      ...this.forwardConns.keys(),
      ...this.sftpConns.keys(),
      ...this.monitorConns.keys(),
      ...this.procConns.keys(),
    ])) {
      this.drop(alias)
    }
  }

  /**
   * Forget one alias's connection HEALTH (host edited/removed), not just its
   * connection.
   *
   * `drop` is also the idle eviction path, so it must keep the health record
   * (idle-closed is not an error). Only a host mutation discards what the pool
   * learned about that alias.
   */
  forget(alias: string): void {
    this.drop(alias)
    this.health.delete(alias)
    // The in-memory fingerprint copy goes too, so the next dial re-reads the
    // persisted pin. The PERSISTED pin's lifecycle is the store's alone:
    // `update` clears it only on a destination (host/port) change and `remove`
    // always — clearing it here as well would reopen the first-use window on
    // every cosmetic edit, egress reroute (S-04) and the keygen auth flip
    // against the same host.
    this.hostKeys.delete(alias)
    // A stale refusal must not outlive the host edit that may have fixed it.
    this.keyIssues.delete(alias)
  }

  /** The latest host-key refusal recorded for one alias, if any (audit S-01). */
  hostKeyIssue(alias: string): RemoteHostKeyIssue | undefined {
    return this.keyIssues.get(alias)
  }

  /** Every recorded host-key refusal, keyed by alias (a copy, safe to serialize). */
  hostKeyIssues(): Record<string, RemoteHostKeyIssue> {
    return Object.fromEntries(this.keyIssues)
  }

  /**
   * The ssh2 `hostVerifier` every dial of `alias` shares (pool and helper RPC).
   *
   * Semantics: an unrecorded fingerprint is recorded (memory + store) and
   * accepted (TOFU); the recorded one is accepted; a DIFFERENT one is refused
   * — ssh2 aborts the handshake on `false` — and logged with both fingerprints
   * and the alias. One implementation for both transports is the point: the
   * helper dial must not be able to accept a key the pool would refuse (or
   * vice versa) for the same alias.
   *
   * The verifier is bound to the endpoint generation it was created for: an
   * in-flight handshake for the OLD host must not record the old host's key as
   * the NEW endpoint's pin after the host was edited (`store.update` clears the
   * pin, `pool.forget` bumps the generation and drops the in-memory copy). Such
   * a verifier answers `false` (ssh2 aborts the stale handshake) and writes
   * nothing — neither memory nor store. The endpoint snapshot also catches a
   * store edit made without `pool.forget` (a sibling process sharing the store).
   *
   * Fail closed (S-03, SEC-S-3): "no pin" and "cannot read the pin" are NOT the
   * same thing. A store read error, or a pinned record `loadDoc` could not
   * trust, refuses the handshake instead of falling through to first-use — a
   * changed key must never be accepted because the pin was unreadable/corrupt.
   *
   * Every refusal is recorded on the pool (`keyIssues`) as a
   * `RemoteHostKeyIssue` so the hosts route can show was/now and the user can
   * explicitly trust the new key (S-01); a corrupt/unreadable pin is recorded
   * for guidance only and never becomes actionable. A matching key, a first-use
   * recording or `forget` clears the pending issue.
   *
   * Every verdict re-reads the store pin first (D2-08): `store.hostFingerprint`
   * re-reads the shared file, so a sibling process's re-pin wins over this
   * pool's memory copy — memory-first refused the sibling's just-trusted key
   * forever, and the trust route then 409-staled against an issue whose `was`
   * this pool could never move (a refresh-proof dead loop).
   */
  hostVerifierFor(alias: string): (key: Buffer) => boolean {
    const generation = this.dropGenerations.get(alias) ?? 0
    const endpoint = this.endpointSnapshot(alias)
    return (key: Buffer): boolean => {
      if (!this.verifierStillCurrent(alias, generation, endpoint)) {
        console.warn(`[dsh-remote-vs] ignoring stale host key check for ${alias}: the host was changed while dialing`)
        return false
      }
      if (endpoint === undefined) {
        // The host entry could not be read when this verifier was built and is
        // still unreadable. Classify the pin for the UI (S-03), then refuse: no
        // key is judged or accepted without a known destination.
        const stored = this.readStoredFingerprint(alias)
        if (stored.state === 'unreadable') {
          this.keyIssues.set(alias, { kind: 'unreadable', at: Date.now() })
          console.warn(`[dsh-remote-vs] refusing ${alias}: its pinned host key cannot be read (${stored.error}); fix ${this.storePathForLog()} instead of trusting a changed key`)
        } else {
          this.keyIssues.set(alias, { kind: 'unreadable', at: Date.now() })
          console.warn(`[dsh-remote-vs] refusing ${alias}: the host entry cannot be read while checking its host key; fix ${this.storePathForLog()}`)
        }
        return false
      }
      const fingerprint = createHash('sha256').update(key).digest('base64')
      // The store is authoritative on EVERY verdict (D2-08) — see the doc
      // above. The memory copy remains only as the fallback for a store with
      // NO pin: a first-use write whose persist failed degrades to in-memory
      // TOFU (still judging), as does a store stand-in without the pin API.
      const stored = this.readStoredFingerprint(alias)
      if (stored.state === 'unreadable') {
        this.keyIssues.set(alias, { kind: 'unreadable', at: Date.now() })
        console.warn(`[dsh-remote-vs] refusing ${alias}: its pinned host key cannot be read (${stored.error}); fix ${this.storePathForLog()} instead of trusting a changed key`)
        return false
      }
      let known: string | undefined
      if (stored.state === 'pinned') {
        known = stored.fingerprint
        // Do not cache a corrupt marker: re-reading it each dial keeps the
        // refusal while letting a repaired store file clear it without a restart.
        if (known !== CORRUPT_HOST_FINGERPRINT) this.hostKeys.set(alias, known)
      } else {
        known = this.hostKeys.get(alias)
      }
      if (known === undefined) {
        this.hostKeys.set(alias, fingerprint)
        this.persistFingerprint(alias, fingerprint)
        this.keyIssues.delete(alias)
        console.warn(`[dsh-remote-vs] host key recorded for ${alias}: ${fingerprint} (trusted on first use; a changed key will be refused)`)
        return true
      }
      if (known === CORRUPT_HOST_FINGERPRINT) {
        this.keyIssues.set(alias, { kind: 'corrupt', at: Date.now() })
        console.warn(`[dsh-remote-vs] refusing ${alias}: its pinned host key record is corrupt/unreadable; fix the fingerprint in ${this.storePathForLog()} (or delete the host entry) to re-trust`)
        return false
      }
      if (known === fingerprint) {
        this.hostKeys.set(alias, fingerprint)
        this.keyIssues.delete(alias)
        return true
      }
      this.keyIssues.set(alias, { kind: 'changed', was: known, now: fingerprint, at: Date.now(), endpoint })
      console.warn(`[dsh-remote-vs] host key changed for ${alias}: was ${known}, now ${fingerprint}; rejecting connection`)
      return false
    }
  }

  /**
   * The destination identity a verifier is created for: the same fields
   * `store.update` treats as "a new identity claim" (host, port). A per-host
   * proxy/jump change reroutes the SAME destination, so it keeps the pin and
   * does not make an in-flight verifier stale (audit S-04).
   */
  private endpointSnapshot(alias: string): RemoteHostKeyEndpoint | undefined {
    try {
      const host = this.store.require(alias)
      return { host: host.host, port: host.port }
    } catch {
      return undefined
    }
  }

  /**
   * A verifier may only judge/record while its endpoint generation and
   * destination are current. If the destination was unreadable when the verifier
   * was built, the only allowed state is "still unreadable": the verifier then
   * classifies the pin and refuses via the endpoint-undefined branch (fail closed).
   */
  private verifierStillCurrent(alias: string, generation: number, endpoint: RemoteHostKeyEndpoint | undefined): boolean {
    if ((this.dropGenerations.get(alias) ?? 0) !== generation) return false
    const current = this.endpointSnapshot(alias)
    // Unreadable at creation: only keep going while it is STILL unreadable, so
    // the verifier can record the S-03 unreadable state (it still refuses).
    if (endpoint === undefined) return current === undefined
    return current !== undefined && current.host === endpoint.host && current.port === endpoint.port
  }

  /**
   * The store's pinned fingerprint for one alias, WITHOUT conflating the two
   * "no usable pin" cases: `absent` (first use — TOFU may record) and
   * `unreadable` (fail closed, never record). See `hostVerifierFor` (S-03).
   */
  private readStoredFingerprint(alias: string): StoredFingerprint {
    try {
      if (typeof this.store.hostFingerprint !== 'function') return { state: 'absent' }
      const fingerprint = this.store.hostFingerprint(alias)
      return fingerprint === undefined ? { state: 'absent' } : { state: 'pinned', fingerprint }
    } catch (error) {
      return { state: 'unreadable', error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Best-effort store path for the operator-facing log line (never throws). */
  private storePathForLog(): string {
    const file = (this.store as { filePath?: unknown }).filePath
    return typeof file === 'string' ? file : 'dsh-remote.json'
  }

  /** Persist a first-seen fingerprint; a failed write degrades to in-memory TOFU. */
  private persistFingerprint(alias: string, fingerprint: string): void {
    try {
      if (typeof this.store.setHostFingerprint === 'function') this.store.setHostFingerprint(alias, fingerprint)
    } catch (error) {
      console.warn(`[dsh-remote-vs] cannot persist host key for ${alias}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Per-alias connection health for the browser's status indicator.
   *
   * Read-only and dial-free: it reports what the pool already knows, so the
   * indicator's poll never creates a connection as a side effect.
   */
  status(): RemoteConnectionStatus[] {
    const aliases = new Set<string>([...this.conns.keys(), ...this.health.keys()])
    /** The host rows, read ONCE for the whole answer (see `configuredEgress`). */
    const hosts = new Map<string, RemoteHostEntry>()
    try {
      for (const host of this.store.list()) {
        aliases.add(host.alias)
        hosts.set(host.alias, host)
      }
    } catch {
      // Unreadable store: answer what the pool knows rather than failing the route.
    }
    return [...aliases].sort().map((alias) => {
      const entry = this.health.get(alias)
      const pooled = this.conns.get(alias)
      // The route the HELD connection came through, else the one the stored
      // configuration would take next — never both, so a live answer cannot be
      // passed off as a configuration statement (or the other way round).
      const egress = this.liveEgress(alias)
      const configured = egress === undefined ? this.configuredEgress(alias, hosts.get(alias)) : undefined
      return {
        alias,
        state: entry?.state ?? 'idle',
        // "open" = any of the SIX connection classes (shared / PTY / forward /
        // SFTP / monitor / subprocess) is fully dialed. `connecting` means a DIAL is in flight (the
        // pooled entry exists before the Client does), so that is not an open
        // connection yet.
        open: (pooled !== undefined && pooled.connecting === undefined)
          || (this.shellConns.get(alias)?.connecting === undefined && this.shellConns.has(alias))
          || (this.forwardConns.get(alias)?.connecting === undefined && this.forwardConns.has(alias))
          || (this.sftpConns.get(alias)?.connecting === undefined && this.sftpConns.has(alias))
          || (this.monitorConns.get(alias)?.connecting === undefined && this.monitorConns.has(alias))
          || (this.procConns.get(alias)?.connecting === undefined && this.procConns.has(alias)),
        ...(entry?.okAt === undefined ? {} : { okAt: entry.okAt }),
        ...(entry?.errorAt === undefined ? {} : { errorAt: entry.errorAt }),
        ...(entry?.error === undefined ? {} : { error: entry.error }),
        ...(egress === undefined ? {} : { egress }),
        ...(configured === undefined ? {} : { configured }),
      }
    })
  }

  /**
   * Live pool shape per host: connections, channels, and channel-budget
   * occupancy (see `RemoteHostPoolStats`).
   *
   * Same contract as `status()`: read-only and dial-free, so the monitor's poll
   * reports what the pool already knows instead of creating work. Answers every
   * alias the store knows PLUS every alias the pool holds something for — a host
   * removed from the store still has a connection for a moment, and a page that
   * shows connections must not hide exactly those.
   */
  stats(): RemoteHostPoolStats[] {
    const aliases = new Set<string>([
      ...this.conns.keys(),
      ...this.shellConns.keys(),
      ...this.forwardConns.keys(),
      ...this.sftpConns.keys(),
      ...this.monitorConns.keys(),
      ...this.procConns.keys(),
      ...this.health.keys(),
    ])
    try {
      for (const host of this.store.list()) aliases.add(host.alias)
    } catch {
      // Unreadable store: answer what the pool knows rather than failing the route.
    }
    return [...aliases].sort().map((alias) => {
      const shared = this.conns.get(alias)
      const sharedOpen = shared !== undefined && shared.connecting === undefined
      return {
        alias,
        connections: {
          shared: this.laneOf(this.conns, alias),
          pty: this.laneOf(this.shellConns, alias),
          forward: this.laneOf(this.forwardConns, alias),
          sftp: this.laneOf(this.sftpConns, alias),
          monitor: this.laneOf(this.monitorConns, alias),
          proc: this.laneOf(this.procConns, alias),
        },
        slots: this.slotsOf(this.slots.get(alias)),
        // Absent while the dedicated SFTP connection has never been used: a zero
        // budget would read as "it exists and is empty", which is a different
        // statement from "this lane is not in play".
        ...(this.sftpSlots.has(alias) ? { sftpSlots: this.slotsOf(this.sftpSlots.get(alias), SFTP_CHANNEL_LIMIT) } : {}),
        // Same rule for the network lane: no network verb running and none queued
        // means there is no row (a queued verb implies a live row, because a waiter
        // is only enqueued behind a full table).
        ...(this.netSlots.has(alias) ? { netSlots: this.slotsOf(this.netSlots.get(alias), NET_CHANNEL_LIMIT) } : {}),
        // …and for git commands.
        ...(this.gitSlots.has(alias) ? { gitSlots: this.slotsOf(this.gitSlots.get(alias), GIT_CHANNEL_LIMIT) } : {}),
        // …and for the monitor probe's own connection. A zero-row would read as
        // "the lane exists and is empty", which is a different statement from
        // "this lane is not in play"; the same rule the two budgets above follow.
        ...(this.monitorSlots.has(alias) ? { monitorSlots: this.slotsOf(this.monitorSlots.get(alias), MONITOR_CHANNEL_LIMIT) } : {}),
        // …and for the subprocess runtime's long-lived channels.
        ...(this.procSlots.has(alias) ? { procSlots: this.slotsOf(this.procSlots.get(alias), PROC_CHANNEL_LIMIT) } : {}),
        // Only a DIALED shared connection has a route to report (the same rule as
        // `status()`): a route belongs to the link that took it.
        ...(sharedOpen && shared.egress !== undefined ? { egress: shared.egress } : {}),
        ...(this.sftpFallback.has(alias) ? { sftpFallback: true } : {}),
        ...(this.monitorFallback.has(alias) ? { monitorFallback: true } : {}),
        ...(this.procFallback.has(alias) ? { procFallback: true } : {}),
      }
    })
  }

  /** One lane of one host: dialed or not, its open channels, its pinned rounds. */
  private laneOf(map: Map<string, Pooled>, alias: string): RemotePoolLane {
    const pooled = map.get(alias)
    if (pooled === undefined) return { open: false, channels: 0, held: 0 }
    return {
      // A dialing entry exists before its Client does (same rule as `status`).
      open: pooled.connecting === undefined,
      // A gate seeds a pooled entry by hand, and that literal has no counter
      // (the map is plain JS at runtime): start it at zero instead of NaN.
      channels: (pooled.channels as number | undefined) ?? 0,
      held: pooled.held,
    }
  }

  /** One channel budget, as reported (a budget nobody touched is empty, not absent). */
  private slotsOf(state: Slots | undefined, limit = CHANNEL_LIMIT): RemotePoolSlots {
    return { active: state?.active ?? 0, queued: state?.queue.length ?? 0, limit }
  }

  /**
   * The egress of the alias' LIVE connection, whichever class owns it.
   *
   * All six classes open through the same resolved route, so the first one that
   * is up answers for the alias; the shared connection is preferred because it is
   * the one exec/browse (the surface the chip describes) rides.
   */
  private liveEgress(alias: string): EgressInfo | undefined {
    for (const map of [this.conns, this.forwardConns, this.shellConns, this.sftpConns, this.monitorConns, this.procConns]) {
      const pooled = map.get(alias)
      if (pooled === undefined || pooled.connecting !== undefined) continue
      if (pooled.egress !== undefined) return pooled.egress
    }
    return undefined
  }

  /**
   * The route the stored configuration resolves to, for an alias with NO live
   * connection. Pure observation, and absorbed: a dangling jump chain or a
   * half-configured proxy makes `resolveProxy` throw, and a status poll must
   * answer "the stored route is broken, here is why" instead of failing — the
   * chip still has to render, and a 500 would hide the reason it exists to show.
   */
  private configuredEgress(alias: string, host: RemoteHostEntry | undefined): EgressInfo | undefined {
    if (host === undefined) return undefined
    try {
      return egressOf(this.store.resolveProxy(alias), host)
    } catch (error) {
      return { ...storedEgress(host), problem: messageOf(error) }
    }
  }

  /** Record a successful dial or transport-level operation. */
  private markOk(alias: string): void {
    this.health.set(alias, { state: 'ok', okAt: Date.now() })
  }

  /** Record a connection-level failure the status chip should show. */
  private markError(alias: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error ?? '')
    this.health.set(alias, { state: 'error', errorAt: Date.now(), error: message })
  }

  /**
   * Record one operation's failure, EXCEPT when the budget simply ran out.
   *
   * A deadline means "this request did not answer in time", not "the link is
   * down": the connection can be perfectly healthy and merely slow (a huge
   * directory, an 8 MiB read on a thin link, a cold filesystem). Painting the
   * chip red used to flip the editor to read-only and block saving — a false
   * alarm with a real cost. Real transport failures still arrive as transport
   * errors (`close`, `No response from server`, a channel open failure), and
   * those keep marking; the operation itself still fails either way.
   */
  private noteOpFailure(alias: string, error: unknown): void {
    if (error instanceof DeadlineError) return
    if (isConnectionFailure(error)) this.markError(alias, error)
  }

  /**
   * Probe one connection and record the outcome for the status indicator.
   *
   * "Test" must PROVE the link, not report that a pooled Client object exists:
   * the old version answered ok without any traffic, so a retry against a
   * half-open link painted the host green until the next real request failed.
   *
   * It must also NOT disturb the pool: this is what host settings' "test" and
   * the chip's retry run, and the host being tested is often the one the user is
   * working on (a terminal open, a transfer running). So a live connection gets
   * a real round trip on itself (a trivial bare command under the control
   * deadline), and only a COLD alias dials. Tearing the connection down instead
   * would end every channel on it, including the terminal that the user opened
   * to debug the flaky host.
   */
  async test(alias: string): Promise<{ ok: boolean; banner?: string; error?: string; durationMs: number }> {
    const started = Date.now()
    const finish = (ok: boolean, error?: string): { ok: boolean; banner?: string; error?: string; durationMs: number } => ({
      ok,
      ...(error === undefined ? {} : { error }),
      durationMs: Date.now() - started,
    })
    if (this.conns.has(alias)) {
      try {
        const probe = await this.exec(alias, 'true', { timeoutMs: CONTROL_TIMEOUT_MS, bare: true })
        // A non-zero exit still proves the transport; only an error field means
        // the link itself failed (same rule as exec's own marking).
        if (probe.success || probe.exitCode !== null) {
          this.markOk(alias)
          return finish(true)
        }
        if (probe.error !== undefined && isConnectionFailure(probe.error)) this.markError(alias, probe.error)
        return finish(false, probe.error ?? 'the probe command did not complete')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (isConnectionFailure(error)) this.markError(alias, error)
        return finish(false, message)
      }
    }
    try {
      await this.acquire(alias)
      this.markOk(alias)
      return finish(true)
    } catch (error) {
      if (isConnectionFailure(error)) this.markError(alias, error)
      return finish(false, error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Run one non-interactive command.
   *
   * The command needs a channel slot: a burst of SCM or search calls is exactly
   * how a host runs past `MaxSessions`, where the surplus channels fail instead
   * of queueing. The pool's own housekeeping (`bare`: the setsid probe and the
   * group kill) stays outside the counted budgets — a kill that waits behind
   * user traffic would be a worse bug than the one it fixes — but takes the
   * connection's bounded control lane instead (see `runBare`).
   *
   * `opts.lane` picks the budget: network verbs (`git fetch/pull/push/sync`) have
   * their own small one, so a 20-minute push cannot starve the exec slots.
   * Acquisition and release use the SAME grant object — a mismatch would leak a
   * slot on one budget and double-count on the other, and (after `drop`) release
   * a successor generation's row.
   */
  async exec(alias: string, command: string, opts: ExecOptions = {}): Promise<RemoteExecResult> {
    // `bare` is the pool's own control path (the setsid probe, the group kill): it
    // is never budgeted and never carries a lane. A caller that passes both gets
    // the bare behaviour, because wrapping/budgeting a control command would
    // recurse into the machinery that dispatched it.
    if (opts.bare === true) return this.runBare(alias, command, opts, this.conns)
    // The monitor probe is the one caller that runs on a timer: it gets its own
    // connection (and its own slot table) instead of one of the four exec slots.
    if (opts.lane === 'monitor') return this.execMonitor(alias, command, opts)
    const started = Date.now()
    const slots = this.execBudget(opts.lane)
    /**
     * M-06: register the cancellation BEFORE anything that can wait — the slot
     * queue, the one-time setsid probe, a cold dial. `onCancel` used to arrive
     * only after all of that; a request aborted in those windows was remembered
     * by the route and then cancelled the run the moment its handle appeared —
     * too late, because the executor fell through into `conn.exec` and opened a
     * channel after the slot/hold had already been returned. The early handle
     * flips `cancelRequested` immediately and wakes a queued slot wait through
     * `AbortSignal`; `runExec` re-checks the flag before every step that could
     * start the command.
     */
    let cancelRequested = false
    let cancelAbort: AbortController | undefined
    if (opts.onCancel !== undefined) {
      cancelAbort = new AbortController()
      opts.onCancel(() => {
        cancelRequested = true
        cancelAbort?.abort()
      })
    }
    if (cancelRequested) return cancelledExecResult(started)
    let grant: SlotGrant
    try {
      grant = await this.acquireSlot(alias, slots, cancelAbort?.signal)
    } catch (error) {
      // A queued cancel is an outcome, not a "host is busy" failure.
      if (cancelRequested) return cancelledExecResult(started)
      return {
        success: false, exitCode: null, timedOut: false, stdout: '', stderr: '',
        durationMs: Date.now() - started, error: error instanceof Error ? error.message : String(error),
      }
    }
    try {
      if (cancelRequested) return cancelledExecResult(started)
      const result = await this.runExec(alias, command, opts)
      // `runExec` answers a command failure as a RESULT, so an `error` field
      // here means the transport itself broke; a non-zero exit still proves the
      // link works. `timedOut` is a command budget, not a connection problem.
      // AMBIGUOUS results (channel closed with neither exit status nor error —
      // what a dropped link looks like) must NOT mark ok: the connection-level
      // close already recorded the failure, and overwriting it here would leave
      // the chip green for exactly the disconnect users notice most.
      if (result.error !== undefined && isConnectionFailure(result.error)) this.markError(alias, result.error)
      else if (result.success || result.exitCode !== null) this.markOk(alias)
      return result
    } finally {
      this.releaseSlot(grant)
    }
  }

  /**
   * Run one `bare` control command through the connection's bounded control
   * lane (see {@link SHARED_CONTROL_LIMIT}).
   *
   * Every bare `conn.exec` goes through here: the setsid probe (non-blocking,
   * `tryAcquireControl`), the group kill, `execControl`, and the caller-supplied
   * bare probe (`test`). The lane is bounded per connection so a burst of
   * simultaneous timeouts cannot open more bare channels than the server's
   * remaining `MaxSessions` allowance; a kill that finds the lane busy queues
   * (bounded by {@link CONTROL_WAIT_MS}) and a probe simply stands down.
   *
   * A lane timeout is returned as a result with `error` (callers decide whether
   * to retry or report); this method never throws for it — so the kill path can
   * always observe the failure instead of losing it in a floating promise.
   */
  private async runBare(
    alias: string,
    command: string,
    opts: ExecOptions,
    connMap: Map<string, Pooled> = this.conns,
  ): Promise<RemoteExecResult> {
    const started = Date.now()
    let gate: ControlGate
    try {
      gate = await this.acquireControl(alias, connMap)
    } catch (error) {
      return {
        success: false, exitCode: null, timedOut: false, stdout: '', stderr: '',
        durationMs: Date.now() - started,
        error: `control channel on ${alias} unavailable: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    try {
      return await this.runExec(alias, command, opts, connMap)
    } finally {
      this.releaseControl(connMap, alias, gate)
    }
  }

  /**
   * Take one connection's control lane, run `fn`, and give the lane back however
   * `fn` ends.
   *
   * `execControl` uses this directly (instead of `runBare`) so it can tell the
   * two "no lane" stories apart: {@link ControlLaneBusyError} means "the lane
   * stayed wedged — try the other connection's reserved lane", while any other
   * error means the host changed under the queued kill (that pgid belongs to the
   * old host and must never be re-sent down the successor's link).
   */
  private async withControlLane<T>(
    alias: string,
    connMap: Map<string, Pooled>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const gate = await this.acquireControl(alias, connMap)
    try {
      return await fn()
    } finally {
      this.releaseControl(connMap, alias, gate)
    }
  }

  /**
   * Deliver one group signal over the connection's control lane.
   *
   * Not `void runExec(...).catch(() => undefined)` any more: a refused channel
   * open comes back as `result.error` (the promise RESOLVES), so that form
   * discarded the failure and the remote process group kept running with no
   * trace. Here a failed attempt is retried once (unless the host was edited
   * meanwhile — the old pgid belongs to the old host) and, if it still does not
   * land, reported via console.warn. A plain non-zero exit is reported too: the
   * signal ran but may not have reached a live group (ESRCH/EPERM).
   */
  private signalGroup(
    alias: string,
    signal: 'TERM' | 'KILL',
    pgid: number,
    connMap: Map<string, Pooled>,
    generation: number,
  ): void {
    const command = `kill -${signal} -- -${pgid}`
    const attempt = (retried: boolean): void => {
      void this.runBare(alias, command, { timeoutMs: CONTROL_TIMEOUT_MS, bare: true }, connMap).then(
        (result) => {
          if (result.error !== undefined || result.timedOut) {
            if (!retried && (this.dropGenerations.get(alias) ?? 0) === generation) {
              attempt(true)
              return
            }
            const detail = result.error ?? `timed out after ${CONTROL_TIMEOUT_MS / 1000}s`
            console.warn(`[dsh-remote-vs] group kill ${command} on ${alias} failed: ${detail}; the remote process group may still be running`)
            return
          }
          if (result.exitCode !== 0) {
            const detail = result.stderr.trim() === '' ? '' : `: ${result.stderr.trim()}`
            console.warn(`[dsh-remote-vs] group kill ${command} on ${alias} did not succeed (exit ${String(result.exitCode)})${detail}; the signal may not have reached the process group`)
          }
        },
        (error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error)
          if (!retried && (this.dropGenerations.get(alias) ?? 0) === generation) {
            attempt(true)
            return
          }
          console.warn(`[dsh-remote-vs] group kill ${command} on ${alias} failed: ${detail}; the remote process group may still be running`)
        },
      )
    }
    attempt(false)
  }

  /** The channel budget an exec spends, by lane (see `ExecOptions.lane`). */
  private execBudget(lane: ExecOptions['lane']): Map<string, Slots> {
    if (lane === 'network') return this.netSlots
    if (lane === 'git') return this.gitSlots
    return this.slots
  }

  /**
   * Run one MONITOR probe: its own channel slot, its own connection when the host
   * accepts one, the shared connection otherwise.
   *
   * The channel slot follows the connection the sample ACTUALLY rides (the same
   * rule `withSftp` follows with `laneSlots`): the dedicated connection's own
   * budget when the host accepted one, the SHARED exec table when it fell back.
   * Charging a fallback sample to the monitor table would put a real channel on
   * the shared link without a slot behind it, and the shared connection's 9+1
   * ceiling (`MaxSessions` 10) would stop bounding anything.
   *
   * Health: a fallback sample reports the shared link's outcome (it IS that link);
   * a sample on the dedicated connection does not touch the chip — the same
   * `quiet` rule `forwardOut` follows, because the chip answers "is the shared
   * link healthy", not "is the extra connection up".
   */
  private async execMonitor(
    alias: string,
    command: string,
    opts: ExecOptions,
  ): Promise<RemoteExecResult> {
    const started = Date.now()
    const fail = (error: string): RemoteExecResult => ({
      success: false, exitCode: null, timedOut: false, stdout: '', stderr: '',
      durationMs: Date.now() - started, error,
    })
    // The lane decision comes FIRST: the budget belongs to the link that carries
    // the sample, and that is not known until the dedicated dial is attempted.
    let lane: { connMap: Map<string, Pooled>; dedicated: boolean }
    try {
      lane = await this.acquireMonitor(alias)
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
    const slots = lane.dedicated ? this.monitorSlots : this.slots
    let grant: SlotGrant
    if (lane.dedicated) {
      // Non-blocking: the sampler already single-flights, so a busy monitor budget
      // means a bug or a forgotten in-flight probe — waiting 30 s for it would
      // recreate the "host is busy" symptom this lane exists to remove.
      const immediate = this.tryAcquireSlot(alias, slots)
      if (immediate === undefined) {
        return fail('a monitor sample for this host is already in flight')
      }
      grant = immediate
    } else {
      // The fallback IS the pre-lane behaviour: a normal exec on the shared
      // connection, so it queues on the shared budget like everything else there.
      try {
        grant = await this.acquireSlot(alias, slots)
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error))
      }
    }
    try {
      const result = await this.runExec(alias, command, opts, lane.connMap)
      if (!lane.dedicated) {
        // A sample that fell back is riding the shared link, so its outcome IS the
        // shared link's outcome (same rule as the exec wrapper above).
        if (result.error !== undefined && isConnectionFailure(result.error)) this.markError(alias, result.error)
        else if (result.success || result.exitCode !== null) this.markOk(alias)
      }
      return result
    } finally {
      this.releaseSlot(grant)
    }
  }

  /**
   * The connection a monitor sample should ride: the dedicated one, else the
   * shared one (recorded as the fallback).
   *
   * Same three-part shape as the PTY/forward/SFTP precedents, for the same
   * reasons: `quiet` on the dial (a refused OPTIMIZATION says nothing about the
   * shared link), a short own budget ({@link MONITOR_DEDICATED_BUDGET_MS}) so a
   * refused extra connection cannot delay the sample past its poll interval, and a
   * cooldown ({@link MONITOR_DEDICATED_BLOCK_MS}) so the next poll does not pay the
   * same budget again. A success or `drop()` clears the cooldown.
   */
  private async acquireMonitor(alias: string): Promise<{ connMap: Map<string, Pooled>; dedicated: boolean }> {
    // A dedicated connection that is already POOLED is used even inside the
    // cooldown: the cooldown only says "do not pay another dial now", not "never
    // use the link we already have" — an abandoned dial may have succeeded after
    // its deadline, and leaving it unused would let the panel claim the host
    // refused a connection that is open right there.
    const pooled = this.monitorConns.get(alias)
    if (pooled !== undefined && pooled.connecting === undefined) {
      this.monitorBlocked.delete(alias)
      this.monitorFallback.delete(alias)
      return { connMap: this.monitorConns, dedicated: true }
    }
    if (!this.monitorCoolingDown(alias)) {
      const generation = this.dropGenerations.get(alias) ?? 0
      const dialing = this.acquireIn(this.monitorConns, alias, true)
      try {
        await withDeadline(
          dialing,
          MONITOR_DEDICATED_BUDGET_MS,
          `dedicated monitor connection to ${alias} did not settle within ${MONITOR_DEDICATED_BUDGET_MS / 1000}s`,
        )
        // A real dedicated connection clears the downgrade: the host accepts them.
        this.monitorBlocked.delete(alias)
        this.monitorFallback.delete(alias)
        return { connMap: this.monitorConns, dedicated: true }
      } catch (error) {
        // The race's loser must never surface as an unhandled rejection: the pool
        // still owns it (its own success/failure updates the map).
        void dialing.catch(() => undefined)
        // A dial that lost its alias (host edited/removed while connecting) is not
        // a refusal: `drop()` already cleared the verdicts, and parking them again
        // would leak them onto the next host under this alias.
        if ((this.dropGenerations.get(alias) ?? 0) !== generation) throw error
        this.blockMonitor(alias, error)
      }
    }
    await this.acquire(alias)
    this.monitorFallback.add(alias)
    return { connMap: this.conns, dedicated: false }
  }

  /**
   * Is this alias's dedicated monitor connection in its short cooldown?
   *
   * Expired entries are dropped eagerly so the map cannot grow per alias forever.
   */
  private monitorCoolingDown(alias: string): boolean {
    const until = this.monitorBlocked.get(alias)
    if (until === undefined) return false
    if (Date.now() >= until) {
      this.monitorBlocked.delete(alias)
      return false
    }
    return true
  }

  /** Park the dedicated monitor connection for one alias and log the downgrade, once. */
  private blockMonitor(alias: string, error: unknown): void {
    this.monitorBlocked.set(alias, Date.now() + MONITOR_DEDICATED_BLOCK_MS)
    if (this.monitorFallbackNoted.has(alias)) return
    this.monitorFallbackNoted.add(alias)
    const detail = error instanceof Error ? error.message : String(error ?? '')
    console.warn(`[dsh-remote-vs] dedicated monitor connection to ${alias} failed; using the shared one:`, detail)
  }

  /** The exec body, run while the caller already holds a channel slot. */
  private async runExec(
    alias: string,
    command: string,
    opts: ExecOptions = {},
    connMap: Map<string, Pooled> = this.conns,
  ): Promise<RemoteExecResult> {
    const started = Date.now()
    const timeoutMs = opts.timeoutMs ?? 60_000
    const outputCap = normalizeOutputCap(opts.maxOutputBytes)
    /** Host generation this run belongs to: a retried kill must stay on the same host. */
    const generation = this.dropGenerations.get(alias) ?? 0
    /**
     * M-06: a cancel can arrive before the channel exists — while a caller
     * queues for a slot, while the setsid probe runs, or while the connection
     * is still dialing. Register a flag-only handle NOW so those waits cannot
     * lose it; the handle that actually closes the channel is installed again
     * inside the promise below. `exec` has already registered one before the
     * slot wait; a direct `runExec` caller (the monitor lane) gets the same
     * protection.
     */
    let cancelRequested = false
    if (opts.onCancel !== undefined) opts.onCancel(() => { cancelRequested = true })
    if (cancelRequested) return cancelledExecResult(started)
    // Run the line in its own session, or the timeout below has nothing to kill
    // (see sessionLine). The probe is one extra channel per alias, not per
    // call; a remote that cannot host the wrapper keeps working unwrapped.
    let session = false
    if (opts.bare !== true) {
      session = await this.supportsSetsid(alias, connMap)
      if (cancelRequested) return cancelledExecResult(started)
    }
    let conn: Client
    try {
      conn = await this.acquireIn(connMap, alias)
      // Cancelled while dialing: the command must not start and no hold may be
      // taken for it (the connection just stays pooled for the next caller).
      if (cancelRequested) return cancelledExecResult(started)
      this.holdIn(connMap, alias)
    } catch (error) {
      return {
        success: false, exitCode: null, timedOut: false, stdout: '', stderr: '',
        durationMs: Date.now() - started, error: error instanceof Error ? error.message : String(error),
      }
    }
    try {
      return await new Promise<RemoteExecResult>((resolve) => {
        let settled = false
        let timedOut = false
        /** Server-confirmed child exit; a bare channel close is not proof. */
        let exited = false
        /** Session/process-group id, from the wrapper's leading marker line. */
        let pgid: number | undefined
        let markerPending = session
        let warned = false
        /** Say once, and only once, that the timeout could not reach the command. */
        const warnOnce = (): void => {
          if (warned) return
          warned = true
          warnDetached(alias)
        }
        const finish = (result: Omit<RemoteExecResult, 'durationMs'>): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.releaseIn(connMap, alias)
          resolve({ ...result, durationMs: Date.now() - started })
        }
        /**
         * Signal the command's process group over a fresh channel: the timed-out
         * channel is closing, and `channel.signal()` would only reach the outer
         * shell anyway. `bare` keeps the kill out of the wrapper — a kill that
         * hung would otherwise try to kill its own group.
         */
        const killGroup = (signal: 'TERM' | 'KILL'): void => {
          if (pgid === undefined) return
          // Signalled over the SAME link the command runs on: killing it through
          // another connection would wake a link the operation never used (and for
          // the monitor lane that is the shared connection we are avoiding). The
          // helper owns the error path (retry once, then a visible warning) — a
          // refused channel-open is a RESOLVED result with `error`, so the old
          // floating `.catch(() => undefined)` silently dropped it.
          this.signalGroup(alias, signal, pgid, connMap, generation)
        }
        const terminateGroup = (): void => {
          killGroup('TERM')
          setTimeout(() => {
            if (!exited) killGroup('KILL')
          }, GROUP_KILL_GRACE_MS).unref?.()
        }
        const timer = setTimeout(() => {
          timedOut = true
          try {
            stream?.close()
          } catch {
            // Teardown is best-effort: the resource is going away either way.
          }
          // Closing the channel releases our side only: a `git` or `rg` that is
          // still working never notices and keeps burning remote CPU until it
          // finishes on its own. Kill the group instead — p2/ssh-proc.ts:9-25
          // is the same lesson learned in the subprocess runtime.
          if (pgid !== undefined) terminateGroup()
          else if (!session) warnOnce()
          // Session without a group id yet: the channel is still opening, and
          // the data handler below kills the group as soon as the marker names
          // it (the close handler warns if it never does).
          finish({ success: false, exitCode: null, timedOut: true, stdout: out, stderr: err })
        }, timeoutMs)
        let stream: ClientChannel | undefined
        let out = ''
        let err = ''
        /** Set by the cancel handle: closed + group-killed, reported as error. */
        let cancelled = false
        const outDecoder = new StringDecoder('utf8')
        const errDecoder = new StringDecoder('utf8')
        /** Wrapper marker never reaches the live log (see the data handler). */
        let pendingForward = ''
        const forward = (kind: 'out' | 'err', text: string): void => {
          if (text !== '' && opts.onData !== undefined) opts.onData(kind, text)
        }
        /**
         * Cancel the run: close our channel and kill the remote process group.
         *
         * `finish` reports it as an error rather than a timeout — "the user
         * stopped it" and "the budget ran out" are different stories, and the
         * UI must not blame the host for the former.
         */
        const cancel = (): void => {
          if (settled) return
          cancelled = true
          try {
            stream?.close()
          } catch {
            // Already gone.
          }
          if (pgid !== undefined) terminateGroup()
          // No session wrapper means no process group to signal: say so, like the
          // timeout path does, instead of a silent "cancelled" with git still up.
          else if (!session) warnOnce()
          finish({ success: false, exitCode: null, timedOut: false, stdout: out, stderr: err, error: 'cancelled by user' })
        }
        opts.onCancel?.(cancel)
        // M-06: `onCancel` may have cancelled synchronously (the routes latch a
        // disconnect and fire the handle the moment it is supplied) — `cancel()`
        // has already settled the promise and released the slot/hold. Falling
        // through into `conn.exec` here sent the cancelled command to the remote
        // and opened a channel nobody accounted for. Stop instead.
        if (cancelRequested || settled) {
          if (!settled) {
            cancelled = true
            finish({ success: false, exitCode: null, timedOut: false, stdout: out, stderr: err, error: 'cancelled by user' })
          }
          return
        }
        conn.exec(session ? sessionLine(command) : command, (execError, channel) => {
          if (execError !== undefined && execError !== null) {
            finish({ success: false, exitCode: null, timedOut: false, stdout: '', stderr: '', error: execError.message })
            return
          }
          // The timeout may already have fired while the channel was opening
          // (ssh2 offers no channel-open timeout). The command may be running,
          // so listen for the marker and let the handler below kill the group;
          // a bounded give-up closes the channel so a line that never names a
          // group cannot hold a server slot until it finishes on its own.
          if (settled) {
            setTimeout(() => {
              if (pgid === undefined) warnOnce()
              try {
                channel.close()
              } catch {
                // Already gone.
              }
            }, GROUP_KILL_GRACE_MS).unref?.()
          } else {
            stream = channel
          }
          this.countChannel(connMap, alias, channel)
          channel.on('close', (code: number | null, signalName?: string | null) => {
            // An exit status is the server's proof the child is gone; the close
            // we send ourselves is not.
            if ((code !== null && code !== undefined) || (signalName !== null && signalName !== undefined)) exited = true
            if (timedOut && session && pgid === undefined) warnOnce()
            // A channel can close before the marker is parsed (or in the middle
            // of a single-line command's output): flush the held-back text so the
            // live log does not lose its tail. A partial marker line itself is
            // bookkeeping and stays hidden.
            if (pendingForward !== '') {
              const newline = pendingForward.indexOf('\n')
              const visible = markerPending
                ? pendingForward.startsWith(PGID_MARKER)
                  ? (newline < 0 ? '' : pendingForward.slice(newline + 1))
                  : pendingForward
                : pendingForward
              pendingForward = ''
              forward('out', visible)
            }
            // Flush a decoder-held partial character before the final result.
            const tailOut = outDecoder.end()
            const tailErr = errDecoder.end()
            if (tailOut !== '') { out = appendCapped(out, tailOut, outputCap); forward('out', tailOut) }
            if (tailErr !== '') { err = appendCapped(err, tailErr, outputCap); forward('err', tailErr) }
            finish({ success: code === 0, exitCode: code, timedOut: false, stdout: out, stderr: err })
          })
          channel.on('data', (chunk: Buffer) => {
            const text = outDecoder.write(chunk)
            out = appendCapped(out, text, outputCap)
            if (pgid !== undefined || !markerPending) {
              forward('out', text)
              return
            }
            // The wrapper's group-marker line is bookkeeping, not command
            // output: hold output until the marker is resolved, then forward
            // only what the command itself printed.
            pendingForward += text
            const marker = takePgid(out)
            if (marker.pgid !== undefined) {
              pgid = marker.pgid
              out = marker.out
              markerPending = false
              // Only reachable when the timeout fired before this channel was
              // open: the group had no id then, so kill it now that it has one.
              if (timedOut) terminateGroup()
              if (cancelled) terminateGroup()
              const newline = pendingForward.indexOf('\n')
              const visible = newline < 0 ? '' : pendingForward.slice(newline + 1)
              pendingForward = ''
              forward('out', visible)
              return
            }
            if (out.includes('\n') || pendingForward.length > 8192) {
              // The first line is the command's own output, not our marker.
              markerPending = false
              const visible = pendingForward
              pendingForward = ''
              forward('out', visible)
            }
          })
          channel.stderr.on('data', (chunk: Buffer) => {
            const text = errDecoder.write(chunk)
            err = appendCapped(err, text, outputCap)
            forward('err', text)
          })
        })
      })
    } catch (error) {
      this.releaseIn(connMap, alias)
      return {
        success: false, exitCode: null, timedOut: false, stdout: '', stderr: '',
        durationMs: Date.now() - started, error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Open an interactive PTY shell. The caller owns the channel lifecycle. */
  async shell(alias: string, opts: ShellOptions = {}): Promise<ClientChannel> {
    /**
     * Prefer the DEDICATED PTY connection so terminal bytes never queue behind
     * SFTP/git/exec traffic on the shared one (SSH has no channel priority).
     * A host that refuses the extra connection still gets a terminal: the fallback
     * is the shared connection, exactly the old behaviour.
     */
    let conn: Client
    let dedicated = true
    let grant: SlotGrant | undefined
    try {
      conn = await this.acquireShell(alias)
      this.holdIn(this.shellConns, alias)
    } catch (error) {
      dedicated = false
      // The shared path reports its own failures; a dedicated-dial failure that
      // the shared one survives is not the link's problem (e.g. a MaxStartups
      // refusal of just this connection).
      conn = await this.acquire(alias)
      this.hold(alias)
      if (!(error instanceof Error) || !isConnectionFailure(error)) {
        console.warn('[dsh-remote-vs] dedicated PTY connection failed; using the shared one:', error)
      }
      // A PTY riding the SHARED connection is a channel on it, so it spends a
      // shared exec slot like every other fallback (`execChannel`,
      // `execMonitor`, the shared lane of `withSftp`): without one, a full
      // four-slot table still opened a fifth channel here and the 9+1 ledger
      // stopped bounding `MaxSessions`. The hold above is taken BEFORE this
      // wait (which can queue for CHANNEL_WAIT_MS) so a `drop()` mid-wait
      // cannot let a successor entry adopt it; `releaseOnce` below gives the
      // grant back by identity, exactly once. A busy table therefore queues
      // then rejects with the usual busy message instead of hanging the UI.
      try {
        grant = await this.acquireSlot(alias, this.slots)
      } catch (slotError) {
        this.release(alias)
        throw slotError
      }
    }
    let released = false
    /** Give the hold (and, on the fallback, the shared slot) back exactly once: close, error and an open failure can all race, and a second release would hand a successor's grant out twice. */
    const releaseOnce = (): void => {
      if (released) return
      released = true
      if (dedicated) this.releaseIn(this.shellConns, alias)
      else {
        this.release(alias)
        if (grant !== undefined) this.releaseSlot(grant)
      }
    }
    try {
      const channel = await new Promise<ClientChannel>((resolve, reject) => {
        conn.shell({ cols: opts.cols ?? 80, rows: opts.rows ?? 24, term: 'xterm-256color' }, (error, stream) => {
          if (error !== undefined && error !== null) reject(error)
          else resolve(stream)
        })
      })
      channel.once('close', releaseOnce)
      if (!dedicated) channel.once('error', releaseOnce)
      this.countChannel(dedicated ? this.shellConns : this.conns, alias, channel)
      this.markOk(alias)
      return channel
    } catch (error) {
      releaseOnce()
      if (isConnectionFailure(error)) this.markError(alias, error)
      throw error
    }
  }

  /**
   * The connection a SUBPROCESS channel should ride: the dedicated one, else the
   * shared one (recorded as the fallback).
   *
   * Same three-part shape as the monitor/forward/SFTP precedents: `quiet` on the
   * dial (a refused OPTIMIZATION says nothing about the shared link), its own
   * short budget ({@link PROC_DEDICATED_BUDGET_MS}) so an agent bash spawn never
   * waits out the 45 s connect watchdog for the extra link, and a cooldown
   * ({@link PROC_DEDICATED_BLOCK_MS}) so the next spawn does not pay it again. A
   * pooled dedicated connection is reused even inside the cooldown (an abandoned
   * dial may have succeeded after its deadline), and a success / `drop()` clears
   * the cooldown.
   */
  private async acquireProc(alias: string): Promise<{
    conn: Client
    connMap: Map<string, Pooled>
    dedicated: boolean
  }> {
    const pooled = this.procConns.get(alias)
    if (pooled !== undefined && pooled.connecting === undefined) {
      this.procBlocked.delete(alias)
      this.procFallback.delete(alias)
      return { conn: pooled.conn, connMap: this.procConns, dedicated: true }
    }
    if (!this.procCoolingDown(alias)) {
      const generation = this.dropGenerations.get(alias) ?? 0
      const dialing = this.acquireIn(this.procConns, alias, true)
      try {
        const conn = await withDeadline(
          dialing,
          PROC_DEDICATED_BUDGET_MS,
          `dedicated subprocess connection to ${alias} did not settle within ${PROC_DEDICATED_BUDGET_MS / 1000}s`,
        )
        this.procBlocked.delete(alias)
        this.procFallback.delete(alias)
        return { conn, connMap: this.procConns, dedicated: true }
      } catch (error) {
        // The race's loser must never surface as an unhandled rejection: the pool
        // still owns it (its own success/failure updates the map).
        void dialing.catch(() => undefined)
        // A dial that lost its alias (host edited/removed while connecting) is not
        // a refusal; `drop()` already cleared the verdicts.
        if ((this.dropGenerations.get(alias) ?? 0) !== generation) throw error
        this.blockProc(alias, error)
      }
    }
    const conn = await this.acquire(alias)
    this.procFallback.add(alias)
    return { conn, connMap: this.conns, dedicated: false }
  }

  /** Is this alias's dedicated subprocess connection in its short cooldown? */
  private procCoolingDown(alias: string): boolean {
    const until = this.procBlocked.get(alias)
    if (until === undefined) return false
    if (Date.now() >= until) {
      this.procBlocked.delete(alias)
      return false
    }
    return true
  }

  /** Park the dedicated subprocess connection for one alias and log the downgrade, once. */
  private blockProc(alias: string, error: unknown): void {
    this.procBlocked.set(alias, Date.now() + PROC_DEDICATED_BLOCK_MS)
    if (this.procFallbackNoted.has(alias)) return
    this.procFallbackNoted.add(alias)
    const detail = error instanceof Error ? error.message : String(error ?? '')
    console.warn(`[dsh-remote-vs] dedicated subprocess connection to ${alias} failed; using the shared one:`, detail)
  }

  /**
   * Reserve one overflow slot BEFORE any `await`.
   *
   * The cap must be checked and taken atomically: three `execChannel` calls racing
   * into a full dedicated budget all read the same counter, and if the increment
   * happens after `acquire()`/`tryAcquireSlot()` they all pass the check — the
   * exact "four borrowed slots fill the shared table" shape the cap exists to
   * prevent. The caller rolls the reservation back if the channel does not open.
   *
   * Returns the host generation it was reserved in (undefined = cap reached).
   * `drop()` resets the counter for the NEXT host generation, so a release must
   * present the generation it reserved: an old overflow channel's release must
   * not decrement the new host's borrow count.
   */
  private reserveBorrow(alias: string): number | undefined {
    const current = this.procBorrowed.get(alias) ?? 0
    if (current >= PROC_OVERFLOW_LIMIT) return undefined
    this.procBorrowed.set(alias, current + 1)
    return this.dropGenerations.get(alias) ?? 0
  }

  /**
   * Give one overflow reservation back, only if it belongs to the current host
   * generation (idempotent by the caller's own guards).
   */
  private releaseBorrow(alias: string, generation: number): void {
    if ((this.dropGenerations.get(alias) ?? 0) !== generation) return
    const left = (this.procBorrowed.get(alias) ?? 1) - 1
    if (left <= 0) this.procBorrowed.delete(alias)
    else this.procBorrowed.set(alias, left)
  }

  /**
   * Open one exec channel. The caller owns the channel lifecycle.
   *
   * These are the pool's LONG-LIVED channels: the subprocess runtime opens one for
   * every agent bash process (`p2/ssh-proc.ts`) and the archive download opens one
   * for a whole streaming transfer (`routes.ts`). They ride the DEDICATED
   * subprocess connection and spend its own budget, so four background shells can
   * no longer occupy the four shared exec slots that short commands poll on. A
   * channel that fell back spends the SHARED exec table instead — the budget
   * follows the connection the channel really rides, so the 9+1 ledger stays true
   * (`MaxSessions` counts channels per connection).
   *
   * OVERFLOW: the shell seam carries no foreground/background label — DSH starts
   * both through the same `ctx.shell.execute` — so the pool cannot reserve the
   * ninth channel for a foreground command. Instead, when the eight dedicated
   * slots are all held, a new channel borrows ONE shared exec slot WITHOUT
   * queueing (same accounting as a fallback channel), up to
   * {@link PROC_OVERFLOW_LIMIT} channels at once. That is what keeps a foreground
   * command runnable while eight background jobs are busy; the remaining shared
   * slots stay free for the short commands the lane split exists for. A channel
   * past the borrow cap (or with the shared table full too) waits on the dedicated
   * table, whose busy message names the long-lived channels.
   */
  async execChannel(alias: string, command: string): Promise<ClientChannel> {
    const lane = await this.acquireProc(alias)
    let conn = lane.conn
    let connMap = lane.connMap
    let dedicated = lane.dedicated
    // Hold BEFORE any wait: `acquireSlot` can wait 30 s, and a `drop()` in that
    // window would let a successor entry adopt this hold while the channel belongs
    // to the old connection (the release would then park the WRONG entry).
    const hold = (): void => { this.holdIn(connMap, alias) }
    let grant: SlotGrant | undefined
    let overflowBorrowed = false
    let borrowGeneration: number | undefined
    if (dedicated) {
      const immediate = this.tryAcquireSlot(alias, this.procSlots)
      if (immediate !== undefined) {
        grant = immediate
        hold()
      } else {
        // Overflow: borrow one shared exec slot if it is free RIGHT NOW and the
        // per-alias borrow cap still has room (the other shared slots are short
        // commands' headroom, not overflow capacity). The reservation is taken
        // BEFORE the await, so concurrent overflow channels cannot all pass the
        // cap check. The generation it returns ties the release to THIS host
        // identity: after a `drop()` the old borrow must not decrement a
        // successor's count.
        let borrowed = false
        const generation = this.reserveBorrow(alias)
        if (generation !== undefined) {
          try {
            const shared = await this.acquire(alias)
            const sharedGrant = this.tryAcquireSlot(alias, this.slots)
            if (sharedGrant !== undefined) {
              conn = shared
              connMap = this.conns
              dedicated = false
              grant = sharedGrant
              hold()
              overflowBorrowed = true
              borrowGeneration = generation
              borrowed = true
            }
          } catch {
            // The shared link itself failed to dial: fall through to the queue below.
          }
          if (!borrowed) this.releaseBorrow(alias, generation)
        }
        if (!borrowed) {
          hold()
          try {
            grant = await this.acquireSlot(alias, this.procSlots)
          } catch (error) {
            this.releaseIn(connMap, alias)
            throw error
          }
        }
      }
    } else {
      hold()
      try {
        grant = await this.acquireSlot(alias, this.slots)
      } catch (error) {
        this.releaseIn(connMap, alias)
        throw error
      }
    }
    let released = false
    /** Give the slot and the hold back exactly once (close and error may both fire). */
    const releaseOnce = (): void => {
      if (released) return
      released = true
      if (overflowBorrowed && borrowGeneration !== undefined) {
        this.releaseBorrow(alias, borrowGeneration)
      }
      this.releaseIn(connMap, alias)
      if (grant !== undefined) this.releaseSlot(grant)
    }
    try {
      const channel = await new Promise<ClientChannel>((resolve, reject) => {
        conn.exec(command, (error, stream) => {
          if (error !== undefined && error !== null) reject(error)
          else resolve(stream)
        })
      })
      channel.once('close', releaseOnce)
      channel.once('error', releaseOnce)
      this.countChannel(connMap, alias, channel)
      // A dedicated channel is an OPTIMIZATION: its success says nothing about the
      // shared link the chip describes (same quiet rule as forward/monitor). A
      // fallback/overflow channel IS the shared link, so it reports for it.
      if (!dedicated) this.markOk(alias)
      return channel
    } catch (error) {
      releaseOnce()
      if (!dedicated && isConnectionFailure(error)) this.markError(alias, error)
      throw error
    }
  }

  /**
   * Run a CONTROL command for a long-lived subprocess channel (today: the group
   * kill on cancel).
   *
   * It rides the SAME connection the channel rides — the dedicated subprocess one
   * when it is open, else the shared one — and stays outside every counted channel
   * budget. The dedicated connection deliberately keeps two of its `MaxSessions`
   * slots free for exactly this (see {@link PROC_CHANNEL_LIMIT}), and on the shared
   * connection the reserved `bare` slot is the equivalent. Both are enforced by
   * the bounded control lane (`runBare`): a kill that queued behind a full counted
   * budget was the original defect, and a kill storm must not walk past
   * `MaxSessions` either. A kill that finds the control lane busy queues for it
   * instead of being refused; if it still cannot land, `reportControl` says so
   * (the subprocess runtime ignores this promise's value, so silence would be a
   * lost cancel).
   *
   * It never dials the DEDICATED connection: if that link is not pooled (the
   * channel fell back, or it was idle-evicted) the control command rides the
   * shared connection's `bare` slot. The shared fallback below CAN dial the shared
   * connection when it is not open yet (a pure-agent host has only the dedicated
   * link up) — that dial is bounded by the normal connect watchdog, and a cancel
   * that waits for a dial is still strictly better than a cancel that never
   * reaches the remote process.
   *
   * FALLBACK: the dedicated link has two spare `MaxSessions` slots for these
   * channels, but "usually fits" is not "always fits". Two shapes can cost the
   * kill: a channel-open failure or a link blip (a CONNECTION-level failure), and
   * a proc control lane that stays wedged for `CONTROL_WAIT_MS` (both spare slots
   * held by long controls — the wait is bounded, so returning the failure would
   * mean the cancel never landed). A cancel that cannot reach the remote process
   * is worse than a cancel that rides the wrong connection, so BOTH shapes retry
   * ONCE on the shared connection's reserved control slot. That slot is its own
   * bound (shared: 9 counted + 1 control = 10) and it is the same host/ssh
   * session tree, so `kill -- -<pgid>` is just as valid there. A plain command
   * failure (kill's own non-zero exit) is returned as-is: retrying it would just
   * send the same signal twice. A host edit while queued is neither shape: it
   * reports instead of retrying, because the pgid belongs to the old host.
   */
  async execControl(alias: string, command: string, opts: { timeoutMs?: number } = {}): Promise<RemoteExecResult> {
    const started = Date.now()
    const proc = this.procConns.get(alias)
    if (proc !== undefined && proc.connecting === undefined) {
      try {
        const onProc = await this.withControlLane(alias, this.procConns, () =>
          this.runExec(alias, command, { timeoutMs: opts.timeoutMs, bare: true }, this.procConns))
        // Only a CONNECTION-level failure retries on the shared link; a plain
        // non-zero exit must not send the same signal down a second connection.
        if (onProc.error === undefined || !isConnectionFailure(onProc.error)) return this.reportControl(alias, command, onProc)
      } catch (error) {
        if (!(error instanceof ControlLaneBusyError)) {
          // A host edit (or an unexpected failure) while queued: the pgid belongs
          // to the OLD host, so re-sending the kill down the next endpoint's link
          // would signal an unrelated process. Report it instead.
          const detail = error instanceof Error ? error.message : String(error)
          return this.reportControl(alias, command, {
            success: false, exitCode: null, timedOut: false, stdout: '', stderr: '',
            durationMs: Date.now() - started, error: detail,
          })
        }
        // The proc control lane stayed wedged: fall through and land the cancel
        // on the shared connection's reserved control slot (see FALLBACK above).
      }
    }
    const fallback = await this.runBare(alias, command, { timeoutMs: opts.timeoutMs, bare: true }, this.conns)
    return this.reportControl(alias, command, fallback)
  }

  /**
   * Record a control command that did not succeed.
   *
   * `execControl`'s caller in `p2/ssh-proc.ts` fires it as `void ...catch(() =>
   * undefined)` and ignores the resolved value, so a refused channel-open or a
   * control-lane timeout used to vanish. The result is returned unchanged; this
   * only makes the failure visible. Transport errors, timeouts and a non-zero
   * `kill` exit (ESRCH/EPERM) are all reported.
   */
  private reportControl(alias: string, command: string, result: RemoteExecResult): RemoteExecResult {
    if (result.success) return result
    const detail = result.error
      ?? (result.timedOut
        ? 'timed out'
        : result.stderr.trim() !== ''
          ? result.stderr.trim()
          : `exit ${String(result.exitCode)}`)
    console.warn(`[dsh-remote-vs] control command on ${alias} did not land: ${command}: ${detail}`)
    return result
  }

  /**
   * Open one direct-tcpip channel to a TCP target reachable FROM the remote
   * host (`ssh -L` semantics). The caller owns the channel lifecycle.
   *
   * Deliberately NOT routed through `acquireSlot`: that table bounds the pool's
   * own request channels (exec / SFTP) and its ceiling leaves room for the
   * long-lived channels the pool does not count (PTY terminals, the subprocess
   * runtime, the helper). A local forward is the same kind of long-lived
   * channel, so the port panel keeps its own per-alias budget instead.
   *
   * A channel-open failure is NOT a connection failure: sshd answers
   * "administratively prohibited" when forwarding is forbidden and "connect
   * failed" when the remote port is closed — both on a perfectly healthy link,
   * and painting the connection chip red for either would send the user to
   * debug their network. Real transport failures still arrive through the
   * pooled connection's own close/error events.
   */
  async forwardOut(
    alias: string,
    dstHost: string,
    dstPort: number,
    srcPort = 0,
    opts: { dedicated?: boolean } = {},
  ): Promise<{ channel: ClientChannel; dedicated: boolean }> {
    /**
     * Prefer the DEDICATED forward connection (see `forwardConns`). A host that
     * refuses the extra connection still forwards: the fallback is the shared
     * connection, i.e. exactly the old behaviour. The downgrade is logged once per
     * alias — a browser opens several forward channels per page, and one warning
     * per server refusal is information while one per channel is noise.
     *
     * Two short-circuits keep that preference from costing time:
     * - a recent refusal/timeout parks the alias for {@link FORWARD_DEDICATED_BLOCK_MS},
     *   so the next channel goes straight to the shared connection;
     * - while a dedicated dial is already in flight, a second channel rides the
     *   shared connection instead of waiting for the same handshake (it can only
     *   be used by ONE `acquireIn` caller anyway).
     */
    let conn: Client
    let dedicated = opts.dedicated !== false
    // A pooled dedicated connection is EXEMPT from the cooldown (D2-03,
    // mirroring `acquireMonitor`/`acquireProc` and `acquireSftp` below): the
    // cooldown only says "do not pay another dial now" — an abandoned dial
    // may have succeeded after its deadline, and `acquireForward` then returns
    // the pooled link at once (and clears the cooldown), instead of idling an
    // open connection for the full window.
    const pooledForward = this.forwardConns.get(alias)
    const pooledForwardReady = pooledForward !== undefined && pooledForward.connecting === undefined
    if (dedicated && !pooledForwardReady && this.forwardCoolingDown(alias)) dedicated = false
    if (dedicated && this.forwardConns.get(alias)?.connecting !== undefined) dedicated = false
    if (dedicated) {
      try {
        conn = await this.acquireForward(alias)
        this.holdIn(this.forwardConns, alias)
        // A real dedicated connection clears the cooldown: the host accepts them.
        this.forwardBlocked.delete(alias)
      } catch (error) {
        dedicated = false
        this.blockForward(alias, error)
        conn = await this.acquire(alias)
        this.hold(alias)
      }
    } else {
      conn = await this.acquire(alias)
      this.hold(alias)
    }
    /**
     * What the channel-open callback does after the deadline already answered.
     *
     * ssh2 has no channel-open timeout (see `openSession`'s note), so the
     * deadline above can fire while the callback is still in flight. Without
     * this flag a late success would hand back a channel nobody owns — a
     * direct-tcpip that outlives every reference to it. The late channel is
     * closed here instead, and no `close`→`release` handler is attached to it
     * (the hold was already released by the timeout path).
     */
    let settled = false
    try {
      const channel = await withDeadline(
        new Promise<ClientChannel>((resolve, reject) => {
          conn.forwardOut('127.0.0.1', srcPort, dstHost, dstPort, (error, stream) => {
            if (settled) {
              if (error === undefined || error === null) {
                try {
                  stream.close()
                } catch {
                  // Already gone.
                }
              }
              return
            }
            settled = true
            if (error !== undefined && error !== null) reject(error)
            else resolve(stream)
          })
        }),
        CONTROL_TIMEOUT_MS,
        `forwarding channel to ${dstHost}:${dstPort} did not open within ${CONTROL_TIMEOUT_MS / 1000}s`,
      )
      channel.once('close', () => {
        if (dedicated) this.releaseIn(this.forwardConns, alias)
        else this.release(alias)
      })
      this.countChannel(dedicated ? this.forwardConns : this.conns, alias, channel)
      // Only the SHARED path is evidence about the shared link. A dedicated
      // channel that opened says nothing about it (and the dedicated connection's
      // own failures never write health — see `acquireIn`'s `quiet`).
      if (!dedicated) this.markOk(alias)
      return { channel, dedicated }
    } catch (error) {
      settled = true
      if (dedicated) this.releaseIn(this.forwardConns, alias)
      else this.release(alias)
      /**
       * NO `markError` here — deliberately.
       *
       * ssh2 reports EVERY direct-tcpip failure as
       * `(SSH) Channel open failure: <reason>`, and the pool's
       * `CONNECTION_ERROR_RE` matches `channel open fail`. A closed remote port or
       * `AllowTcpForwarding no` therefore LOOKS like a transport failure and used
       * to paint the connection chip red (sending the user to debug a healthy
       * network, and putting the editor into read-only). The function's contract
       * is the opposite: a channel-open refusal is the RULE's failure
       * (`forward.lastError`), while real transport failures surface through the
       * pooled connection's own close/error events.
       */
      throw error
    }
  }

  /**
   * Is this alias's dedicated forward connection in its short cooldown?
   *
   * Expired entries are dropped eagerly so the map cannot grow per alias forever.
   */
  private forwardCoolingDown(alias: string): boolean {
    const until = this.forwardBlocked.get(alias)
    if (until === undefined) return false
    if (Date.now() >= until) {
      this.forwardBlocked.delete(alias)
      return false
    }
    return true
  }

  /** Park the dedicated connection for one alias and log the downgrade, once. */
  private blockForward(alias: string, error: unknown): void {
    this.forwardBlocked.set(alias, Date.now() + FORWARD_DEDICATED_BLOCK_MS)
    this.noteForwardFallback(alias, error)
  }

  /** Log one alias's forward downgrade to the shared connection, once. */
  private noteForwardFallback(alias: string, error: unknown): void {
    if (this.forwardFallbackNoted.has(alias)) return
    this.forwardFallbackNoted.add(alias)
    const detail = error instanceof Error ? error.message : String(error ?? '')
    console.warn(`[dsh-remote-vs] dedicated forward connection to ${alias} failed; using the shared one:`, detail)
  }

  /** Run one callback with a fresh SFTP session (closed afterwards). */
  async withSftp<T>(alias: string, fn: (sftp: SFTPWrapper) => Promise<T>, opts: SftpOptions = {}): Promise<T> {
    // An SFTP session IS a channel, so it takes a slot too — on the budget of the
    // connection it really rides (the dedicated SFTP one, or the shared one when
    // that dial was refused). Never both: the slot protects ONE connection's
    // `MaxSessions` allowance.
    const lane = await this.acquireSftp(alias)
    const slots = this.laneSlots(lane.lane)
    const connMap = this.laneConns(lane.lane)
    const grant = await this.acquireSlot(alias, slots)
    // Hold BEFORE the first await: holding after it leaves a window where the
    // connection has no hold count and is not yet recorded as in use, so the
    // idle timer armed by a concurrent release() could evict it mid-call.
    this.holdIn(connMap, alias)
    try {
      const sftp = await this.openSession(lane.conn, alias, connMap)
      try {
        const limit = opts.timeoutMs ?? SFTP_OP_TIMEOUT_MS
        const result = limit <= 0
          ? await fn(sftp)
          : await withDeadline(fn(sftp), limit, `SFTP operation timed out after ${limit / 1000}s`)
        this.markOk(alias)
        return result
      } finally {
        try {
          sftp.end()
        } catch {
          // Ignore close errors.
        }
      }
    } catch (error) {
      this.noteOpFailure(alias, error)
      throw error
    } finally {
      this.releaseIn(connMap, alias)
      this.releaseSlot(grant)
    }
  }

  /**
   * Run one bulk-transfer callback with a dedicated SFTP session, plus extra
   * channel windows on demand (`addChannel`).
   *
   * Why extra channels: ssh2 (Channel.js `MAX_WINDOW`) and OpenSSH cap ONE SSH
   * channel's window at 2 MiB, so a single channel can never hold 8 MiB of READs
   * in flight however much concurrency the caller asks for; the rest queue
   * client-side. Each extra session is another 2 MiB window. Measured against a
   * real host (96 MiB file, 256 KiB chunks, same total concurrency):
   * 1 channel 28.6 MiB/s, 2 channels 46.1, 4 channels 51.3 — two channels take
   * most of the gain, four cost twice the channels for little more. Uploads
   * showed no such gain (server-side write bound: 46.0 → 50.4 MiB/s), so only
   * downloads spread out.
   *
   * `addChannel` is best-effort and late on purpose: a small download must not
   * pay for a second channel, so the caller opens one only after it has the
   * size. It never queues for a channel slot (a 30 s wait would stall a body that
   * is already streaming) and a late call after the callback settled is a no-op.
   * Every session opened here is closed, and every slot/hold released, when the
   * callback settles — including a partially successful `addChannel`.
   *
   * There is no wall-clock deadline of its own: streaming is progress-bounded by
   * the caller, and the caller also bounds the one-shot SFTP calls it makes
   * around the stream (metadata phase, optional channel opens), because nothing
   * there produces progress to watch.
   */
  async withTransferSftp<T>(
    alias: string,
    fn: (sftp: SFTPWrapper, addChannel: () => Promise<SFTPWrapper | undefined>) => Promise<T>,
  ): Promise<T> {
    const sessions: SFTPWrapper[] = []
    /** Every slot lease this transfer took (from the lane's own table). */
    const grants: SlotGrant[] = []
    let holds = 0
    /** Which lane the transfer got; undefined until the acquisition succeeded. */
    let lane: SftpLane | undefined
    /** Set when the callback settles: a late `addChannel` must not leak resources. */
    let closed = false
    try {
      // ONE lane decision for the whole transfer: every extra channel must ride
      // the same connection as the first one (a second connection would double
      // the handshake the transfer exists to amortise), and every session counts
      // on that connection's own budget.
      const lease = await this.acquireSftp(alias)
      lane = lease.lane
      const slotTable = this.laneSlots(lease.lane)
      const connMap = this.laneConns(lease.lane)
      // An SFTP session IS a channel, so each one takes a slot: the ceiling this
      // protects is the server's MaxSessions, not our own bookkeeping.
      grants.push(await this.acquireSlot(alias, slotTable))
      // Hold BEFORE the first await (same reason as withSftp).
      this.holdIn(connMap, alias)
      holds += 1
      sessions.push(await this.openSession(lease.conn, alias, connMap))
      const addChannel = async (): Promise<SFTPWrapper | undefined> => {
        if (closed) return undefined
        // NEVER queue for an optional channel: a busy host would otherwise delay
        // the body of a download that is already streaming by up to
        // CHANNEL_WAIT_MS, which is worse than one channel.
        const extraGrant = this.tryAcquireSlot(alias, slotTable)
        if (extraGrant === undefined) return undefined
        grants.push(extraGrant)
        this.holdIn(connMap, alias)
        holds += 1
        try {
          const extra = await this.openSession(lease.conn, alias, connMap)
          if (closed) {
            // The transfer settled while this channel was opening; the finally
            // already returned its slot and hold, so close it here.
            try {
              extra.end()
            } catch {
              // Already gone.
            }
            return undefined
          }
          sessions.push(extra)
          return extra
        } catch {
          // The slot and hold this attempt took are released by the finally; one
          // channel still streams the file, so this is not a failure.
          return undefined
        }
      }
      const result = await fn(sessions[0] as SFTPWrapper, addChannel)
      this.markOk(alias)
      return result
    } catch (error) {
      this.noteOpFailure(alias, error)
      throw error
    } finally {
      closed = true
      for (const session of sessions) {
        try {
          session.end()
        } catch {
          // Ignore close errors.
        }
      }
      // The lane is decided inside the try; a failed acquisition took nothing, so
      // there is nothing to give back for it either.
      if (lane !== undefined) {
        for (let i = 0; i < holds; i += 1) this.releaseIn(this.laneConns(lane), alias)
        // Each grant releases the exact row it came from (never an alias lookup:
        // a `drop()` + redial during the transfer leaves a successor row behind).
        for (const grant of grants) this.releaseSlot(grant)
      }
    }
  }

  /**
   * Run one callback on this alias's long-lived BROWSE SFTP session.
   *
   * Why: every list/stat/read used to open its own SFTP session, which is a
   * whole channel-open round trip BEFORE the operation's own round trip. A single
   * folder open is one list plus a stat per entry the explorer probes, and the
   * panel's revision refresh re-lists every open directory, so that open/close
   * churn sat directly on the click-to-pixels path. The session is shared by
   * every browse request for the alias; ssh2 multiplexes concurrent requests
   * over one channel by packet id (the same request map fastGet/fastPut use).
   *
   * Only read-only browse operations use it (`RemoteFiles.list/stat/read`):
   * writes, uploads and downloads keep their own short-lived session, so a
   * mutation never inherits a channel that a previous request may have left in
   * an odd state.
   *
   * The session holds one channel slot and one connection hold while it exists,
   * which is what a per-request session took too, so peak channel usage against
   * the server's MaxSessions does not change. The trade-off is that the slot
   * stays PARKED for up to `BROWSE_IDLE_MS` after the last request: the extras a
   * bulk transfer asks for use `tryAcquireSlot`, so they never wait on it.
   */
  async withBrowseSftp<T>(alias: string, fn: (sftp: SFTPWrapper) => Promise<T>, opts: SftpOptions = {}): Promise<T> {
    let lease: { state: BrowseChannel; sftp: SFTPWrapper }
    try {
      lease = await this.leaseBrowse(alias)
    } catch (error) {
      // A channel/subsystem OPEN failure used to happen before this method's own
      // catch (the lease sat outside the try), so the chip stayed healthy while
      // every listing failed — exactly what MaxSessions exhaustion looks like.
      // A budget that ran out while OPENING is still a budget, not a dead link.
      this.noteOpFailure(alias, error)
      throw error
    }
    const limit = opts.timeoutMs ?? SFTP_OP_TIMEOUT_MS
    try {
      const result = limit <= 0
        ? await fn(lease.sftp)
        : await withDeadline(fn(lease.sftp), limit, `SFTP operation on ${alias} timed out after ${limit / 1000}s`)
      this.markOk(alias)
      return result
    } catch (error) {
      // A request that never answered stays queued inside ssh2, and this session
      // was already handed to other browse operations. Mark it stale: the next
      // lease retires it (leaseBrowse), and operations sharing it fail fast
      // instead of waiting out their own deadlines. Retiring the session is
      // orthogonal to the link's health: a slow listing is not a dead link.
      if (error instanceof DeadlineError) {
        lease.state.stale = true
      } else {
        this.noteOpFailure(alias, error)
      }
      throw error
    } finally {
      this.touchBrowse(alias, lease.state)
    }
  }

  /** Upload one local file to an absolute remote path (parallel fastPut). */
  async putFile(alias: string, localPath: string, remotePath: string): Promise<void> {
    // A bulk upload must NOT run under the per-operation deadline: the helper
    // tarball is ~45 MB, so a fixed 60 s wall clock aborts a healthy transfer on
    // a slow link and reports it as a timeout. That was the intent all along —
    // but `withSftp` wrapped this callback in its own 60 s deadline anyway, so
    // the opt-out below is what makes it true. Progress is the bound instead:
    // any chunk resets the clock, and a stream that stops moving for
    // UPLOAD_IDLE_MS is the actual failure.
    await this.withSftp(alias, async (sftp) => {
      await new Promise<void>((resolve, reject) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (error?: Error): void => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          if (error === undefined) resolve()
          else reject(error)
        }
        const arm = (): void => {
          if (timer !== undefined) clearTimeout(timer)
          timer = setTimeout(() => {
            try {
              sftp.end()
            } catch {
              // Ignore close errors; finish() still rejects.
            }
            finish(new Error(`SFTP upload stalled: no progress for ${UPLOAD_IDLE_MS / 1000}s`))
          }, UPLOAD_IDLE_MS)
          timer.unref?.()
        }
        arm()
        // ssh2's fastPut defaults to 64 concurrent WRITEs but only 32 KiB per
        // chunk; 256 KiB chunks amortise the two round trips per write (request
        // + status) and are what the sibling Tauri tool measured fastest for the
        // same library. Progress still arms the idle bound on every step.
        sftp.fastPut(localPath, remotePath, {
          concurrency: 64,
          chunkSize: 256 * 1024,
          step: () => { arm() },
        }, (error) => {
          finish(error === undefined || error === null ? undefined : new Error(error.message))
        })
      })
      // `timeoutMs: 0` = no wall clock; the idle timer above is the bound.
    }, { timeoutMs: 0 })
  }

  // ------------------------------------------------------------ internals

  /**
   * Open one SFTP session under its own deadline.
   *
   * ssh2 has no channel-open timeout: a server that never answers leaves this
   * promise pending forever, which pins the connection's hold count and blocks
   * idle re-arming (the "SSH looks dead" symptom) while the HTTP request hangs.
   *
   * The deadline is spelled out here instead of wrapped around the promise
   * because the ANSWER can arrive after it: `conn.sftp`'s callback is the only
   * place that can still see the session, and a late one would otherwise leak a
   * server-side channel that no slot or hold accounts for (the caller has long
   * returned its own and moved on).
   *
   * `alias`/`map` name the connection the session rides, so the channel it holds
   * is counted on the right lane (see `countChannel`).
   */
  private openSession(conn: Client, alias: string, map: Map<string, Pooled>): Promise<SFTPWrapper> {
    return new Promise<SFTPWrapper>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new DeadlineError(`SFTP session open timed out after ${SFTP_OP_TIMEOUT_MS / 1000}s`))
      }, SFTP_OP_TIMEOUT_MS)
      timer.unref?.()
      const finish = (error: unknown, session?: SFTPWrapper): void => {
        if (settled) {
          // Deadline first, answer later: the session is ours alone, so close it.
          try {
            session?.end()
          } catch {
            // Already gone.
          }
          return
        }
        settled = true
        clearTimeout(timer)
        if (error !== undefined && error !== null) {
          reject(error)
          return
        }
        // Counted only when it is really handed over: a session that answers
        // after the deadline is closed above and was never one of ours.
        this.countChannel(map, alias, session as SFTPWrapper)
        resolve(session as SFTPWrapper)
      }
      try {
        conn.sftp((error, session) => finish(error, session))
      } catch (error) {
        // ssh2 can throw synchronously (e.g. on a dead connection).
        finish(error)
      }
    })
  }

  /**
   * Take the browse channel for one operation (open it on first use).
   *
   * The returned lease counts as one in-flight operation; the caller's `finally`
   * calls touchBrowse(). An open failure takes neither a slot nor a hold, so a
   * failed host does not leave the pool's accounting skewed.
   */
  private async leaseBrowse(alias: string): Promise<{ state: BrowseChannel; sftp: SFTPWrapper }> {
    const state = this.browseState(alias)
    // A session whose request hit its deadline is not trusted any more: retire it
    // NOW instead of handing it to the request that just arrived. Waiting for the
    // operations on it to drain looked safer, but any continuous browse traffic
    // (a hover prefetch every few seconds is enough) keeps `active` above zero and
    // postpones the retirement forever, so every subsequent list/stat/read paid
    // the full 60 s deadline. Peers sharing the retired session fail fast (the
    // close settles their requests) instead of waiting each of them out.
    if (state.stale) {
      this.evictBrowse(alias, state)
      return this.leaseBrowse(alias)
    }
    if (state.idle !== undefined) {
      clearTimeout(state.idle)
      state.idle = undefined
    }
    if (state.session !== undefined) {
      state.active += 1
      return { state, sftp: state.session }
    }
    if (state.opening === undefined) state.opening = this.openBrowse(alias, state)
    const opening = state.opening
    try {
      const sftp = await opening
      state.active += 1
      return { state, sftp }
    } finally {
      // Several callers may await the same open; clearing the shared field is
      // safe because each of them holds its own reference to the promise, and
      // the successful path has already stored `session` by now.
      if (state.opening === opening) state.opening = undefined
    }
  }

  /**
   * Open the browse session: a channel slot + a connection hold + the SFTP
   * session itself, all released together by evictBrowse().
   *
   * The lane is chosen HERE, once per session, and recorded on the state: the
   * eviction path must give the slot and the hold back to the connection that
   * actually served the session (dedicated SFTP, or the shared fallback).
   */
  private async openBrowse(alias: string, state: BrowseChannel): Promise<SFTPWrapper> {
    const lane = await this.acquireSftp(alias)
    state.lane = lane.lane
    const slots = this.laneSlots(lane.lane)
    const connMap = this.laneConns(lane.lane)
    // `drop()` while the lane dial was pending evicts the browse state; do not
    // attach a fresh slot/hold to a state nobody owns any more.
    if (this.browsed.get(alias) !== state) {
      throw new Error(`host ${alias} was disconnected while opening the browse session`)
    }
    const slotGrant = await this.acquireSlot(alias, slots)
    if (this.browsed.get(alias) !== state) {
      // Same race after a slot wait: return the exact grant we were given.
      this.releaseSlot(slotGrant)
      throw new Error(`host ${alias} was disconnected while opening the browse session`)
    }
    state.slotGrant = slotGrant
    // Hold before the first await, for the same reason withSftp does: a
    // concurrent release() must not arm idle eviction mid-open.
    this.holdIn(connMap, alias)
    state.leased = true
    try {
      const sftp = await this.openSession(lane.conn, alias, connMap)
      // The host can be dropped while the session is opening: the slot and hold
      // are already returned and nobody would ever close this channel, so refuse
      // it instead of handing out a session on a dead connection.
      if (this.browsed.get(alias) !== state || !state.leased) {
        try {
          sftp.end()
        } catch {
          // Already gone.
        }
        throw new Error(`host ${alias} was disconnected while opening the browse session`)
      }
      state.session = sftp
      // The channel can die on its own (remote restart, network blip). Clearing
      // bookkeeping here means the next browse operation reopens instead of
      // talking to a dead wrapper; a close we initiated is ignored because the
      // session has already been detached by evictBrowse().
      sftp.on('close', () => {
        if (state.session !== sftp) return
        state.session = undefined
        this.evictBrowse(alias, state)
      })
      return sftp
    } catch (error) {
      this.evictBrowse(alias, state)
      throw error
    }
  }

  /** One completed browse operation: idle-close the channel when it is unused. */
  private touchBrowse(alias: string, state: BrowseChannel): void {
    if (state.active > 0) state.active -= 1
    if (state.active > 0) return
    if (state.stale) {
      // The operation that timed out has settled, so nobody else is using the
      // channel: drop it now and let the next request open a fresh session.
      this.evictBrowse(alias, state)
      return
    }
    if (state.idle !== undefined) clearTimeout(state.idle)
    state.idle = setTimeout(() => {
      state.idle = undefined
      // The state may have been evicted (and replaced by a NEW session) while
      // this timer was pending — a tied eviction would close that successor.
      if (state.active === 0) this.evictBrowse(alias, state)
    }, BROWSE_IDLE_MS)
    state.idle.unref?.()
  }

  /**
   * Close the browse session and give its slot and hold back. Idempotent; every
   * way the session can end (idle, open failure, channel close, connection drop)
   * goes through here so the accounting cannot drift.
   *
   * `expected` ties the eviction to ONE session object: a timer or a channel
   * `close` event that fires after the state was already replaced must not close
   * its successor. Callers that end the connection (drop/dispose) omit it.
   */
  private evictBrowse(alias: string, expected?: BrowseChannel): void {
    const state = this.browsed.get(alias)
    if (state === undefined) return
    if (expected !== undefined && state !== expected) return
    this.browsed.delete(alias)
    if (state.idle !== undefined) {
      clearTimeout(state.idle)
      state.idle = undefined
    }
    const session = state.session
    state.session = undefined
    if (session !== undefined) {
      try {
        session.end()
      } catch {
        // Already gone.
      }
    }
    if (state.leased) {
      state.leased = false
      // Back to the connection that served it: the dedicated SFTP one, or the
      // shared fallback (never both — that was the lane decision in openBrowse).
      this.releaseIn(this.laneConns(state.lane), alias)
      if (state.slotGrant !== undefined) {
        this.releaseSlot(state.slotGrant)
        state.slotGrant = undefined
      }
    }
  }

  private browseState(alias: string): BrowseChannel {
    const existing = this.browsed.get(alias)
    if (existing !== undefined) return existing
    const created: BrowseChannel = {
      session: undefined,
      opening: undefined,
      active: 0,
      stale: false,
      leased: false,
      slotGrant: undefined,
      lane: 'shared',
      idle: undefined,
    }
    this.browsed.set(alias, created)
    return created
  }

  /**
   * Take one channel slot for `alias` on the budget `slots` names, waiting FIFO
   * when the limit is reached. The wait is bounded: waiting forever behind a peer
   * that never finishes is worse than a readable error naming the cause.
   *
   * `slots` defaults to the SHARED connection's exec budget — the table every
   * caller meant before the lanes existed; dedicated-lane callers pass theirs.
   *
   * Returns a {@link SlotGrant} bound to the exact `Slots` object the slot came
   * from; the caller MUST release that grant (not look the row up by alias), so
   * a `drop()` + redial in between cannot make an old holder decrement or hand a
   * slot to the successor generation's table.
   *
   * `signal` is the exec route's M-06 cancel handle: an abort marks the waiter
   * as taken, splices it out of the FIFO and rejects immediately instead of
   * sitting out CHANNEL_WAIT_MS. The grant/handover path is unchanged and every
   * existing caller simply omits it.
   */
  private async acquireSlot(alias: string, slots: Map<string, Slots> = this.slots, signal?: AbortSignal): Promise<SlotGrant> {
    const { limit, noun } = this.budgetOf(slots)
    const state = this.slotState(alias, slots)
    if (state.active < limit) {
      state.active += 1
      return { alias, slots, state }
    }
    // A grant that lands after `drop()` bumped the generation belongs to a
    // host identity that no longer exists (the monitor lane checks the same
    // generation after its dial). The granted slot lives on the orphaned
    // state `drop()` removed from the table, so refusing here leaks nothing.
    const generation = this.dropGenerations.get(alias) ?? 0
    await new Promise<void>((resolve, reject) => {
      const waiter: SlotWaiter = { granted: false, resolve, reject, timer: undefined }
      waiter.timer = setTimeout(() => {
        // Whoever gets here first wins: a handover that already ran has taken
        // this waiter out of the queue and granted it, so the timeout must not
        // reject a slot its caller is about to use.
        if (waiter.granted) return
        waiter.granted = true
        const index = state.queue.indexOf(waiter)
        if (index >= 0) state.queue.splice(index, 1)
        reject(new Error(
          `remote host ${alias} is busy: ${limit} ${noun} already hold channels `
          + `(this one waited ${CHANNEL_WAIT_MS / 1000}s — retry once the earlier work finishes)`,
        ))
      }, CHANNEL_WAIT_MS)
      waiter.timer.unref?.()
      state.queue.push(waiter)
      if (signal !== undefined) {
        const onAbort = (): void => {
          if (waiter.granted) return
          waiter.granted = true
          const index = state.queue.indexOf(waiter)
          if (index >= 0) state.queue.splice(index, 1)
          if (waiter.timer !== undefined) clearTimeout(waiter.timer)
          reject(new Error('cancelled by user'))
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    if ((this.dropGenerations.get(alias) ?? 0) !== generation) {
      throw new Error(`remote host ${alias} changed while waiting for a channel slot (retry the operation)`)
    }
    return { alias, slots, state }
  }

  /**
   * The ceiling and the wording of one budget.
   *
   * The TABLE is the budget's identity: a caller that hands in a table gets that
   * budget's own ceiling AND its own nouns, so a full network lane says "2
   * network operations already hold channels" and a full git lane says "2 git
   * commands already hold channels" instead of borrowing the exec sentence — a
   * user reading "5 operations" about a two-slot lane would go looking for
   * operations that do not exist. A new budget is described here, once.
   */
  private budgetOf(slots: Map<string, Slots>): { limit: number; noun: string } {
    if (slots === this.netSlots) return { limit: NET_CHANNEL_LIMIT, noun: 'network operations' }
    if (slots === this.gitSlots) return { limit: GIT_CHANNEL_LIMIT, noun: 'git commands' }
    // The monitor connection is not part of the shared-connection ledger either:
    // it has its own `MaxSessions` and the sampler is single-flight, so the two
    // slots only cover a steady probe plus a forgotten one being replaced.
    if (slots === this.monitorSlots) return { limit: MONITOR_CHANNEL_LIMIT, noun: 'monitor samples' }
    if (slots === this.procSlots) return { limit: PROC_CHANNEL_LIMIT, noun: 'agent-shell sessions' }
    // The dedicated file connection is not part of the shared-connection ledger,
    // so it keeps the ceiling the transfer measurement landed on.
    if (slots === this.sftpSlots) return { limit: SFTP_CHANNEL_LIMIT, noun: 'operations' }
    return { limit: CHANNEL_LIMIT, noun: 'operations' }
  }

  /**
   * Take one channel slot only if one is free RIGHT NOW; never queue.
   *
   * Optional work (a bulk transfer's second channel) must not wait behind
   * `CHANNEL_WAIT_MS` of other operations: a "best effort" extra channel that
   * delays the body of an already-streaming download by 30 s is worse than the
   * one channel the transfer would have used anyway. A queued waiter also blocks
   * the attempt on purpose — it has been waiting longer, and stealing its slot
   * would just move the wait.
   *
   * Returns the grant the caller must pass back to `releaseSlot` (undefined when
   * nothing was taken).
   */
  private tryAcquireSlot(alias: string, slots: Map<string, Slots> = this.slots): SlotGrant | undefined {
    const { limit } = this.budgetOf(slots)
    const state = this.slotState(alias, slots)
    if (state.active >= limit || state.queue.length > 0) return undefined
    state.active += 1
    return { alias, slots, state }
  }

  /** Reject every queued slot waiter of one alias (called by `drop`). */
  private rejectSlotWaiters(alias: string, slots: Map<string, Slots>): void {
    const state = slots.get(alias)
    if (state === undefined) return
    for (const waiter of state.queue.splice(0)) {
      if (waiter.granted) continue
      waiter.granted = true
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
      waiter.reject(new Error(`remote host ${alias} changed while waiting for a channel slot (retry the operation)`))
    }
  }

  /**
   * Give a slot back to the budget it was granted from, handing it straight to
   * that row's longest waiter.
   *
   * Identity, not alias lookup: after `drop()` the alias' row has been replaced
   * (or is absent) and the grant's `state` is the ORPHANED old row. Decrementing
   * that old row is correct (its in-flight channels are ending with the old
   * connection) and it must never `shift` a waiter off the successor's row or
   * delete the successor's row. The map cleanup only fires when the map still
   * points at the same object — an old row that reaches zero simply disappears
   * with its last reference.
   */
  private releaseSlot(grant: SlotGrant): void {
    const { alias, slots, state } = grant
    const waiter = state.queue.shift()
    if (waiter !== undefined) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
      waiter.granted = true
      waiter.resolve()
      return
    }
    if (state.active > 0) state.active -= 1
    if (state.active === 0 && slots.get(alias) === state) slots.delete(alias)
  }

  private slotState(alias: string, slots: Map<string, Slots>): Slots {
    const existing = slots.get(alias)
    if (existing !== undefined) return existing
    const created: Slots = { active: 0, queue: [] }
    slots.set(alias, created)
    return created
  }

  /** The control-lane ceiling for one connection class (see {@link SHARED_CONTROL_LIMIT}). */
  private controlLimit(connMap: Map<string, Pooled>): number {
    return connMap === this.procConns ? PROC_CONTROL_LIMIT : 1
  }

  /** The control-lane row for (connection map, alias). */
  private controlState(connMap: Map<string, Pooled>, alias: string): { gate: ControlGate; gates: Map<string, ControlGate> } {
    let gates = this.controlGates.get(connMap)
    if (gates === undefined) {
      gates = new Map<string, ControlGate>()
      this.controlGates.set(connMap, gates)
    }
    let gate = gates.get(alias)
    if (gate === undefined) {
      gate = { active: 0, queue: [] }
      gates.set(alias, gate)
    }
    return { gate, gates }
  }

  /**
   * Take one control-lane slot without waiting; undefined when the lane is busy.
   * Used by the setsid probe: a probe is an optimization and must not queue a
   * user operation behind a kill window — when the lane is busy it stands down
   * (false, not cached) and the command runs unwrapped until the next exec.
   */
  private tryAcquireControl(alias: string, connMap: Map<string, Pooled>): ControlGate | undefined {
    const { gate } = this.controlState(connMap, alias)
    if (gate.active >= this.controlLimit(connMap) || gate.queue.length > 0) return undefined
    gate.active += 1
    return gate
  }

  /**
   * Take one control-lane slot, queueing FIFO for it when the lane is full.
   * Used by group kills / execControl: these must never be refused, so they wait
   * up to {@link CONTROL_WAIT_MS} rather than open a channel past `MaxSessions`.
   */
  private async acquireControl(alias: string, connMap: Map<string, Pooled>): Promise<ControlGate> {
    const immediate = this.tryAcquireControl(alias, connMap)
    if (immediate !== undefined) return immediate
    const { gate } = this.controlState(connMap, alias)
    const generation = this.dropGenerations.get(alias) ?? 0
    await new Promise<void>((resolve, reject) => {
      const waiter: ControlWaiter = { granted: false, resolve, reject, timer: undefined }
      waiter.timer = setTimeout(() => {
        if (waiter.granted) return
        waiter.granted = true
        const index = gate.queue.indexOf(waiter)
        if (index >= 0) gate.queue.splice(index, 1)
        reject(new ControlLaneBusyError(`remote host ${alias} is busy: the control channel lane did not free up within ${CONTROL_WAIT_MS / 1000}s`))
      }, CONTROL_WAIT_MS)
      waiter.timer.unref?.()
      gate.queue.push(waiter)
    })
    if ((this.dropGenerations.get(alias) ?? 0) !== generation) {
      throw new Error(`remote host ${alias} changed while waiting for a control channel`)
    }
    return gate
  }

  /** Hand a control-lane slot to the longest-queued kill, or give it back. */
  private releaseControl(connMap: Map<string, Pooled>, alias: string, gate: ControlGate): void {
    const waiter = gate.queue.shift()
    if (waiter !== undefined) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
      waiter.granted = true
      waiter.resolve()
      return
    }
    if (gate.active > 0) gate.active -= 1
    if (gate.active !== 0) return
    const gates = this.controlGates.get(connMap)
    // Only delete the row when it is still THIS gate: after a `drop`, a successor
    // generation may already own a fresh gate under the same alias.
    if (gates?.get(alias) === gate) gates.delete(alias)
  }

  /** Reject every queued control waiter of one alias and forget its lane row (called by `drop`). */
  private rejectControlWaiters(alias: string, connMap: Map<string, Pooled>): void {
    const gates = this.controlGates.get(connMap)
    const gate = gates?.get(alias)
    if (gate === undefined) return
    for (const waiter of gate.queue.splice(0)) {
      if (waiter.granted) continue
      waiter.granted = true
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
      waiter.reject(new Error(`remote host ${alias} changed while waiting for a control channel (retry the operation)`))
    }
    // An in-flight control command from the old generation keeps its gate object
    // and can only decrement that orphaned gate when it ends; the next host gets
    // a fresh row and does not queue behind a dead link's command.
    gates?.delete(alias)
  }

  /**
   * Whether this alias offers a util-linux-style `setsid --wait` — the only
   * shape that both detaches the command into its own session AND reports its
   * exit code (p2/ssh-proc.ts:7-21 learned that plain `setsid` double-forks and
   * the channel then reports the wrapper's exit 0, which would turn every exit
   * fact into fiction). The probe also verifies status propagation, so a broken
   * setsid fails it instead of quietly corrupting exit codes.
   *
   * Probed once per alias: the probe is a whole extra channel, and exec is the
   * hot path (SCM polling, search, agent tools). A remote without a compatible
   * setsid keeps the pre-existing behaviour, where a timeout can only close the
   * channel, and says so in the log.
   *
   * The capability is a property of the HOST, not of one link, so the probe may
   * ride any pooled connection: a monitor sample probes over its own dedicated
   * connection instead of waking the shared one (otherwise "monitoring only"
   * would still dial a second connection per host on the first sample).
   *
   * Only SUCCESS is remembered. A failed probe means "this host has no
   * setsid OR this one call did not get through", and folding the second case
   * into the first would be permanent: a single transient blip — a dropped
   * connection, a 15 s probe timeout on a slow link — would silently switch the
   * alias to the unwrapped path for the rest of the process, i.e. quietly
   * disable the kill this wrapper exists to perform. Every other backoff in
   * this codebase retries rather than blacklisting; so does this one now.
   */
  private supportsSetsid(alias: string, connMap: Map<string, Pooled> = this.conns): Promise<boolean> {
    const cached = this.setsidProbes.get(alias)
    if (cached !== undefined) return cached
    // `bare`: a capability probe must not spend a counted channel budget or wrap
    // itself. It DOES take the connection's control lane — the same bounded lane
    // the group kill uses — but never waits for it: when a kill owns the lane the
    // probe stands down (and is not remembered), so it can never push the
    // connection past `MaxSessions` nor delay the kill.
    const probe = this.probeSetsid(alias, connMap)
    this.setsidProbes.set(alias, probe)
    void probe.then((supported) => {
      // Forget a negative answer so the next exec probes again; a positive one
      // is a property of the host and stays until the connection is dropped.
      if (!supported && this.setsidProbes.get(alias) === probe) this.setsidProbes.delete(alias)
    })
    return probe
  }

  /** The one-shot `setsid` probe, under the control lane (non-blocking). */
  private async probeSetsid(alias: string, connMap: Map<string, Pooled>): Promise<boolean> {
    const gate = this.tryAcquireControl(alias, connMap)
    if (gate === undefined) return false
    try {
      const result = await this.runExec(alias, SETSID_PROBE, { timeoutMs: CONTROL_TIMEOUT_MS, bare: true }, connMap)
      return result.stdout.includes(SETSID_PROBE_MARK)
    } catch {
      return false
    } finally {
      this.releaseControl(connMap, alias, gate)
    }
  }

  /** Hold the connection against idle eviction (balanced by release). */
  private hold(alias: string): void {
    this.holdIn(this.conns, alias)
  }

  private holdIn(map: Map<string, Pooled>, alias: string): void {
    const pooled = map.get(alias)
    if (pooled === undefined) return
    pooled.held += 1
    pooled.lastUse = Date.now()
    if (pooled.timer !== undefined) {
      clearTimeout(pooled.timer)
      pooled.timer = undefined
    }
  }

  private release(alias: string): void {
    this.releaseIn(this.conns, alias)
  }

  /**
   * Count one SSH channel that is now open on a pooled connection, and give the
   * number back when the channel closes.
   *
   * `held` is NOT this number (see `Pooled.channels`): a jump tunnel pins the
   * jump host twice for its single channel, and `stats()` reports both, so the
   * monitor page never prints a hold count as a channel count. The close listener
   * mutates the entry OBJECT it was registered on, so a channel that outlives its
   * entry cannot decrement the counter of a successor entry.
   *
   * The entry is looked up when the channel is COUNTED, so a session that answers
   * pathologically late (after `drop()` and a fresh dial) is charged to the
   * successor entry and given back when it closes. Accepted: the window needs a
   * reply that outlives a host edit, the number is diagnostic, and the pair is
   * still symmetric (one increment, one decrement).
   */
  private countChannel(
    map: Map<string, Pooled>,
    alias: string,
    channel: { on?: (event: 'close', listener: () => void) => unknown },
  ): void {
    const pooled = map.get(alias)
    // Nothing to count against, or a stand-in channel that cannot report its own
    // close: counting THAT would leave a number nothing can ever give back.
    if (pooled === undefined || typeof channel.on !== 'function') return
    // A gate seeds a pooled entry by hand, and that literal has no counter (the
    // map is plain JS at runtime): start it at zero instead of producing NaN.
    pooled.channels = ((pooled.channels as number | undefined) ?? 0) + 1
    let counted = true
    channel.on('close', () => {
      if (!counted) return
      counted = false
      if (pooled.channels > 0) pooled.channels -= 1
    })
  }

  /**
   * Give one connection hold back.
   *
   * Holds are attributed to the OLDEST outstanding entry of this (map, alias),
   * not blindly to `map.get(alias)`: `drop()` and a link close evict a `Pooled`
   * entry while operations still hold it, and a successor entry for the same
   * alias starts at zero. Retired entries stay on a small ledger until their
   * holds drain (see `evictFrom`), so an old holder's release decrements the old
   * entry (or an older one), never the successor's count — a successor's hold
   * can only be decremented by a release after every older hold is gone, so it
   * can never be undercounted (and idle-evicted while a user still holds it).
   */
  private releaseIn(map: Map<string, Pooled>, alias: string): void {
    const retired = this.oldestRetiredHold(map, alias)
    if (retired !== undefined) {
      if (retired.held > 0) retired.held -= 1
      retired.lastUse = Date.now()
      if (retired.held === 0) this.dropRetiredHold(map, alias, retired)
      return
    }
    const pooled = map.get(alias)
    if (pooled === undefined) return
    if (pooled.held > 0) pooled.held -= 1
    pooled.lastUse = Date.now()
    if (pooled.held > 0) return
    this.armIdle(map, alias, pooled)
  }

  /** Arm the 30-minute idle eviction for an entry with no live holds. */
  private armIdle(map: Map<string, Pooled>, alias: string, pooled: Pooled): void {
    if (pooled.timer !== undefined) clearTimeout(pooled.timer)
    // Evict ONLY this map: the idle timer of the shell connection must not close
    // the shared connection (and vice versa) — they serve different consumers.
    pooled.timer = setTimeout(() => this.evictFrom(map, alias), IDLE_MS)
    if (typeof pooled.timer === 'object' && 'unref' in pooled.timer) pooled.timer.unref()
  }

  /** Remember an entry evicted while operations still held it (see `releaseIn`). */
  private rememberRetiredHold(map: Map<string, Pooled>, alias: string, pooled: Pooled): void {
    if (pooled.held <= 0) return
    let byAlias = this.retiredHolds.get(map)
    if (byAlias === undefined) {
      byAlias = new Map<string, Pooled[]>()
      this.retiredHolds.set(map, byAlias)
    }
    const list = byAlias.get(alias)
    if (list === undefined) byAlias.set(alias, [pooled])
    else list.push(pooled)
  }

  /** The oldest retired entry of this (map, alias) that still has an outstanding hold. */
  private oldestRetiredHold(map: Map<string, Pooled>, alias: string): Pooled | undefined {
    const list = this.retiredHolds.get(map)?.get(alias)
    if (list === undefined) return undefined
    for (const entry of list) if (entry.held > 0) return entry
    return undefined
  }

  /** Remove a drained retired entry from the ledger. */
  private dropRetiredHold(map: Map<string, Pooled>, alias: string, pooled: Pooled): void {
    const byAlias = this.retiredHolds.get(map)
    const list = byAlias?.get(alias)
    if (byAlias === undefined || list === undefined) return
    const index = list.indexOf(pooled)
    if (index >= 0) list.splice(index, 1)
    if (list.length === 0) byAlias.delete(alias)
  }

  private async acquire(alias: string): Promise<Client> {
    return this.acquireIn(this.conns, alias)
  }

  /** `acquire` for the dedicated PTY connection map. */
  private async acquireShell(alias: string): Promise<Client> {
    return this.acquireIn(this.shellConns, alias)
  }

  /**
   * `acquire` for the dedicated port-forward connection map.
   *
   * `quiet`: a dedicated forward connection is an OPTIMIZATION. If the server
   * refuses it (MaxStartups, `MaxSessions`, a per-source limit) the forward still
   * works over the shared connection, so the shared link is healthy — painting
   * the connection chip red here would send the user to debug a network that is
   * fine (and `forwardOut` reports the rule's own error separately).
   *
   * The dial also gets its OWN short budget ({@link FORWARD_DEDICATED_BUDGET_MS}):
   * a server that silently drops the extra connection would otherwise make every
   * forward channel wait the full connect watchdog before falling back. The
   * abandoned dial keeps running — if it eventually succeeds the connection is
   * pooled and the next channel uses it; its failure is already handled inside
   * `acquireIn`.
   */
  private async acquireForward(alias: string): Promise<Client> {
    const dialing = this.acquireIn(this.forwardConns, alias, true)
    try {
      return await withDeadline(
        dialing,
        FORWARD_DEDICATED_BUDGET_MS,
        `dedicated forward connection to ${alias} did not settle within ${FORWARD_DEDICATED_BUDGET_MS / 1000}s`,
      )
    } catch (error) {
      // The race's loser must never surface as an unhandled rejection: the pool
      // still owns it (its own success/failure updates the map).
      void dialing.catch(() => undefined)
      throw error
    }
  }

  /**
   * Take the connection a FILE operation should ride: the dedicated SFTP one,
   * else the shared one (recorded as the fallback).
   *
   * Same three-part shape as the PTY/forward precedents, for the same reasons:
   *
   * 1. `quiet` on the dial — a dedicated connection is an optional isolation, so
   *    the server refusing it (MaxStartups, a per-user limit) says nothing about
   *    the shared link and must not paint the connection chip red.
   * 2. A short own budget ({@link SFTP_DEDICATED_BUDGET_MS}) — browsing is one
   *    request per folder, so waiting out the 45 s connect watchdog before falling
   *    back would freeze the explorer. The abandoned dial keeps running: if it
   *    eventually succeeds the connection is pooled and the next request uses it.
   * 3. A cooldown ({@link SFTP_DEDICATED_BLOCK_MS}) — without it every browse
   *    request would pay that budget again. A success or `drop()` clears it.
   *
   * The shared fallback's own dial failure is NOT quiet (it is a real link
   * failure and `acquire` reports it as one).
   */
  private async acquireSftp(alias: string): Promise<{ conn: Client; lane: SftpLane }> {
    // A dedicated connection that is already POOLED is used even inside the
    // cooldown (D2-03, mirroring `acquireMonitor`/`acquireProc`): the
    // cooldown only says "do not pay another dial now" — an abandoned dial
    // may have succeeded after its deadline, and idling it for the full
    // window would leave `sftpFallback` set next to an open dedicated link.
    // `acquireIn` returns the pooled connection at once below, and the
    // success path clears blocked + fallback exactly as a fresh dial does.
    const pooled = this.sftpConns.get(alias)
    const pooledReady = pooled !== undefined && pooled.connecting === undefined
    if (!this.sftpCoolingDown(alias) || pooledReady) {
      const dialing = this.acquireIn(this.sftpConns, alias, true)
      try {
        const conn = await withDeadline(
          dialing,
          SFTP_DEDICATED_BUDGET_MS,
          `dedicated file connection to ${alias} did not settle within ${SFTP_DEDICATED_BUDGET_MS / 1000}s`,
        )
        // A real dedicated connection clears the downgrade: the host accepts them.
        this.sftpBlocked.delete(alias)
        this.sftpFallback.delete(alias)
        return { conn, lane: 'sftp' }
      } catch (error) {
        // The race's loser must never surface as an unhandled rejection: the pool
        // still owns it (its own success/failure updates the map).
        void dialing.catch(() => undefined)
        this.blockSftp(alias, error)
      }
    }
    const conn = await this.acquire(alias)
    this.sftpFallback.add(alias)
    return { conn, lane: 'shared' }
  }

  /** The pooled map behind a lane: the dedicated SFTP connection, or the shared one. */
  private laneConns(lane: SftpLane): Map<string, Pooled> {
    return lane === 'sftp' ? this.sftpConns : this.conns
  }

  /** The channel budget behind a lane: each connection has its own `MaxSessions`. */
  private laneSlots(lane: SftpLane): Map<string, Slots> {
    return lane === 'sftp' ? this.sftpSlots : this.slots
  }

  /**
   * Is this alias's dedicated SFTP connection in its short cooldown?
   *
   * Expired entries are dropped eagerly so the map cannot grow per alias forever.
   */
  private sftpCoolingDown(alias: string): boolean {
    const until = this.sftpBlocked.get(alias)
    if (until === undefined) return false
    if (Date.now() >= until) {
      this.sftpBlocked.delete(alias)
      return false
    }
    return true
  }

  /** Park the dedicated SFTP connection for one alias and log the downgrade, once. */
  private blockSftp(alias: string, error: unknown): void {
    this.sftpBlocked.set(alias, Date.now() + SFTP_DEDICATED_BLOCK_MS)
    this.sftpFallback.add(alias)
    this.noteSftpFallback(alias, error)
  }

  /** Log one alias's file-operation downgrade to the shared connection, once. */
  private noteSftpFallback(alias: string, error: unknown): void {
    if (this.sftpFallbackNoted.has(alias)) return
    this.sftpFallbackNoted.add(alias)
    const detail = error instanceof Error ? error.message : String(error ?? '')
    console.warn(`[dsh-remote-vs] dedicated file connection to ${alias} failed; using the shared one:`, detail)
  }

  private async acquireIn(map: Map<string, Pooled>, alias: string, quiet = false): Promise<Client> {
    const pooled = map.get(alias)
    if (pooled !== undefined && pooled.connecting !== undefined) return pooled.connecting
    if (pooled !== undefined) {
      pooled.lastUse = Date.now()
      return pooled.conn
    }
    const entry: Pooled = {
      conn: undefined as unknown as Client,
      timer: undefined,
      lastUse: Date.now(),
      connecting: undefined,
      held: 0,
      channels: 0,
    }
    map.set(alias, entry)
    /**
     * The entry object IS the ownership token: `drop()` deletes it and a later
     * `acquire()` creates a NEW one, so comparing identity answers "does this
     * dial still own the alias?" without any extra field.
     *
     * Both halves matter. Without the success check, a dial that finishes after
     * `drop()` (host edited/deleted while connecting) leaves a live connection
     * nobody can ever close: the entry is out of the map, `release()` is a no-op
     * so no idle timer arms, and `dispose()` only walks the map. Without the
     * failure check, a failed OLD dial deletes the NEW entry by alias.
     */
    entry.connecting = this.dial(alias, (egress) => {
      // The entry object is the ownership token (see just above): a dial that
      // lost the alias must not paint its route on whatever entry now holds it.
      if (map.get(alias) === entry) entry.egress = egress
    }).then(
      (conn) => {
        if (map.get(alias) !== entry) {
          try {
            conn.end()
          } catch {
            // Already gone.
          }
          throw new Error(`host ${alias} was disconnected while connecting`)
        }
        entry.conn = conn
        entry.connecting = undefined
        if (!quiet) this.markOk(alias)
        conn.on('close', () => {
          // The server went away: record it for the status chip, then evict so
          // the next op redials. Our OWN drop() deleted the entry first, so a
          // normal close (idle eviction, host removal) never lands here.
          if (map.get(alias) !== entry) return
          if (!quiet) this.markError(alias, new Error('connection closed'))
          this.evictFrom(map, alias)
        })
        conn.on('error', (error: Error) => {
          if (map.get(alias) !== entry) return
          if (!quiet) this.markError(alias, error)
          this.evictFrom(map, alias)
        })
        // The dial itself does not hold the connection; arm the idle timer once.
        // (Not `releaseIn`: that attributes the release to the oldest outstanding
        // hold, and after a `drop` that would consume an old holder's hold.)
        if (entry.held === 0) this.armIdle(map, alias, entry)
        return conn
      },
      (error) => {
        if (map.get(alias) === entry) {
          map.delete(alias)
          // Only the dial that still OWNS the alias may write its failure to the
          // alias' health: a stale old dial failing after a host edit must not
          // paint the new host's status chip red.
          if (!quiet) this.markError(alias, error)
        }
        throw error
      },
    )
    return entry.connecting
  }

  /** Evict ONE alias from ONE map (host removal drops both maps explicitly). */
  private evictFrom(map: Map<string, Pooled>, alias: string): void {
    const pooled = map.get(alias)
    if (pooled === undefined) return
    map.delete(alias)
    // An entry evicted while operations still hold it (drop, link close) stays
    // on the retired-hold ledger until they release, so their `releaseIn` cannot
    // decrement a successor entry created for the same alias.
    this.rememberRetiredHold(map, alias, pooled)
    if (pooled.timer !== undefined) clearTimeout(pooled.timer)
    // The route belongs to the connection that just ended: leaving it behind
    // would let a closed link keep claiming the egress it once used.
    pooled.egress = undefined
    try {
      pooled.conn.end()
    } catch {
      // Already gone.
    }
  }

  /**
   * The ssh2 client factory.
   *
   * A seam, not a preference: `dial` is the only place that has to react to
   * "connect emitted close but never error", and a fake client is the only way a
   * self-check can produce that shape without a real server. Production never
   * overrides it.
   */
  private makeClient(): Client {
    return new Client()
  }

  /**
   * Open the transport `alias`'s configured route requires, WITHOUT dialing SSH.
   *
   * This is the part of {@link dial} that turns a `ResolvedProxy` decision into a
   * socket: nothing for a direct route, a tunnel socket for a proxy, and a
   * `direct-tcpip` channel riding the jump host's pooled connection for a jump.
   * Extracted so a SECOND ssh2 dialer — p2's helper transport, which owns its own
   * `Client` — takes exactly the same route instead of a bare direct connection
   * (otherwise a host reachable only through a proxy or jump host answers exec and
   * SFTP but fails every file/Git fast path).
   *
   * `route` may be passed in when the caller has already resolved it and needs the
   * decision for its own purposes (`dial` reports the egress it settled on): the
   * default resolves it from the store.
   *
   * The returned `release` is IDEMPOTENT and belongs to the caller: it tears down
   * the tunnel (destroys the proxy socket / closes the channel and gives the jump
   * host's hold back). It must be called exactly once by whoever owns the socket —
   * on failure, on close, and on dispose. A direct route has nothing to release,
   * so it gets a no-op.
   */
  private async openRoute(alias: string, route: ResolvedProxy = this.store.resolveProxy(alias)): Promise<RoutedDial> {
    const host: RemoteHostEntry = this.store.require(alias)
    /** The socket ssh2 will ride, when a proxy/jump built one. */
    let sock: Duplex | undefined
    /** Runs once: tears the tunnel down (close the channel, release the jump). */
    let releaseTunnel: (() => void) | undefined
    if (route.kind === 'proxy') {
      try {
        sock = await openProxySocket(route.proxy, host.host, host.port)
      } catch (error) {
        throw proxyDialError(error, route.proxy)
      }
      releaseTunnel = () => {
        try {
          sock?.destroy()
        } catch {
          // Already gone (ssh2 closes it with the connection).
        }
      }
    } else if (route.kind === 'jump') {
      const via = route.viaAlias
      try {
        await this.acquire(via)
        this.hold(via)
      } catch (error) {
        throw new Error(`jump host "${via}" failed: ${messageOf(error)}`)
      }
      let channel: ClientChannel
      try {
        // Reuse the SHARED jump-host connection that `acquire`+`hold` just
        // established. `forwardOut` prefers a dedicated per-purpose connection by
        // default, which here would dial the SAME jump host a second time for a
        // tunnel that already holds the first one (an extra handshake per jump
        // dial, and a second connection to a host we are already connected to).
        channel = (await this.forwardOut(via, host.host, host.port, 0, { dedicated: false })).channel
      } catch (error) {
        this.release(via)
        throw new Error(`jump host "${via}" failed: ${messageOf(error)}`)
      }
      let released = false
      releaseTunnel = () => {
        if (released) return
        released = true
        try {
          channel.close()
        } catch {
          // Already gone.
        }
        this.release(via)
      }
      // A channel is a duplex stream: ssh2 never learns it is not a raw socket.
      sock = channel as unknown as Duplex
    }
    return {
      ...(sock === undefined ? {} : { sock }),
      // A direct route has nothing to tear down; every other one does.
      release: releaseTunnel ?? (() => {}),
    }
  }

  /**
   * The routed transport for `alias`, for a caller that dials its OWN ssh2 client.
   *
   * Same decision, same error layering (`proxy auth failed: …`, `jump host "x"
   * failed: …`), same socket as a pooled connection would ride — p2's helper
   * transport uses this so "reachable only through the jump host" stops meaning
   * "exec works, files do not".
   *
   * **The caller owns the result**: when `sock` is set, ssh2 must be given `{ sock }`
   * and NOT `host`/`port` (both together let ssh2 choose between dialing the target
   * itself and riding the tunnel). `release` must be called exactly once — on
   * failure, on the connection's close, and on dispose — or the jump host's hold
   * leaks and the proxy socket stays open.
   */
  async openRoutedSocket(alias: string): Promise<RoutedDial> {
    return this.openRoute(alias)
  }

  /**
   * Open one SSH connection, through whatever route the store resolves.
   *
   * Three routes, and only the first is the pre-proxy code path:
   * - `direct`: unchanged (`host` / `port` in the connect config);
   * - `proxy`: the proxy module builds the tunnel and ssh2 rides the returned
   *   socket (`sock`), so `host`/`port` are deliberately omitted (ssh2 ignores
   *   them when `sock` is present);
   * - `jump`: the tunnel is a `direct-tcpip` channel on the JUMP host's pooled
   *   connection, held for as long as the client lives. Its close/error handlers
   *   close that channel and give the hold back — a leak here would pin the jump
   *   host's connection forever.
   *
   * Every failure is a DIAL failure, so it keeps the existing `markError`
   * semantics; only the message is layered, so the user can tell which hop broke:
   * `proxy auth failed: …`, `proxy refused: …`, `jump host "x" failed: …`.
   *
   * `report` receives the route this dial ACTUALLY settled on, once and only on
   * success — a caller that asked "did this go through the jump host?" must not
   * be answered from a configuration that may have changed since. It is a
   * callback rather than a wider return type so the seam keeps returning the
   * `Client` the existing callers (and gates) hand around.
   */
  private async dial(alias: string, report?: (egress: EgressInfo) => void): Promise<Client> {
    const host: RemoteHostEntry = this.store.require(alias)
    // Capture the host-key verifier BEFORE any await: `openRoute` may wait on a
    // proxy/jump dial, and a host edit in that window must make this handshake
    // stale (the verifier is bound to this generation/endpoint), not let the old
    // host's key be recorded as the new endpoint's pin.
    const hostVerifier = this.hostVerifierFor(alias)
    const route = this.store.resolveProxy(alias)
    const egress = egressOf(route, host)
    /**
     * The transport this connection rides. Resolved with the SAME route the egress
     * was computed from, so the reported hop and the socket can never disagree —
     * and `openRoute` builds it exactly the way this method used to inline
     * (proxy tunnel socket / jump-host `direct-tcpip` channel / nothing at all).
     */
    const routed = await this.openRoute(alias, route)
    return new Promise<Client>((resolve, reject) => {
      const conn = this.makeClient()
      let settled = false
      let guard: ReturnType<typeof setTimeout> | undefined
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        if (guard !== undefined) clearTimeout(guard)
        try {
          conn.end()
        } catch {
          // Teardown is best-effort: the resource is going away either way.
        }
        routed.release()
        reject(explainAuthError(host, error))
      }
      conn.on('ready', () => {
        if (settled) return
        settled = true
        if (guard !== undefined) clearTimeout(guard)
        report?.(egress)
        resolve(conn)
      })
      conn.on('error', (error: Error) => fail(error))
      /**
       * ssh2 turns a socket close into an `error` only when the SSH banner never
       * arrived (client.js `onDone`: `wasConnected && !sawHeader`). A clean FIN
       * after the banner — a server restart or a middlebox dropping the flow
       * during KEX/auth — emits `end`/`close` and nothing else, which used to
       * leave this promise pending forever while the caller held a channel slot.
       */
      conn.on('close', () => fail(new Error('connection closed during SSH handshake')))
      // The tunnel belongs to the connection: however the client ends, the channel
      // and the jump host's hold go with it (idempotent; `fail` may have run).
      conn.once('close', () => routed.release())
      conn.once('error', () => routed.release())
      // Last resort: the library reports nothing at all (neither ready, nor
      // error, nor close). `readyTimeout` cannot cover it because ssh2 clears
      // that timer as soon as the socket closes without emitting an error.
      guard = setTimeout(() => {
        fail(new Error(`SSH handshake did not settle within ${(READY_TIMEOUT_MS + DIAL_GUARD_MARGIN_MS) / 1000}s`))
      }, READY_TIMEOUT_MS + DIAL_GUARD_MARGIN_MS)
      guard.unref?.()
      conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        // Password entries answer a single hidden prompt (the standard
        // password challenge shape) with the stored password — many servers
        // offer keyboard-interactive instead of (or after) plain password.
        // Anything else (multi-prompt 2FA, visible echo) stays unsupported.
        const password = host.auth.kind === 'password' ? host.auth.password : undefined
        if (password !== undefined && prompts.length === 1 && prompts[0]?.echo === false) {
          try {
            finish([password])
          } catch {
            // Channel raced away; the error handler reports it.
          }
          return
        }
        fail(new Error('server requested keyboard-interactive auth (unsupported shape; use key auth or a password challenge)'))
        try {
          finish([])
        } catch {
          // Ignore.
        }
      })
      // TOFU host-key pinning: shared with the helper-RPC dial (one record,
      // one verdict per alias — see `hostVerifierFor`). Captured above, before
      // the route's own awaits, so it binds the endpoint this dial actually read.
      try {
        const transport = routed.sock === undefined
          ? { host: host.host, port: host.port }
          : { sock: routed.sock }
        if (host.auth.kind === 'key') {
          const keyPath = host.auth.keyPath as string
          conn.connect({
            ...transport,
            username: host.user,
            privateKey: readFileSync(keyPath),
            passphrase: host.auth.passphrase,
            readyTimeout: READY_TIMEOUT_MS,
            keepaliveInterval: 30_000,
            keepaliveCountMax: 3,
            hostVerifier,
          })
        } else {
          conn.connect({
            ...transport,
            username: host.user,
            password: host.auth.password,
            tryKeyboard: true,
            readyTimeout: READY_TIMEOUT_MS,
            keepaliveInterval: 30_000,
            keepaliveCountMax: 3,
            hostVerifier,
          })
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
}

/**
 * The route one resolved proxy decision describes, in the shape the chip prints.
 *
 * `detail` is the HOP, never a sentence: the target `host:port` for a direct
 * connection, the proxy `host:port` for a tunnel, the jump host's alias for a
 * chain. The wording belongs to the localized client — a second English sentence
 * baked in here would leak into the Chinese tooltip.
 */
function egressOf(route: ResolvedProxy, host: RemoteHostEntry): EgressInfo {
  if (route.kind === 'proxy') {
    return {
      kind: 'proxy',
      detail: `${route.proxy.host}:${route.proxy.port}`,
      source: route.source,
      proxyKind: route.proxy.kind,
    }
  }
  if (route.kind === 'jump') return { kind: 'jump', detail: route.viaAlias, viaAlias: route.viaAlias }
  return { kind: 'direct', detail: `${host.host}:${host.port}` }
}

/**
 * Best-effort route from the STORED fields, for the one case `resolveProxy`
 * refuses to answer (a dangling jump chain, a self-jump, a proxy setting that
 * does not validate). The caller adds `problem` with the reason; the shape here
 * only says WHICH kind of route is broken, so the chip can name it.
 */
function storedEgress(host: RemoteHostEntry): EgressInfo {
  const jump = host.proxy?.jump?.viaAlias
  if (host.proxy?.mode === 'jump') {
    return { kind: 'jump', detail: jump ?? '', ...(jump === undefined ? {} : { viaAlias: jump }) }
  }
  const proxy = host.proxy?.proxy
  if (proxy !== undefined) {
    return { kind: 'proxy', detail: `${proxy.host}:${proxy.port}`, proxyKind: proxy.kind }
  }
  return { kind: 'direct', detail: `${host.host}:${host.port}` }
}

/** Message of an unknown thrown value, without assuming it is an `Error`. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '')
}

/**
 * Fixed prefix per proxy failure reason.
 *
 * The dial fails either way; the prefix is what tells the user WHICH layer broke —
 * their password, the proxy host, the tunnel policy, or the destination. The raw
 * detail is kept after it, so nothing is lost.
 */
const PROXY_FAILURE_PREFIX: Record<ProxyFailure, string> = {
  unreachable: 'proxy unreachable',
  timeout: 'proxy timed out',
  auth: 'proxy auth failed',
  refused: 'proxy refused',
  protocol: 'proxy protocol error',
  target: 'proxy target invalid',
}

/** One proxy dial failure, with the layer in front of the original message. */
function proxyDialError(error: unknown, proxy: ProxyConfig): Error {
  if (error instanceof ProxyError) {
    const prefix = PROXY_FAILURE_PREFIX[error.reason]
    // A bad destination is not the proxy's address; naming the proxy there would
    // send the user to the wrong field.
    const where = error.reason === 'target' ? '' : ` ${proxy.kind} proxy ${proxy.host}:${proxy.port}`
    return new Error(`${prefix}${where}: ${error.message}`)
  }
  return new Error(`proxy failed: ${proxy.kind} proxy ${proxy.host}:${proxy.port}: ${messageOf(error)}`)
}

/**
 * Translate ssh2's generic auth failure into something actionable. Never
 * includes secrets — only the entry shape and the likely server-side causes.
 */
function explainAuthError(host: RemoteHostEntry, error: Error): Error {
  if (host.auth.kind !== 'password' || !/authentication methods failed/i.test(error.message)) {
    return error
  }
  const hints = [
    'verify the password (it may have changed/expired)',
    'many servers only offer keyboard-interactive (now auto-answered — retry the test)',
  ]
  if (host.user === 'root') {
    hints.push('OpenSSH 7+ defaults prohibit password login for root (PermitRootLogin); use a non-root user or switch to key auth')
  }
  return new Error(`${error.message} — password rejected by the server; ${hints.join('; ')}`)
}

/**
 * A caller's per-call output cap: a positive integer, else the default.
 *
 * Zero/negative/NaN is not "no output": it is a bad option, and silently
 * clearing the cap is the one answer that could blow up host memory.
 */
function normalizeOutputCap(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return OUTPUT_CAP
  const cap = Math.floor(value)
  return cap > 0 ? cap : OUTPUT_CAP
}

/**
 * Append to a capped stream: keep at most `cap` characters and, once the
 * stream passes it, end with a marker naming that cap. The default is the
 * historical 2 MiB {@link OUTPUT_CAP}; callers raise it per exec via
 * {@link ExecOptions.maxOutputBytes}.
 */
export function appendCapped(current: string, chunk: string, cap: number = OUTPUT_CAP): string {
  // Already cut (the marker pushed it past the cap): later chunks add nothing.
  // `>` rather than `>=` matters for a stream that happens to end exactly at
  // the cap: the NEXT chunk must still add the marker instead of vanishing.
  if (current.length > cap) return current
  const next = current + chunk
  if (next.length <= cap) return next
  return next.slice(0, cap) + truncatedMarker(cap)
}

/**
 * Put one shell line in its own session/process group.
 *
 * `setsid --wait` is what makes the timeout able to end the command: the
 * wrapper echoes its own pid, which IS the new session's process-group id, and
 * this pid is what `kill -- -<pgid>` needs. Everything the command spawns stays
 * in that group, so a pipeline's whole tree dies with it — `channel.close()`
 * only releases our side, and `channel.signal()` addresses the outer shell.
 *
 * `$0` is the login shell sshd itself used for this line, so a bashism in a
 * caller's line keeps working on a remote whose /bin/sh is dash (a leading dash
 * — login-shell argv[0] — is not an executable, hence the fallback to `sh`).
 * The line travels as a positional argument rather than being re-quoted into
 * the wrapper, so quoting and `$` expansion stay exactly as they were.
 */
function sessionLine(command: string): string {
  const shell = '"${0:-sh}"'
  const pick = `rv_shell=${shell}; case "$rv_shell" in -*) rv_shell=sh;; esac`
  const wrap = `setsid --wait "$rv_shell" -c 'echo ${PGID_MARKER}$$; exec "$0" -c "$1"' "$rv_shell" ${shq(command)}`
  return `${pick}; exec ${wrap}`
}

/** Single-quote one word for POSIX sh (same quoting p2/ssh-proc.ts uses). */
function shq(word: string): string {
  if (word.includes('\0')) throw new Error('NUL byte in shell argument')
  return `'${word.replaceAll("'", `'\\''`)}'`
}

/**
 * Consume the session wrapper's leading `RV_PID=<pgid>` line. The wrapper
 * writes it before it execs the target, so it is the first line of the stream
 * by construction; anything else is left untouched, which keeps a command that
 * happens to print a similar first line intact.
 */
function takePgid(out: string): { pgid: number | undefined; out: string } {
  const newline = out.indexOf('\n')
  if (newline < 0) return { pgid: undefined, out }
  const line = out.slice(0, newline).replace(/\r$/, '')
  if (!line.startsWith(PGID_MARKER)) return { pgid: undefined, out }
  const digits = line.slice(PGID_MARKER.length)
  if (!/^\d+$/.test(digits)) return { pgid: undefined, out }
  return { pgid: Number(digits), out: out.slice(newline + 1) }
}

/**
 * A timed-out line whose process group was never learned cannot be killed, so
 * say it out loud instead of pretending the command stopped.
 */
function warnDetached(alias: string): void {
  console.warn(`[dsh-remote-vs] exec timed out on ${alias}: the channel is closed but the remote command may still be running (no killable process group)`)
}

/**
 * The result a user-cancelled exec reports (see `runExec`'s `cancel`).
 *
 * `timedOut: false` on purpose: "the user stopped it" and "the budget ran out"
 * are different stories, and the UI must not blame the host for the former.
 * Used by the early-cancel checkpoints (M-06) before a channel exists.
 */
function cancelledExecResult(started: number): RemoteExecResult {
  return {
    success: false, exitCode: null, timedOut: false, stdout: '', stderr: '',
    durationMs: Date.now() - started, error: 'cancelled by user',
  }
}

/**
 * Reject when `promise` has not settled within `ms`, so a stalled remote
 * callback cannot keep a session (and its pooled connection) alive forever.
 */
function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineError(message)), ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}
