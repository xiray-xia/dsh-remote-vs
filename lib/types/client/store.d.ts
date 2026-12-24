import type { Context } from '@deepseek-ai/cordis';
import type { DiffModel, GitStatusDetail, RemoteChangedFile, RemoteChangesTurnView, SessionTurnSummary, RemoteHostSummary, RemoteRootRef, RemoteRoutingStatus, RemoteWorkspaceBinding } from '../protocol.ts';
import type { ChangeMark, ChangeSet } from './vsc/change-marks.ts';
import { type DiffNotice } from './changes/diff-outcome.ts';
import { type UndoContext } from './changes/undo-context.ts';
import { type StatusBuckets, type TreeMarks } from './scm/status-map.ts';
import { type DiffPayload } from './scm/actions.ts';
import { type DirExpansions } from './scm/untracked-dirs.ts';
import { type Lang } from './i18n.ts';
import { type EditorSurface } from './float-editor.ts';
/** One editor tab (code file, preview or diff). */
export interface EditorTab {
    id: string;
    kind: 'file' | 'diff';
    /** Absolute remote path. */
    fullPath: string;
    /** Path relative to the workspace root (what the UI shows). */
    rel: string;
    loading: boolean;
    error: string | undefined;
    /** File payload. */
    text: string;
    /**
     * The text as last LOADED from / SAVED to the remote file.
     *
     * `text` is the live-buffer handoff copy (see `captureLiveBuffer`) and may
     * therefore hold unsaved edits; this is the disk-side reference the editor
     * uses as its dirty baseline. Without the split, a remount with the handoff
     * text would label unsaved edits "clean" (dirty dot off, Save disabled, close
     * guard silent) — the exact silent-loss path the handoff exists to avoid.
     */
    baseline?: string;
    /**
     * The remote VERSION this buffer was loaded from / last saved to.
     *
     * Sent back on save as an optimistic lock: the Host refuses the write when the
     * remote file has a different mtime (or size), because that means a person or
     * an agent wrote it after this buffer was read and saving would destroy their
     * work with a cheerful "saved". Kept here rather than in the editor because it
     * must survive a surface handoff and a tab switch.
     *
     * `undefined` means NO baseline (a file created by this session, or a write
     * whose post-save stat failed): the save then goes through unguarded, exactly
     * as before this feature — the guard protects a known history, it must never
     * invent one.
     */
    remoteMtime?: number;
    /** Size that belonged to `remoteMtime` (the second half of the same baseline). */
    remoteSize?: number;
    /**
     * Set when a save was REFUSED because the remote file moved on, carrying what
     * is there now. The pane turns this into an offer — overwrite / reload / see
     * the difference — instead of a red toast the user cannot act on.
     */
    conflict?: {
        mtime: number | null;
        size: number | null;
    };
    dirty: boolean;
    saving: boolean;
    binary: boolean;
    truncated: boolean;
    image: boolean;
    markdown: boolean;
    html: boolean;
    /** Preview vs source for markdown/html. */
    preview: boolean;
    /** Staged side for a diff. */
    staged: boolean;
    /** Untracked files diff against an empty left side. */
    untracked: boolean;
    /** Set for a commit drill-down: the diff compares `ref^` with `ref`. */
    ref?: string;
    /**
     * 重命名/复制差异的旧路径（commit diff 与暂存 diff，S-22）。
     *
     * `openCommitFile` 的首次加载把它一起交给 `loadCommitFileDiff`（两个路径一起
     * `git show -M` 才能把 rename 配对），但 `reloadTab` 是另一个调用点：不存进 tab，
     * 重载（工具栏 ⟳ / 断线恢复的批量 reload）就只会拿新路径去问 git，rename 立刻
     * 退化成「整篇新增」。
     */
    origPath?: string;
    /**
     * 仓库根（S-24）：diff 标签创建时所属 git 仓库的根，之后不再随
     * `state.repoRoot`（RepoPicker 的当前选择）漂移。`reloadTab` 的 git diff
     * 分支与 DiffView 的 hunk 写操作都按它读/写；没有它，A 仓打开的 diff 在
     * 切到 B 仓后会被 B 根重新读取、A 的补丁可能打进 B 仓。仅 git diff 标签
     * （`openDiff` / `openCommitFile`）设置；会话账本 diff 用 `sessionDiff.root`
     * 的独立路径，本字段留空；文件标签也没有（其 `fullPath` 本就是绝对的）。
     */
    repoRoot?: string;
    /** 1-based line to reveal after load (a content-search hit). */
    line?: number;
    /**
     * Bumped on every reveal request. The line number alone cannot re-trigger a
     * jump to the line the caret is already on.
     */
    lineNonce?: number;
    /**
     * 「本会话改了什么」的行标记（来自会话改动数据层，见 `vsc/change-marks.ts`）。
     * `undefined` = 这个 tab 根本没有改动数据（编辑器连 gutter 都不会多装一栏）。
     */
    changeSet?: ChangeSet | null;
    /** 最近一次跳到的改动点在 `changeSet.hunks` 里的下标（0-based）；`<0` = 还没跳过。 */
    activeHunk?: number;
    /** 编辑器报告文档已与 `changeSet` 脱钩（用户敲过字），上层该重新拉数据。 */
    changeStale?: boolean;
    /**
     * 这批改动标记的建立时刻（`Date.now()`，`applyChangeSet` 写入）。
     *
     * 面板的轮询用它和 `RemoteChangesSummary.at` 比先后：标记比列表新时（保存/撤销
     * 刚重读过），那份更早的列表不能证明标记过期（见 `changes/staleness.ts`）。
     */
    changeSetAt?: number;
    /** 改动点跳转目标行（1-based）。与 `line` 分开，两条跳转链路互不干扰。 */
    revealHunkLine?: number;
    /** 改动点跳转的 nonce，语义同 `lineNonce`。 */
    revealHunkNonce?: number;
    /**
     * 「会话改动」面板那一行的只读 diff（不是 git 工作区 diff）。
     *
     * 有它 = 这一页是账本轮次的比较：两栏都只读（改前是还原出来的基线、改后是远端
     * 当前内容），没有 hunk 暂存/撤销，重新载入走账本而不是 `git diff`。`reloadTab`
     * 与 `saveTargetOf` 都按它分流。
     */
    sessionDiff?: {
        sessionId: string;
        alias: string;
        /** 会话账本的仓库根（`git apply -R` 的目标目录，也是仓库目录的答案）。 */
        root: string;
        /** 面板显示路径（标签条与 diff 头用它，不参与任何写操作）。 */
        display: string;
    };
    /**
     * 重读（`reloadTab`）成功后递增的 nonce。
     *
     * 它存在的唯一理由：`CodeEditor` 的 `initial` **只在挂载时读一次**，所以
     * "远端内容变了" 必须靠**重挂**才能进到编辑器缓冲区（详见 `reloadTab` 的注释）。
     * `EditorPane` 把它拼进 `key`，这里的每次递增就是一次重挂。
     */
    reloadNonce?: number;
    diff: DiffPayload | undefined;
    model: DiffModel | undefined;
    view: 'split' | 'before' | 'after';
}
export interface HeadInfo {
    branch: string;
    detached: boolean;
    ahead: number;
    behind: number;
}
/** 一次成功块撤销的待重做记录（store 单槽，见 `State.lastBlockUndo`）。 */
export interface BlockUndoRecord {
    /** 撤销时所在的标签页；重做只对同一标签页可用（与 `undoContext` 的按页发布对齐）。 */
    tabId: string;
    /** 该标签页的文件远端绝对路径（与 `tabId` 一起核对，防标签页身份漂移）。 */
    path: string;
    /** 被反向应用回去的那块正向补丁原文；重做时以正向 apply 重放它。 */
    patch: string;
    /** 撤销时的行锚点；重做成功后把光标送回同一处。 */
    line: number;
    /** 撤销坐标快照（与 `undoContext()` 同源字段：会话/绑定/主机/仓库根/轴/轮次）。 */
    origin: UndoContext;
}
/** The sidebar rail destinations. */
export type RailView = 'explorer' | 'search' | 'scm' | 'history' | 'editor' | 'terminal' | 'ports' | 'monitor' | 'workspaces' | 'workbench';
/** One "search this folder" request coming from the tree. */
export interface SearchRequest {
    /** Monotonic id so a repeated request still re-triggers the view. */
    id: number;
    mode: 'name' | 'content';
    /** Pre-filled query (usually empty). */
    query: string;
    /** Absolute remote directory the search is scoped to. */
    scope: string;
}
/** One "show this folder in the explorer tree" request. */
export interface RevealRequest {
    /** Monotonic id so asking for the same folder twice still re-triggers. */
    id: number;
    /** Absolute remote path to expand and scroll to. */
    path: string;
    /**
     * Whether `path` names a FILE rather than a directory.
     *
     * The tree can only EXPAND directories, so for a file the chain stops at its
     * parent and the row that gets scrolled to (and selected) is the file itself.
     * Defaulting to a directory keeps every existing caller — a search hit, a
     * terminal path click — exactly as it was.
     */
    kind: 'dir' | 'file';
}
/** One "open a terminal here" request. */
export interface TerminalRequest {
    /** Monotonic id so the same folder can be opened twice. */
    id: number;
    /**
     * Host alias the directory lives on.
     *
     * Carried explicitly, and NOT taken from the terminal panel's own last-used
     * host: the panel remembers whatever host the user ran a shell on last, so a
     * menu action on a workspace bound elsewhere opened the shell on the WRONG
     * machine — the `cd` then failed with "No such file or directory" for a path
     * that exists perfectly well on its own host.
     */
    alias: string;
    /** Absolute remote directory the fresh shell should `cd` into. */
    dir: string;
}
/** One "show this commit in the history rail" request. */
export interface CommitFocusRequest {
    /** Monotonic id so selecting the same commit twice still re-triggers. */
    id: number;
    hash: string;
}
/** Stored repository sub-directory for one binding ('' = the workspace root). */
export declare function readRepoSubdir(workspaceId: string): string;
/** Everything a view can read, plus the actions. */
export interface ExplorerValue {
    ctx: Context | undefined;
    t: (key: string) => string;
    lang: Lang;
    ready: boolean;
    error: string | undefined;
    hosts: RemoteHostSummary[];
    workspaces: RemoteWorkspaceBinding[];
    routing: RemoteRoutingStatus;
    workspaceId: string;
    workspace: RemoteWorkspaceBinding | undefined;
    /** Binding id → materialized local alias dir (the session↔binding gate). */
    aliasPaths: Record<string, string>;
    alias: string;
    /** Remote workspace root (absolute) — the primary root. */
    root: string;
    /** All remote roots of the current binding, primary first. */
    roots: RemoteRootRef[];
    /** Enclosing git repository root, when the binding is inside one. */
    repoRoot: string | undefined;
    /** Workspace-relative directory git runs in ('' = the workspace root). */
    repoSubdir: string;
    /** Absolute directory git runs in (choice root + repoSubdir). */
    repoWorkdir: string;
    /** Root owning the current repository choice. */
    repoRootId: string;
    /** Active SCM browsing root (override, else session root, else primary). */
    scmRoot: RemoteRootRef;
    /** Point the picker/SCM browsing at another root of the workspace. */
    setScmRoot: (rootId: string) => void;
    repoMissing: boolean;
    status: GitStatusDetail | undefined;
    buckets: StatusBuckets;
    marks: TreeMarks;
    head: HeadInfo | undefined;
    gitBusy: boolean;
    gitError: string | undefined;
    /** The painted git slice is a cached one; a background refresh is running. */
    gitCached: boolean;
    /** Effective per-git-command budget (ms), for the loading hint. */
    gitDeadlineMs: number;
    tabs: EditorTab[];
    activeTab: EditorTab | undefined;
    activeTabId: string | undefined;
    /** 最近一次块级撤销的待重做记录（信息栏「重做」按钮的判据；见 `State.lastBlockUndo`）。 */
    lastBlockUndo: BlockUndoRecord | undefined;
    revision: number;
    /** Effective editor mount: the floating window wins over the base surface. */
    editorSurface: EditorSurface;
    floatOpen: boolean;
    floatAvailable: boolean;
    view: RailView;
    searchRequest: SearchRequest | undefined;
    /** Pending "show this folder in the tree" request (consumed by the explorer). */
    revealRequest: RevealRequest | undefined;
    /** Pending "open a terminal here" request (consumed by the terminal panel). */
    terminalRequest: TerminalRequest | undefined;
    /** Pending "select this commit in the history rail" request. */
    commitFocus: CommitFocusRequest | undefined;
    setView: (view: RailView) => void;
    /** Switch to the search panel (optionally scoped to a folder) — the tree's
        "find in folder" entry point. */
    requestSearch: (request: {
        mode: 'name' | 'content';
        query?: string;
        scope: string;
    }) => void;
    /**
     * Show one remote directory in the explorer: switch to it, expand the folder
     * and its ancestors, then scroll its row into view. Raised by the search
     * results' "open containing folder" entry.
     */
    revealInExplorer: (dir: string) => void;
    /**
     * Show one remote FILE in the explorer: expand its parent chain, then scroll
     * to, select and focus the FILE's own row. Raised by the editor tab's
     * "open containing folder" entry.
     */
    revealFileInExplorer: (file: string) => void;
    /**
     * Open a fresh terminal tab whose shell `cd`s into `dir`. Raised by the
     * search results' "open in terminal" entry.
     */
    openTerminalAt: (dir: string) => void;
    /** Open the history rail with this commit selected (blame / file history). */
    focusCommit: (hash: string) => void;
    /**
     * The USER's pick — the workspace dropdowns and the wizard's "open files".
     *
     * Only this entry point records a choice: it is what lets a pending follow
     * know the user has taken over. Switches the plugin makes on its own (opening
     * a file that lives in another binding, the follow itself) go through the
     * store's internal auto path instead and never claim to be a choice.
     */
    selectWorkspace: (id: string) => void;
    /** Point git at a directory inside the workspace (repositories often live in
        a subdirectory of the binding rather than at its root). */
    setRepoSubdir: (subdir: string) => Promise<void>;
    /** Repositories found under the workspace root, as workspace-relative dirs. */
    discoverRepos: () => Promise<string[]>;
    refreshAll: () => Promise<void>;
    /**
     * Re-read git for the binding on screen.
     *
     * `join` shares a read that is already in flight — the right contract for an
     * automatic refresh, since a second walk of the same repository answers
     * exactly the same question. `fresh` (the default) waits for a running read
     * and then reads again: the answer must include whatever the caller just
     * wrote.
     */
    refreshGit: (mode?: 'join' | 'fresh') => Promise<void>;
    afterWrite: () => Promise<void>;
    /**
     * Stage / unstage paths: the row moves at once, and ONE path-limited status
     * confirms it (no repository-wide status, no extras — see `stageOptimistic`).
     */
    stageOptimistic: (paths: readonly string[], staged: boolean) => Promise<void>;
    /** Expanded untracked directory rows: directory path → the rows under it. */
    untrackedDirs: DirExpansions;
    /** Expand / collapse one untracked directory row (one path-limited status). */
    toggleUntrackedDir: (dirPath: string) => Promise<void>;
    openFile: (fullPath: string, options?: {
        line?: number;
    }) => void;
    /**
     * 「在悬浮编辑器中打开」：把编辑器整体浮出，再打开这个文件。
     *
     * 先捕获当前编辑器缓冲区再切表面（见 `captureLiveBuffer`）：主界面里没保存
     * 的编辑不会因为这次切换丢掉。
     */
    openInFloatEditor: (fullPath: string, options?: {
        line?: number;
    }) => void;
    /** 同上，只是打开的是工作区 diff（SCM 更改列表的悬浮入口）。 */
    openDiffInFloatEditor: (rel: string, staged: boolean, untracked?: boolean) => void;
    /** 把当前编辑器整体浮出（双击会话视图的「远程编辑器」标签）。 */
    openFloatingEditor: () => void;
    /** 停靠回主界面（底层的中心视图或侧栏表面）。 */
    dockFloatingEditor: () => void;
    /**
     * Show the SAME editor in the conversation-view tab (full width).
     *
     * The docked sidebar pane is the default seat; the centre tab is an optional
     * second seat for the same buffer. Flipping the surface unmounts one mount and
     * mounts the other, so the live buffer is captured first (see
     * `captureLiveBuffer`).
     */
    openEditorInCenter: () => void;
    /** Dock the editor back into the sidebar (the reverse of `openEditorInCenter`). */
    dockEditorSidebar: () => void;
    openDiff: (rel: string, staged: boolean, untracked?: boolean, origPath?: string) => void;
    openCommitFile: (hash: string, rel: string, origPath?: string) => void;
    activateTab: (id: string) => void;
    closeTab: (id: string) => void;
    updateTab: (id: string, patch: Partial<EditorTab>) => void;
    /** 换一份会话改动标记（`activeHunk` 归零）。 */
    applyChangeSet: (tabId: string, set: ChangeSet | null) => void;
    /** 上一个 / 下一个改动点（绕回），返回目标行号并驱动编辑器跳过去。 */
    gotoChange: (tabId: string, dir: 1 | -1) => number | undefined;
    /** 编辑器报告文档已脱钩：标记作废，等上层重新拉数据。 */
    markChangeStale: (tabId: string) => void;
    /**
     * 撤销本会话在某个文件里的一处改动（悬浮按钮那一动作；`mark` 来自
     * `changeSet.marks`，`hunk` 是 `patches` 的下标）。
     */
    undoChange: (tabId: string, mark: ChangeMark) => Promise<void>;
    /**
     * 重做最近一次块级撤销（信息栏「重做」；正向重放被撤销的那块补丁）。
     * 只认 `lastBlockUndo` 里绑在该标签页上的那一份，过门禁后才发远端写。
     */
    redoChange: (tabId: string) => Promise<void>;
    /**
     * 撤销本会话对某个文件的**全部**改动（改动面板那一行的动作）。
     *
     * @returns 远端是否真的写了（`false` = 被某道门拒了，文件未变）。
     */
    revertFileChanges: (target: RevertFileTarget) => Promise<boolean>;
    /**
     * Write one file tab back to the remote host.
     * @returns true only when the write really succeeded — the caller uses it to
     *   advance the editor's dirty baseline (see `CodeEditorHandle.markSaved`).
     */
    saveTab: (id: string, content: string, options?: {
        force?: boolean;
    }) => Promise<boolean>;
    /**
     * Forget the pending save-conflict banner for one tab (the user dismissed it).
     *
     * The buffer and the dirty flag are untouched: dismissing only hides the
     * offer, it never decides anything on the user's behalf.
     */
    dismissConflict: (id: string) => void;
    reloadTab: (id: string, options?: ReloadOptions) => Promise<ReloadOutcome>;
    info: (text: string) => void;
    fail: (text: string) => void;
}
/** Subscribe to the explorer store. */
export declare function useExplorer(): ExplorerValue;
/**
 * Shallow equality for selector results — one level deep, `Object.is` per field.
 *
 * Selectors naturally build a fresh `{ repoRoot, head, … }` object out of the
 * snapshot, and a plain `Object.is` would then see a new reference on every
 * publish and repaint the panel anyway (defeating the whole point). Passing this
 * as `equal` compares the FIELDS, so "the snapshot was rebuilt but none of the
 * fields I read changed" answers `true` and the previous value (and render) is
 * kept. Arrays are compared as objects, i.e. by index.
 *
 * Shallow is deliberate: every selected field is either a primitive or a
 * REFERENCE the store already owns (`status`, `buckets`, `tabs`, `untrackedDirs`
 * …). Comparing those by reference is a real value check — the store only
 * replaces them when they actually change.
 */
export declare function shallowEqual(a: unknown, b: unknown): boolean;
/**
 * Subscribe to ONE slice of the explorer store.
 *
 * Why this exists: `useExplorer()` hands out the whole `ExplorerValue`, and
 * every `publish()` builds a NEW snapshot object — so every subscriber repaints
 * on every mutation, including mutations its panel does not read (a save bumps
 * the tab array, a git refresh replaces `status`, a rail switch changes `view`).
 * With the panels kept MOUNTED, one publish therefore repainted every panel,
 * and the SCM panel's change list (up to 4000 rows) was rebuilt for a change in
 * an unrelated field.
 *
 * This hook re-renders its component ONLY when the selected value changes:
 *  - `publish()` still notifies every listener (that is how the store stays a
 *    single source of truth), but React asks this hook for a fresh value and
 *    `Object.is`-compares it with the last rendered one; equal means no render;
 *  - the selector runs at most once per (snapshot, selector) pair, and its
 *    result is kept in a per-hook cache, so an equal result keeps the PREVIOUS
 *    reference (downstream `useMemo`s keyed on it stay valid).
 *
 * Constraints, all from `useSyncExternalStore`:
 *  - the value returned for an UNCHANGED snapshot must be stable. This hook
 *    guarantees it (cache keyed on the snapshot identity), which is also why a
 *    selector may safely return a fresh object — with `shallowEqual` it is
 *    compared and the old reference is kept, and without `equal` it is cached
 *    and only recomputed when the snapshot itself changes;
 *  - `selector` must be PURE and should read only the snapshot. It may be an
 *    inline arrow (the hook tracks its identity, so a selector that closes over
 *    props is recomputed when it changes), but a module-level selector is
 *    cheaper: its identity is stable, so between publishes the cache answers
 *    without running it at all;
 *  - `selector` must not mutate the snapshot.
 *
 * @param selector - pure read of the fields this component needs.
 * @param equal - comparison used to decide whether the new selection is the
 *   same value; defaults to `Object.is`. Pass `shallowEqual` for object slices.
 */
export declare function useExplorerSelector<T>(selector: (snapshot: ExplorerValue) => T, equal?: (a: T, b: T) => boolean): T;
/** The repo-relative path of an absolute remote path ('' when outside). */
export declare function repoRelative(repoRoot: string | undefined, fullPath: string): string;
/** A binding's roots with the legacy single-path fallback (pre-roots records and fakes). */
export declare function bindingRoots(binding: RemoteWorkspaceBinding): RemoteRootRef[];
export declare function sessionMatchesBinding(routing: Pick<RemoteRoutingStatus, 'aliasPaths' | 'aliasRoots'>, workspace: RemoteWorkspaceBinding | undefined, sessionWorkspacePath: string | undefined): boolean;
/**
 * Decode a persisted repo choice. New writes encode `rootId:subDir` so a
 * choice survives roots being added around it; legacy plain subdirs decode
 * as the primary root (their historical meaning).
 */
export declare function decodeRepoChoice(binding: RemoteWorkspaceBinding | undefined, encoded: string): {
    root: RemoteRootRef;
    subdir: string;
};
/**
 * Canonical encoded repo choice. The primary root keeps the legacy bare
 * subdir spelling (so single-root bindings store byte-identical values to
 * before multi-root existed); only non-primary roots carry the prefix.
 */
export declare function encodeRepoChoice(rootId: string, subdir: string): string;
/**
 * The root a session alias path belongs to: the root whose materialized
 * alias dir equals or contains it. Host-local spelling comparison mirrors
 * composer.sameLocalDir (separators + case normalized).
 */
export declare function rootForSessionAliasPath(roots: readonly RemoteRootRef[], aliasRootsForBinding: Record<string, string> | undefined, sessionAliasPath: string | undefined): RemoteRootRef | undefined;
/** Active SCM browsing root: manual override, else the session's root, else primary. */
export declare function activeScmRoot(binding: RemoteWorkspaceBinding | undefined, sessionAliasPath: string | undefined, aliasRootsForBinding: Record<string, string> | undefined, override: string | undefined): RemoteRootRef;
/** Install the context and load hosts/workspaces once per page. */
export declare function bootstrap(ctx: Context): void;
export declare function refreshAll(): Promise<void>;
/**
 * Reopen the file tabs this browser had for the current workspace.
 *
 * Runs once per page load, for the CURRENT workspace only: switching workspaces
 * keeps its existing contract (the strip is cleared and the user is told so
 * first), and re-running this on every `refreshAll` would fight that clear
 * rather than complement it.
 *
 * A tab that no longer loads (deleted, renamed, no permission) is dropped and
 * COUNTED — silently restoring "6 of 9" would leave the user looking for three
 * tabs they think they had.
 *
 * Only PATHS are restored. Caret and scroll position are not persisted: the
 * README's privacy stance is "paths only, never content", and a caret stored
 * weeks ago would point into a file that has since changed.
 */
export declare function restoreStoredTabs(): void;
/** Switch the sidebar panel (persisted across reloads). */
export declare function setView(view: RailView): void;
/** One-shot request from the explorer: "search this folder". */
export declare function requestSearch(request: {
    mode: 'name' | 'content';
    query?: string;
    scope: string;
}): void;
/**
 * Show one remote directory in the explorer.
 *
 * Two stages, because the tree is lazily loaded: this raises the request and
 * switches the panel, and the explorer itself expands the ancestors (loading
 * each level) and scrolls the row into view — it is the only place that knows
 * which directories are currently expanded.
 *
 * @param dir - absolute remote DIRECTORY (a file's parent for a file hit).
 */
export declare function revealInExplorer(dir: string): void;
/**
 * Show one remote FILE in the explorer: expand its parent chain and land on the
 * file's own row.
 *
 * Distinct from {@link revealInExplorer} because the tree expands DIRECTORIES:
 * handing a file to the directory path expanded its parent and then scrolled the
 * PARENT's row into view, which left the file below the fold — the row the user
 * asked for was the one thing not on screen.
 *
 * @param file - absolute remote path of the file to select and focus.
 */
export declare function revealFileInExplorer(file: string): void;
/** Outcome of one terminal path click (see `jumpToTerminalPath`). */
export type TerminalPathJump = 'revealed' | 'missing' | 'outside' | 'blocked';
/**
 * Jump from a path printed in the TERMINAL to that folder in the directory tree
 * (Ctrl+Click in the terminal; the wiring lives in `XTerm`/`TerminalView`).
 *
 * The token is only text, so the absolute path is decided by a short candidate
 * chain (`vsc/terminal-links.ts`) and then CONFIRMED against the host: the first
 * candidate that exists wins, and its directory (the path itself for a folder,
 * its parent for a file) is revealed in the tree. A hit outside every binding on
 * that host is reported instead of silently jumping somewhere unrelated — the
 * tree can only show what a binding covers.
 *
 * @param alias - host the terminal TAB is connected to (not the panel's host
 *   picker: a tab can outlive a picker change).
 * @param token - the path as printed in the terminal.
 * @param hints - shell cwd (OSC 7) and remote home, for relative/`~` tokens.
 */
export declare function jumpToTerminalPath(alias: string, token: string, hints?: {
    home?: string;
    cwd?: string;
}): Promise<TerminalPathJump>;
/**
 * Open a fresh terminal tab whose shell lands in `dir` — on the CURRENT
 * workspace's host.
 *
 * The terminal panel consumes the request (it owns the tabs) and the shell gets
 * a quoted `cd` once its PTY reports ready — the host's terminal route has no
 * "start in this directory" parameter, so a typed command is the honest way.
 *
 * The alias travels IN the request. The panel otherwise opens new tabs on the
 * host it last used, which put the shell on a different machine than the path
 * belongs to and made the `cd` fail with "No such file or directory".
 *
 * @param dir - absolute remote directory.
 */
export declare function openTerminalAt(dir: string): void;
/**
 * Open the history rail and select one commit.
 *
 * Blame cells and the file-history menu only know a hash; the history panel owns
 * the list and the detail pane, so the selection travels as a request (the same
 * pattern as `revealInExplorer` / `openTerminalAt`).
 */
export declare function focusCommit(hash: string): void;
/**
 * Select the binding every view works against — the USER's choice.
 *
 * This is the entry point the snapshot hands to the views (`ExplorerValue.
 * selectWorkspace`), so every dropdown and the workspace wizard land here. It
 * records the pick for the session on screen, which is what stops a follow that
 * has not resolved yet from undoing it.
 */
export declare function selectWorkspace(id: string): void;
/**
 * Register the session every follow call is about.
 *
 * Called by the surfaces that know which session is on screen. Clearing it is a
 * real state — "no session on screen" — and every consumer then answers "not
 * this session" instead of guessing.
 */
export declare function setFollowSession(sessionId: string | undefined): void;
/**
 * Point the workspace selector (and with it the tree, the editor's dropdown and
 * the git panel) at the binding the registered session works in.
 *
 * The user's complaint this exists for: opening a session in one remote
 * workspace showed the sidebar on another — the selector kept whatever
 * localStorage held (or the FIRST binding, on a fresh profile), and a click in
 * the change panel matched its binding by alias alone, which is ambiguous as
 * soon as one host carries two workspaces under one alias).
 *
 * Resolution order, strongest evidence first (all of it inside
 * `planWorkspaceFollow`, so the policy has exactly one home):
 *  1. `workspacePath` — the host's own workspace membership for the session,
 *     which IS the alias dir of exactly one binding;
 *  2. `alias` + `remoteRoot` — what the change panel holds once it has a
 *     summary (`bindingForRemoteFile`), which disambiguates by REMOTE path;
 *  3. the session's own cwd, asked of the host (`api.sessionCwd`) — the only
 *     source available BEFORE the panel's first successful scan, which is
 *     precisely the state that used to send a foreign repository directory.
 *
 * Idempotent and re-entrant by construction:
 *  - once the session has been followed, later calls answer the recorded
 *    binding without touching the network, so a manual pick stands;
 *  - a pick the USER made before anything resolved stands just the same (see
 *    `manualPickSession`), so the retry can never undo an explicit choice;
 *  - while a resolution is in flight, concurrent callers share that one
 *    promise (the sidebar and the panel both trigger this);
 *  - an answer that arrives after the session changed is discarded.
 *
 * Called with no evidence at all it does nothing rather than guessing: an
 * unknown session must never move the selection, and must never fall back to
 * "the first binding".
 *
 * @returns the binding id that was selected, or `undefined` when nothing moved.
 */
export declare function followSessionWorkspace(options?: {
    /** The session the caller's evidence belongs to; defaults to the registered one. */
    sessionId?: string | undefined;
    /** The session's host workspace path (the local alias dir), when known. */
    workspacePath?: string | undefined;
    /** Host alias the session is routed to, when known. */
    alias?: string | undefined;
    /** Absolute remote root of the session's workspace, when known. */
    remoteRoot?: string | undefined;
}): Promise<string | undefined>;
/**
 * Whether the views' CURRENT selection is the binding resolved for the followed
 * session. `false` whenever that cannot be proven (no session, nothing resolved
 * yet, or a manual pick moved the selection elsewhere) — see
 * `selectionIsSessionBinding`, which owns the comparison.
 */
export declare function workspaceMatchesSession(): boolean;
/**
 * The repository sub-directory to hand the host for one session, or `''` when
 * the selection cannot be proven to be that session's binding.
 *
 * `''` is not "no answer": it tells the host to use the SESSION ROOT (and its
 * own unique-candidate probe), which is the only correct instruction when the
 * caller cannot name the session's repository. Sending the selected binding's
 * directory instead is what produced the reported loop — the host ran `cd` on
 * `session root + another workspace's subdir`, answered `session directory is
 * missing on the host` (exit 90), the panel lost its summary and asked again
 * three seconds later, forever.
 *
 * @param sessionId - the session the caller is about to ask the host about.
 *   Omitted, the registered session is used; given, a registration that is
 *   about a DIFFERENT session answers `''` — a panel listing one conversation
 *   must never describe another one's repository.
 */
export declare function sessionRepoSubdir(sessionId?: string | undefined): string;
/** The binding id the views are on (the dropdown/tree's answer), plain read. */
export declare function selectedWorkspaceId(): string;
/**
 * Snapshot of the editor tabs, for non-React callers (the local gates).
 *
 * Same shape as `selectedWorkspaceId` / `gitState`: a plain read so a script can
 * assert what the store actually holds without rendering a component.
 */
export declare function editorTabs(): readonly EditorTab[];
/**
 * The active tab's id.
 *
 * A plain getter rather than a hook, for the same reason `editorTabs` is one:
 * the restore path lives outside React, and the gates that verify it need to see
 * what the strip would consider current without mounting a component.
 */
export declare function activeEditorTabId(): string | undefined;
/**
 * Point git at a directory inside the workspace. Repositories often live in a
 * sub-directory of the binding (`/srv/app` holding `/srv/app/web/.git`), and
 * git only answers for the directory it is run in, so the choice is persisted
 * per binding and re-resolved on every refresh.
 */
/** Point the SCM browsing root at another root of the workspace (choice unchanged until a pick). */
export declare function setScmRoot(rootId: string): void;
/** Record the followed session's alias-spelled cwd (drives SCM root following). */
export declare function setSessionAliasPath(path: string | undefined): void;
export declare function setRepoSubdir(subdir: string): Promise<void>;
/** Repositories found under the workspace root (workspace-relative, root first). */
export declare function discoverRepos(): Promise<string[]>;
/**
 * Re-read git for the binding on screen.
 *
 * Reads go through `scm/read-queue.ts`, keyed by (binding, repository directory):
 * `join` shares a read that is already in flight — an automatic refresh has no
 * reason to duplicate a walk — while `fresh` waits for it and then reads again,
 * because the caller just wrote something and the answer must include it. Either
 * mode never runs two walks of the same repository at once, which is what lets a
 * background refresh and the ⟳ button coexist instead of racing.
 *
 * The answer is cached under the key the read STARTED with (even when the user
 * has already switched away: the walk is paid for either way, and the cache is
 * what makes the next visit instant) and repaints only while it is still that
 * binding's latest read.
 *
 * @param mode - `fresh` (default) never reuses a read that started before the
 *   call; `join` shares a running one (workspace switches, bootstrap).
 */
export declare function refreshGit(mode?: 'join' | 'fresh'): Promise<void>;
/** Refresh everything a working-tree change can invalidate. */
export declare function afterWrite(): Promise<void>;
/**
 * The connection came back: re-read everything a disconnect froze.
 *
 * `revision` is what makes the explorer re-list the root and every expanded
 * directory (the cached rows may predate the drop), and the git refresh updates
 * the status marks they are drawn with. Clean editor tabs are reloaded by the
 * caller (it owns the tab list); dirty ones must be left to the user.
 */
export declare function refreshAfterReconnect(): void;
/** The repository the SCM panel is pointed at, or undefined when none. */
export declare function scmTarget(): {
    alias: string;
    root: string;
} | undefined;
/**
 * Read-only view of the git slice, for callers that do not render.
 *
 * The UI reads the same values through `useExplorer()`; this getter exists
 * for callers outside render: the local gates (which drive this module in
 * node with nothing mounted — they need to observe the switch, the cached
 * flag and what a failed read left behind) and `ScmPanel`'s refresh stamp
 * (its selector snapshot predates the refresh it just ran, so only a live
 * read can say whether that refresh actually succeeded). It hands out
 * primitives only, so no caller can mutate the store through it.
 */
export declare function gitState(): {
    workspaceId: string;
    repoRoot: string | undefined;
    repoSubdir: string;
    changes: number;
    gitBusy: boolean;
    gitCached: boolean;
    gitError: string | undefined;
    repoMissing: boolean;
};
/**
 * Move paths between the index and the worktree halves of the LOCAL status
 * model — the optimistic update, its rollback, and the correction the probe
 * asks for all land here.
 *
 * Pure model work: no command is issued, nothing but `status` is republished,
 * and the explorer's revision is left alone (staging does not change the remote
 * tree, so re-listing directories over SFTP would be pure waste). The paths are
 * also remembered so a full status read that started BEFORE this change cannot
 * undo it (see `applyStageOverrides`).
 */
export declare function applyLocalStage(paths: readonly string[], staged: boolean): void;
/**
 * Stage / unstage paths with instant local feedback and ONE cheap check.
 *
 * The reported problem: `+` on one file in a large repository fired four
 * repository-wide git commands (the `git add`, a full `git status`, and the
 * three extras loaders), so the click cost minutes and locked the panel. Here
 * the row moves immediately in the local model, the real verb goes out at once,
 * and a single path-limited `git status -- <paths>` (cost independent of the
 * repository size) confirms it — rolling the row back and telling the user when
 * the repository disagrees.
 *
 * Resolves when the verification is in; rejects when the git verb itself failed
 * (the caller reports that error).
 */
export declare function stageOptimistic(paths: readonly string[], staged: boolean): Promise<void>;
/**
 * Expand or collapse one untracked DIRECTORY row.
 *
 * `-u normal` collapses an untracked directory into a single `dir/` row, so its
 * contents are invisible. Expanding costs exactly ONE path-limited
 * `git status -uall -- <dir>/` — never a repository-wide status, never the
 * extras — and the rows it answers with are shown under the directory row.
 * Collapsing costs nothing at all.
 *
 * The expansions are pruned against every status the panel adopts, so a
 * directory that gets staged or deleted takes its rows with it (see
 * `scm/untracked-dirs.ts`).
 *
 * @param dirPath - the directory row's repo-relative path (with its `/`).
 */
export declare function toggleUntrackedDir(dirPath: string): Promise<void>;
/**
 * Drop just-deleted paths from the expanded-directory rows (D6-N1).
 *
 * Deleting an untracked child from the panel (`discard`, delete-untracked,
 * discard-all) leaves the directory row itself untracked, so the
 * status-adoption prune keeps the whole expansion — deleted child included,
 * still clickable, still staging/failing against a file that is gone. The
 * delete already succeeded when this runs, so the rows go with it at once;
 * the next status adoption then has nothing stale left to keep.
 */
export declare function dropUntrackedDirPaths(paths: readonly string[]): void;
/**
 * Hard settle deadline for ONE queued git read (`scm/read-queue.ts`).
 *
 * A read that never settles would keep its key reserved forever: later `join`
 * calls reuse the dead promise, `fresh` callers wait for it, and the busy flag
 * stays up — one hung host call would freeze that key for the rest of the page
 * (the pre-cache code could always re-read, so this is the one regression a
 * shared flight introduces). The bound is generous on purpose: the status read
 * issues its probe and then its two loaders SEQUENTIALLY, so twice the padded
 * per-round-trip deadline plus slack is "stuck", not "slow". It is derived from
 * `gitDeadlineMs()` so a change to the S-14 allowance stays consistent.
 *
 * Exported because the panels own their own queues (SCM side lists, history log)
 * and must pass the same bound — a queue without one is a permanent lock waiting
 * for a host hiccup.
 */
export declare function gitReadSettleMs(): number;
/** Open (or focus) a remote file in the editor tab strip. */
export declare function openFile(fullPath: string, options?: {
    line?: number;
}): void;
/**
 * 会话改动面板点行时，把「已经开着」的标签页按远端当前内容重读一次。
 *
 * 为什么必须重读：`openFile` 对已存在的标签页只**聚焦 + 改跳转行**（第二次搜索命中
 * 同一文件就是这个语义，不能变成重新加载）。但改动标记的行号是 Host 拿**远端当前
 * 内容**算出来的，而缓冲区还是这个标签页当初打开时的那份 —— 文件在编辑器里开着的
 * 期间 agent 又改了它，屏幕上就会拿新行号去画旧文本：标记整体错位，而编辑器自己
 * 不知道（`changeStale` 只由本地输入触发）。
 *
 * ORDER IS LOAD-BEARING：调用方必须**先重读、再画标记**（见 `ChangesDock.attachMarks`），
 * 反过来会短暂地把新行号画在旧缓冲区上。
 *
 * 三条护栏：
 * - 未保存编辑**拒绝重读**：那是用远端内容盖掉用户正在写的东西，与撤销路径同一套规矩；
 * - 首次读取还没落地（`loading`）时不叠第二次读：那次读本来就是当前内容；
 * - 字节预览（图片 / PDF / Office）没有文本缓冲区，重读等价于递增 revision 让预览刷新。
 *
 * @returns `reloaded` = 已按远端内容重读；`unchanged` = 无需重读（首次读取仍在飞）；
 *   `blocked` = 有未保存改动，拒绝重读（调用方不得再画标记）；
 *   `failed` = 远端读失败，缓冲区原样保留（调用方清标记并说明读不到，
 *   不得当作 dirty、更不得谎报 reloaded 后在旧文本上画标记）。
 *   读在飞期间用户输入使其变脏时同样回 `blocked`（M-03，见 `reloadTab` 的快照护栏）。
 */
export declare function reloadOpenedTab(id: string): Promise<'reloaded' | 'unchanged' | 'blocked' | 'failed'>;
/**
 * Binding table for the click interceptor (`remote-file-open.ts`).
 *
 * A plain snapshot read, not a hook: the interceptor runs inside a service
 * method call (no React render), so it needs the current bindings and alias
 * directories synchronously. Unknown/empty state answers empty tables.
 */
export declare function remoteOpenBindings(): {
    bindings: RemoteWorkspaceBinding[];
    aliasPaths: Record<string, string>;
    aliasRoots: Record<string, Record<string, string>>;
};
/**
 * Open one file that belongs to a SPECIFIC remote binding (the click
 * interceptor already resolved it), switching the explorer's selected
 * workspace when the on-screen one differs.
 *
 * @returns true when the click was HANDLED — either the file went to the editor,
 *   or it was deliberately refused with a message (see below); false only when
 *   the binding is unknown, which is the caller's cue to keep the native
 *   preview.
 */
export declare function openRemoteFileInBinding(bindingId: string, remotePath: string, options?: {
    line?: number;
}): boolean;
/**
 * Whether the plugin's own rich editor is the place a remote file click should
 * land (the click interceptor's gate, see `remote-file-open.ts`).
 *
 * True while at least one SEAT exists that can render our editor in this page
 * (see `editor-capability.ts`): the docked sidebar pane is the default seat and
 * the conversation-view tab is the optional second one. "Registered" rather than
 * "currently mounted" on purpose — the panels are lazy/keep-alive, so a fresh
 * page has no mounted pane until the rail visits it, and asking for a mount
 * would send the first click to the host's native preview, which cannot resolve
 * a remote path at all. A host where no seat registers falls back to that native
 * preview, which is the only thing it can do. Unknown bindings are still
 * answered by `openRemoteFileInBinding` returning false.
 */
export declare function isEditorTakeoverActive(): boolean;
/** Open (or focus) a working-tree diff of one repository path. */
export declare function openDiff(rel: string, staged: boolean, untracked?: boolean, origPath?: string): void;
/**
 * Open (or focus) one file of one commit (`ref^` against `ref`).
 *
 * `origPath` is the rename source from the commit's file row / patch header:
 * the two-sided view must diff the OLD path against the NEW one, or git sees
 * two unrelated paths and paints the rename as a whole-file addition.
 */
export declare function openCommitFile(hash: string, rel: string, origPath?: string): void;
export declare function activateTab(id: string): void;
export declare function closeTab(id: string): void;
export declare function updateTab(id: string, next: Partial<EditorTab>): void;
/**
 * Write one tab back to the remote host. @returns true when the burst's LAST
 * write landed.
 *
 * Requests for the SAME tab are serialized (see `SaveSlot`); a request that
 * arrives while one is in flight becomes the single pending write, replacing any
 * earlier pending content. Every caller of that burst — the one that started it
 * and the coalesced-away ones — resolves with the outcome of the write that
 * finally lands: the bytes they asked for are part of the newer buffer the
 * editor held, so "your edit is on disk" stays true (and a burst whose last
 * write failed reports false to all of them).
 */
export declare function saveTab(id: string, content: string, options?: {
    force?: boolean;
}): Promise<boolean>;
/**
 * Drop the pending save-conflict banner for one tab.
 *
 * Hiding the offer is NOT a decision: the buffer stays dirty and the baseline
 * stays untouched, so the next save is guarded exactly as this one was. Only a
 * forced save or a reload can settle a conflict for real — anything else would
 * be deciding for the user which version of their file to keep.
 */
export declare function dismissConflict(id: string): void;
/** Result of one reload attempt (see the snapshot guard in `reloadTab`). */
export type ReloadOutcome = 'reloaded' | 'blocked' | 'stale' | 'missing' | 'failed';
/**
 * Options for `reloadTab`.
 *
 * `allowDirty` is the caller's claim that the user has explicitly confirmed
 * DISCARDING the tab's unsaved buffer (EditorPane's and DiffView's ⟳ confirms).
 * Without it, a tab that is already dirty at entry is refused with `blocked`
 * before any read is issued: the snapshot guard cannot tell a confirmed discard
 * from an edit typed while an earlier awaited write (undo/redo/revert) was in
 * flight (follow-up F1).
 */
export interface ReloadOptions {
    allowDirty?: boolean;
}
/**
 * Re-read one tab (file content or diff payload).
 *
 * A FILE tab's content has to reach the mounted editor through a REMOUNT, which
 * is why the nonce below exists: `CodeEditor` reads its `initial` prop once, on
 * mount (`key` = tab identity), so patching `tab.text` alone leaves the live
 * buffer on the OLD bytes — the screen would show content the remote file no
 * longer has, and the next Ctrl+S would write those stale bytes back, silently
 * undoing whatever changed the file (a hover-revert, a discard, another tool).
 * `EditorPane` folds `reloadNonce` into the editor's `key`; bumping it here is
 * what makes the re-read visible, and the remount restores scroll + caret from
 * the per-tab view state (see `.spike/viewstate-check.mjs`).
 *
 * ORDER IS LOAD-BEARING: text and `dirty` are patched FIRST, the nonce SECOND.
 * The remount reads `initial` from the tab, so a nonce bump that raced ahead of
 * the new text would mount the editor on the old content — exactly the bug this
 * is fixing, only harder to see.
 *
 * GUARD (M-03): the read is followed by a REPLACEMENT of the buffer, so the
 * edit-facing state it was issued from (dirty, text, reloadNonce and the live
 * editor buffer) is snapshotted first, together with a per-tab ticket. If any
 * of those moved while the read was in flight — or a newer reload started — the
 * answer is dropped (`blocked` / `stale`) and the buffer stays as the user left
 * it. A tab that was ALREADY dirty when the reload was requested (the
 * confirmed "discard and reload" path) still reloads: the comparison is
 * snapshot-based, not a bare `dirty` check.
 *
 * ALLOWDIRTY (F1 follow-up): that snapshot cannot tell a confirmed discard
 * from an edit that appeared while an earlier awaited write was in flight
 * (undo/redo/revert call reloadTab only after their write returns). So a tab
 * that is dirty at ENTRY is refused unless the caller passes `allowDirty` —
 * the caller has just obtained the user's confirmation to discard. Only the
 * confirmed ⟳ paths in EditorPane/DiffView may pass it.
 */
export declare function reloadTab(id: string, options?: ReloadOptions): Promise<ReloadOutcome>;
/** Note where the editor pane is mounted (set by the client entry). */
export declare function setEditorSurface(surface: 'center' | 'sidebar'): void;
/**
 * Move the editor into the conversation-view tab (full width).
 *
 * The live buffer is captured BEFORE the surface flips: the flip unmounts the
 * mount that owns it (see `captureLiveBuffer`'s header), and without that
 * handoff the edits typed since the load would disappear. The host tab is then
 * selected so the user actually sees where the editor went.
 */
export declare function openEditorInCenter(): void;
/**
 * Dock the editor back into the sidebar (the reverse of `openEditorInCenter`).
 *
 * The docked pane is the default seat and owns the whole sidebar column, so
 * `revealEditor` switches the rail to the editor page (from whatever view was
 * showing) and the tree stays one click away.
 */
export declare function dockEditorSidebar(): void;
/**
 * Record that the host's frame-wide overlay slot actually rendered the
 * floating window host (see `FloatingEditorWindow`).
 *
 * This is a runtime handshake, not a configuration flag: on a host whose
 * `shell.overlay` slot is missing, the entry never mounts and the menu entries
 * stay disabled instead of opening a surface that cannot paint.
 */
export declare function setFloatEditorAvailable(available: boolean): void;
/**
 * Float the editor in its current state, without opening anything.
 *
 * The entry is a double-click on the shell's 「远程编辑器」 tab (see
 * `float-tab-trigger.ts`): the user is already looking at the editor and wants
 * it out of the layout — no file, no diff, same tabs and buffers.
 *
 * Idempotent: while the editor already floats this does nothing (the window is
 * on screen; a second trigger must not restart it).
 */
export declare function openFloatingEditor(): void;
/**
 * Open one file in the floating editor (file-tree / search / SCM menu action).
 *
 * Order matters twice:
 *   1. the live buffer is captured BEFORE the surface flips (the flip unmounts
 *      the editor that owns it);
 *   2. a second capture runs even when already floating, because opening
 *      another file is a tab switch — the very action that remounts the editor
 *      and would otherwise drop the edits typed in the tab being left.
 * A host whose overlay slot is unavailable gets the file in the normal surface
 * instead (with the reason toasted), so the click is never a dead end.
 */
export declare function openInFloatEditor(fullPath: string, options?: {
    line?: number;
}): void;
/**
 * The floating variant of `openDiff` — the SCM change list's entry.
 *
 * Same handoff order as `openInFloatEditor`; a diff tab has no text buffer of
 * its own, but the file editor that WAS on screen still does.
 */
export declare function openDiffInFloatEditor(rel: string, staged: boolean, untracked?: boolean): void;
/**
 * Dock the editor back onto its base surface (centre conversation view or the
 * sidebar fallback), carrying the live buffer with it.
 */
export declare function dockFloatingEditor(): void;
/**
 * 换一份「本会话改了什么」的标记。
 *
 * `activeHunk` 归零是刻意的：数据换了一份，上一份里"跳到第 3 处"的下标没有任何
 * 意义。0 表示"当前停在第 1 处"（打开这个文件的调用方本来就会把 caret 放到
 * `hunks[0]`），所以紧接着按"下一个"会走到第 2 处，不会把第 1 处跳过。
 */
export declare function applyChangeSet(tabId: string, set: ChangeSet | null): void;
/**
 * 在改动点之间前后移动（到头绕回），返回目标行号（1-based）。
 *
 * `activeHunk` 是 `changeSet.hunks` 的 **0-based 下标**，`<0` / 缺省表示"这批数据
 * 里还没跳过"：第一次向后跳落在第 1 处、向前跳落在最后一处 —— 用户按下快捷键期
 * 待的是"带我去看改动"，而不是"从第 1 处跳到第 2 处、把第 1 处跳过"。
 *
 * 跳转目标顺手写进 tab（`revealHunkLine` + 递增的 `revealHunkNonce`），编辑器通过
 * props 收到后自己选中并滚动；调用方（面板按钮、键盘）只需要调这一个函数。这与
 * 面板里内联的那套步进算法是同一套下标语义，两边混用也不会错位。
 */
export declare function gotoChange(tabId: string, dir: 1 | -1): number | undefined;
/**
 * 编辑器报告"文档已经和改动数据脱钩"（用户敲了字），或面板轮询判定过期。
 *
 * 只打标记、不做别的：本地编辑时标记已在编辑器内部被清空（见
 * `change-marks.ts`）；轮询判定过期时 `EditorPane` 看到这个标志就不再下发
 * `changeSet`，CodeEditor 收到 undefined 后清掉已装标记（审核 SHOULD-5）。
 * 重新拉数据是上层的事，仓库在这一层不发起任何请求。
 */
export declare function markChangeStale(tabId: string): void;
/**
 * 面板拿到新统计后，指出哪些已开标签页的改动标记已经过期。
 *
 * 标记的失效原来只由"本地输入"触发（`markChangeStale` 由编辑器报告），所以远端或
 * 会话继续改同一个文件时，屏幕上那份行号与补丁会一直画着、看起来仍然准确。面板每
 * 3 秒重读一次账本，那份列表就是"这批标记还算不算数"的唯一证据 —— 这里把它翻成
 * 既有那张「位置已过期」标记。
 *
 * 判据是纯函数（`changes/staleness.ts`），这里只负责选出**属于这个会话**的标签页：
 * 换会话后屏幕上可能还留着上一个会话的标记，拿本会话的列表去比对只会误报。
 * **不发起任何远端读**：重新计算是用户点该行时的事。
 *
 * @param sessionId - 面板当前会话。
 * @param files - 这一轮列表的行。
 * @param truncated - 列表自己被文件上限截断（"找不到"不再算证据）。
 * @param listedAt - 这份列表的重算时刻（`RemoteChangesSummary.at`）。
 * @param turnView - 本轮视图；带本轮来源的标记要用它那一份行来判（见实现）。
 */
export declare function syncChangeSetStaleness(sessionId: string, files: readonly RemoteChangedFile[], truncated?: boolean, listedAt?: number, turnView?: RemoteChangesTurnView): void;
/**
 * 「会话改动」面板那一行的 → 只读并排 diff（见 `changes/session-diff.ts`）。
 *
 * 与 `openFile`/`openDiff` 的区别是数据来源：这里读的是会话账本（会话起点为基线），
 * 而 `openDiff` 读的是 git 工作区（索引/HEAD 为基线）。两件事不能互相顶替 ——
 * 工作区里可能有会话开始之前就存在的未提交改动。
 *
 * 结果里的 `notice` 就是面板要显示的那句话（截断 / 二进制 / 读不到 / 已无差异），
 * 打开成功时为 `undefined`。调用方负责把它渲染出来，不要吞掉。
 */
export interface ChangeDiffTarget {
    sessionId: string;
    alias: string;
    /** 会话账本的仓库根（与 `revertFileChanges` 的 `root` 同源）。 */
    root: string;
    /** 远端绝对路径。 */
    path: string;
    /** 面板显示路径（标签条用）。 */
    display: string;
    /** 面板选定的仓库子目录（透传给账本的 `repoSubdir`，可省略）。 */
    repoSubdir?: string;
}
export interface ChangeDiffResult {
    opened: boolean;
    /** 必须显示给用户的结论；`undefined` = 打开成功且没有任何要说明的。 */
    notice?: DiffNotice;
}
/** 打开（或聚焦）一行的会话只读 diff。 */
export declare function openChangeDiff(target: ChangeDiffTarget): Promise<ChangeDiffResult>;
/** Record one session's retained turns (or forget them when the host sends none). */
export declare function rememberTurnSummaries(sessionId: string, turns: readonly SessionTurnSummary[] | undefined): void;
export declare function undoChange(tabId: string, mark: ChangeMark): Promise<void>;
/**
 * 重做最近一次块级撤销：把刚被 `git apply -R` 撤掉的那块补丁**正向**应用回去。
 *
 * 与撤销共用同一执行面（`applyHunk` 的临时文件 + `git apply`，见
 * `scm/actions.ts`），只是方向为正向、且为工作区 apply（`forward`，不是进
 * 索引的 `stage`）。门禁顺序与 `undoChange` 对齐：槽必须绑在当前标签页、
 * 缓冲区必须干净、标记不能过期、坐标复验（绑定/会话/仓库根）必须过、链路
 * 不能已断。任一门拒绝都**不发远端写**；上下文类的失败（文件在槽外被改过）
 * 由 `git apply` 自己拒绝，失败后清槽、不自动重试。
 *
 * 成功后走撤销的同一条收尾：清槽 → 重读文件 → 按原轴刷新标记（quietTurnStale
 * 与撤销成功路径同理）→ 光标回撤销时的行 → 提示，并强制面板重扫一次让计数
 * 与磁盘一致。整文件撤销不在此列（它不进待重做槽，见 `State.lastBlockUndo`）。
 */
export declare function redoChange(tabId: string): Promise<void>;
/**
 * Coordinates for "undo everything this session did to this file".
 *
 * Handed over by the change panel, which is the only surface that knows both the
 * file and the session it belongs to. `mode` comes from the HOST
 * (`RemoteChangedFile.revert`), never from the client: only git can say whether a
 * creation has a copy to fall back on.
 */
export interface RevertFileTarget {
    sessionId: string;
    bindingId: string;
    alias: string;
    root: string;
    path: string;
    display: string;
    mode: 'patch' | 'delete';
    /**
     * Repository sub-directory for THIS session's ledger, when the caller already
     * resolved it (`sessionRepoSubdir`). Omitted → resolved from `sessionId` the
     * same way. Never the globally selected workspace's `state.repoSubdir`: that
     * one may describe a different binding (and sending it also re-points the
     * host ledger's root through `useRepoSubdir`).
     */
    repoSubdir?: string;
    /**
     * Which comparison the patch must come from.
     *
     * `turn` = "undo what THIS turn did to this file" (restore the previous turn's
     * close); absent = the session baseline (unchanged default). The patch is
     * re-fetched from the host rather than taken from the panel's poll, so the
     * same argument decides WHICH host read to make.
     */
    scope?: 'session' | 'turn';
    /**
     * For `scope: 'turn'`: which turn the row came from.
     *
     * Names the turn whose comparison the patch is fetched from (by number, so a
     * historical turn reverts against ITS frozen delta, subject to the host's
     * freshness proof) and, after a successful revert, hides that row from that
     * turn's list (the host's frozen delta keeps listing it, by design).
     * **Fail-closed**: when it is omitted the row is NOT hidden — hiding is a
     * claim about one specific turn, and guessing it (e.g. from "the latest turn
     * seen") could hide a row in a turn the user never reverted. The only caller
     * (the dock) always knows it.
     */
    turn?: number;
}
/**
 * Revert one file's WHOLE session change set (the panel row's action).
 *
 * Three things make this a separate path from `undoChange`, and each one is
 * load-bearing:
 *
 * 1. **It works without an open tab.** The panel lists files nobody opened, so
 *    the coordinates cannot come from `undoContext()` (which describes the tab on
 *    screen). They arrive with the call and are validated by the SAME rules
 *    (`resolveUndoTarget`: session agreement, binding identity, path under the
 *    ledger root) — a row from another conversation, or from a sibling binding
 *    that happens to share the alias, is refused rather than guessed.
 * 2. **It is ONE remote write.** The host serves the file as a single patch, which
 *    is exactly what `git apply -R` needs to restore the session baseline; a loop
 *    of per-hunk applies would shift every later hunk and report a conflict
 *    halfway through, leaving the file half reverted.
 * 3. **A creation is not a patch.** `mode: 'delete'` (a tracked addition, where
 *    git still holds the bytes) deletes the file behind an explicit confirmation;
 *    an untracked creation never reaches here, because the host offers no mode
 *    for it.
 *
 * The order of the gates is the one `undoChange` established: an unsaved buffer
 * refuses first (a remote write must never overwrite what the user has not
 * saved), then the offline check, then the coordinates, then the patch.
 *
 * @returns whether the remote was actually written.
 */
/**
 * Whole-file revert for the tab on screen (the editor info bar's
 * "undo all changes in this file" button).
 *
 * The dock's row action knows its target (`RevertFileTarget` with the mode
 * read off the ledger row); an editor tab only knows its provenance, so the
 * mode is looked up from the ledger row of the SAME axis the provenance names
 * (`revert-scope.ts`): the session total for a session tab, the turn's frozen
 * row for a turn tab — never the cumulative row's `delete` on the turn axis.
 * It is never guessed from the marks (a creation and a heavily edited file
 * look alike in marks alone). Any missing link refuses through the existing
 * toasts.
 */
export declare function revertActiveTabFile(tabId: string): Promise<boolean>;
export declare function revertFileChanges(target: RevertFileTarget): Promise<boolean>;
/** Mount-time hook: boot the store for a given ctx. */
export declare function useBootstrap(ctx: Context): void;
