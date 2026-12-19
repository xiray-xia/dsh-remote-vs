//#region src/p2/register-router.ts
/** Delay before the first retry, and the cap the backoff converges to. */
const RETRY_FIRST_MS = 100;
const RETRY_MAX_MS = 2e3;
const COLLISION = /^service "[^"]+" has been registered at </;
/** Escalation threshold when the slot stays held (a stuck cascade, not a toggle blip). */
const ESCALATE_AFTER_MS = 3e4;
function isInactiveEffect(error) {
	if (!(error instanceof Error)) return false;
	return error.code === "INACTIVE_EFFECT" || error.message.includes("INACTIVE_EFFECT");
}
/** Logging must never break registration (precedent: router-spill's warn sites). */
function safeLog(run) {
	try {
		run();
	} catch {}
}
/**
* Construct a router service, retrying while its root name is still held by
* the previous (stock) registration. The retry timer is owned by this fiber
* via ctx.effect, so unloading the fiber cancels a pending retry instead of
* registering a service nobody owns any more.
*/
function registerRouterService(ctx, name, create, options) {
	const firstDelayMs = options?.firstDelayMs ?? RETRY_FIRST_MS;
	const maxDelayMs = options?.maxDelayMs ?? RETRY_MAX_MS;
	const escalateAfterMs = options?.escalateAfterMs ?? ESCALATE_AFTER_MS;
	ctx.effect(() => {
		let stopped = false;
		let timer;
		let collisions = 0;
		let firstCollisionAt = 0;
		let escalated = false;
		const attempt = () => {
			if (stopped) return;
			try {
				create();
			} catch (error) {
				if (isInactiveEffect(error)) return;
				if (!(error instanceof Error) || !COLLISION.test(error.message)) throw error;
				collisions += 1;
				if (collisions === 1) {
					firstCollisionAt = Date.now();
					safeLog(() => ctx.logger.warn("dsh-remote-vs: service %s is still held by the previous provider; retrying registration until it frees", name));
				} else if (!escalated && Date.now() - firstCollisionAt >= escalateAfterMs) {
					escalated = true;
					safeLog(() => ctx.logger.error("dsh-remote-vs: service %s still held by the previous provider after %dms; registration keeps retrying in the background", name, escalateAfterMs));
				}
				const delay = Math.min(maxDelayMs, firstDelayMs * 2 ** (collisions - 1));
				timer = setTimeout(() => {
					try {
						attempt();
					} catch (error) {
						safeLog(() => ctx.logger.error("dsh-remote-vs: service %s registration retry failed: %s", name, error instanceof Error ? error.message : String(error)));
					}
				}, delay);
				timer.unref?.();
				return;
			}
			if (collisions > 0) safeLog(() => ctx.logger.info("dsh-remote-vs: service %s registered after %d collisions", name, collisions));
		};
		attempt();
		return () => {
			stopped = true;
			if (timer !== void 0) clearTimeout(timer);
		};
	}, `dsh-remote-vs: register ${name}`);
}
//#endregion
export { registerRouterService as t };
