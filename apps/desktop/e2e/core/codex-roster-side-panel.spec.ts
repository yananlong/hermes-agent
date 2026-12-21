import { fileURLToPath } from 'node:url'

import { type Browser, chromium, expect, test } from '@playwright/test'
import { createServer, type Plugin, type ViteDevServer } from 'vite'

const desktopRoot = fileURLToPath(new URL('../..', import.meta.url))
let server: ViteDevServer
let browser: Browser
let url: string

test.beforeAll(async () => {
  server = await createServer({
    cacheDir: `${desktopRoot}/node_modules/.cache/codex-roster-side-panel`,
    configFile: `${desktopRoot}/vite.config.ts`,
    root: desktopRoot,
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    plugins: [
      {
        name: 'codex-roster-fixture-no-compiler',
        enforce: 'post',
        configResolved(config) {
          // This fixture uses the real renderer; the React compiler's production pass is covered by the build.
          // Avoid compiling Vite's prebundled vendor graph for this small interaction test.
          const plugins = config.plugins as Plugin[]
          const index = plugins.findIndex(plugin => plugin.name === '@rolldown/plugin-babel')
          if (index >= 0) plugins.splice(index, 1)
        }
      },
      {
        name: 'codex-roster-side-panel-fixture',
        configureServer(vite) {
          vite.middlewares.use('/codex-roster-test', async (_request, response, next) => {
            try {
              response.setHeader('Content-Type', 'text/html')
              response.end(
                await vite.transformIndexHtml(
                  '/codex-roster-test',
                  `<!doctype html>
<html lang="en" data-hermes-desktop-host="browser"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0"><div id="root"></div>
<script type="module" src="/src/test/codex-roster-side-panel.fixture.tsx"></script></body></html>`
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
  url = `${server.resolvedUrls!.local[0]}codex-roster-test`
  browser = await chromium.launch({ executablePath: process.env.HERMES_E2E_CHROMIUM || undefined })
})

test.afterAll(async () => {
  await browser?.close()
  await server?.close()
})

test('a large Codex roster opens one updating chooser and one selected trace', async () => {
  for (const shell of ['portal', 'classic']) {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, reducedMotion: 'reduce' })
    try {
      await page.goto(`${url}?shell=${shell}`)
      await expect(page.getByRole('button', { name: '71 Subagents' })).toBeVisible()
      await page.getByRole('button', { name: 'Open side panel' }).click()
      const chooser = page.getByRole('region', { name: '71 Subagents' })
      await expect(chooser.getByRole('button', { name: 'Open subagent trace' })).toHaveCount(71)
      let panes = JSON.parse((await page.getByTestId('panes').textContent()) || '[]') as string[]
      expect(panes).toHaveLength(1)
      expect(panes[0]).toContain('codex-roster:')

      await page.getByRole('button', { name: 'Add fixture child' }).click()
      const updated = page.getByRole('region', { name: '72 Subagents' })
      await expect(updated.getByRole('button', { name: 'Open subagent trace' })).toHaveCount(72)
      await updated.getByRole('button', { name: 'Open subagent trace' }).last().click()
      await expect.poll(async () => JSON.parse((await page.getByTestId('panes').textContent()) || '[]').length).toBe(2)
      panes = JSON.parse((await page.getByTestId('panes').textContent()) || '[]') as string[]
      expect(panes.some(id => id.endsWith(':child-72'))).toBe(true)
    } finally {
      await page.close()
    }
  }
})
