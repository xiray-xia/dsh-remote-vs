/**
 * Remote archive/extract commands: `tar.gz` produced and consumed ON the remote
 * host.
 *
 * Why this module exists
 * ----------------------
 * Every string here becomes a remote shell command, and the interesting failures
 * are all silent:
 *
 *  - **A path that escapes the command's quoting.** A directory called
 *    `my stuff; rm -rf ~` must be one argument, not two statements. Everything
 *    goes through `shQuote`.
 *  - **A tar member read as an OPTION.** A name starting with `-` is archived as
 *    `./-name` (member prefix), never as a bare `-name`.
 *  - **An extraction that writes OUTSIDE its target.** A `tar.gz` is not
 *    trusted input: it can hold `../../etc/...` or an absolute path, and plain
 *    `tar -xpzf` would happily write it there. Extraction is therefore done with
 *    `--no-same-owner` and, on GNU tar, a filter that refuses absolute/`..`
 *    members — the guard the download side never needed because it only ever
 *    READ.
 *  - **An archive of `/`.** Refused: nobody archives the remote root, and it
 *    would run for hours.
 *
 * Pure (no fs, no ssh), so a gate can drive every branch.
 */
/**
 * One command that creates `archivePath` from ONE file or directory.
 *
 * The member is stored as `./name` (not `name`) so a name starting with `-`
 * cannot be read as an option; `-C` names the parent instead of relying on a
 * shell `cd`, so the surrounding directory is never touched.
 *
 * @param sourcePath - absolute remote path of the entry.
 * @param archivePath - absolute remote path of the `.tar.gz` to create.
 */
export declare function compressCommand(sourcePath: string, archivePath: string): string;
/**
 * One command that creates `archivePath` from SEVERAL entries.
 *
 * GNU tar takes one `-C` before each member, so a selection spanning several
 * directories keeps each entry's real parent while storing every member under
 * its own bare name. Two entries with the same basename collide inside the
 * archive by design — the alternative is a synthetic tree the remote never had,
 * and the caller has already refused duplicates.
 */
export declare function compressSelectionCommand(paths: readonly string[], archivePath: string): string;
/** The directory an archive extracts INTO (its own basename, minus the suffix). */
export declare function extractDirOf(archivePath: string): string;
/**
 * The extraction command for one `.tar.gz`.
 *
 * An archive is UNTRUSTED input — it may come from another machine, another
 * user, or a build artifact nobody inspected. A plain `tar -xzf` honours members
 * named `../../etc/passwd` and follows symlink members out of the target, so the
 * command has to bound what it is willing to write:
 *
 *  - the archive is first PROVEN READABLE, and then the member list is checked in
 *    two passes, because neither listing alone answers the question:
 *      0. `tar -tPzf … >/dev/null` must succeed on its own. This is not
 *         belt-and-braces: `! tar … | grep …` takes its status from `grep`, so
 *         an unreadable archive (missing file, corrupt gzip, a tar that rejects
 *         `-P`) left `grep` with empty input, which it reports as "no match" —
 *         the guard then PASSED and the extraction ran anyway. Measured on GNU
 *         tar 1.34: missing and corrupt archives both yielded guard status 0
 *         (2026-12-02 review, MUST).
 *      1. `tar -tPzf` prints bare member names. `-P` (keep absolute names) is
 *         REQUIRED: without it tar strips the leading `/` before printing and
 *         says so only on stderr, so an absolute member would look like a
 *         harmless relative one and sail through. A name that is absolute or
 *         carries a `..` segment aborts the chain.
 *      2. `tar -tvPzf` prints the type letter AND, for a link, its destination
 *         (`name -> target`). A link is refused when its target, resolved
 *         AGAINST THE LINK'S OWN DIRECTORY, leaves the archive root. Testing
 *         the target STRING instead (`-> ../…` is bad) is wrong: npm writes
 *         `node_modules/.bin/mime -> ../mime/cli.js`, which climbs out of
 *         `.bin` and lands back inside `node_modules`. Judging by the string
 *         made every real-world Node project unextractable (2026-12-02: the
 *         user's own `online-apk-signer.tar.gz` was refused for exactly this).
 *         Hardlink members are still refused outright: their target is an
 *         archive PATH and they are never produced by a normal tree walk.
 *    Neither pass needs GNU extensions, so busybox tar hosts are covered too;
 *  - `--no-same-owner`: an archive made by another user must not try to chown on
 *    extract (it fails as a non-root user, sometimes AFTER writing the files);
 *  - `--no-overwrite-dir`: do not re-permission the destination directory.
 *
 * Deliberately NOT passed: `--no-absolute-names`. GNU tar 1.34 answers
 * `unrecognized option` and exits 64, i.e. the whole extraction failed on every
 * GNU host (2026-12-02 review, MUST). Stripping a leading `/` is tar's DEFAULT,
 * and that default is what actually keeps an absolute member inside the target
 * once the guard above has had its say — this command relies on it rather than
 * re-stating it, which is why the guard must never fail open.
 *
 * The scan runs BEFORE `mkdir`, so a refused archive does not leave an empty
 * tree behind on every retry.
 *
 * The archive is copied ONCE into a fresh private (`mktemp -d`, 0700) directory
 * and every guard and the final `tar -xzf` address that ONE copy (audit
 * SEC-S-8/S-08). Reopening `archivePath` for each step was a TOCTOU: a rewrite
 * of the archive after the last listing let `tar -xzf` read bytes the guards
 * never saw. The trap removes the private directory on every exit path; every
 * `exit $?` keeps the real failure status.
 *
 * The destination itself is checked with `-L` before `mkdir` and again before
 * `tar`: an existing symlink at `into` makes `mkdir -p` succeed (through the
 * link) and `tar -C` chdir into the link's target, overwriting files there.
 * Only the final component is tested; ancestors may legitimately be links
 * (e.g. `/tmp` on macOS), so the route's destination inspection covers the
 * parent separately.
 *
 * GNU tar also UNQUOTES the `-C` directory argument: `-C 'n\ntdir'` chdirs into
 * a directory whose name contains a newline, not the literal one `mkdir`/`-L`
 * just checked. An existing sibling at that escaped name would receive the
 * files — and a symlink there is one the literal `-L` guard never saw. When
 * `into` contains `\`, the extraction therefore uses the same `--no-unquote`
 * probe as archiving, keeping `-C` the exact literal path. The `-f` argument is
 * the private copy and member names come from the archive, so neither is
 * affected by the probe (and a plain `into` keeps the old command shape).
 *
 * @param archivePath - absolute remote path of the archive.
 * @param intoDir - absolute remote directory to extract into (created first).
 */
export declare function extractCommand(archivePath: string, intoDir: string): string;
/**
 * Whether a name looks like an archive this plugin can extract.
 *
 * Used by the menu to decide whether to OFFER "Extract here…": showing it on a
 * `.txt` would let the user start a command that can only fail.
 */
export declare function isExtractableArchive(name: string): boolean;
/**
 * A free archive name in `dir`, probing each candidate.
 *
 * The probe is a CALLBACK, not a directory listing, on purpose: a listing is
 * capped at `LIST_ENTRY_CAP` entries with no truncation flag, so a directory big
 * enough to be capped could hide an existing archive — and this function would
 * hand back a taken name, after which `tar` overwrites it silently. Overwriting
 * is data loss, and this search is the ONLY thing preventing it (2026-12-02
 * review, SHOULD). A `stat` per candidate cannot be silently incomplete, and
 * there is normally exactly one candidate.
 *
 * @param dir - absolute parent directory.
 * @param base - desired base name (usually the entry's own name).
 * @param taken - answers whether a name already exists in `dir`.
 */
export declare function freeArchiveName(dir: string, base: string, taken: (name: string) => Promise<boolean>): Promise<string>;
