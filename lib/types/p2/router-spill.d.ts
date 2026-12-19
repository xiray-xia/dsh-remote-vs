import type { Context } from '@deepseek-ai/cordis';
import { SpillStore } from '@deepseek-ai/dsh-spill';
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill';
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox';
/**
 * The policy every remote spill write runs under: `workspace-write` fenced
 * to the spill directory itself. The spill artifact is Host-side state, and
 * sandbox policies are priced PER CALL — mirroring the deployment mode here
 * meant a read-only default made the helper fence reject every spill write,
 * after which the caller silently kept the oversized result inline.
 */
export declare function spillWritePolicy(dir: string): SandboxExecutionPolicy;
export declare class TransparentSpillStore extends SpillStore {
    static inject: string[];
    /** Hosts already TTL-swept by THIS process (one `find` per host, not per spill). */
    private readonly sweptAliases;
    /** session id -> directories written for it, for the best-effort dispose prune. */
    private readonly sessionDirs;
    constructor(ctx: Context);
    private get local();
    private get remote();
    private effective;
    saveText(input: SaveTextSpill): Promise<SpillRef>;
    /**
     * Sweep one host's spill root once per process.
     *
     * The marker is set BEFORE awaiting so two concurrent first spills on the same
     * host cannot both issue the sweep; a failed sweep still leaves the host marked
     * (retention is a nicety, retrying it on every spill would be a tax).
     */
    private sweepOnce;
    /** Remember one written directory for the dispose prune (bounded, oldest first). */
    private remember;
    /** Best-effort TTL check for the directories one session wrote. Never throws. */
    private pruneSession;
    private warn;
}
/** Function-plugin entry: registration retries through the toggle collision window (see register-router.ts). */
export default function apply(ctx: Context): void;
