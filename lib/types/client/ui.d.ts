/**
 * Shared presentational bits: theme-inheriting inline styles (transparent
 * surfaces, currentColor text, hairline borders) that read well in both
 * DSH light and dark themes without knowing token names.
 */
import type { CSSProperties, ReactNode } from 'react';
export declare const hairline: CSSProperties;
export declare const inputStyle: CSSProperties;
/**
 * Native dropdown that follows the DSH theme in BOTH states: the closed box
 * uses the translucent surface, while the open option popup is painted by the
 * browser from each option's own colors. Themed through the `.rvs-dropdown`
 * class (vsc.css) — `Canvas`/`CanvasText` used to resolve against the page
 * scheme, which DSH never switches, so the dark theme kept a white list.
 * `color-scheme` is deliberately NOT set here: an inline `light dark` would
 * override the class's per-theme value.
 */
export declare const selectStyle: CSSProperties;
/** Option rows of the open popup: opaque, theme-following, measured ≥7:1. */
export declare const optionStyle: CSSProperties;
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
