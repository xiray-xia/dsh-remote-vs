/**
 * Icons for the workbench page.
 *
 * Self-drawn on purpose: the ported panels already carry their own inline
 * glyphs (the reference implementation drew them too), and the remote plugin's
 * `vsc/kit.tsx` icon set is about files/git/terminals. A rail icon that means
 * "agent board" belongs next to the page that uses it.
 */
import type { ReactElement } from 'react'

/** Common wrapper: a 16-box stroked glyph. */
function glyph(size: number, children: ReactElement | ReactElement[]): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ display: 'block' }}
    >
      {children}
    </svg>
  )
}

/**
 * The workbench rail glyph: one node above two children — the agent family the
 * page opens with, which also reads as "a board of panels".
 */
export function IconWorkbench(props: { size?: number }): ReactElement {
  const size = props.size ?? 16
  return glyph(size, [
    <rect key="a" x="5.5" y="1.6" width="5" height="3.6" rx="1.1" />,
    <rect key="b" x="1.2" y="10.4" width="4.6" height="3.4" rx="1" />,
    <rect key="c" x="10.2" y="10.4" width="4.6" height="3.4" rx="1" />,
    <path key="d" d="M8 5.2v3.1M8 8.3H3.5v2.1M8 8.3h4.5v2.1" />,
  ])
}
