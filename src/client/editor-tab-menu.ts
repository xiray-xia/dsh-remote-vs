/**
 * The editor TAB's right-click menu: which entries exist, and what each one
 * sends where.
 *
 * Pure on purpose. `EditorPane` is a huge component wired to the remote store,
 * the SCM cache and CodeMirror, so a jsdom case that mounts it proves very
 * little about the menu and costs a lot. Everything that can be wrong here is
 * decidable from the tab and the actions: the four entries, their labels, the
 * paths they copy, and the directory they reveal a file in. Keeping that in a
 * function lets the gate drive the real code with a fake action bag.
 *
 * The four entries mirror the explorer row menu (same labels, same actions), so
 * the words mean the same thing whether a file was reached from the tree or from
 * a tab.
 */
import type { MenuEntry } from './vsc/kit.tsx'

/** The tab fields this menu reads (structurally compatible with `EditorTab`). */
export interface EditableTabLike {
  kind: 'file' | 'diff'
  /** Absolute remote path. */
  fullPath: string
  /** Path relative to the workspace root — what the tab strip shows. */
  rel: string
}

/** What the menu can do, injected so the pure half stays testable. */
export interface EditorTabMenuActions {
  /** Put text on the clipboard. */
  copy: (text: string) => void
  /** Show a transient confirmation (the copy entries report success). */
  toast: (message: string) => void
  /** Reveal a FILE in the remote tree: expand its parent, select/focus its row. */
  revealFileInExplorer: (file: string) => void
  /** Open a terminal whose shell starts in `dir`. */
  openTerminalAt: (dir: string) => void
}

/**
 * The parent directory of an absolute POSIX path.
 *
 * A file's directory is what the terminal and the tree can actually use: `cd`
 * to a file is an error, and the tree reveals directories. `/a` yields `/`, and
 * a path with no slash at all falls back to `/` rather than an empty string.
 */
export function parentDirectoryOfPath(path: string): string {
  const cut = path.lastIndexOf('/')
  if (cut < 0) return '/'
  return cut === 0 ? '/' : path.slice(0, cut)
}

/**
 * Entries for one tab, or `undefined` when the tab has no menu.
 *
 * A DIFF tab names a repository path rather than a file on disk: "copy the
 * absolute path" and "reveal it in the tree" would both have to invent a
 * workspace root, and its own surface already offers the file-level actions.
 */
export function editorTabMenuEntries(
  tab: EditableTabLike,
  t: (key: string) => string,
  actions: EditorTabMenuActions,
): MenuEntry[] | undefined {
  if (tab.kind !== 'file') return undefined
  const dir = parentDirectoryOfPath(tab.fullPath)
  return [
    {
      label: t('files.copyRel'),
      onSelect: () => {
        actions.copy(tab.rel)
        actions.toast(t('files.copiedClipboard'))
      },
    },
    {
      label: t('files.copyAbs'),
      onSelect: () => {
        actions.copy(tab.fullPath)
        actions.toast(t('files.copiedClipboard'))
      },
    },
    {
      // "Open containing folder": expand the file's directory and land on the
      // FILE's row (selection + focus), not on the folder's row.
      label: t('search.revealInExplorer'),
      onSelect: () => actions.revealFileInExplorer(tab.fullPath),
      separated: true,
    },
    {
      label: t('files.openInTerminal'),
      onSelect: () => actions.openTerminalAt(dir),
    },
  ]
}
