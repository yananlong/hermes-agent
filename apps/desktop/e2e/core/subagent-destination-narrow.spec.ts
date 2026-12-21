import { fileURLToPath } from 'node:url'

import { type Browser, chromium, expect, type Page, test } from '@playwright/test'
import { createServer, type ViteDevServer } from 'vite'

const desktopRoot = fileURLToPath(new URL('../..', import.meta.url))
let server: ViteDevServer
let browser: Browser
let url: string

test.beforeAll(async () => {
  server = await createServer({
    cacheDir: `${desktopRoot}/node_modules/.cache/subagent-destination-narrow`,
    configFile: `${desktopRoot}/vite.config.ts`,
    root: desktopRoot,
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    plugins: [
      {
        name: 'subagent-destination-narrow-fixture',
        configureServer(vite) {
          vite.middlewares.use('/subagent-destination-narrow-test', async (_request, response, next) => {
            try {
              response.setHeader('Content-Type', 'text/html')
              response.end(
                await vite.transformIndexHtml(
                  '/subagent-destination-narrow-test',
                  `<!doctype html>
<html lang="en" data-hermes-desktop-host="browser"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0"><div id="root"></div>
<script type="module" src="/src/test/subagent-destination-narrow.fixture.tsx"></script></body></html>`
                )
              )
            } catch (error) {
              next(error)
            }
          })
        }
      }
    ]
  })
  await server.listen()
  url = `${server.resolvedUrls!.local[0]}subagent-destination-narrow-test`
  browser = await chromium.launch({ executablePath: process.env.HERMES_E2E_CHROMIUM || undefined })
})

test.afterAll(async () => {
  await browser?.close()
  await server?.close()
})

async function containment(page: Page) {
  return page.getByTestId('tray-scroll').evaluate(tray => {
    const bounds = tray.getBoundingClientRect()
    const header = tray.querySelector('.status-section-header')!
    const buttons = [...header.querySelectorAll('button')].map(button => {
      const rect = button.getBoundingClientRect()
      const hit = document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)

      return {
        label: button.getAttribute('aria-label') || button.textContent?.trim(),
        left: rect.left - bounds.left,
        right: rect.right - bounds.left,
        width: rect.width,
        top: rect.top,
        bottom: rect.bottom,
        textFits: button.scrollWidth <= button.clientWidth + 1,
        hit: Boolean(hit && (button === hit || button.contains(hit)))
      }
    })

    return {
      width: bounds.width,
      clientWidth: tray.clientWidth,
      scrollWidth: tray.scrollWidth,
      scrollLeft: tray.scrollLeft,
      headerRight: header.getBoundingClientRect().right - bounds.left,
      buttons
    }
  })
}

test('subagent destination controls stay reachable in narrow chat panes', async () => {
  for (const shell of ['portal', 'classic']) {
    for (const kind of ['native', 'codex']) {
      const page = await browser.newPage({ viewport: { height: 900, width: 1000 }, reducedMotion: 'reduce' })

      try {
        await page.goto(`${url}?shell=${shell}&kind=${kind}`)
        await expect(page.getByRole('button', { name: 'Open side panel' })).toBeVisible()

        for (const width of [198, 220, 280, 600]) {
          await page.getByTestId('tray').evaluate((tray, value) => {
            tray.style.width = `${value}px`
          }, width)

          for (const destination of ['Card', 'Side panel', 'Both']) {
            const context = `${shell} ${kind} ${width}px ${destination}`
            const picker = page.getByRole('button', { name: destination, exact: true })
            await picker.click()
            await expect(picker, context).toHaveAttribute('aria-pressed', 'true')

            const geometry = await containment(page)
            expect(geometry.scrollWidth, context).toBeLessThanOrEqual(geometry.clientWidth + 1)
            expect(geometry.scrollLeft, context).toBe(0)
            for (const button of geometry.buttons) {
              expect(button.left, `${context} ${button.label} left`).toBeGreaterThanOrEqual(-1)
              expect(button.right, `${context} ${button.label} right`).toBeLessThanOrEqual(geometry.width + 1)
              expect(button.width, `${context} ${button.label} has width`).toBeGreaterThan(0)
              expect(button.textFits, `${context} ${button.label} text fits`).toBe(true)
              expect(button.hit, `${context} ${button.label} is reachable`).toBe(true)
            }

            if (width === 600) {
              const trigger = geometry.buttons.find(button => button.label?.includes('Subagent'))!
              const opener = geometry.buttons.find(button => button.label === 'Open side panel')!
              const card = geometry.buttons.find(button => button.label === 'Card')!
              const centre = (button: typeof trigger) => (button.top + button.bottom) / 2
              expect(Math.abs(centre(trigger) - centre(opener)), context).toBeLessThanOrEqual(1)
              expect(Math.abs(centre(card) - centre(opener)), context).toBeLessThanOrEqual(1)
              expect(geometry.headerRight - opener.right, context).toBeLessThanOrEqual(8)
            }

            await page.getByRole('button', { name: 'Open side panel' }).click()
            await expect(page.getByTestId('pane-state'), context).toHaveText('open', { timeout: 10_000 })
            await page.getByRole('button', { name: 'Close fixture pane' }).click()
            await expect(page.getByTestId('pane-state'), context).toHaveText('closed', { timeout: 10_000 })
          }
        }
      } finally {
        await page.close()
      }
    }
  }
})

test('translated destination labels fit the narrow tray', async () => {
  for (const locale of ['de', 'fr', 'ru', 'ar', 'ja']) {
    const page = await browser.newPage({ viewport: { height: 900, width: 1000 }, reducedMotion: 'reduce' })

    try {
      await page.goto(`${url}?shell=portal&kind=native&locale=${locale}`)
      const options = page.locator('[data-slot="subagent-destination"] [data-slot="segmented-control"] > button')
      const opener = page.locator('[data-slot="subagent-destination"] > button')
      await expect(options).toHaveCount(3)

      for (let index = 0; index < 3; index += 1) {
        const option = options.nth(index)
        await option.click()
        await expect(option).toHaveAttribute('aria-pressed', 'true')

        const geometry = await containment(page)
        expect(geometry.scrollWidth, locale).toBeLessThanOrEqual(geometry.clientWidth + 1)
        expect(geometry.scrollLeft, locale).toBe(0)
        for (const button of geometry.buttons) {
          expect(button.left, `${locale} ${button.label} left`).toBeGreaterThanOrEqual(-1)
          expect(button.right, `${locale} ${button.label} right`).toBeLessThanOrEqual(geometry.width + 1)
          expect(button.textFits, `${locale} ${button.label} text fits`).toBe(true)
          expect(button.hit, `${locale} ${button.label} is reachable`).toBe(true)
        }

        await opener.click()
        await expect(page.getByTestId('pane-state'), locale).toHaveText('open', { timeout: 10_000 })
        await page.getByRole('button', { name: 'Close fixture pane' }).click()
        await expect(page.getByTestId('pane-state'), locale).toHaveText('closed', { timeout: 10_000 })
      }
    } finally {
      await page.close()
    }
  }
})
