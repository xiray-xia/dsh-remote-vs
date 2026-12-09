/**
 * Shared presentational bits: theme-inheriting inline styles (transparent
 * surfaces, currentColor text, hairline borders) that read well in both
 * DSH light and dark themes without knowing token names.
 */
import type { CSSProperties, ReactNode } from 'react'

export const hairline: CSSProperties = { borderTop: '1px solid rgba(127,127,127,.25)' }

/**
 * No `outline: 'none'` on the text controls below: an inline style cannot
 * express `:focus-visible`, so suppressing the outline made keyboard focus
 * invisible on every consumer (audit SHOULD-5). The UA focus ring shows
 * instead; layout is unaffected because outlines do not participate in it.
 * The hand-inlined dialog inputs (DirectoryFlow / picker / transfer) have no
 * shared object to fix, so they brighten their border on focus instead.
 */
export const inputStyle: CSSProperties = {
  background: 'rgba(127,127,127,.12)',
  color: 'inherit',
  border: '1px solid rgba(127,127,127,.35)',
  borderRadius: 6,
  padding: '4px 8px',
  fontSize: 13,
  fontFamily: 'inherit',
  width: '100%',
  boxSizing: 'border-box',
}

/**
 * Native dropdown that follows the DSH theme in BOTH states: the closed box
 * uses the translucent surface, while the open option popup is painted by the
 * browser from each option's own colors. Themed through the `.rvs-dropdown`
 * class (vsc.css) — `Canvas`/`CanvasText` used to resolve against the page
 * scheme, which DSH never switches, so the dark theme kept a white list.
 * `color-scheme` is deliberately NOT set here: an inline `light dark` would
 * override the class's per-theme value.
 * No `outline: 'none'` either — see `inputStyle` above.
 */
export const selectStyle: CSSProperties = {
  background: 'rgba(127,127,127,.12)',
  color: 'inherit',
  border: '1px solid rgba(127,127,127,.35)',
  borderRadius: 6,
  padding: '3px 8px',
  fontSize: 12,
  fontFamily: 'inherit',
}

/** Option rows of the open popup: opaque, theme-following, measured ≥7:1. */
export const optionStyle: CSSProperties = {
  backgroundColor: 'var(--rvs-option-bg, Canvas)',
  color: 'var(--rvs-option-fg, CanvasText)',
}

export const btnStyle: CSSProperties = {
  background: 'rgba(127,127,127,.15)',
  color: 'inherit',
  border: '1px solid rgba(127,127,127,.35)',
  borderRadius: 6,
  padding: '3px 10px',
  fontSize: 12,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

export const btnPrimaryStyle: CSSProperties = {
  ...btnStyle,
  background: 'rgba(77,107,254,.25)',
  borderColor: 'rgba(77,107,254,.6)',
}

export const btnDangerStyle: CSSProperties = {
  ...btnStyle,
  background: 'rgba(200,60,60,.15)',
  borderColor: 'rgba(200,60,60,.5)',
}

export function Btn(props: {
  onClick: () => void
  disabled?: boolean
  kind?: 'normal' | 'primary' | 'danger'
  title?: string
  children: ReactNode
}): ReactNode {
  const style = props.kind === 'primary' ? btnPrimaryStyle : props.kind === 'danger' ? btnDangerStyle : btnStyle
  return (
    <button
      type="button"
      onClick={props.onClick}
      disabled={props.disabled === true}
      title={props.title}
      style={{ ...style, opacity: props.disabled === true ? 0.5 : 1 }}
    >
      {props.children}
    </button>
  )
}

/**
 * Inline loading spinner (SMIL rotation, no CSS dependency): a dim track
 * ring plus a bright arc rotating around it. Inherits text color.
 */
export function Spinner(props: { size?: number }): ReactNode {
  const s = props.size ?? 12
  return (
    <svg width={s} height={s} viewBox="0 0 16 16" aria-hidden="true" style={{ display: 'inline-block', verticalAlign: '-2px' }}>
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.25" />
      <path d="M 8 1.5 A 6.5 6.5 0 0 1 14.5 8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur="0.9s" repeatCount="indefinite" />
      </path>
    </svg>
  )
}

export function Notice(props: { kind: 'info' | 'error'; children: ReactNode }): ReactNode {
  return (
    <div
      // A banner is how a remote failure reaches the user (a refused write, a
      // dead link): announce it. An error asserts; informational copy is polite
      // so it does not interrupt what the user is typing.
      role={props.kind === 'error' ? 'alert' : 'status'}
      style={{
        margin: '8px 0',
        padding: '6px 10px',
        borderRadius: 6,
        fontSize: 12,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        background: props.kind === 'error' ? 'rgba(200,60,60,.15)' : 'rgba(127,127,127,.15)',
      }}
    >
      {props.children}
    </div>
  )
}

export function Field(props: { label: string; children: ReactNode }): ReactNode {
  return (
    <label style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
      <span style={{ display: 'block', opacity: 0.75, marginBottom: 3 }}>{props.label}</span>
      {props.children}
    </label>
  )
}

export function Row(props: { children: ReactNode; gap?: number }): ReactNode {
  return <div style={{ display: 'flex', alignItems: 'center', gap: props.gap ?? 8, flexWrap: 'wrap' }}>{props.children}</div>
}
