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

import { posix } from 'node:path'
import { shQuote } from './git-format.ts'

/**
 * Normalize one remote path for the command builder.
 *
 * `/a/b/..` legitimately means `/a`, and `files.stat()` already normalizes — but
 * the command must be derived from the SAME value the guard checked, or a raw
 * `/..` passes the check and then archives the whole root.
 */
function archiveTarget(raw: string): string {
  const path = posix.normalize(String(raw).replace(/\\/g, '/')).replace(/\/+$/, '')
  if (path === '' || path === '/') throw new Error('refusing to archive the remote root')
  if (!path.startsWith('/')) throw new Error('remote path must be absolute')
  if (path.split('/').includes('..')) throw new Error('path must not contain ..')
  return path
}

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
export function compressCommand(sourcePath: string, archivePath: string): string {
  const source = archiveTarget(sourcePath)
  const target = archivePath.replace(/\/+$/, '')
  if (!target.startsWith('/')) throw new Error('archive path must be absolute')
  if (target === source) throw new Error('the archive cannot replace its own input')
  const parent = posix.dirname(source)
  const name = posix.basename(source)
  // `-czf`: gzip, create, filename. `--` before the members is not enough for
  // some tars, so the `./` prefix is what makes the name unambiguous.
  return `tar -czf ${shQuote(target)} -C ${shQuote(parent)} ${shQuote(`./${name}`)}`
}

/**
 * One command that creates `archivePath` from SEVERAL entries.
 *
 * GNU tar takes one `-C` before each member, so a selection spanning several
 * directories keeps each entry's real parent while storing every member under
 * its own bare name. Two entries with the same basename collide inside the
 * archive by design — the alternative is a synthetic tree the remote never had,
 * and the caller has already refused duplicates.
 */
export function compressSelectionCommand(paths: readonly string[], archivePath: string): string {
  if (paths.length === 0) throw new Error('refusing to archive an empty selection')
  const target = archivePath.replace(/\/+$/, '')
  if (!target.startsWith('/')) throw new Error('archive path must be absolute')
  let command = `tar -czf ${shQuote(target)}`
  for (const raw of paths) {
    const path = archiveTarget(raw)
    command += ` -C ${shQuote(posix.dirname(path))} ${shQuote(`./${posix.basename(path)}`)}`
  }
  return command
}

/** The directory an archive extracts INTO (its own basename, minus the suffix). */
export function extractDirOf(archivePath: string): string {
  const path = posix.normalize(String(archivePath).replace(/\\/g, '/')).replace(/\/+$/, '')
  const parent = posix.dirname(path)
  const base = posix.basename(path)
  // Strip the compression suffix, then a bare archive extension: `a.tar.gz` →
  // `a`, `a.tgz` → `a`, `a.gz` → `a`. A name that is nothing but a suffix
  // (`tar.gz`) becomes `extracted` rather than an empty path.
  const stem = base
    .replace(/\.(?:tar\.gz|tar\.bz2|tar\.xz|tgz|tbz2|txz|tar|gz|bz2|xz|zip)$/i, '')
    .replace(/\.(?:tar|gz|zip)$/i, '')
  /**
   * A stem of `.`/`..` must never become the extraction directory.
   *
   * `..tar.gz` reduces to `.` and `...tar.gz` to `..`, so joining them onto the
   * parent yields `/home/me/.` and `/home/me/..` — the folder itself and its
   * PARENT. Both start with `/`, so an absolute-path check passes them, and the
   * archive would unpack one level above the directory the user pointed at
   * (2026-12-02 review, MUST). A stem with a separator cannot come from
   * `basename` today; it is refused here rather than trusted.
   */
  const name = stem === '' || stem === '.' || stem === '..' || stem.includes('/') ? 'extracted' : stem
  return parent === '/' ? `/${name}` : `${parent}/${name}`
}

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
 * The destination itself is checked with `-L` before `mkdir` and again before
 * `tar`: an existing symlink at `into` makes `mkdir -p` succeed (through the
 * link) and `tar -C` chdir into the link's target, overwriting files there.
 * Only the final component is tested; ancestors may legitimately be links
 * (e.g. `/tmp` on macOS), so the route's destination inspection covers the
 * parent separately.
 *
 * @param archivePath - absolute remote path of the archive.
 * @param intoDir - absolute remote directory to extract into (created first).
 */
export function extractCommand(archivePath: string, intoDir: string): string {
  // The root check runs on the RAW value: `'/'.replace(/\/+$/, '')` is `''`, so
  // testing the trimmed form reported "must be absolute" for the one path that
  // is the most absolute of all — a misleading message for a refusal that is
  // really about the root.
  if (intoDir.replace(/\/+$/, '') === '') throw new Error('refusing to extract into the remote root')
  const archive = archivePath.replace(/\/+$/, '')
  const into = intoDir.replace(/\/+$/, '')
  if (!archive.startsWith('/')) throw new Error('archive path must be absolute')
  if (!into.startsWith('/')) throw new Error('extraction directory must be absolute')
  // Every guard is an explicit `|| exit 1` / `&& exit 1`, never
  // `! tar … | grep …`:
  //
  //  - `!` inverts the status of the whole PIPELINE, and a pipeline's status is
  //    its LAST command's — `grep`. When tar fails (missing file, corrupt gzip,
  //    a tar without `-P`) grep sees empty input and exits 1, `!` turns that
  //    into 0, and the chain continues into `tar -xzf`. A fail-OPEN guard in
  //    front of untrusted input is worse than no guard at all;
  //  - the steps are joined with `;`, not `&&`, because `&&` chained after a
  //    `|| exit` re-associates the whole line (`a || exit 1 && b` runs `b` only
  //    on the failure path) — the guards have to be separate statements.
  //
  // Each guard aborts the script, and `pool.exec` runs the line through a shell,
  // so the non-zero status is what stops the extraction.
  const archiveQ = shQuote(archive)
  // 0. Unreadable = refused. Nothing else can be trusted about it.
  const readable = `( tar -tPzf ${archiveQ} >/dev/null 2>&1 ) || exit 1`
  // 1. Absolute members and `..` segments.
  const paths = `tar -tPzf ${archiveQ} | grep -Eq '(^/|(^|/)\\.\\.(/|$))' && exit 1`
  /**
   * 2. Links that actually ESCAPE.
   *
   * `-v` is the only form that prints `name -> target`, so this cannot be done
   * on the bare listing. The verdict is NOT a regex over the target string:
   * `node_modules/.bin/mime -> ../mime/cli.js` climbs out of `.bin` and lands
   * back inside `node_modules`, so a `^l.* -> (/\|\.\./)` test rejects every
   * real npm tree (measured: the user's `online-apk-signer.tar.gz` has exactly
   * these five links and was refused). What matters is where the target lands
   * once resolved against the LINK's own directory: it must stay inside the
   * archive root.
   *
   * The depth walk below is POSIX and needs no `realpath`/`readlink -f`, which
   * busybox provides only in some builds. `depth` counts the link's own
   * directory first, then every target segment adjusts it; going below zero
   * means the target left the archive. An ABSOLUTE target always leaves.
   *
   * Hardlink members (`h`) are refused outright: their `-> target` is an
   * archive PATH, and a hardlink can name a file the archive never wrote.
   */
  // The whole link verdict is computed by ONE `awk` program and the shell only
  // tests its exit status. `awk` is part of POSIX and is present wherever `tar`
  // and `grep` are; a shell loop would have to fight pipelines (a `while` fed by
  // `tar | grep` runs in a subshell, so `exit` there cannot stop the script) and
  // temporary files (the remote `/tmp` is not guaranteed writable).
  //
  // The program PRINTS `escape` and the pipe's `grep` turns that into the
  // refusal: an `awk` that only exits non-zero cannot stop the line on its own
  // (a bare `cmd` inside a `;` chain neither aborts nor blocks the next step).
  const links = `tar -tvPzf ${archiveQ} | awk '`
    + `{ `
    // Only `l`/`h` member lines carry a link; the type letter is field 1.
    + `if (substr($1,1,1) == "h") { print "escape"; exit } `
    + `if (substr($1,1,1) != "l") next; `
    + `at = 0; for (i = 1; i <= NF; i++) if ($i == "->") { at = i; break } `
    + `if (at == 0) next; `
    // The name is the field before `->`; the target is everything after it
    // (a target may itself contain spaces, so it is re-joined).
    + `name = $(at - 1); tgt = ""; for (i = at + 1; i <= NF; i++) tgt = tgt (i > at + 1 ? " " : "") $i; `
    // An absolute target always leaves the archive.
    + `if (substr(tgt,1,1) == "/") { print "escape"; exit } `
    // Resolve against the link's OWN directory: depth starts at the number of
    // segments in that directory, then each target segment adjusts it.
    + `sub(/^\\.\\//, "", name); d = name; sub(/\\/[^\\/]*$/, "", d); `
    + `depth = (d == name) ? 0 : split(d, seg, "/"); `
    + `n = split(tgt, part, "/"); `
    + `for (i = 1; i <= n; i++) { `
    + `if (part[i] == "" || part[i] == ".") continue; `
    + `if (part[i] == "..") { depth--; if (depth < 0) { print "escape"; exit } } `
    + `else depth++ `
    + `} `
    + `}' | grep -q escape && exit 1`
  /**
   * Refuse a symlink at the destination in the command itself, so an old
   * client bundle or a direct caller cannot rely on the route's inspection
   * alone. `[ -L ]` is false for an absent path (the normal "create it" case)
   * and for a real directory. The check is repeated after `mkdir -p` because
   * the path can be replaced between the guard and `tar -C`.
   */
  const intoQ = shQuote(into)
  const notSymlink = `[ -L ${intoQ} ] && { echo ${shQuote(`refusing to extract into a symbolic link: ${into}`)} >&2; exit 1; }`
  const intoIsDir = `[ -d ${intoQ} ] || exit 1`
  return [
    readable,
    paths,
    links,
    notSymlink,
    `mkdir -p ${intoQ}`,
    notSymlink,
    intoIsDir,
    `tar -xzf ${shQuote(archive)} -C ${intoQ} --no-same-owner --no-overwrite-dir`,
  ].join('; ')
}

/**
 * Whether a name looks like an archive this plugin can extract.
 *
 * Used by the menu to decide whether to OFFER "Extract here…": showing it on a
 * `.txt` would let the user start a command that can only fail.
 */
export function isExtractableArchive(name: string): boolean {
  return /\.(?:tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i.test(name)
}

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
export async function freeArchiveName(
  dir: string,
  base: string,
  taken: (name: string) => Promise<boolean>,
): Promise<string> {
  const parent = dir.replace(/\/+$/, '')
  const join = (name: string): string => (parent === '' ? `/${name}` : `${parent}/${name}`)
  const wanted = `${base}.tar.gz`
  if (!(await taken(wanted))) return join(wanted)
  // `a (1).tar.gz`, `a (2).tar.gz`, … — the shell convention users expect.
  for (let index = 1; index < 1000; index += 1) {
    const candidate = `${base} (${index}).tar.gz`
    if (!(await taken(candidate))) return join(candidate)
  }
  throw new Error(`no free archive name for ${base} in ${dir}`)
}
