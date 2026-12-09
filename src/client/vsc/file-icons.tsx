/**
 * File-type / folder icons for the remote DIRECTORY TREE (`RemoteExplorer`).
 *
 * Scope: the tree only. Search hits, SCM rows, commit panes, download rows and
 * the change panel keep the neutral outline glyphs from `kit.tsx` — this set is
 * deliberately not the fallback of `FileIcon` / `FolderIcon`.
 *
 * Artwork and matching rules
 * --------------------------
 * The set is Material Icon Theme art (MIT; license text in THIRD-PARTY-NOTICES.md),
 * resolved by the theme's own rule model, which is what makes a remote tree look
 * like the editor's explorer instead of like a legend of thirteen category marks:
 *
 *   1. directory → folder-name table (`src`, `node_modules`, `docs`…), else a
 *      generic folder; the expanded row swaps in the `-open` variant when the
 *      theme has one;
 *   2. file → exact basename table (`Dockerfile`, `.gitignore`, `pnpm-lock.yaml`…);
 *   3. file → extension table, scanning EVERY dot from the right (`a.tar.gz`
 *      resolves `gz` first, then `tar.gz`), which is how compound extensions and
 *      `foo.d.ts` land on the right art;
 *   4. nothing matched → the theme's neutral sheet / folder.
 *
 * The tables and the artwork live in the generated `file-icons-material.ts`: 148
 * icons over 216 extensions, curated for what a remote checkout actually holds
 * (source, but also media, fonts, packages, policies and build products), because
 * the client bundle is one eager script loaded on every page and the full theme
 * is ~1.0 MB of SVG. A handful of upstream rules are wrong for a remote
 * Android/POS checkout (`.o` → 3d, `.sig` → sml, `.img` → a photo, `.ogg` →
 * video); those overrides are applied by the generator, not patched here, so a
 * regeneration cannot silently lose them.
 *
 * Rendering
 * ---------
 * Bodies are inlined per row rather than referenced from a shared `<use>` sprite.
 * The tree is windowed (`computeTreeWindow`, ~40 rows), so the extra markup is
 * bounded, and inlining avoids the two sprite hazards: a hidden pool is not
 * allowed to be `display:none` (Chrome will not paint `<use>` targets from it),
 * and duplicated SVG ids would otherwise land in the page once per row. The
 * generator strips `id` / `<defs>` from every body and the gate re-checks it, so
 * `dangerouslySetInnerHTML` is carrying static, pinned, script-free art.
 *
 * Colour and the skin
 * -------------------
 * The art carries its own palette, so the light-scheme brightness filter in
 * `vsc.css` (`.rvs-fi`) is what keeps it legible on a white tree; the gate pins
 * the worst-case contrast that filter exists for. `.rvs-node-icon` stays a layout
 * wrapper, and the neutral glyphs never carry `.rvs-fi`.
 */
import type { ReactNode } from 'react'
import {
  FILE_EXT_ICON,
  FILE_NAME_ICON,
  FOLDER_NAME_ICON,
  FOLDER_NAME_ICON_OPEN,
  ICON_ART,
  type IconArt,
} from './file-icons-material.ts'

/** Neutral sheet for a file no rule recognises. */
const FILE_FALLBACK = 'file'
/** Generic folder, collapsed / expanded. */
const FOLDER_FALLBACK = 'folder'
const FOLDER_FALLBACK_OPEN = 'folder-open'
/**
 * The `.env` family (`.env`, `.env.local`, `.env.production`…).
 *
 * Upstream maps `.env` and `.env.local` as two separate basenames and cannot see
 * the rest of the family: the dot-scan takes the whole remainder after each dot,
 * so `.env.production` resolves "env.production" and never falls back to "env".
 * The hand-drawn set treated every `.env*` file as config; that rule is kept.
 */
const ENV_FAMILY_ICON = 'tune'
/**
 * Kernel defconfigs are named `mgk_64_k61_defconfig`, `aio1839p3_64_bsp_defconfig`
 * — no dot, so the extension scan can never reach "defconfig". The suffix is the
 * convention; AOSP change lists are full of them and a grey sheet hides the one
 * thing a reviewer scans for.
 */
const DEFCONFIG_SUFFIX = 'defconfig'
const DEFCONFIG_ICON = 'settings'

/**
 * Basename of a path that may use either separator and may carry a trailing
 * slash: the SCM panel's untracked-directory rows are `node_modules/`-shaped, and
 * without the trim the last segment would be empty and every one of them would
 * flatten to the generic folder.
 */
function baseName(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/** How a row is drawn: files match on their name, folders on the directory name. */
export interface IconLookup {
  /** Directory row (`entry.isDir`), not a file. */
  dir?: boolean
  /** Directory row is expanded; only meaningful with `dir`. */
  open?: boolean
}

/**
 * Resolve a path to an icon name from the curated set.
 *
 * Exported for the gate and for the tree: the name is the whole contract (the art
 * table is keyed by it), so a test can pin "which icon does this path get" without
 * going through React.
 */
export function iconNameOf(path: string, options: IconLookup = {}): string {
  const name = baseName(path).toLowerCase()
  if (options.dir === true) {
    const open = FOLDER_NAME_ICON_OPEN[name]
    if (options.open === true && open !== undefined) return open
    const closed = FOLDER_NAME_ICON[name]
    if (closed !== undefined) return closed
    return options.open === true ? FOLDER_FALLBACK_OPEN : FOLDER_FALLBACK
  }
  const named = FILE_NAME_ICON[name]
  if (named !== undefined) return named
  if (name === '.env' || name.startsWith('.env.')) return ENV_FAMILY_ICON
  if (name.endsWith(DEFCONFIG_SUFFIX)) return DEFCONFIG_ICON
  // Every dot, right to left: `.tar.gz` must beat `.gz`, and a dot-file with no
  // extension (`.bashrc`) falls through instead of reading "bashrc" as one.
  for (let at = name.length - 1; at >= 0; at -= 1) {
    if (name.charAt(at) !== '.') continue
    const extension = FILE_EXT_ICON[name.slice(at + 1)]
    if (extension !== undefined) return extension
  }
  return FILE_FALLBACK
}

/** The artwork for a path; falls back to the neutral sheet if a table drifts. */
export function iconArtOf(path: string, options: IconLookup = {}): IconArt {
  return artOfName(iconNameOf(path, options))
}

/** Artwork for a resolved icon name, with the neutral sheet as the last resort. */
function artOfName(name: string): IconArt {
  const art = ICON_ART[name] ?? ICON_ART[FILE_FALLBACK]
  if (art !== undefined) return art
  // The generated table always carries the fallback entry; this empty art
  // only keeps the return type total if the table ever drifts.
  return { viewBox: '0 0 24 24', body: '' }
}

/** Props for {@link FileTypeIcon} / {@link FolderGlyph}. */
export interface FileIconProps {
  /** Workspace-relative path (any separator); only the basename is read. */
  path: string
  /** Edge length in px, default 16. */
  size?: number
  className?: string
}

/** Props for the folder glyph: the same shape plus the expanded state. */
export interface FolderGlyphProps {
  /** Directory path; the basename selects a themed folder icon when one exists. */
  path?: string
  /** Expanded: the theme's "-open" art, when it has one for this folder. */
  open?: boolean
  /** Edge length in px, default 16. */
  size?: number
  className?: string
}

/**
 * One icon element; the art's own `viewBox` is preserved (upstream grids differ).
 *
 * `data-icon` names the resolved icon on the element itself. It is a styling hook
 * first (the light theme recolours the generic folder through it) and a debugging
 * hook second: the row's glyph is then answerable from the DOM, not from the path.
 */
function iconElement(name: string, size: number, className: string | undefined): ReactNode {
  const art = artOfName(name)
  return (
    <svg
      width={size}
      height={size}
      viewBox={art.viewBox}
      // Fill-less paths in the upstream art are transparent layout boxes; the
      // root must not let them inherit a paint, or a whole-square path would
      // stamp a black sheet behind the real glyph.
      fill="none"
      className={className === undefined ? 'rvs-fi' : `rvs-fi ${className}`}
      data-icon={name}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: art.body }}
    />
  )
}

/** File-type icon for a tree row. */
export function FileTypeIcon(props: FileIconProps): ReactNode {
  return iconElement(iconNameOf(props.path), props.size ?? 16, props.className)
}

/** Folder icon for a tree row, named where the theme knows the directory. */
export function FolderGlyph(props: FolderGlyphProps): ReactNode {
  const name = iconNameOf(props.path ?? '', { dir: true, open: props.open === true })
  return iconElement(name, props.size ?? 16, props.className)
}
