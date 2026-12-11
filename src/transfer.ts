/**
 * Cross-host transfer planning: what a "send to another host" request means.
 *
 * A transfer copies one or more entries from the host the explorer is showing to
 * a directory on ANOTHER configured host. Three things have to be decided before
 * a single byte moves, and all three are silent when wrong:
 *
 *  - **Where each entry lands.** The entry keeps its basename (`top`), the remote
 *    target directory is the parent, so `target + '/' + basename`. A basename
 *    that is `.`/`..`/empty, or a target that is not absolute, names something
 *    nobody asked for.
 *  - **Whether it collides.** A transfer must not silently clobber a tree on the
 *    other host; the batch is probed ONCE and the user answers ONCE (the same
 *    contract the drop upload uses).
 *  - **What "a directory" costs.** A directory is walked level by level so empty
 *    folders survive; the plan is ordered parents-before-children so every
 *    `mkdir` has its parent already.
 *
 * Pure (no fs, no ssh, no React) so a gate can drive every branch with plain
 * objects: this is the security-relevant half (it decides remote write paths from
 * user-supplied names).
 */

/** One entry the user asked to send, as the explorer knows it. */
export interface TransferSource {
  /** Absolute path ON THE SOURCE HOST. */
  path: string
  /** Whether the entry is a directory (a file is copied as one member). */
  isDir: boolean
}

/** What one transfer will do on the destination host. */
export interface TransferPlan {
  /** Destination directory (absolute, on the target host). */
  into: string
  /** Names to create under `into`, in the order the user selected them. */
  top: string[]
  /**
   * Absolute destination paths, **positionally parallel to the source list**.
   *
   * A refused source leaves `undefined` in its slot rather than being removed.
   * Compacting this array desynchronised it from `sources` in `transferBetween`,
   * which then paired entry i with the WRONG destination — and silently dropped
   * the tail, because `targets[i]` ran out before `sources` did. One duplicate
   * basename anywhere in a multi-selection was enough to misfile the whole rest
   * of the batch (2026-12-02 review, MUST).
   */
  targets: Array<string | undefined>
}

/** Why one entry was refused before anything was sent. */
export type TransferSkipReason = 'relative-source' | 'relative-target' | 'bad-name' | 'root'

export interface TransferRejected {
  path: string
  reason: TransferSkipReason
}

/**
 * The basename of an absolute POSIX path, or `undefined` when it names nothing
 * transferable.
 *
 * `/` has no basename — copying "the remote root" would mean copying the whole
 * filesystem, which is never what the menu entry means. Trailing slashes are
 * tolerated (`/a/b/` is `/a/b`).
 */
export function transferName(path: string): string | undefined {
  const trimmed = path.replace(/\/+$/, '')
  if (trimmed === '') return undefined
  const at = trimmed.lastIndexOf('/')
  const name = at < 0 ? trimmed : trimmed.slice(at + 1)
  if (name === '' || name === '.' || name === '..') return undefined
  if (name.includes('\0')) return undefined
  return name
}

/**
 * Plan one transfer batch.
 *
 * Refused entries are reported, never silently dropped: the caller has to be able
 * to say which ones were not sent (a partially applied batch that claims success
 * is the failure mode this exists to prevent).
 *
 * @param sources - entries the user selected, with their absolute source paths.
 * @param into - absolute destination directory on the TARGET host.
 * @returns the plan plus every entry that was refused up front.
 */
export function planTransfer(
  sources: readonly TransferSource[],
  into: string,
): { plan: TransferPlan; rejected: TransferRejected[] } {
  const rejected: TransferRejected[] = []
  if (!into.startsWith('/')) {
    return {
      plan: { into, top: [], targets: [] },
      rejected: sources.map(source => ({ path: source.path, reason: 'relative-target' as const })),
    }
  }
  const target = into.replace(/\/+$/, '')
  const top: string[] = []
  /**
   * One slot per SOURCE, in source order (see `TransferPlan.targets`).
   *
   * `names` only guards the duplicate check; it is not what the caller indexes.
   */
  const targets: Array<string | undefined> = []
  const names = new Set<string>()
  for (const source of sources) {
    if (!source.path.startsWith('/')) {
      rejected.push({ path: source.path, reason: 'relative-source' })
      targets.push(undefined)
      continue
    }
    const name = transferName(source.path)
    if (name === undefined) {
      // `/` (or something that normalizes to it) has no basename: there is no
      // honest destination to invent, so it is refused rather than guessed.
      rejected.push({ path: source.path, reason: source.path.replace(/\/+$/, '') === '' ? 'root' : 'bad-name' })
      targets.push(undefined)
      continue
    }
    if (names.has(name)) {
      // Two selected entries with the same basename would write the same remote
      // path: the second would silently overwrite the first inside one batch.
      rejected.push({ path: source.path, reason: 'bad-name' })
      targets.push(undefined)
      continue
    }
    names.add(name)
    top.push(name)
    targets.push(target === '' ? `/${name}` : `${target}/${name}`)
  }
  return { plan: { into: target === '' ? '/' : target, top, targets }, rejected }
}

/** One destination directory that has to exist before the files land in it. */
export interface TransferDir {
  /** Absolute path on the destination host. */
  path: string
  /** Depth below `into` (0 = `into` itself), so parents sort before children. */
  depth: number
}

/**
 * Order directories parents-first, deduplicated.
 *
 * A dropped/copied tree may name `a/b` without `a` ever appearing in its own
 * listing (an empty parent is still an entry), so every ancestor is added:
 * `mkdir` on a missing parent fails, and the failure would land on a file copy
 * later with a message about the file.
 */
export function orderTransferDirs(into: string, dirPaths: readonly string[]): TransferDir[] {
  const root = into.replace(/\/+$/, '') || '/'
  const seen = new Set<string>()
  const out: TransferDir[] = []
  const add = (path: string): void => {
    if (path === '' || seen.has(path)) return
    seen.add(path)
    const depth = path === root ? 0 : path.slice(root === '/' ? 1 : root.length + 1).split('/').filter(Boolean).length
    out.push({ path, depth })
  }
  add(root)
  for (const raw of dirPaths) {
    const path = raw.replace(/\/+$/, '')
    if (path === '' || !path.startsWith('/')) continue
    // Every ancestor between `into` and the path, so the mkdir order is total.
    const relative = path === root ? '' : path.slice(root === '/' ? 1 : root.length + 1)
    if (relative === '') continue
    if (!path.startsWith(root === '/' ? '/' : `${root}/`)) continue
    let current = root === '/' ? '' : root
    for (const part of relative.split('/')) {
      if (part === '') continue
      current = `${current}/${part}`
      add(current)
    }
  }
  return out.sort((left, right) => (left.depth !== right.depth ? left.depth - right.depth : left.path.localeCompare(right.path)))
}

// ---------------------------------------------------------------- execution

/**
 * The slice of one SFTP session the transfer engine needs.
 *
 * Declared structurally rather than importing ssh2's `SFTPWrapper` so a gate can
 * drive the engine with plain objects — this is the code that copies user data
 * between two hosts, and the interesting cases (a missing directory, a short
 * read, a cancel mid-file) are all answerable without a server.
 */
export interface TransferSourceSftp {
  open: (path: string, flags: string, callback: (error: Error | null | undefined, handle: Buffer) => void) => void
  lstat: (path: string, callback: (error: Error | null | undefined, attrs: StatLike) => void) => void
  /** Follows symlinks: the ONLY way to learn a link target's real size. */
  stat?: (path: string, callback: (error: Error | null | undefined, attrs: StatLike) => void) => void
  /** The link TEXT a symlink contains; absent on minimal sessions/stubs. */
  readlink?: (path: string, callback: (error: Error | null | undefined, linkPath: string) => void) => void
  readdir: (path: string, callback: (error: Error | null | undefined, rows: ReaddirLike[]) => void) => void
  read: (
    handle: Buffer,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    callback: (error: Error | null | undefined, bytesRead: number) => void,
  ) => void
  close: (handle: Buffer, callback: (error: Error | null | undefined) => void) => void
}

export interface TransferTargetSftp {
  open: (path: string, flags: string, callback: (error: Error | null | undefined, handle: Buffer) => void) => void
  write: (
    handle: Buffer,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    callback: (error: Error | null | undefined) => void,
  ) => void
  close: (handle: Buffer, callback: (error: Error | null | undefined) => void) => void
  /** `undefined`/absent when the target host cannot open it; the caller falls back. */
  lstat?: (path: string, callback: (error: Error | null | undefined, attrs: StatLike) => void) => void
}

export interface StatLike {
  mode: number
  size: number
}

export interface ReaddirLike {
  filename: string
  attrs: StatLike
}

/** Progress one transfer reports, and the shape a cancel handler can stop. */
export interface TransferProgress {
  /** Files already copied in full. */
  files: number
  /** Total files the plan expects (grows as directories are walked). */
  filesPlanned: number
  /** Directories created so far. */
  dirs: number
  /** Bytes copied so far across the whole batch. */
  bytes: number
  /** Total bytes the walk found (known only after the walk, see the route). */
  bytesPlanned: number
  /** Path currently on the wire, for the progress line. */
  current: string
}

/**
 * Bytes-per-second over a sliding window, not over the whole transfer.
 *
 * A whole-transfer average is useless for a cross-host copy: the first seconds
 * are dominated by the connection handshake and the last by the tail of one big
 * file, so a line that only ever moves toward its final number reports a speed
 * that has nothing to do with what the link is doing NOW. A short window answers
 * "is this alive and how fast" — which is the entire reason the figure is shown.
 */
export class RateMeter {
  private samples: Array<{ at: number; bytes: number }> = []
  /** How far back the window reaches, in ms. */
  private readonly windowMs: number
  private readonly now: () => number

  constructor(windowMs = 3_000, now: () => number = () => Date.now()) {
    this.windowMs = windowMs
    this.now = now
  }

  /** Record absolute progress and answer the current rate (bytes/second). */
  record(bytes: number): number {
    const at = this.now()
    const last = this.samples[this.samples.length - 1]
    // Identical byte counts (two progress ticks inside one chunk) would divide by
    // a non-zero elapsed time and report 0 B/s while the link is fine.
    if (last !== undefined && last.bytes === bytes) return this.rate()
    this.samples.push({ at, bytes })
    // Keep exactly one sample older than the window: the span it defines is what
    // the rate is measured over, so the window can never become empty.
    while (this.samples.length > 2) {
      const second = this.samples[1]
      if (second === undefined || at - second.at < this.windowMs) break
      this.samples.shift()
    }
    return this.rate()
  }

  /** The current rate, from the samples inside the window. */
  rate(): number {
    const first = this.samples[0]
    const last = this.samples[this.samples.length - 1]
    if (first === undefined || last === undefined) return 0
    const elapsed = last.at - first.at
    if (elapsed <= 0) return 0
    return Math.max(0, ((last.bytes - first.bytes) * 1000) / elapsed)
  }
}

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000

function isDirectoryMode(mode: number): boolean {
  return (mode & S_IFMT) === S_IFDIR
}

function isSymlinkMode(mode: number): boolean {
  return (mode & S_IFMT) === S_IFLNK
}

/** Promise wrapper for one callback-style SFTP call. */
function callSftp<T>(run: (callback: (error: Error | null | undefined, value: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    run((error, value) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve(value)
    })
  })
}

/** How many chunks of one file may be buffered (read or being written) at once. */
const TRANSFER_WINDOW_CHUNKS = 16
/** Writes that may be in flight on the target at once (each hides one RTT). */
const TRANSFER_WRITE_WINDOW_CHUNKS = 8
/** Bytes per read/write. Kept modest: two hosts, two channel windows. */
const TRANSFER_CHUNK_BYTES = 256 * 1024

/**
 * Copy one remote file to another remote host.
 *
 * Both ends are read/written CHUNK-WISE over their own SFTP session: the bytes
 * never touch the Host's disk and never materialise as one whole buffer (a
 * multi-GB file would otherwise have to fit in memory before it is sent).
 *
 * Chunks are read and written in a bounded pipelined window rather than strictly
 * one-by-one: a strict read→write→read loop spends half the time waiting for the
 * far end, which on a cross-region link is most of the transfer. Both sides are
 * pipelined (writes included: each in-flight write hides one target RTT, and
 * writes carry explicit offsets so out-of-order completion is safe). The window
 * is what keeps memory bounded (16 × 256 KiB buffered = 4 MiB).
 *
 * @param source - SFTP session on the SOURCE host.
 * @param sourcePath - absolute source file.
 * @param target - SFTP session on the DESTINATION host.
 * @param targetPath - absolute destination file (parents must already exist).
 * @param base - absolute offset of this copy's first byte in BOTH files (0 for a
 *   whole-file copy; the range start for a parallel-range copy).
 * @param rangeLength - bytes to copy from `base` (the whole file, or one range).
 * @param targetOpenMode - how the target side file is opened: `'w'` truncates/
 *   creates (whole-file copy, and the coordinator's pre-create); `'r+'` must be
 *   used when another range owns the truncation, or the side file would be
 *   wiped under a range that already wrote part of it.
 * @param onBytes - byte progress, cumulative within this range.
 * @param cancelled - polled between chunks; a cancel stops the copy.
 * @throws when the target write fails (the caller reports which file).
 */
async function copyChunks(
  source: TransferSourceSftp,
  sourcePath: string,
  target: TransferTargetSftp,
  targetPath: string,
  base: number,
  rangeLength: number,
  targetOpenMode: string,
  onBytes: (bytes: number) => void,
  cancelled: () => boolean,
): Promise<number> {
  if (rangeLength === 0) {
    // The cancel is honoured even for an empty file: a batch cancelled before
    // this entry must not leave a zero-byte artifact on the destination.
    if (cancelled()) throw new TransferCancelled()
    // An empty file still has to exist: open+close produces it, and skipping it
    // would silently drop zero-byte files from a folder copy.
    const handle = await callSftp<Buffer>(callback => { target.open(targetPath, targetOpenMode, callback) })
    await callSftp<void>(callback => { target.close(handle, () => callback(undefined, undefined)) })
    return 0
  }
  const sourceHandle = await callSftp<Buffer>(callback => {
    // Read-only on the source: a transfer must never modify what it copies.
    source.open(sourcePath, 'r', callback)
  })
  /**
   * The TARGET open may fail (no permission, full disk, a wiped tree) and the
   * source handle is already open at that point. Opening it outside the try
   * meant the `finally` could not reach it, so every failed file leaked one
   * SFTP handle — a batch of hundreds against an unwritable directory exhausted
   * the session's request table and then the channel.
   */
  let targetHandle: Buffer
  try {
    targetHandle = await callSftp<Buffer>(callback => { target.open(targetPath, targetOpenMode, callback) })
  } catch (error) {
    await callSftp<void>(callback => { source.close(sourceHandle, () => callback(undefined, undefined)) }).catch(() => undefined)
    throw error
  }
  let copied = 0
  try {
    // Ordered chunks with a bounded in-flight window. `inFlight` counts reads
    // that have been issued; the writer waits for the next chunk to arrive.
    const ready = new Map<number, Buffer>()
    const waiters = new Map<number, () => void>()
    let nextRead = 0
    let nextWrite = 0
    let failure: Error | undefined
    const totalChunks = Math.ceil(rangeLength / TRANSFER_CHUNK_BYTES)
    const signal = (index: number): void => {
      const wake = waiters.get(index)
      if (wake !== undefined) {
        waiters.delete(index)
        wake()
      }
    }
    /**
     * Record a failure and release EVERY waiter.
     *
     * `signal(index)` only wakes the chunk that failed, but `writeChunk` may be
     * parked on a LATER chunk that will now never arrive — that waiter would
     * park forever and the copy would hang instead of reporting the error. One
     * shared failure has to wake all of them.
     */
    const fail = (error: unknown): void => {
      if (failure !== undefined) return
      failure = error instanceof Error ? error : new Error(String(error))
      for (const wake of [...waiters.values()]) wake()
      waiters.clear()
    }
    const readChunk = async (index: number): Promise<void> => {
      const position = base + index * TRANSFER_CHUNK_BYTES
      const length = Math.min(TRANSFER_CHUNK_BYTES, rangeLength - index * TRANSFER_CHUNK_BYTES)
      const buffer = Buffer.alloc(length)
      let filled = 0
      while (filled < length) {
        // SFTP may answer a SHORT read: treat `0` as EOF and anything else as
        // progress, or a server that answers 4 KiB would loop forever.
        const bytesRead = await callSftp<number>(callback => {
          source.read(sourceHandle, buffer, filled, length - filled, position + filled, callback)
        })
        if (bytesRead <= 0) throw new Error(`short read at ${position + filled} of ${sourcePath}`)
        filled += bytesRead
      }
      ready.set(index, buffer)
      signal(index)
    }
    const waitReady = async (index: number): Promise<Buffer> => {
      while (!ready.has(index)) {
        if (failure !== undefined) throw failure
        await new Promise<void>((resolve) => {
          waiters.set(index, resolve)
          // A read failure wakes ONLY the chunk it was reading; every OTHER
          // waiter would park forever on a chunk that will never arrive, and the
          // copy would hang instead of reporting the failure. This waiter polls
          // the shared failure once more after being armed, and the abort below
          // wakes it out of the wait when a failure lands anywhere.
          if (failure !== undefined) {
            waiters.delete(index)
            resolve()
          }
        })
      }
      if (failure !== undefined) throw failure
      return ready.get(index) as Buffer
    }
    const writeOne = async (index: number): Promise<void> => {
      const buffer = await waitReady(index)
      ready.delete(index)
      await callSftp<void>(callback => {
        target.write(targetHandle, buffer, 0, buffer.length, base + index * TRANSFER_CHUNK_BYTES, callback)
      })
      copied += buffer.length
      onBytes(copied)
    }
    // Read-ahead and write-behind share one loop so neither side runs away.
    // Writes are pipelined too: up to TRANSFER_WRITE_WINDOW_CHUNKS of them may
    // be in flight, and completions may land out of order (offsets are explicit).
    const writes = new Map<number, Promise<void>>()
    const drainWrites = async (): Promise<void> => {
      await Promise.allSettled([...writes.values()])
    }
    while (nextWrite < totalChunks) {
      if (cancelled()) {
        await drainWrites()
        throw new TransferCancelled()
      }
      while (nextRead < totalChunks && nextRead - nextWrite < TRANSFER_WINDOW_CHUNKS) {
        const index = nextRead
        nextRead += 1
        void readChunk(index).catch((error: unknown) => {
          fail(error)
          signal(index)
        })
      }
      while (nextWrite < totalChunks && writes.size < TRANSFER_WRITE_WINDOW_CHUNKS && ready.has(nextWrite)) {
        const index = nextWrite
        nextWrite += 1
        const pending = writeOne(index).catch((error: unknown) => { fail(error) })
        writes.set(index, pending)
        void pending.finally(() => { writes.delete(index) })
      }
      if (failure !== undefined) {
        await drainWrites()
        throw failure
      }
      if (writes.size > 0) {
        await Promise.race(writes.values())
      } else if (nextWrite < totalChunks) {
        // Nothing in flight and the next chunk has not landed: park on it
        // (waitReady throws the shared failure, if any).
        await waitReady(nextWrite)
      }
    }
    await drainWrites()
    // The loop's check runs BEFORE a chunk, so a cancel that arrives DURING the
    // last chunk would never be seen and the copy would report success. A
    // cancelled transfer must not land (the caller renames the side file into
    // place on success only), so the flag is re-tested once more here.
    if (cancelled()) throw new TransferCancelled()
    if (failure !== undefined) throw failure
    return copied
  } finally {
    await callSftp<void>(callback => { source.close(sourceHandle, () => callback(undefined, undefined)) }).catch(() => undefined)
    await callSftp<void>(callback => { target.close(targetHandle, () => callback(undefined, undefined)) }).catch(() => undefined)
  }
}

/** Copy one whole remote file to another remote host (see `copyChunks`). */
export async function copyRemoteFile(
  source: TransferSourceSftp,
  sourcePath: string,
  target: TransferTargetSftp,
  targetPath: string,
  size: number,
  onBytes: (bytes: number) => void,
  cancelled: () => boolean,
): Promise<number> {
  return copyChunks(source, sourcePath, target, targetPath, 0, size, 'w', onBytes, cancelled)
}

/**
 * Copy one RANGE `[start, start+length)` of a remote file.
 *
 * This is the parallel half of a big-file transfer: each range rides its own
 * SOURCE SFTP session (one session's 2 MiB channel window caps a single
 * stream's read rate at window/RTT, whatever the client-side concurrency —
 * the same reason downloads spread over two channels), while both ranges
 * write the SAME side file through the target session at explicit offsets.
 *
 * The caller pre-creates the side file and passes `targetOpenMode: 'r+'` for
 * every range: no range may truncate after another has written.
 */
export async function copyRemoteRange(
  source: TransferSourceSftp,
  sourcePath: string,
  target: TransferTargetSftp,
  targetPath: string,
  start: number,
  length: number,
  onBytes: (bytes: number) => void,
  cancelled: () => boolean,
  targetOpenMode: string = 'r+',
): Promise<number> {
  return copyChunks(source, sourcePath, target, targetPath, start, length, targetOpenMode, onBytes, cancelled)
}

/** A cancel that arrived mid-copy (distinct from a real failure). */
export class TransferCancelled extends Error {
  constructor() {
    super('transfer cancelled')
    this.name = 'TransferCancelled'
  }
}

/** One entry the walk found, ready to copy. */
export interface TransferItem {
  /** Absolute path on the source host. */
  from: string
  /** Absolute path on the destination host. */
  to: string
  size: number
  kind: 'file' | 'symlink'
  /**
   * For a symlink: the absolute source-host path its target resolves to.
   *
   * The copy dereferences the link (the destination gets the target's
   * CONTENT as a plain file), so the report names where the bytes really
   * came from — a link pointing outside the selected tree otherwise moves
   * that outside file to another host with no trace in the result.
   * Absent when the session cannot readlink.
   */
  linkTarget?: string
}

/** Resolve one symlink's target text to an absolute path on the source host. */
function resolveLinkTarget(linkPath: string, target: string): string {
  if (target.startsWith('/')) return target
  const dir = linkPath.slice(0, linkPath.lastIndexOf('/')) || '/'
  const parts: string[] = []
  for (const part of `${dir}/${target}`.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

/**
 * Walk one source entry into the flat list of files a transfer copies, plus the
 * directories it needs on the destination.
 *
 * Depth-first and bounded: a symlink is copied as a FILE (its content), never
 * followed into a directory — following one would let a link to `/` expand into
 * the whole filesystem, which is the one way a folder copy can run away.
 *
 * @param source - SFTP session on the SOURCE host.
 * @param from - absolute source path of the entry (file or directory).
 * @param to - absolute destination path of the same entry.
 * @param _isDir - whether the caller already knows it is a directory (unused: the
 *   entry type always comes from its own `lstat`, see the walk below).
 * @param maxEntries - walk ceiling (a runaway tree must not hang the request).
 * @param cancelled - polled per directory.
 */
export async function walkTransferEntry(
  source: TransferSourceSftp,
  from: string,
  to: string,
  _isDir: boolean,
  maxEntries: number,
  cancelled: () => boolean,
): Promise<{ dirs: string[]; items: TransferItem[] }> {
  const dirs: string[] = []
  const items: TransferItem[] = []
  /**
   * Walk one path.
   *
   * The entry's TYPE comes from `lstat` of the path itself, never from the
   * parent listing's attributes: some servers report the symlink TARGET's mode
   * in `readdir`, and trusting that descends through a link into a tree the user
   * never selected (a link to `/` being the extreme case). `lstat` answers for
   * the path as it exists, which is what decides "copy this file" vs "walk this
   * directory".
   *
   * The `isDir` argument is kept for the call sites' readability and for the
   * entry-ceiling check, but the verdict above is authoritative — a caller that
   * is wrong about the type must not change what gets copied.
   */
  const walk = async (sourcePath: string, targetPath: string): Promise<void> => {
    if (cancelled()) throw new TransferCancelled()
    if (items.length + dirs.length > maxEntries) {
      throw new Error(`too many entries under ${from} (max ${maxEntries})`)
    }
    const attrs = await callSftp<StatLike>(callback => { source.lstat(sourcePath, callback) })
    if (!isDirectoryMode(attrs.mode)) {
      /**
       * A SYMLINK is copied as its CONTENT (`open('r')` follows it), so the
       * length to copy is the TARGET's, not the link's.
       *
       * `lstat.size` for a link is the length of the link TEXT (a handful of
       * bytes), while `open('r')` reads the file it points at. Framing the copy
       * by the link's size therefore wrote a TRUNCATED file and reported
       * success — no error, no short read, just a few bytes of somebody's data
       * (2026-12-02 review, MUST). `stat` follows the link and answers the real
       * size; when the server cannot answer, the entry is reported instead of
       * being copied blind.
       */
      const link = isSymlinkMode(attrs.mode)
      let size = attrs.size
      let linkTarget: string | undefined
      if (link) {
        if (source.stat === undefined) throw new Error(`cannot size the symlink ${sourcePath} (no stat on the source session)`)
        const target = await callSftp<StatLike>(callback => { (source.stat as NonNullable<TransferSourceSftp['stat']>)(sourcePath, callback) })
        // A link to a DIRECTORY is not copied here: descending would copy a tree
        // the user never selected, and a "file" copy of a directory is nothing.
        if (isDirectoryMode(target.mode)) throw new Error(`symlink to a directory: ${sourcePath}`)
        size = target.size
        // Name the target for the result report (audit trail for the
        // dereference): readlink failure must not fail a copy the stat
        // already sized — the entry is still reported, target unknown.
        if (source.readlink !== undefined) {
          try {
            const raw = await callSftp<string>(callback => { (source.readlink as NonNullable<TransferSourceSftp['readlink']>)(sourcePath, callback) })
            linkTarget = resolveLinkTarget(sourcePath, raw)
          } catch {
            linkTarget = undefined
          }
        }
      }
      items.push({
        from: sourcePath,
        to: targetPath,
        size,
        kind: link ? 'symlink' : 'file',
        ...(linkTarget === undefined ? {} : { linkTarget }),
      })
      return
    }
    dirs.push(targetPath)
    const rows = await callSftp<ReaddirLike[]>(callback => { source.readdir(sourcePath, callback) })
    for (const row of rows) {
      if (row.filename === '.' || row.filename === '..') continue
      const childSource = `${sourcePath.replace(/\/+$/, '')}/${row.filename}`
      const childTarget = `${targetPath.replace(/\/+$/, '')}/${row.filename}`
      // The child's own `lstat` decides what it is (see the doc comment above);
      // the listing's mode is deliberately not consulted.
      await walk(childSource, childTarget)
    }
  }
  await walk(from, to)
  return { dirs, items }
}
