import { PassThrough } from 'stream'

import { Box, renderSync } from '@hermes/ink'
import { stripAnsi } from '@hermes/shared/ansi'
import chalk from 'chalk'
import React from 'react'
import { describe, expect, it } from 'vitest'

import { Md } from '../components/markdown.js'
import { stringWidth } from '../lib/mathGrid.js'
import { DEFAULT_THEME } from '../theme.js'

const BEL = String.fromCharCode(7)
const ESC = String.fromCharCode(27)
const CSI_RE = new RegExp(`${ESC}\\\\[[0-?]*[ -/]*[@-~]`, 'g')
const OSC_RE = new RegExp(`${ESC}\\\\][\\s\\S]*?(?:${BEL}|${ESC}\\\\)`, 'g')

/**
 * Render one markdown message and keep the FIRST frame only. `renderSync`
 * writes the initial frame on mount and a second one on unmount; the second
 * concatenates its first row onto the previous frame's last row, which would
 * corrupt any row-width assertion.
 */
const render = (text: string, width = 80) => {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const stderr = new PassThrough()
  let output = ''

  Object.assign(stdout, { columns: width, isTTY: false, rows: 24 })
  Object.assign(stdin, { isTTY: false })
  Object.assign(stderr, { isTTY: false })
  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })

  const instance = renderSync(
    React.createElement(Box, { width }, React.createElement(Md, { cols: width - 2, t: DEFAULT_THEME, text })),
    {
      patchConsole: false,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream
    }
  )

  const ansi = output

  instance.unmount()
  instance.cleanup()

  const lines = ansi
    .replace(OSC_RE, '')
    .split('\n')
    .map(line => stripAnsi(line).replace(CSI_RE, '').trimEnd())

  return { ansi, lines }
}

const joined = (text: string, width = 80) => render(text, width).lines.join('\n')

describe('display math — inline versus display', () => {
  it('folds sqrt and hbar inline, inside one line of prose', () => {
    const out = joined('The value $\\sqrt{x}$ and $\\hbar \\omega$ are inline.')

    expect(out).toContain('√x')
    expect(out).toContain('ℏ ω')
    expect(out).not.toContain('√{')
    expect(out).not.toContain('\\hbar')
  })

  it('paints a display fraction as stacked rows instead of folding it', () => {
    // The grid is what distinguishes `$$...$$` from `$...$`: a fraction is
    // three terminal rows here, not `1/2`.
    const out = joined('$$\\frac{1}{2}$$')

    expect(out).toContain('─')
    expect(out).not.toContain('1/2')
  })

  it('paints a display radical with its vinculum', () => {
    const out = joined('$$\\sqrt{b^2-4ac}$$')

    expect(out).toContain('√')
    expect(out).toContain('─')
    expect(out).not.toContain('√{')
  })

  it('renders hbar in display math rather than leaking the command', () => {
    const out = joined('$$E = \\hbar \\omega$$')

    expect(out).toContain('ℏ')
    expect(out).not.toContain('\\hbar')
  })

  it('lays out a display matrix across aligned rows', () => {
    const out = joined('$$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$$')

    expect(out).toContain('a')
    expect(out).toContain('b')
    expect(out).toContain('c')
    expect(out).toContain('d')
    expect(out).toContain('⎛')
    expect(out).toContain('⎝')
  })

  it('paints a bracketed display fraction instead of dropping it', () => {
    // Regression: a literal `[` parsed as a bracket group made
    // `\left[\frac{1}{2}\right]` paint an empty display row.
    const out = joined('$$\\left[\\frac{1}{2}\\right]$$')

    expect(out).toContain('─')
    expect(out).toContain('1')
    expect(out).toContain('2')
  })
})

describe('display math — streaming partial input', () => {
  // A real streamed reply arrives token by token; this exercises the same
  // prefix states the markdown fence scanner sees.
  const message = 'Intro paragraph\n\n$$\n\\frac{a}{b} + \\sqrt{x}\n$$\n\nDone.'

  it('never throws for any streamed prefix', () => {
    for (let end = 1; end <= message.length; end += 3) {
      expect(() => joined(message.slice(0, end))).not.toThrow()
    }
  })

  it('keeps pending TeX readable while the display fence is open', () => {
    const out = joined('Intro paragraph\n\n$$\n\\frac{a}{b}').trimEnd()

    expect(out).toContain('\\frac')
    // No closing fence yet: the block is prose, not a committed grid.
    expect(out).not.toContain('─')
  })

  it('switches to the painted grid once the closing fence arrives', () => {
    const out = joined(message)

    expect(out).toContain('─')
    expect(out).toContain('√')
    expect(out).not.toContain('\\frac')
  })
})

describe('display math — narrow terminal widths', () => {
  it('keeps every painted row inside the terminal width', () => {
    const width = 20
    const { lines } = render('$$x = \\frac{abcdef}{ghijkl} + \\sqrt{123456789}$$', width)
    const painted = lines.filter(line => line.length > 0)

    expect(painted.length).toBeGreaterThan(0)

    for (const line of painted) {
      expect(stringWidth(line)).toBeLessThanOrEqual(width)
    }

    expect(painted.join('\n')).toContain('√')
    expect(painted.join('\n')).not.toContain('\\frac')
  })

  it('degrades without throwing at very narrow widths', () => {
    for (const width of [12, 16]) {
      expect(() => joined('$$\\frac{abcdef}{ghijkl}$$', width)).not.toThrow()
    }
  })
})

describe('display math — boxed highlight parity', () => {
  it('keeps the boxed highlight on every painted row', () => {
    const saved = chalk.level
    chalk.level = 3

    try {
      const { ansi, lines } = render('$$\\boxed{\\frac{1}{2}}$$')

      expect(lines.join('\n')).not.toContain('\\boxed')

      // One inverse SGR (`\x1b[7m`) per painted row: the numerator, the rule
      // and the denominator each retain the `\boxed` emphasis.
      const inverseRows = ansi.split('\n').filter(line => line.includes('\u001b[7m'))

      expect(inverseRows).toHaveLength(3)
    } finally {
      chalk.level = saved
    }
  })
})
