/**
 * Build manifest — the freshness contract between `src/` and the committed `lib/`.
 *
 * Why this exists
 * ---------------
 * `lib/` is committed and load-bearing (the package has no `prepare`, so a
 * `github:` install receives the repository as-is), but nothing used to compare
 * it with `src/`. A `lib/` that was complete, tracked, loadable and free of
 * mutation markers could still be built from an older source tree: tsc, every
 * source-reading gate and `scripts/verify-lib.mjs` all stayed green while users
 * got the previous behaviour. `scripts/check-tarball.mjs` only pinned two fixed
 * files, so it caught "older than that release", not arbitrary staleness.
 *
 * This script records what `pnpm run build` consumed and produced:
 *
 *   inputs   every file under `src/` plus the build configuration, the
 *            dependency manifest/lockfile (`package.json`, `pnpm-lock.yaml`),
 *            and this script itself — sorted repo-relative POSIX paths, sha256
 *            each. A dependency bump changes the bundle even when no `src/`
 *            file moved, so it must invalidate the build just like a source edit;
 *   outputs  every file under `lib/` except `lib/build-manifest.json` and the
 *            gitignored, unshipped `*.map` source maps — same shape.
 *
 * `--check` recomputes both sides and exits 1 on any drift: a changed `src/`
 * file since the last build (stale `lib/`), or a `lib/` file that no longer
 * matches the manifest (hand edit, partial build, tampered artifact). It names
 * the changed/added/removed files so the fix is obvious: run `pnpm run build`.
 *
 * Usage
 * -----
 *   node build-manifest.mjs           # write lib/build-manifest.json (after a build)
 *   node build-manifest.mjs --check   # verify inputs and outputs, exit 1 on drift
 *   node build-manifest.mjs --check --quiet   # same, suppress the fresh line
 *
 * `scripts/verify-lib.mjs` calls `--check` as its freshness check, and
 * `prepublishOnly` runs `verify-lib`, so a stale build cannot be published.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = dirname(fileURLToPath(import.meta.url))
const manifestPath = join(repo, 'lib', 'build-manifest.json')
const SCHEMA = 1

/**
 * Build inputs that shape `lib/` but live outside `src/`: the toolchain config,
 * the dependency manifest/lockfile (a version bump can change what gets bundled
 * or the runtime package identity) and this script itself.
 */
const CONFIG_INPUTS = [
  'package.json',
  'pnpm-lock.yaml',
  'tsconfig.json',
  'tsconfig.build.json',
  'tsdown.config.ts',
  'build-manifest.mjs',
]

/** The manifest cannot hash itself; source maps are gitignored and not shipped. */
const OUTPUT_EXCLUSIONS = ['lib/build-manifest.json', 'lib/**/*.map']

const toPosix = path => path.split(sep).join('/')

/** Every file under `dir`, as sorted repo-relative POSIX paths. */
function walk(dir, visit) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(abs, visit)
    } else {
      visit(toPosix(relative(repo, abs)))
    }
  }
}

function inputPaths() {
  const inputs = []
  walk(join(repo, 'src'), path => inputs.push(path))
  for (const path of CONFIG_INPUTS) {
    if (!existsSync(join(repo, path))) throw new Error(`build input is missing: ${path}`)
    inputs.push(path)
  }
  return inputs.sort()
}

function outputPaths() {
  const outputs = []
  walk(join(repo, 'lib'), path => {
    if (path === 'lib/build-manifest.json') return
    if (path.endsWith('.map')) return
    outputs.push(path)
  })
  return outputs.sort()
}

/**
 * Hash one file set. `files` is the per-path map (sorted, so the JSON is stable);
 * `digest` folds the same entries into one hash for a quick equality test and
 * for release notes. Paths and hashes are joined with NUL so no path can forge
 * another entry's boundary.
 */
function hashPaths(paths) {
  const files = {}
  const lines = []
  for (const path of paths) {
    const hex = createHash('sha256').update(readFileSync(join(repo, path))).digest('hex')
    files[path] = hex
    lines.push(`${path}\0${hex}`)
  }
  const digest = createHash('sha256').update(lines.join('\n')).digest('hex')
  return { digest, count: paths.length, files }
}

function buildManifest() {
  return {
    schema: SCHEMA,
    generator: 'build-manifest.mjs',
    note: 'Written by `pnpm run build`; `node build-manifest.mjs --check` verifies src/ and lib/ still match.',
    inputs: {
      algorithm: 'sha256',
      digest: '',
      count: 0,
      files: {},
    },
    outputs: {
      algorithm: 'sha256',
      digest: '',
      count: 0,
      excluded: OUTPUT_EXCLUSIONS,
      files: {},
    },
  }
}

function diffFiles(expected, actual) {
  const paths = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()
  const changes = { changed: [], added: [], removed: [] }
  for (const path of paths) {
    if (!(path in expected)) changes.added.push(path)
    else if (!(path in actual)) changes.removed.push(path)
    else if (expected[path] !== actual[path]) changes.changed.push(path)
  }
  return changes
}

function hasChanges(changes) {
  return changes.changed.length + changes.added.length + changes.removed.length > 0
}

function describeChanges(changes, limit = 40) {
  const lines = []
  for (const [label, paths] of [['changed', changes.changed], ['added', changes.added], ['removed', changes.removed]]) {
    for (const path of paths.slice(0, limit)) lines.push(`  ${label}: ${path}`)
    if (paths.length > limit) lines.push(`  ${label}: … and ${paths.length - limit} more`)
  }
  return lines
}

function writeManifest(quiet) {
  const inputs = hashPaths(inputPaths())
  const outputs = hashPaths(outputPaths())
  if (outputs.count === 0) {
    throw new Error('lib/ has no build outputs — run `pnpm run build` (the manifest is written by its last step)')
  }
  const manifest = buildManifest()
  manifest.inputs = { algorithm: 'sha256', digest: inputs.digest, count: inputs.count, files: inputs.files }
  manifest.outputs = { algorithm: 'sha256', digest: outputs.digest, count: outputs.count, excluded: OUTPUT_EXCLUSIONS, files: outputs.files }
  mkdirSync(dirname(manifestPath), { recursive: true })
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  if (!quiet) {
    console.log(
      `build-manifest: wrote lib/build-manifest.json (${inputs.count} inputs sha256 ${inputs.digest.slice(0, 12)}…, `
      + `${outputs.count} outputs sha256 ${outputs.digest.slice(0, 12)}…)`,
    )
  }
}

function checkManifest(quiet) {
  if (!existsSync(manifestPath)) {
    console.error('build-manifest: STALE — lib/build-manifest.json is missing; run `pnpm run build`')
    return 1
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    console.error(`build-manifest: lib/build-manifest.json is unreadable (${error instanceof Error ? error.message : String(error)}); run \`pnpm run build\``)
    return 1
  }
  if (
    manifest?.schema !== SCHEMA
    || typeof manifest.inputs?.files !== 'object' || manifest.inputs.files === null
    || typeof manifest.outputs?.files !== 'object' || manifest.outputs.files === null
  ) {
    console.error(`build-manifest: lib/build-manifest.json has an unexpected shape (schema ${JSON.stringify(manifest?.schema)}); run \`pnpm run build\``)
    return 1
  }

  const inputs = hashPaths(inputPaths())
  const outputs = hashPaths(outputPaths())
  const inputChanges = diffFiles(manifest.inputs.files, inputs.files)
  const outputChanges = diffFiles(manifest.outputs.files, outputs.files)
  const stale = manifest.inputs.digest !== inputs.digest || hasChanges(inputChanges)
  const drifted = manifest.outputs.digest !== outputs.digest || hasChanges(outputChanges)
  if (!stale && !drifted) {
    if (!quiet) {
      console.log(
        `build-manifest: fresh (${inputs.count} inputs sha256 ${inputs.digest.slice(0, 12)}…, `
        + `${outputs.count} outputs sha256 ${outputs.digest.slice(0, 12)}…)`,
      )
    }
    return 0
  }

  if (stale) {
    console.error('build-manifest: STALE — src/ or the build config changed since the last build; run `pnpm run build`')
    for (const line of describeChanges(inputChanges)) console.error(line)
  }
  if (drifted) {
    console.error('build-manifest: OUTPUT DRIFT — lib/ no longer matches lib/build-manifest.json; rebuild and restore suspicious edits')
    for (const line of describeChanges(outputChanges)) console.error(line)
  }
  return 1
}

const flags = process.argv.slice(2)
const unknown = flags.filter(flag => flag !== '--check' && flag !== '--quiet')
if (unknown.length > 0) {
  console.error(`build-manifest: unknown argument(s): ${unknown.join(' ')} (supported: --check, --quiet)`)
  process.exit(2)
}
const quiet = flags.includes('--quiet')
try {
  if (flags.includes('--check')) process.exit(checkManifest(quiet))
  writeManifest(quiet)
} catch (error) {
  console.error(`build-manifest: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
