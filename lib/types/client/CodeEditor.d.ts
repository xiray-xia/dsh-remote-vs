import type { Context } from '@deepseek-ai/cordis';
/**
 * The bits of an editor's view state that must survive an unmount.
 *
 * Switching file tabs remounts `CodeEditor` (its `key` is the tab id, so an
 * identity change gets a fresh buffer rather than inheriting the previous
 * file's undo history). Without carrying this across, every tab switch threw
 * the reader back to line 1 with the caret at the start.
 */
export interface CodeEditorViewState {
    /** Scroll offset of the code scroller, in pixels. */
    scrollTop: number;
    /** Scroll offset of the code scroller, in pixels. */
    scrollLeft: number;
    /** Caret position as a document offset. */
    cursor: number;
    /** All selection ranges (multi-cursor survives a tab switch too). */
    ranges: {
        anchor: number;
        head: number;
    }[];
}
export { caretOf, type CodeEditorCaret } from './vsc/editor-caret.ts';
import { type CodeEditorCaret as CodeEditorCaretType } from './vsc/editor-caret.ts';
export interface CodeEditorHandle {
    getContent: () => string;
    isDirty: () => boolean;
    /**
     * Advance the dirty baseline to the bytes a save just wrote to the remote
     * file, and re-derive the dirty flag from the LIVE buffer against them.
     *
     * Takes the saved text explicitly because the user may have typed while the
     * remote write was in flight: the buffer is then NEWER than the file, and
     * declaring it saved would be the same silent-loss bug in the other
     * direction. `tabId` guards against the pane having switched to another tab
     * while the save awaited — marking that editor saved would corrupt ITS
     * baseline.
     */
    markSaved: (savedText: string, tabId: string) => void;
    /** Snapshot scroll + selection, for restoring after a remount. */
    getViewState: () => CodeEditorViewState | undefined;
    /** Scroll back and put the caret where it was. */
    applyViewState: (state: CodeEditorViewState) => void;
    /** 选中一个行区间（1-based 行号）并滚到视野中央。 */
    revealRange: (from: number, to: number) => void;
    /**
     * 改动标记是否已被编辑作废（true = 屏幕上不再画任何改动点）。
     *
     * 暴露成独立的一个布尔查询、而不是把 `EditorView` 交出去：外部唯一需要知道的
     * 就是"这份数据还准不准"，拿到了整个 view 则能改文档、改配置，是另一回事。
     */
    getChangeStale: () => boolean;
}
import { type ChangeMark, type ChangeSet } from './vsc/change-marks.ts';
import type { BlameLine } from './blame-model.ts';
/**
 * The editor surface is OPAQUE and scrolls in the editor's own palette
 * (`vsc/editor-theme.ts`): a code editor is not a translucent DSH panel, and
 * the VS Code theme is what gives the tokens their readable colors.
 */
export declare const CodeEditor: import("react").ForwardRefExoticComponent<{
    initial: string;
    path: string;
    readOnly?: boolean;
    /** Parent sub-tab visibility (views stay mounted; remeasure on show). */
    visible?: boolean;
    /**
     * Translator for the editor's own chrome (find widget + change marks).
     *
     * Optional so callers that do not own the dictionary (diff panes) keep
     * working: the fallback makes the same `detectLang()` choice the store does,
     * so the copy matches the language of the rest of the pane.
     */
    t?: (key: string) => string;
    /**
     * Soft wrap long lines.
     *
     * `undefined` = the historical behaviour (wrap on) for callers that do not
     * own the preference (diff panes); `false` turns it off.
     */
    wrap?: boolean;
    /**
     * Reports the 1-based caret line/column plus the selected character count.
     *
     * The status bar needs it and CodeMirror only exposes selection changes
     * through an update listener, so the editor reports instead of the parent
     * polling a ref. Called once with the initial position, then on every move.
     */
    onCaretChange?: (caret: CodeEditorCaretType) => void;
    /** Chat-insert target: absent/disabled hides the selection popup. */
    ctx?: Context;
    sessionId?: string | undefined;
    remoteRoot?: string | undefined;
    chatEnabled?: boolean;
    addLabel?: string;
    /** 1-based line to reveal after mount (a content-search hit). */
    revealLine?: number;
    /** Bumped per reveal request, so the same line can be jumped to twice. */
    revealNonce?: number;
    /**
     * 本会话在这个文件里的改动（行号 1-based）。`undefined` = 不开启改动标记：
     * 不装扩展、不出现 gutter —— 没传这个 prop 的调用方（diff 面板等）行为与
     * 加入本功能之前完全一致。
     */
    changeSet?: ChangeSet | null;
    /**
     * Line→commit map for the inline blame gutter. `undefined`/empty removes the
     * gutter entirely, so diff panes and files without blame data keep their old
     * layout.
     */
    blame?: ReadonlyMap<number, BlameLine> | null;
    /** Clicking a blame cell asks the pane to reveal that commit. */
    onOpenBlame?: (entry: BlameLine) => void;
    /**
     * Reports the visible 1-based line range. The pane uses it to fetch blame one
     * window at a time; CodeMirror is the only code that knows the viewport.
     */
    onViewport?: (first: number, last: number) => void;
    /**
     * 用户在某一处改动上按下「撤销这处改动」时回调。
     *
     * 收到的是 `changeSet.marks` 里的那个对象（`hunk` 是 `changeSet.patches` 的下标）。
     * 不传就不装悬浮撤销那一整套（`undoAffordance`），编辑器行为与没有这个功能时
     * 完全一致 —— 也就不会点出一个没人接的动作。
     */
    onUndoChange?: (mark: ChangeMark) => void;
    /** 悬浮按钮的文案（由调用方按 `kind` 给出它的 i18n 说法）。 */
    undoLabel?: (mark: ChangeMark) => string;
    /** 行尾那枚 `⋯` 的说明（title / aria-label，调用方传 i18n）。 */
    undoTriggerLabel?: () => string;
    /**
     * 悬浮栏的第二个动作：「确认保留」（块级本地笔记，见 `changes/block-confirm.ts`）。
     *
     * 不传 = 悬浮栏只有撤销一个动作（与没有这个功能时完全一致）。传了也只是把
     * 读/切换交回去：存储、会话归属都在调用方那一侧，编辑器组件不持有这份状态，更
     * 不会因为它写任何远端。
     */
    blockConfirm?: {
        isConfirmed: (mark: ChangeMark) => boolean;
        onToggle: (mark: ChangeMark) => void;
        label: (mark: ChangeMark) => string;
        pressedLabel?: (mark: ChangeMark) => string;
    };
    /**
     * 哪些 hunk 已被用户「确认保留」：确认的段不再上色（行背景/行内/gutter
     * 都跳过），但标记数据不动，悬浮栏的撤销与取消确认照常可用。谓词身份
     * 变化时与语言切换一样重装扩展（高亮器在构造时按它重建装饰）。
     */
    confirmedOf?: (hunk: number) => boolean;
    /** 改动点跳转的目标行（1-based），配合 `revealHunkNonce` 重跳同一行。 */
    revealHunkLine?: number;
    /** 改动点跳转的 nonce（同 `revealNonce` 的道理）。 */
    revealHunkNonce?: number;
    /**
     * 用户按下「上一个/下一个改动点」快捷键时回调。
     *
     * 列表算在 store 那边（`gotoChange`），编辑器只转发方向：组件内自己维护一份
     * hunk 列表会与 tab 上的 `activeHunk` 漂成两份。
     */
    onStepHunk?: (dir: 1 | -1) => void;
    /**
     * 文档被编辑、改动标记已作废时回调一次（false→true 的跳变）。
     *
     * 用回调而不是让上层轮询 handle：这件事发生在一次按键里，轮询会漏。
     */
    onChangeStale?: () => void;
    /** Reports how many token spans the grammar produced (diagnostics). */
    onTokens?: (count: number) => void;
    /**
     * Reports this editor's scroll + caret as they change, and once more when it
     * unmounts. The FIRST argument is this editor's own tab id, so the consumer
     * never has to guess which tab a reading belongs to.
     *
     * The editor reports it, rather than the parent asking through the ref,
     * because the parent's ref is already `null` by the time its layout-effect
     * cleanup runs — React clears a child's ref before running the parent's
     * cleanup. Only this component still holds the `EditorView` at that moment.
     */
    onViewState?: (tabId: string, state: CodeEditorViewState) => void;
    /**
     * This editor's tab id, echoed back with every report (see `onViewState`).
     * Optional because the diff panes mount `CodeEditor` too and have no tab of
     * their own; they pass no `onViewState`, so nothing is reported for them.
     */
    tabId?: string;
    /**
     * Scroll + caret to restore after this instance mounts.
     *
     * Read ONCE on mount (through a ref, so a later change to the prop cannot
     * re-scroll a live editor out from under the reader). Used to come back to
     * where a file was when its tab is re-selected.
     */
    viewState?: CodeEditorViewState;
    /**
     * The text as it was last LOADED from / SAVED to the remote file — the dirty
     * baseline.
     *
     * Separate from `initial` because a tab switch or a surface flip remounts the
     * editor with the LIVE buffer as `initial` (that is how unsaved edits survive
     * the remount), while the file on disk is still the older `savedText`. Using
     * `initial` as the baseline would declare the unsaved text clean: the dirty
     * dot and status would lie, the close guard would stop prompting and Save
     * would disable — a silent way to lose the very edits the handoff preserved.
     *
     * Absent (diff panes, older callers): the mount's own document is the
     * baseline, which is the historical behaviour.
     */
    savedText?: string;
    onSave: () => void;
    onDirty: (dirty: boolean) => void;
    /**
     * Last chance to hand the LIVE document to the store, called from this
     * component's own unmount cleanup while the EditorView still exists.
     *
     * The parent cannot do this itself: React clears a child's ref before the
     * parent's cleanup runs, so `editorRef.current` is already null there. An
     * unmount that is not one of the plugin's own switches (the host swapping the
     * remote-editor view away) would otherwise drop every unsaved edit while the
     * tab kept its dirty dot, and the next Ctrl+S would write the stale bytes
     * back. Only called when the buffer is dirty, so clean unmounts stay free.
     */
    onBuffer?: (tabId: string, text: string) => void;
} & import("react").RefAttributes<CodeEditorHandle>>;
