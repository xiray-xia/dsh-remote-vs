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
import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
  type ReactNode,
} from 'react'
import { isBytePreview, previewKindOf } from './preview-model.ts'
import { createPortal } from 'react-dom'
import { detectLang, makeT } from '../i18n.ts'
import { FileTypeIcon, FolderGlyph } from './file-icons.tsx'

// ------------------------------------------------------------------ icons

type IconProps = { size?: number; className?: string }

function svg(size: number, children: ReactNode, className?: string): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {children}
    </svg>
  )
}

export function IconChevronRight(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M6 3.5 L10.5 8 L6 12.5" />, props.className)
}

/** Mirror of {@link IconChevronRight}, for the commit pane's "previous file". */
export function IconChevronLeft(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M10 3.5 L5.5 8 L10 12.5" />, props.className)
}

/** Expand: two arrows pushing the corners apart (the pane's full-height toggle). */
export function IconExpand(props: IconProps): ReactNode {
  return svg(props.size ?? 13, (
    <>
      <path d="M9.4 2.6h4v4M13.4 2.6 9 7" />
      <path d="M6.6 13.4h-4v-4M2.6 13.4 7 9" />
    </>
  ), props.className)
}

/** Restore: the same two arrows pulling the corners back in. */
export function IconCollapse(props: IconProps): ReactNode {
  return svg(props.size ?? 13, (
    <>
      <path d="M13.4 6.6h-4v-4M9.4 6.6 13.4 2.6" />
      <path d="M2.6 9.4h4v4M6.6 9.4 2.6 13.4" />
    </>
  ), props.className)
}

/** Wrap long lines: a line turning back on itself instead of running off. */
export function IconWrap(props: IconProps): ReactNode {
  return svg(props.size ?? 13, (
    <>
      <path d="M2.6 4.4h8.6a2.6 2.6 0 0 1 0 5.2H6.4" />
      <path d="M8.2 7.4 6.2 9.6l2 2.2" />
      <path d="M2.6 11.6h1.8" />
    </>
  ), props.className)
}

export function IconChevronDown(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M3.5 6 L8 10.5 L12.5 6" />, props.className)
}

/** Mirror of `IconChevronDown`, for the diff's "previous change" button. */
export function IconChevronUp(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M3.5 10 L8 5.5 L12.5 10" />, props.className)
}

export function IconFolder(props: IconProps & { open?: boolean }): ReactNode {
  return props.open === true
    ? svg(props.size ?? 16, <path d="M1.8 12.6V4.2a1 1 0 0 1 1-1h3l1.4 1.6h6a1 1 0 0 1 1 1v1H2.6l1 5.8a1 1 0 0 0 1 .8h7.6" />, props.className)
    : svg(props.size ?? 16, <path d="M1.8 12.6V4.2a1 1 0 0 1 1-1h3l1.4 1.6h6a1 1 0 0 1 1 1v6.8a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1Z" />, props.className)
}

export function IconFile(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M3.5 2.2h5.2L12.5 6v7.8a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Zm5.2 0v4h3.8" />, props.className)
}

export function IconRefresh(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.4V5.2h-2.8" />, props.className)
}

export function IconPlus(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M8 3.2v9.6M3.2 8h9.6" />, props.className)
}

export function IconNewFolder(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M1.8 12.6V4.2a1 1 0 0 1 1-1h3l1.4 1.6h5.9a1 1 0 0 1 1 1v6.8a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1Zm7-5.4v3.4m-1.7-1.7h3.4" />, props.className)
}

export function IconTrash(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M3 4.4h10M6.2 4.4V2.9h3.6v1.5M4.3 4.4l.6 8.3a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.6-8.3" />, props.className)
}

export function IconClose(props: IconProps): ReactNode {
  return svg(props.size ?? 12, <path d="M4 4l8 8M12 4l-8 8" />, props.className)
}

/** Stop: a filled square — the universal "kill this run" mark. */
export function IconStop(props: IconProps): ReactNode {
  return svg(props.size ?? 12, <rect x="4.2" y="4.2" width="7.6" height="7.6" rx="1.2" fill="currentColor" stroke="none" />, props.className)
}

/** Copy glyph: two offset sheets, the front one the clipboard's payload. */
export function IconCopy(props: IconProps): ReactNode {
  return svg(props.size ?? 14, (
    <>
      <rect x="5.4" y="5.4" width="7.8" height="7.8" rx="1.2" />
      <path d="M10.6 5.4V3.6a1.2 1.2 0 0 0-1.2-1.2H3.6a1.2 1.2 0 0 0-1.2 1.2v5.8a1.2 1.2 0 0 0 1.2 1.2h1.8" />
    </>
  ), props.className)
}

/** Author glyph for the commit pane's metadata rows. */
export function IconUser(props: IconProps): ReactNode {
  return svg(props.size ?? 13, (
    <>
      <circle cx="8" cy="5.4" r="2.6" />
      <path d="M2.8 13.4c.5-2.4 2.6-3.8 5.2-3.8s4.7 1.4 5.2 3.8" />
    </>
  ), props.className)
}

/** Date glyph, the pair of {@link IconUser} in the commit pane's metadata. */
export function IconClock(props: IconProps): ReactNode {
  return svg(props.size ?? 13, (
    <>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M8 4.8V8l2.2 1.6" />
    </>
  ), props.className)
}

export function IconSearch(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M10.6 10.6 14 14M11.8 7.2a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0Z" />, props.className)
}

/**
 * "Search file NAMES": a page with a magnifier tucked into its lower-right
 * corner — the page reads as "a file", the magnifier as "find it by name".
 */
export function IconFileSearch(props: IconProps): ReactNode {
  return svg(props.size ?? 16, (
    <>
      <path d="M3 2.2h5.4L11 4.7v3.1M8.4 2.2v2.5H11" />
      <path d="M3 2.2v11.6h4M3.6 5.6h3M3.6 8h2.2" />
      <circle cx="10.6" cy="10.6" r="2.7" />
      <path d="M12.6 12.6 14.4 14.4" />
    </>
  ), props.className)
}

/**
 * "Search file CONTENTS": three text lines with a magnifier over the last one
 * — "look inside the lines", the counterpart to {@link IconFileSearch}'s
 * whole-file glyph, so the mode toggle reads at a glance.
 */
export function IconContentSearch(props: IconProps): ReactNode {
  return svg(props.size ?? 16, (
    <>
      <path d="M2.6 3.4h8.2M2.6 6.4h5.4M2.6 9.4h2.6" />
      <circle cx="10.4" cy="10.2" r="2.7" />
      <path d="M12.4 12.2 14.2 14" />
    </>
  ), props.className)
}

/** "Find in Folder…": a folder with a magnifier on its lower-right corner. */
export function IconFindInFolder(props: IconProps): ReactNode {
  return svg(props.size ?? 16, (
    <>
      <path d="M1.6 12.4V4.2a1 1 0 0 1 1-1h3l1.4 1.6h4.2a1 1 0 0 1 1 1v1.1" />
      <path d="M1.6 12.4a1 1 0 0 0 1 .8h5.1" />
      <circle cx="10.9" cy="10.6" r="2.6" />
      <path d="M12.8 12.5 14.4 14.1" />
    </>
  ), props.className)
}

/**
 * The three search options, drawn as the glyphs everyone already knows from
 * VS Code: `Aa` (match case), `ab_` (whole word), `.*` (regex). They are text
 * rather than SVG on purpose — a drawn "Aa" reads worse at 14px than the
 * letters themselves, and the shapes stay recognizable in any UI language.
 */
export function IconCase(props: IconProps): ReactNode {
  return (
    <span className="rvs-glyph" aria-hidden="true" style={{ fontSize: props.size === undefined ? 13 : props.size - 1 }}>
      Aa
    </span>
  )
}

export function IconWholeWord(props: IconProps): ReactNode {
  return (
    <span className="rvs-glyph" aria-hidden="true" style={{ fontSize: props.size === undefined ? 13 : props.size - 1 }}>
      ab<span className="rvs-glyph-underline">_</span>
    </span>
  )
}

export function IconRegex(props: IconProps): ReactNode {
  return (
    <span className="rvs-glyph" aria-hidden="true" style={{ fontSize: props.size === undefined ? 13 : props.size - 1 }}>
      .*
    </span>
  )
}

export function IconBranch(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M4.6 13.2V5M4.6 5a1.9 1.9 0 1 0 0-.1ZM11.4 4.4a1.9 1.9 0 1 0 0-.1ZM11.4 6.3v1.2a3 3 0 0 1-3 3h-3" />, props.className)
}

export function IconHistory(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M8 4.2V8l2.6 1.6M2.4 8a5.6 5.6 0 1 0 1.7-4M2.4 2.6V6h3.4" />, props.className)
}

export function IconTerminal(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M2 3.2h12v9.6H2zM4.4 6.4 6.6 8.4 4.4 10.4M8 10.8h3.4" />, props.className)
}

export function IconLayoutSingle(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M2.4 2.8h11.2v10.4H2.4z" />, props.className)
}

export function IconLayoutCols(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M2.4 2.8h11.2v10.4H2.4zM8 2.8v10.4" />, props.className)
}

export function IconLayoutRows(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M2.4 2.8h11.2v10.4H2.4zM2.4 8h11.2" />, props.className)
}

export function IconLayoutQuad(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M2.4 2.8h11.2v10.4H2.4zM8 2.8v10.4M2.4 8h11.2" />, props.className)
}

export function IconServer(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M2.4 3h11.2v4H2.4zM2.4 9h11.2v4H2.4zM4.4 5h.01M4.4 11h.01" />, props.className)
}

export function IconCode(props: IconProps): ReactNode {
  return svg(props.size ?? 16, <path d="M5.6 4 2 8l3.6 4M10.4 4 14 8l-3.6 4" />, props.className)
}

export function IconCheck(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M3.2 8.4 6.4 11.6 12.8 5.2" />, props.className)
}

export function IconUndo(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M3.2 7.6h6.2a3.4 3.4 0 0 1 0 6.8H6M3.2 7.6 6 4.8M3.2 7.6 6 10.4" />, props.className)
}

export function IconDiff(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M2.6 3.6h10.8M5.4 8h8M5.4 12.4h8M2.6 8h.01M2.6 12.4h.01" />, props.className)
}

/** Float / pop-out: a small frame with an arrow leaving its top-right corner. */
export function IconFloat(props: IconProps): ReactNode {
  return svg(props.size ?? 13, (
    <>
      <path d="M9.4 2.6h4v4M13.4 2.6 8.4 7.6" />
      <path d="M12.6 9.4v3.2a.8.8 0 0 1-.8.8H3a.8.8 0 0 1-.8-.8V4a.8.8 0 0 1 .8-.8h3.4" />
    </>
  ), props.className)
}

export function IconImage(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M2.4 3.4h11.2v9.2H2.4zM5.4 6.6h.01M9.6 12.6 6.8 9.4l-2 2.4M9.6 12.6l2.4-3.2 1.6 1.8" />, props.className)
}

export function IconSync(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M13 8a5 5 0 0 1-8.6 3.4M3 8a5 5 0 0 1 8.6-3.4M11.6 2.4v2.6H9M4.4 13.6v-2.6H7" />, props.className)
}

export function IconSave(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M3 2.6h8l2.4 2.4v8.4H3zM5.4 2.6v4h5.2v-4M5.4 13.4V9.8h5.2v3.6" />, props.className)
}

/** Upload: an arrow into a tray (the explorer's drag & drop / upload affordance). */
export function IconUpload(props: IconProps): ReactNode {
  return svg(props.size ?? 14, <path d="M8 10.6V2.6M4.6 6 8 2.6 11.4 6M2.6 11.2v2.2h10.8v-2.2" />, props.className)
}

// ------------------------------------------------- better-sidebar icons

/** The slice of the better-sidebar service this kit consumes. */
export interface IconServiceLike {
  fileIcon(path: string, size: number): ReactNode
  folderIcon(path: string, open: boolean, size: number): ReactNode
}

let iconService: IconServiceLike | undefined

/** Install the host icon provider (called once from the client entry). */
export function setIconService(service: IconServiceLike | undefined): void {
  iconService = service
}

/** Attempt the host provider, falling back to the built-in glyphs. */
function tryService(fn: () => ReactNode): ReactNode | undefined {
  if (iconService === undefined) return undefined
  try {
    const node = fn()
    return node === undefined || node === null ? undefined : node
  } catch {
    return undefined
  }
}

/** File row icon: host glyph when available, else the built-in SVG. */
export function FileIcon(props: { path: string; size?: number; className?: string }): ReactNode {
  const size = props.size ?? 16
  const fromHost = tryService(() => iconService?.fileIcon(props.path, size))
  if (fromHost !== undefined) return fromHost
  return <IconFile size={size} className={props.className} />
}

/** Directory row icon: host glyph when available, else the built-in SVG. */
export function FolderIcon(props: { path: string; open: boolean; size?: number; className?: string }): ReactNode {
  const size = props.size ?? 16
  const fromHost = tryService(() => iconService?.folderIcon(props.path, props.open, size))
  if (fromHost !== undefined) return fromHost
  return <IconFolder size={size} open={props.open} className={props.className} />
}

// --------------------------------------------------- directory-tree icons
//
// The tree is the one surface that has to match the reference view, so it uses
// the coloured type set (see `./file-icons.tsx`) instead of the plain glyphs
// above. Host service still wins, so a user-registered icon theme keeps working.

/** Explorer file row: host glyph when available, else the coloured type icon. */
export function ExplorerFileIcon(props: { path: string; size?: number; className?: string }): ReactNode {
  const size = props.size ?? 16
  const fromHost = tryService(() => iconService?.fileIcon(props.path, size))
  if (fromHost !== undefined) return fromHost
  return <FileTypeIcon path={props.path} size={size} className={props.className} />
}

/** Explorer directory row: host glyph when available, else the themed folder. */
export function ExplorerFolderIcon(props: { path: string; open: boolean; size?: number; className?: string }): ReactNode {
  const size = props.size ?? 16
  const fromHost = tryService(() => iconService?.folderIcon(props.path, props.open, size))
  if (fromHost !== undefined) return fromHost
  return <FolderGlyph path={props.path} open={props.open} size={size} className={props.className} />
}

// ------------------------------------------------------------- file kinds

/**
 * Raster formats the editor previews as pictures.
 *
 * SVG is deliberately NOT here: it is UTF-8 markup, editing it as text is
 * genuinely useful, and the host only ships base64 for files it classified as
 * binary — an SVG would arrive as text with no payload, so an "image" tab could
 * neither render it nor edit it (reported by review 2026-11-23). `mimeFor` keeps
 * the `image/svg+xml` entry for callers that only need a MIME type.
 */
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif'])
const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  pdf: 'application/pdf',
}

function extOf(path: string): string {
  const name = path.replace(/\\/g, '/').split('/').pop() ?? path
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

export function isImageFile(path: string): boolean {
  return IMAGE_EXTS.has(extOf(path))
}

export function mimeFor(path: string): string {
  return MIME[extOf(path)] ?? 'application/octet-stream'
}

/** True for a file that always opens as a preview, never as a diff. */
export function isPreviewOnlyFile(path: string): boolean {
  const kind = previewKindOf(path)
  return kind === 'image' || isBytePreview(kind)
}

/**
 * Status → CSS class: `?` becomes `q` (untracked), `!` becomes `x` (ignored)
 * and any two-letter conflict state collapses to its first letter.
 */
export function gitStatusClass(status: string): string {
  if (status === '?') return 'q'
  if (status === '!') return 'x'
  return status.length > 1 ? (status[0] as string) : status
}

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
export function gitLetter(status: string | undefined): string {
  if (status === undefined || status === '') return ''
  if (status === '!') return 'I'
  return status.length > 1 ? (status[0] as string) : status
}

/** Base name of a POSIX path. */
export function baseName(path: string): string {
  const parts = path.replace(/\/+$/, '').split('/')
  return parts[parts.length - 1] ?? path
}

/** Parent directory of a POSIX path (`/` when at the root). */
export function dirName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const cut = trimmed.lastIndexOf('/')
  return cut <= 0 ? '/' : trimmed.slice(0, cut)
}

/** Relative time in the UI language (seconds → "3 分钟前"). */
export function relTime(unixSeconds: number, lang: 'zh' | 'en'): string {
  if (unixSeconds <= 0) return ''
  const delta = Math.max(0, Math.floor(Date.now() / 1000 - unixSeconds))
  const zh = lang === 'zh'
  if (delta < 60) return zh ? '刚刚' : 'just now'
  if (delta < 3600) {
    const n = Math.floor(delta / 60)
    return zh ? `${n} 分钟前` : `${n} min ago`
  }
  if (delta < 86400) {
    const n = Math.floor(delta / 3600)
    return zh ? `${n} 小时前` : `${n} h ago`
  }
  if (delta < 86400 * 30) {
    const n = Math.floor(delta / 86400)
    return zh ? `${n} 天前` : `${n} d ago`
  }
  const d = new Date(unixSeconds * 1000)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Absolute timestamp for tooltips. */
export function fullTime(unixSeconds: number): string {
  if (unixSeconds <= 0) return ''
  const d = new Date(unixSeconds * 1000)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

// ---------------------------------------------------------- modal + toast

interface ModalRequest {
  id: number
  kind: 'confirm' | 'prompt' | 'choice'
  title: string
  text: string
  danger: boolean
  okText: string | undefined
  cancelText: string | undefined
  initial: string
  placeholder: string | undefined
  /** Choice buttons for kind 'choice'; resolving with a choice id or undefined (cancel/dismiss). */
  choices?: readonly { id: string; label: string; danger?: boolean }[]
  resolve: (value: string | boolean | undefined) => void
}

interface ToastItem {
  id: number
  text: string
  error: boolean
}

let modalSeq = 0
let modalRequest: ModalRequest | undefined
let toasts: ToastItem[] = []
/** Mounted dialog hosts in mount order: the first one renders the portal. */
let hostOwners: symbol[] = []
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Dismiss the question that is on screen, if any, as "cancelled".
 *
 * `modalRequest` is a SINGLE slot: a second `confirmDialog`/`promptDialog` used
 * to overwrite the pending one without settling its promise, so every awaiter
 * hung forever. That is not academic — the workspace-switch guard awaits a
 * confirm and holds a module-level `busy` flag while it does, so one overwritten
 * dialog made every later dirty switch silently do nothing until a reload. The
 * newest question is the one the user can actually answer; the older one is
 * answered "cancelled" here.
 *
 * Callers must therefore SERIALIZE: await one dialog before opening the next.
 * A second dialog does not queue — it resolves the first as cancelled
 * without asking, which an inattentive awaiter reads as a user "no".
 */
function dismissPendingModal(): void {
  const pending = modalRequest
  if (pending === undefined) return
  modalRequest = undefined
  pending.resolve(pending.kind === 'prompt' ? undefined : false)
}

/** Themed confirm; resolves false when dismissed. */
export function confirmDialog(opts: {
  title: string
  text?: string
  danger?: boolean
  okText?: string
  cancelText?: string
}): Promise<boolean> {
  dismissPendingModal()
  return new Promise<boolean>((resolve) => {
    modalSeq += 1
    modalRequest = {
      id: modalSeq,
      kind: 'confirm',
      title: opts.title,
      text: opts.text ?? '',
      danger: opts.danger === true,
      okText: opts.okText,
      cancelText: opts.cancelText,
      initial: '',
      placeholder: undefined,
      resolve: (value) => resolve(value === true),
    }
    emit()
  })
}

/**
 * Themed multi-choice confirm; resolves the chosen choice id, or undefined
 * when dismissed/cancelled. For decisions a boolean cannot express
 * (overwrite vs skip vs cancel).
 */
export function choiceDialog(opts: {
  title: string
  text?: string
  choices: readonly { id: string; label: string; danger?: boolean }[]
  cancelText?: string
}): Promise<string | undefined> {
  dismissPendingModal()
  return new Promise<string | undefined>((resolve) => {
    modalSeq += 1
    modalRequest = {
      id: modalSeq,
      kind: 'choice',
      title: opts.title,
      text: opts.text ?? '',
      danger: false,
      okText: undefined,
      cancelText: opts.cancelText,
      initial: '',
      placeholder: undefined,
      choices: opts.choices,
      resolve: (value) => resolve(typeof value === 'string' ? value : undefined),
    }
    emit()
  })
}

/** Themed prompt; resolves undefined when dismissed. */
export function promptDialog(opts: {
  title: string
  text?: string
  initial?: string
  placeholder?: string
  okText?: string
  cancelText?: string
}): Promise<string | undefined> {
  dismissPendingModal()
  return new Promise<string | undefined>((resolve) => {
    modalSeq += 1
    modalRequest = {
      id: modalSeq,
      kind: 'prompt',
      title: opts.title,
      text: opts.text ?? '',
      danger: false,
      okText: opts.okText,
      cancelText: opts.cancelText,
      initial: opts.initial ?? '',
      placeholder: opts.placeholder,
      resolve: (value) => resolve(typeof value === 'string' ? value : undefined),
    }
    emit()
  })
}

/** Transient status message (bottom-right, auto-dismiss). */
export function toast(text: string, error = false): void {
  const id = ++modalSeq
  toasts = [...toasts, { id, text, error }]
  emit()
  const timer = setTimeout(() => {
    toasts = toasts.filter(t => t.id !== id)
    emit()
  }, error ? 6000 : 2600)
  timer.unref?.()
}

/** Dismiss the open modal without a decision. */
function closeModal(): void {
  modalRequest = undefined
  emit()
}

/**
 * The single host that renders the modal + toast layer.
 *
 * Two mount points now exist (the sidebar panel and the conversation-view
 * editor), so ownership is arbitrated: the first mounted host renders, and a
 * later one takes over only after the first unmounts — otherwise every
 * confirm dialog would paint twice.
 */
export function DialogHost(): ReactNode {
  const request = useSyncExternalStore(subscribe, () => modalRequest)
  const items = useSyncExternalStore(subscribe, () => toasts)
  const owners = useSyncExternalStore(subscribe, () => hostOwners)
  const mine = useRef<symbol>(Symbol('rvs-dialog-host'))
  useEffect(() => {
    const id = mine.current
    if (!hostOwners.includes(id)) {
      hostOwners = [...hostOwners, id]
      emit()
    }
    return () => {
      hostOwners = hostOwners.filter(owner => owner !== id)
      emit()
    }
  }, [])
  if (typeof document === 'undefined') return null
  if (owners[0] !== mine.current) return null
  return createPortal(
    <>
      {request !== undefined && <ModalCard key={request.id} request={request} />}
      {/* Toast is the plugin's only report channel for "已上传 / 删除失败 / 已推送":
          without a live region a screen reader never heard any of it (WCAG 4.1.3).
          The stack is mounted even while empty so the region EXISTS before the
          message arrives — a `role=status` region inserted together with its text
          is announced by some screen readers and missed by others. It stays
          polite; an error item asserts on its own, so a failure interrupts and a
          success does not. (An empty stack is a zero-sized fixed box: no paint.) */}
      <div className="rvs-toasts" role="status" aria-live="polite">
        {items.map(item => (
          <div
            key={item.id}
            className={item.error ? 'rvs-toast error' : 'rvs-toast'}
            role={item.error ? 'alert' : undefined}
          >{item.text}</div>
        ))}
      </div>
    </>,
    document.body,
  )
}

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
export function focusables(root: HTMLElement | null): HTMLElement[] {
  if (root === null) return []
  return Array.from(root.querySelectorAll<HTMLElement>(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  ))
}

/** Options of {@link useModalFocus}: the modal-focus contract shared by the non-kit dialogs. */
export interface ModalFocusOptions {
  /** Whether the dialog is on screen; the trap and the focus hand-back live only while true. */
  open: boolean
  /** The dialog box whose focusables are cycled (its overlay/mask is NOT part of the trap). */
  boxRef: RefObject<HTMLElement | null>
  /** Escape (ignoring IME composition): the dialog's own close action. */
  onClose: () => void
  /** Element focused on open; defaults to the first focusable inside the box. */
  initialFocusRef?: RefObject<HTMLElement | null>
  /** Focus AND select the initial field (prompt-style), for a text input. */
  selectInitial?: boolean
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
export function useModalFocus(options: ModalFocusOptions): void {
  const { open, boxRef, onClose, initialFocusRef, selectInitial } = options
  const openerRef = useRef<HTMLElement | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const initialRef = useRef(initialFocusRef)
  initialRef.current = initialFocusRef
  const selectRef = useRef(selectInitial)
  selectRef.current = selectInitial
  useEffect(() => {
    if (!open) return
    openerRef.current = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)
    // One tick so the dialog's own first render (and a parent that re-renders on
    // open) has committed its controls before we pick one.
    const focusTimer = window.setTimeout(() => {
      const box = boxRef.current
      if (box === null) return
      const target = initialRef.current?.current ?? focusables(box)[0]
      target?.focus()
      // `tagName` instead of `instanceof HTMLInputElement`: some jsdom gates only
      // install a subset of the DOM globals, and the behaviour is the same.
      if (selectRef.current === true && target !== undefined && target.tagName === 'INPUT') {
        (target as HTMLInputElement).select()
      }
    }, 0)
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing === true || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        closeRef.current()
        return
      }
      if (e.key !== 'Tab') return
      const box = boxRef.current
      if (box === null) return
      const items = focusables(box)
      if (items.length === 0) return
      const first = items[0] as HTMLElement
      const last = items[items.length - 1] as HTMLElement
      const active = document.activeElement
      const inside = active !== null && box.contains(active)
      if (e.shiftKey) {
        // Shift+Tab at the first control (or focus already outside) wraps to the last.
        if (!inside || active === first) {
          e.preventDefault()
          last.focus()
        }
      } else if (!inside || active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('keydown', onKey, true)
      const opener = openerRef.current
      if (opener !== null && document.body.contains(opener)) opener.focus()
    }
  }, [open, boxRef])
}

function ModalCard(props: { request: ModalRequest }): ReactNode {
  const { request } = props
  const [value, setValue] = useState(request.initial)
  const inputRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  /** Focus is returned here when the dialog goes away. */
  const openerRef = useRef<HTMLElement | null>(
    typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null),
  )
  const t = makeT(detectLang())

  useEffect(() => {
    // A prompt starts in its input; a confirmation starts on the safe button.
    if (request.kind === 'prompt') {
      inputRef.current?.focus()
      inputRef.current?.select()
    } else {
      cancelRef.current?.focus()
    }
    return () => {
      const opener = openerRef.current
      if (opener !== null && document.body.contains(opener)) opener.focus()
    }
  }, [request.kind])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // An IME candidate window owns Enter/Escape while composing: acting here
      // would resolve the prompt with a half-composed value (or cancel it while
      // the candidate list is open).
      if (e.isComposing === true || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        request.resolve(request.kind === 'prompt' ? undefined : false)
        closeModal()
      } else if (e.key === 'Enter' && request.kind === 'prompt' && e.target === inputRef.current) {
        e.preventDefault()
        request.resolve(value)
        closeModal()
      } else if (e.key === 'Tab') {
        // Keep focus inside the dialog (first <-> last).
        const items = focusables(boxRef.current)
        if (items.length === 0) return
        const first = items[0] as HTMLElement
        const last = items[items.length - 1] as HTMLElement
        const active = document.activeElement
        if (e.shiftKey && (active === first || active === null || !boxRef.current?.contains(active))) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && (active === last || active === null || !boxRef.current?.contains(active))) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [request, value])

  const ok = (): void => {
    request.resolve(request.kind === 'prompt' ? value : true)
    closeModal()
  }
  const cancel = (): void => {
    request.resolve(request.kind === 'prompt' ? undefined : false)
    closeModal()
  }

  return (
    <div className="rvs-portal rvs-modal-mask" onMouseDown={(e) => { if (e.target === e.currentTarget) cancel() }}>
      <div ref={boxRef} className="rvs-modal-box" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="rvs-modal-title" id={titleId}>{request.title}</div>
        {request.text !== '' && <div className="rvs-modal-text">{request.text}</div>}
        {request.kind === 'prompt' && (
          <input
            ref={inputRef}
            className="rvs-input"
            value={value}
            placeholder={request.placeholder}
            onChange={(e) => setValue(e.target.value)}
          />
        )}
        <div className="rvs-modal-row">
          <button ref={cancelRef} type="button" className="rvs-modal-btn" onClick={cancel}>
            {request.cancelText ?? t('common.cancel')}
          </button>
          {request.kind === 'choice' && request.choices !== undefined
            ? request.choices.map((choice, index) => (
              <button
                key={choice.id}
                type="button"
                className={choice.danger ? 'rvs-modal-btn danger' : index === 0 ? 'rvs-modal-btn primary' : 'rvs-modal-btn'}
                onClick={(): void => { request.resolve(choice.id); closeModal() }}
              >
                {choice.label}
              </button>
            ))
            : (
              <button
                type="button"
                className={request.danger ? 'rvs-modal-btn danger' : 'rvs-modal-btn primary'}
                onClick={ok}
              >
                {request.okText ?? t('common.ok')}
              </button>
            )}
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------- context menu

export interface MenuEntry {
  label: string
  onSelect: () => void
  danger?: boolean
  disabled?: boolean
  hint?: string
  /** Renders a separator before this entry. */
  separated?: boolean
}

/**
 * Grace period after a menu appears during which a LEFT mousedown cannot close
 * it: the opening gesture itself may still deliver one (platform-dependent, and
 * a trackpad two-finger tap more often), and a panel re-render around the click
 * can shift where that event lands.
 */
const MENU_OPEN_GRACE_MS = 250

/** Portal-rendered context menu, clamped to the viewport before paint. */
export function ContextMenu(props: {
  x: number
  y: number
  entries: MenuEntry[]
  onClose: () => void
  /**
   * Extra class on the menu box, for a surface that lives OUTSIDE `.rvs-root`.
   *
   * The menu is portalled to `document.body`, so the `--rvs-*` variables defined
   * on the root never reach it: an outside surface (the change panel above the
   * composer) supplies its own palette through this hook instead of forking the
   * component.
   */
  className?: string
}): ReactNode {
  const boxRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: props.x, top: props.y })
  /** When this menu appeared (monotonic): see MENU_OPEN_GRACE_MS. */
  const openedAt = useRef(typeof performance === 'undefined' ? 0 : performance.now())
  /** Element focus must return to when the menu closes. */
  const openerRef = useRef<HTMLElement | null>(
    typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null),
  )

  /** Enabled items in DOM order (arrow navigation skips separators/disabled). */
  const itemsOf = (): HTMLButtonElement[] => {
    const box = boxRef.current
    if (box === null) return []
    return Array.from(box.querySelectorAll<HTMLButtonElement>('.rvs-menu-item:not([disabled])'))
  }

  /**
   * Keyboard access to the menu.
   *
   * Opening it focuses the first item; ↑/↓/Home/End move, Enter/Space activate
   * (native button semantics), Esc closes (the window listener above), and the
   * previously focused element gets focus back on unmount. Without this the
   * menu was pointer-only: a keyboard user could open it (Shift+F10) and then
   * had no way to choose anything and no way to know where focus was.
   */
  useEffect(() => {
    itemsOf()[0]?.focus()
    return () => {
      const opener = openerRef.current
      if (opener !== null && document.body.contains(opener)) opener.focus()
    }
  }, [])

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return
    e.preventDefault()
    const items = itemsOf()
    if (items.length === 0) return
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? items.length - 1
        : e.key === 'ArrowDown'
          ? (at + 1) % items.length
          : (at <= 0 ? items.length - 1 : at - 1)
    items[next]?.focus()
  }

  useLayoutEffect(() => {
    const box = boxRef.current
    if (box === null) return
    const edge = 8
    const rect = box.getBoundingClientRect()
    const left = Math.max(edge, Math.min(props.x, window.innerWidth - rect.width - edge))
    const top = Math.max(edge, Math.min(props.y, window.innerHeight - rect.height - edge))
    setPos({ left, top })
  }, [props.x, props.y])

  /**
   * The menu's four window listeners are installed ONCE and read the close
   * handler through a ref. They used to depend on `[props]`, and `props` is a
   * fresh object every render, so any re-render while the menu was open tore
   * down and re-added all four — and a caller passing an inline arrow would
   * have churned them even with a narrower dep list.
   */
  const onCloseRef = useRef(props.onClose)
  useEffect(() => {
    onCloseRef.current = props.onClose
  })

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      // The right-click that opened this menu can deliver one more mousedown
      // (platform-dependent; a trackpad two-finger tap does it more often), and
      // the closing job belongs to LEFT presses anyway: a fresh right-click
      // opens a NEW menu, which replaces this one without needing a close.
      if (e.button === 2) return
      if (performance.now() - openedAt.current < MENU_OPEN_GRACE_MS) return
      if (boxRef.current?.contains(e.target as Node) === true) return
      onCloseRef.current()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onCloseRef.current()
    }
    const onResize = (): void => onCloseRef.current()
    const onScroll = (e: Event): void => {
      // Only the PAGE scrolling moves the world under the menu. Element
      // scrollers (the file tree, the chat log, the SCM list) fire scroll events
      // while background work lands — a git status refresh was enough to close
      // the menu the moment it opened, which read as "the menu flashes and never
      // opens". The menu is portaled at fixed viewport coordinates, so those
      // scrolls do not invalidate it.
      const target = e.target
      if (target instanceof Node && target !== document && target !== document.documentElement && target !== document.body) return
      onCloseRef.current()
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [])

  if (typeof document === 'undefined') return null
  return createPortal(
    <div className="rvs-portal">
      <div
        ref={boxRef}
        className={props.className === undefined ? 'rvs-menu' : `rvs-menu ${props.className}`}
        role="menu"
        style={{ left: pos.left, top: pos.top }}
        onKeyDown={onMenuKeyDown}
        // The Explorer opens this menu on pointerdown; the menu can therefore
        // be under the cursor by the time the browser dispatches `contextmenu`.
        // That event then targets a menu item (a portal child outside the row's
        // own handler), so the row never sees it and the native browser menu
        // appears on top. Swallow it on the menu itself.
        onContextMenu={(e) => { e.preventDefault() }}
      >
        {props.entries.map((entry, index) => (
          <div key={`${entry.label}-${index}`}>
            {entry.separated === true && index > 0 && <div className="rvs-menu-sep" />}
            <button
              type="button"
              role="menuitem"
              className={entry.danger === true ? 'rvs-menu-item danger' : 'rvs-menu-item'}
              disabled={entry.disabled === true}
              onClick={() => {
                // A menu entry can open confirmDialog/promptDialog. ModalCard
                // captures `document.activeElement` when it first renders;
                // while the menu is still mounted that is this item, which
                // unmounts with the menu — so the dialog later restored focus
                // to <body>. Hand focus back to the menu's opener BEFORE
                // onClose()/onSelect() run, so the dialog captures the same
                // trigger that the menu's own cleanup returns to (audit S-30).
                const opener = openerRef.current
                if (opener !== null && document.body.contains(opener)) opener.focus()
                props.onClose()
                entry.onSelect()
              }}
            >
              <span>{entry.label}</span>
              {entry.hint !== undefined && <span className="rvs-menu-hint">{entry.hint}</span>}
            </button>
          </div>
        ))}
      </div>
    </div>,
    document.body,
  )
}

/** Hook: context-menu state + the handler that opens it. */
export function useContextMenu(): {
  menu: { x: number; y: number; entries: MenuEntry[] } | undefined
  open: (x: number, y: number, entries: MenuEntry[]) => void
  close: () => void
} {
  const [menu, setMenu] = useState<{ x: number; y: number; entries: MenuEntry[] } | undefined>(undefined)
  const open = useCallback((x: number, y: number, entries: MenuEntry[]): void => {
    setMenu({ x, y, entries })
  }, [])
  const close = useCallback((): void => setMenu(undefined), [])
  return { menu, open, close }
}

// -------------------------------------------------------------- utilities

/**
 * Copy text to the clipboard, falling back to a hidden textarea.
 *
 * Resolves true only when a path actually landed the text (the clipboard
 * API resolved, or the textarea `execCommand('copy')` returned true) —
 * callers that toast a confirmation must look at this, or a denied
 * clipboard silently leaves the previous clipboard contents in place.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Fall through: the clipboard API is unavailable over plain HTTP origins.
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    return copied
  } catch {
    return false
  }
}

export interface SegmentedProps<T extends string> {
  value: T
  options: { id: T; label: string; title?: string }[]
  onChange: (value: T) => void
}

/** The small segmented control used by the diff and preview toolbars. */
export function Segmented<T extends string>(props: SegmentedProps<T>): ReactNode {
  return (
    <span className="rvs-seg">
      {props.options.map(option => createElement('button', {
        key: option.id,
        type: 'button',
        title: option.title,
        'aria-pressed': props.value === option.id,
        className: props.value === option.id ? 'active' : '',
        onClick: () => props.onChange(option.id),
      }, option.label))}
    </span>
  )
}

/** A toolbar icon button. */
export function IconButton(props: {
  title: string
  onClick: () => void
  children: ReactNode
  danger?: boolean
  disabled?: boolean
  className?: string
}): ReactNode {
  return (
    <button
      type="button"
      className={`rvs-hbtn${props.danger === true ? ' danger' : ''}${props.className !== undefined ? ` ${props.className}` : ''}`}
      title={props.title}
      aria-label={props.title}
      disabled={props.disabled === true}
      onClick={(e) => {
        e.stopPropagation()
        props.onClick()
      }}
    >
      {props.children}
    </button>
  )
}

/** Spinner used in busy buttons. */
export function MiniSpinner(): ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" style={{ verticalAlign: '-2px' }}>
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.25" />
      <path d="M 8 1.5 A 6.5 6.5 0 0 1 14.5 8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur="0.9s" repeatCount="indefinite" />
      </path>
    </svg>
  )
}
