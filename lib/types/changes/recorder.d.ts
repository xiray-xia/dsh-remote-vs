/**
 * Per-session change ledger for remote workspaces.
 *
 * DSH already records "what did this turn change" — but only for local
 * sessions: `@deepseek-ai/dsh-workspace-changes` parses git's POSIX output with
 * host path semantics and stages its scratch index through `node:fs`, so on a
 * routed session the first baseline snapshot fails and the recorder returns
 * before appending anything (measured: 58 remote-bound sessions, 390 fs
 * writes, zero `workspace/changes` events).
 *
 * This ledger re-expresses the idea for a remote host, and one measurement
 * decided its shape. A first version snapshotted the worktree with `git add
 * --all` into a private index; on a monorepo (AOSP, ~1M files) that never
 * finished — it was still hashing two minutes in, and the panel sat at
 * "computing…" forever. Everything here is therefore **read-only and
 * proportional to the files that changed**, never to the size of the
 * repository:
 *
 * 1. `git status --porcelain -uno` names the tracked files that differ (1.7s
 *    measured), `git ls-files --others` names the new ones (11.3s measured,
 *    run as its own best-effort exec).
 * 2. Only those paths are read (their current text, and `HEAD:<path>` for the
 *    ones the session started clean).
 * 3. The diff itself is computed here, line by line, with no git call at all.
 *
 * Nothing in this file writes to the repository: no `git add`, no index, no
 * object store, no temp files under the repo. "What changed" is answered by
 * git's own stat cache; "what changed *since the session started*" is answered
 * by keeping the pre-existing dirty files' contents at session start and
 * treating an unchanged one as untouched.
 */
import type { RemoteChangesDiff, RemoteChangesSummary, RemoteTimeouts } from '../protocol.ts';
import type { RemotePool } from '../pool.ts';
import type { RemoteWorlds } from '../p2/worlds.ts';
/**
 * How many collapsed directories one untracked scan will expand.
 *
 * The fast walk (`--directory`) answers in one command no matter how many
 * untracked directories there are; expanding each one is another `git ls-files`
 * on the SAME shared connection, so the count has to be bounded. Twenty is the
 * budget that keeps a normal monorepo complete (a session creates a handful of
 * directories) while a checkout full of un-ignored build output stops early and
 * says so (`truncated`), instead of turning one background scan into hundreds of
 * exec channels.
 */
export declare const UNTRACKED_EXPAND_DIRS = 20;
/** The two facts a turn boundary needs from a Session, kept cordis-free. */
export interface LedgerTarget {
    sessionId: string;
    /** Session working directory as the host sees it (an alias path for remote sessions). */
    cwd: string;
}
/** Collaborators the ledger needs; all injectable so it can be unit-tested. */
export interface SessionChangesDeps {
    pool: RemotePool;
    worlds: RemoteWorlds;
    /** Effective git budget, read per call (a `volatile()` edit applies live). */
    timeouts: () => RemoteTimeouts;
    log?: (level: 'info' | 'warn', message: string) => void;
    /** Cap on listed files; the header totals stay whole. */
    maxFiles?: number;
    /** Cap on one file's text, in bytes. */
    maxFileBytes?: number;
    /** Cap on one refresh's total text, in bytes. */
    maxTotalBytes?: number;
    /** Budget for the untracked scan, which is an order of magnitude slower. */
    untrackedBudgetMs?: number;
    /** How often the untracked scan may run again (default five seconds). */
    untrackedRefreshMs?: number;
    /**
     * Directory names the untracked scan leaves out (build output, dependency
     * caches). Defaults to {@link UNTRACKED_EXCLUDED_DIRECTORIES}; an explicit
     * empty array turns the exclusion off.
     */
    excludeDirs?: readonly string[];
    /**
     * Override the per-exec budget outright.
     *
     * The timeouts setting is clamped to a sane range, which is right for a Host
     * but useless for a check that must not wait five seconds to see a watchdog
     * fire.
     */
    execBudgetMs?: number;
    /**
     * Memory budget for the cached per-turn hunks and reverse patches, in bytes.
     *
     * Overridable so a check can exercise the over-budget degradation without
     * generating four megabytes of text; the real default is {@link MAX_TURN_PATCH_BYTES}.
     */
    turnPatchBytes?: number;
}
/**
 * How many COMPLETED turns the ledger retains for the panel's turn switcher:
 * the current delta plus {@link Ledger.turnHistory}, newest first.
 *
 * Five turns of "what did that round change" is a review window, not an audit
 * trail — each retained turn also holds both texts per record, so the count
 * stays small whatever a session does. A turn pushed past this limit is gone
 * for the rest of the session (`turnDiff` answers `unavailable` for it).
 */
export declare const MAX_TURN_HISTORY_TURNS = 5;
/**
 * Patch-byte budget across ALL retained turns (current delta included).
 *
 * Counted in the same unit the per-turn budget uses — each delta's patch plus
 * hunk-line bytes ({@link TurnDelta.bytes}) — so the resident patch text of
 * the whole history stays near 24 MiB worst case. Eviction runs only at
 * rotation (a new turn closing) and always drops the OLDEST turn first; the
 * current (latest) turn is never evicted by this budget, however large it is.
 */
export declare const MAX_TURN_HISTORY_BYTES: number;
/**
 * Trim a newest-first turn history to the retention budgets.
 *
 * Pure so the gates can pin the eviction rule without a host: the history is
 * cut from its OLDEST end (the tail) until both the turn count (current turn
 * included) and the byte total (current turn's bytes included) fit. The
 * current turn itself is never in the list being trimmed, so it cannot be
 * evicted here — even when it alone exceeds the byte budget.
 *
 * @param history - previous turns' deltas, newest first.
 * @param currentBytes - patch bytes of the current (latest) delta.
 * @param maxTurns - retained turns in total, current included.
 * @param maxBytes - patch-byte budget across all retained turns.
 * @returns the surviving history, still newest first (a fresh array).
 */
export declare function trimTurnHistory<T extends {
    bytes: number;
}>(history: readonly T[], currentBytes: number, maxTurns?: number, maxBytes?: number): T[];
/**
 * How stale the ledger may get before a *poll* re-scans it.
 *
 * Self-tuning: the host has no idea whether this session sits in a 50-file
 * repository or a monorepo, and the same 30s window is either 300x the scan cost
 * (small tree: the user waits half a minute to see a manual edit) or about right
 * (AOSP: still 17x). Four times the LAST tracked scan, clamped to
 * [{@link SELF_HEAL_MIN_MS}, {@link SELF_HEAL_MAX_MS}].
 *
 * An unknown / failed measurement falls back to the old ceiling, so a Host that
 * has not scanned anything yet behaves exactly as before.
 *
 * @param scanMs - Duration of the last successful tracked scan, in ms.
 */
export declare function selfHealMaxAge(scanMs?: number): number;
export declare class SessionChanges {
    private readonly ledgers;
    private readonly deps;
    private disposed;
    constructor(deps: SessionChangesDeps);
    /** Open (or reuse) the ledger for one session at the start of a turn. */
    beginTurn(target: LedgerTarget): void;
    /** Refresh the ledger at the end of a turn. */
    endTurn(target: LedgerTarget, turn: number): void;
    /** The current summary for one session, or null when it has no ledger. */
    summary(sessionId: string): RemoteChangesSummary | null;
    /**
     * Compare one listed file across the whole session.
     *
     * The `before` side comes from the session baseline, which never moves. The
     * `after` side is read from the host on every call rather than replayed from
     * the last scan: a revert, a save from the editor or a shell command all
     * change the file between scans, and replaying a cached copy against a fresh
     * buffer is exactly how the painted lines end up at the wrong places.
     *
     * This is the ONE read a user asks for by clicking a row, so it is allowed a
     * larger per-file budget than a scan (`DIFF_MAX_FILE_BYTES`): a file the list
     * had to withhold as "too large" can still be reviewed and reverted here,
     * while a scan stays cheap. A withheld HEAD side is retaken at that budget
     * (git has the bytes); a withheld BASELINE side is not — that snapshot
     * described the session's own starting point and cannot be reconstructed, so
     * the file stays display-only rather than guessing a wrong reverse.
     *
     * @param sessionId - live session owning the ledger.
     * @param path - the file's remote absolute path (as listed in the summary).
     * @returns hunks for decorations, or null when the session/file is unknown.
     */
    diff(sessionId: string, path: string): Promise<RemoteChangesDiff | null>;
    /**
     * One file's comparison for one COMPLETED turn — the most recent one by
     * default, or the retained turn a `turn` argument names.
     *
     * Same shape as {@link diff} (the editor paints both the same way), but the
     * "before" side is the previous turn's close instead of the session baseline.
     * The hunks are served from the turn delta's cache, so this call costs NO
     * remote work in the common case — but a cached comparison is only worth
     * showing while it still describes the disk. That is why the `after` side is
     * read back here and compared with the cached text FIRST: if the file moved on
     * after the turn closed (a later save, a terminal command, an agent), the
     * answer is `stale` and the client falls back to the session view instead of
     * painting line numbers that no longer exist.
     *
     * @param sessionId - live session owning the ledger.
     * @param path - the file's remote absolute path (as listed in `turnView.files`).
     * @param turn - absolute turn number to serve; omitted = the latest completed
     *   turn (the only behaviour an older client knows). A turn that is no longer
     *   retained answers `unavailable`, never a neighbouring turn's comparison.
     * @returns hunks for decorations, `unavailable`/`stale` with a reason, or null
     *   when the session itself is unknown.
     */
    turnDiff(sessionId: string, path: string, turn?: number): Promise<RemoteChangesDiff | null>;
    /** Resolve once every queued refresh has settled, including coalesced work. */
    settled(): Promise<void>;
    /** Drop one session's ledger. */
    forget(sessionId: string): void;
    /** Release every ledger (plugin unmount). */
    dispose(): void;
    /**
     * Force a fresh pass, ignoring the untracked cadence.
     *
     * The panel's refresh button calls this: the cadence exists so a slow scan
     * does not run on every turn, but "I clicked refresh" means the user wants
     * the truth now — including files that appeared seconds ago.
     */
    rescan(sessionId: string): void;
    /**
     * Self-heal a ledger whose data has gone stale.
     *
     * The panel polls `list`, and a poll is the one moment we know a human is
     * looking at the answer. If the data is older than the window, re-scan — so a
     * turn boundary this Host never delivered costs a few seconds of staleness
     * instead of a manual refresh.
     *
     * The window is ADAPTIVE ({@link selfHealMaxAge}): four times the last tracked
     * scan, clamped to 5–30s. A small repository therefore surfaces a manual edit
     * (one with no turn event behind it) within seconds instead of the old fixed
     * half minute, while a monorepo keeps the old ceiling. The two `false` paths —
     * a scan already running, and data that is still fresh — are unchanged.
     *
     * @param maxAgeMs - explicit window; callers that know better (and the checks)
     *   override the adaptive default and keep the old semantics exactly.
     * @returns whether a refresh was queued.
     */
    touch(sessionId: string, maxAgeMs?: number): boolean;
    /**
     * Point one ledger at a subdirectory of the session root.
     *
     * This is the Source Control panel's "repository directory": an explicit
     * choice by the user, and therefore the authority whenever it is set. The
     * automatic one-level probe is only a fallback for a container workspace that
     * holds exactly one repository.
     *
     * @param subdir - workspace-relative directory, or undefined for the session
     *   root itself. Absolute paths and `..` are refused: they would move the
     *   ledger outside the workspace it was created for.
     */
    useRepoSubdir(sessionId: string, subdir: string | undefined): void;
    /**
     * Forget everything observed against the ledger's previous root.
     *
     * The root is the subject of every fact this ledger holds: the baseline
     * describes that tree, both scans name paths relative to it, and the flags
     * that gate them (`absorbed`, `untrackedGivenUp`) are verdicts about that
     * repository. Moving the root therefore makes the whole observation set
     * meaningless at once — resetting only the ones a caller happened to remember
     * is how the first cut of `useRepoSubdir` forgot `untracked` and `absorbed`,
     * which announced the newly selected repository's PRE-EXISTING untracked
     * files as this session's work (full-file additions, revertible — and a
     * revert of an untracked file destroys a copy git never had).
     *
     * One entry point on purpose: a field added later belongs here by default,
     * instead of needing every root-move path to be found again.
     */
    private resetObservation;
    /**
     * Resolve (or rebind) the ledger for one session from its CURRENT cwd.
     *
     * The cwd is re-resolved on every turn boundary instead of once per session: a
     * session can change its working directory mid-conversation (a workspace
     * switch, `working-directory.set`), and a ledger pinned to the first binding
     * then keeps answering "what did this session change" about a tree the session
     * is no longer working in — and points file-open and undo at it.
     *
     * Rebinding happens IN PLACE rather than forget+create: the panel keeps its
     * identity and `turn` counter (no null-summary flicker) and one
     * `resetObservation()` drops every fact that belonged to the previous root, so
     * the field list stays in that one method. C1's root-snapshot guards in
     * `refresh`/`publish`/`kickUntracked`/`absorbPreExisting` are exactly what makes
     * this safe while a scan of the old root is still in flight.
     */
    private ensure;
    /** Queue a refresh, coalescing bursts (a turn can end while one is running). */
    private schedule;
    /**
     * One refresh: the cheap scan first, then the slow one in the background.
     *
     * The split is not cosmetic. On the reference monorepo `git status -uno`
     * answers in ~3s while `git ls-files --others` needs over a minute, so a
     * single sequential refresh would leave the panel empty for that whole
     * minute even though the tracked changes were known after three seconds.
     * Phase one publishes, phase two adds the new files when (and if) it lands.
     */
    private refresh;
    /**
     * Recompute the panel's list from the scans currently known.
     *
     * @param fromSlowScan - this publish was triggered by the `git ls-files
     *   --others` walk. A turn delta closed before that walk landed is still
     *   provisional: this flag is what lets it be re-derived once the turn's new
     *   files are known (see `correctTurn`).
     */
    private publish;
    /**
     * Close one turn: compute "what did it change" and remember this close as the
     * next turn's starting point.
     *
     * The delta is defined against the PREVIOUS close, not the session baseline, so
     * a file the session changed in turn 1 and left alone in turn 2 must not appear
     * in turn 2's list — otherwise the view says the same work happened twice.
     * That is what `turnAfter` is for: it holds every listed path's text at the
     * moment the previous turn closed, and it is replaced (never merged) here.
     *
     * A failed `after` read leaves the boundary unconsumed, so the next publish
     * retries instead of recording a turn against "nothing".
     */
    private closeTurn;
    /**
     * Re-derive the CURRENT turn's delta once the slow scan behind it has landed.
     *
     * A turn's new files are discovered by `git ls-files --others`, which runs
     * after the tracked scan by design and can land seconds later. Rebuilding the
     * same turn from the SAME "before" snapshot (kept in `turnBefore`) is what
     * makes those files appear in the turn they belong to instead of in the next
     * one. Guarded against the two ways this could lie: a newer turn boundary
     * (which supersedes this delta) and a root move.
     */
    private correctTurn;
    /** Remember one close's sides for the next boundary (see `TurnSideText`). */
    private turnSnapshotOf;
    /**
     * The "after" side of one turn close, in `display` space.
     *
     * Starts from the publish's own reads (every listed path), then reads the paths
     * the PREVIOUS close listed but this publish does not: those left the dirty
     * list (reverted to their baseline, deleted, restored), and without reading
     * them now the revert would be attributed to nobody — "the turn put the file
     * back" would look like "the turn changed nothing".
     *
     * @returns `ok` with the sides; `retry` when a read failed (the caller keeps
     *   the turn boundary for the next publish); `superseded` when a root move or
     *   a newer publish already owns the observation.
     */
    private collectTurnSides;
    /**
     * Compare one turn's before/after sides into panel rows plus cached hunks.
     *
     * The comparison rules are the ones the whole-session `publish` uses (binary
     * and cap-withheld bytes carry 0/0 counts, a creation has no reverse patch,
     * hunks come from the same Myers implementation), so a row means the same
     * thing in both views.
     */
    private buildTurnDelta;
    /**
     * Commit one built delta, degrading honestly when it blew the memory budget.
     *
     * Over budget the statistics are already computed and stay usable, but the
     * per-file hunks and patches are dropped and this session stops computing turn
     * views: keeping a half-filled snapshot would make the NEXT turn compare
     * against texts that belong to an older boundary.
     */
    private storeTurnDelta;
    /** Stop computing turn views for this session, saying why (sticky). */
    private disableTurn;
    /**
     * The cheap scan: tracked files whose working-tree bytes differ from the
     * index (1.4s measured on the reference monorepo).
     *
     * A session working directory is often a CONTAINER for repositories rather
     * than one itself (a session root that holds another repository inside it),
     * and `git status` there answers exit 128 — "not a git
     * repository (or any parent up to mount point /)". When that happens the
     * ledger looks one level down once and adopts the repository it finds, which
     * is the same idea the SCM panel's `repoSubdir` expresses by hand.
     *
     * @returns the entries and the root they are relative to, or undefined when no
     *   repository could be found (the ledger then reports why).
     */
    private scanTracked;
    /**
     * Tracked entries for `root`, re-relativized to the ledger root.
     *
     * `git status --porcelain` from a subdirectory prints REPOSITORY-relative
     * paths (`sub/g.txt`) while the untracked walk and the worktree reads are
     * cwd-relative (`new.txt`, the preview of the same layout) — joining a
     * repository-relative entry onto a subdirectory root double-prints the
     * prefix (`sub/sub/g.txt`, review SHOULD-1). The prefix comes from
     * `git rev-parse --show-prefix` (`''` at the top, where this is a no-op
     * and every command stays byte-identical); entries outside the prefix are
     * dropped rather than mis-joined, and a rename source outside it is
     * dropped with them (its bytes cannot be named ledger-relative).
     *
     * A successful scan is also the moment a remembered missing subdir gets
     * re-checked: if the directory exists again the memory is cleared and the
     * client's next poll re-applies it through the normal path.
     */
    private trackedEntries;
    /** `root`'s path inside its repository, or `''` when it cannot be asked. */
    private repoPrefixOf;
    /**
     * Look for a repository in the session root's immediate subdirectories.
     *
     * **Only an unambiguous answer is adopted.** A workspace that holds several
     * repositories has no single right one, and silently picking the first would
     * report changes from a project the session never touched — worse than saying
     * "I don't know". The explicit repository directory the Source Control panel
     * stores is the real answer, and this fallback exists only to spare the user
     * from setting it when there is exactly one candidate.
     *
     * @returns the adopted root, or undefined when nothing (or too much) was found.
     */
    private adoptRepositoryBelow;
    /**
     * The slow scan: new files, in the background.
     *
     * The same command costs ~11s on a warm tree and over a minute on a cold one,
     * and on the reference AOSP monorepo it has been measured past 60s with no
     * answer at all. It therefore never runs inline with the tracked scan, never
     * runs twice at once, and only runs again after {@link untrackedCadence}. A
     * repository that cannot answer inside {@link untrackedBudget} is written off
     * for the session (`untrackedGivenUp`) rather than retried every turn.
     *
     * Two phases since the scan learned `--directory`: one fast walk that collapses
     * untracked directories (`build/` instead of 3000 paths) and then a BOUNDED
     * expansion of the collapsed entries, because the panel's contract is a list of
     * FILES. A walk that already answered with files expands nothing at all.
     */
    private kickUntracked;
    /**
     * The slow walk is dead: a turn delta still waiting for it can never be
     * corrected by it. Declare the gap (`truncated`) so the panel stops saying
     * "still filling in" forever (review S-27).
     *
     * The close that is waiting ALSO kept a snapshot without any new files: the
     * flag moves with it, or the next turn would treat the files a manual rescan
     * finally lists as its own newcomers (review F2, the S-27/S-24 interaction).
     *
     * `turnProvisional` is deliberately KEPT: a later manual refresh clears
     * `untrackedGivenUp`, and a successful walk may still rebuild the same turn.
     * Until then, `summary()` hides `pending` because the walk is written off and
     * a new turn closing in between still sees `previousUncorrected`.
     */
    private finalizeProvisional;
    /**
     * Turn the fast walk's collapsed directories back into files, within bounds.
     *
     * Bounded THREE ways, because every expansion is another `git ls-files` on the
     * same shared connection and the scan runs in the background where nobody is
     * watching:
     *
     *  - at most {@link UNTRACKED_EXPAND_DIRS} directories, sorted first so the
     *    choice is deterministic (a rescan of an unchanged tree expands the same
     *    ones, and the gate can pin exactly which);
     *  - the same file cap the panel lists (`maxFiles`, 500 by default), so one
     *    huge directory cannot push the list past what is displayable;
     *  - the fast walk's own deadline: when it runs out the phase stops.
     *
     * Hitting any of them — or an expansion that fails — marks the result
     * `truncated` instead of returning a short list silently. A failed expansion is
     * NOT `untrackedGivenUp`: the fast walk answered, so new-file detection still
     * works; only part of it is missing.
     *
     * @returns the file entries (walk files + expanded ones) and whether the list
     *   is incomplete.
     */
    private expandUntracked;
    /**
     * How long before the untracked scan may run again.
     *
     * Self-tuning on purpose: the same command costs ~0.2s in a small repository
     * and over a minute in a monorepo, so a fixed cadence is either wasteful or
     * useless. Backing off to four times the last duration keeps small projects
     * near-real-time while a big one settles into a scan every couple of minutes
     * instead of one per turn.
     */
    private untrackedCadence;
    /**
     * Fold files that already existed when the session began into the baseline.
     *
     * The untracked walk is slow enough (a minute on a monorepo) that the baseline
     * refresh publishes before it lands, so its first result arrives without a
     * "before" side. Without this, every file the checkout already had — the
     * user's own scratch files, a build's leftovers — would be announced as this
     * session's work, complete with a full-file addition count.
     *
     * mtime decides: strictly older than the ledger's own start means the session
     * cannot have created it, and its present content is therefore its baseline.
     *
     * Only a COMPLETE landing may latch `absorbed` (S-28): a truncated one
     * (failed/bounded expansion) judged only the paths it listed, so latching
     * there would permanently shield the unlisted pre-existing files from the
     * recovery scan — they would surface as creations, delete-revertible once
     * staged. Visible files still fold per-file on a truncated landing (the
     * mtime evidence is per-file); the latch waits for a complete list.
     */
    private absorbPreExisting;
    /**
     * Race one host call against its own budget.
     *
     * A budget handed to `exec` is a request, not a guarantee: the transport may
     * keep the promise open long after the command should have been killed (the
     * remote process can even be gone while the channel stays). Awaiting such a
     * promise blocks the ledger's whole queue, so the panel shows "computing…"
     * for as long as the user is willing to stare at it. This bounds that wait.
     */
    private withWatchdog;
    /**
     * Read a batch of files, capped per file and in total.
     *
     * The reply is base64 (4/3 of the raw budget) plus per-path headers, so the
     * call asks the pool for an output cap that covers that worst case
     * (`readOutputCap`) instead of letting the default 2 MiB stdout cap cut it.
     * If the reply is STILL incomplete — a cap marker, a missing requested path,
     * or a transport failure — the result says `complete:false`; every caller
     * treats that as a failed read, never as "the omitted file is absent".
     */
    private readPaths;
    /**
     * Run one command on the host, normalizing failure into a reason string.
     *
     * Every command this ledger issues is a git command (a repository read: `git
     * status`, the untracked walk, its expansion, the file-content reads — the
     * recorder never mutates). So they all spend the host's git-command budget
     * (`lane: 'git'`) instead of a shared exec slot: these scans run in the HOST
     * process while the user is working, and a 300-second `git status` must not be
     * the reason a monitor sample, the process panel or an agent tool answers
     * "host is busy".
     */
    private run;
    /** Turn a failed scan into something a user can act on. */
    private reasonOf;
    /** One exec's budget: the git setting, clamped so a hung host cannot pile up work. */
    private execBudget;
    /**
     * The untracked scan gets its own, more generous budget — one minute.
     *
     * The walk is proportional to the whole checkout, not to the session, so it
     * cannot use the ordinary git budget. It used to be three minutes; that ceiling
     * was set before the scan learned `--directory`, when a monorepo's answer really
     * could take that long. Now the fast walk collapses whole directories, so a
     * minute is already several times the useful wait, and every second past it is
     * spent holding an exec channel on the SHARED connection while the tree is
     * still being walked for nothing. Past a minute the honest answer is "this host
     * cannot enumerate new files quickly enough" — `untrackedFailure` says so and the
     * panel offers a retry, which is the same contract as before, just cut shorter.
     *
     * The floor (10s) is untouched: a small repository must never be cut off by a
     * tiny configured `gitMs`.
     */
    private untrackedBudget;
    /**
     * The exclusions this ledger scans with, normalized once per call.
     *
     * `??` and not `||`: an explicit empty array is a caller saying "count
     * everything", which must stay distinguishable from "not configured".
     */
    private excludedDirs;
    private budget;
    private warn;
}
