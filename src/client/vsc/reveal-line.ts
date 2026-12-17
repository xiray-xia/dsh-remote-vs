/**
 * "Land here": the jump a search hit (or an `@`-reference) performs.
 *
 * Kept as one module-level helper because it has to work on an editor that is
 * ALREADY mounted — clicking a second hit in the same file must re-jump, not
 * silently do nothing (which is what a mount-only reveal does).
 */
import { EditorSelection, StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'

/** Set (or clear) the landing highlight on one line. */
export const setRevealLine = StateEffect.define<number | null>()

/**
 * The landing highlight for a jump (search hit, `@` reference): without it a
 * jump into a long file leaves the caret in a wall of identical lines and the
 * user has to hunt for it.
 */
export const revealLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = value.map(tr.changes)
    for (const effect of tr.effects) {
      if (!effect.is(setRevealLine)) continue
      next = effect.value === null
        ? Decoration.none
        : Decoration.set([Decoration.line({ class: 'rvs-reveal-line' }).range(effect.value)])
    }
    return next
  },
  provide: field => EditorView.decorations.from(field),
})

/** How long the landing highlight stays lit. */
const LIT_MS = 2600

/**
 * The pending extinguish timer of each editor.
 *
 * A second jump used to be switched off by the FIRST jump's timer: the highlight
 * is documented as ~2.6 s and jumping repeatedly in one file is an advertised
 * flow, so a new jump has to CANCEL the previous one's timer instead of letting
 * it land early. Keyed by view because more than one editor exists at a time
 * (the diff panes mount their own).
 */
const litTimers = new WeakMap<EditorView, number>()

/**
 * Light the landing line and (re)arm its extinguish timer.
 *
 * Replacing the previous timer is the whole point (see `litTimers`): without it
 * the older jump's timer fires mid-way through the newer highlight.
 */
function scheduleExtinguish(view: EditorView, lit: (position: number | null) => void): void {
  const previous = litTimers.get(view)
  if (previous !== undefined) window.clearTimeout(previous)
  const timer = window.setTimeout(() => {
    litTimers.delete(view)
    try {
      lit(null)
    } catch {
      // A disposed view: nothing to switch off.
    }
  }, LIT_MS)
  litTimers.set(view, timer)
}

/**
 * Second centring step shared by every jump: after CodeMirror has scrolled
 * its own scroller, walk the scrollable ancestors too and centre the line in
 * whatever area is actually visible. Falls back silently when there is no
 * layout (the editor's own scroll already did its best).
 */
export function centerLineInAncestors(view: EditorView, line: number): void {
  window.setTimeout(() => {
    try {
      lineElement(view, line)?.scrollIntoView({ block: 'center', inline: 'nearest' })
    } catch {
      // No layout.
    }
  }, 30)
}

/**
 * Scroll to a 1-based line, put the caret on it and light it up.
 *
 * Centering is done in TWO steps on purpose: CodeMirror scrolls its own
 * scroller, but the editor can also sit inside a taller ancestor scroller (the
 * panel height is not ours to control), and only `scrollIntoView` walks every
 * scrollable ancestor. Without the second step the line can land off-screen.
 */
export function revealLine(view: EditorView, target: number, lit: (position: number | null) => void): void {
  let line = 0
  try {
    const clamped = Math.min(Math.max(1, Math.round(target)), view.state.doc.lines)
    line = view.state.doc.line(clamped).number
    const from = view.state.doc.line(line).from
    view.dispatch({
      selection: { anchor: from },
      effects: EditorView.scrollIntoView(from, { y: 'center' }),
    })
    lit(from)
  } catch {
    // A stale line number or a disposed view: nothing to reveal.
    return
  }
  view.focus()
  centerLineInAncestors(view, line)
  scheduleExtinguish(view, lit)
}

/** The rendered `.cm-line` element for a 1-based line number, if visible. */
function lineElement(view: EditorView, line: number): HTMLElement | null {
  const position = view.state.doc.line(line).from
  if (position < view.viewport.from || position > view.viewport.to) return null
  const dom = view.domAtPos(position)
  let node: Node | null = dom.node
  while (node !== null && node !== view.dom) {
    if (node instanceof HTMLElement && node.classList.contains('cm-line')) return node
    node = node.parentNode
  }
  return null
}

/**
 * 选中一个行区间并把它带到视野中央（「上一个/下一个改动点」用）。
 *
 * 与 `revealLine` 的差别只有两点：用 `EditorSelection.range` 把整段选起来（一个
 * 改动块常常有好几行，只放一个 caret 看不出这次改动有多大），以及**不**点灯 —
 * 改动块本身已经有自己的绿/红背景，再叠一层 landing 蓝只会糊成第三种颜色。
 *
 * `from` / `to` 都是 **1-based 行号**（与 `revealLine` 同一套语义），越界夹到文件
 * 首尾，`from > to` 时自动对调。`lit` 与 `revealLine` 同义，给那些需要额外提示
 * 的调用方留口子（传 null 收灯，`LIT_MS` 后自动熄灭）。
 */
export function revealRange(
  view: EditorView,
  from: number,
  to: number,
  lit?: (position: number | null) => void,
): void {
  let line = 0
  try {
    const total = view.state.doc.lines
    const firstNumber = Math.min(Math.max(1, Math.round(Math.min(from, to))), total)
    const lastNumber = Math.min(Math.max(firstNumber, Math.round(Math.max(from, to))), total)
    const first = view.state.doc.line(firstNumber)
    const last = view.state.doc.line(lastNumber)
    line = firstNumber
    view.dispatch({
      selection: EditorSelection.range(first.from, last.to),
      effects: EditorView.scrollIntoView(first.from, { y: 'center' }),
    })
    lit?.(first.from)
  } catch {
    // A stale line number or a disposed view: nothing to reveal.
    return
  }
  view.focus()
  centerLineInAncestors(view, line)
  if (lit !== undefined) scheduleExtinguish(view, lit)
}
