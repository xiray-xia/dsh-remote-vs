/**
 * Agent tools: the model-facing counterpart of the remote GUI. Every tool
 * talks to the same pool/files the web UI uses. Hosts must be configured in
 * the GUI first (agents cannot create hosts).
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { RemotePool } from './pool.ts'
import { RemoteFiles } from './sftp.ts'
import type { RemoteStore } from './store.ts'
import type { RemoteExecResult, RemoteHostProxyView, RemoteHostSummary } from './protocol.ts'
import { clampExecTimeout, MAX_TIMEOUT_MS } from './timeouts.ts'

function text(value: string): ContentBlock[] {
  return [{ type: 'text', text: value }]
}

/**
 * Cancellation for tools whose callee has no cancel port (S-08). The DSH
 * contract requires `execute` to observe `exec.signal`; `pool.exec` accepts
 * that via `onCancel` (handled in `remoteExecTool`), but the SFTP surface
 * (`RemoteFiles.list/read/write`) cannot interrupt an in-flight request.
 * So these tools race the underlying promise against the signal: an abort
 * settles the caller promptly and no later step in the tool runs, while the
 * already-sent SFTP request continues in the background to its own deadline
 * — we do not pretend it was interrupted. A pre-aborted signal throws before
 * any underlying work starts.
 */
function abortError(toolName: string): Error {
  const error = new Error(`${toolName} cancelled: exec.signal aborted`)
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined, toolName: string): void {
  if (signal?.aborted === true) throw abortError(toolName)
}

async function awaitWithAbort<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  toolName: string,
): Promise<T> {
  if (signal === undefined) return work
  throwIfAborted(signal, toolName)
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError(toolName))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([work, aborted])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/** Agent-facing host row (schema-strict projection of RemoteHostSummary). */
export interface AgentHostRow {
  alias: string
  host: string
  port: number
  user: string
  auth: 'key' | 'password'
  keyReady: boolean
  managedKey: boolean
  description?: string
  tags: string[]
  /** Effective network route (secret-free), as the host list reports it. */
  proxy: RemoteHostProxyView
  createdAt: number
  updatedAt: number
}

function toAgentHostRow(host: RemoteHostSummary): AgentHostRow {
  return {
    alias: host.alias,
    host: host.host,
    port: host.port,
    user: host.user,
    auth: host.auth,
    keyReady: host.keyReady,
    managedKey: host.managedKey,
    ...(host.description !== undefined ? { description: host.description } : {}),
    tags: [...host.tags],
    proxy: host.proxy,
    createdAt: host.createdAt,
    updatedAt: host.updatedAt,
  }
}

/**
 * One-line description of a host's effective route, for the agent table.
 *
 * `problem` is part of the value (not a separate column): a host whose jump target
 * was deleted is still listed, and the caller must see why it would fail.
 */
function proxyLabel(proxy: RemoteHostProxyView): string {
  const target = proxy.target === undefined ? '' : ` ${proxy.target.host}:${proxy.target.port}`
  const route = proxy.mode === 'proxy'
    ? `proxy${target}`
    : proxy.mode === 'jump'
      ? `jump ${proxy.jumpVia ?? '?'}`
      : proxy.mode
  return proxy.problem === undefined ? route : `${route} (problem: ${proxy.problem})`
}

/**
 * Render the host table.
 *
 * An empty list has TWO very different causes and they used to share one
 * message: nothing is configured, or a query filtered everything out. The
 * second one claimed "no remote hosts configured" while five were sitting
 * there, which reads as "stop looking" to a caller that just searched.
 */
function renderHosts(hosts: RemoteHostSummary[], query?: string): string {
  if (hosts.length === 0) {
    return query === undefined || query.trim() === ''
      ? 'no remote hosts configured (add one in the Remote sidebar tab first)'
      : `no remote host matches "${query}" — hosts are configured, the query just filtered them all out`
  }
  const rows = hosts.map(h => [
    h.alias, h.host, String(h.port), h.user, h.auth,
    h.auth === 'key' ? (h.keyReady ? 'key-ok' : 'key-missing') : 'password',
    proxyLabel(h.proxy),
    h.tags.length > 0 ? h.tags.join(',') : '-',
    h.description ?? '',
  ].join(' | '))
  return [
    'alias | host | port | user | auth | key | proxy | tags | description',
    '--- | --- | --- | --- | --- | --- | --- | --- | ---',
    ...rows,
  ].join('\n')
}

/**
 * `ls -l`-style type letter for one entry.
 *
 * A symlink is NOT a regular file, and rendering it as one made the two
 * indistinguishable: `/bin`, `/lib`, `/lib64` and `/sbin` on an ordinary host
 * are symlinks to directories, and they came out as `- 7 bin`, which reads as a
 * seven-byte file. `isSymlink` is already in the entry, so the render simply has
 * to use it. `.spike/tool-schema-check.mjs` now renders every tool and fails if
 * these three kinds stop being distinguishable.
 */
function entryKind(entry: { isDir: boolean; isSymlink: boolean }): string {
  if (entry.isDir) return 'd'
  if (entry.isSymlink) return 'l'
  return '-'
}

function renderExec(result: RemoteExecResult): string {
  const marker = result.timedOut ? '[timed out]' : `[exit code: ${result.exitCode ?? 'null'}]`
  const parts = [marker]
  if (result.stdout !== '') parts.push('stdout:\n' + result.stdout)
  if (result.stderr !== '') parts.push('stderr:\n' + result.stderr)
  if (result.error !== undefined) parts.push('error: ' + result.error)
  parts.push(`duration: ${result.durationMs} ms`)
  return parts.join('\n')
}

/** Schema-strict exec outcome (exitCode null folds to undefined). */
export interface AgentExecOut {
  success: boolean
  exitCode?: number
  timedOut: boolean
  stdout: string
  stderr: string
  durationMs: number
  error?: string
}

export interface RemoteToolsDeps {
  store: RemoteStore
  pool: RemotePool
}

export function remoteHostsTool(deps: RemoteToolsDeps): ReturnType<typeof defineTool> {
  return defineTool({
    name: 'remote_hosts',
    description: 'List configured remote SSH hosts (alias, host, user, auth). Use remote_exec/remote_read/remote_write/remote_ls with the alias.',
    parameters: {
      query: { type: 'string', description: 'Optional fuzzy match against alias, host, and description.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          hosts: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                alias: { type: 'string', required: true },
                host: { type: 'string', required: true },
                port: { type: 'integer', required: true },
                user: { type: 'string', required: true },
                auth: { type: 'string', enum: ['key', 'password'], required: true },
                keyReady: { type: 'boolean', required: true },
                managedKey: { type: 'boolean', required: true },
                description: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' }, required: true },
                proxy: {
                  type: 'object',
                  additionalProperties: false,
                  required: true,
                  properties: {
                    mode: { type: 'string', enum: ['inherit', 'direct', 'proxy', 'jump'], required: true },
                    target: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        kind: { type: 'string', enum: ['http', 'socks5'], required: true },
                        host: { type: 'string', required: true },
                        port: { type: 'integer', required: true },
                        username: { type: 'string' },
                        hasPassword: { type: 'boolean', required: true },
                      },
                    },
                    jumpVia: { type: 'string' },
                    problem: { type: 'string' },
                  },
                },
                createdAt: { type: 'integer', required: true },
                updatedAt: { type: 'integer', required: true },
              },
            },
          },
        },
      },
      render: (args, value: { hosts?: AgentHostRow[] }) => text(renderHosts(value.hosts ?? [], args.query)),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      throwIfAborted(exec?.signal, 'remote_hosts')
      const query = typeof args.query === 'string' && args.query !== '' ? args.query.toLowerCase() : undefined
      const hosts = deps.store.list()
        .map(h => deps.store.summarize(h))
        .filter(h => query === undefined
          || h.alias.toLowerCase().includes(query)
          || h.host.toLowerCase().includes(query)
          || (h.description ?? '').toLowerCase().includes(query))
        .map(toAgentHostRow)
      return { hosts }
    },
  })
}

export function remoteExecTool(deps: RemoteToolsDeps): ReturnType<typeof defineTool> {
  return defineTool({
    name: 'remote_exec',
    description: 'Run a non-interactive shell command on a remote SSH host. stdout/stderr are returned verbatim (may carry secrets).',
    parameters: {
      alias: { type: 'string', required: true, description: 'Host alias from remote_hosts.' },
      command: { type: 'string', required: true, description: 'Shell command to run on the remote host.' },
      timeoutMs: { type: 'number', description: `Timeout in ms (default 60000, max ${MAX_TIMEOUT_MS}).` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          exitCode: { type: 'integer' },
          timedOut: { type: 'boolean', required: true },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
          durationMs: { type: 'number', required: true },
          error: { type: 'string' },
        },
      },
      render: (_args, value: AgentExecOut) => text(renderExec({ ...value, exitCode: value.exitCode ?? null })),
    },
    async execute(args, exec) {
      // One clamp for every exec surface: the HTTP routes use the same helper,
      // so the agent tool cannot drift below/above the Host's own limit.
      const timeoutMs = clampExecTimeout(args.timeoutMs)
      /**
       * Forward `exec.signal` to the pool's cancel handle (S-08). The pool
       * registers `onCancel` repeatedly (early latch before any wait, then
       * the channel-level handle in `runExec`); keep the latest handle and,
       * if abort already fired (or fires later), call it. This latches late
       * registrations too instead of dropping the channel-level kill.
       */
      const signal = exec?.signal
      let cancelHandle: (() => void) | undefined
      let abortRequested = signal?.aborted ?? false
      const onAbort = (): void => {
        abortRequested = true
        cancelHandle?.()
      }
      if (signal !== undefined && !signal.aborted) {
        signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        const result = await deps.pool.exec(args.alias, args.command, {
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          onCancel: (cancel) => {
            cancelHandle = cancel
            if (abortRequested) cancel()
          },
        })
        const out: AgentExecOut = {
          success: result.success,
          timedOut: result.timedOut,
          stdout: result.stdout,
          stderr: result.stderr,
          durationMs: result.durationMs,
          ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
        }
        return out
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
  })
}

export function remoteLsTool(deps: RemoteToolsDeps): ReturnType<typeof defineTool> {
  return defineTool({
    name: 'remote_ls',
    description: 'List one remote directory over SFTP (absolute POSIX path).',
    parameters: {
      alias: { type: 'string', required: true, description: 'Host alias from remote_hosts.' },
      path: { type: 'string', required: true, description: 'Absolute remote directory path.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                path: { type: 'string', required: true },
                isDir: { type: 'boolean', required: true },
                size: { type: 'integer', required: true },
                mtime: { type: 'integer', required: true },
                // `mode` is part of `RemoteFileEntry` and the implementation has
                // always returned it, but this schema did not declare it — and
                // the schema sets `additionalProperties: false`, so the tool
                // failed validation on EVERY call since the first release:
                //   "value.entries[0].mode" is not a declared property
                // A declared output schema has to describe what the tool really
                // returns; `.spike/tool-schema-check.mjs` now enforces that.
                mode: { type: 'integer', required: true },
                isSymlink: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
      render: (_args, value: { entries?: { name: string; isDir: boolean; isSymlink: boolean; size: number }[] }) => text(
        (value.entries ?? [])
          .map(e => `${entryKind(e)} ${e.size} ${e.name}`)
          .join('\n') || '(empty directory)',
      ),
    },
    async execute(args, exec) {
      throwIfAborted(exec?.signal, 'remote_ls')
      const files = new RemoteFiles(deps.pool)
      return { entries: await awaitWithAbort(files.list(args.alias, args.path), exec?.signal, 'remote_ls') }
    },
  })
}

export function remoteReadTool(deps: RemoteToolsDeps): ReturnType<typeof defineTool> {
  return defineTool({
    name: 'remote_read',
    description: 'Read a remote text file over SFTP (absolute POSIX path, first 8 MiB window). Refuses binary files.',
    parameters: {
      alias: { type: 'string', required: true, description: 'Host alias from remote_hosts.' },
      path: { type: 'string', required: true, description: 'Absolute remote file path.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          size: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value: { text?: string; truncated?: boolean }) => text(
        (value.text ?? '') + (value.truncated === true ? '\n[... truncated: file exceeds 8 MiB ...]' : ''),
      ),
    },
    async execute(args, exec) {
      throwIfAborted(exec?.signal, 'remote_read')
      const files = new RemoteFiles(deps.pool)
      const result = await awaitWithAbort(files.read(args.alias, args.path), exec?.signal, 'remote_read')
      if (result.binary) throw new Error('binary file: remote_read serves text only')
      return { size: result.size, truncated: result.truncated, text: result.text ?? '' }
    },
  })
}

export function remoteWriteTool(deps: RemoteToolsDeps): ReturnType<typeof defineTool> {
  return defineTool({
    name: 'remote_write',
    description: 'Write a remote text file over SFTP (absolute POSIX path, creates parent dirs). Overwrites without confirmation.',
    parameters: {
      alias: { type: 'string', required: true, description: 'Host alias from remote_hosts.' },
      path: { type: 'string', required: true, description: 'Absolute remote file path.' },
      content: { type: 'string', required: true, description: 'UTF-8 text content to write.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          size: { type: 'integer', required: true },
        },
      },
      render: (_args, value: { size?: number }) => text(`wrote ${value.size ?? 0} bytes`),
    },
    async execute(args, exec) {
      throwIfAborted(exec?.signal, 'remote_write')
      const files = new RemoteFiles(deps.pool)
      const written = await awaitWithAbort(files.write(args.alias, args.path, args.content, 'utf8'), exec?.signal, 'remote_write')
      /**
       * Exactly the declared shape. `write` also reports the version it left
       * behind (the editor's save guard reads it), but the model has no use for
       * a timestamp and this schema refuses undeclared keys — DSH rejects such a
       * result BEFORE the model ever sees it, which would make this tool
       * uncallable rather than merely verbose.
       */
      return { size: written.size }
    },
  })
}
