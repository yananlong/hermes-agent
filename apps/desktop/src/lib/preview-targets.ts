import { fileUrlToNativePath } from '@hermes/shared'

import { isWindowsAbsolutePath } from '@/lib/path-compare'

const PREVIEW_MARKDOWN_RE = /\[Preview:[^\]]+\]\((?<href>#preview[:/][^)]+)\)/gi
const SANDBOX_SCHEME_RE = /^sandbox:/i
const ORDINARY_SPACE_PADDING_RE = /^ +| +$/g
const SANDBOX_ENCODED_SEPARATOR_RE = /%(?:2f|5c|25)/i

// ECMAScript WhiteSpace + LineTerminator, the exact set consumed by JS trim().
// Keep this as code-point checks so broad rejection can recognize Unicode
// whitespace without using trim() to make an ambiguous alias eligible.
function isJsTrimWhitespace(code: number): boolean {
  return (
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

function hasAmbiguousTrimWhitespace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)

    if (code !== 0x20 && isJsTrimWhitespace(code)) {
      return true
    }
  }

  return false
}

// Decode each contiguous percent-byte run as UTF-8 for rejection only. If a
// run is malformed UTF-8, retain the old byte-wise fallback and leave literal
// or incomplete percent signs untouched rather than throwing away detection.
function decodePercentByteRunsForDetection(value: string): string {
  return value.replace(/(?:%[\da-f]{2})+/gi, run => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run.replace(/%[\da-f]{2}/gi, byte => String.fromCharCode(Number.parseInt(byte.slice(1), 16)))
    }
  })
}

// Strict aliases may retain safe percent-encoded characters, but encoded
// controls, backticks, or non-ordinary JS trim whitespace are ambiguous too.
// Inspect nested spellings only for rejection; the returned alias is unchanged.
function hasEncodedSandboxAliasAmbiguity(value: string): boolean {
  let candidate = value

  for (let depth = 0; depth < 8; depth += 1) {
    const decoded = decodePercentByteRunsForDetection(candidate)

    if (decoded === candidate) {
      return false
    }

    candidate = decoded
    if (hasSandboxControlCharacter(candidate) || hasAmbiguousTrimWhitespace(candidate) || candidate.includes('\x60')) {
      return true
    }
  }

  return true
}

export function hasSandboxPreviewScheme(target: string): boolean {
  const colon = target.indexOf(':')

  if (colon < 0) {
    return false
  }

  // Broad rejection only: ignore backticks, ASCII controls/space, and every
  // JS trim-compatible whitespace while comparing the raw pre-colon scheme.
  // Strict resolution never uses this normalized spelling, so obfuscation
  // cannot become an eligible alias.
  let scheme = ''

  for (let index = 0; index < colon; index += 1) {
    const code = target.charCodeAt(index)

    if (code <= 0x20 || code === 0x7f || code === 0x60 || isJsTrimWhitespace(code)) {
      continue
    }

    scheme += target[index]
  }

  return scheme.toLowerCase() === 'sandbox'
}

export function hasSandboxControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)

    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }

  return false
}

/** Return the canonical alias only for a plain ordinarily padded target or
 *  exactly one clean paired-backtick wrapper. Every other control/backtick
 *  spelling, including non-ordinary JS trim whitespace, is ambiguous and must
 *  not reach owner resolution. Ordinary spaces inside valid paths remain valid. */
export function strictSandboxPreviewAlias(rawTarget: string): string | null {
  if (hasSandboxControlCharacter(rawTarget) || hasAmbiguousTrimWhitespace(rawTarget)) {
    return null
  }

  const padded = rawTarget.replace(ORDINARY_SPACE_PADDING_RE, '')
  let raw = padded

  if (padded.startsWith('\x60') || padded.endsWith('\x60')) {
    if (padded.length < 2 || !padded.startsWith('\x60') || !padded.endsWith('\x60')) {
      return null
    }

    raw = padded.slice(1, -1).replace(ORDINARY_SPACE_PADDING_RE, '')
  }

  if (!raw || raw.includes('\x60') || !SANDBOX_SCHEME_RE.test(raw)) {
    return null
  }

  return hasEncodedSandboxAliasAmbiguity(raw) ? null : raw
}

export function hasNestedSandboxPreviewScheme(path: string): boolean {
  let candidate = path

  // Protocol handlers may decode again. Inspect nested encodings only for
  // rejection; an accepted path keeps its original once-decoded spelling.
  for (let depth = 0; depth < 8; depth += 1) {
    if (hasSandboxPreviewScheme(candidate)) {
      return true
    }

    // Decode contiguous valid percent-byte runs as UTF-8 for detection without
    // letting one malformed percent sequence hide an otherwise visible sandbox
    // scheme. Literal percent filenames remain unchanged; this never becomes a path.
    const decoded = decodePercentByteRunsForDetection(candidate)

    if (decoded === candidate) {
      return false
    }

    candidate = decoded
  }

  return true
}

/**
 * Resolve the agent-host absolute path named by a Codex sandbox link.
 *
 * Only a single-rooted POSIX path is accepted. Authorities, UNC/mixed
 * separators, dot segments, encoded separators and encoded percent signs are
 * refused rather than normalized: the raw alias remains the identity until
 * the caller has proved which remote session owns the read.
 */
export function sandboxPreviewPath(rawTarget: string): string | null {
  const raw = strictSandboxPreviewAlias(rawTarget)

  if (!raw) {
    return null
  }

  const path = raw.slice(raw.indexOf(':') + 1)

  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('\\') ||
    path.includes('?') ||
    path.includes('#') ||
    SANDBOX_ENCODED_SEPARATOR_RE.test(path)
  ) {
    return null
  }

  const segments = path.split('/').slice(1)

  if (segments.length === 0 || segments.some(segment => !segment)) {
    return null
  }

  const decodedSegments: string[] = []

  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      return null
    }

    let decoded: string

    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return null
    }

    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('%') ||
      decoded.includes('\x60') ||
      decoded.includes('?') ||
      decoded.includes('#') ||
      hasSandboxControlCharacter(decoded) ||
      hasAmbiguousTrimWhitespace(decoded)
    ) {
      return null
    }

    decodedSegments.push(decoded)
  }

  return `/${decodedSegments.join('/')}`
}

export function stripPreviewTargets(text: string): string {
  return text.replace(PREVIEW_MARKDOWN_RE, '')
}

export function extractPreviewTargets(text: string): string[] {
  const targets: string[] = []
  const seen = new Set<string>()

  for (const match of text.matchAll(PREVIEW_MARKDOWN_RE)) {
    const target = previewTargetFromMarkdownHref(match.groups?.href)

    if (target && !seen.has(target)) {
      seen.add(target)
      targets.push(target)
    }
  }

  return targets
}

export function previewMarkdownHref(target: string): string {
  return `#preview/${encodeURIComponent(target)}`
}

export function previewTargetFromMarkdownHref(href?: string): string | null {
  if (!href?.startsWith('#preview:') && !href?.startsWith('#preview/')) {
    return null
  }

  try {
    const decoded = decodeURIComponent(href.slice('#preview'.length + 1))
    const direct = strictSandboxPreviewAlias(decoded) !== null
    const sandboxLike = hasNestedSandboxPreviewScheme(decoded)

    // A direct, unambiguous alias keeps its explicit owner-checked preview
    // card. Nested/ambiguous spellings fail before PreviewAttachment can
    // normalize them against Electron's local filesystem.
    return sandboxLike && !direct ? null : decoded
  } catch {
    return null
  }
}

export function previewName(target: string): string {
  // `new URL('C:\\...')` would read the drive letter as a URL scheme.
  if (isWindowsAbsolutePath(target)) {
    return target.split(/[\\/]/).filter(Boolean).pop() || target
  }

  try {
    const url = new URL(target)

    if (url.protocol === 'file:') {
      // A URL that does not decode, or encodes a separator, is labelled by its raw path.
      return (fileUrlToNativePath(target) ?? url.pathname).split(/[\\/]/).filter(Boolean).pop() || target
    }

    const file = url.pathname.split('/').filter(Boolean).pop()

    return file || url.host
  } catch {
    return target.split(/[\\/]/).filter(Boolean).pop() || target
  }
}

/** File identity only: do not resolve symlinks, guess home, or fold path case. */
export function previewArtifactKey(target: string, cwd: string): string {
  let path = target.trim()

  if (hasSandboxPreviewScheme(path)) {
    return path
  }

  if (/^https?:\/\//i.test(path)) {
    return path
  }

  if (/^file:\/\//i.test(path)) {
    const filePath = fileUrlToNativePath(path)

    if (filePath === null) {
      return path
    }

    path = filePath
  }

  const windows = /^[a-z]:[\\/]/i.test(path) || path.startsWith('\\\\')

  if (windows) {
    path = path.replace(/\\/g, '/')
  }

  if (!/^(?:\/|~\/|[a-z]:\/)/i.test(path) && cwd) {
    path = `${cwd.replace(/\/$/, '')}/${path.replace(/^\.\//, '')}`
  }

  if (/^[a-z]:[\\/]/i.test(path) || path.startsWith('\\\\')) {
    path = path.replace(/\\/g, '/')
  }

  return path.replace(/\/\.\//g, '/')
}

export function previewDisplayLabel(target: string): string {
  const escaped = previewName(target).replace(/[[\]\\]/g, '\\$&')

  return `Preview: ${escaped}`
}
