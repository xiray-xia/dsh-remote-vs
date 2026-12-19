/**
 * Download one remote file or directory to the local machine.
 *
 * The Host streams the bytes over `REMOTE_API.download` (file) or
 * `REMOTE_API.downloadDir` (one remote `tar -czf -` archive). When the browser
 * offers the File System Access API the user picks the destination in a native
 * "save as" dialog and the response body is written chunk by chunk into that
 * file — streamed, never assembled into a Blob — which is also what feeds the
 * progress meter. Without the API (Firefox, some Electron shells) the download
 * falls back to an anchor click, i.e. the browser's configured download folder,
 * with no progress to report.
 *
 * The runner (`downloads.ts`) preflights with `files` op=stat, so a vanished or
 * unreadable path shows the Host's real error instead of an empty saved file.
 */
/** What one download attempt ended as. */
export type DownloadOutcome = 
/** Bytes went through the save picker into the user's chosen file. */
'saved-picker'
/** Bytes were fully received and then handed to the browser to save. */
 | 'saved-browser'
/**
 * The URL was handed to the browser, which now owns the transfer: its bytes,
 * its failures and its cancel. The panel must NOT report completion.
 */
 | 'handedOff';
/** One progress sample: `total` is absent for a streamed archive (chunked). */
export interface DownloadProgress {
    loaded: number;
    total?: number;
}
/**
 * Largest body the fallback path buffers before handing the URL to the browser.
 *
 * The save picker streams straight to disk, but a browser without the File
 * System Access API can only be given a URL. Owning the transfer for small and
 * medium files is what lets the panel see a Host error (a 502 JSON used to be
 * saved as a file), report real progress and cancel; a 64 MiB ceiling keeps a
 * multi-GB artifact from being assembled in the tab's memory.
 */
export declare const FALLBACK_BUFFER_MAX_BYTES: number;
/**
 * What the fallback should do with a body of `declaredTotal` bytes.
 *
 * `handoff` means the browser must own the transfer: too large to assemble in
 * memory, and no failure/progress/cancel can be reported for it. Exported pure
 * so the gate can pin the boundary without allocating 64 MiB.
 */
export declare function fallbackPlan(declaredTotal: number | undefined): 'buffer' | 'handoff';
/**
 * Request shape beyond the URL.
 *
 * The multi-selection download POSTs its paths in the body (audit S-13), so
 * the request line stays bounded however long they are. A non-GET init has
 * no URL form and therefore cannot be handed off to the browser (see
 * `saveViaFallback`).
 */
export interface DownloadFetchInit {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
}
/** Hooks the runner uses for the progress panel and its cancel button. */
export interface SaveOptions {
    onProgress?: (progress: DownloadProgress) => void;
    signal?: AbortSignal;
    init?: DownloadFetchInit;
    /**
     * GET-link factory for the rare path where a save picker exists but refuses
     * (expired activation / policy): the no-picker fallback then gets a ticket
     * link instead of a POST init it could never hand off when large (N2).
     */
    fallbackLink?: () => Promise<string>;
    /**
     * Mint a FRESH GET link at the moment the browser takes the transfer.
     *
     * A multi-selection ticket is minted before its first GET; a slow probe of
     * a large archive can outlive that ticket's TTL. Handing the browser a new
     * ticket here makes the handoff independent of how long the probe took
     * (follow-up F1). Only called when a body actually needs handing off.
     */
    handoffLink?: () => Promise<string>;
}
/** File name a remote POSIX path should be saved as. */
export declare function downloadFileName(path: string): string;
/**
 * Same-origin URL of the streaming download route for one remote file.
 *
 * Deliberately RELATIVE, including on Desktop: the page origin there is
 * `dsh-app://app` and the Electron shell proxies app-origin HTTP to its Host,
 * so the click stays same-origin (the `download` attribute applies) and passes
 * the route's loopback/same-origin fence. Naming the published loopback origin
 * instead would make it a cross-site GET, which that fence rejects.
 */
export declare function downloadUrl(alias: string, path: string): string;
/** Same-origin URL of the streaming directory-archive route. */
export declare function downloadDirUrl(alias: string, path: string): string;
/**
 * Same-origin URL of the multi-selection archive route.
 *
 * Deliberately BARE — no alias, no paths. The selection POSTs in the body
 * ({@link downloadManyRequest}): as a GET query, 100 long paths built a
 * ~17 KB request line that Node refused with 431 before the route ran
 * (audit S-13), whatever `MAX_SELECTION_DOWNLOAD` said.
 */
export declare function downloadManyUrl(): string;
/**
 * The multi-selection download as one POST: `{alias, paths}` in a JSON body,
 * the same shape the `archive`/`transfer` routes already speak. The request
 * line is the bare route whatever the paths are; the Host caps the body.
 */
export declare function downloadManyRequest(alias: string, paths: readonly string[]): {
    url: string;
    init: DownloadFetchInit;
};
/**
 * Ask the Host for a short-lived GET link to one multi-selection archive.
 *
 * Used only when the browser has no save-file picker: the anchor-click
 * fallback can hand a GET to the browser for bodies over the 64 MiB buffer cap,
 * but cannot hand off a POST (audit N2). The selection still travels in this
 * bounded JSON body; only an opaque ticket appears in the returned URL.
 */
export declare function downloadManyTicketRequest(alias: string, paths: readonly string[]): {
    url: string;
    init: DownloadFetchInit;
};
/**
 * Hand one download to the browser (fallback when no save picker exists).
 *
 * The element is attached to the document on purpose: a detached anchor is
 * ignored by some Chromium versions, and Desktop's shell hooks the download at
 * the document level.
 */
export declare function triggerDownload(href: string, fileName: string): void;
/** Hand a fully received body to the browser's own "save file" path. */
export declare function saveBytesViaBrowser(bytes: readonly Uint8Array[], fileName: string): void;
/**
 * Save one streamed URL to a destination the user picks.
 *
 * The picker runs while the click's transient activation is still valid, so it
 * must come before the network work. A picker that refuses the call (expired
 * activation, policy) falls back to {@link saveViaFallback} instead of failing
 * the download outright.
 *
 * @returns `'saved-picker'` for the picked destination, `'saved-browser'` when
 *   the fallback received every byte and handed them to the browser, and
 *   `'handedOff'` when the browser owns an unverified transfer.
 */
export declare function saveRemoteUrl(href: string, fileName: string, options?: SaveOptions): Promise<DownloadOutcome>;
/** Save one remote file (fresh name from its POSIX basename). */
export declare function saveRemoteFile(alias: string, path: string, options?: SaveOptions): Promise<DownloadOutcome>;
/** Save one remote directory as a single `.tar.gz`. */
export declare function saveRemoteDir(alias: string, path: string, options?: SaveOptions): Promise<DownloadOutcome>;
/**
 * Save several selected entries as one `.tar.gz` archive.
 *
 * With a save-file picker the archive is one POSTed stream written straight
 * into the chosen file. Without one, the fallback can only buffer a bounded
 * body or hand a GET URL to the browser, so it first asks the Host for a
 * short-lived ticket link (N2): the selection stays in a bounded POST body,
 * and the archive itself is a short GET — small bodies are still buffered and
 * verified, large ones are handed off to the browser instead of failing at
 * the buffer cap the way a bare POST handoff had to.
 */
export declare function saveRemoteMany(alias: string, paths: readonly string[], options?: SaveOptions): Promise<DownloadOutcome>;
