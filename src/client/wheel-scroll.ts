/**
 * Wheel handling for a scroll container that lives inside the DSH shell.
 *
 * Why this module exists
 * ----------------------
 * The shell scrolls its own panels by hand: the sidebar's "scroll handoff"
 * listener sits on an ancestor, calls `event.preventDefault()` and moves the
 * panel instead. `preventDefault` on a wheel event cancels the DEFAULT action
 * too — scrolling the element under the pointer — so a dialog's list inside that
 * subtree showed a scrollbar, took the pointer fine, and still did not move when
 * the wheel turned (the reported bug: 「浏览目录…没办法有鼠标滑轮控制滚动」).
 *
 * The fix is to take the gesture where it starts: a NON-passive wheel listener
 * on the list itself scrolls it and consumes the event, so no ancestor can
 * cancel or redirect it. The gesture is only consumed while the list can
 * actually move that way — at an edge it bubbles, so the shell's handoff keeps
 * working and the wheel never gets stuck.
 */

/** A scroll container's dimensions, as read from the element. */
export interface WheelScrollMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

/**
 * Where one wheel gesture should leave a scroll container.
 *
 * @returns the new `scrollTop`, or `undefined` when the container must let the
 *   gesture pass (there is nothing to scroll, the delta is zero, or it is
 *   already at the end the gesture points at).
 */
export function wheelScrollTarget(metrics: WheelScrollMetrics, deltaY: number): number | undefined {
  const reach = metrics.scrollHeight - metrics.clientHeight
  if (reach <= 0 || deltaY === 0) return undefined
  const next = Math.min(reach, Math.max(0, metrics.scrollTop + deltaY))
  if (next === metrics.scrollTop) return undefined
  return next
}

/** One text line, for devices that report `deltaMode: DOM_DELTA_LINE`. */
const WHEEL_LINE_PX = 24

/**
 * A wheel event's travel in pixels.
 *
 * Chromium (the Web/Electron runtime this plugin ships on) always reports
 * pixels, so the other two modes are only a fallback — but a `deltaY` of 3 that
 * means "3 lines" must not be read as 3 pixels.
 */
export function wheelDeltaPixels(event: WheelEvent, viewportHeight: number): number {
  if (event.deltaMode === 1) return event.deltaY * WHEEL_LINE_PX
  if (event.deltaMode === 2) return event.deltaY * viewportHeight
  return event.deltaY
}

/**
 * Let a scroll container own the wheel gestures that start on it.
 *
 * The listener is attached natively and non-passively: React's `onWheel` is
 * passive at the root, where `preventDefault` is ignored (and logged).
 *
 * @returns the unbind function.
 */
export function attachWheelScroll(element: HTMLElement): () => void {
  const onWheel = (event: WheelEvent): void => {
    const target = wheelScrollTarget({
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    }, wheelDeltaPixels(event, element.clientHeight))
    // Cannot move (or nothing to scroll): leave the gesture to the shell.
    if (target === undefined) return
    element.scrollTop = target
    // Keep the ancestor handoff from cancelling this scroll or scrolling the
    // panel behind the dialog.
    event.preventDefault()
    event.stopPropagation()
  }
  element.addEventListener('wheel', onWheel, { passive: false })
  return () => element.removeEventListener('wheel', onWheel)
}
