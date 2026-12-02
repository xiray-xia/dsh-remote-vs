/**
 * Where a "show this in the tree" request lands: which directories to expand and
 * which row to scroll to.
 *
 * Why this is its own module
 * --------------------------
 * The tree is lazy and windowed, so the reveal effect has to walk from the
 * workspace root down to the target. That walk is where the reported bug lived:
 * the request carried the file's PARENT directory (the tree can only expand
 * directories), so the expanded chain was right while the row that got scrolled
 * to was the folder's — the file the user asked for stayed below the fold.
 *
 * Keeping the plan pure lets the gate drive both shapes (directory and file)
 * without mounting `RemoteExplorer`, which pulls the whole tree, the SCM cache
 * and the file system client behind it.
 */
import type { RevealRequest } from './store.tsx'

/** What one request means for the tree. */
export interface RevealPlan {
  /**
   * Directories to load and expand, from the root down.
   *
   * For a file this STOPS at its parent: a file cannot be expanded, and asking
   * for its listing would fail on a regular file.
   */
  chain: string[]
  /** Absolute row to scroll to (and, for a file, to select and focus). */
  target: string
  /** True when `target` is a file (the row must be selected and focused). */
  file: boolean
}

/** Strip trailing slashes, keeping a bare `/` meaningful. */
const strip = (path: string): string => (path === '/' ? '' : path.replace(/\/+$/, ''))

/**
 * The plan for one reveal request against the current workspace root.
 *
 * @returns `undefined` when the target is outside `root` — the tree cannot show
 *   a path it does not own, and expanding towards it would walk the panel away
 *   from the workspace the user is looking at.
 */
export function revealPlan(request: RevealRequest, root: string): RevealPlan | undefined {
  const base = strip(root)
  const target = strip(request.path)
  if (target === '' || (target !== base && !target.startsWith(`${base}/`))) return undefined
  const file = request.kind === 'file'
  // The chain EXPANDS directories; for a file that is its parent directory.
  const expandTo = file ? target.slice(0, Math.max(0, target.lastIndexOf('/'))) || base : target
  const chain: string[] = []
  let walk = base
  if (expandTo !== base) {
    for (const part of expandTo.slice(base.length).split('/')) {
      if (part === '') continue
      walk = `${walk}/${part}`
      chain.push(walk)
    }
  }
  return { chain, target, file }
}
