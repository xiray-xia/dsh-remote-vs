/**
 * Shared presentational bits: theme-inheriting inline styles (transparent
 * surfaces, currentColor text, hairline borders) that read well in both
 * DSH light and dark themes without knowing token names.
 */
import type { CSSProperties, ReactNode } from 'react';
export declare const hairline: CSSProperties;
/**
 * No `outline: 'none'` on the text controls below: an inline style cannot
 * express `:focus-visible`, so suppressing the outline made keyboard focus
 * invisible on every consumer (audit SHOULD-5). The UA focus ring shows
 * instead; layout is unaffected because outlines do not participate in it.
 * The hand-inlined dialog inputs (DirectoryFlow / picker / transfer) have no
 * shared object to fix, so they brighten their border on focus instead.
 */
export declare const inputStyle: CSSProperties;
/**
 * Host-form dropdown that follows the DSH theme in BOTH states. The pill
 * surface, radius, hover/open ring and popup live in the `.rvs-dropdown`
 * class (vsc.css) so they are not shadowed by inline values; option rows use
 * the theme tokens there too. Keep only typography here for layouts built on
 * this shared token.
 * `color-scheme` is deliberately NOT set here: an inline `light dark` would
 * override the class's per-theme value. No `outline: 'none'` either — see
 * `inputStyle` above.
 */
export declare const selectStyle: CSSProperties;
export declare const btnStyle: CSSProperties;
export declare const btnPrimaryStyle: CSSProperties;
export declare const btnDangerStyle: CSSProperties;
export declare function Btn(props: {
    onClick: () => void;
    disabled?: boolean;
    kind?: 'normal' | 'primary' | 'danger';
    title?: string;
    children: ReactNode;
}): ReactNode;
/**
 * Inline loading spinner (SMIL rotation, no CSS dependency): a dim track
 * ring plus a bright arc rotating around it. Inherits text color.
 */
export declare function Spinner(props: {
    size?: number;
}): ReactNode;
export declare function Notice(props: {
    kind: 'info' | 'error';
    children: ReactNode;
}): ReactNode;
export declare function Field(props: {
    label: string;
    children: ReactNode;
}): ReactNode;
export declare function Row(props: {
    children: ReactNode;
    gap?: number;
}): ReactNode;
