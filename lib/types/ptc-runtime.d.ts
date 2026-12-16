/**
 * Remote-PTC preset runtime: one scoped `ptcRuntime` service with a local
 * world and a remote world.
 *
 * The preset's `tool-registry-ptc` and this provider share a named isolate
 * realm, so the global `ptc-runtime` row (and every stock PTC session) stays
 * untouched. Local worlds delegate to an ordinary Node PTC runtime; remote
 * worlds use a second Node PTC runtime whose subprocess and sandbox seams are
 * bound to the durable PTC helper link (control streams + per-host helper
 * path) and the remote routing rules.
 */
import type { Context } from '@deepseek-ai/cordis';
export declare const name = "remote-ptc-runtime";
/** Services the inner Node runtimes read through our fiber's context proxy. */
export declare const inject: string[];
export declare function apply(ctx: Context): void;
declare const _default: {
    name: string;
    inject: string[];
    apply: typeof apply;
};
export default _default;
