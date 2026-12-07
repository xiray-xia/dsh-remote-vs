/**
 * Material Icon Theme artwork and rule tables for the remote directory tree.
 *
 * GENERATED — do not edit by hand. Regenerate with `node scripts/gen-file-icons.mjs`
 * after changing the manifest there; the gate (`scripts/check-file-icons.mjs`)
 * pins every table below, so a hand edit also turns it red.
 *
 * Artwork: Material Icon Theme (material-extensions), MIT — the license text
 * ships in THIRD-PARTY-NOTICES.md. Only the subset the rule tables can resolve
 * is emitted: a remote tree shows a few hundred basenames, not a marketplace,
 * and the client bundle is loaded on every page.
 *
 * Inputs this file was generated from (verify before trusting a regeneration):
 *   rules  sha256 d91aeeaa44c32971357668f63f02aef511d99e71a438b65506f5c569cc047ae6
 *   svgs   sha256 d260a0b1ef993ed7acbf28c0ccd2b9e4de4c789599581c6c3b174191442fe8ce
 *   icons  149 / 1256 upstream icons emitted
 *
 * Each `body` is the inner markup of a 16 px-baseline SVG; `viewBox` is carried
 * verbatim because upstream grids differ (16, 24, 32, 512…). No body carries an
 * `id`, `<defs>`, inline `style` or event handler: rows render the body inline,
 * so a duplicated id would land in the document once per row.
 */
export interface IconArt {
    /** Upstream `viewBox`; the tree draws it square at the requested size. */
    viewBox: string;
    /** Inner SVG markup (paths only). */
    body: string;
}
/** Every icon the tables can resolve, plus the three fallbacks. */
export declare const ICON_ART: Readonly<Record<string, IconArt>>;
/** Extension (lower-cased, last-or-earlier dot segment) → icon. */
export declare const FILE_EXT_ICON: Readonly<Record<string, string>>;
/** Exact basename (lower-cased) → icon; wins before any extension match. */
export declare const FILE_NAME_ICON: Readonly<Record<string, string>>;
/** Directory name (lower-cased) → closed-folder icon. */
export declare const FOLDER_NAME_ICON: Readonly<Record<string, string>>;
/**
 * Directory name (lower-cased) → expanded-folder icon. Only names whose icon has
 * an upstream "-open" variant appear here; everything else keeps its closed art.
 */
export declare const FOLDER_NAME_ICON_OPEN: Readonly<Record<string, string>>;
