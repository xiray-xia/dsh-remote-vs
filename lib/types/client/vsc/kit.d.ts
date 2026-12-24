/**
 * The VS Code-style widget kit shared by every new surface: icons, the
 * file-kind helpers, the themed context menu, and the modal/toast layer that
 * replaces `window.confirm` / `window.prompt` (the reference implementation
 * ships the same split, and the confirm dialogs are what guard destructive
 * remote git verbs).
 *
 * Icon sourcing has two tiers. `FileIcon` / `FolderIcon` paint the plain glyphs
 * below (search hits, SCM rows, commit panes, download rows — list chrome where
 * one neutral outline reads best). `ExplorerFileIcon` / `ExplorerFolderIcon`
 * paint the COLOURED type set ported from the reference view in
 * `./file-icons.tsx`, so the remote directory tree looks like the reference
 * tree: one sheet whose colour and mark carry the file type, and an amber
 * folder that opens.
 *
 * Every tier still prefers the host service when one is published (the
 * better-sidebar contract's `fileIcon` / `folderIcon`: host classifier plus any
 * registered icon theme). That plugin publishes none today, so with the local
 * sidebar installed the SVG sets above are what actually render.
 */
import { type RefObject, type ReactNode } from 'react';
type IconProps = {
    size?: number;
    className?: string;
};
export declare function IconChevronRight(props: IconProps): ReactNode;
/** Mirror of {@link IconChevronRight}, for the commit pane's "previous file". */
export declare function IconChevronLeft(props: IconProps): ReactNode;
/** Expand: two arrows pushing the corners apart (the pane's full-height toggle). */
export declare function IconExpand(props: IconProps): ReactNode;
/** Restore: the same two arrows pulling the corners back in. */
export declare function IconCollapse(props: IconProps): ReactNode;
/** Wrap long lines: a line turning back on itself instead of running off. */
export declare function IconWrap(props: IconProps): ReactNode;
export declare function IconChevronDown(props: IconProps): ReactNode;
/** Mirror of `IconChevronDown`, for the diff's "previous change" button. */
export declare function IconChevronUp(props: IconProps): ReactNode;
export declare function IconFolder(props: IconProps & {
    open?: boolean;
}): ReactNode;
export declare function IconFile(props: IconProps): ReactNode;
export declare function IconRefresh(props: IconProps): ReactNode;
export declare function IconPlus(props: IconProps): ReactNode;
export declare function IconNewFolder(props: IconProps): ReactNode;
export declare function IconTrash(props: IconProps): ReactNode;
export declare function IconClose(props: IconProps): ReactNode;
/** Stop: a filled square — the universal "kill this run" mark. */
export declare function IconStop(props: IconProps): ReactNode;
/** Copy glyph: two offset sheets, the front one the clipboard's payload. */
export declare function IconCopy(props: IconProps): ReactNode;
/** Author glyph for the commit pane's metadata rows. */
export declare function IconUser(props: IconProps): ReactNode;
/** Date glyph, the pair of {@link IconUser} in the commit pane's metadata. */
export declare function IconClock(props: IconProps): ReactNode;
export declare function IconSearch(props: IconProps): ReactNode;
/**
 * "Search file NAMES": a page with a magnifier tucked into its lower-right
 * corner — the page reads as "a file", the magnifier as "find it by name".
 */
export declare function IconFileSearch(props: IconProps): ReactNode;
/**
 * "Search file CONTENTS": three text lines with a magnifier over the last one
 * — "look inside the lines", the counterpart to {@link IconFileSearch}'s
 * whole-file glyph, so the mode toggle reads at a glance.
 */
export declare function IconContentSearch(props: IconProps): ReactNode;
/** "Find in Folder…": a folder with a magnifier on its lower-right corner. */
export declare function IconFindInFolder(props: IconProps): ReactNode;
/**
 * The three search options, drawn as the glyphs everyone already knows from
 * VS Code: `Aa` (match case), `ab_` (whole word), `.*` (regex). They are text
 * rather than SVG on purpose — a drawn "Aa" reads worse at 14px than the
 * letters themselves, and the shapes stay recognizable in any UI language.
 */
export declare function IconCase(props: IconProps): ReactNode;
export declare function IconWholeWord(props: IconProps): ReactNode;
export declare function IconRegex(props: IconProps): ReactNode;
export declare function IconBranch(props: IconProps): ReactNode;
export declare function IconHistory(props: IconProps): ReactNode;
export declare function IconTerminal(props: IconProps): ReactNode;
export declare function IconLayoutSingle(props: IconProps): ReactNode;
export declare function IconLayoutCols(props: IconProps): ReactNode;
export declare function IconLayoutRows(props: IconProps): ReactNode;
export declare function IconLayoutQuad(props: IconProps): ReactNode;
export declare function IconServer(props: IconProps): ReactNode;
export declare function IconCode(props: IconProps): ReactNode;
export declare function IconCheck(props: IconProps): ReactNode;
export declare function IconUndo(props: IconProps): ReactNode;
export declare function IconDiff(props: IconProps): ReactNode;
/** Float / pop-out: a small frame with an arrow leaving its top-right corner. */
export declare function IconFloat(props: IconProps): ReactNode;
export declare function IconImage(props: IconProps): ReactNode;
export declare function IconSync(props: IconProps): ReactNode;
export declare function IconSave(props: IconProps): ReactNode;
/** Upload: an arrow into a tray (the explorer's drag & drop / upload affordance). */
export declare function IconUpload(props: IconProps): ReactNode;
/** The slice of the better-sidebar service this kit consumes. */
export interface IconServiceLike {
    fileIcon(path: string, size: number): ReactNode;
    folderIcon(path: string, open: boolean, size: number): ReactNode;
}
/** Install the host icon provider (called once from the client entry). */
export declare function setIconService(service: IconServiceLike | undefined): void;
/** File row icon: host glyph when available, else the built-in SVG. */
export declare function FileIcon(props: {
    path: string;
    size?: number;
    className?: string;
}): ReactNode;
/** Directory row icon: host glyph when available, else the built-in SVG. */
export declare function FolderIcon(props: {
    path: string;
    open: boolean;
    size?: number;
    className?: string;
}): ReactNode;
/** Explorer file row: host glyph when available, else the coloured type icon. */
export declare function ExplorerFileIcon(props: {
    path: string;
    size?: number;
    className?: string;
}): ReactNode;
/** Explorer directory row: host glyph when available, else the themed folder. */
export declare function ExplorerFolderIcon(props: {
    path: string;
    open: boolean;
    size?: number;
    className?: string;
}): ReactNode;
export declare function isImageFile(path: string): boolean;
export declare function mimeFor(path: string): string;
/** True for a file that always opens as a preview, never as a diff. */
export declare function isPreviewOnlyFile(path: string): boolean;
/**
 * Status → CSS class: `?` becomes `q` (untracked), `!` becomes `x` (ignored)
 * and any two-letter conflict state collapses to its first letter.
 */
export declare function gitStatusClass(status: string): string;
/**
 * The single letter a row shows (empty for "no marker").
 *
 * `?` renders as `?`, NOT as `U`. Both are defensible in isolation — VS Code
 * shows `U` for untracked — but here `U` is already the letter a MERGE
 * CONFLICT carries (`bucketStatus` pushes `status: 'U'` for unmerged paths), so
 * mapping untracked onto it made the two indistinguishable in the change list
 * while behaving completely differently on click: a conflict opens the file to
 * resolve markers, an untracked entry opens an empty-side diff. Keeping `?`
 * distinct costs nothing and removes the ambiguity.
 */
export declare function gitLetter(status: string | undefined): string;
/** Base name of a POSIX path. */
export declare function baseName(path: string): string;
/** Parent directory of a POSIX path (`/` when at the root). */
export declare function dirName(path: string): string;
/** Relative time in the UI language (seconds → "3 分钟前"). */
export declare function relTime(unixSeconds: number, lang: 'zh' | 'en'): string;
/** Absolute timestamp for tooltips. */
export declare function fullTime(unixSeconds: number): string;
/** Themed confirm; resolves false when dismissed. */
export declare function confirmDialog(opts: {
    title: string;
    text?: string;
    danger?: boolean;
    okText?: string;
    cancelText?: string;
}): Promise<boolean>;
/**
 * Themed multi-choice confirm; resolves the chosen choice id, or undefined
 * when dismissed/cancelled. For decisions a boolean cannot express
 * (overwrite vs skip vs cancel).
 */
export declare function choiceDialog(opts: {
    title: string;
    text?: string;
    choices: readonly {
        id: string;
        label: string;
        danger?: boolean;
    }[];
    cancelText?: string;
}): Promise<string | undefined>;
/** Themed prompt; resolves undefined when dismissed. */
export declare function promptDialog(opts: {
    title: string;
    text?: string;
    initial?: string;
    placeholder?: string;
    okText?: string;
    cancelText?: string;
}): Promise<string | undefined>;
/** Transient status message (bottom-right, auto-dismiss). */
export declare function toast(text: string, error?: boolean): void;
/**
 * The single host that renders the modal + toast layer.
 *
 * Two mount points now exist (the sidebar panel and the conversation-view
 * editor), so ownership is arbitrated: the first mounted host renders, and a
 * later one takes over only after the first unmounts — otherwise every
 * confirm dialog would paint twice.
 */
export declare function DialogHost(): ReactNode;
/**
 * Focusable elements inside one dialog, in DOM order.
 *
 * The modal is portaled to the END of `<body>`, so without a Tab trap a
 * keyboard user tabs through the whole page to reach its buttons. Exported for
 * the other portaled layers that need the same walk (the terminal snippet
 * popover); `DoctorPanel` keeps its own copy because it deliberately does not
 * import this module (its copy path must not use the silently-failing
 * `copyText`, which `check-doctor.mjs` pins).
 */
export declare function focusables(root: HTMLElement | null): HTMLElement[];
/** Options of {@link useModalFocus}: the modal-focus contract shared by the non-kit dialogs. */
export interface ModalFocusOptions {
    /** Whether the dialog is on screen; the trap and the focus hand-back live only while true. */
    open: boolean;
    /** The dialog box whose focusables are cycled (its overlay/mask is NOT part of the trap). */
    boxRef: RefObject<HTMLElement | null>;
    /** Escape (ignoring IME composition): the dialog's own close action. */
    onClose: () => void;
    /** Element focused on open; defaults to the first focusable inside the box. */
    initialFocusRef?: RefObject<HTMLElement | null>;
    /** Focus AND select the initial field (prompt-style), for a text input. */
    selectInitial?: boolean;
}
/**
 * The focus contract every `aria-modal` dialog owes the keyboard (audit S-32/S-33).
 *
 * The SCM repository picker, the directory-flow dialog and the terminal snippet
 * form each declared `aria-modal="true"` while focus could still walk out to the
 * page behind them, Escape did nothing, and closing dropped focus on `<body>`.
 * This is the same model as `ModalCard`: capture the opener, focus the first
 * control, wrap Tab/Shift+Tab inside the box (pulling focus back in when it
 * somehow escaped), close on Escape, and hand focus back to the opener when the
 * dialog goes away. Listeners are capture-phase so a shell/terminal handler
 * cannot swallow the keystroke first; IME composition is left alone (acting on
 * Escape/Enter mid-composition would cancel a half-typed candidate list).
 */
export declare function useModalFocus(options: ModalFocusOptions): void;
export interface MenuEntry {
    label: string;
    onSelect: () => void;
    danger?: boolean;
    disabled?: boolean;
    hint?: string;
    /** Renders a separator before this entry. */
    separated?: boolean;
}
/** Portal-rendered context menu, clamped to the viewport before paint. */
export declare function ContextMenu(props: {
    x: number;
    y: number;
    entries: MenuEntry[];
    onClose: () => void;
    /**
     * Extra class on the menu box, for a surface that lives OUTSIDE `.rvs-root`.
     *
     * The menu is portalled to `document.body`, so the `--rvs-*` variables defined
     * on the root never reach it: an outside surface (the change panel above the
     * composer) supplies its own palette through this hook instead of forking the
     * component.
     */
    className?: string;
}): ReactNode;
/** Hook: context-menu state + the handler that opens it. */
export declare function useContextMenu(): {
    menu: {
        x: number;
        y: number;
        entries: MenuEntry[];
    } | undefined;
    open: (x: number, y: number, entries: MenuEntry[]) => void;
    close: () => void;
};
/**
 * Copy text to the clipboard, falling back to a hidden textarea.
 *
 * Resolves true only when a path actually landed the text (the clipboard
 * API resolved, or the textarea `execCommand('copy')` returned true) —
 * callers that toast a confirmation must look at this, or a denied
 * clipboard silently leaves the previous clipboard contents in place.
 */
export declare function copyText(text: string): Promise<boolean>;
export interface SegmentedProps<T extends string> {
    value: T;
    options: {
        id: T;
        label: string;
        title?: string;
    }[];
    onChange: (value: T) => void;
}
/** The small segmented control used by the diff and preview toolbars. */
export declare function Segmented<T extends string>(props: SegmentedProps<T>): ReactNode;
/** A toolbar icon button. */
export declare function IconButton(props: {
    title: string;
    onClick: () => void;
    children: ReactNode;
    danger?: boolean;
    disabled?: boolean;
    className?: string;
}): ReactNode;
/** Spinner used in busy buttons. */
export declare function MiniSpinner(): ReactNode;
export {};
