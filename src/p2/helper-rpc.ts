/**
 * Helper RPC over an ssh2 exec channel: the Windows-native transport for the
 * official helper wire protocol. Speaks stdio RPC (SshRpcPeer + official
 * schemas) to the deployed `dsh-ssh-helper` binary — no OpenSSH CLI, no POSIX
 * gates. One connection per host alias; heartbeats keep the helper lease alive.
 */
import { Client, type ClientChannel } from 'ssh2'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import type { Duplex } from 'node:stream'
import { SshRpcPeer, SSH_PROTOCOL_VERSION } from '@deepseek-ai/dsh-ssh/protocol'
import { helloSchema, type SshStreamEndpoint } from '@deepseek-ai/dsh-ssh/schemas'
import { z } from 'zod'
import type { RemoteHostEntry } from '../protocol.ts'
import type { RoutedDial } from '../pool.ts'
import { envTimeoutMs } from '../timeouts.ts'
import { InFlightGate } from './in-flight-gate.ts'
import { shq } from './ssh-proc.ts'

export interface RpcDialOpts {
  entry: RemoteHostEntry
  /** Absolute remote path of the helper executable. */
  helperPath: string
  /** Expected sha256 of the helper binary (verified at hello). */
  helperHash: string
  /** Remote default workspace for the hello handshake. */
  workspace: string
  leaseMs?: number
  /**
   * The HOST's routed transport for this alias (proxy tunnel / jump-host channel),
   * optional so a caller without a pool still dials directly.
   *
   * Without it this transport is a BARE direct connection: a host reachable only
   * through a proxy or jump host would answer exec/SFTP (the pool honours the
   * route) and fail every file/Git fast path — the "some features work, some do
   * not" report. The pool supplies it via `openRoutedSocket`; the returned
   * `release` is called here (once) on failure, close, reconnect and dispose.
   */
  openSocket?: () => Promise<RoutedDial>
  /**
   * ssh2 host-key verifier for this alias, owned by the pool
   * (`RemotePool.hostVerifierFor`): first-seen keys are recorded (and
   * persisted), a changed key is REFUSED. REQUIRED, not optional: without it
   * ssh2 accepts any host key, and this dial carries the stored
   * password/key — a caller that cannot supply the pool's verifier must say
   * so explicitly (its own verifier), never silently go unverified.
   */
  hostVerifier: (key: Buffer) => boolean
  /**
   * The ssh2 client factory.
   *
   * A seam, not a preference — the same one `RemotePool.makeClient` has: the only
   * way a self-check can observe what this transport hands ssh2 (`{sock}` with no
   * `host`/`port` for a routed dial, the reverse for a direct one) without a real
   * server. Production never overrides it.
   */
  makeClient?: () => Client
}

export interface RpcHello {
  protocol: number
  kind: string
  hash: string
  platform: string
  nodeVersion: string
  /** Root the helper creates its per-process stream endpoints under. */
  root: string
  /** Remote default workspace the helper resolved at hello. */
  workspace: string
  /** Remote executable that runs the helper (and its embedded PTC worker). */
  executable: string
  /** Present only when the client supplied a PTC bootstrap script. */
  bootstrapHash?: string
}

/**
 * SSH transport handshake budget.
 *
 * ssh2 fails with "Timed out while waiting for handshake" when this expires.
 * 15s proved too tight for a busy host: one measured case had the target at a
 * load average of 10.59 and the handshake missed the window with nothing
 * competing for it — no agent contention, the box was simply saturated — and the
 * caller's turn failed. 30s still fails fast for a host that is genuinely
 * unreachable — but it did NOT survive a two-core host under load with password
 * auth, where the exchange could not finish at all. Raised to 45s to match the
 * pool, and overridable with DSH_REMOTE_VS_CONNECT_TIMEOUT_MS (ms, >= 1000;
 * clamped to the shared ceiling, like the pool's).
 */
const CONNECT_READY_TIMEOUT_MS = (() => {
  // Empty/zero/negative means "not configured" → 45 s, never a 1 s clamp.
  return envTimeoutMs(process.env.DSH_REMOTE_VS_CONNECT_TIMEOUT_MS, 45_000)
})()

const MAX_FRAME = 64 * 1024 * 1024
const MAX_PENDING = 128

/**
 * In-flight helper requests allowed per connection — deliberately BELOW
 * `MAX_PENDING`.
 *
 * One helper connection is shared by everything that touches the same host, so
 * `MAX_PENDING` is reached by ordinary concurrency rather than by anything
 * pathological: several agents listing and reading at once is enough, and the
 * peer then rejects the next request outright with "SSH helper pending request
 * limit reached" (`@deepseek-ai/dsh-ssh`), failing the caller's turn. The work
 * itself is fine — it just has to wait — so this gate queues instead of failing
 * and keeps the peer's own ceiling out of reach, with headroom left for the
 * hello/heartbeat class that does not pass through here.
 */
/**
 * S-32 budgets, split by request lifetime.
 *
 * Short requests (everything except a `wait=true` long observation) keep a
 * queueing cap, and long observations (`process.done`/`process.wait`, one per
 * retained worker for its whole lifetime) get their OWN budget: 64 retained
 * workers no longer starve `process.prepare`/fs work behind their `done`
 * waits, which is how the shared 64-slot gate deadlocked cleanup (terminate
 * queued behind the very dones it needed to release).
 *
 * The sum stays below the peer ceiling on BOTH ends: `SshRpcPeer` counts
 * ordinary pending (client) and ordinary active (helper) against the same
 * 128, `process.done`/`process.wait` included, and a helper-side overflow is
 * worse than a rejection — its receive path throws and closes the peer.
 * 48 short + 64 long = 112 leaves 16 of headroom under MAX_PENDING for any
 * ungated ordinary call (hello rides the same ordinary class).
 *
 * `process.terminate` bypasses both gates: the peer classifies it in its own
 * management bucket (limit 128 on client and helper alike, unlike the
 * ordinary class), so a control request always has a reserved path in when
 * both ordinary budgets are full and still cannot pierce the 128 ordinary
 * ceiling. Its concurrency is bounded by that peer bucket and the caller's
 * signal.
 */
const MAX_SHORT_IN_FLIGHT = 48
const MAX_LONG_IN_FLIGHT = 64
const CONTROL_METHODS = new Set(['process.terminate'])

/** How much of the helper's stderr to keep for error messages. */
const STDERR_TAIL_MAX = 2000

/**
 * How long one helper request may go unanswered before the connection counts as
 * stalled.
 *
 * Without a deadline the call hangs until the CALLER times out, which aborts the
 * signal and fails the turn with "SSH operation cancelled; a completed remote
 * mutation is not rolled back". Whether this helps depends on firing before that
 * caller budget — one measurement says 30s did NOT beat the caller's abort on a
 * session-creation path, so this is a knob rather than a fixed truth: override
 * with DSH_REMOTE_VS_HELPER_TIMEOUT_MS (milliseconds, >= 1000) to tune it
 * without a rebuild.
 */
const HELPER_REQUEST_TIMEOUT_MS = (() => {
  const raw = Number(process.env.DSH_REMOTE_VS_HELPER_TIMEOUT_MS)
  return Number.isFinite(raw) && raw >= 1_000 ? raw : 30_000
})()

/**
 * One budget for the helper handshake after the SSH link is up.
 *
 * `readyTimeout` only bounds the SSH handshake itself; a helper that accepts
 * the exec channel and then never answers `hello` (wrong binary, wedged
 * process, a saturated request budget) left `ready` pending forever, and with
 * it every caller and every `dropHost` on that host. The channel open (`exec`)
 * and `hello` share this absolute deadline: a slow channel open leaves the
 * remainder for hello instead of granting each step a full budget. Uses the
 * same DSH_REMOTE_VS_HELPER_TIMEOUT_MS override as an ordinary request.
 */
const HELPER_HANDSHAKE_TIMEOUT_MS = HELPER_REQUEST_TIMEOUT_MS

/**
 * Methods that are safe to send twice.
 *
 * A stalled MUTATION is deliberately NOT retried: the request may have been
 * applied before the reply was lost, and replaying `fs.write` over a
 * half-applied one is worse than reporting the failure. Anything not listed is
 * treated as mutating.
 */
const READ_ONLY_METHODS = new Set([
  'fs.resolve',
  'fs.stat',
  'fs.lstat',
  'fs.readText',
  'fs.stream',
  'fs.readBytes',
  'fs.readRange',
  'fs.list',
  // Pure computation on the helper: it resolves the policy and asks the
  // sandbox provider for an argv. Nothing on the host changes, so a stalled
  // reply may be retried like any other read.
  'sandbox',
  // Process observation is side-effect free; `process.prepare`/`start` and
  // `process.terminate` stay mutating and are never replayed.
  'process.done',
  'process.wait',
])

/**
 * TLS-PSK parameters for helper process streams.
 *
 * Mirrors the official `dsh-ssh` stream authentication: the per-stream
 * capability is a 256-bit pre-shared key, never sent as plaintext; the channel
 * from SSH is only a carrier. The helper's listening socket requires this
 * handshake before it exposes the endpoint to the process.
 */
const PTC_STREAM_TLS = {
  ciphers: 'PSK-AES256-GCM-SHA384',
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
} as const

/** Authenticate one forwarded socket with its stream capability. */
async function authenticatePtcStream(
  socket: ClientChannel,
  capability: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TLSSocket> {
  if (signal?.aborted === true) {
    socket.destroy()
    signal.throwIfAborted()
  }
  const stream = tlsConnect({
    ...PTC_STREAM_TLS,
    socket,
    rejectUnauthorized: true,
    pskCallback: () => ({ psk: Buffer.from(capability, 'hex'), identity: 'dsh-stream' }),
    // PSK proves the peer; no certificate or hostname exists to check.
    checkServerIdentity: () => undefined,
  })
  const abort = (): void => {
    stream.destroy(signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason)))
    socket.destroy()
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        stream.off('secureConnect', secured)
        stream.off('error', failed)
        stream.off('close', closed)
        signal?.removeEventListener('abort', abort)
        clearTimeout(timer)
      }
      const secured = (): void => {
        if (settled) return
        settled = true
        cleanup()
        try {
          stream.disableRenegotiation()
        } catch {
          // Older Node builds may not expose the method; the PSK suite is fixed.
        }
        stream.pause()
        resolve()
      }
      const failed = (error: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const closed = (): void => { failed(new Error('PTC stream closed during authentication')) }
      const timer = setTimeout(() => { failed(new Error('PTC stream authentication timed out')) }, timeoutMs)
      timer.unref()
      stream.once('secureConnect', secured)
      stream.once('error', failed)
      stream.once('close', closed)
    })
    return stream
  } catch (error) {
    stream.destroy()
    socket.destroy()
    throw error
  }
}

/** The helper did not answer in time — a stall, not a refusal. */
class HelperTimeoutError extends Error {
  constructor(readonly method: string, readonly mutating: boolean) {
    super(
      `helper ${method} did not answer within ${Math.round(HELPER_REQUEST_TIMEOUT_MS / 1000)}s; `
      + 'the helper stopped responding',
    )
    this.name = 'HelperTimeoutError'
  }
}

/**
 * Close each resource, ignoring failures — and keeping going.
 *
 * Teardown runs while an error is already unwinding: one resource that throws on
 * close must not stop the NEXT one from being released (that skipped socket is
 * exactly the leak this exists to prevent). Exported so the gate can drive the
 * real behaviour with fake resources; there is no transport to stub locally.
 */
export function closeQuietly(
  resources: ReadonlyArray<{ close?: () => void; end?: () => void }>,
): void {
  for (const resource of resources) {
    try {
      resource.close?.()
    } catch {
      // Ignore: teardown must reach every resource.
    }
    try {
      resource.end?.()
    } catch {
      // Teardown is best-effort: the resource is going away either way.
    }
  }
}

export class RpcConnection {
  private conn: Client | undefined
  private channel: ClientChannel | undefined
  private peer: SshRpcPeer | undefined
  private readyPromise: Promise<RpcHello> | undefined
  private heartbeat: ReturnType<typeof setTimeout> | undefined
  private dead: Error | undefined
  private disposed = false
  /** Verified hello facts; retained for PTC worker/stream consumers. */
  private helloInfo: RpcHello | undefined
  /** Forwarded stream sockets (raw SSH channels and their TLS wrappers). */
  private readonly streams = new Set<Duplex>()
  /**
   * Aborted by `dispose()` only. Every wait of a live handshake races this, so
   * a dispose during a dial (SSH ready, exec or hello) settles at once instead
   * of waiting out a deadline; `teardownTransport()` then closes whatever
   * transport already exists (the dialing Client included).
   */
  private readonly disposeAbort = new AbortController()
  /**
   * Transport generation, bumped by every teardown.
   *
   * ssh2 does not close synchronously: `Channel.close()` is a PROTOCOL message
   * and `Client.end()`'s socket 'close' arrives later. Those late
   * 'close'/'error' events used to call `invalidate()` after `reconnect()` had
   * already cleared `dead`, marking the BRAND-NEW dial dead: `open()` then
   * released the fresh transport and the retry rejected with the OLD
   * transport's error (probe T6 measured exactly this — a close 5 ms late, a
   * new dial 20 ms). Every transport callback therefore captures the generation
   * it was created under and compares it before acting; a teardown invalidates
   * every callback of the transport it releases, without removing listeners
   * (ssh2 offers no per-callback unsubscribe that would survive a destroy).
   */
  private generation = 0
  /**
   * The helper's own error output, kept so its reason survives.
   *
   * Nothing read this stream before, so a helper that died on startup took its
   * explanation with it and the caller only ever saw "channel closed". Reading
   * it also removes a real hazard: an undrained stderr pipe blocks the child
   * once its buffer fills. The tail is bounded because a chatty helper must not
   * grow host memory.
   */
  private stderrTail = ''
  /**
   * Teardown of the ROUTED transport this attempt rides (proxy socket / jump-host
   * tunnel), or undefined for a direct dial.
   *
   * It lives on the instance because the release has to outlive the handshake: the
   * tunnel must stay open exactly as long as the SSH connection rides it, so the
   * call belongs in `teardownTransport` (dispose, reconnect, failed open) rather
   * than in the dial promise. The pool's release is idempotent, so calling it from
   * a failure path AND from the teardown is safe.
   */
  private releaseRoute: (() => void) | undefined
  /** Per-connection in-flight caps by request lifetime; see MAX_SHORT_IN_FLIGHT. */
  private readonly gate = new InFlightGate(MAX_SHORT_IN_FLIGHT)
  private readonly longWaitGate = new InFlightGate(MAX_LONG_IN_FLIGHT)

  constructor(private readonly opts: RpcDialOpts) {}

  /** True while the channel is open and no fatal error occurred. */
  get alive(): boolean {
    return !this.disposed && this.dead === undefined && this.channel !== undefined && !this.channel.closed
  }

  /** Whatever the helper last wrote to stderr — empty when it said nothing. */
  get diagnostics(): string {
    return this.stderrTail.trim()
  }

  /** Verified hello facts, or undefined until the handshake finishes. */
  get info(): RpcHello | undefined {
    return this.helloInfo
  }

  /**
   * How many helper calls are in flight right now.
   *
   * Read-only diagnostics for the monitor: the helper caps itself at its own
   * gate, so a saturated helper shows up as a number here instead of looking
   * like an idle connection. It is NOT a queue — a call waits inside its
   * (short or long) gate before it counts, so this number never exceeds the
   * summed ceilings. Control requests bypass both gates and are not counted.
   */
  get inFlight(): number {
    return this.gate.inFlight + this.longWaitGate.inFlight
  }

  get ready(): Promise<RpcHello> {
    if (this.readyPromise === undefined) this.readyPromise = this.open()
    return this.readyPromise
  }

  /**
   * Send one helper operation (mirrors SshConnection.request for fs-ssh).
   *
   * `wait` is the official long-observation mode: the ordinary 30 s stall
   * deadline is skipped and only the caller's signal bounds the call. PTC's
   * `process.done`/`process.wait` may legitimately last minutes. Long waits
   * queue on the dedicated long gate (S-32) instead of the short-request
   * gate, and control methods (`process.terminate`) bypass both gates — the
   * peer bounds them in their own bucket, so they stay deliverable while the
   * ordinary budgets are full.
   */
  async request<T>(
    method: string,
    params: unknown,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
    wait = false,
  ): Promise<T> {
    const mutating = !READ_ONLY_METHODS.has(method)
    let attempt = 0
    for (;;) {
      // Queue rather than let the shared connection reject the call: every agent
      // on this host funnels through here, and "pending request limit reached"
      // used to fail a turn for work that only needed to wait its turn.
      const gate = CONTROL_METHODS.has(method)
        ? undefined
        : wait
          ? this.longWaitGate
          : this.gate
      if (gate !== undefined) await gate.acquire(signal)
      try {
        // Bind to the link AFTER the wait, not before it: a reconnect triggered
        // while this call was queued replaces `peer`/`generation`, and capturing
        // them beforehand woke the queued call holding the CLOSED peer — every
        // request behind a timed-out one failed on the old link even though the
        // fresh one was already up.
        const peer = await this.peerReady()
        // The link this attempt is queued against: a timeout that fires after a
        // concurrent caller already reconnected must not invalidate the NEW dial.
        const generation = this.generation
        try {
          const work = peer.request(method, params, schema, signal)
          return await (wait ? work : this.withDeadline(work, method, mutating))
        } catch (error) {
          // A caller abort is the caller's decision — never retry it.
          if (!(error instanceof HelperTimeoutError)) throw error
          // The transport this request rode was already replaced while it was in
          // flight: its timeout describes the OLD link, so leave the current one
          // alone (the reconnect its owner is running will report its own outcome).
          if (generation !== this.generation) throw error
          // Mark the connection dead so the cached fs view is dropped and the next
          // caller dials cleanly instead of queueing behind a stuck channel.
          this.invalidate(error)
          if (mutating || attempt >= 1) throw error
          attempt += 1
          await this.reconnect()
        }
      } finally {
        gate?.release()
      }
    }
  }

  /**
   * Open one authenticated helper process stream.
   *
   * The helper creates a private Unix socket per PTY/pipe-capability pair and
   * expects the client to connect a TLS-PSK channel before it starts the
   * process. This transport uses ssh2's `direct-streamlocal@openssh.com`
   * forwarding (no OpenSSH CLI, keeping the Windows-native design); the
   * helper-side socket authentication is the same PSK handshake the official
   * `dsh-ssh` client performs.
   *
   * @param endpoint - helper-issued path and 256-bit capability.
   * @param signal - cancellation of forwarding and TLS authentication.
   * @returns an authenticated, paused duplex stream.
   */
  async connectStream(endpoint: SshStreamEndpoint, signal?: AbortSignal): Promise<TLSSocket> {
    await this.ready
    const hello = this.helloInfo
    const conn = this.conn
    if (hello === undefined || conn === undefined || this.dead !== undefined || this.disposed) {
      throw this.dead ?? new Error('helper RPC is not connected')
    }
    // Normalize before the containment check: a helper-returned path may
    // carry `..` segments that escape hello.root (e.g. `<root>/../../x`
    // passes a raw prefix test), and hello.root itself may end in '/'.
    // The normalized path is also what gets forwarded below.
    const root = posix.normalize(hello.root).replace(/\/+$/u, '')
    const remote = posix.normalize(endpoint.path).replace(/^\/+/, '/')
    if (!remote.startsWith(`${root}/`) || remote.length <= root.length + 1 || /[:\r\n\0]/u.test(remote)) {
      throw new Error('helper returned an invalid stream path')
    }
    const generation = this.generation
    signal?.throwIfAborted()
    const channel = await new Promise<ClientChannel>((resolve, reject) => {
      let settled = false
      const abort = (): void => {
        if (settled) return
        settled = true
        reject(signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason)))
      }
      if (signal?.aborted === true) {
        abort()
        return
      }
      signal?.addEventListener('abort', abort, { once: true })
      try {
        conn.openssh_forwardOutStreamLocal(remote, (error, stream) => {
          if (settled) {
            stream?.destroy()
            return
          }
          settled = true
          signal?.removeEventListener('abort', abort)
          if (error !== undefined && error !== null) reject(error)
          else resolve(stream)
        })
      } catch (error) {
        if (!settled) {
          settled = true
          signal?.removeEventListener('abort', abort)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      }
    })
    this.streams.add(channel)
    channel.once('close', () => this.streams.delete(channel))
    channel.on('error', () => undefined)
    try {
      const stream = await authenticatePtcStream(channel, endpoint.capability, CONNECT_READY_TIMEOUT_MS, signal)
      if (generation !== this.generation || this.disposed) {
        stream.destroy()
        throw this.dead ?? new Error('helper RPC was disposed')
      }
      this.streams.add(stream)
      stream.once('close', () => this.streams.delete(stream))
      return stream
    } catch (error) {
      channel.destroy()
      throw error
    }
  }

  /** Race one request against the stall deadline. */
  private async withDeadline<T>(work: Promise<T>, method: string, mutating: boolean): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const expiry = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HelperTimeoutError(method, mutating)), HELPER_REQUEST_TIMEOUT_MS)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    })
    try {
      return await Promise.race([work, expiry])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * Await one handshake step under the connection lifetime and, when
   * `deadlineAt` is given, the shared handshake deadline.
   *
   * Resolves/rejects exactly once and clears both the timer and the abort
   * listener on every outcome: an abandoned handshake must not keep the Host
   * event loop alive for the rest of its budget. `dispose()` rejects at once
   * even though the dialing step itself has no cancellation hook.
   */
  private waitForHandshake<T>(work: Promise<T>, what: string, deadlineAt?: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let removeAbort: (() => void) | undefined
      const finish = (settle: () => void): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        removeAbort?.()
        settle()
      }
      const onDispose = (): void => finish(() => reject(new Error('helper RPC was disposed')))
      if (this.disposeAbort.signal.aborted) {
        onDispose()
        return
      }
      this.disposeAbort.signal.addEventListener('abort', onDispose, { once: true })
      removeAbort = () => this.disposeAbort.signal.removeEventListener('abort', onDispose)
      if (deadlineAt !== undefined) {
        timer = setTimeout(
          () => finish(() => reject(new HelperTimeoutError(what, false))),
          Math.max(0, deadlineAt - Date.now()),
        )
        if (typeof timer === 'object' && 'unref' in timer) timer.unref()
      }
      work.then(
        value => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      )
    })
  }

  /**
   * Dial again under the same identity.
   *
   * The `ssh` provider handed to fs-ssh captures THIS object, so replacing the
   * instance would strand every view holding it; re-opening in place keeps those
   * closures valid while giving the retry a fresh channel.
   */
  private async reconnect(): Promise<void> {
    if (this.disposed) throw new Error('helper RPC was disposed')
    // One teardown for every field: the old transport is fully gone before a new
    // attempt starts (a half-closed one would keep the ssh session alive).
    //
    // The generation bump inside that teardown is also what makes the window
    // below safe: `dead` is cleared while the OLD transport's asynchronous
    // close/error events may still be in flight, and those callbacks are bound
    // to the generation the teardown just invalidated (see `generation`) — they
    // cannot re-set `dead` under the new dial. Without the guard this method
    // would reject with the previous transport's error and the "fresh channel"
    // retry would never get to run.
    this.teardownTransport()
    this.dead = undefined
    this.readyPromise = this.open()
    try {
      await this.readyPromise
    } catch (error) {
      // Belt and braces: `open()` already tears its own attempt down on failure,
      // but the reconnect path must leave NO lingering transport either way.
      this.teardownTransport()
      // Leave no poisoned promise behind: the next caller should be able to try.
      this.readyPromise = undefined
      throw error
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    // Abort FIRST: a handshake waiting on SSH ready, `exec` or `hello` must
    // reject now rather than wait out its deadline; then release whatever
    // transport this connection holds, whatever state it is in. A dial in
    // flight owns only `conn` (no peer/channel yet), and releasing it used to be
    // skipped on the theory that ending the ssh2 Client would strand the
    // handshake — but the close/error handlers settle a pre-ready close and the
    // wait above is bound to this signal, so the teardown cannot strand it.
    this.disposeAbort.abort()
    this.teardownTransport()
  }

  private async peerReady(): Promise<SshRpcPeer> {
    await this.ready
    if (this.peer === undefined || this.dead !== undefined) {
      throw this.dead ?? new Error('helper RPC is not connected')
    }
    return this.peer
  }

  /**
   * Release the current transport, whatever state it is in.
   *
   * Shared by `reconnect()`, a failed `open()` and `dispose()` because all three
   * carry the same obligation: afterwards no ssh session, channel or heartbeat may
   * survive. A half-open transport is a real leak — the socket lives until the
   * remote's keepalive gives up, and the next attempt opens a SECOND session.
   * `stderrTail` is cleared too: it describes the connection being torn down, and
   * keeping it would attribute the NEXT failure to the previous transport's error
   * output.
   *
   * The generation bump comes FIRST: the close calls below can emit their events
   * synchronously, and anything this transport has queued must already count as
   * stale by then.
   */
  private teardownTransport(): void {
    this.generation += 1
    if (this.heartbeat !== undefined) {
      clearTimeout(this.heartbeat)
      this.heartbeat = undefined
    }
    for (const stream of this.streams) closeQuietly([stream])
    this.streams.clear()
    const resources: Array<{ close?: () => void; end?: () => void }> = []
    if (this.peer !== undefined) resources.push(this.peer)
    if (this.channel !== undefined) resources.push(this.channel)
    if (this.conn !== undefined) resources.push(this.conn)
    closeQuietly(resources)
    this.peer = undefined
    this.channel = undefined
    this.conn = undefined
    this.helloInfo = undefined
    this.stderrTail = ''
    // LAST: give the tunnel back after the connection riding it is closed (for a
    // jump host this closes the channel and releases the hold; for a proxy it
    // destroys the socket). Idempotent on the pool side, so a failure path that
    // already released is fine.
    const release = this.releaseRoute
    this.releaseRoute = undefined
    release?.()
  }

  private async open(): Promise<RpcHello> {
    const conn = this.opts.makeClient?.() ?? new Client()
    this.conn = conn
    try {
      const hello = await this.dialAndHello(conn)
      // `invalidate()` may have fired WHILE this attempt was dialing: a genuine
      // error/close on THIS socket after 'ready' but before the hello answer sets
      // `dead` without touching the dialing Client; a `dispose()` that arrived
      // meanwhile set `disposed` and deliberately left the dial alone (ending it
      // would strand the handshake). Either way the attempt has now succeeded, so
      // the transport it produced is useless to everyone — release it here rather
      // than leaving a live socket with no owner (the leak this path prevents).
      if (this.dead !== undefined || this.disposed) {
        this.teardownTransport()
        throw this.dead ?? new Error('helper RPC was disposed')
      }
      return hello
    } catch (error) {
      // Anything that fails after the socket is up must not leave it behind: the
      // caller only sees the reject, and the next attempt would open a second
      // session while this one lingers until keepalive gives up.
      this.teardownTransport()
      throw error
    }
  }

  /** The part of {@link open} that runs once the socket object exists. */
  private async dialAndHello(conn: Client): Promise<RpcHello> {
    const { entry } = this.opts
    // The transport this attempt belongs to. Anything ssh2 reports after a
    // teardown is about a link nobody owns any more; the callbacks below compare
    // against the live value before touching `dead`/`stderrTail`.
    const generation = this.generation
    /**
     * The route the HOST resolves for this alias — a proxy tunnel socket or a
     * jump-host channel — or nothing for a direct connection. It is acquired
     * BEFORE the handshake so a route failure surfaces as itself (`proxy auth
     * failed: …` / `jump host "x" failed: …`) instead of as a mysterious
     * connection timeout.
     *
     * The release is stashed for `teardownTransport`, which runs on every way this
     * attempt can end (ready-then-lost, failed open, reconnect, dispose). If the
     * acquisition itself throws there is nothing to release.
     */
    const routed = this.opts.openSocket === undefined ? undefined : await this.opts.openSocket()
    if (routed !== undefined) this.releaseRoute = routed.release
    // `dispose()` can arrive while the route is being acquired: the transport
    // it tore down had no route yet, so the one that just arrived is released
    // by `open()`'s catch (through `releaseRoute`) instead of leaking.
    if (this.disposed) throw new Error('helper RPC was disposed')
    await this.waitForHandshake(new Promise<void>((resolve, reject) => {
      let settled = false
      conn.on('ready', () => {
        if (!settled) {
          settled = true
          resolve()
        }
      })
      conn.on('error', (error: Error) => {
        if (!settled) {
          settled = true
          reject(error)
        } else if (generation === this.generation) {
          this.invalidate(error)
        }
      })
      conn.on('close', () => {
        // Settle a handshake that never became ready: ssh2 reports a socket that
        // closes before 'ready' as 'close' only (no 'error'), which used to leave
        // `dialAndHello` pending forever.
        if (!settled) {
          settled = true
          reject(new Error('ssh connection closed before it became ready'))
        }
        // A stale close describes the transport `reconnect()` already replaced.
        if (generation === this.generation) this.invalidate(new Error('ssh connection closed'))
      })
      try {
        // `{ sock }` and NOT `host`/`port`: a routed transport is the socket ssh2
        // must ride, and passing both would let ssh2 pick between dialing the
        // target itself and riding the tunnel (the same rule `pool.dial` follows).
        const transport = routed?.sock === undefined
          ? { host: entry.host, port: entry.port }
          : { sock: routed.sock }
        if (entry.auth.kind === 'key') {
          conn.connect({
            ...transport,
            username: entry.user,
            privateKey: readFileSync(entry.auth.keyPath as string),
            passphrase: entry.auth.passphrase,
            readyTimeout: CONNECT_READY_TIMEOUT_MS,
            keepaliveInterval: 30000,
            keepaliveCountMax: 3,
            hostVerifier: this.opts.hostVerifier,
          })
        } else {
          conn.connect({
            ...transport,
            username: entry.user,
            password: entry.auth.password,
            readyTimeout: CONNECT_READY_TIMEOUT_MS,
            keepaliveInterval: 30000,
            keepaliveCountMax: 3,
            hostVerifier: this.opts.hostVerifier,
          })
        }
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    }), 'ssh connection')
    if (this.disposed) throw new Error('helper RPC was disposed')
    // One absolute deadline for both post-SSH steps: a channel open that hangs
    // leaves the remaining budget to hello (and vice versa), and a helper that
    // accepts exec without ever answering hello fails in bounded time instead
    // of leaving `ready` — and every caller on this host — pending forever.
    const handshakeDeadlineAt = Date.now() + HELPER_HANDSHAKE_TIMEOUT_MS
    const channel = await this.waitForHandshake(new Promise<ClientChannel>((resolve, reject) => {
      // Quoted: the path is assembled from a probed $HOME plus stored
      // version/platform segments, and `exec` hands the whole string to the
      // remote login shell — a space or quote in any segment must stay data.
      conn.exec(shq(this.opts.helperPath), (error, stream) => {
        if (error !== undefined && error !== null) reject(error)
        else resolve(stream)
      })
    }), 'exec', handshakeDeadlineAt)
    this.channel = channel
    channel.stderr.on('data', (chunk: Buffer) => {
      // A late chunk describes the previous transport's reason; attributing it
      // to the new one would print the wrong helper error on the next failure.
      if (generation !== this.generation) return
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_MAX)
    })
    channel.on('close', () => {
      if (generation === this.generation) this.invalidate(new Error('helper channel closed'))
    })
    channel.on('error', (error: Error) => {
      if (generation === this.generation) this.invalidate(error)
    })
    const leaseMs = this.opts.leaseMs ?? 30000
    const peer = new SshRpcPeer(channel, channel, MAX_FRAME, MAX_PENDING)
    this.peer = peer
    const hello = await this.waitForHandshake(peer.request('hello', {
      protocol: SSH_PROTOCOL_VERSION,
      workspace: this.opts.workspace,
      leaseMs,
    }, helloSchema), 'hello', handshakeDeadlineAt)
    if (hello.protocol !== SSH_PROTOCOL_VERSION) {
      throw new Error(`helper protocol mismatch: got ${hello.protocol}, want ${SSH_PROTOCOL_VERSION}`)
    }
    if (hello.kind !== 'executable') {
      throw new Error(`helper runtime mismatch: got ${hello.kind}, want executable`)
    }
    if (hello.hash !== this.opts.helperHash) {
      throw new Error('helper digest differs from the deployed artifact')
    }
    if (hello.bootstrapHash !== undefined) {
      throw new Error('helper reported an unexpected PTC bootstrap digest')
    }
    // Self-scheduling, NOT setInterval. `requestClass('heartbeat')` allows
    // exactly ONE in flight (`managementLimits.heartbeat = 1`), and a fixed
    // interval of leaseMs/3 armed a beat every 20s while each was allowed 30s —
    // so any helper slower than 20s had the next beat throw "SSH helper pending
    // request limit reached", which the catch below then turned into
    // invalidate(): the connection killed ITSELF and the next call paid a fresh
    // dial. On a loaded host that dial then timed out at 30s, and the caller saw
    // a "pending request limit" that had nothing to do with its own request.
    // Arming the next beat only after the previous one settles makes overlap
    // impossible.
    const beat = (): void => {
      // A stale generation means this transport is gone: its teardown cleared the
      // timer, and a beat already in flight must not resurrect it.
      if (this.disposed || generation !== this.generation || this.dead !== undefined) return
      this.heartbeat = setTimeout(() => {
        peer.request('heartbeat', {}, z.null(), AbortSignal.timeout(Math.floor(leaseMs / 2)))
          .catch((error: unknown) => {
            // The teardown closes the peer, so a beat that was in flight rejects
            // with the TEARDOWN's error. That is not a fact about the new link.
            if (generation !== this.generation) return
            this.invalidate(error instanceof Error ? error : new Error(String(error)))
          })
          .finally(beat)
      }, Math.floor(leaseMs / 3))
      if (typeof this.heartbeat === 'object' && 'unref' in this.heartbeat) this.heartbeat.unref()
    }
    beat()
    const resolved: RpcHello = {
      protocol: hello.protocol,
      kind: hello.kind,
      hash: hello.hash,
      platform: hello.platform,
      nodeVersion: hello.nodeVersion,
      root: hello.root,
      workspace: hello.workspace,
      executable: hello.executable,
      ...(hello.bootstrapHash === undefined ? {} : { bootstrapHash: hello.bootstrapHash }),
    }
    this.helloInfo = resolved
    return resolved
  }

  /**
   * Mark the connection dead AND release its transport.
   *
   * Closing the peer alone was not enough: `SshRpcPeer.close()` destroys the
   * exec streams, and ssh2's `Channel.destroy()` does not end the `Client` that
   * carries them — so the session stayed open (30s keepalive and all) while its
   * owner had already written it off as dead. One leaked socket per invalidation,
   * until the process exits. `teardownTransport()` is the only path that ends the
   * Client, so an invalidated connection goes through it too; that is safe to
   * repeat because each field is cleared as it is closed and `closeQuietly`
   * ignores a second close — a later `dispose()`, `reconnect()` or failed
   * `open()` teardown therefore finds nothing left to release.
   *
   * Ordering is deliberate: the peer is closed FIRST so in-flight requests reject
   * with THIS error (the teardown's own close would raise a generic
   * "channel closed" instead), and `stderrTail` is captured BEFORE the teardown,
   * which clears it — otherwise `diagnostics` in the dial path would always
   * report "the helper wrote nothing to stderr".
   *
   * Only an ESTABLISHED transport is released here. While `open()` is still
   * dialing, `conn` is alive and `channel`/`peer` are not: this method is driven
   * by those handles' own events and has nothing to release yet. A `dispose()`
   * during a dial goes through the lifetime abort (see `dispose()`), and
   * `open()` releases its attempt once it has a definitive outcome.
   */
  private invalidate(error: Error): void {
    if (this.dead !== undefined || this.disposed) return
    this.dead = error
    if (this.heartbeat !== undefined) {
      clearTimeout(this.heartbeat)
      this.heartbeat = undefined
    }
    const tail = this.stderrTail
    try {
      this.peer?.close(error)
    } catch {
      // Teardown is best-effort: the resource is going away either way.
    }
    if (this.peer !== undefined || this.channel !== undefined) this.teardownTransport()
    this.stderrTail = tail
  }
}
