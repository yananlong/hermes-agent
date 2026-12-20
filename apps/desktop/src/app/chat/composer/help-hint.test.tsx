import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { I18nProvider } from '@/i18n'

import { HelpHint } from './help-hint'

describe('composer keyboard help', () => {
  it('describes newline, explicit send/steer, and Shift-queue shortcuts', () => {
    render(
      <I18nProvider configClient={null} initialLocale="en">
        <HelpHint />
      </I18nProvider>
    )

    const help = screen.getByRole('dialog').textContent ?? ''

    expect(help).toContain('newline')
    expect(help).toContain('send/steer')
    expect(help).toContain('queue')
    expect(help).toContain('Ctrl')
    expect(help).toContain('Shift')
  })
})
