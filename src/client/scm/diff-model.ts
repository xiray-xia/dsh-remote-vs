/**
 * Pure diff model: turns one `git diff` plus both file revisions into the
 * side-by-side rows the diff view renders.
 *
 * The pairing comes from git, not from a browser-side diff algorithm: the
 * unified diff says which old line maps to which new line, and this module
 * re-projects that pairing onto the two FULL files, so the view shows the
 * whole file with unchanged context and real line numbers on both sides
 * (the same model the reference implementation uses). Every row also carries
 * its hunk index, which is what makes per-hunk stage / revert possible.
 */
import { parseUnifiedDiff } from '../../git-ops.ts'
import type { DiffHunkView, DiffModel, DiffRow } from '../../protocol.ts'

/** One `@@`-parsed line pair, before projection onto the full files. */
interface Pair {
  old: string
  new: string
  oldNum: number | null
  newNum: number | null
}

/** Split a document into lines, dropping the trailing empty element. */
function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Parse the unified diff body into old/new line pairs (git's pairing).
 *
 * CONTEXT IS THE WHOLE POINT: a deleted SQL/Lua/Haskell comment line (`-- note`)
 * arrives as `--- note`, and an inserted C line `++ i;` arrives as `+++ i;` —
 * so a flat "skip anything starting with `--- ` / `+++ `" rule silently eats
 * real content lines. That dropped the line from the pairing, stopped the line
 * counters from advancing, and every row after it shifted: the deleted comment
 * was painted as a MODIFIED line, the rest of the file was flagged changed and
 * the `+/−` totals were wrong (measured on the shipped module before this fix).
 *
 * So the scan is not flat: it walks the hunk structure `parseUnifiedDiff`
 * already produced (`git-ops.ts`, the same context-aware parser the commit pane
 * trusts), where a line is content exactly when a hunk is open. File-block
 * headers can only appear BEFORE a hunk starts, which is why the ambiguity
 * disappears instead of being guessed at.
 */
export function parsePairs(diff: string): Pair[] {
  const pairs: Pair[] = []
  for (const file of parseUnifiedDiff(diff)) {
    for (const hunk of file.hunks) {
      let oldLine = hunk.oldStart
      let newLine = hunk.newStart
      for (const line of hunk.lines) {
        // `\ No newline at end of file` carries no line of its own.
        if (line.startsWith('\\')) continue
        if (line.startsWith('+')) {
          pairs.push({ old: '', new: line.slice(1), oldNum: null, newNum: newLine++ })
          continue
        }
        if (line.startsWith('-')) {
          pairs.push({ old: line.slice(1), new: '', oldNum: oldLine++, newNum: null })
          continue
        }
        pairs.push({ old: line.slice(1), new: line.slice(1), oldNum: oldLine++, newNum: newLine++ })
      }
    }
  }
  return pairs
}

export interface DiffInput {
  /** The unified diff text (`git diff ... -- <path>`). */
  diff: string
  /** Left side (HEAD or index blob; '' for a new file). */
  oldText: string
  /** Right side (index blob or worktree; '' for a deleted file). */
  newText: string
  /**
   * True when the DIFF ITSELF was capped (`DiffPayload.diffTruncated`, the
   * 2 MB `git diff | head -c` cap). Deliberately NOT set for the after-side
   * 8 MiB read cap: an untracked file has `diff: ''`, so its readable prefix
   * must still render through the ordinary model below.
   *
   * A `git diff | head -c 2 MB` can stop in the middle of a hunk, so the
   * old→new line mapping no longer holds for everything after the cut. The
   * positional fallback below would then compare shifted lines and mark
   * untouched content as changed. With this flag the model renders ONLY the
   * lines the diff actually mentions (nothing is guessed into alignment); the
   * view is read-only and hunk actions are blocked by `tab.truncated`.
   *
   * Default false: a complete diff builds exactly the model it did before.
   */
  diffTruncated?: boolean
}

/**
 * Build the render model. `rows` always covers both files completely, so a
 * one-line change in a 3000-line file still renders 3000 aligned rows.
 */
export function buildDiffModel(input: DiffInput): DiffModel {
  const files = parseUnifiedDiff(input.diff)
  const file = files[0]
  const binary = file?.binary === true || /^Binary files .* differ$/m.test(input.diff)
  if (binary) return { rows: [], hunks: [], binary: true, empty: false }

  const pairs = parsePairs(input.diff)
  const oldLines = splitLines(input.oldText)
  const newLines = splitLines(input.newText)

  const rows: DiffRow[] = []
  let id = 0
  if (input.diffTruncated === true) {
    /**
     * CAPPED payload: render only what the diff itself states.
     *
     * No positional pairing of unmentioned lines (that is the misalignment the
     * cap creates) and no trailing "everything left is an addition" loop. Each
     * parsed pair becomes one side's row exactly as git reported it; the
     * unterminated last hunk contributes what was actually read.
     */
    for (const pair of pairs) {
      const oldDel = pair.oldNum !== null && pair.newNum === null
      const newAdd = pair.newNum !== null && pair.oldNum === null
      rows.push({
        old: pair.old,
        new: pair.new,
        oldNum: pair.oldNum,
        newNum: pair.newNum,
        inNew: pair.newNum !== null,
        oldDel,
        newAdd,
        id: id++,
        hunk: -1,
      })
    }
  }

  const oldToNew = new Map<number, number | null>()
  for (const pair of pairs) {
    if (pair.oldNum !== null) oldToNew.set(pair.oldNum, pair.newNum)
  }

  let j = 1
  const push = (row: Omit<DiffRow, 'id' | 'hunk'>): void => {
    rows.push({ ...row, id: id++, hunk: -1 })
  }

  if (input.diffTruncated !== true) {
    for (let i = 1; i <= oldLines.length; i++) {
      const oldText = oldLines[i - 1] as string
      const paired = oldToNew.has(i) ? oldToNew.get(i) : undefined
      if (paired === null) {
        // Deleted line: exists only on the left.
        push({ old: oldText, new: '', oldNum: i, newNum: null, inNew: false, oldDel: true, newAdd: false })
        continue
      }
      if (paired !== undefined) {
        // Pure insertions that sit before this anchor line.
        while (j < paired) {
          push({ old: '', new: newLines[j - 1] ?? '', oldNum: null, newNum: j, inNew: true, oldDel: false, newAdd: true })
          j += 1
        }
        // `paired` comes from the diff's new-side numbering; a payload whose
        // newText lost a trailing blank line (or any other shortfall) must
        // degrade to an empty cell, not throw TypeError and lose the file.
        const newText = newLines[paired - 1] ?? ''
        const changed = oldText.replace(/\r$/, '') !== newText.replace(/\r$/, '')
        push({
          old: oldText,
          new: newText,
          oldNum: i,
          newNum: paired,
          inNew: true,
          oldDel: changed,
          newAdd: changed,
        })
        j = paired + 1
        continue
      }
      // A line git did not mention at all: align it positionally.
      const nextNew = j <= newLines.length ? (newLines[j - 1] as string) : ''
      const hasNew = j <= newLines.length
      const changed = hasNew && oldText.replace(/\r$/, '') !== nextNew.replace(/\r$/, '')
      push({
        old: oldText,
        new: nextNew,
        oldNum: i,
        newNum: hasNew ? j : null,
        inNew: hasNew,
        oldDel: changed,
        newAdd: changed,
      })
      if (hasNew) j += 1
    }
    while (j <= newLines.length) {
      push({ old: '', new: newLines[j - 1] as string, oldNum: null, newNum: j, inNew: true, oldDel: false, newAdd: true })
      j += 1
    }
  }

  // Hunk attribution by line-number range (context rows belong to a hunk too).
  const hunks: DiffHunkView[] = []
  for (const [index, hunk] of (file?.hunks ?? []).entries()) {
    hunks.push({
      index,
      oldStart: hunk.oldStart,
      newStart: hunk.newStart,
      oldCount: hunk.oldCount,
      newCount: hunk.newCount,
      heading: hunk.heading,
      startRow: -1,
      patch: hunk.patch,
    })
  }
  const hunkOf = (oldNum: number | null, newNum: number | null): number => {
    for (const hunk of hunks) {
      if (oldNum !== null && oldNum >= hunk.oldStart && oldNum < hunk.oldStart + hunk.oldCount) return hunk.index
      if (newNum !== null && newNum >= hunk.newStart && newNum < hunk.newStart + hunk.newCount) return hunk.index
    }
    return -1
  }
  for (const row of rows) {
    row.hunk = hunkOf(row.oldNum, row.newNum)
    if (row.hunk < 0) continue
    const hunk = hunks[row.hunk]
    if (hunk !== undefined && hunk.startRow < 0 && (row.oldDel || row.newAdd)) hunk.startRow = row.id
  }
  for (const hunk of hunks) {
    if (hunk.startRow < 0) {
      const row = rows.find(r => r.hunk === hunk.index)
      hunk.startRow = row?.id ?? 0
    }
  }

  const empty = rows.every(row => !row.oldDel && !row.newAdd)
  return { rows, hunks, binary: false, empty }
}

/** Added / removed line counts for the diff toolbar. */
export function diffCounts(model: DiffModel): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const row of model.rows) {
    if (row.newAdd) added += 1
    if (row.oldDel) removed += 1
  }
  return { added, removed }
}

/**
 * Where a prev/next jump lands, as an index into the ordered hunk list.
 *
 * Wraps at both ends (the last change's "next" is the first change, and the
 * first one's "previous" is the last), because a diff toolbar button that does
 * nothing at the end reads as broken. `cursor < 0` means "nothing jumped yet":
 * the first `next` lands on the first hunk and the first `previous` on the last.
 *
 * Pure, so `scripts/check-diff-ui.mjs` can pin the wrapping without a browser.
 *
 * @param count - how many hunks the model has (0 → -1, i.e. nothing to jump to).
 * @param cursor - the hunk the toolbar currently reports, or -1.
 * @param direction - 1 for "next change", -1 for "previous change".
 * @returns the hunk index to scroll to, or -1 when the model has no hunks.
 */
export function stepHunk(count: number, cursor: number, direction: 1 | -1): number {
  if (count <= 0) return -1
  if (cursor < 0 || cursor >= count) return direction === 1 ? 0 : count - 1
  return (cursor + direction + count) % count
}

/**
 * The hunk the viewport is sitting in, derived from the top visible row.
 *
 * "Sitting in" = the last change whose first row is at or ABOVE the top row, so
 * scrolling into the middle of a change keeps reporting that change (and
 * scrolling above the first one reports -1). This is what keeps the toolbar's
 * `n / N` honest when the user scrolls by hand instead of using the buttons —
 * the jump math alone would report the last button press, not the screen.
 *
 * @param startRows - first row index of each hunk, ASCENDING.
 * @param topRow - the row index at the top of the viewport (may be fractional).
 * @returns the hunk index, or -1 when the viewport is above the first hunk.
 */
export function hunkAtRow(startRows: readonly number[], topRow: number): number {
  let found = -1
  for (let index = 0; index < startRows.length; index += 1) {
    const start = startRows[index] as number
    if (start > topRow) break
    found = index
  }
  return found
}
