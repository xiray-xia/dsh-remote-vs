/**
 * Remote document preview classification and table parsing.
 *
 * Pure functions only (no React/DOM/fetch): the editor shell, the preview
 * component and the gate all read the same classification, and CSV/TSV parsing
 * can be tested in Node.
 */
export type PreviewKind =
  | 'text' | 'image' | 'markdown' | 'html' | 'svg' | 'table' | 'pdf' | 'office' | 'media'

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif'])

const KIND_BY_EXTENSION: Readonly<Record<string, PreviewKind>> = {
  md: 'markdown', markdown: 'markdown', mdown: 'markdown', mkd: 'markdown', mdx: 'markdown',
  html: 'html', htm: 'html', xhtml: 'html',
  csv: 'table', tsv: 'table',
  svg: 'svg',
  pdf: 'pdf',
  // Only the six extensions a LibreOffice/office-kit conversion can actually
  // claim; odt/ods/odp/docm/... fall through to the binary notice instead of a
  // guaranteed conversion error.
  doc: 'office', docx: 'office', ppt: 'office', pptx: 'office', xls: 'office', xlsx: 'office',
  mp3: 'media', wav: 'media', ogg: 'media', oga: 'media', opus: 'media', m4a: 'media',
  aac: 'media', flac: 'media', weba: 'media', mp4: 'media', m4v: 'media', webm: 'media',
  ogv: 'media', mov: 'media',
}

const MEDIA_MIME: Readonly<Record<string, { kind: 'audio' | 'video'; mime: string }>> = {
  mp3: { kind: 'audio', mime: 'audio/mpeg' },
  wav: { kind: 'audio', mime: 'audio/wav' },
  ogg: { kind: 'audio', mime: 'audio/ogg' },
  oga: { kind: 'audio', mime: 'audio/ogg' },
  opus: { kind: 'audio', mime: 'audio/ogg' },
  m4a: { kind: 'audio', mime: 'audio/mp4' },
  aac: { kind: 'audio', mime: 'audio/aac' },
  flac: { kind: 'audio', mime: 'audio/flac' },
  weba: { kind: 'audio', mime: 'audio/webm' },
  mp4: { kind: 'video', mime: 'video/mp4' },
  m4v: { kind: 'video', mime: 'video/mp4' },
  webm: { kind: 'video', mime: 'video/webm' },
  ogv: { kind: 'video', mime: 'video/ogg' },
  mov: { kind: 'video', mime: 'video/quicktime' },
}

export function extensionOf(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

export function previewKindOf(path: string): PreviewKind {
  const ext = extensionOf(path)
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  return Object.hasOwn(KIND_BY_EXTENSION, ext) ? KIND_BY_EXTENSION[ext] as PreviewKind : 'text'
}

export function isBytePreview(kind: PreviewKind): kind is 'pdf' | 'office' | 'media' {
  return kind === 'pdf' || kind === 'office' || kind === 'media'
}

export function hasTextSource(kind: PreviewKind): boolean {
  return kind === 'markdown' || kind === 'html' || kind === 'svg' || kind === 'table'
}

/* ------------------------------------------------- click-to-open gating */

// Extensions whose CONTENTS are archives or compiled artifacts: clicking one
// in the explorer must not jump into the text editor (the user asked for the
// entry to stay put; the context menu's "open as text" remains the deliberate
// force-open). Extensionless files are NOT covered here — they are judged by
// content probe instead (`needsContentProbe`), so a Makefile or a script
// without a suffix still opens.
const ARCHIVE_EXTENSIONS = new Set([
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'tbz', 'tbz2', 'xz', 'txz', 'lzma', '7z',
  'rar', 'zst', 'lz4', 'cab', 'cpio', 'ace', 'arc', 'arj',
  'jar', 'war', 'ear', 'sar', 'apk', 'aab', 'deb', 'rpm', 'dmg', 'iso', 'img',
  'wim', 'swm', 'esd',
])

const BINARY_ARTIFACT_EXTENSIONS = new Set([
  // NOTE: no 'obj' — Wavefront OBJ models are plain text; compiled .obj
  // payloads are caught by the content probe (NULs) instead.
  'so', 'o', 'a', 'lib', 'exe', 'dll', 'dylib', 'class', 'ko', 'elf',
  'bin', 'wasm', 'pdb', 'sys', 'drv', 'appimage', 'msi',
])

/** Archive by extension (zip-based formats like jar/apk included). */
export function isArchiveFile(path: string): boolean {
  return ARCHIVE_EXTENSIONS.has(extensionOf(path))
}

/** Compiled/object artifact by extension — never meaningful as editor text. */
export function isBinaryArtifactFile(path: string): boolean {
  return BINARY_ARTIFACT_EXTENSIONS.has(extensionOf(path))
}

/** Clicking this must not open the text editor (select/menu only). */
export function isNonTextFile(path: string): boolean {
  return isArchiveFile(path) || isBinaryArtifactFile(path)
}

// Extensions that are text by definition but have no preview kind of their
// own. Deliberately generous and fail-open: a known-text hit only skips the
// content probe (fast open), and the probe itself is fail-open too — so a
// miss here costs one round trip, never a blocked text file. Binary-looking
// extensions are intentionally ABSENT (bin/dat/elf/… probe or block instead).
const KNOWN_TEXT_EXTENSIONS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'json', 'jsonc', 'json5',
  'md', 'markdown', 'mdown', 'mkd', 'mdx', 'html', 'htm', 'xhtml', 'css', 'scss',
  'less', 'xml', 'plist', 'java', 'aidl', 'smali', 'gradle', 'kt', 'kts', 'groovy',
  'py', 'pyi', 'rb', 'php', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cc', 'cxx', 'hh',
  'cs', 'fs', 'fsx', 'swift', 'm', 'mm', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1',
  'bat', 'cmd', 'sql', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties',
  'env', 'txt', 'text', 'log', 'csv', 'tsv', 'tex', 'diff', 'patch', 'proto',
  'graphql', 'gql', 'vue', 'svelte', 'astro', 'lua', 'pl', 'pm', 'r', 'jl',
  'scala', 'clj', 'cljs', 'hs', 'lhs', 'ml', 'mli', 'ex', 'exs', 'erl', 'hrl',
  'dart', 'zig', 'nim', 'cr', 'd', 'pas', 'f', 'f90', 'for', 'asm', 's', 'sol',
  'tf', 'tfvars', 'hcl', 'nix', 'ipynb', 'lock', 'sum', 'map',
])

/**
 * Whether a click-open must sniff the content first: a would-be text file
 * whose extension proves nothing (extensionless names like `Makefile`, or an
 * extension no grammar/preview knows). Preview kinds (image/pdf/office/…)
 * and never-text files are decided without a round trip.
 */
export function needsContentProbe(path: string): boolean {
  return previewKindOf(path) === 'text'
    && !isNonTextFile(path)
    && !KNOWN_TEXT_EXTENSIONS.has(extensionOf(path))
}

function hasBytesAt(bytes: Uint8Array, signature: readonly number[], offset: number): boolean {
  if (bytes.length < offset + signature.length) return false
  return signature.every((byte, index) => bytes[offset + index] === byte)
}

// Archive signatures at offset 0 (zip & zip-based jar/apk/aab, gzip, xz,
// bzip2, zstd, 7z, rar, lz4 frame, ar, compress, cpio-newc) plus tar's
// `ustar` magic at 257 — the one format whose signature is not at offset 0.
const ARCHIVE_SIGNATURES: readonly (readonly number[])[] = [
  [0x50, 0x4b, 0x03, 0x04], [0x50, 0x4b, 0x05, 0x06], [0x50, 0x4b, 0x07, 0x08],
  [0x1f, 0x8b], [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], [0x42, 0x5a, 0x68],
  [0x28, 0xb5, 0x2f, 0xfd], [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c],
  [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07], [0x04, 0x22, 0x4d, 0x18],
  [0x21, 0x3c, 0x61, 0x72, 0x63, 0x68, 0x3e, 0x0a], [0x1f, 0x9d],
  [0x30, 0x37, 0x30, 0x37, 0x30, 0x31], [0x30, 0x37, 0x30, 0x37, 0x30, 0x32],
]

/** True when the head bytes carry a known archive signature. */
export function hasArchiveMagic(bytes: Uint8Array): boolean {
  if (ARCHIVE_SIGNATURES.some(signature => hasBytesAt(bytes, signature, 0))) return true
  return hasBytesAt(bytes, [0x75, 0x73, 0x74, 0x61, 0x72], 257)
}

/** True for a UTF-16 BOM — text that merely looks binary (NUL interleaved). */
export function isUtf16Bom(bytes: Uint8Array): boolean {
  return hasBytesAt(bytes, [0xff, 0xfe], 0) || hasBytesAt(bytes, [0xfe, 0xff], 0)
}

export function previewKindLabel(kind: PreviewKind): string | undefined {
  const labels: Record<PreviewKind, string | undefined> = {
    text: undefined,
    image: 'Image',
    markdown: 'Markdown',
    html: 'HTML',
    svg: 'SVG',
    table: 'Table',
    pdf: 'PDF',
    office: 'Office',
    media: 'Media',
  }
  return labels[kind]
}

export function mediaTypeOf(path: string): { kind: 'audio' | 'video'; mime: string } | undefined {
  return MEDIA_MIME[extensionOf(path)]
}

export function tableDelimiterOf(path: string): string {
  return extensionOf(path) === 'tsv' ? '\t' : ','
}

export interface TableLimits {
  maxRows: number
  maxColumns: number
  maxCells: number
}

export const DEFAULT_TABLE_LIMITS: TableLimits = {
  maxRows: 5000,
  maxColumns: 512,
  maxCells: 200_000,
}

export interface TableData {
  rows: string[][]
  columns: number
  truncated: boolean
}

/** RFC 4180 parser with explicit row/column/cell bounds. */
export function parseDelimited(
  text: string,
  delimiter: string,
  limits: TableLimits = DEFAULT_TABLE_LIMITS,
): TableData {
  if (limits.maxColumns <= 0 || limits.maxRows <= 0) {
    return { rows: [], columns: 0, truncated: text.trim() !== '' }
  }
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let columns = 0
  let stoppedAt = -1
  let dropped = false
  let touched = false

  const finishField = (): boolean => {
    if (row.length >= limits.maxColumns) return false
    row.push(field)
    field = ''
    touched = true
    return true
  }
  const finishRow = (at: number): boolean => {
    if (!finishField()) {
      if (touched && rows.length < limits.maxRows) {
        if (row.length > columns) columns = row.length
        rows.push(row)
      }
      row = []
      field = ''
      touched = false
      dropped = true
      stoppedAt = at
      return false
    }
    if (!touched || (row.length === 1 && row[0] === '')) {
      row = []
      touched = false
      return true
    }
    if (rows.length >= limits.maxRows) {
      dropped = true
      stoppedAt = at
      return false
    }
    if (rows.length > 0 && (rows.length + 1) * Math.max(columns, row.length) > limits.maxCells) {
      dropped = true
      stoppedAt = at
      return false
    }
    if (row.length > columns) columns = row.length
    rows.push(row)
    row = []
    touched = false
    return true
  }

  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] as string
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        field += char
      }
      continue
    }
    if (char === '"' && field === '') {
      quoted = true
      touched = true
      continue
    }
    if (char === delimiter) {
      if (!finishField()) {
        if (touched && rows.length < limits.maxRows) {
          if (row.length > columns) columns = row.length
          rows.push(row)
        }
        row = []
        field = ''
        touched = false
        dropped = true
        stoppedAt = index
        break
      }
      continue
    }
    if (char === '\r') {
      if (source[index + 1] === '\n') index += 1
      if (!finishRow(index)) break
      continue
    }
    if (char === '\n') {
      if (!finishRow(index)) break
      continue
    }
    field += char
    touched = true
  }
  if (stoppedAt === -1 && (touched || field !== '' || row.length > 0)) finishRow(source.length)
  return { rows, columns, truncated: dropped }
}
