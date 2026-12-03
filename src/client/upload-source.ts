/**
 * Turn a drop's `FileSystemEntry` tree into flat relative paths.
 *
 * `DataTransfer.files` flattens a dropped FOLDER into nothing useful (the
 * browser exposes only the files it lists at the top), so a folder drop has to
 * be walked through the entry API: directories are read in batches until the
 * reader answers an empty list, and each file's path is the chain of parent
 * directory names.
 *
 * Kept free of React and of `DataTransfer` itself (the caller extracts the
 * entries) so a gate can drive it with plain objects.
 */

/** The slice of `FileSystemEntry` this module needs. */
export interface EntryLike {
  isFile: boolean
  isDirectory: boolean
  name: string
  file?: (success: (file: unknown) => void, failure?: (error: unknown) => void) => void
  createReader?: () => ReaderLike
}

/** The slice of `FileSystemDirectoryReader` this module needs. */
export interface ReaderLike {
  readEntries: (
    success: (entries: EntryLike[]) => void,
    failure?: (error: unknown) => void,
  ) => void
}

/** One collected file, with the browser's File object intact. */
export interface CollectedFile {
  /** Path relative to the drop target, slash-separated. */
  rel: string
  /** Size in bytes (0 when the browser did not report one). */
  size: number
  /** The original blob to upload. */
  blob: Blob
}

/** Everything one walk found. */
export interface CollectedDrop {
  files: CollectedFile[]
  /** Every directory walked, relative to the drop target ('' excluded). */
  dirs: string[]
}

/** Hard cap on walked directories: a symlinked tree must not hang the tab. */
const MAX_DIRECTORIES = 5_000

/**
 * How long one `entry.file()` may take before the walk gives up on it.
 *
 * The entry API can simply never call back — a drag whose backing FileSystem is
 * gone (an entry produced by an injected/synthetic drag is exactly that) leaves
 * the promise pending forever, and a pending promise here means the drop appears
 * to do NOTHING: no bar, no error, no request. A timeout turns that silence into
 * a rejection the caller can fall back from (`DataTransfer.files` is populated
 * for real drags, so the file still uploads).
 */
const ENTRY_FILE_TIMEOUT_MS = 1_500

/**
 * The rejection an ABORTED walk throws.
 *
 * A cancelled walk is not a failure: the caller distinguishes the two by
 * `signal.aborted`, but the error still has to carry the browser's own name so
 * it never surfaces as "the browser never delivered …".
 */
function abortError(): Error {
  const error = new Error('dropped-item walk aborted by the client')
  error.name = 'AbortError'
  return error
}

function readFile(entry: EntryLike): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    const read = entry.file?.bind(entry)
    if (read === undefined) {
      reject(new Error(`no file reader for ${entry.name}`))
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`the browser never delivered "${entry.name}" (entry API timed out)`))
    }, ENTRY_FILE_TIMEOUT_MS)
    timer.unref?.()
    read(
      (file) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(file as Blob)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/**
 * Read one directory to exhaustion (the API answers in batches).
 *
 * The signal is wired BOTH ways: the batch callback re-tests it (a cancel must
 * land between batches, not only at the top of the walk) and an `abort` listener
 * rejects straight away, because a directory the browser has stopped answering
 * would otherwise leave the walk — and the ✕ that cancelled it — pending.
 */
function readAllEntries(reader: ReaderLike, signal?: AbortSignal): Promise<EntryLike[]> {
  return new Promise<EntryLike[]>((resolve, reject) => {
    const all: EntryLike[] = []
    let settled = false
    const settle = (run: () => void): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      run()
    }
    function onAbort(): void {
      settle(() => reject(abortError()))
    }
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const step = (): void => {
      reader.readEntries(
        (batch) => {
          if (settled) return
          if (batch.length === 0) {
            settle(() => resolve(all))
            return
          }
          all.push(...batch)
          step()
        },
        (error) => settle(() => reject(error instanceof Error ? error : new Error(String(error)))),
      )
    }
    step()
  })
}

/**
 * Walk one entry tree into flat relative paths.
 *
 * @param entries - top-level entries from the drop.
 * @param signal - cancels the walk (the upload bar's ✕ during `preparing`).
 * @returns the files (with blobs) and every directory that was walked.
 */
export async function collectDroppedFiles(
  entries: readonly EntryLike[],
  signal?: AbortSignal,
): Promise<CollectedDrop> {
  const files: CollectedFile[] = []
  const dirs: string[] = []
  let walkedDirs = 0
  /**
   * Read through a FUNCTION.
   *
   * An inline `signal?.aborted === true` narrows the parameter to
   * `false | undefined` for the rest of the function, so the second check (after
   * an `await`, where the flag can genuinely have flipped) is reported as an
   * impossible comparison and stops being written at all.
   */
  const cancelled = (): boolean => signal?.aborted === true

  const walk = async (entry: EntryLike, prefix: string): Promise<void> => {
    // Checked per ENTRY, not only per directory: a folder of thousands of files
    // is mostly file reads, and the reported bug is exactly "a drop with many
    // files cannot be cancelled".
    if (cancelled()) throw abortError()
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isFile) {
      const blob = await readFile(entry)
      if (cancelled()) throw abortError()
      files.push({ rel, size: typeof blob.size === 'number' ? blob.size : 0, blob })
      return
    }
    if (!entry.isDirectory) return
    walkedDirs += 1
    if (walkedDirs > MAX_DIRECTORIES) throw new Error('too many directories in the drop')
    dirs.push(rel)
    const readerFactory = entry.createReader
    if (readerFactory === undefined) return
    const children = await readAllEntries(readerFactory.call(entry), signal)
    for (const child of children) await walk(child, rel)
  }

  for (const entry of entries) {
    if (cancelled()) throw abortError()
    await walk(entry, '')
  }
  return { files, dirs }
}
