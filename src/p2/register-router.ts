/**
 * Deferred service registration for the transparent routers.
 *
 * Why this exists: the routers are Service subclasses whose constructor
 * registers them under the root name (fs / subprocess / spillStore /
 * fileReferences). At boot that slot is free because the bundle patch
 * disables the stock rows first. But toggling this bundle off and on in the
 * plugin page breaks the ordering: while disabled, the stock providers take
 * the root names; on re-enable the loader updates all rows CONCURRENTLY
 * (cordis-plugin-group Group.update), and the stock fiber's unload cannot
 * finish until its dependents (workingDirectory for fs, the stock shell
 * executor for subprocess) unload first. The router therefore activates
 * while the stock impl is still in the registry and its constructor throws
 * 'service "fs" has been registered at <SandboxedFileSystem>', leaving the
 * fiber permanently FAILED. The wait is temporary, not a deadlock: the
 * dependents unload to PENDING once the old impl goes inactive, which
 * releases the stock fiber so its registration is deleted. Retrying the
 * construction until it succeeds rides out that cascade instead of dying
 * on the first collision.
 *
 * Only the registry-collision error is retried; anything else on the first
 * (synchronous) attempt propagates exactly as it would from a class plugin,
 * while on an async retry it is logged and retrying stops — a throw inside
 * a timer callback would become an uncaughtException and kill the Host.
 * Construction is side-effect free
 * when it throws (registration is the constructor's first act and the throw
 * happens before the registry write), so discarding the instance is safe.
 */
import type { Context } from '@deepseek-ai/cordis'

/** Delay before the first retry, and the cap the backoff converges to. */
const RETRY_FIRST_MS = 100
const RETRY_MAX_MS = 2000

const COLLISION = /^service "[^"]+" has been registered at </

export interface RegisterRouterOptions {
  /** Test seam: shorten the backoff so gates do not wait on production delays. */
  firstDelayMs?: number
  maxDelayMs?: number
  /** Log an error once collisions outlast this; retries continue regardless. */
  escalateAfterMs?: number
}
/** Escalation threshold when the slot stays held (a stuck cascade, not a toggle blip). */
const ESCALATE_AFTER_MS = 30_000

function isInactiveEffect(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (error as { code?: unknown }).code === 'INACTIVE_EFFECT' || error.message.includes('INACTIVE_EFFECT')
}

/** Logging must never break registration (precedent: router-spill's warn sites). */
function safeLog(run: () => void): void {
  try { run() } catch { /* logger gone */ }
}

/**
 * Construct a router service, retrying while its root name is still held by
 * the previous (stock) registration. The retry timer is owned by this fiber
 * via ctx.effect, so unloading the fiber cancels a pending retry instead of
 * registering a service nobody owns any more.
 */
export function registerRouterService(
  ctx: Context,
  name: string,
  create: () => unknown,
  options?: RegisterRouterOptions,
): void {
  const firstDelayMs = options?.firstDelayMs ?? RETRY_FIRST_MS
  const maxDelayMs = options?.maxDelayMs ?? RETRY_MAX_MS
  const escalateAfterMs = options?.escalateAfterMs ?? ESCALATE_AFTER_MS
  ctx.effect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let collisions = 0
    let firstCollisionAt = 0
    let escalated = false
    const attempt = (): void => {
      if (stopped) return
      try {
        create()
      } catch (error) {
        // The fiber is unloading (its uid was cleared mid-retry): registering
        // is no longer ours to do, and throwing here would surface as an
        // uncaught timer exception instead of a clean unload.
        if (isInactiveEffect(error)) return
        if (!(error instanceof Error) || !COLLISION.test(error.message)) throw error
        collisions += 1
        if (collisions === 1) {
          firstCollisionAt = Date.now()
          safeLog(() => ctx.logger.warn('dsh-remote-vs: service %s is still held by the previous provider; retrying registration until it frees', name))
        } else if (!escalated && Date.now() - firstCollisionAt >= escalateAfterMs) {
          escalated = true
          safeLog(() => ctx.logger.error('dsh-remote-vs: service %s still held by the previous provider after %dms; registration keeps retrying in the background', name, escalateAfterMs))
        }
        const delay = Math.min(maxDelayMs, firstDelayMs * 2 ** (collisions - 1))
        timer = setTimeout(() => {
          try {
            attempt()
          } catch (error) {
            // Async retry path: the effect setup already returned, so there is
            // no loader to fail the fiber through — throwing here would land
            // in the event loop as an uncaughtException. Log and stop instead.
            safeLog(() => ctx.logger.error('dsh-remote-vs: service %s registration retry failed: %s', name, error instanceof Error ? error.message : String(error)))
          }
        }, delay)
        timer.unref?.()
        return
      }
      if (collisions > 0) safeLog(() => ctx.logger.info('dsh-remote-vs: service %s registered after %d collisions', name, collisions))
    }
    attempt()
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, `dsh-remote-vs: register ${name}`)
}
