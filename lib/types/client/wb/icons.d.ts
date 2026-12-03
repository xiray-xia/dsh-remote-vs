/**
 * Icons for the workbench page.
 *
 * Self-drawn on purpose: the ported panels already carry their own inline
 * glyphs (the reference implementation drew them too), and the remote plugin's
 * `vsc/kit.tsx` icon set is about files/git/terminals. A rail icon that means
 * "agent board" belongs next to the page that uses it.
 */
import type { ReactElement } from 'react';
/**
 * The workbench rail glyph: one node above two children — the agent family the
 * page opens with, which also reads as "a board of panels".
 */
export declare function IconWorkbench(props: {
    size?: number;
}): ReactElement;
