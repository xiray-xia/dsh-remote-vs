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
    path: string;
    /** Whether the entry is a directory (a file is copied as one member). */
    isDir: boolean;
}
/** What one transfer will do on the destination host. */
export interface TransferPlan {
    /** Destination directory (absolute, on the target host). */
    into: string;
    /** Names to create under `into`, in the order the user selected them. */
    top: string[];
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
    targets: Array<string | undefined>;
}
/** Why one entry was refused before anything was sent. */
export type TransferSkipReason = 'relative-source' | 'relative-target' | 'bad-name' | 'root';
export interface TransferRejected {
    path: string;
    reason: TransferSkipReason;
}
/**
 * The basename of an absolute POSIX path, or `undefined` when it names nothing
 * transferable.
 *
 * `/` has no basename — copying "the remote root" would mean copying the whole
 * filesystem, which is never what the menu entry means. Trailing slashes are
 * tolerated (`/a/b/` is `/a/b`).
 */
export declare function transferName(path: string): string | undefined;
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
export declare function planTransfer(sources: readonly TransferSource[], into: string): {
    plan: TransferPlan;
    rejected: TransferRejected[];
};
/** One destination directory that has to exist before the files land in it. */
export interface TransferDir {
    /** Absolute path on the destination host. */
    path: string;
    /** Depth below `into` (0 = `into` itself), so parents sort before children. */
    depth: number;
}
/**
 * Order directories parents-first, deduplicated.
 *
 * A dropped/copied tree may name `a/b` without `a` ever appearing in its own
 * listing (an empty parent is still an entry), so every ancestor is added:
 * `mkdir` on a missing parent fails, and the failure would land on a file copy
 * later with a message about the file.
 */
export declare function orderTransferDirs(into: string, dirPaths: readonly string[]): TransferDir[];
/**
 * The slice of one SFTP session the transfer engine needs.
 *
 * Declared structurally rather than importing ssh2's `SFTPWrapper` so a gate can
 * drive the engine with plain objects — this is the code that copies user data
 * between two hosts, and the interesting cases (a missing directory, a short
 * read, a cancel mid-file) are all answerable without a server.
 */
export interface TransferSourceSftp {
    open: (path: string, flags: string, callback: (error: Error | null | undefined, handle: Buffer) => void) => void;
    lstat: (path: string, callback: (error: Error | null | undefined, attrs: StatLike) => void) => void;
    /** Follows symlinks: the ONLY way to learn a link target's real size. */
    stat?: (path: string, callback: (error: Error | null | undefined, attrs: StatLike) => void) => void;
    /** The link TEXT a symlink contains; absent on minimal sessions/stubs. */
    readlink?: (path: string, callback: (error: Error | null | undefined, linkPath: string) => void) => void;
    readdir: (path: string, callback: (error: Error | null | undefined, rows: ReaddirLike[]) => void) => void;
    read: (handle: Buffer, buffer: Buffer, offset: number, length: number, position: number, callback: (error: Error | null | undefined, bytesRead: number) => void) => void;
    close: (handle: Buffer, callback: (error: Error | null | undefined) => void) => void;
}
export interface TransferTargetSftp {
    open: (path: string, flags: string, callback: (error: Error | null | undefined, handle: Buffer) => void) => void;
    write: (handle: Buffer, buffer: Buffer, offset: number, length: number, position: number, callback: (error: Error | null | undefined) => void) => void;
    close: (handle: Buffer, callback: (error: Error | null | undefined) => void) => void;
    /** `undefined`/absent when the target host cannot open it; the caller falls back. */
    lstat?: (path: string, callback: (error: Error | null | undefined, attrs: StatLike) => void) => void;
}
export interface StatLike {
    mode: number;
    size: number;
}
export interface ReaddirLike {
    filename: string;
    attrs: StatLike;
}
/** Progress one transfer reports, and the shape a cancel handler can stop. */
export interface TransferProgress {
    /** Files already copied in full. */
    files: number;
    /** Total files the plan expects (grows as directories are walked). */
    filesPlanned: number;
    /** Directories created so far. */
    dirs: number;
    /** Bytes copied so far across the whole batch. */
    bytes: number;
    /** Total bytes the walk found (known only after the walk, see the route). */
    bytesPlanned: number;
    /** Path currently on the wire, for the progress line. */
    current: string;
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
export declare class RateMeter {
    private samples;
    /** How far back the window reaches, in ms. */
    private readonly windowMs;
    private readonly now;
    constructor(windowMs?: number, now?: () => number);
    /** Record absolute progress and answer the current rate (bytes/second). */
    record(bytes: number): number;
    /** The current rate, from the samples inside the window. */
    rate(): number;
}
/** Copy one whole remote file to another remote host (see `copyChunks`). */
export declare function copyRemoteFile(source: TransferSourceSftp, sourcePath: string, target: TransferTargetSftp, targetPath: string, size: number, onBytes: (bytes: number) => void, cancelled: () => boolean): Promise<number>;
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
export declare function copyRemoteRange(source: TransferSourceSftp, sourcePath: string, target: TransferTargetSftp, targetPath: string, start: number, length: number, onBytes: (bytes: number) => void, cancelled: () => boolean, targetOpenMode?: string): Promise<number>;
/** A cancel that arrived mid-copy (distinct from a real failure). */
export declare class TransferCancelled extends Error {
    constructor();
}
/** One entry the walk found, ready to copy. */
export interface TransferItem {
    /** Absolute path on the source host. */
    from: string;
    /** Absolute path on the destination host. */
    to: string;
    size: number;
    kind: 'file' | 'symlink';
    /**
     * For a symlink: the absolute source-host path its target resolves to.
     *
     * The copy dereferences the link (the destination gets the target's
     * CONTENT as a plain file), so the report names where the bytes really
     * came from — a link pointing outside the selected tree otherwise moves
     * that outside file to another host with no trace in the result.
     * Absent when the session cannot readlink.
     */
    linkTarget?: string;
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
export declare function walkTransferEntry(source: TransferSourceSftp, from: string, to: string, _isDir: boolean, maxEntries: number, cancelled: () => boolean): Promise<{
    dirs: string[];
    items: TransferItem[];
}>;
