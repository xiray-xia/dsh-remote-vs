import type { RemotePool } from './pool.ts';
import type { RemoteStore } from './store.ts';
import type { HelperAvailability, HelperKind, RemoteDeployState, RemoteManifest, RemoteProbe } from './protocol.ts';
/** Versioned install root on the remote (outside any workspace). */
export declare const REMOTE_ROOT = "~/.dsh-helpers";
/** P0 artifact identity pushed by the pipeline. */
export declare const PROBE_ARTIFACT = "probe-bundle/0.1.0";
/**
 * Local retry ledger carried on the stored deploy record. `RemoteDeployState`
 * (protocol.ts) is the wire type the browser sees, so the ledger rides along
 * as extra optional fields instead of widening that contract. It has to be
 * part of every failure write: `store.setDeploy` replaces the whole record, so
 * a write that only listed status/artifact/detail/at would reset the counter
 * and make the backoff in `worlds.createRpc` unreachable after one retry.
 */
export interface DeployFailureLedger {
    /** When the latest attempt failed (ms). Absent while the last attempt succeeded. */
    failedAt?: number | undefined;
    /** Consecutive failed attempts since the last successful deploy. */
    attempts?: number | undefined;
}
/** A stored deploy record: the wire fields plus the local retry ledger. */
export type StoredDeployState = RemoteDeployState & DeployFailureLedger;
/** The failure ledger of one stored record, with the remaining automatic wait. */
export interface DeployFailure {
    attempts: number;
    /** Milliseconds left before the next automatic attempt (0 = retry now). */
    retryInMs: number;
}
/**
 * Read the retry ledger off a stored record. `undefined` means nothing is
 * known to have failed — a host that was never deployed, or whose last attempt
 * succeeded — so callers can tell that apart from "deployed and failed"; only
 * the latter has to wait. The `status` check keeps a ledger that survived a
 * hand-edited or legacy record from gating a record that no longer says failed.
 */
export declare function deployFailure(state: RemoteDeployState | undefined): DeployFailure | undefined;
/** Map uname output to a helper platform name. */
export declare function mapPlatform(unameS: string, unameM: string): string;
/** One cached helper build (a validated .helper.json sidecar + tarball). */
export interface HelperCacheEntry {
    kind: 'executable';
    version: string;
    platform: string;
    tarball: string;
    tarballSha256: string;
    /** sha256 of the dsh-ssh-helper binary (P2's helperHash). */
    binarySha256: string;
    protocol: number;
    nodeVersion: string;
    /**
     * PTC worker bootstrap protocol embedded in this build. Older helpers may
     * omit it; a build that carries it can serve as the PTC worker process.
     */
    ptcBootstrapProtocol?: number;
}
/**
 * Charset for a cached helper version.
 *
 * The version reaches a REMOTE shell line and remote directory names, so it is
 * not "just metadata": the sidecar in the cache directory (or a vendored copy
 * seeded into it) could otherwise smuggle `'`/`;` into the install script.
 * `-` is allowed only after the first character so the value cannot look like a
 * command-line option.
 */
export declare const HELPER_VERSION_RE: RegExp;
/** Platforms `mapPlatform()` can produce; a cache entry must name one of them. */
export declare const HELPER_PLATFORMS: Set<string>;
/**
 * Identity of one vendored helper build shipped with this package.
 *
 * S-05 (SEC-S-5): the pin must NOT be keyed by the cache file name. A cache
 * directory rewritten consistently (tarball + `.helper.json`) satisfies every
 * sidecar-relative check, and the old name-keyed pin was skipped entirely by
 * copying those bytes to a new name — so a local rewrite could be uploaded as
 * the helper the plugin then trusts on the remote host. The identity below is
 * CONTENT-based (tarball bytes + binary) and applies under any file name.
 * `name` is kept only for `seedHelperCache`, which stages the vendor set under
 * its shipped names. Bump this table together with the vendor set.
 */
export interface VendoredHelperIdentity {
    /** Shipped file name — seed/verification only, NOT a trust key. */
    name: string;
    tarballSha256: string;
    binarySha256: string;
}
/** The vendored helper build(s) this package ships (values from `.tar.gz.sha256`). */
export declare const VENDORED_HELPERS: readonly VendoredHelperIdentity[];
/**
 * Name-keyed view of the vendored pins, kept for the seed path.
 *
 * The upload path no longer trusts a name (see `classifyHelperTarball`); the
 * seed still has to answer "which shipped name must hash to what" while it
 * copies the vendor set into the cache.
 */
export declare const VENDORED_HELPER_TARBALL_SHA256: Readonly<Record<string, string>>;
/**
 * What the out-of-cache pins say about one cached helper tarball.
 *
 * `mismatch` = the bytes claim a vendored identity they do not have (a shipped
 * name whose content changed, or vendored bytes with a different binary hash);
 * `self-built` = no pin can know this build (needs the explicit opt-in).
 */
export type HelperTarballPin = {
    kind: 'vendored';
    identity: VendoredHelperIdentity;
} | {
    kind: 'self-built';
} | {
    kind: 'mismatch';
    reason: string;
};
/** Classify a cached tarball against the vendored pins (name-independent). */
export declare function classifyHelperTarball(tarball: string, actualTarballSha256: string, binarySha256: string): HelperTarballPin;
/**
 * Explicit opt-in for pushing a self-built (unpinned) helper.
 *
 * The cache directory is writable by the same local user as this plugin, so an
 * unpinned build in it is indistinguishable from a consistently tampered one.
 * A maintainer who really built a helper still needs a way to stage it, and the
 * environment variable is deliberately OUTSIDE the cache so it is a separate,
 * explicit decision. Read per call so a gate can flip it.
 */
export declare function selfBuiltHelperAllowed(env?: NodeJS.ProcessEnv): boolean;
/**
 * Wire protocol this plugin's `dsh-ssh` generation speaks (see MAINTENANCE §2.7).
 *
 * Derived from the installed package instead of hardcoded: helper and client
 * handshake on a strict literal, so a constant that drifts from the package
 * silently selects a helper the handshake will reject. Before 0.23.0 this was a
 * hand-maintained `2`; the protocol-3 move (MAINTENANCE §2.51) is why it can no
 * longer be a second source of truth.
 */
export declare const EXPECTED_HELPER_PROTOCOL = 3;
/** Absolute path of one cached helper tarball; throws when it is not inside the cache. */
export declare function helperTarballPath(helper: HelperCacheEntry, dir?: string): string;
/** Scan the local helper cache; invalid/incomplete entries are skipped. */
export declare function listCachedHelpers(dir?: string): HelperCacheEntry[];
/**
 * SemVer-ish comparison for cached helper versions.
 *
 * A plain string compare picked `0.9.0` over `0.10.0` (multi-digit segments sort
 * wrong: `9` > `10`) and the pipeline then pushed an OLD helper as "ok". Numeric
 * segments compare as numbers, everything else lexicographically; a shorter
 * version loses to its own extension (`0.2` < `0.2.1`) and a numeric segment wins
 * over a pre-release one (`0.2.1` > `0.2.1-alpha.2`).
 */
export declare function compareHelperVersions(left: string, right: string): number;
/**
 * Pick a cached build for a platform (exact version pin or newest).
 *
 * `expectedProtocol` (default: this plugin's wire protocol) is part of the
 * choice: a cached build whose protocol does not match would install fine and
 * then fail the runtime handshake, so it is not a candidate at all.
 */
export declare function pickCached(platform: string, version?: string, expectedProtocol?: number): HelperCacheEntry | undefined;
/**
 * Smallest embedded PTC worker protocol this plugin can drive.
 *
 * The host runtime (`@deepseek-ai/dsh-ptc-runtime-node`) speaks protocol 6;
 * a helper built before DSH 0.3.0 embeds protocol 5 and must be rebuilt.
 */
export declare const PTC_BOOTSTRAP_PROTOCOL = 6;
/** True when a cached helper build carries a compatible embedded PTC worker. */
export declare function helperSupportsPtc(entry: HelperCacheEntry): boolean;
/** True when the out-of-cache pins (or the explicit opt-in) trust this entry. */
export declare function helperTrustedForPush(entry: HelperCacheEntry): boolean;
/** All trusted PTC-capable cached builds for a platform, newest first. */
export declare function listPtcHelpers(platform: string, dir?: string): HelperCacheEntry[];
/**
 * Newest cached helper that can run the embedded PTC worker.
 *
 * The PTC helper connection pins this build (and its version path) separately
 * from the ordinary fs/sandbox connection, so an older deployed helper keeps
 * serving existing Remote sessions until their own reconnect.
 *
 * SEC-D1-N1: only TRUSTED builds are candidates — a vendored (content-pinned)
 * build, or a self-built build the operator explicitly opted into. A newer
 * unpinned self-built entry used to shadow the cached vendored build here,
 * then fail in `pushHelper`'s pin check with no fallback, so Remote-PTC was
 * dead despite a usable vendored helper sitting in the cache. A pin MISMATCH
 * is excluded even under the opt-in (the upload path refuses it too), keeping
 * the selection fail-closed without widening trust.
 */
export declare function pickPtcHelper(platform: string, dir?: string): HelperCacheEntry | undefined;
/**
 * Wire protocol of the helper build a deploy record points at, when this machine
 * still has that build cached.
 *
 * Upgrade-day support for `createRpc`: it re-runs the deploy pipeline only when
 * the record carries NO helper, so a host deployed by an older plugin keeps
 * dialing a binary from another protocol generation — both sides pin a literal,
 * so the handshake can only fail and nothing self-heals. The local cache is the
 * one place that still knows that build's protocol, so the record is classified
 * here:
 * - unknown build (not cached here, e.g. deployed from another machine) →
 *   `undefined`: keep the record and let the handshake report the real error;
 * - cached build of THIS protocol → returns the expected value, so a deliberate
 *   rollback pin (an older build of the same generation) stays pinned;
 * - cached build of ANOTHER protocol → returns the foreign value; the caller
 *   re-deploys instead of dialing a doomed handshake.
 */
export declare function protocolOfStoredHelper(binarySha256: string, platform: string | undefined, entries?: HelperCacheEntry[]): number | undefined;
/** Honest availability of the helper channels. */
export declare function helperAvailability(): HelperAvailability[];
export declare function isHelperAvailable(kind: HelperKind): boolean;
/** This package's vendored helper seeds (`vendor/dsh-remote-helpers/`). */
export declare function vendorHelperDir(): string | undefined;
export interface SeedReport {
    seeded: string[];
    skipped: string[];
    failed: string[];
    vendorMissing: boolean;
}
/**
 * Seed the local helper cache from the vendored copies shipped with the
 * plugin, so a fresh install can push without manual staging. Copy-if-absent
 * only — never overwrites (a newer/different local build always wins).
 * Tarballs are hash-verified after copy, and a tarball ALREADY in the cache
 * under a vendored name is re-verified too: wrong bytes report `failed`
 * instead of sitting there as a silent successful seed (the file is left in
 * place; the upload path recomputes before pushing). Best-effort: throws
 * nothing.
 */
export declare function seedHelperCache(): SeedReport;
/** Probe one host's OS/arch/node/home. */
export declare function probe(pool: RemotePool, alias: string): Promise<RemoteProbe>;
/** Read the installed remote manifest, or null when absent/invalid. */
export declare function readRemoteManifest(pool: RemotePool, alias: string): Promise<RemoteManifest | null>;
export interface PushReport {
    alias: string;
    probe: RemoteProbe;
    action: 'pushed' | 'skipped-same' | 'failed';
    previous: RemoteManifest | null;
    installed: RemoteManifest | null;
    detail: string;
}
export interface PushOptions {
    /** Pin an exact helper version; default resolves the newest cached build. */
    version?: string;
    /**
     * Leave the host's existing deploy record untouched when this attempt fails.
     *
     * The PTC runtime auto-deploys its own helper build on demand; a failure
     * there says nothing about the ordinary helper the host may already run, so
     * it must not overwrite that working deploy record with a failed ledger.
     */
    preserveDeployOnFailure?: boolean;
}
export declare function pushPipeline(pool: RemotePool, store: RemoteStore, alias: string, opts?: PushOptions): Promise<PushReport>;
/** Paths of one helper install attempt (absolute, probe-derived + whitelisted version). */
export interface HelperInstallPaths {
    root: string;
    verDir: string;
    tmpFile: string;
}
/**
 * Remote shell steps installing one cached helper.
 *
 * Invariant: the currently installed version is never deleted before the new one
 * is fully extracted — the old dir is renamed to `.old` and removed only after
 * the swap, and a crash between "old moved away" and "new moved in" is repaired
 * by the recovery step (restore `.old` when the live dir is missing). Every path
 * goes through `shRoot`; the tarball name embedded in the sha256 line is quoted
 * too (the caller's version already passed `HELPER_VERSION_RE`, so it cannot
 * break out of the shell any more).
 *
 * Pure string work (no fs/pool) so a gate can pin the ORDER without a remote.
 */
export declare function helperInstallSteps(helper: HelperCacheEntry, paths: HelperInstallPaths): string[];
/** One POSIX shell line: steps joined so any failure stops the sequence. */
export declare function helperInstallScript(helper: HelperCacheEntry, paths: HelperInstallPaths): string;
