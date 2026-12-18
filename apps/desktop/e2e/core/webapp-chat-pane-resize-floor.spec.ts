import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { expect, type Page, test, type TestInfo } from '@playwright/test'

import { DISCOVERY_SPLASHES_SEEN, seedUiPreferences } from '../ui-preferences-seed'

import { composer, coreAppEnv, REPO_ROOT, webappLaunchLink, withWebapp } from './harness'

const LONG_TITLE = 'Hermes v1 integration follow up with a deliberately long title'
const PRIMARY_SESSION = 'e2e-pane-primary'
const SECONDARY_SESSION = 'e2e-pane-secondary'
// The chat pane's floor is CHAT_PANE_MIN_WIDTH (`min(16rem, 22vw)`, src/app/chat/pane-mirror.ts):
// 256px at the 16px root, and the 22vw side of it only falls under 16rem in a window below about
// 1164px. This spec runs at 1280px (the context below), so the floor here is the full 256px.
const CHAT_MIN_WIDTH = 256

function seedSessions(sandbox: Parameters<typeof coreAppEnv>[0]): void {
  const script = `
import json, os
from pathlib import Path
from gateway.owner_identity import host_owner_subject
from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import NewSession
from persistence.core.identity import SessionId
from persistence_assembly import open_persistence, profile_scope

home = Path(os.environ["HERMES_HOME"])
owner = host_owner_subject()
sessions = json.loads(os.environ["SEED_SESSIONS"])

with open_persistence(profile_scope(home=home)) as db:
    for item in sessions:
        sid = SessionId(item["id"])
        db.sessions.create(
            NewSession(
                session_id=sid,
                source="desktop",
                model="mock-model",
                user_id=owner,
                profile_name="default",
            )
        )
        db.sessions.set_title(sid, item["title"])
        db.messages.append_batch(
            sid,
            [
                NewMessage.from_live({"role": "user", "content": "hello"}),
                NewMessage.from_live({"role": "assistant", "content": "ready"}),
            ],
        )
`

  execFileSync(process.env.HERMES_E2E_PYTHON || 'python3', ['-c', script], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: {
      ...coreAppEnv(sandbox),
      SEED_SESSIONS: JSON.stringify([
        { id: PRIMARY_SESSION, title: LONG_TITLE },
        { id: SECONDARY_SESSION, title: 'Secondary integration review' }
      ])
    },
    timeout: 60_000
  })
}

function linkSourceInstall(sandbox: Parameters<typeof coreAppEnv>[0]): void {
  // E2E uses a fresh HOME for each gateway, while the source install's PM
  // environment is committed under the activated checkout's HOME. Link only
  // that install record into this disposable sandbox so `hermes webapp` can
  // start its gateway on the committed dependencies.
  const sourceHome = process.env.HERMES_HOME

  if (!sourceHome) {
    throw new Error('HERMES_HOME must point at the activated source install')
  }

  const installKey = createHash('sha256').update(path.resolve(REPO_ROOT)).digest('hex').slice(0, 16)
  const sourceInstall = path.join(sourceHome, 'installs', installKey)
  const sandboxInstalls = path.join(sandbox.hermesHome, 'installs')

  if (!fs.existsSync(sourceInstall)) {
    throw new Error(`Missing activated source install record: ${sourceInstall}`)
  }

  fs.mkdirSync(sandboxInstalls, { recursive: true })
  fs.symlinkSync(sourceInstall, path.join(sandboxInstalls, installKey), 'dir')
}

async function settleFrames(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>(resolve => {
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
      })
  )
}

async function paneGeometry(page: Page, paneId: string): Promise<{ minWidth: string; width: number }> {
  return page.evaluate(id => {
    const anchor = document.querySelector<HTMLElement>(`[data-session-anchor="${CSS.escape(id)}"]`)
    const group = anchor?.closest<HTMLElement>('[data-tree-group]')
    const track = group?.parentElement

    if (!anchor || !group || !track) {
      throw new Error(`Missing chat pane ${id}`)
    }

    return { minWidth: getComputedStyle(track).minWidth, width: track.getBoundingClientRect().width }
  }, paneId)
}

async function composerGeometry(
  page: Page,
  paneId: string
): Promise<{
  editorWidth: number
  editorRight: number
  paneRight: number
  rootClientWidth: number
  rootScrollWidth: number
}> {
  return page.evaluate(id => {
    const pane = document.querySelector<HTMLElement>(`[data-session-anchor="${CSS.escape(id)}"]`)
    const root = pane?.querySelector<HTMLElement>('[data-slot="composer-root"]')
    const editor = root?.querySelector<HTMLElement>('[contenteditable="true"]')

    if (!pane || !root || !editor) {
      throw new Error(`Missing composer in chat pane ${id}`)
    }

    return {
      editorWidth: editor.getBoundingClientRect().width,
      editorRight: editor.getBoundingClientRect().right,
      paneRight: pane.getBoundingClientRect().right,
      rootClientWidth: root.clientWidth,
      rootScrollWidth: root.scrollWidth
    }
  }, paneId)
}

async function dragPaneEdge(page: Page, paneId: string, edge: 'left' | 'right', direction: -1 | 1): Promise<void> {
  const point = await page.evaluate(
    ({ edge: side, id }) => {
      const anchor = document.querySelector<HTMLElement>(`[data-session-anchor="${CSS.escape(id)}"]`)
      const group = anchor?.closest<HTMLElement>('[data-tree-group]')

      if (!group) {
        throw new Error(`Missing chat pane ${id}`)
      }

      const target = group.getBoundingClientRect()[side]
      const sashes = [...document.querySelectorAll<HTMLElement>('[role="separator"][aria-orientation="vertical"]')]
      const sash = sashes
        .map(element => ({ element, rect: element.getBoundingClientRect() }))
        .sort((a, b) => Math.abs(a.rect.left - target) - Math.abs(b.rect.left - target))[0]

      if (!sash || Math.abs(sash.rect.left - target) > 12) {
        throw new Error(`No vertical pane sash at ${side} edge of ${id}; found ${sash?.rect.left}, wanted ${target}`)
      }

      return { x: sash.rect.left + sash.rect.width / 2, y: sash.rect.top + sash.rect.height / 2 }
    },
    { edge, id: paneId }
  )

  const destination = Math.max(1, Math.min(page.viewportSize()!.width - 1, point.x + direction * 600))
  await page.mouse.move(point.x, point.y)
  await page.mouse.down()
  await page.mouse.move(destination, point.y, { steps: 12 })
  await page.mouse.up()
  await settleFrames(page)
}

test('long titled chat panes resize below the old viewport and tile floors with the Overview panel open or closed', async ({}, testInfo: TestInfo) => {
  await withWebapp('chat-pane-resize-floor', async (sandbox, _provider, browser) => {
    seedSessions(sandbox)
    linkSourceInstall(sandbox)
    seedUiPreferences(sandbox.hermesHome, {
      ...DISCOVERY_SPLASHES_SEEN,
      'hermes.desktop.agentShell.v1': 'true',
      'hermes.desktop.guidance.v1': JSON.stringify({
        checkIn: 'dismissed',
        firstTimeSplash: 'seen',
        renameSplash: 'not_applicable',
        usageStatsOffer: 'cleared'
      })
    })

    const context = await browser.newContext({ viewport: { height: 860, width: 1280 } })

    try {
      const page = await context.newPage()
      await page.addInitScript(secondaryId => {
        localStorage.setItem(
          'hermes.desktop.sessionTiles.v2',
          JSON.stringify({ default: [{ anchor: 'workspace', dir: 'right', storedSessionId: secondaryId }] })
        )
      }, SECONDARY_SESSION)
      await page.goto(webappLaunchLink(sandbox))
      await expect(composer(page)).toBeVisible({ timeout: 120_000 })
      await expect(page.locator('.onboarding-v2')).toHaveCount(0, { timeout: 30_000 })

      const sidebar = page.locator('.portal-sidebar')
      await expect(sidebar).toBeVisible()
      await sidebar.getByText(LONG_TITLE, { exact: true }).click()
      await expect(page.locator(`[data-session-anchor="session-tile:${SECONDARY_SESSION}"]`)).toBeVisible({
        timeout: 60_000
      })
      const workspaceTab = page.locator('[role="tab"][data-tree-tab="workspace"]')
      await expect(workspaceTab).toContainText('Hermes v1 integration')
      await expect(workspaceTab).toHaveAttribute('aria-label', LONG_TITLE)

      const overview = page.getByRole('region', { name: 'Overview' })
      const panelToggle = page.locator('[data-slot="portal-side-panel-toggle"]').first()
      await expect(panelToggle).toBeVisible()
      await panelToggle.click()
      await expect(overview).toBeVisible()
      await settleFrames(page)

      const workspace = await paneGeometry(page, 'workspace')
      expect(workspace.minWidth).toBe(`${CHAT_MIN_WIDTH}px`)
      await dragPaneEdge(page, 'workspace', 'right', -1)
      await expect.poll(async () => (await paneGeometry(page, 'workspace')).width).toBeCloseTo(CHAT_MIN_WIDTH, 0)
      await expect(workspaceTab).toHaveAttribute('aria-label', LONG_TITLE)
      await expect(composer(page)).toBeEditable()
      await composer(page).focus()
      await expect(composer(page)).toBeFocused()
      const workspaceComposer = await composerGeometry(page, 'workspace')
      expect(workspaceComposer.editorWidth).toBeGreaterThan(0)
      expect(workspaceComposer.editorRight).toBeLessThanOrEqual(workspaceComposer.paneRight + 1)
      expect(workspaceComposer.rootScrollWidth).toBeLessThanOrEqual(workspaceComposer.rootClientWidth + 1)
      await testInfo.attach('workspace-pane-metrics.json', {
        body: Buffer.from(
          JSON.stringify({ composer: workspaceComposer, pane: await paneGeometry(page, 'workspace') }, null, 2)
        ),
        contentType: 'application/json'
      })
      await testInfo.attach('workspace-pane-at-min-width.png', {
        body: await page.screenshot(),
        contentType: 'image/png'
      })

      await panelToggle.click()
      await expect(overview).toBeHidden()
      await settleFrames(page)

      const tileId = `session-tile:${SECONDARY_SESSION}`
      const tile = await paneGeometry(page, tileId)
      expect(tile.minWidth).toBe(`${CHAT_MIN_WIDTH}px`)
      await dragPaneEdge(page, tileId, 'left', 1)
      await expect.poll(async () => (await paneGeometry(page, tileId)).width).toBeCloseTo(CHAT_MIN_WIDTH, 0)

      const tileComposer = page.locator(
        `[data-session-anchor="${tileId}"] [data-slot="composer-root"] [contenteditable="true"]`
      )
      await expect(tileComposer).toBeVisible()
      await expect(tileComposer).toBeEditable()
      const secondaryComposer = await composerGeometry(page, tileId)
      expect(secondaryComposer.editorWidth).toBeGreaterThan(0)
      expect(secondaryComposer.editorRight).toBeLessThanOrEqual(secondaryComposer.paneRight + 1)
      expect(secondaryComposer.rootScrollWidth).toBeLessThanOrEqual(secondaryComposer.rootClientWidth + 1)
      await testInfo.attach('tile-pane-metrics.json', {
        body: Buffer.from(
          JSON.stringify({ composer: secondaryComposer, pane: await paneGeometry(page, tileId) }, null, 2)
        ),
        contentType: 'application/json'
      })
      await testInfo.attach('tile-pane-at-min-width.png', { body: await page.screenshot(), contentType: 'image/png' })
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    } finally {
      await context.close()
    }
  })
})
