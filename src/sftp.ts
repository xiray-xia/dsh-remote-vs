/**
 * Remote file operations over SFTP. Paths are absolute POSIX paths on the
 * remote host; every entry point validates before touching the wire.
 */
import { randomBytes } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { posix } from 'node:path'
import type { OpenMode, SFTPWrapper, Stats } from 'ssh2'
import type { RemotePool } from './pool.ts'
import type { RemoteFileEntry, RemoteRead, RemoteWriteConflict, RemoteWriteResult } from './protocol.ts'
import { DEFAULT_WRITE_TIMEOUT_MS, DeadlineError } from './timeouts.ts'
import {
  TransferCancelled,
  copyRemoteFile,
  copyRemoteRange,
  orderTransferDirs,
  planTransfer,
  walkTransferEntry,
  type TransferItem,
  type TransferProgress,
} from './transfer.ts'

/** Single-read cap (matches the fs-ssh 8 MiB window). */
export const READ_CAP = 8 * 1024 * 1024

/**
 * Hard cap for one directory listing. A pathological directory (a spool, a
 * build cache, someone's 100k-file dump) would otherwise build a single
 * 15-20 MB JSON response in this process — and `JSON.stringify` doubles that
 * peak while it serialises. High enough that no real directory is affected,
 * low enough that one cannot take the host down. The cap keeps explorer order
 * (directories first, then by name), so which entries survive is deterministic.
 */
export const LIST_ENTRY_CAP = 20000

/** Largest single upload accepted (matches the client-side planner cap). */
export const UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024

/**
 * Ceiling on entries one cross-host transfer may walk.
 *
 * A folder copy expands a selection into every file under it, and a runaway tree
 * (a symlinked loop the walk refused, a spool with millions of files) would
 * otherwise hold two SFTP sessions and grow the work list without bound.
 */
export const TRANSFER_MAX_ENTRIES = 100_000

/**
 * Ceiling on entries one recursive tree removal may visit.
 *
 * The transfer walk has the same order of bound; a delete walk had none, so
 * a pathological tree turned one confirmation into an unbounded recursive
 * round-trip sequence. Past the cap the removal refuses (partially deleted
 * tree stays partially deleted — the error names the cap, not a silent stop).
 */
export const REMOVE_TREE_MAX_ENTRIES = 100_000

/** What one finished cross-host transfer did. */
export interface TransferResult {
  /** Files copied in full. */
  files: number
  /** Destination directories created (or confirmed). */
  dirs: number
  /** Bytes copied. */
  bytes: number
  /** Total bytes the walk found, so a progress bar has a denominator. */
  bytesPlanned: number
  /** Total files the walk found. */
  filesPlanned: number
  /** Per-path failures and refusals, already formatted for the summary. */
  failed: string[]
  /** Files left alone because the name was taken and overwrite was not granted. */
  skipped: number
  /** The paths those skipped files would have written (for the overwrite prompt). */
  skippedPaths: string[]
  /**
   * Symlinks copied as their target's CONTENT, each as `link -> target`.
   *
   * A cross-host transfer dereferences file symlinks (never descending into
   * a linked directory), so a link pointing outside the selected tree moves
   * that outside file's bytes to the destination. Listing the dereferenced
   * links is the audit trail for that: what arrived may not be what the
   * link's own path suggests. Only links actually COPIED are listed.
   */
  dereferencedLinks: string[]
  /** Path currently/last on the wire. */
  current?: string
}

/**
 * The remote file changed after the bytes the caller saved against were read.
 *
 * Carries what is there NOW so the route can answer 409 with the current
 * version instead of a bare message — the client shows "changed at …, N bytes"
 * and offers overwrite / reload / see-the-difference without a second round
 * trip. A missing target is a conflict too (`mtime`/`size` null): the file this
 * buffer was loaded from is gone, so writing would recreate something a person
 * or another tool deliberately removed.
 *
 * The mtime comparison is SFTP's own (second granularity), so this narrows the
 * window rather than closing it: two writes to the same inode inside one second
 * share an mtime. `expectSize` covers the common "same second, different
 * length" case and nothing more. It is a guard against silent loss, not a
 * strong consistency protocol — the docs say so.
 */
export class WriteConflictError extends Error {
  readonly conflict: RemoteWriteConflict
  constructor(
    readonly path: string,
    mtime: number | null,
    size: number | null,
  ) {
    super(`remote file changed since it was opened: ${path}`)
    this.name = 'WriteConflictError'
    this.conflict = { mtime, size }
  }
}

/**
 * How long one download stream may make no progress before it is failed.
 *
 * A download has no wall-clock budget for the same reason an upload does not: a
 * big file on a slow link is healthy for minutes. What must never happen is a
 * silently dead stream pinning the SFTP session (and its channel slot) forever,
 * so progress is the bound — any chunk resets this clock.
 */
export const DOWNLOAD_IDLE_MS = 60_000

/** Upload progress bound (no body bytes and no write acknowledgements). */
export const UPLOAD_IDLE_MS = 60_000

/**
 * Parallel-transfer shape, shared by download and upload.
 *
 * A single `createReadStream`/`createWriteStream` keeps exactly ONE SFTP request
 * in flight per round trip; measured against a real host that cost about 8x
 * (4.4 MiB/s single stream vs 35.4 MiB/s for ssh2's pipelined fastGet on the
 * same link). 256 KiB chunks with 32 in-flight requests (8 MiB of app-side
 * buffers) are the same tuning ssh2's fastGet/fastPut use and bound the
 * per-transfer memory; on top of that ssh2 holds up to one 2 MiB channel window
 * per channel in flight, so a two-channel download peaks around 12 MiB.
 */
export const TRANSFER_CHUNK_BYTES = 256 * 1024

/** In-flight chunk window (also the per-transfer APP-side memory bound: 8 MiB). */
export const TRANSFER_CONCURRENCY = 32

/**
 * Deadline for a download's one-shot metadata calls (`lstat`, `open`, `fstat`).
 *
 * Nothing is streaming while they run, so there is no progress signal to watch
 * and no idle watchdog can help: a server that never answers one would pin the
 * transfer, its channels and its slots forever. The streaming phase stays
 * progress-bounded (`DOWNLOAD_IDLE_MS`) because a big file on a slow link is
 * healthy for minutes.
 */
const DOWNLOAD_META_TIMEOUT_MS = 60_000

/**
 * Deadline for the OPTIONAL second channel's handle open.
 *
 * This runs after the response headers are sent, so a hang here is worse than a
 * missing second channel: the client is already reading a 200 body. Short on
 * purpose — the fallback (one channel) is always correct.
 */
const EXTRA_CHANNEL_TIMEOUT_MS = 10_000

/**
 * How long a handle close may take before it is abandoned.
 *
 * ssh2 only settles the CLOSE requests that were pending when a channel closed:
 * a close issued on an already-dead channel never calls back (the payload is
 * dropped or written to a stale recipient). Awaiting that forever would hang the
 * transfer AFTER its body was delivered and pin both the channels and their
 * slots — the session teardown that follows settles the request anyway, so the
 * wait is abandoned and the pool's `finally` proceeds.
 */
const HANDLE_CLOSE_TIMEOUT_MS = 2_000

/**
 * Channels a big download spreads its READ window over.
 *
 * ssh2 (Channel.js `MAX_WINDOW`) and OpenSSH cap ONE SSH channel's window at
 * 2 MiB, so a single channel can never keep more than that many bytes of READs
 * outstanding however large the requested concurrency is. Measured against a
 * real host on a 96 MiB file with the same total concurrency (256 KiB chunks):
 * 1 channel 28.6 MiB/s, 2 channels 46.1, 4 channels 51.3 — two channels take
 * most of the gain at a quarter of the cost of four. Uploads showed no such
 * gain (46.0 → 50.4 MiB/s: the server's write path is the bound), so uploads
 * stay on one channel.
 */
export const TRANSFER_SESSIONS = 2

/**
 * Below this size a second channel is not worth its channel-open round trip and
 * channel slot: the file is only a handful of READ windows long, so the extra
 * channel would mostly be opened and closed.
 */
export const MULTI_CHANNEL_MIN_BYTES = 4 * 1024 * 1024

/**
 * Cap for both per-path memory sets below (levels confirmed to exist, listings
 * already reported as truncated). Each only ever saves round trips or a repeat
 * log line, so a small window is enough and a miss costs nothing but the work
 * the code did before them.
 */
const MEMO_CAP = 512

/**
 * Fixed segment every side file this plugin creates carries.
 *
 * A sweep must never be able to name a file the user owns. Without a reserved
 * segment, the old shape (`.part-<8 hex>`) also matched a user's own
 * `foo.part-deadbeef`, and the age bound was the only thing between that file
 * and an irreversible delete. The segment makes "this name is shaped like ours"
 * checkable, and the per-process ownership registry below makes the delete
 * provable instead of guessed.
 */
const PART_MARKER = '.dsh-rvs.part-'
/** Side files one sweep removes at most, so a burst cannot become a long list. */
const PART_SWEEP_MAX_PER_DIR = 50
/** Side-file name shape shared by `write` and `upload` (marker + 8 hex). */
const PART_NAME_RE = /\.dsh-rvs\.part-[0-9a-f]{8}$/

/** SFTP status code for EOF (a READ at/past the end of the file). */
const SFTP_EOF = 1
/** SFTP status code for "no such file or directory" (ssh2 sets `error.code`). */
const SFTP_NO_SUCH_FILE = 2
/** Generic SFTP failure — what OpenSSH returns for most non-ENOENT errors. */
const SFTP_FAILURE = 4

const S_IFMT = 0o170000
const S_IFLNK = 0o120000
const S_IFDIR = 0o040000

/**
 * Assert an absolute POSIX remote path and return its normalized form.
 *
 * A literal `\` is an ordinary character in a POSIX filename and is KEPT (audit
 * C-8/S-22). Rewriting it to `/` made stat/read/write/rename address a
 * different path than `list()` returned (`/d/a\b.txt` became `/d/a/b.txt`), and
 * disagreed with `assertRemovablePath`/`assertAbsPath`, which already keep it.
 * Only empty, NUL-containing and relative input is refused; a Windows-shaped
 * path is therefore rejected as relative instead of being translated.
 */
export function remotePath(path: string): string {
  if (typeof path !== 'string' || path === '' || path.includes('\0')) throw new Error('path must be a non-empty string')
  const normalized = posix.normalize(path)
  if (!normalized.startsWith('/')) throw new Error('remote path must be absolute')
  return normalized
}

/**
 * Reject when `promise` has not settled within `ms`.
 *
 * The download's one-shot calls (`lstat`, `open`, `fstat`, an extra channel's
 * handle) have no progress signal, so this is the only thing between a stalled
 * server and a response — and two SFTP channels — pinned forever. The rejection
 * is a `DeadlineError`, not a plain error: a budget that ran out must not be
 * reported to the status chip as a dead link (see `pool.noteOpFailure`).
 */
function bounded<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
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

/**
 * `Content-Disposition` for one attachment (RFC 6266 + RFC 5987).
 *
 * Receivers prefer `filename*` when both forms are present (RFC 6266 §4.3),
 * which is why a non-ASCII remote name survives the round trip; the quoted
 * ASCII copy is the fallback for clients that do not understand the extended
 * form. Quotes and backslashes are stripped from that fallback so they cannot
 * break the header.
 */
export function attachmentHeader(fileName: string): string {
  // Stripping control bytes is the point.
  const fallback = fileName.replace(/[^\u0020-\u007e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

/**
 * Host wiring for {@link RemoteFiles} (audit S-13).
 *
 * The read budget is a getter, not a number: the Host reads its effective
 * `readTimeoutMs` per request so a `volatile()` config edit applies to the next
 * read without remounting the plugin.
 */
export interface RemoteFilesOptions {
  /**
   * Effective per-read budget in milliseconds. Absent (old call sites and
   * tests) keeps the pool's 60 s SFTP default instead of silently shortening it.
   */
  readTimeoutMs?: () => number
  /**
   * Effective absolute wall-clock backstop for one whole-file write.
   *
   * Absent keeps {@link DEFAULT_WRITE_TIMEOUT_MS} — the shared budget the
   * client waits past (client/api.ts), so a slow-but-healthy save is no longer
   * killed by the pool's generic 60 s SFTP default. A getter, like
   * `readTimeoutMs`, so tests (and any future Host wiring) can inject a short
   * budget without remounting.
   */
  writeTimeoutMs?: () => number
}

export class RemoteFiles {
  /**
   * `alias + level` pairs confirmed to exist on the remote (insertion order,
   * oldest evicted first). Only an optimisation: see ensureDir().
   */
  private readonly knownDirs = new Set<string>()
  /** Listings already reported as truncated; the log line stays one per path. */
  private readonly capWarned = new Set<string>()
  /**
   * Side files this process is still writing (`alias\0path`). A sweep skips them
   * regardless of age — they are not orphans.
   */
  private readonly activePartials = new Set<string>()
  /**
   * Side files this process CREATED and could not remove (`alias\0path`).
   *
   * This is the ONLY set a sweep may delete from. Deleting a name that merely
   * LOOKS like a side file is a guess, and guessing wrong destroys the user's
   * data (the audit's P2-N1: `foo.part-deadbeef` in a directory that once
   * recorded an orphan, older than the age bound, was irreversibly removed).
   * A leftover from a previous Host process is therefore never swept either:
   * junk that stays is recoverable, a deleted user file is not.
   */
  private readonly ownedPartials = new Set<string>()
  /** alias -> directories that may hold an owned side file (sweep on next write). */
  private readonly orphanDirs = new Map<string, Set<string>>()

  /**
   * @param pool - connection pool the file operations ride.
   * @param options - Host wiring; an old caller that passes nothing keeps the
   *   pool's own SFTP deadlines (see `withBrowseSftp`'s `timeoutMs` default).
   */
  constructor(private readonly pool: RemotePool, private readonly options: RemoteFilesOptions = {}) {}

  async list(alias: string, dir: string): Promise<RemoteFileEntry[]> {
    const path = remotePath(dir)
    return this.pool.withBrowseSftp(alias, async (sftp) => {
      let rows: ReaddirRow[]
      try {
        rows = await readdirAsync(sftp, path)
      } catch (error) {
        // Listing a FILE used to answer "No such file" for a file that plainly
        // exists, which sends the caller looking for the wrong problem.
        throw (await explainSftpFailure(sftp, path, 'directory', error)) ?? error
      }
      const entries = rows
        .map((row) => toEntry(path, row.filename, row.attrs))
        .sort(compareEntries)
      // The wire shape has no "truncated" flag (adding one would change the
      // protocol), so a capped listing is silent to the caller — which is why
      // the host log has to say it, once per directory rather than once per
      // listing (the explorer re-lists a directory on every write).
      if (entries.length > LIST_ENTRY_CAP) {
        const key = `${alias}\u0000${path}`
        if (!this.capWarned.has(key)) {
          this.remember(this.capWarned, key)
          console.warn(`[dsh-remote-vs] listing ${path} on ${alias} shows ${LIST_ENTRY_CAP} of ${entries.length} entries`)
        }
        return entries.slice(0, LIST_ENTRY_CAP)
      }
      return entries
    })
  }

  async stat(alias: string, file: string): Promise<RemoteFileEntry> {
    const path = remotePath(file)
    return this.pool.withBrowseSftp(alias, async (sftp) => {
      const attrs = await lstatAsync(sftp, path)
      return toEntry(posix.dirname(path), posix.basename(path), attrs)
    })
  }

  async read(alias: string, file: string): Promise<RemoteRead> {
    const path = remotePath(file)
    // The Host-side read budget (audit S-13): the configured `readTimeoutMs`,
    // read per call so a `volatile()` config edit applies live. A caller that
    // did not wire a budget keeps the old undefined → pool 60 s default.
    const readTimeoutMs = this.options.readTimeoutMs?.()
    return this.pool.withBrowseSftp(alias, async (sftp) => {
      /**
       * Resolve to the REAL file first, exactly the way `write` does.
       *
       * A bare `lstat` describes a SYMBOLIC LINK (its own mtime, and the link
       * target string's length as the size) while the bytes read through the path
       * come from the target — so the mtime/size pair the editor stores as its
       * save baseline described a different thing than the save would compare,
       * and the first save of every symlinked file conflicted with itself
       * forever (reloading re-read the link's mtime again). Resolving here makes
       * read and write agree on which version they are talking about; the link
       * itself is untouched, which is what "writes through symlinks" means.
       */
      const target = await resolveWriteTarget(sftp, path).catch(async (error: unknown) => {
        // The stat fails first for a path that is not there, so without this the
        // caller got a bare "No such file" naming no path, while `list` and
        // `write` already said which one.
        throw (await explainSftpFailure(sftp, path, 'file', error)) ?? error
      })
      // A dangling link resolves to a name with no version: nothing to read.
      if (target.size === undefined || target.mtime === undefined) {
        throw new Error(`no such file: ${path}`)
      }
      const size = target.size
      // A zero-byte file has no window to read, and asking SFTP for zero bytes
      // is NOT a no-op: ssh2's `read()` rejects `off >= buf.length` with a
      // SYNC throw ("offset is out of bounds"), which escapes the promise
      // callback, wedges the HTTP request (endless spinner) and leaves the
      // SFTP session open — repeating it exhausts the server's MaxSessions and
      // makes SSH look dead. Empty is answered from the stat alone.
      if (size <= 0) {
        return { size: 0, mtime: target.mtime, binary: false, text: '', truncated: false }
      }
      const window = Math.min(size, READ_CAP)
      const buffer = await readWindow(sftp, target.realPath, 0, window)
      // Short of the window only when the file shrank between stat and read
      // (readWindow loops over legal short READs and stops at a real EOF):
      // the bytes are a prefix of some older version, so they must read as
      // truncated — saving them back would silently drop the tail.
      const truncated = size > READ_CAP || buffer.length < window
      // Strict UTF-8, not just NUL: GBK and friends carry no NUL, and the old
      // lossy decode to U+FFFD would be written back over the real bytes on
      // the first save. Invalid UTF-8 takes the same binary (read-only,
      // base64) branch as a NUL-bearing file, so no caller can edit it.
      const binary = !isStrictUtf8Text(buffer, truncated)
      return {
        size,
        // From the SAME stat as `size`, so the two describe one version.
        mtime: target.mtime,
        binary,
        ...(binary ? { base64: buffer.toString('base64') } : { text: buffer.toString('utf8') }),
        truncated,
      }
    }, readTimeoutMs === undefined ? undefined : { timeoutMs: readTimeoutMs })
  }

  /**
   * Write one file whole (the remote editor's save / `remote_write`), atomically.
   *
   * Not `writeFile` on the target: that truncates it first, so an interrupted
   * save (a dropped link, a Host restart, a full disk mid-write) left the
   * previous content gone AND the new one half written. The bytes go to a SIDE
   * file next to the target (`.dsh-rvs.part-<8 hex>`, see `PART_MARKER`) and are
   * only moved into place once the body is complete.
   *
   * "Moved into place" must not delete the target first: the old unlink-then-
   * rename pair had a window where a failed rename left NEITHER the old file nor
   * the new one, and reported it as `no such file`. `replaceFile` therefore uses
   * OpenSSH's atomic `posix-rename` when the server advertises it, and otherwise
   * swaps the target aside with a rollback, so the previous bytes survive every
   * failure with the real error attached.
   *
   * Two things a fresh inode would otherwise lose:
   *  - a symbolic link target: the side file lives next to the link's REAL
   *    target and the link itself is left alone (the old in-place write punched
   *    through it; replacing it with a plain file silently changed what the path
   *    means);
   *  - the permission bits: they are copied back with `setstat` after the swap.
   *    Owner/group cannot be preserved without a privileged chown, so a save
   *    keeps the bytes and the mode but takes the SSH user's ownership.
   */
  async write(
    alias: string,
    file: string,
    content: string,
    encoding: 'utf8' | 'base64' = 'utf8',
    guard?: { expectMtime?: number | undefined; expectSize?: number | undefined },
  ): Promise<RemoteWriteResult> {
    const path = remotePath(file)
    const data = encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8')
    // The shared write budget (timeouts.ts): the pool's generic 60 s SFTP
    // default used to kill slow-but-healthy saves while the client waited
    // ~30 minutes for the same call. The client adds its allowances on top
    // of this same constant, so the server's timeout error always wins.
    const writeTimeoutMs = this.options.writeTimeoutMs?.() ?? DEFAULT_WRITE_TIMEOUT_MS
    // Defense in depth (D3-07): the lock below is checked under
    // expectMtime, so a size-only guard would silently become an
    // unguarded write. Refuse it loudly here too, before any dial, so
    // no caller path can recreate that hole.
    if (guard?.expectSize !== undefined && guard.expectMtime === undefined) {
      throw new Error('expectSize requires expectMtime: a size-only guard would be silently dropped')
    }
    return this.pool.withSftp(alias, async (sftp) => {
      /** Set once the target may be mid-swap: such failures are never reworded. */
      let replacing = false
      let partial: string | undefined
      /** The new version's mtime; null when it could not be read back. */
      let mtime: number | null = null
      /** The new version's size, from the same stat as `mtime` when possible. */
      let writtenSize = data.length
      try {
        // Resolve the link BEFORE naming the side file: the side file has to sit
        // in the same directory as the file it will be renamed onto.
        const target = await resolveWriteTarget(sftp, path)
        /**
         * The optimistic lock, checked against the SAME stat that resolved the
         * target — before a side file is even named, so a refused save touches
         * nothing at all.
         *
         * A missing target conflicts when the caller HAD a baseline: the file
         * these bytes were loaded from is gone (a terminal `rm`, an agent's
         * rename), and writing would silently resurrect it. Without a baseline
         * the caller is creating the file and has nothing to compare.
         */
        if (guard !== undefined && guard.expectMtime !== undefined) {
          const changed = target.mtime === undefined
            || target.mtime !== guard.expectMtime
            || (guard.expectSize !== undefined && target.size !== guard.expectSize)
          if (changed) throw new WriteConflictError(target.realPath, target.mtime ?? null, target.size ?? null)
        }
        const dir = posix.dirname(target.realPath)
        partial = partialPathOf(target.realPath)
        this.trackPartial(alias, partial)
        await this.withDirRetry(alias, dir, async () => {
          await this.ensureDir(sftp, alias, dir)
          // A zero-length SFTP WRITE packet is not universally accepted (SFTPv3
          // leaves it undefined); an empty file is created by opening for
          // truncation and closing again.
          if (data.length === 0) await touchFile(sftp, partial as string)
          else await writeFileAsync(sftp, partial as string, data)
        })
        replacing = true
        await replaceFile(sftp, partial, target.realPath)
        // The side file is now the target: it must never be swept by name again.
        this.forgetPartial(alias, partial)
        if (target.mode !== undefined) {
          // Best effort: the content is already in place, so a refused setstat
          // must not turn a successful save into a reported failure.
          await setstatAsync(sftp, target.realPath, { mode: target.mode }).catch(() => {
            console.warn(`[dsh-remote-vs] saved ${target.realPath} but could not restore its mode`)
          })
        }
        // Read the version back: the caller stores it as the NEXT save's
        // baseline. A failure here is not a save failure (the bytes landed), so
        // it downgrades to `null` — an unguarded next save — rather than
        // pretending a timestamp. `size` comes from the SAME stat as `mtime`:
        // reporting `data.length` next to a stat-derived mtime would let the two
        // halves of one baseline describe two different moments.
        const after = await lstatAsync(sftp, target.realPath).catch(() => undefined)
        if (after !== undefined) {
          mtime = after.mtime * 1000
          writtenSize = after.size
        }
        this.remember(this.knownDirs, dirKey(alias, posix.dirname(path)))
        await this.sweepOrphanDirs(sftp, alias, dir)
      } catch (error) {
        // The conflict must reach the route with its own fields: neither the
        // partial-sweep path nor `explainSftpFailure` may relabel it (the
        // target may legitimately be absent, which that helper words as
        // "no such file").
        if (error instanceof WriteConflictError) throw error
        if (partial !== undefined) await this.discardPartial(sftp, alias, partial)
        // A failure after the swap started carries the real reason (a rename
        // status, a permission error). `explainSftpFailure` would relabel it "no
        // such file" because the target can legitimately be absent mid-swap —
        // exactly the misleading message this path used to produce.
        if (replacing) throw error
        // Wrapped OUTSIDE the retry: withDirRetry keys off `error.code`, so
        // translating any earlier would break its re-create-the-directory path.
        throw (await explainSftpFailure(sftp, path, 'file', error)) ?? error
      } finally {
        if (partial !== undefined) this.activePartials.delete(dirKey(alias, partial))
      }
      return { size: writtenSize, mtime }
    }, { timeoutMs: writeTimeoutMs })
  }

  /**
   * Stream one upload into a remote file, atomically.
   *
   * Streaming, not `write()`: an upload is whatever the user dragged, so the
   * body must never be buffered whole in Host memory (the JSON `write` op caps
   * at 10 MiB of base64 for exactly that reason). Directories are created
   * first — a drop can name a path several levels below the target — and the
   * source is piped straight into the SFTP write stream.
   *
   * The bytes go to a SIDE file (`.dsh-rvs.part-<8 hex>` next to the target) and
   * are renamed into place only once the body ended cleanly. Writing the real path
   * directly left a half file behind whenever the upload was cancelled, which
   * then looked like a complete file in the explorer (2026-10-20 user report).
   * A cancelled upload removes its side file; when the CONNECTION is what failed
   * the unlink cannot run, so the directory is recorded and the next successful
   * write into it sweeps the orphan (see `sweepOrphanDirs`).
   *
   * @param alias - host alias.
   * @param file - absolute remote destination path.
   * @param source - request body stream (or any readable).
   * @param maxBytes - hard ceiling; exceeding it destroys the stream and fails.
   * @param overwrite - replace an existing target (the route already asked).
   * @returns the number of bytes written.
   */
  async upload(
    alias: string,
    file: string,
    source: NodeJS.ReadableStream,
    maxBytes = UPLOAD_MAX_BYTES,
    overwrite = true,
  ): Promise<{ size: number }> {
    const path = remotePath(file)
    const dir = posix.dirname(path)
    const partial = partialPathOf(path)
    // No wall-clock deadline: a large body on a slow upload link is healthy for
    // minutes; `streamIntoFile` bounds a dead transfer by progress instead
    // (the old 60 s wrapper turned a healthy 64 MiB upload into a timeout).
    return this.pool.withSftp(alias, async (sftp) => {
      try {
        await this.withDirRetry(alias, dir, async () => {
          await this.ensureDir(sftp, alias, dir)
        })
        this.trackPartial(alias, partial)
        const size = await streamIntoFile(sftp, partial, source, maxBytes)
        // Move into place the same way a save does: an overwrite must never
        // delete the target first. The old unlink→rename pair left the directory
        // empty when the rename failed, and the catch below then removed the new
        // bytes too — the upload reported a failure and the user's file was gone.
        // `replaceFile` swaps the names (posix-rename, or target-aside with a
        // rollback), so the previous bytes survive every failure with the real
        // error attached.
        if (overwrite) {
          // A write target must be a regular file (or absent). On servers without
          // `posix-rename@openssh.com` the fallback renames the target aside — and
          // SFTP v3 `rename` happily renames a DIRECTORY that way, so a file
          // dropped onto a same-named folder would move the folder to `*.bak-*`
          // (never swept) and report success. Fail before anything moves.
          const targetStat = await lstatAsync(sftp, path).catch((error: unknown) => {
            if ((error as { code?: number }).code === SFTP_NO_SUCH_FILE) return undefined
            throw error
          })
          // `Stats.isDirectory()` is the real ssh2 shape; accept the raw mode for
          // fake SFTPs (and any future backend) that only carry attributes.
          const targetIsDirectory = targetStat !== undefined && (
            typeof (targetStat as { isDirectory?: () => boolean }).isDirectory === 'function'
              ? (targetStat as { isDirectory: () => boolean }).isDirectory()
              : (targetStat.mode & 0o170000) === 0o040000
          )
          if (targetIsDirectory) throw new Error(`not a file: ${path} is a directory`)
          await replaceFile(sftp, partial, path)
        } else {
          // No consent to replace: SFTP v3 `rename` refuses to clobber, so a file
          // that appeared after the route's 409 check is kept.
          await renameAsync(sftp, partial, path)
        }
        this.forgetPartial(alias, partial)
        this.remember(this.knownDirs, dirKey(alias, dir))
        await this.sweepOrphanDirs(sftp, alias, dir)
        return { size }
      } catch (error) {
        // Never leave the side file (and when the connection is what failed,
        // record its directory so the next write there sweeps it).
        await this.discardPartial(sftp, alias, partial)
        throw (await explainSftpFailure(sftp, path, 'file', error)) ?? error
      } finally {
        this.activePartials.delete(dirKey(alias, partial))
      }
    }, { timeoutMs: 0 })
  }

  /**
   * Stream one remote file into an HTTP response (download to the local machine).
   *
   * Streaming, not `read()`: `read()` caps at 8 MiB because it answers a JSON
   * editor read, while a download is whatever the user pointed at — a log, a
   * binary, an artifact. The file is opened through one SFTP handle before the
   * headers are written: symlinks are followed (lstat's size is the link
   * target's string length, not the file's), directories are refused, and the
   * content length comes from the same handle the body is read through. The
   * session has no wall-clock deadline (see `DOWNLOAD_IDLE_MS`); the caller's
   * response close and stream errors are both handled, so a cancelled download
   * never leaves the SFTP session or its channel slot pinned.
   *
   * @param alias - host alias.
   * @param file - absolute remote source path.
   * @param res - HTTP response to write the file into.
   */
  async download(alias: string, file: string, res: ServerResponse): Promise<void> {
    const path = remotePath(file)
    // Streaming itself has no wall clock (progress-bounded, see DOWNLOAD_IDLE_MS);
    // the one-shot calls around it do, because they produce no progress to watch
    // and a server that never answers one would hold the transfer (and its two
    // channel slots) forever.
    await this.pool.withTransferSftp(alias, async (sftp, addChannel) => {
      const link = await bounded(
        lstatAsync(sftp, path).catch(async (error: unknown) => {
          throw (await explainSftpFailure(sftp, path, 'file', error)) ?? error
        }),
        DOWNLOAD_META_TIMEOUT_MS,
        `listing ${path} timed out after ${DOWNLOAD_META_TIMEOUT_MS / 1000}s`,
      )
      // Same pre-check as read(): asking SFTP to open a directory yields a bare
      // "Failure", while the stat that was needed anyway already says what the
      // path is.
      if (isDir(link.mode)) throw new Error(`not a file: ${path} is a directory`)
      // A symlink must be OPENED, not trusted: lstat reports the LINK's size
      // (the target string), while the body comes from the file the link names.
      // Framing one against the other breaks the response for every symlink,
      // and a link to a directory only fails once opened. One handle supplies
      // the real type and length, and the stream below is bounded by that
      // length so a file that grows mid-transfer cannot overrun the framing.
      const handle = await bounded(
        openAsync(sftp, path).catch(async (error: unknown) => {
          throw (await explainFollowFailure(sftp, path, error)) ?? error
        }),
        DOWNLOAD_META_TIMEOUT_MS,
        `opening ${path} timed out after ${DOWNLOAD_META_TIMEOUT_MS / 1000}s`,
      )
      // Each SFTP session has its own handle space, so every extra channel needs
      // its own handle on the same file; the first one is always open already.
      const channels: Array<{ sftp: SFTPWrapper; handle: Buffer }> = [{ sftp, handle }]
      try {
        const attrs = await bounded(
          fstatAsync(sftp, handle),
          DOWNLOAD_META_TIMEOUT_MS,
          `stat of ${path} timed out after ${DOWNLOAD_META_TIMEOUT_MS / 1000}s`,
        )
        if (isDir(attrs.mode)) throw new Error(`not a file: ${path} is a directory`)
        // The client can disappear while the stat is in flight; there is nobody
        // left to stream to, and writing headers to a closed response would turn
        // "user cancelled" into a spurious Host error.
        if (res.destroyed) return
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(attrs.size),
          'content-disposition': attachmentHeader(posix.basename(path)),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        if (attrs.size <= 0) {
          res.end()
          return
        }
        if (attrs.size >= MULTI_CHANNEL_MIN_BYTES) {
          // Best effort: a second channel (or a handle on it) that will not open
          // just leaves the transfer on the first one, which is what it would
          // have used anyway. Bounded, because this runs AFTER the headers are
          // sent: an answer that never comes would otherwise hang the response
          // and pin both channels forever (no progress signal exists yet).
          for (let extra = 1; extra < TRANSFER_SESSIONS; extra += 1) {
            const channel = await addChannel()
            if (channel === undefined) break
            try {
              const extraHandle = await bounded(
                openAsync(channel, path),
                EXTRA_CHANNEL_TIMEOUT_MS,
                `opening ${path} on the second channel timed out after ${EXTRA_CHANNEL_TIMEOUT_MS / 1000}s`,
              )
              channels.push({ sftp: channel, handle: extraHandle })
            } catch {
              break
            }
          }
        }
        // Parallel ordered reads; the writer here owns the response, never the
        // handles, so the finally below always closes each one exactly once.
        await pipeChannelsToResponse(channels, attrs.size, res)
      } finally {
        for (const channel of channels) await closeQuietly(channel.sftp, channel.handle)
      }
    })
  }

  /**
   * Copy one entry (file or directory tree) between TWO hosts.
   *
   * The bytes go remote→remote through this process: the source is read and the
   * destination written in bounded chunks (see `copyRemoteFile`), so the file
   * never has to fit in memory and the Host never writes it to its own disk.
   *
   * Both sides hold their own SFTP session for the whole copy. They are
   * acquired in a fixed order (source first, then destination) so two transfers
   * in opposite directions cannot deadlock on each other's channel budgets.
   *
   * @param sourceAlias - host the selected entries live on.
   * @param targetAlias - host that receives them.
   * @param sources - absolute source paths.
   * @param into - absolute destination directory on `targetAlias`.
   * @param opts - overwrite consent, progress sink, cancel poll.
   */
  async transferBetween(
    sourceAlias: string,
    targetAlias: string,
    sources: readonly { path: string; isDir: boolean }[],
    into: string,
    opts: {
      overwrite: boolean
      onProgress?: (progress: TransferProgress) => void
      cancelled?: () => boolean
    },
  ): Promise<TransferResult> {
    if (sourceAlias === targetAlias) {
      // Same host: that is a plain copy inside one tree, not a transfer. Doing it
      // over two sessions of the same connection would still work but report the
      // wrong thing ("sent to another host" when it went nowhere).
      throw new Error('source and target are the same host; use copy/paste instead')
    }
    const cancelled = opts.cancelled ?? (() => false)
    const base = planTransfer(sources, into).plan
    const rejected = planTransfer(sources, into).rejected
    const result: TransferResult = {
      files: 0,
      dirs: 0,
      bytes: 0,
      bytesPlanned: 0,
      filesPlanned: 0,
      failed: rejected.map(entry => `${entry.path}: ${entry.reason}`),
      skipped: 0,
      skippedPaths: [],
      dereferencedLinks: [],
    }
    if (base.targets.length === 0) return result

    await this.pool.withTransferSftp(sourceAlias, async (sourceSftp, addSourceChannel) => {
      await this.pool.withTransferSftp(targetAlias, async (targetSftp) => {
        // 1. Walk every selected entry into the flat work list FIRST. Doing this
        //    before any write means a selection that cannot be read is reported
        //    without having created half a tree on the destination.
        const dirs: string[] = []
        const items: TransferItem[] = []
        for (const [index, source] of sources.entries()) {
          if (cancelled()) throw new TransferCancelled()
          const targetPath = base.targets[index]
          if (targetPath === undefined) continue
          const walked = await walkTransferEntry(
            sourceSftp as unknown as Parameters<typeof walkTransferEntry>[0],
            source.path,
            targetPath,
            source.isDir,
            TRANSFER_MAX_ENTRIES,
            cancelled,
          )
          dirs.push(...walked.dirs)
          items.push(...walked.items)
        }
        // The walk is the only place the batch's SIZE is known: a progress bar
        // that cannot say "of what total" is a spinner with extra steps.
        result.filesPlanned = items.length
        result.bytesPlanned = items.reduce((sum, item) => sum + item.size, 0)
        opts.onProgress?.({
          files: 0,
          filesPlanned: result.filesPlanned,
          dirs: 0,
          bytes: 0,
          bytesPlanned: result.bytesPlanned,
          current: '',
        })
        // 2. Create the destination tree, parents first.
        for (const dir of orderTransferDirs(base.into, dirs)) {
          if (cancelled()) throw new TransferCancelled()
          try {
            await mkdirAsync(targetSftp, dir.path)
          } catch (error) {
            // `mkdir` on an EXISTING directory is the normal case for a re-send;
            // only a failure that is not "already there" is worth reporting.
            const code = (error as { code?: number }).code
            if (code !== SFTP_FAILURE) throw error
            const exists = await lstatAsync(targetSftp, dir.path).then(
              attrs => isDir(attrs.mode),
              () => false,
            )
            if (!exists) throw error
          }
          this.remember(this.knownDirs, dirKey(targetAlias, dir.path))
          result.dirs += 1
        }
        // 3. Copy the files, one at a time across the batch (each one pipelined).
        //
        // S-11: at most ONE optional second source channel for the whole batch.
        // Opening one per >= 4 MiB file filled all six sftpSlots and held them
        // until the batch settled: later big files silently lost the parallel
        // path, and the same host's browse/read traffic waited 30 s and failed
        // with "host is busy". The first big file opens it; every later big
        // file reuses it, and a refused open is remembered (undefined) instead
        // of retried for every remaining file. The pool still closes the session
        // and returns its slot when the batch settles. A session that dies
        // mid-batch is invalidated and the affected file retried once over the
        // primary channel (SHOULD-1), so one dead channel cannot fail the rest.
        let cachedExtraSource: SFTPWrapper | undefined
        let extraSourceRequested = false
        const sharedExtraSource = async (): Promise<SFTPWrapper | undefined> => {
          if (extraSourceRequested) return cachedExtraSource
          extraSourceRequested = true
          cachedExtraSource = await addSourceChannel().catch(() => undefined)
          return cachedExtraSource
        }
        for (const item of items) {
          if (cancelled()) throw new TransferCancelled()
          result.current = item.to
          try {
            if (!opts.overwrite) {
              // No consent to replace: a name that already exists is reported,
              // never silently clobbered. The caller asked once, up front.
              const taken = await lstatAsync(targetSftp, item.to).then(
                () => true,
                () => false,
              )
              if (taken) {
                result.skipped += 1
                // NOT pushed onto `failed`: a name that is already there is the
                // question the caller asks about, not a failure of this run. A
                // skip recorded as a failure would make every "already exists"
                // batch report a toast full of errors AND leave `ok` false, so
                // the client could not tell "nothing was wrong, you declined the
                // overwrite" from "four hundred files blew up".
                result.skippedPaths.push(item.to)
                continue
              }
            }
            const partial = partialPathOf(item.to)
            this.trackPartial(targetAlias, partial)
            try {
              const reportProgress = (bytes: number): void => {
                opts.onProgress?.({
                  files: result.files,
                  filesPlanned: result.filesPlanned,
                  dirs: result.dirs,
                  bytes: result.bytes + bytes,
                  bytesPlanned: result.bytesPlanned,
                  current: item.to,
                })
              }
              let copied = 0
              // A large file rides TWO source sessions over disjoint ranges
              // (the download path's trick): one SFTP session's channel window
              // (2 MiB) caps a single stream's read rate at window/RTT however
              // pipelined the writes are, so the second channel is what lifts
              // the ceiling. Best-effort: no second channel, no parallel copy.
              const extraSource = item.size >= MULTI_CHANNEL_MIN_BYTES
                ? await sharedExtraSource()
                : undefined
              if (extraSource !== undefined) {
                // Pre-create the side file so both ranges can open it 'r+':
                // neither range may truncate under the other.
                const side = await openAsync(targetSftp, partial, 'w')
                await closeAsync(targetSftp, side)
                const half = Math.floor(item.size / 2)
                let firstBytes = 0
                let secondBytes = 0
                const settled = await Promise.allSettled([
                  copyRemoteRange(
                    sourceSftp as unknown as Parameters<typeof copyRemoteRange>[0],
                    item.from,
                    targetSftp as unknown as Parameters<typeof copyRemoteRange>[2],
                    partial,
                    0,
                    half,
                    (bytes) => { firstBytes = bytes; reportProgress(firstBytes + secondBytes) },
                    cancelled,
                    'r+',
                  ),
                  copyRemoteRange(
                    extraSource as unknown as Parameters<typeof copyRemoteRange>[0],
                    item.from,
                    targetSftp as unknown as Parameters<typeof copyRemoteRange>[2],
                    partial,
                    half,
                    item.size - half,
                    (bytes) => { secondBytes = bytes; reportProgress(firstBytes + secondBytes) },
                    cancelled,
                    'r+',
                  ),
                ])
                const failed = settled.find(settledResult => settledResult.status === 'rejected')
                if (failed !== undefined && failed.status === 'rejected') {
                  // A cancel ends the batch; retrying would ignore the user.
                  if (failed.reason instanceof TransferCancelled) throw failed.reason
                  /**
                   * SHOULD-1: the extra session is the only state shared by the
                   * whole batch, so a session that dies mid-file would fail every
                   * remaining >= 4 MiB file (the per-file implementation this
                   * replaced only lost the current one). Drop the cached session
                   * — the rest of the batch then degrades to one channel — and
                   * retry THIS file once over the primary session.
                   *
                   * `copyRemoteFile` opens the side file with 'w', so the retry
                   * truncates whatever half the failed ranges left behind: no
                   * bytes are duplicated. A real content/target error fails the
                   * retry too and is reported once, not retried in a loop.
                   */
                  cachedExtraSource = undefined
                  copied = await copyRemoteFile(
                    sourceSftp as unknown as Parameters<typeof copyRemoteFile>[0],
                    item.from,
                    targetSftp as unknown as Parameters<typeof copyRemoteFile>[2],
                    partial,
                    item.size,
                    reportProgress,
                    cancelled,
                  )
                } else {
                  copied = firstBytes + secondBytes
                }
              } else {
                copied = await copyRemoteFile(
                  sourceSftp as unknown as Parameters<typeof copyRemoteFile>[0],
                  item.from,
                  targetSftp as unknown as Parameters<typeof copyRemoteFile>[2],
                  partial,
                  item.size,
                  reportProgress,
                  cancelled,
                )
              }
              // Move into place only once the whole file arrived: a half copy
              // must never be visible at the real name.
              await replaceFile(targetSftp, partial, item.to)
              this.forgetPartial(targetAlias, partial)
              result.bytes += copied
              result.files += 1
              if (item.kind === 'symlink') {
                result.dereferencedLinks.push(`${item.from} -> ${item.linkTarget ?? '(unknown target)'}`)
              }
            } catch (error) {
              await this.discardPartial(targetSftp, targetAlias, partial).catch(() => undefined)
              throw error
            } finally {
              this.activePartials.delete(dirKey(targetAlias, partial))
            }
          } catch (error) {
            if (error instanceof TransferCancelled) throw error
            result.failed.push(`${item.to}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      })
    }).catch((error: unknown) => {
      // A cancel is not a failure of the batch: the caller reports what landed.
      if (error instanceof TransferCancelled) return
      throw error
    })
    if (result.dereferencedLinks.length > 0) {
      const shown = result.dereferencedLinks.slice(0, 20).join(', ')
      const more = result.dereferencedLinks.length > 20 ? `, … (+${result.dereferencedLinks.length - 20} more)` : ''
      console.warn(`[dsh-remote-vs] transfer dereferenced ${result.dereferencedLinks.length} symlink(s) to file content: ${shown}${more}`)
    }
    return result
  }

  async mkdir(alias: string, dir: string): Promise<void> {
    const path = remotePath(dir)
    await this.pool.withSftp(alias, async (sftp) => {
      // Parents may be answered from the memo, but the directory the caller
      // asked for is always really created: "created it" is a promise a stale
      // memo could silently break (the level can be removed outside this
      // plugin), while a redundant mkdir only costs the EEXIST tolerance this
      // walk already had.
      await this.ensureDir(sftp, alias, posix.dirname(path))
      await this.mkdirLevel(sftp, path)
      this.remember(this.knownDirs, dirKey(alias, path))
    })
  }

  async remove(alias: string, target: string, recursive: boolean): Promise<void> {
    const path = remotePath(target)
    if (path === '/') throw new Error('refusing to remove /')
    await this.pool.withSftp(alias, async (sftp) => {
      const attrs = await lstatAsync(sftp, path)
      if (isSymlink(attrs.mode) || !isDir(attrs.mode)) {
        await unlinkAsync(sftp, path)
        return
      }
      if (!recursive) {
        await rmdirAsync(sftp, path)
        return
      }
      await removeTree(sftp, path)
    })
    // Whatever was remembered about this tree is now wrong, and the next mkdir
    // of the same path must not be answered from that memory.
    this.forgetDirs(alias, path)
  }

  async rename(alias: string, oldPath: string, newPath: string): Promise<void> {
    const from = remotePath(oldPath)
    const to = remotePath(newPath)
    const dir = posix.dirname(to)
    await this.pool.withSftp(alias, async (sftp) => {
      await this.withDirRetry(alias, dir, async () => {
        await this.ensureDir(sftp, alias, dir)
        await renameAsync(sftp, from, to)
      })
      // `from` may have been a directory the memo still believes in.
      this.forgetDirs(alias, from)
    })
  }

  // ------------------------------------------------------------- internals

  /**
   * Create every missing level of `dir`.
   *
   * Each level is remembered once it is confirmed (or created): without that, a
   * save walks the whole path with `mkdir` again — typically 4-6 round trips
   * whose answers can only be EEXIST — on every single write. The memo is safe
   * because every caller that could be broken by a stale entry either creates
   * its target for real (mkdir) or retries once after forgetting the prefix
   * (withDirRetry); the operations that make entries stale (remove, rename)
   * forget them outright.
   */
  private async ensureDir(sftp: SFTPWrapper, alias: string, dir: string): Promise<void> {
    if (dir === '/' || dir === '.') return
    const parts = dir.split('/').filter(part => part !== '')
    let current = ''
    for (const part of parts) {
      current += '/' + part
      const key = dirKey(alias, current)
      if (this.knownDirs.has(key)) continue
      await this.mkdirLevel(sftp, current)
      this.remember(this.knownDirs, key)
    }
  }

  /** Create one level, tolerating "already exists" (and verifying the rest). */
  private async mkdirLevel(sftp: SFTPWrapper, path: string): Promise<void> {
    try {
      await mkdirAsync(sftp, path)
    } catch (error) {
      const code = (error as { code?: number }).code
      // OpenSSH's sftp-server answers EEXIST, EACCES, EROFS and ENOSPC with the
      // same opaque `SSH_FX_FAILURE(4)`, so 4 cannot mean "already there" on its
      // own: swallowing it hid a permission or disk-space refusal until it
      // surfaced later as a misleading "no such file" (S3). Verify the path
      // instead — an existing level is the case this walk must tolerate, any
      // other failure rethrows the original status.
      if (code !== SFTP_FAILURE && code !== undefined) throw error
      let attrs: Stats
      try {
        attrs = await lstatAsync(sftp, path)
      } catch {
        throw error
      }
      // "Something is there" is not "the directory is there": lstat also
      // succeeds for a same-name FILE, and tolerating that reported a mkdir
      // success for a directory that was never created (the explorer even
      // toasted "created"). Only a real directory counts — a symlink counts
      // only when its target is one (`stat` follows it), so a symlinked path
      // prefix keeps working.
      if (isDir(attrs.mode)) return
      if (isSymlink(attrs.mode)) {
        const followed = await statAsync(sftp, path).catch(() => undefined)
        if (followed !== undefined && isDir(followed.mode)) return
      }
      throw new Error(`not a directory: ${path}`)
    }
  }

  /**
   * Run one directory-creating operation, and if it fails because a level the
   * memo vouched for is gone (the user deleted the tree, a cleanup removed the
   * deploy root), forget that path and run it once more so the walk recreates
   * what is missing. Only "no such file" is retried: any other failure is the
   * caller's to see, and a retried operation is safe because it never got past
   * the directory walk.
   */
  private async withDirRetry<T>(alias: string, dir: string, op: () => Promise<T>): Promise<T> {
    try {
      return await op()
    } catch (error) {
      if ((error as { code?: number }).code !== SFTP_NO_SUCH_FILE) throw error
      this.forgetDirs(alias, dir)
      return await op()
    }
  }

  /**
   * Remove a side file, remembering its directory when that is impossible.
   *
   * The only failure that leaves a side file behind is the failure it was
   * cleaning up after: with the connection dead, `unlink` cannot run either.
   * Recording the directory lets the NEXT successful write into it sweep the
   * orphan — otherwise it stays in the remote directory forever, looking like a
   * file the user created.
   */
  private async discardPartial(sftp: SFTPWrapper, alias: string, partial: string): Promise<void> {
    try {
      await unlinkAsync(sftp, partial)
      this.forgetPartial(alias, partial)
    } catch {
      // Still ours, still unremovable: keep the exact name on the owned list so
      // the next sweep in this directory may retry it — and only it.
      this.rememberOwned(dirKey(alias, partial))
      this.markOrphanDir(alias, posix.dirname(partial))
    }
  }

  /** Register one side file as ours: in flight now, and sweepable after it fails. */
  private trackPartial(alias: string, partial: string): void {
    this.activePartials.add(dirKey(alias, partial))
    this.rememberOwned(dirKey(alias, partial))
  }

  /** Add one owned side-file key, evicting the oldest when the set is full. */
  private rememberOwned(key: string): void {
    if (!this.ownedPartials.has(key) && this.ownedPartials.size >= MEMO_CAP) {
      const oldest = this.ownedPartials.values().next().value
      if (oldest !== undefined) this.ownedPartials.delete(oldest)
    }
    this.ownedPartials.add(key)
  }

  /** The side file reached its target (or was removed): no longer ours to sweep. */
  private forgetPartial(alias: string, partial: string): void {
    this.ownedPartials.delete(dirKey(alias, partial))
  }

  private markOrphanDir(alias: string, dir: string): void {
    const dirs = this.orphanDirs.get(alias) ?? new Set<string>()
    if (dirs.size >= MEMO_CAP) return
    dirs.add(dir)
    this.orphanDirs.set(alias, dirs)
  }

  /**
   * Remove the side files THIS process left behind in `dir`.
   *
   * Runs after a SUCCESSFUL write/upload into a directory that recorded an
   * orphan, so the healthy path pays nothing. Two independent locks keep it off
   * anything the user owns:
   *
   *  1. the name must match the plugin's reserved shape (`.dsh-rvs.part-<8 hex>`);
   *  2. the exact path must be in `ownedPartials` — a set only `trackPartial`
   *     writes, i.e. a file this process itself created.
   *
   * The shape alone would still be a guess (the audit's P2-N1: a user file
   * `foo.part-deadbeef` was deleted after the age bound), so the ownership check
   * is the load-bearing one. A leftover from a PREVIOUS Host process carries the
   * shape but is not owned, and is therefore never deleted either — including a
   * side file left by a pre-marker release (`.part-<8 hex>`, which does not even
   * match the current shape). Junk that stays is recoverable; a deleted user
   * file is not.
   *
   * A sweep failure is never the caller's problem: the record simply survives
   * for the next write.
   */
  private async sweepOrphanDirs(sftp: SFTPWrapper, alias: string, dir: string): Promise<void> {
    const dirs = this.orphanDirs.get(alias)
    if (dirs === undefined || !dirs.has(dir)) return
    let rows: ReaddirRow[]
    try {
      rows = await readdirAsync(sftp, dir)
    } catch {
      return
    }
    let swept = 0
    let failed = false
    for (const row of rows) {
      if (!PART_NAME_RE.test(row.filename)) continue
      const path = posix.join(dir, row.filename)
      const key = dirKey(alias, path)
      // The ONLY names a sweep may delete are ones this process created.
      if (!this.ownedPartials.has(key)) continue
      if (this.activePartials.has(key)) continue
      if (swept >= PART_SWEEP_MAX_PER_DIR) {
        failed = true
        break
      }
      try {
        await unlinkAsync(sftp, path)
        this.ownedPartials.delete(key)
        swept += 1
      } catch {
        failed = true
      }
    }
    if (!failed) dirs.delete(dir)
    if (dirs.size === 0) this.orphanDirs.delete(alias)
  }

  /** Add one key to a bounded set, evicting the oldest entry when full. */
  private remember(memo: Set<string>, key: string): void {
    if (memo.size >= MEMO_CAP) {
      const oldest = memo.values().next().value
      if (oldest !== undefined) memo.delete(oldest)
    }
    memo.add(key)
  }

  /** Forget `dir`, its parents and everything remembered under it. */
  private forgetDirs(alias: string, dir: string): void {
    const parts = dir.split('/').filter(part => part !== '')
    let current = ''
    for (const part of parts) {
      current += '/' + part
      this.knownDirs.delete(dirKey(alias, current))
    }
    const prefix = `${dirKey(alias, dir)}/`
    for (const key of [...this.knownDirs]) {
      if (key.startsWith(prefix)) this.knownDirs.delete(key)
    }
  }
}

// ------------------------------------------------------------- helpers

/** One memo key: an alias and an absolute remote path, in one string. */
function dirKey(alias: string, path: string): string {
  return `${alias}\u0000${path}`
}

/**
 * Name of the side file a save/upload of `path` writes through.
 *
 * The reserved segment is what makes the name recognisably the plugin's (see
 * `PART_MARKER`); the 4 random bytes keep two concurrent operations on one
 * target apart.
 */
function partialPathOf(path: string): string {
  return `${path}${PART_MARKER}${randomBytes(4).toString('hex')}`
}

function isSymlink(mode: number): boolean {
  return (mode & S_IFMT) === S_IFLNK
}

function isDir(mode: number): boolean {
  return (mode & S_IFMT) === S_IFDIR
}

/**
 * Whether these bytes may be handed to the editor as editable text: strict
 * UTF-8 and no NUL (a NUL is valid UTF-8, but it has never meant "text"
 * here). The fatal decoder rejects GBK, stray continuation bytes and
 * overlong forms that `Buffer.toString('utf8')` would silently replace
 * with U+FFFD — the replacement char a later save then burned into the
 * file. `ignoreBOM: true` keeps the decoder from consuming a leading BOM;
 * the text itself still comes from `Buffer.toString`, BOM preserved.
 *
 * `truncatedWindow` is the one allowance: a read cut at READ_CAP can end
 * inside a multi-byte character, so the decode runs in streaming mode,
 * which holds an incomplete TAIL instead of throwing on it. Invalid bytes
 * before that tail still throw, and a whole (untruncated) file ending in
 * an incomplete sequence is invalid and stays binary.
 */
function isStrictUtf8Text(buffer: Buffer, truncatedWindow: boolean): boolean {
  if (buffer.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(buffer, truncatedWindow ? { stream: true } : undefined)
    return true
  } catch {
    return false
  }
}

function toEntry(dir: string, name: string, attrs: Stats): RemoteFileEntry {
  return {
    name,
    path: posix.join(dir, name),
    isDir: isDir(attrs.mode),
    size: attrs.size,
    mtime: attrs.mtime * 1000,
    mode: attrs.mode,
    isSymlink: isSymlink(attrs.mode),
  }
}

/** What is actually at a path — the question a raw SFTP status never answers. */
type PathKind =
  | { kind: 'missing' }
  | { kind: 'symlink' }
  | { kind: 'dir' }
  | { kind: 'file'; size: number }

async function pathKind(sftp: SFTPWrapper, path: string): Promise<PathKind> {
  try {
    const attrs = await lstatAsync(sftp, path)
    if (isSymlink(attrs.mode)) return { kind: 'symlink' }
    if (isDir(attrs.mode)) return { kind: 'dir' }
    return { kind: 'file', size: attrs.size }
  } catch {
    return { kind: 'missing' }
  }
}

function describeKind(kind: PathKind): string {
  switch (kind.kind) {
    case 'missing': return 'not present'
    case 'symlink': return 'a symbolic link'
    case 'dir': return 'a directory'
    default: return `a regular file (${kind.size} bytes)`
  }
}

/**
 * Replace an opaque SFTP status with the fact the caller actually needs.
 *
 * ssh2 forwards the server's own status text, and OpenSSH returns just two of
 * them for a wide range of problems: `No such file` (2) and `Failure` (4).
 * Both leaked straight to the caller, with results that were not merely vague
 * but wrong: listing a *file* reported "No such file" for a file that plainly
 * exists, and reading a *directory* reported only "Failure". An agent given
 * either message cannot tell a wrong path from a wrong KIND of path, so it
 * guesses — which is worse than a longer message.
 *
 * Only those two statuses are explained, and only when the path really is
 * missing or really is the wrong kind. Any other failure (permissions, a full
 * disk, a transport error) keeps its original error, because that message is
 * already the most accurate thing available and guessing over it would make
 * things worse.
 *
 * Called on the failure path only, so a working operation pays nothing.
 */
async function explainSftpFailure(
  sftp: SFTPWrapper,
  path: string,
  wanted: 'directory' | 'file',
  cause: unknown,
): Promise<Error | undefined> {
  const code = (cause as { code?: number } | undefined)?.code
  if (code !== SFTP_NO_SUCH_FILE && code !== SFTP_FAILURE) return undefined
  const kind = await pathKind(sftp, path)
  if (kind.kind === 'missing') {
    // A status 4 with nothing at the path usually is not "it never existed":
    // OpenSSH reports EACCES/EROFS/ENOSPC with that same code, and the path may
    // be unreadable rather than absent. Name the alternative instead of guessing
    // one cause — EACCES in particular keeps its own status (3), so hard-coding
    // "permission denied" here would be wrong for this code path.
    const hint = code === SFTP_FAILURE
      ? ' (the server reported only status 4: this can also be a permission or disk-space problem)'
      : ''
    return new Error(wanted === 'directory' ? `no such directory: ${path}${hint}` : `no such file: ${path}${hint}`)
  }
  if (wanted === 'directory' && kind.kind !== 'dir') {
    return new Error(`not a directory: ${path} is ${describeKind(kind)}`)
  }
  if (wanted === 'file' && kind.kind === 'dir') {
    return new Error(`not a file: ${path} is a directory`)
  }
  return undefined
}

/** Directories first, case-insensitive name order (VSCode explorer order). */
function compareEntries(a: RemoteFileEntry, b: RemoteFileEntry): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
  const la = a.name.toLowerCase()
  const lb = b.name.toLowerCase()
  if (la !== lb) return la < lb ? -1 : 1
  if (a.name === b.name) return 0
  return a.name < b.name ? -1 : 1
}

interface ReaddirRow {
  filename: string
  attrs: Stats
}

function readdirAsync(sftp: SFTPWrapper, path: string): Promise<ReaddirRow[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(path, (error, list) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve((list as ReaddirRow[]).filter(row => row.filename !== '.' && row.filename !== '..'))
    })
  })
}

function lstatAsync(sftp: SFTPWrapper, path: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.lstat(path, (error, attrs) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve(attrs)
    })
  })
}

function statAsync(sftp: SFTPWrapper, path: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.stat(path, (error, attrs) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve(attrs)
    })
  })
}

function openAsync(sftp: SFTPWrapper, path: string, flags: OpenMode = 'r'): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    sftp.open(path, flags, (error, handle) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve(handle)
    })
  })
}

/** Read exactly `buffer.length` bytes at `position` (SFTP may answer short reads). */
async function readHandleFully(sftp: SFTPWrapper, handle: Buffer, buffer: Buffer, position: number): Promise<void> {
  let filled = 0
  while (filled < buffer.length) {
    const read = await new Promise<number>((resolve, reject) => {
      sftp.read(handle, buffer.subarray(filled), 0, buffer.length - filled, position + filled, (error, bytesRead) => {
        if (error !== undefined && error !== null) reject(error)
        else resolve(bytesRead)
      })
    })
    if (read <= 0) throw new Error(`short read at ${position + filled}`)
    filled += read
  }
}

/**
 * Copy an open remote file into an HTTP response with a bounded parallel read
 * window spread over one or more SFTP channels.
 *
 * `res` must already carry its headers (including content-length). Workers pread
 * 256 KiB chunks out of order into a bounded map, and one ordered writer copies
 * them to the socket, so the response bytes stay ordered while up to
 * `TRANSFER_CONCURRENCY` READs stay in flight. The chunk index picks the channel
 * (`index % channels.length`) so the in-flight bytes are spread across the SSH
 * channel windows instead of queueing behind one 2 MiB window. A closed response
 * (user cancel) resolves quietly — the route treats that as a cancellation, not
 * an error — and a no-progress watchdog fails a silently dead transfer. Every
 * suspension point (slot, chunk, and the writer's `drain` wait) is released by
 * that close as well, so the caller's `finally` — handles, sessions, slots —
 * always runs.
 */
async function pipeChannelsToResponse(
  channels: Array<{ sftp: SFTPWrapper; handle: Buffer }>,
  size: number,
  res: ServerResponse,
): Promise<void> {
  const chunkBytes = TRANSFER_CHUNK_BYTES
  const totalChunks = Math.ceil(size / chunkBytes)
  const windowChunks = Math.min(TRANSFER_CONCURRENCY, totalChunks)
  const ready = new Map<number, Buffer>()
  const chunkWaiters = new Map<number, () => void>()
  const slotWaiters: Array<() => void> = []
  const drainWaiters: Array<() => void> = []
  let slots = windowChunks
  let nextRead = 0
  let cancelled = false
  let failure: Error | undefined
  let lastActivity = Date.now()

  const wakeSlots = (): void => {
    for (const wake of slotWaiters.splice(0)) wake()
  }
  const wakeChunks = (): void => {
    for (const wake of chunkWaiters.values()) wake()
    chunkWaiters.clear()
  }
  /**
   * Wake the ordered writer when the response ends underneath it.
   *
   * A destroyed response never emits `drain` again, so a `waitDrain()` that only
   * listens for `drain` would park the writer forever — and with it the
   * `finally` that closes the handles, the sessions and the pool's channel slots
   * (a cancelled download used to leak both channels until the Host restarted).
   * `close` and a transfer-level failure therefore have to release the same wait.
   */
  const wakeDrain = (): void => {
    for (const wake of drainWaiters.splice(0)) wake()
  }
  const signalChunk = (index: number): void => {
    const wake = chunkWaiters.get(index)
    if (wake !== undefined) {
      chunkWaiters.delete(index)
      wake()
    }
  }
  const fail = (error: unknown): void => {
    if (failure !== undefined) return
    failure = error instanceof Error ? error : new Error(String(error))
    wakeSlots()
    wakeChunks()
    wakeDrain()
  }
  const acquire = async (): Promise<void> => {
    while (slots <= 0) await new Promise<void>(resolve => slotWaiters.push(resolve))
    slots -= 1
  }
  const release = (): void => {
    slots += 1
    const wake = slotWaiters.shift()
    if (wake !== undefined) wake()
  }
  /**
   * Channels whose READ failed. Their chunks are re-read on the first channel:
   * the extra channel is an optimisation, so losing it must degrade the transfer
   * to the single-channel shape it would have used anyway instead of failing a
   * download the first channel can still finish. (A channel that STALLS rather
   * than errors is not recoverable here: no bytes means the ordered writer has
   * nothing to reorder, and the no-progress watchdog ends the transfer.)
   */
  const failedChannels = new Set<number>()
  const primary = channels[0] as { sftp: SFTPWrapper; handle: Buffer }
  const channelFor = (index: number): { sftp: SFTPWrapper; handle: Buffer; slot: number } => {
    const slot = channels.length > 1 ? index % channels.length : 0
    if (slot === 0 || failedChannels.has(slot)) return { ...primary, slot }
    return { ...(channels[slot] as { sftp: SFTPWrapper; handle: Buffer }), slot }
  }
  const worker = async (): Promise<void> => {
    for (;;) {
      if (cancelled || failure !== undefined) return
      await acquire()
      if (cancelled || failure !== undefined) {
        release()
        return
      }
      const index = nextRead++
      if (index >= totalChunks) {
        release()
        return
      }
      const start = index * chunkBytes
      const length = Math.min(chunkBytes, size - start)
      const buffer = Buffer.allocUnsafe(length)
      try {
        const channel = channelFor(index)
        try {
          await readHandleFully(channel.sftp, channel.handle, buffer, start)
        } catch (error) {
          // A broken optional channel must not fail the whole file: retire it and
          // read this chunk again through the primary one.
          if (channel.slot === 0 || cancelled || failure !== undefined) throw error
          failedChannels.add(channel.slot)
          await readHandleFully(primary.sftp, primary.handle, buffer, start)
        }
      } catch (error) {
        release()
        fail(error)
        return
      }
      lastActivity = Date.now()
      ready.set(index, buffer)
      signalChunk(index)
    }
  }
  const waitChunk = (index: number): Promise<void> =>
    new Promise<void>((resolve) => {
      if (ready.has(index) || failure !== undefined) resolve()
      else chunkWaiters.set(index, resolve)
    })
  const waitDrain = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (cancelled || failure !== undefined || res.destroyed) {
        resolve()
        return
      }
      const done = (): void => {
        const at = drainWaiters.indexOf(done)
        if (at >= 0) drainWaiters.splice(at, 1)
        res.removeListener('drain', done)
        res.removeListener('close', done)
        resolve()
      }
      // `drain` is the normal release; `close` is what a cancelled download
      // looks like, because a destroyed response never drains.
      drainWaiters.push(done)
      res.once('drain', done)
      res.once('close', done)
    })
  const onResponseClose = (): void => {
    if (res.writableEnded) return
    cancelled = true
    wakeSlots()
    wakeChunks()
    wakeDrain()
  }
  res.on('close', onResponseClose)
  const idle = setInterval(() => {
    if (cancelled || failure !== undefined) return
    if (Date.now() - lastActivity < DOWNLOAD_IDLE_MS) return
    // Buffered output waiting on a slow socket is not a dead transfer.
    if (res.writableLength > 0) {
      lastActivity = Date.now()
      return
    }
    fail(new Error(`download stalled: no bytes for ${DOWNLOAD_IDLE_MS / 1000}s`))
  }, Math.min(5_000, DOWNLOAD_IDLE_MS))
  idle.unref?.()

  const workers = Array.from({ length: windowChunks }, () => worker())
  try {
    for (let index = 0; index < totalChunks; index += 1) {
      if (cancelled) break
      if (failure !== undefined) break
      if (!ready.has(index)) await waitChunk(index)
      if (cancelled) break
      if (failure !== undefined) break
      const buffer = ready.get(index)
      if (buffer === undefined) continue
      ready.delete(index)
      if (!res.write(buffer)) await waitDrain()
      release()
      lastActivity = Date.now()
    }
  } finally {
    clearInterval(idle)
    res.removeListener('close', onResponseClose)
    const drained = Promise.all(workers.map(workerPromise => workerPromise.catch(() => undefined)))
    if (failure !== undefined || cancelled) {
      // An in-flight READ cannot be aborted at the SFTP layer: do not block the
      // request on it. The caller's `withSftp` finally closes the session, which
      // settles those reads; the workers then find `cancelled` and exit.
      cancelled = true
      wakeSlots()
      wakeChunks()
      wakeDrain()
      await Promise.race([drained, new Promise<void>((resolve) => setTimeout(resolve, 250))])
    } else {
      await drained
    }
  }
  if (failure !== undefined) {
    res.destroy(failure)
    throw failure
  }
  if (!cancelled) res.end()
}

function fstatAsync(sftp: SFTPWrapper, handle: Buffer): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.fstat(handle, (error, attrs) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve(attrs)
    })
  })
}

function closeAsync(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  return new Promise((resolve) => {
    try {
      sftp.close(handle, () => resolve())
    } catch {
      resolve()
    }
  })
}

/**
 * Close one handle, but never wait forever for a channel that is already gone.
 *
 * A close on a dead channel never calls back (see HANDLE_CLOSE_TIMEOUT_MS); the
 * session teardown that follows settles it, so abandoning the wait is safe and
 * keeps a delivered download (or a finished upload) from pinning its channels.
 */
function closeQuietly(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  const abandoned = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, HANDLE_CLOSE_TIMEOUT_MS)
    timer.unref?.()
  })
  return Promise.race([closeAsync(sftp, handle), abandoned])
}

/**
 * Explain an `open` failure after lstat already saw a symlink: lstat reports
 * the LINK's type, so "the thing at the end of the link is a directory" only
 * shows up after the follow. `stat` follows the link and answers the question
 * a raw SFTP status never does.
 */
async function explainFollowFailure(sftp: SFTPWrapper, path: string, cause: unknown): Promise<Error | undefined> {
  const code = (cause as { code?: number } | undefined)?.code
  if (code !== SFTP_NO_SUCH_FILE && code !== SFTP_FAILURE) return undefined
  let attrs: Stats
  try {
    attrs = await statAsync(sftp, path)
  } catch (error) {
    const followCode = (error as { code?: number } | undefined)?.code
    return followCode === SFTP_NO_SUCH_FILE ? new Error(`no such file: ${path}`) : undefined
  }
  if (isDir(attrs.mode)) return new Error(`not a file: ${path} is a directory`)
  return undefined
}

/**
 * Read one window of a file.
 *
 * Every failure path must end in a settle: the caller's `finally` (close the
 * handle, end the session, release the pooled connection) only runs once this
 * promise settles. A synchronous throw from the ssh2 client library therefore
 * has to be converted into a rejection — otherwise the HTTP request hangs
 * forever and the SFTP channel leaks.
 */
function readWindow(sftp: SFTPWrapper, path: string, offset: number, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    sftp.open(path, 'r', (openError, handle) => {
      if (openError !== undefined && openError !== null) {
        reject(openError)
        return
      }
      const settle = (error: unknown, data: Buffer | undefined): void => {
        try {
          sftp.close(handle, () => {
            if (error !== undefined && error !== null) reject(error)
            else resolve(data ?? Buffer.alloc(0))
          })
        } catch (closeError) {
          reject(error ?? closeError)
        }
      }
      if (length <= 0) {
        settle(null, Buffer.alloc(0))
        return
      }
      // Loop like readHandleFully: SFTP permits a READ to answer fewer bytes
      // than asked without being at EOF, and trusting that one short reply
      // silently truncated the editor's copy of the file (size still said
      // the full length, truncated stayed false, and a save then wrote the
      // prefix back over the whole file). A zero-byte answer (or an EOF
      // status) is the real end: whatever is filled so far is the window,
      // and the caller compares it against the requested length.
      const buffer = Buffer.alloc(length)
      void (async (): Promise<void> => {
        let filled = 0
        try {
          while (filled < length) {
            const count = await new Promise<number>((resolve, reject) => {
              try {
                sftp.read(handle, buffer.subarray(filled), 0, length - filled, offset + filled, (readError, bytesRead) => {
                  if (readError !== undefined && readError !== null) {
                    // An EOF status is the same real end as a zero-byte
                    // answer (ssh2 normally folds it into bytesRead 0).
                    if ((readError as { code?: number }).code === SFTP_EOF) resolve(0)
                    else reject(readError)
                    return
                  }
                  resolve(typeof bytesRead === 'number' ? bytesRead : 0)
                })
              } catch (error) {
                reject(error)
              }
            })
            if (count <= 0) break
            filled += Math.min(count, length - filled)
          }
          settle(null, buffer.subarray(0, filled))
        } catch (error) {
          settle(error, undefined)
        }
      })()
    })
  })
}

function writeFileAsync(sftp: SFTPWrapper, path: string, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.writeFile(path, data, (error) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve()
    })
  })
}

/**
 * Stream one readable request body into a new remote file with a bounded
 * parallel write window.
 *
 * The mirror of `pipeChannelsToResponse`: incoming bytes are cut into
 * `TRANSFER_CHUNK_BYTES` pieces and up to `TRANSFER_CONCURRENCY` WRITEs are in
 * flight at their own offsets. A single `createWriteStream` keeps one WRITE per
 * round trip and was far slower on the same link (~1 MiB/s, so a 64 MiB body
 * could not even finish inside the old 60 s session deadline).
 *
 * The producer is paused while more than two windows of chunks are waiting, so
 * Host memory stays bounded. Aborted clients (no `end`) fail instead of hanging:
 * a stuck upload used to pin the SFTP session and block every later operation.
 *
 * @param sftp - live SFTP session.
 * @param path - absolute remote destination.
 * @param source - request body stream.
 * @param maxBytes - ceiling in bytes.
 * @returns the byte count written.
 */
function streamIntoFile(
  sftp: SFTPWrapper,
  path: string,
  source: NodeJS.ReadableStream,
  maxBytes: number,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const chunkBytes = TRANSFER_CHUNK_BYTES
    const windowChunks = TRANSFER_CONCURRENCY
    const chunks = new Map<number, Buffer>()
    let nextChunk = 0
    let nextWrite = 0
    let pendingWrites = 0
    let received = 0
    let carry: Buffer | undefined
    let handle: Buffer | undefined
    let ended = false
    let settled = false
    let lastActivity = Date.now()
    let idle: ReturnType<typeof setInterval> | undefined

    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      if (idle !== undefined) clearInterval(idle)
      try {
        source.pause()
      } catch {
        // Source already gone.
      }
      if (error === undefined) {
        resolve(received)
        return
      }
      try {
        (source as unknown as { destroy?: (error?: Error) => void }).destroy?.(error)
      } catch {
        // Already destroyed.
      }
      if (handle !== undefined) {
        const current = handle
        handle = undefined
        void closeQuietly(sftp, current)
      }
      reject(error)
    }

    const pump = (): void => {
      const current = handle
      if (settled || current === undefined) return
      while (pendingWrites < windowChunks && chunks.has(nextWrite)) {
        const index = nextWrite++
        const buffer = chunks.get(index)
        if (buffer === undefined) break
        chunks.delete(index)
        pendingWrites += 1
        sftp.write(current, buffer, 0, buffer.length, index * chunkBytes, (error) => {
          pendingWrites -= 1
          if (settled) return
          if (error !== undefined && error !== null) {
            finish(error instanceof Error ? error : new Error(String(error)))
            return
          }
          lastActivity = Date.now()
          pump()
          maybeFinish()
          try {
            if (chunks.size < windowChunks) source.resume()
          } catch {
            // Source ended.
          }
        })
      }
    }

    const maybeFinish = (): void => {
      if (settled || !ended) return
      if (pendingWrites > 0 || chunks.size > 0) return
      const current = handle
      handle = undefined
      if (current === undefined) {
        finish()
        return
      }
      closeQuietly(sftp, current).then(() => finish(), () => finish())
    }

    const enqueue = (buffer: Buffer): void => {
      chunks.set(nextChunk, buffer)
      nextChunk += 1
      try {
        if (chunks.size + pendingWrites >= windowChunks * 2) source.pause()
      } catch {
        // Source already gone.
      }
      pump()
    }

    const pushData = (chunk: Buffer): void => {
      const data = carry === undefined ? chunk : Buffer.concat([carry, chunk])
      let offset = 0
      while (data.length - offset >= chunkBytes) {
        enqueue(Buffer.from(data.subarray(offset, offset + chunkBytes)))
        offset += chunkBytes
      }
      carry = offset < data.length ? Buffer.from(data.subarray(offset)) : undefined
    }

    source.on('data', (chunk: Buffer) => {
      if (settled) return
      received += chunk.length
      if (received > maxBytes) {
        finish(new Error(`upload exceeds the ${formatBytes(maxBytes)} limit`))
        return
      }
      lastActivity = Date.now()
      pushData(chunk)
    })
    source.on('end', () => {
      if (settled || ended) return
      ended = true
      if (carry !== undefined) {
        const tail = carry
        carry = undefined
        enqueue(tail)
      }
      maybeFinish()
    })
    source.on('error', (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))))
    // A client that gives up (the explorer's ✕, a closed tab) never sends 'end',
    // and without this the promise below never settles: the SFTP session stays
    // held, every later operation on that host queues behind it, and the next
    // `stat` looks like a dead host (2026-10-20: an aborted 64 MB upload made the
    // following drop sit at "正在读取拖放内容…" forever).
    const aborted = (): void => finish(new Error('upload aborted by the client'))
    source.on('aborted', aborted)
    source.on('close', () => {
      // `complete` is false when the request ended before its body finished.
      const complete = (source as unknown as { complete?: boolean }).complete
      if (complete === false) aborted()
    })

    idle = setInterval(() => {
      if (settled) return
      if (Date.now() - lastActivity < UPLOAD_IDLE_MS) return
      finish(new Error(`SFTP upload stalled: no progress for ${UPLOAD_IDLE_MS / 1000}s`))
    }, Math.min(5_000, UPLOAD_IDLE_MS))
    idle.unref?.()

    openAsync(sftp, path, 'w').then((opened) => {
      handle = opened
      pump()
      maybeFinish()
    }, (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))))
  })
}

/** Human-facing size for an upload cap ("2 GiB", "16 KiB"). */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    const gib = bytes / (1024 * 1024 * 1024)
    return `${gib % 1 === 0 ? gib : gib.toFixed(1)} GiB`
  }
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MiB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`
  return `${bytes} B`
}

/** Create (or truncate) an empty file without sending a zero-length WRITE. */
function touchFile(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.open(path, 'w', (openError, handle) => {
      if (openError !== undefined && openError !== null) {
        reject(openError)
        return
      }
      try {
        sftp.close(handle, (closeError) => {
          if (closeError !== undefined && closeError !== null) reject(closeError)
          else resolve()
        })
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  })
}

function mkdirAsync(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(path, (error) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve()
    })
  })
}

function unlinkAsync(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(path, (error) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve()
    })
  })
}

function rmdirAsync(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rmdir(path, (error) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve()
    })
  })
}

function renameAsync(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rename(from, to, (error) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve()
    })
  })
}

async function removeTree(
  sftp: SFTPWrapper,
  dir: string,
  budget: { left: number } = { left: REMOVE_TREE_MAX_ENTRIES },
): Promise<void> {
  budget.left -= 1
  if (budget.left < 0) {
    throw new Error(`refusing to remove a tree with more than ${REMOVE_TREE_MAX_ENTRIES} entries (stopped at ${dir})`)
  }
  const rows = await readdirAsync(sftp, dir)
  for (const row of rows) {
    budget.left -= 1
    if (budget.left < 0) {
      throw new Error(`refusing to remove a tree with more than ${REMOVE_TREE_MAX_ENTRIES} entries (stopped at ${dir})`)
    }
    const child = posix.join(dir, row.filename)
    /**
     * The child's OWN `lstat` decides what it is, never the parent listing:
     * some servers answer a symlink's `readdir` row with the TARGET's mode,
     * and trusting that recursed through the link and deleted the target's
     * contents (the transfer walk already refuses to trust the listing for
     * exactly this reason). A symlink is unlinked as itself and never
     * recursed; only a verified real directory is descended into. An
     * `lstat` failure propagates — fail closed, with the same abort the
     * old code reached via the failing readdir/unlink — instead of acting
     * on an unverified type.
     */
    const attrs = await lstatAsync(sftp, child)
    if (isSymlink(attrs.mode) || !isDir(attrs.mode)) {
      await unlinkAsync(sftp, child)
    } else {
      await removeTree(sftp, child, budget)
    }
  }
  await rmdirAsync(sftp, dir)
}

// ------------------------------------------------------ atomic save internals

/** Symlink hops a save is willing to follow before giving up. */
const MAX_LINK_HOPS = 8

function readlinkAsync(sftp: SFTPWrapper, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.readlink(path, (error, linkPath) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve(linkPath)
    })
  })
}

function setstatAsync(sftp: SFTPWrapper, path: string, attrs: { mode: number }): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.setstat(path, attrs, (error) => {
      if (error !== undefined && error !== null) reject(error)
      else resolve()
    })
  })
}

/**
 * Resolve what a save must really write, following symbolic links.
 *
 * Writing a fresh inode over the path would replace the LINK with a regular file;
 * the base implementation wrote through the link (`writeFile` follows it), so
 * following it here keeps that meaning. The returned path is also where the side
 * file has to live: `rename` only stays inside one directory.
 *
 * A missing final target is not an error — saving through a dangling link (or
 * creating a new file) writes the target, exactly like `open('w')` did.
 */
async function resolveWriteTarget(
  sftp: SFTPWrapper,
  path: string,
): Promise<{ realPath: string; mode: number | undefined; size: number | undefined; mtime: number | undefined }> {
  let current = path
  for (let hop = 0; hop <= MAX_LINK_HOPS; hop += 1) {
    let attrs: Stats
    try {
      attrs = await lstatAsync(sftp, current)
    } catch (error) {
      // A missing final target is not an error by itself (the save may be
      // creating the file); the VERSION is simply unknown, which is what the
      // save-conflict guard reads as "there was nothing to be based on".
      if ((error as { code?: number }).code === SFTP_NO_SUCH_FILE) {
        return { realPath: current, mode: undefined, size: undefined, mtime: undefined }
      }
      throw error
    }
    if (isSymlink(attrs.mode)) {
      // A relative link is relative to the LINK's own directory, not to the path
      // the caller used.
      current = posix.resolve(posix.dirname(current), await readlinkAsync(sftp, current))
      continue
    }
    if (isDir(attrs.mode)) throw new Error(`not a file: ${current} is a directory`)
    // mtime/size are the save guard's baseline: they must come from the SAME
    // stat that decides whether this path is writable, or the guard would check
    // a version that this call never looked at.
    return { realPath: current, mode: attrs.mode & 0o777, size: attrs.size, mtime: attrs.mtime * 1000 }
  }
  throw new Error(`too many symbolic links: ${path}`)
}

/**
 * One atomic replace through OpenSSH's `posix-rename@openssh.com` extension.
 *
 * @returns true when the server swapped the names in one step, false when it did
 * not advertise the extension — the only case the caller has to fall back for.
 */
function posixRename(sftp: SFTPWrapper, from: string, to: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    if (typeof sftp.ext_openssh_rename !== 'function') {
      resolve(false)
      return
    }
    try {
      sftp.ext_openssh_rename(from, to, (error) => {
        if (error === undefined || error === null) resolve(true)
        // The server advertised the extension and still refused: a real failure,
        // not a reason to fall back (the fallback is not more likely to work).
        else reject(error)
      })
    } catch (error) {
      // ssh2 throws synchronously when the server did not advertise the
      // extension; that message is the documented "fall back" signal.
      if (/does not support this extended request/i.test(error instanceof Error ? error.message : String(error))) {
        resolve(false)
        return
      }
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/**
 * Move a finished side file onto its target without ever deleting the target
 * before the replacement is in place.
 *
 * Atomic path: `posix-rename` (server-side name swap, no window at all).
 * Fallback: move the target aside, move the side file in, and swap the backup
 * back if that second rename fails — so the previous bytes exist at every moment
 * of the sequence. The failure keeps the REAL error: the old unlink-first code
 * reported `no such file` because it had already deleted the target by the time
 * the rename failed.
 *
 * The backup name carries 4 random bytes, so a leftover from a crash can never
 * collide with the next save's backup.
 */
async function replaceFile(sftp: SFTPWrapper, partial: string, target: string): Promise<void> {
  // A directory target is never replaceable by a file. Inspect it once,
  // before either branch moves anything: a positively-identified directory
  // is refused on BOTH branches, exactly like upload()'s own guard. (The
  // posix-rename branch would fail safely on a real POSIX server, but the
  // fallback below renames the TARGET aside first — and SFTP v3 happily
  // renames a directory that way, so without this check the folder silently
  // became `*.bak-<hex>`, never swept, while the transfer reported success.)
  let targetAttrs: Stats | undefined
  let inspectError: unknown
  try {
    targetAttrs = await lstatAsync(sftp, target)
  } catch (error) {
    if ((error as { code?: number }).code === SFTP_NO_SUCH_FILE) targetAttrs = undefined
    else inspectError = error
  }
  if (targetAttrs !== undefined && isDir(targetAttrs.mode)) {
    throw new Error(`not a file: ${target} is a directory`)
  }
  if (await posixRename(sftp, partial, target)) return
  // The fallback MOVES the target, so it may only run on a target we could
  // inspect (a file, or proved absent above). Moving what we could not look
  // at is how the directory got moved in the first place; the posix branch
  // needs no such proof because rename(2) itself refuses file-over-directory.
  if (inspectError !== undefined) throw inspectError
  const backup = `${target}.bak-${randomBytes(4).toString('hex')}`
  let hasBackup = false
  try {
    await renameAsync(sftp, target, backup)
    hasBackup = true
  } catch (error) {
    // No target yet (a new file): nothing to preserve.
    if ((error as { code?: number }).code !== SFTP_NO_SUCH_FILE) throw error
  }
  try {
    await renameAsync(sftp, partial, target)
  } catch (error) {
    if (hasBackup) await renameAsync(sftp, backup, target).catch(() => undefined)
    throw error
  }
  if (hasBackup) await unlinkAsync(sftp, backup).catch(() => undefined)
}
