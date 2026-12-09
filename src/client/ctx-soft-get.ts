/**
 * Soft `ctx.get(name)` read shared by the client surfaces.
 *
 * The client inject list is prefetch-only, so sibling services (betterSidebar,
 * workspaces, sessions, …) have no typed Context key and may not exist at all
 * on an older host. Every call site used to spell the same guarded cast —
 * read `get?`, bail out when it is not a function, and let an outer catch
 * absorb the rest — so the idiom lives here once: a missing `get`, a throwing
 * `get`, and a missing service all read as `undefined`, which every caller
 * already treats as "feature absent". `this` stays the context, as with the
 * direct method call the guarded sites replaced.
 */
import type { Context } from '@deepseek-ai/cordis'

/** The service named `name`, or `undefined` when the host does not offer it. */
export function softGet(ctx: Context, name: string): unknown {
  try {
    const get = (ctx as unknown as { get?(name: string): unknown }).get
    return typeof get === 'function' ? get.call(ctx, name) : undefined
  } catch {
    return undefined
  }
}
