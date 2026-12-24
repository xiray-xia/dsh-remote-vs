/**
 * Remote file explorer, VS Code style: per-type icons, git status letters and
 * name tinting, ignored-path greying, right-click file operations, multi
 * select, drag & drop and inline create / rename.
 *
 * The tree stays lazy — one SFTP listing per expanded directory — so git
 * precedence (directory roll-up, ignored inheritance) is computed from the
 * status path set instead of from materialized children; see `scm/status-map`.
 * The `@文件` insertion and the row hover affordance are kept from the
 * previous explorer, and `insertRemoteReference` still writes into the
 * on-screen session's composer draft.
 */
import { type MutableRefObject, type ReactNode } from 'react';
import { type RemoteFileEntry } from '../protocol.ts';
/**
 * Whether a "show this folder" request still needs to be processed.
 *
 * The store keeps the request object after it has been handled, and this effect
 * re-runs whenever `root`/`loadDir` change (workspace switch, offline flip). No
 * consumed marker meant switching back to a workspace replayed the OLD reveal:
 * it re-expanded the ancestor chain and scrolled away from wherever the user was.
 */
export declare function shouldConsumeReveal(lastId: number, id: number): boolean;
/**
 * Whether a remote WRITE may start.
 *
 * Uploads hold one `AbortController` slot and a batch can run for minutes; a
 * second upload used to overwrite that slot (the first became uncancellable and
 * the two progress bars overwrote each other), and paste/delete could interleave
 * with the transfer. Serializing writes through one flag is the smallest fix;
 * read-only browsing stays allowed.
 */
export declare function writeAllowed(transferActive: boolean): boolean;
/**
 * Whether the write ENTRIES (new file/folder, upload, paste, delete) are
 * disabled right now.
 *
 * @param transferActive - is a write batch currently holding the slot?
 *
 * This is a named function, not an inline expression, because the expression it
 * replaces was a double negative that inverted itself:
 * `!writeAllowed(upload === undefined)` passes `true` ("busy") exactly when
 * nothing is uploading, so the whole write menu was greyed out while idle and
 * came alive during an upload — while the toolbar's own buttons, which test
 * `upload !== undefined` directly, disagreed with it on the same screen. Two
 * surfaces, one state, opposite answers.
 */
export declare function writeEntriesDisabled(transferActive: boolean): boolean;
/**
 * Whether ANY stage that owns the single write slot is running.
 *
 * `transferRef` is true during every one of these stages, but it is a ref —
 * it cannot drive a render. The progress states can, and each stage sets one
 * for its whole run (compressPhase covers both compress and extract), so the
 * UI derives busy from them. Deriving from `upload` alone read a running
 * delete/transfer/compress as idle: the write entries stayed clickable, and
 * a file picked in that window was then silently dropped by the picker.
 * `busy` is the component's own flag for the stages that hold the slot without
 * a progress object (create / rename / paste / drop, N6).
 */
export declare function anyWriteBusy(state: {
    upload: unknown;
    deleteProgress: unknown;
    transferProgress: unknown;
    compressPhase: unknown;
    /** The component's own slot flag: create/rename/paste/drop hold the same role. */
    busy?: boolean;
}): boolean;
/** True when `path` is `prefix` itself or a descendant of it. */
export declare function pathUnder(path: string, prefix: string): boolean;
/**
 * Whether a file name is an archive the "Extract here" entry applies to.
 *
 * The client keeps its own copy of this suffix test on purpose: the authoritative
 * one lives in `compress.ts` (host side, `node:path` in scope) and must not be
 * imported into the bundle just to decide whether a menu item shows. Both are
 * asserted by `check-compress`, so they cannot drift apart unnoticed.
 */
export declare function looksExtractable(name: string): boolean;
/**
 * What a SUCCESSFUL destination stat tells the "Extract here" flow to do.
 *
 * `lstat` reports a symlink with `isDir: false`, so the old `entry.isDir`-only
 * test treated a same-named link as "nothing to confirm" and let `tar -C`
 * write through it. A link is its own refusal; a real directory keeps the
 * existing confirmation; any other type is refused as well.
 */
export type ExtractDestinationVerdict = 'confirm' | 'refuse-symlink' | 'refuse-other';
export declare function extractDestinationVerdict(entry: {
    isDir: boolean;
    isSymlink: boolean;
}): ExtractDestinationVerdict;
/**
 * Whether a failed destination `stat` proves the target is ABSENT.
 *
 * `api.fileOp.stat` rejects both for a path that does not exist and for a
 * timeout, a dead link or a permission failure. Only the host's definitive
 * "no such file" answer may be read as "not there yet"; anything else aborts
 * the extraction rather than skipping the type check and the confirmation.
 */
export declare function isMissingExtractDestination(error: unknown): boolean;
/**
 * A directory as the drop hint should name it: relative to the workspace root.
 *
 * The hint used to print only the last path segment, so `/home/me/proj/src` and
 * `/home/me/other/src` looked identical — and the whole complaint here is that a
 * drop into a SUBDIRECTORY must be visibly distinguished from one into the root.
 * The root itself keeps its own name; anything outside it falls back to the full
 * path rather than inventing a `..` chain.
 */
export declare function relativeToRoot(root: string, path: string): string;
/**
 * Drop-hint label for one landing directory: relative to its OWNING root,
 * prefixed with that root's name for non-primary roots — the primary-only
 * spelling collapsed every other root's targets to a bare last segment,
 * which read as "uploads only land at the root".
 */
export declare function dropHintLabel(roots: readonly {
    id: string;
    path: string;
}[], primaryRoot: string, path: string): string;
/**
 * Where a copy/cut/move of `sourcePath` into `intoDir` lands.
 *
 * `fs-ops`' commands copy/move the entry KEEPING its basename, so the new path
 * is `intoDir/<basename>`; the explorer needs it to re-key its path indexes.
 */
export declare function destinationOfMove(intoDir: string, sourcePath: string): string;
/** One planned copy/move: absolute source and destination. */
export interface DropPlanItem {
    source: string;
    dest: string;
}
/**
 * Apply a keep-first/keep-last verdict to same-destination collisions:
 * exactly one source per destination survives (the first or the last
 * claimant in batch order); every other colliding source is dropped
 * and counted, so execution can never overwrite its own batch.
 */
export declare function applyBatchWinner(toRun: readonly DropPlanItem[], batchConflicts: readonly DropPlanItem[], keep: 'first' | 'last'): {
    toRun: DropPlanItem[];
    dropped: number;
};
/**
 * Classify a drop/paste batch before anything executes: clean targets run,
 * same-name targets need an overwrite decision, source==dest skips quietly
 * (same-folder copy/cut), and drops into a source's own subtree refuse.
 * `existingNames` is the set of names already present in `intoDir`.
 * Same-destination collisions inside the batch are reported separately
 * (`batchConflicts`): nothing exists there yet, so no overwrite question
 * applies to them — {@link applyBatchWinner} resolves who survives.
 */
/**
 * Directories to re-list after a drop/paste: the destination plus the
 * PARENT of every source that actually moved. Computing this from the
 * moved list matters — after movePathIndex re-keys the selection to the
 * new paths, any selection-derived dir (baseDirFor) resolves to the
 * destination, leaving ghost rows in the source directory forever.
 */
export declare function dirsToRefreshAfterDrop(intoDir: string, moved: readonly {
    from: string;
}[]): string[];
export declare function classifyDropTargets(sources: readonly string[], intoDir: string, existingNames: ReadonlySet<string>): {
    ready: DropPlanItem[];
    conflicts: DropPlanItem[];
    batchConflicts: DropPlanItem[];
    selfSkipped: string[];
    intoSelf: string[];
};
/**
 * Drop every path that is (or lives under) a removed path from a path-keyed set.
 *
 * `expanded` / `selected` / `anchor` are absolute-path indexes. Renaming re-keys
 * them (see `rekeyPaths`), but deleting or moving a subtree used to leave the
 * old paths behind: the root refresh effect then re-listed directories that no
 * longer exist on every revision bump (one failed SFTP request and one error
 * toast each), and `trimListings` protected those dead keys from eviction.
 */
export declare function withoutPaths(set: Set<string>, removed: readonly string[]): Set<string>;
/** Re-key a path-keyed set after a rename/move of `from` to `to`. */
export declare function rekeyPaths(set: Set<string>, from: string, to: string): Set<string>;
/**
 * Drop cached listings for removed paths.
 *
 * Same reason as `withoutPaths`, for the listing cache: a dead key would keep a
 * whole directory's rows in memory forever (plus a requested-but-failing list
 * on every refresh), while `trimListings` still counts it against the 50-entry
 * budget of LIVE directories.
 */
export declare function withoutListingPaths(listings: Record<string, RemoteFileEntry[]>, alias: string, removed: readonly string[]): Record<string, RemoteFileEntry[]>;
/** Re-key cached listings after a rename/move (memo keys are `alias:path`). */
export declare function rekeyListings(listings: Record<string, RemoteFileEntry[]>, alias: string, from: string, to: string): Record<string, RemoteFileEntry[]>;
/**
 * Feed one streamed stdout chunk through a line buffer and hand out every
 * COMPLETE marker line.
 *
 * The stream splits wherever the transport felt like it: a marker can arrive as
 * `RV_DEL_`, then `OK 3\n` in the next chunk. Only complete lines are parsed,
 * and the unfinished tail is returned so the next chunk can continue it; the
 * caller flushes it with a final `'\n'` when the command ends.
 *
 * Exported because it is the one place where a cross-chunk parse bug would
 * silently mis-count deletions; the local probe drives it directly.
 */
export declare function drainDeleteMarkers(buffer: string, text: string, onMarker: (marker: {
    kind: 'item' | 'ok' | 'fail';
    index: number;
}) => void): string;
/** Row orderings the header cycles through; `server` is the untouched default. */
export type ExplorerSortMode = 'server' | 'name-asc' | 'name-desc' | 'mtime-desc' | 'mtime-asc' | 'size-desc' | 'size-asc';
/**
 * Compare two entries of one directory under a non-`server` sort mode.
 *
 * Directories always come before files (the VS Code convention, and the one
 * `rowsOf` already applies); within each group the mode's key decides and an
 * exact tie falls back to ascending name, so equal mtimes/sizes still order
 * the same way `rowsOf` would have put them.
 */
export declare function compareExplorerEntries(a: RemoteFileEntry, b: RemoteFileEntry, mode: ExplorerSortMode): number;
/** The half-open range of flat rows the tree paints, plus the spacers around it. */
export interface TreeWindow {
    /** First painted row index into the flat row list. */
    from: number;
    /** One past the last painted row index. */
    to: number;
    /** Height of the rows above `from`, in px. */
    before: number;
    /** Height of the rows below `to`, in px. */
    after: number;
}
/**
 * Which flat rows to paint for one scroll position.
 *
 * Pure, so a gate or probe can pin the arithmetic without a layout engine: the
 * tree is one flat pre-order list with a fixed row height, so the first visible
 * row is `offset / height` and the painted count is
 * `ceil(visible height / height) + overscan`. `scrollTop` is the scroller's
 * offset; `headerHeight` is the block ABOVE the rows inside it (the workspace
 * root label, the drop hint, `.rvs-tree`'s top padding), because the offset only
 * starts indexing rows below that block.
 *
 * `viewportHeight <= headerHeight` means there is no room for rows at all
 * (jsdom or a hidden panel): the fallback paints the whole tree while it is
 * small and `TREE_WINDOW_FALLBACK` rows otherwise. The invariant
 * `before + (to - from) * TREE_ROW_HEIGHT + after === total * TREE_ROW_HEIGHT`
 * holds on every branch, which is what keeps the scroll range identical to the
 * fully-mounted tree the window replaced.
 */
export declare function computeTreeWindow(total: number, scrollTop: number, viewportHeight: number, headerHeight: number, overscan?: number): TreeWindow;
/**
 * One rendered line of the flattened tree.
 *
 * The tree is rendered as a FLAT pre-order list (not nested components): the
 * rows of a large directory then each own one memoized component whose props are
 * primitives, so a selection change, an upload progress tick or an unrelated
 * store publish only re-renders the rows that actually changed. Nesting the
 * recursion in JSX made every row a child of its parent row, which defeated
 * `memo` (the children element was new on every render).
 */
export type ExplorerRow = {
    kind: 'entry';
    entry: RemoteFileEntry;
    depth: number;
}
/** Multi-root section header: which remote root the following rows belong to. */
 | {
    kind: 'section';
    rootId: string;
    path: string;
    depth: number;
} | {
    kind: 'create';
    dir: string;
    createKind: 'file' | 'folder';
    depth: number;
}
/** An expanded directory whose listing is not available yet (loading/offline). */
 | {
    kind: 'pending';
    dir: string;
    depth: number;
    reason: 'loading' | 'offline';
};
/**
 * What double-clicking a row should open.
 *
 * `undefined` for a directory: `store.openFile()` has no type guard of its own,
 * so handing it a directory path produced an editor tab whose Host read answers
 * `not a file: … is a directory` — and the click also switched the surface to
 * the editor. The guard lives here (and is applied in the row action) so every
 * caller inherits it; the pre-refactor renderer had the same check inline.
 *
 * Also `undefined` for archives / compiled artifacts (`isNonTextFile`): a
 * click must not jump into the text editor for those — the context menu's
 * "open as text" stays available as the deliberate force-open.
 */
export declare function rowOpenTarget(entry: RemoteFileEntry): string | undefined;
/**
 * Flatten the loaded part of the tree into pre-order rows.
 *
 * Pure: the gate drives it with a synthetic `rowsOf`/`isExpanded` pair. The
 * depth of a directory's entries is its own depth + 1 (same indentation the
 * recursive renderer used), and the inline "new file/folder" row is emitted
 * before that directory's children.
 *
 * `placeholderOf` makes an expanded directory with no listing yet emit a
 * `pending` row. Before the flat rewrite the recursive renderer did this for
 * EVERY directory; after it only the root had a placeholder, so expanding a
 * cold (or offline) directory showed nothing until the listing landed.
 *
 * `sortMode` re-orders each directory's entries (directories first, then the
 * mode's key — see `compareExplorerEntries`). The default `'server'` keeps
 * `rowsOf`'s order byte-for-byte, which is what every pre-sort caller (and
 * gate) drives; the input array is copied before sorting, never mutated.
 */
export declare function buildVisibleRows(input: {
    root: string;
    rowsOf: (dir: string) => RemoteFileEntry[] | undefined;
    isExpanded: (path: string) => boolean;
    creating?: {
        dir: string;
        kind: 'file' | 'folder';
    };
    placeholderOf?: (dir: string) => 'loading' | 'offline' | undefined;
    sortMode?: ExplorerSortMode;
}): ExplorerRow[];
/**
 * Where a keyboard move from `currentPath` lands.
 *
 * Pure so the a11y gate can pin the tree navigation without mounting React:
 * `up`/`down` walk the flat visible rows, `parent` finds the enclosing directory
 * row (if it is still visible), `child` the first row under a directory.
 */
export declare function rowKeyboardTarget(rows: readonly ExplorerRow[], currentPath: string, intent: 'up' | 'down' | 'parent' | 'child'): string | undefined;
/**
 * Which row should own the tree's Tab stop.
 *
 * The roving tabindex puts `tabIndex={0}` on exactly ONE row (the focused one),
 * so a focused path that stops existing — the row was deleted, renamed, or its
 * directory collapsed — leaves every row at -1 and the whole tree unreachable by
 * keyboard. This keeps a stop alive: an existing focused row wins, otherwise the
 * first row does, otherwise none (empty tree).
 *
 * Pure, so the gate can pin the fallback without mounting React.
 */
export declare function nextFocusPath(rows: readonly ExplorerRow[], focusedPath: string | undefined): string | undefined;
/** Handlers one row needs, held in a ref so a memoized row never re-renders for them. */
export interface ExplorerRowActions {
    select: (entry: RemoteFileEntry, event: React.MouseEvent) => void;
    openFile: (entry: RemoteFileEntry) => void;
    hoverDir: (path: string | undefined) => void;
    openMenu: (event: React.MouseEvent, entry: RemoteFileEntry) => void;
    contextMenu: (event: React.MouseEvent, entry: RemoteFileEntry) => void;
    startDrag: (entry: RemoteFileEntry) => void;
    dragOver: (entry: RemoteFileEntry, event: React.DragEvent) => void;
    dragLeave: (entry: RemoteFileEntry) => void;
    dropOn: (entry: RemoteFileEntry, event: React.DragEvent) => void;
    commitRename: (entry: RemoteFileEntry, name: string) => void;
    cancelRename: () => void;
    reference: (entry: RemoteFileEntry) => void;
    /** Keyboard navigation: ↑↓←→/Home/End/Enter/Space/Shift+F10 live in the parent. */
    keyDown: (entry: RemoteFileEntry, event: React.KeyboardEvent) => void;
    focusPath: (path: string) => void;
}
interface ExplorerRowProps {
    entry: RemoteFileEntry;
    depth: number;
    /**
     * ARIA position among the flattened visible rows. The tree is now WINDOWED, so
     * the DOM sibling count is only the slice; without these two attributes a
     * screen reader announces "5 of 26" for a row that is really "5005 of 20003".
     */
    posinset: number;
    setsize: number;
    status: string | undefined;
    ignored: boolean;
    isSelected: boolean;
    isOpen: boolean;
    isCut: boolean;
    isDropTarget: boolean;
    isRenaming: boolean;
    isFocused: boolean;
    chatEnabled: boolean;
    /** Precomputed so `t` (whose identity may change with a store publish) is not a prop. */
    referenceTitle: string;
    symlinkTitle: string;
    /** Relative modification time for the row's trailing column ('' = unknown mtime, render nothing). Precomputed like the titles above. */
    mtimeLabel: string;
    /** Absolute modification timestamp for the time column's tooltip. */
    mtimeTitle: string;
    /** Human-readable file size for the column before the time one ('' for directories, render nothing). Precomputed like the labels above. */
    sizeLabel: string;
    actions: MutableRefObject<ExplorerRowActions>;
}
/**
 * One tree row.
 *
 * Memoized on primitive props: the parent re-renders on every store publish and
 * on each upload-progress tick, and without this every one of those re-rendered
 * the whole expanded tree (a 20 000-entry directory means 20 000 rows).
 */
export declare const ExplorerRowView: import("react").NamedExoticComponent<ExplorerRowProps>;
export declare function RemoteExplorer(props: {
    showHidden: boolean;
    onToggleHidden: () => void;
    visible: boolean;
}): ReactNode;
export {};
