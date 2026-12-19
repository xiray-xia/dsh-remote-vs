/**
 * Remote PTC worker process over the helper's `process.*` API and authenticated
 * control streams.
 *
 * The Node PTC runtime calls `subprocess.spawn` synchronously and expects a
 * duplex `control` immediately; helper `process.prepare/start` is asynchronous
 * and needs at least two round trips plus three authenticated stream channels.
 * This module returns a real handle synchronously (buffered control/stdio) and
 * fills it from the helper in the background. Every failure destroys the local
 * streams and rejects `done`, so the runtime reports `worker-exit` instead of
 * hanging on a dead control channel.
 */
import { Duplex, PassThrough } from 'node:stream'
import { z } from 'zod'
import { doneSchema, preparedSchema, spawnSchema } from '@deepseek-ai/dsh-ssh/schemas'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { RemoteWorlds, WorldRoute } from './worlds.ts'

/** Launch marker substituted with the per-host helper executable at spawn. */
export const PTC_WORKER_PLACEHOLDER = 'dsh-remote-vs-ptc-worker'

const startSchema = z.object({ pid: z.number().int().optional() }).strict()

/**
 * Backstop for `waitForExit` (S-32): the runtime calls it with NO signal
 * (`terminateProcess` = terminate + waitForExit), so an unbounded
 * `process.wait` used to hang cleanup forever when the wait never reached
 * the helper. Aligned with the 15 s terminate RPC timeouts below — after a
 * terminate the helper/grace path settles in well under this; on expiry
 * `waitForExit` resolves false ("range could not be observed"), never hangs.
 */
const WAIT_FOR_EXIT_TIMEOUT_MS = 15_000

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** Promise.withResolvers equivalent for the package's ES2022 lib target. */
function withResolvers<T>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * A Duplex whose remote peer is attached after the helper prepares streams.
 * Writes before attachment are buffered in order; remote data is backpressured
 * through the standard `_read`/`push` contract. It becomes the PTC worker's
 * control channel; birpc frames travel over it unchanged.
 */
class DeferredDuplex extends Duplex {
  private remote: Duplex | undefined
  private readonly pendingWrites: Array<{ chunk: Buffer; callback: (error?: Error | null) => void }> = []
  private pendingFinal: ((error?: Error | null) => void) | undefined

  _read(): void {
    this.remote?.resume()
  }

  _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (this.remote === undefined) {
      this.pendingWrites.push({ chunk: data, callback })
      return
    }
    this.remote.write(data, callback)
  }

  _final(callback: (error?: Error | null) => void): void {
    if (this.remote === undefined) {
      this.pendingFinal = callback
      return
    }
    this.remote.end(callback)
  }

  _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    const remote = this.remote
    this.remote = undefined
    if (remote !== undefined && !remote.destroyed) remote.destroy(error ?? undefined)
    const pending = this.pendingWrites.splice(0)
    for (const entry of pending) entry.callback(error ?? new Error('PTC control stream closed'))
    if (this.pendingFinal !== undefined) {
      const final = this.pendingFinal
      this.pendingFinal = undefined
      final(error ?? new Error('PTC control stream closed'))
    }
    callback(error)
  }

  /** Bind the authenticated helper control stream to this local duplex. */
  attach(remote: Duplex): void {
    if (this.destroyed) {
      remote.destroy()
      return
    }
    this.remote = remote
    for (const entry of this.pendingWrites.splice(0)) {
      remote.write(entry.chunk, entry.callback)
    }
    if (this.pendingFinal !== undefined) {
      const final = this.pendingFinal
      this.pendingFinal = undefined
      remote.end(final)
    }
    remote.on('data', (chunk: Buffer | string) => {
      if (this.destroyed) return
      if (!this.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))) remote.pause()
    })
    remote.on('end', () => { if (!this.destroyed) this.push(null) })
    remote.on('error', (error: Error) => { if (!this.destroyed) this.destroy(error) })
    remote.on('close', () => { if (!this.destroyed) this.destroy() })
    // Start flowing immediately so early worker frames are buffered here
    // instead of waiting for the first `_read` (which may never arrive before
    // the worker's ready frame). Backpressure still pauses on a full buffer.
    remote.resume()
  }
}

/**
 * One remote PTC worker process.
 *
 * Implements the subset of {@link SubprocessHandle} the Node PTC runtime uses,
 * plus `waitForExit` for the service contract. stdout/stderr are PassThrough
 * buffers so the runtime can attach listeners before the helper has even
 * prepared the process.
 */
export class PtcRemoteProcess implements SubprocessHandle {
  readonly stdin = undefined
  readonly stdout: PassThrough = new PassThrough()
  readonly stderr: PassThrough = new PassThrough()
  private readonly controlDuplex = new DeferredDuplex()
  readonly control: Duplex = this.controlDuplex
  readonly collected = {}
  readonly done: Promise<SubprocessOutcome>

  private readonly outcome = withResolvers<SubprocessOutcome>()
  private readonly setupAbort = new AbortController()
  /** Authenticated remote streams opened for this worker (failed-run cleanup). */
  private readonly remoteStreams: Duplex[] = []
  /**
   * Resolves true once `process.start` succeeded, or false when startup
   * failed/settled before a process existed. Never rejects: `waitForExit`
   * observes an empty managed range for a worker that never started, rather
   * than propagating the startup error into the runtime's cleanup path.
   */
  private readonly startState = withResolvers<boolean>()
  /** Cancels waits in flight when `terminate()` fires (S-32); see waitForExit. */
  private readonly exitWaitCancels = new Set<() => void>()
  private readonly waitForExitTimeoutMs: number
  private conn: Awaited<ReturnType<RemoteWorlds['ptcFor']>>['conn'] | undefined
  private processId: string | undefined
  private hasStarted = false
  private terminated = false
  private settled = false

  constructor(
    private readonly worlds: RemoteWorlds,
    private readonly alias: string,
    private readonly route: Extract<WorldRoute, { kind: 'remote' }>,
    private readonly spec: SubprocessSpawnSpec,
    opts?: { waitForExitTimeoutMs?: number },
  ) {
    this.waitForExitTimeoutMs = opts?.waitForExitTimeoutMs ?? WAIT_FOR_EXIT_TIMEOUT_MS
    this.done = this.outcome.promise
    // The runtime attaches handlers synchronously right after spawn(); keep an
    // early startup failure from becoming an unhandled rejection before then.
    void this.done.catch(() => undefined)
    void this.run()
  }

  terminate(): void {
    if (this.terminated) return
    this.terminated = true
    // S-32: cancel a waitForExit already in flight so teardown settles even
    // if its process.wait never reached the helper. A wait STARTING after
    // this call (the runtime's terminate-then-wait order) does not register
    // and still observes the exit via process.wait, bounded by its deadline.
    for (const cancel of [...this.exitWaitCancels]) cancel()
    this.exitWaitCancels.clear()
    if (!this.hasStarted) this.setupAbort.abort(new Error('PTC worker terminated before start'))
    const id = this.processId
    if (id !== undefined && this.conn !== undefined) {
      // Fire and forget: the helper owns the process range; `done` settles the
      // handle once process.done observes the exit.
      void this.conn.request('process.terminate', { id }, z.null(), AbortSignal.timeout(15_000))
        .catch(() => undefined)
    }
  }

  async waitForExit(signal?: AbortSignal): Promise<boolean> {
    if (isAborted(signal)) return false
    if (!this.hasStarted) {
      const started = await this.waitForStart(signal)
      if (started === undefined) return false
      // A worker that never started owns no process range. Its prepared
      // reservation was released by the failure path, so the range is empty.
      if (!started) return true
    }
    const id = this.processId
    const conn = this.conn
    if (id === undefined || conn === undefined || !conn.alive) return false
    // S-32: the runtime calls waitForExit() with no signal, so compose one:
    // caller abort + a bounded deadline + terminate() cancelling a wait
    // already in flight. The derived signal also bounds the gate queue
    // inside RpcConnection.request, where an unbounded acquire used to be
    // the hang. Aborts surface as false below, never a rejection.
    const waitAbort = new AbortController()
    const onCallerAbort = (): void => { waitAbort.abort(signal?.reason) }
    signal?.addEventListener('abort', onCallerAbort, { once: true })
    const timer = setTimeout(() => { waitAbort.abort(new Error('PTC waitForExit timed out')) }, this.waitForExitTimeoutMs)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    const cancelWait = (): void => { waitAbort.abort(new Error('PTC worker terminated')) }
    if (!this.terminated) this.exitWaitCancels.add(cancelWait)
    try {
      return await conn.request('process.wait', { id }, z.boolean(), waitAbort.signal, true)
    } catch {
      // NodePtcRuntime's terminateProcess awaits this without a catch. A
      // transport/provider failure here must not leave cleanupPending set
      // forever; false means the managed range could not be observed.
      return false
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onCallerAbort)
      this.exitWaitCancels.delete(cancelWait)
    }
  }

  /**
   * Wait for startup to either produce a process or settle empty, respecting
   * the caller's observation bound. Returns undefined when the signal aborted
   * first.
   */
  private waitForStart(signal?: AbortSignal): Promise<boolean | undefined> {
    if (this.hasStarted) return Promise.resolve(true)
    if (isAborted(signal)) return Promise.resolve(undefined)
    if (signal === undefined) return this.startState.promise
    return new Promise<boolean | undefined>((resolve) => {
      let finished = false
      let onAbort: (() => void) | undefined
      const finish = (value: boolean | undefined): void => {
        if (finished) return
        finished = true
        if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      onAbort = () => finish(undefined)
      signal.addEventListener('abort', onAbort, { once: true })
      void this.startState.promise.then(value => finish(value))
      if (signal.aborted) finish(undefined)
    })
  }

  private fail(error: unknown): void {
    if (this.settled) return
    this.settled = true
    const failure = error instanceof Error ? error : new Error(String(error))
    if (!this.hasStarted) this.startState.resolve(false)
    this.outcome.reject(failure)
    for (const stream of this.remoteStreams) {
      if (!stream.destroyed) stream.destroy()
    }
    // Hand NodePtcRuntime clean EOF instead of error-destroying the local
    // output streams. `terminateProcess()` drains them, and a destroyed stream
    // reports `drainOutput() === false`, which masks abort/timeout with a
    // generic "did not drain cleanly" worker-exit.
    for (const stream of [this.stdout, this.stderr]) {
      if (!stream.destroyed && !stream.writableEnded) stream.end()
    }
    if (!this.control.destroyed) this.control.destroy(failure)
  }

  private resolve(outcome: SubprocessOutcome): void {
    if (this.settled) return
    this.settled = true
    this.outcome.resolve(outcome)
  }

  private async run(): Promise<void> {
    let preparedId: string | undefined
    try {
      const link = await this.worlds.ptcFor(this.alias, this.setupAbort.signal)
      this.conn = link.conn
      const remoteCwd = this.worlds.toRemotePath(this.route, this.spec.cwd)
      const workerPath = link.workerPath
      // The runtime builds argv from its configured launch marker; a sandbox
      // wrapper may already carry the real path. Replace only the marker, so a
      // confined argv (bwrap + worker) passes through untouched.
      const argv = this.spec.argv.map(arg => arg === PTC_WORKER_PLACEHOLDER ? workerPath : arg)
      if (argv.length === 0) throw new Error('PTC worker spawn has an empty argv')
      if (argv[0] === workerPath && !workerPath.startsWith('/')) {
        throw new Error(`PTC worker executable is not an absolute remote path: ${workerPath}`)
      }
      const env = this.spec.env === undefined
        ? undefined
        : Object.fromEntries(Object.entries(this.spec.env).map(([key, value]) => [key, value ?? null]))
      const request = spawnSchema.parse({
        argv,
        cwd: remoteCwd,
        ...(env === undefined ? {} : { env }),
        graceMs: Math.max(1, Math.min(2_147_483_647, Math.trunc(this.spec.graceMs))),
        stdio: {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
          control: 'pipe',
        },
      })
      const prepared = await link.conn.request(
        'process.prepare',
        request,
        preparedSchema,
        this.setupAbort.signal,
      )
      preparedId = prepared.id
      this.processId = prepared.id
      const stdoutEndpoint = prepared.streams.stdout
      const stderrEndpoint = prepared.streams.stderr
      const controlEndpoint = prepared.streams.control
      if (stdoutEndpoint === undefined || stderrEndpoint === undefined || controlEndpoint === undefined) {
        throw new Error('PTC helper did not publish stdout/stderr/control stream endpoints')
      }
      let discardOpened = false
      const openStream = (endpoint: Parameters<typeof link.conn.connectStream>[0]): Promise<Duplex> =>
        link.conn.connectStream(endpoint, this.setupAbort.signal).then((stream) => {
          if (discardOpened || this.terminated) {
            stream.destroy()
            throw this.setupAbort.signal.reason instanceof Error
              ? this.setupAbort.signal.reason
              : new Error('PTC worker terminated before start')
          }
          this.remoteStreams.push(stream)
          return stream
        })
      let stdout: Duplex
      let stderr: Duplex
      let control: Duplex
      try {
        [stdout, stderr, control] = await Promise.all([
          openStream(stdoutEndpoint),
          openStream(stderrEndpoint),
          openStream(controlEndpoint),
        ])
      } catch (error) {
        discardOpened = true
        throw error
      }
      if (this.terminated || this.setupAbort.signal.aborted) {
        stdout.destroy()
        stderr.destroy()
        control.destroy()
        throw this.setupAbort.signal.reason instanceof Error
          ? this.setupAbort.signal.reason
          : new Error('PTC worker terminated before start')
      }
      // Wire output before start so no early bytes are lost. The control stream
      // is bound after start so its RPC handshake cannot begin until the worker
      // exists; buffered writes are held by DeferredDuplex until then.
      stdout.pipe(this.stdout)
      stderr.pipe(this.stderr)
      // Explicit resume: the authenticated TLSSocket is paused by connectStream;
      // pipe() alone schedules a resume, and an early process output must not be
      // held back behind that scheduling.
      stdout.resume()
      stderr.resume()
      stdout.on('error', (error: Error) => { this.fail(error) })
      stderr.on('error', (error: Error) => { this.fail(error) })
      await link.conn.request('process.start', { id: prepared.id }, startSchema, this.setupAbort.signal)
      this.hasStarted = true
      this.startState.resolve(true)
      this.controlDuplex.attach(control)
      const completion = await link.conn.request('process.done', { id: prepared.id }, doneSchema, undefined, true)
      const outcome: SubprocessOutcome = {
        exitCode: completion.outcome.exitCode,
        signal: completion.outcome.signal as SubprocessOutcome['signal'],
      }
      this.resolve(outcome)
    } catch (error) {
      // A prepared-but-not-started reservation must be released remotely; a
      // started one is terminated so the helper's process range does not leak.
      if (preparedId !== undefined && this.conn !== undefined) {
        void this.conn.request('process.terminate', { id: preparedId }, z.null(), AbortSignal.timeout(15_000))
          .catch(() => undefined)
      }
      this.fail(error)
    }
  }
}

/** Start one PTC worker handle for a remote route; the helper link is dialed lazily. */
export function spawnPtcProcess(
  worlds: RemoteWorlds,
  alias: string,
  route: Extract<WorldRoute, { kind: 'remote' }>,
  spec: SubprocessSpawnSpec,
  opts?: { waitForExitTimeoutMs?: number },
): PtcRemoteProcess {
  return new PtcRemoteProcess(worlds, alias, route, spec, opts)
}
