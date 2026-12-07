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
import type { ReactNode } from 'react';
import { type IconArt } from './file-icons-material.ts';
/** How a row is drawn: files match on their name, folders on the directory name. */
export interface IconLookup {
    /** Directory row (`entry.isDir`), not a file. */
    dir?: boolean;
    /** Directory row is expanded; only meaningful with `dir`. */
    open?: boolean;
}
/**
 * Resolve a path to an icon name from the curated set.
 *
 * Exported for the gate and for the tree: the name is the whole contract (the art
 * table is keyed by it), so a test can pin "which icon does this path get" without
 * going through React.
 */
export declare function iconNameOf(path: string, options?: IconLookup): string;
/** The artwork for a path; falls back to the neutral sheet if a table drifts. */
export declare function iconArtOf(path: string, options?: IconLookup): IconArt;
/** Props for {@link FileTypeIcon} / {@link FolderGlyph}. */
export interface FileIconProps {
    /** Workspace-relative path (any separator); only the basename is read. */
    path: string;
    /** Edge length in px, default 16. */
    size?: number;
    className?: string;
}
/** Props for the folder glyph: the same shape plus the expanded state. */
export interface FolderGlyphProps {
    /** Directory path; the basename selects a themed folder icon when one exists. */
    path?: string;
    /** Expanded: the theme's "-open" art, when it has one for this folder. */
    open?: boolean;
    /** Edge length in px, default 16. */
    size?: number;
    className?: string;
}
/** File-type icon for a tree row. */
export declare function FileTypeIcon(props: FileIconProps): ReactNode;
/** Folder icon for a tree row, named where the theme knows the directory. */
export declare function FolderGlyph(props: FolderGlyphProps): ReactNode;
