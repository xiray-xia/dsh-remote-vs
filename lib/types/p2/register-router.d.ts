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
import type { Context } from '@deepseek-ai/cordis';
export interface RegisterRouterOptions {
    /** Test seam: shorten the backoff so gates do not wait on production delays. */
    firstDelayMs?: number;
    maxDelayMs?: number;
    /** Log an error once collisions outlast this; retries continue regardless. */
    escalateAfterMs?: number;
}
/**
 * Construct a router service, retrying while its root name is still held by
 * the previous (stock) registration. The retry timer is owned by this fiber
 * via ctx.effect, so unloading the fiber cancels a pending retry instead of
 * registering a service nobody owns any more.
 */
export declare function registerRouterService(ctx: Context, name: string, create: () => unknown, options?: RegisterRouterOptions): void;
