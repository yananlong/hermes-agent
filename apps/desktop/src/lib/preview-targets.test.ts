import { describe, expect, it } from 'vitest'

import {
  extractPreviewTargets,
  hasNestedSandboxPreviewScheme,
  hasSandboxPreviewScheme,
  previewArtifactKey,
  previewName,
  previewTargetFromMarkdownHref,
  sandboxPreviewPath,
  strictSandboxPreviewAlias,
  stripPreviewTargets
} from './preview-targets'

const OBFUSCATED_SANDBOX_TARGETS = [
  ['embedded tab', 'sand\tbox:/../package.json'],
  ['embedded newline', 'sand\nbox:/../package.json'],
  ['embedded null', 'sand\0box:/../package.json'],
  ['ordinary space inside the scheme', 'sand box:/mnt/data/x'],
  ['ordinary space before the colon', 'sandbox :/mnt/data/x']
] as const

const BACKTICK_LAUNDERED_TARGET = '\x60\nsandbox:/mnt/data/notes.txt\x60'
const JS_TRIM_UNICODE_WHITESPACE = [
  ['NBSP', '\u00a0'],
  ['BOM', '\ufeff'],
  ['ogham space', '\u1680'],
  ['en quad', '\u2000'],
  ['hair space', '\u200a'],
  ['line separator', '\u2028'],
  ['paragraph separator', '\u2029'],
  ['narrow NBSP', '\u202f'],
  ['medium mathematical space', '\u205f'],
  ['ideographic space', '\u3000']
] as const
const INVALID_BACKTICK_SANDBOX_TARGETS = [
  ['control-laundered pair', BACKTICK_LAUNDERED_TARGET],
  ['repeated leading backticks', '\x60\x60sandbox:/../../../etc/passwd'],
  ['repeated paired backticks', '\x60\x60sandbox:/mnt/data/notes.txt\x60\x60'],
  ['unpaired leading backtick', '\x60sandbox:/mnt/data/notes.txt'],
  ['unpaired trailing backtick', 'sandbox:/mnt/data/notes.txt\x60'],
  ['embedded scheme backtick', 'sand\x60box:/mnt/data/notes.txt'],
  ['embedded path backtick', 'sandbox:/mnt/data/\x60notes.txt']
] as const

describe('previewName', () => {
  // #85132: `new URL('C:\\...')` parses the drive letter as a scheme, which
  // labelled the tag with the whole backslash path.
  it.each([
    'C:\\Users\\me\\report.html',
    'C:/Users/me/report.html',
    '\\\\server\\share\\report.html',
    '/Users/me/report.html'
  ])('labels %s by its file name', target => {
    expect(previewName(target)).toBe('report.html')
  })

  it.each([
    ['file:///C:/work%20tree/report%20%231.html', 'report #1.html'],
    ['file://server/share/report.html', 'report.html'],
    ['file:///srv/100%.txt', '100%.txt']
  ])('labels file URL %s by its file name', (url, name) => {
    expect(previewName(url)).toBe(name)
  })
})

describe('preview target detection', () => {
  it('does not infer preview targets from raw paths or URLs', () => {
    expect(extractPreviewTargets('Preview: http://localhost:5173/')).toEqual([])
    expect(extractPreviewTargets('Open index.html\n/tmp/demo.html\nhttp://localhost:5173/')).toEqual([])
  })

  it('decodes preview markdown hrefs', () => {
    expect(previewTargetFromMarkdownHref('#preview/%2Ftmp%2Fdemo.html')).toBe('/tmp/demo.html')
    expect(previewTargetFromMarkdownHref('#preview:%2Ftmp%2Fdemo.html')).toBe('/tmp/demo.html')
    expect(previewTargetFromMarkdownHref('#media:%2Ftmp%2Fdemo.mp4')).toBeNull()
  })

  it('keeps a direct sandbox alias on the explicit owner-checked preview route', () => {
    expect(previewTargetFromMarkdownHref('#preview:sandbox%3A%2Fmnt%2Fdata%2Freport.zip')).toBe(
      'sandbox:/mnt/data/report.zip'
    )
  })

  it('rejects the exact embedded-tab preview href before it can become a local target', () => {
    expect(previewTargetFromMarkdownHref('#preview:sand%09box%3A%2F..%2Fpackage.json')).toBeNull()
  })

  it.each(OBFUSCATED_SANDBOX_TARGETS)('rejects an obfuscated preview scheme with %s', (_label, target) => {
    expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(target)}`)).toBeNull()
  })

  it('rejects the exact backtick/control-laundered preview target', () => {
    expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(BACKTICK_LAUNDERED_TARGET)}`)).toBeNull()
  })

  it.each(INVALID_BACKTICK_SANDBOX_TARGETS)('rejects a backtick-obfuscated preview target: %s', (_label, target) => {
    expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(target)}`)).toBeNull()
  })

  it('preserves ordinary non-sandbox backtick paths', () => {
    for (const target of ['\x60notes.txt\x60', '\x60\x60notes.txt', '/tmp/\x60report final.txt']) {
      expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(target)}`)).toBe(target)
    }
  })

  it('preserves ordinary non-sandbox paths containing tabs and spaces', () => {
    for (const target of ['sand\tbox', 'sand box', '/tmp/report\tfinal draft.txt', '/tmp/sand box:notes.txt']) {
      expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(target)}`)).toBe(target)
    }
  })

  it.each([
    '#preview:sandbox%253A%252Fmnt%252Fdata%252Fnested.zip',
    '#preview:sandbox%25253A%25252Fmnt%25252Fdata%25252Fnested.zip',
    '#preview:%2500sandbox%253A%252Fmnt%252Fdata%252Fnested.zip'
  ])('rejects a nested or control-prefixed sandbox preview href %s before mounting', href => {
    expect(previewTargetFromMarkdownHref(href)).toBeNull()
  })

  it('extracts preview targets from already-rendered preview markers', () => {
    expect(extractPreviewTargets('[Preview: demo.html](#preview:%2Ftmp%2Fdemo.html)')).toEqual(['/tmp/demo.html'])
  })

  it('strips preview targets from visible assistant text', () => {
    expect(stripPreviewTargets('ready\n/tmp/mycelium-bunnies.html\nopen it')).toBe(
      'ready\n/tmp/mycelium-bunnies.html\nopen it'
    )
    expect(stripPreviewTargets('[Preview: demo.html](#preview:%2Ftmp%2Fdemo.html)\nopen it')).toBe('\nopen it')
  })
})

describe('previewArtifactKey', () => {
  it.each([
    ['file:///srv/report%20%231.html', '/srv/report #1.html'],
    ['file:///C:/work%20tree/report.html', 'C:\\work tree\\report.html'],
    ['file:///C:/work%20tree/report.html', 'C:/work tree/report.html'],
    ['file://server/share/report.html', '\\\\server\\share\\report.html'],
    ['file:////srv/share/report.html', '//srv/share/report.html'],
    // `\` separates only in drive and UNC paths; a POSIX name may contain one.
    ['file:///srv/name%5Cdraft.html', '/srv/name\\draft.html']
  ])('keys %s as the same artifact as %s', (url, path) => {
    expect(previewArtifactKey(url, '/work')).toBe(previewArtifactKey(path, '/work'))
  })

  it.each([
    'file:///srv/project/..%2f..%2fetc/passwd',
    'file:///srv/project/..%2F..%2Fetc/passwd',
    'file:///C:/work/..%5c..%5cWindows/win.ini',
    'file://server/share/..%5Csecret.txt',
    'file:///tmp/100%.txt'
  ])('leaves %s undecoded', url => {
    expect(previewArtifactKey(url, '/work')).toBe(url)
  })
})

describe('sandbox preview targets', () => {
  it('accepts an absolute agent-host path and safe percent-encoded characters', () => {
    expect(sandboxPreviewPath('sandbox:/mnt/data/eci-preview.html')).toBe('/mnt/data/eci-preview.html')
    expect(sandboxPreviewPath('sandbox:/mnt/data/my%20preview.html')).toBe('/mnt/data/my preview.html')
    expect(hasSandboxPreviewScheme('sandbox:relative')).toBe(true)
  })

  it('detects a control-prefixed alias for rejection without accepting it as a safe path', () => {
    const target = '\u0000sandbox:/mnt/data/diagram.png'

    expect(hasSandboxPreviewScheme(target)).toBe(true)
    expect(sandboxPreviewPath(target)).toBeNull()
  })

  it.each(OBFUSCATED_SANDBOX_TARGETS)('detects %s broadly but rejects strict resolution', (_label, target) => {
    expect(hasSandboxPreviewScheme(target)).toBe(true)
    expect(hasNestedSandboxPreviewScheme(target)).toBe(true)
    expect(sandboxPreviewPath(target)).toBeNull()
  })

  it.each(INVALID_BACKTICK_SANDBOX_TARGETS)(
    'detects a backtick-obfuscated alias broadly but rejects strict resolution: %s',
    (_label, target) => {
      expect(hasSandboxPreviewScheme(target)).toBe(true)
      expect(hasNestedSandboxPreviewScheme(target)).toBe(true)
      expect(sandboxPreviewPath(target)).toBeNull()
    }
  )

  it('accepts exactly one clean paired-backtick wrapper for strict resolution', () => {
    const target = '\x60sandbox:/mnt/data/my notes.txt\x60'

    expect(hasSandboxPreviewScheme(target)).toBe(true)
    expect(sandboxPreviewPath(target)).toBe('/mnt/data/my notes.txt')
    expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(target)}`)).toBe(target)
  })

  it.each([
    ['leading newline', '\nsandbox:/mnt/data/notes.txt'],
    ['trailing newline', 'sandbox:/mnt/data/notes.txt\n'],
    ['leading tab', '\tsandbox:/mnt/data/notes.txt'],
    ['trailing carriage return', 'sandbox:/mnt/data/notes.txt\r'],
    ['leading delete', '\u007fsandbox:/mnt/data/notes.txt'],
    ['trailing null', 'sandbox:/mnt/data/notes.txt\u0000']
  ])('rejects %s before trimming a sandbox alias', (_label, target) => {
    expect(sandboxPreviewPath(target)).toBeNull()
  })

  it('keeps valid direct aliases and ordinary space padding accepted', () => {
    expect(sandboxPreviewPath('sandbox:/mnt/data/notes.txt')).toBe('/mnt/data/notes.txt')
    expect(sandboxPreviewPath('  sandbox:/mnt/data/notes.txt  ')).toBe('/mnt/data/notes.txt')
    expect(sandboxPreviewPath('sandbox:/mnt/data/my notes.txt')).toBe('/mnt/data/my notes.txt')
    expect(previewTargetFromMarkdownHref('#preview:%20%20sandbox%3A%2Fmnt%2Fdata%2Fmy%20notes.txt%20%20')).toBe(
      '  sandbox:/mnt/data/my notes.txt  '
    )
  })

  it.each([
    'sandbox:relative',
    'sandbox://host/share/x',
    'sandbox://user:pass@host/share/x',
    'sandbox:/\\host/share/x',
    'sandbox:%5c%5chost%5cshare',
    'sandbox:javascript:alert(1)',
    'sandbox:/mnt/data/../../etc/passwd',
    'sandbox:/mnt/data/%2e%2e/etc/passwd',
    'sandbox:/mnt/data/..%252fetc/passwd',
    'sandbox:/mnt/data/%2fetc/passwd',
    'sandbox:/mnt/data/%5cetc/passwd',
    'sandbox:/mnt/data/%252e%252e/etc/passwd',
    'sandbox:/mnt/data//etc/passwd',
    'sandbox:/mnt/data/',
    'sandbox:/mnt/data/%E0%A4%A'
  ])('refuses unsafe or ambiguous target %s', target => {
    expect(sandboxPreviewPath(target)).toBeNull()
  })

  it.each(JS_TRIM_UNICODE_WHITESPACE)(
    'rejects JS trim whitespace %s in every direct sandbox alias position',
    (_label, char) => {
      for (const target of [
        `${char}sandbox:/mnt/data/diagram.png`,
        `sandbox:/mnt/data/diagram.png${char}`,
        `sand${char}box:/mnt/data/diagram.png`,
        `sandbox${char}:/mnt/data/diagram.png`
      ]) {
        expect(hasSandboxPreviewScheme(target)).toBe(true)
        expect(strictSandboxPreviewAlias(target)).toBeNull()
        expect(sandboxPreviewPath(target)).toBeNull()
        expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(target)}`)).toBeNull()
      }
    }
  )

  it.each(JS_TRIM_UNICODE_WHITESPACE)(
    'rejects single, nested, and double UTF-8 percent encodings for %s',
    (_label, char) => {
      for (const target of [
        `${char}sandbox:/mnt/data/diagram.png`,
        `sandbox:/mnt/data/diagram.png${char}`,
        `sand${char}box:/mnt/data/diagram.png`,
        `sandbox${char}:/mnt/data/diagram.png`
      ]) {
        const once = encodeURIComponent(target)
        const twice = encodeURIComponent(once)

        for (const encoded of [once, twice]) {
          expect(hasNestedSandboxPreviewScheme(encoded)).toBe(true)
          expect(previewTargetFromMarkdownHref(`#preview:${encoded}`)).toBeNull()
        }

        expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(twice)}`)).toBeNull()
      }
    }
  )

  it.each(JS_TRIM_UNICODE_WHITESPACE)('rejects percent-encoded path whitespace for %s', (_label, char) => {
    for (const target of [
      `sandbox:/mnt/data/${encodeURIComponent(char)}diagram.png`,
      `sandbox:/mnt/data/diagram.png${encodeURIComponent(char)}`
    ]) {
      expect(strictSandboxPreviewAlias(target)).toBeNull()
      expect(sandboxPreviewPath(target)).toBeNull()
      expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(target)}`)).toBeNull()
    }
  })

  it('preserves ordinary-space, safe-percent, and exactly-one-wrapper controls', () => {
    for (const target of [
      'sandbox:/mnt/data/my notes.txt',
      '  sandbox:/mnt/data/my notes.txt  ',
      '\x60sandbox:/mnt/data/my notes.txt\x60',
      '  \x60 sandbox:/mnt/data/my notes.txt \x60  '
    ]) {
      expect(strictSandboxPreviewAlias(target)).toBe('sandbox:/mnt/data/my notes.txt')
      expect(sandboxPreviewPath(target)).toBe('/mnt/data/my notes.txt')
    }

    expect(strictSandboxPreviewAlias('sandbox:/mnt/data/my%20notes.txt')).toBe('sandbox:/mnt/data/my%20notes.txt')
    expect(sandboxPreviewPath('sandbox:/mnt/data/my%20notes.txt')).toBe('/mnt/data/my notes.txt')
  })

  it('preserves literal and malformed percent behavior during nested detection', () => {
    for (const target of ['/tmp/100%.txt', '/tmp/100%25.txt', '/tmp/bad%E0%A4%A.txt', '/tmp/sand box:notes.txt']) {
      expect(hasNestedSandboxPreviewScheme(target)).toBe(false)
      expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(target)}`)).toBe(target)
    }

    expect(hasNestedSandboxPreviewScheme('sandbox%253A%252FDIR%252Fbad%25Gname%252Fclip.mp3')).toBe(true)
  })

  it('does not reject an unrelated local path containing Unicode whitespace', () => {
    const target = '/tmp/\u00a0report final.txt'

    expect(previewTargetFromMarkdownHref(`#preview:${encodeURIComponent(target)}`)).toBe(target)
  })

  it('keeps the raw alias independent of the local working directory', () => {
    const target = 'sandbox:/mnt/data/eci-preview.html'

    expect(previewArtifactKey(target, '/unrelated/cwd')).toBe(target)
  })
})
