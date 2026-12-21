import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { registry } from '@/contrib/registry'
import { I18nProvider } from '@/i18n'
import { stubMenuDomApis, stubResizeObserver } from '@/test/jsdom'

import { findGroup, group, split } from '../model'
import { $dropHint, $hiddenTreePanes, $layoutTree, $treeDragging } from '../store'
import { $tabSelection } from '../tab-selection'

import { startPaneDrag } from './drag-session'

import { LayoutTreeRoot } from '.'

/**
 * The drop-target contract, end to end through a real pointer drag:
 *
 *  - a zone holding ONLY the dragged block is not a target: the resolver never
 *    names it and its sheet never paints, so dragging the lone pane of a side
 *    panel can't hollow out the neighbouring zone's sheet;
 *  - a zone the pointer is INSIDE outranks one it is merely NEAR: the 20px
 *    FancyZones seam capture must not let the side panel hijack a drop made
 *    inside the chat at its right edge (the reported "right side is missing");
 *  - the whole tab block moves together: a selection spanning every pane of the
 *    source zone drains it exactly like a lone pane.
 *
 * jsdom has no layout, so every geometry read is served from `rects`.
 */

interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

const CHAT: Box = { bottom: 600, left: 0, right: 800, top: 0 }
const TOOLS: Box = { bottom: 600, left: 800, right: 1100, top: 0 }
/** The tab strip band of the tool zone (the drag starts inside it). */
const TOOLS_STRIP: Box = { bottom: 36, left: 800, right: 1100, top: 0 }

// Positive values model horizontal scrolling that moves tab content right.
let toolsScrollOffset = 0
let manualAnimationFrames = false
let nextAnimationFrameId = 0
let animationFrames = new Map<number, FrameRequestCallback>()

function domRect(box: Box): DOMRect {
  return {
    bottom: box.bottom,
    height: box.bottom - box.top,
    left: box.left,
    right: box.right,
    toJSON: () => ({}),
    top: box.top,
    width: box.right - box.left,
    x: box.left,
    y: box.top
  } as DOMRect
}

/** Tab geometry: 80px wide, 28px tall, laid out left to right from the zone's own left edge. */
function tabBox(zone: Box, index: number): Box {
  const left = zone.left + 8 + index * 84

  return { bottom: zone.top + 36, left, right: left + 80, top: zone.top + 8 }
}

let disposers: (() => void)[] = []

function mountTree(sidePanes: string[]) {
  const tree = split(
    'row',
    [
      group(['chat'], { active: 'chat', id: 'chat' }),
      group(sidePanes, { active: sidePanes[0], id: 'tools', tabStrip: 'always' })
    ],
    [1, 300],
    'root'
  )

  $layoutTree.set(tree)

  return render(
    <MemoryRouter>
      <I18nProvider configClient={null} initialLocale="en">
        <LayoutTreeRoot />
      </I18nProvider>
    </MemoryRouter>
  )
}

const tab = (zone: string, paneId: string) =>
  globalThis.document.querySelector<HTMLElement>(`[data-tree-group="${zone}"] [data-tree-tab="${paneId}"]`)

const sheet = (zone: string) => globalThis.document.querySelector(`[data-tree-group="${zone}"] > .z-40`)

/** Viewport centre of the absolutely positioned caret, including its -50% X transform. */
function caretCentre(zone: string) {
  const strip = globalThis.document.querySelector<HTMLElement>(`[data-zone-tabstrip="${zone}"]`)!
  const caret = strip.querySelector<HTMLElement>('span[aria-hidden].absolute.z-50.w-px')

  expect(caret, 'insertion caret').toBeTruthy()

  const stripRect = strip.getBoundingClientRect()
  const left = Number.parseFloat(caret!.style.left)
  const top = Number.parseFloat(caret!.style.top)
  const height = Number.parseFloat(caret!.style.height)
  const zoom = strip.currentCSSZoom ?? 1

  return { x: stripRect.left + left * zoom, y: stripRect.top + (top + height / 2) * zoom }
}

/** Press the pane's tab, cross the drag threshold inside the strip, then land on `to`. */
async function dragTab(paneId: string, to: { x: number; y: number }) {
  const start = tab('tools', paneId)

  expect(start, `tab ${paneId}`).toBeTruthy()

  const box = tabBox(TOOLS, ['files', 'notes', 'browser'].indexOf(paneId))
  fireEvent.pointerDown(start!, { button: 0, clientX: box.left + 40, clientY: box.top + 14, pointerId: 1, pointerType: 'mouse' })
  await flush()
  fireEvent.pointerMove(window, { clientX: box.left + 40, clientY: 52, pointerId: 1, pointerType: 'mouse' })
  await flush()
  fireEvent.pointerMove(window, { clientX: to.x, clientY: to.y, pointerId: 1, pointerType: 'mouse' })
  await flush()
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
  })
}

beforeAll(() => {
  stubResizeObserver()
  stubMenuDomApis()
  vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (value: string) => value })
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    if (manualAnimationFrames) {
      const id = ++nextAnimationFrameId

      animationFrames.set(id, cb)

      return id
    }

    queueMicrotask(() => cb(0))

    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    if (manualAnimationFrames) {
      animationFrames.delete(id)
    }
  })
  Element.prototype.hasPointerCapture ??= () => false
  Element.prototype.setPointerCapture ??= () => undefined
  Element.prototype.releasePointerCapture ??= () => undefined
})

beforeEach(() => {
  toolsScrollOffset = 0
  manualAnimationFrames = false
  nextAnimationFrameId = 0
  animationFrames.clear()
  $dropHint.set(null)
  $treeDragging.set(null)
  $tabSelection.set(null)
  $hiddenTreePanes.set(new Set())
  window.localStorage.clear()
  disposers = ['chat', 'files', 'notes', 'browser'].map(id =>
    registry.register({ area: 'panes', data: { placement: id === 'chat' ? 'main' : 'right' }, id, render: () => null, title: id })
  )
  // jsdom has no layout: hand every geometry read its authored box.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.treeGroup === 'chat') {
      return domRect(CHAT)
    }

    if (this.dataset.treeGroup === 'tools') {
      return domRect(TOOLS)
    }

    if (this.dataset.zoneTabstrip === 'tools') {
      return domRect(TOOLS_STRIP)
    }

    const paneId = this.dataset.treeTab

    if (paneId) {
      const box = tabBox(TOOLS, ['files', 'notes', 'browser'].indexOf(paneId))

      return domRect({ ...box, left: box.left + toolsScrollOffset, right: box.right + toolsScrollOffset })
    }

    return domRect({ bottom: 0, left: 0, right: 0, top: 0 })
  })
})

afterEach(() => {
  fireEvent.pointerCancel(window, { pointerId: 1 })
  manualAnimationFrames = false
  animationFrames.clear()
  cleanup()
  disposers.splice(0).forEach(dispose => dispose())
  $layoutTree.set(null)
  $dropHint.set(null)
  $treeDragging.set(null)
  $tabSelection.set(null)
  vi.restoreAllMocks()
})

describe('zone drop targets', () => {
  it('targets the neighbouring zone over the seam when the source zone holds only the dragged pane', async () => {
    mountTree(['files'])

    await dragTab('files', { x: CHAT.right - 4, y: 300 })

    // The pointer is INSIDE the chat: its right edge is the drop, not the tool
    // panel's left edge the 20px seam capture used to win with.
    expect($dropHint.get()).toMatchObject({ groupId: 'chat', groupIds: ['chat'], pos: 'right' })
    expect($treeDragging.get()).toBe('files')
    // The drained source paints no sheet at all.
    expect(sheet('tools')).toBeNull()
    expect(sheet('chat')).toBeTruthy()
  })

  it('refuses its own body — a lone pane has nowhere to land there', async () => {
    mountTree(['files'])

    await dragTab('files', { x: 950, y: 300 })

    expect($dropHint.get()).toBeNull()
    expect(sheet('tools')).toBeNull()
    // The chat still advertises itself as an idle zone.
    expect(sheet('chat')).toBeTruthy()
  })

  it('keeps the tool panel as a target while a pane of it stays behind', async () => {
    mountTree(['files', 'notes'])

    await dragTab('files', { x: 950, y: 300 })

    expect($dropHint.get()).toMatchObject({ groupId: 'tools' })
    expect(sheet('tools')).toBeTruthy()

    fireEvent.pointerCancel(window, { pointerId: 1 })
    await dragTab('files', { x: CHAT.right - 4, y: 300 })

    expect($dropHint.get()).toMatchObject({ groupId: 'chat', pos: 'right' })
  })

  it('drains the source zone when a selection spanning all of it moves together', async () => {
    mountTree(['files', 'notes'])
    $tabSelection.set({ anchor: 'files', groupId: 'tools', ids: new Set(['files', 'notes']) })

    await dragTab('files', { x: 950, y: 300 })

    expect($dropHint.get()).toBeNull()
    expect(sheet('tools')).toBeNull()
  })
})

describe('tab-strip insertion caret geometry', () => {
  it('keeps an append caret on the last tab when the dragged tab is not last', async () => {
    mountTree(['files', 'notes', 'browser'])

    await dragTab('files', { x: 1080, y: 20 })

    expect($dropHint.get()).toMatchObject({ groupId: 'tools', stack: { before: null } })
    const targetRect = tab('tools', 'browser')!.getBoundingClientRect()
    const expected = { x: targetRect.right, y: targetRect.top + targetRect.height / 2 }
    const actual = caretCentre('tools')

    expect(
      actual,
      `caret centre actual (${actual.x}px, ${actual.y}px), expected (${expected.x}px, ${expected.y}px)`
    ).toEqual(expected)
  })

  it('keeps a before caret on the insertion edge chosen by the slot resolver', async () => {
    mountTree(['files', 'notes', 'browser'])

    await dragTab('files', { x: 1000, y: 20 })

    expect($dropHint.get()).toMatchObject({ groupId: 'tools', stack: { before: 'browser' } })
    const targetRect = tab('tools', 'browser')!.getBoundingClientRect()
    const expected = { x: targetRect.left, y: targetRect.top + targetRect.height / 2 }
    const actual = caretCentre('tools')

    expect(
      actual,
      `caret centre actual (${actual.x}px, ${actual.y}px), expected (${expected.x}px, ${expected.y}px)`
    ).toEqual(expected)
  })

  it.each([0.64, 1.25])('aligns the insertion caret with the tab at %sx UI scale', async zoom => {
    mountTree(['files', 'notes', 'browser'])
    const strip = globalThis.document.querySelector<HTMLElement>('[data-zone-tabstrip="tools"]')!
    Object.defineProperty(strip, 'currentCSSZoom', { value: zoom })

    await dragTab('files', { x: 1000, y: 20 })

    expect($dropHint.get()).toMatchObject({ groupId: 'tools', stack: { before: 'browser' } })
    const target = tab('tools', 'browser')!.getBoundingClientRect()
    const caret = caretCentre('tools')
    expect(caret.x).toBeCloseTo(target.left)
    expect(caret.y).toBeCloseTo(target.top + target.height / 2)
    const caretElement = strip.querySelector<HTMLElement>('span[aria-hidden].absolute.z-50.w-px')!
    expect(Number.parseFloat(caretElement.style.height) * zoom).toBeCloseTo(target.height * 0.6)

    fireEvent.pointerUp(window, { clientX: 1000, clientY: 20, pointerId: 1, pointerType: 'mouse' })
    await flush()

    expect(findGroup($layoutTree.get()!, 'tools')?.panes).toEqual(['notes', 'files', 'browser'])
  })

  it('places an append caret after the last stationary tab when dragging the current last tab', async () => {
    mountTree(['files', 'notes', 'browser'])

    await dragTab('browser', { x: 1080, y: 20 })

    expect($dropHint.get()).toMatchObject({ groupId: 'tools', stack: { before: null } })
    const targetRect = tab('tools', 'notes')!.getBoundingClientRect()
    const expected = { x: targetRect.right, y: targetRect.top + targetRect.height / 2 }
    const actual = caretCentre('tools')

    expect(
      actual,
      `caret centre actual (${actual.x}px, ${actual.y}px), expected (${expected.x}px, ${expected.y}px)`
    ).toEqual(expected)
  })

  it('places an append caret after the last stationary tab when dragging a trailing multi-tab block', async () => {
    mountTree(['files', 'notes', 'browser'])
    act(() => {
      $tabSelection.set({ anchor: 'notes', groupId: 'tools', ids: new Set(['notes', 'browser']) })
    })

    await dragTab('browser', { x: 1080, y: 20 })

    expect($dropHint.get()).toMatchObject({ groupId: 'tools', stack: { before: null } })
    const targetRect = tab('tools', 'files')!.getBoundingClientRect()
    const expected = { x: targetRect.right, y: targetRect.top + targetRect.height / 2 }
    const actual = caretCentre('tools')

    expect(
      actual,
      `caret centre actual (${actual.x}px, ${actual.y}px), expected (${expected.x}px, ${expected.y}px)`
    ).toEqual(expected)
  })

  it('re-resolves a before caret from live tab geometry after horizontal strip scroll', async () => {
    mountTree(['files', 'notes', 'browser'])
    await dragTab('browser', { x: 1080, y: 20 })
    expect($dropHint.get()).toMatchObject({ stack: { before: null } })

    toolsScrollOffset = 200
    fireEvent.pointerMove(window, { clientX: 1080, clientY: 20, pointerId: 1, pointerType: 'mouse' })
    await flush()

    expect($dropHint.get()).toMatchObject({ stack: { before: 'notes' } })
    const targetRect = tab('tools', 'notes')!.getBoundingClientRect()
    const expected = { x: targetRect.left, y: targetRect.top + targetRect.height / 2 }
    const actual = caretCentre('tools')

    expect(
      actual,
      `caret centre actual (${actual.x}px, ${actual.y}px), expected (${expected.x}px, ${expected.y}px)`
    ).toEqual(expected)
  })

  it.each([0.64, 1, 1.25])('paints and commits a scroll-only slot change at %sx scale', async zoom => {
    mountTree(['files', 'notes', 'browser'])
    const strip = globalThis.document.querySelector<HTMLElement>('[data-zone-tabstrip="tools"]')!
    Object.defineProperty(strip, 'currentCSSZoom', { value: zoom })
    await dragTab('browser', { x: 1080, y: 20 })
    expect($dropHint.get()).toMatchObject({ stack: { before: null } })

    toolsScrollOffset = 200
    fireEvent.scroll(strip.querySelector('[role="tablist"]')!)
    await flush()

    expect($dropHint.get()).toMatchObject({ stack: { before: 'notes' } })
    const targetRect = tab('tools', 'notes')!.getBoundingClientRect()
    const expected = { x: targetRect.left, y: targetRect.top + targetRect.height / 2 }
    const actual = caretCentre('tools')

    expect(
      actual,
      `caret centre actual (${actual.x}px, ${actual.y}px), expected (${expected.x}px, ${expected.y}px)`
    ).toEqual(expected)

    fireEvent.pointerUp(window, { clientX: 1080, clientY: 20, pointerId: 1, pointerType: 'mouse' })
    await flush()

    expect(findGroup($layoutTree.get()!, 'tools')?.panes).toEqual(['files', 'browser', 'notes'])
  })
})

/** A generic pane dragged into another zone's strip, with authored scroll geometry. */
function mountZoneStripProbe() {
  globalThis.document.body.innerHTML = `
    <div data-tree-group="source"><div data-tree-tab="files"></div></div>
    <div data-tree-group="target">
      <div data-zone-tabstrip="target">
        <div data-tree-tab="notes"></div>
        <div data-tree-tab="browser"></div>
      </div>
    </div>
  `

  const ownRect = (element: Element, box: Box) => {
    element.getBoundingClientRect = () => domRect(box)
  }
  const sourceZone = globalThis.document.querySelector('[data-tree-group="source"]')!
  const targetZone = globalThis.document.querySelector('[data-tree-group="target"]')!
  const strip = globalThis.document.querySelector('[data-zone-tabstrip="target"]')!
  ownRect(sourceZone, { left: 0, top: 0, right: 700, bottom: 800 })
  ownRect(targetZone, { left: 700, top: 0, right: 1200, bottom: 800 })
  ownRect(strip, { left: 800, top: 0, right: 1100, bottom: 36 })

  const source = globalThis.document.querySelector<HTMLElement>('[data-tree-tab="files"]')!
  ownRect(source, { left: 100, top: 8, right: 180, bottom: 36 })
  const boxes = {
    notes: { left: 808, top: 8, right: 888, bottom: 36 },
    browser: { left: 892, top: 8, right: 972, bottom: 36 }
  }
  for (const [id, box] of Object.entries(boxes)) {
    ownRect(globalThis.document.querySelector(`[data-tree-tab="${id}"]`)!, box)
  }

  $layoutTree.set(split('row', [group(['files'], { id: 'source' }), group(['notes', 'browser'], { id: 'target' })], [1, 1], 'root'))

  return {
    source,
    strip,
    shiftTargetRight(distance: number) {
      for (const [id, box] of Object.entries(boxes)) {
        ownRect(globalThis.document.querySelector(`[data-tree-tab="${id}"]`)!, {
          ...box,
          left: box.left + distance,
          right: box.right + distance
        })
      }
    }
  }
}

function mountDirectReorderProbe() {
  globalThis.document.body.innerHTML = `
    <div data-tree-group="source">
      <div data-zone-tabstrip="source">
        <div data-tree-tab="files"></div>
        <div data-tree-tab="notes"></div>
        <div data-tree-tab="browser"></div>
      </div>
    </div>
  `

  const ownRect = (element: Element, box: Box) => {
    element.getBoundingClientRect = () => domRect(box)
  }
  const strip = globalThis.document.querySelector<HTMLElement>('[data-zone-tabstrip="source"]')!
  ownRect(strip, { left: 800, top: 0, right: 1100, bottom: 36 })

  const boxes = {
    files: { left: 808, top: 8, right: 888, bottom: 36 },
    notes: { left: 892, top: 8, right: 972, bottom: 36 },
    browser: { left: 976, top: 8, right: 1056, bottom: 36 }
  }
  for (const [id, box] of Object.entries(boxes)) {
    ownRect(globalThis.document.querySelector(`[data-tree-tab="${id}"]`)!, box)
  }

  $layoutTree.set(group(['files', 'notes', 'browser'], { id: 'source' }))

  return {
    source: globalThis.document.querySelector<HTMLElement>('[data-tree-tab="browser"]')!,
    strip,
    shiftTabsRight(distance: number) {
      for (const [id, box] of Object.entries(boxes)) {
        ownRect(globalThis.document.querySelector(`[data-tree-tab="${id}"]`)!, {
          ...box,
          left: box.left + distance,
          right: box.right + distance
        })
      }
    }
  }
}

describe('scroll then release publishes and commits live geometry', () => {
  it('commits a direct generic reorder at the slot resolved after scroll', async () => {
    const { source, strip, shiftTabsRight } = mountDirectReorderProbe()

    startPaneDrag(
      'browser',
      {
        button: 0,
        clientX: 1016,
        clientY: 20,
        currentTarget: source,
        pointerId: 1,
        preventDefault: () => {},
        stopPropagation: () => {}
      } as unknown as Parameters<typeof startPaneDrag>[1],
      undefined,
      { groupId: 'source', strip }
    )

    fireEvent.pointerMove(window, { clientX: 1080, clientY: 20, pointerId: 1, pointerType: 'mouse' })
    await flush()
    expect($dropHint.get()).toMatchObject({ stack: { before: null } })

    shiftTabsRight(200)
    strip.dispatchEvent(new Event('scroll'))
    await flush()
    expect($dropHint.get()).toMatchObject({ stack: { before: 'notes' } })

    fireEvent.pointerUp(window, { clientX: 1080, clientY: 20, pointerId: 1, pointerType: 'mouse' })
    expect(findGroup($layoutTree.get()!, 'source')?.panes).toEqual(['files', 'browser', 'notes'])
  })

  it('commits a direct zone-strip drop at the slot resolved after scroll', async () => {
    const { source, strip, shiftTargetRight } = mountZoneStripProbe()

    startPaneDrag('files', {
      button: 0,
      clientX: 140,
      clientY: 20,
      currentTarget: source,
      pointerId: 1,
      preventDefault: () => {},
      stopPropagation: () => {}
    } as unknown as Parameters<typeof startPaneDrag>[1])

    fireEvent.pointerMove(window, { clientX: 1080, clientY: 20, pointerId: 1, pointerType: 'mouse' })
    await flush()
    expect($dropHint.get()).toMatchObject({ stack: { before: null } })

    shiftTargetRight(200)
    strip.dispatchEvent(new Event('scroll'))
    await flush()
    expect($dropHint.get()).toMatchObject({ stack: { before: 'browser' } })

    fireEvent.pointerUp(window, { clientX: 1080, clientY: 20, pointerId: 1, pointerType: 'mouse' })
    expect(findGroup($layoutTree.get()!, 'target')?.panes).toEqual(['notes', 'files', 'browser'])
  })

  it('commits a highlighted zone-strip drop at the slot resolved after scroll', async () => {
    const { source, strip, shiftTargetRight } = mountZoneStripProbe()

    startPaneDrag('files', {
      button: 0,
      clientX: 140,
      clientY: 20,
      currentTarget: source,
      pointerId: 1,
      preventDefault: () => {},
      stopPropagation: () => {}
    } as unknown as Parameters<typeof startPaneDrag>[1])

    fireEvent.pointerMove(window, {
      clientX: 1080,
      clientY: 20,
      pointerId: 1,
      pointerType: 'mouse',
      shiftKey: true
    })
    await flush()
    expect($dropHint.get()).toMatchObject({ stack: { before: null } })

    shiftTargetRight(200)
    strip.dispatchEvent(new Event('scroll'))
    await flush()
    expect($dropHint.get()).toMatchObject({ stack: { before: 'browser' } })

    fireEvent.pointerUp(window, {
      clientX: 1080,
      clientY: 20,
      pointerId: 1,
      pointerType: 'mouse',
      shiftKey: true
    })
    expect(findGroup($layoutTree.get()!, 'target')?.panes).toEqual(['notes', 'files', 'browser'])
  })
})

describe('generic pane strip geometry after horizontal scroll', () => {
  it('re-resolves a zone strip slot from live tab rectangles', async () => {
    const { source, shiftTargetRight } = mountZoneStripProbe()
    const move = async (x: number) => {
      fireEvent.pointerMove(window, { clientX: x, clientY: 20, pointerId: 1, pointerType: 'mouse' })
      await flush()
    }

    startPaneDrag('files', {
      button: 0,
      clientX: 140,
      clientY: 20,
      currentTarget: source,
      pointerId: 1,
      preventDefault: () => {},
      stopPropagation: () => {}
    } as unknown as Parameters<typeof startPaneDrag>[1])

    try {
      await move(1080)
      expect($dropHint.get()).toMatchObject({ stack: { before: null } })

      shiftTargetRight(200)
      await move(1080)

      expect($dropHint.get()).toMatchObject({ stack: { before: 'browser' } })
    } finally {
      fireEvent.pointerCancel(window, { pointerId: 1 })
    }
  })

  it('re-resolves a highlighted zone strip slot from live tab rectangles', async () => {
    const { source, shiftTargetRight } = mountZoneStripProbe()
    const move = async (x: number) => {
      fireEvent.pointerMove(window, { clientX: x, clientY: 20, pointerId: 1, pointerType: 'mouse', shiftKey: true })
      await flush()
    }

    startPaneDrag('files', {
      button: 0,
      clientX: 140,
      clientY: 20,
      currentTarget: source,
      pointerId: 1,
      preventDefault: () => {},
      stopPropagation: () => {}
    } as unknown as Parameters<typeof startPaneDrag>[1])

    try {
      await move(1080)
      expect($dropHint.get()).toMatchObject({ stack: { before: null } })

      shiftTargetRight(200)
      await move(1080)

      expect($dropHint.get()).toMatchObject({ stack: { before: 'browser' } })
    } finally {
      fireEvent.pointerCancel(window, { pointerId: 1 })
    }
  })
})

describe('full React pointer-up before the first animation frame', () => {
  function beginPreFrameFilesDrag() {
    mountTree(['files', 'notes', 'browser'])
    const hintSet = vi.spyOn($dropHint, 'set')
    const start = tab('tools', 'files')!
    const box = tabBox(TOOLS, 0)

    manualAnimationFrames = true
    fireEvent.pointerDown(start, {
      button: 0,
      clientX: box.left + 40,
      clientY: box.top + 14,
      pointerId: 1,
      pointerType: 'mouse'
    })
    fireEvent.pointerMove(window, { clientX: 1000, clientY: 22, pointerId: 1, pointerType: 'mouse' })

    expect(animationFrames.size).toBe(1)
    expect(start.hasAttribute('data-drag-moving')).toBe(false)

    return { hintSet }
  }

  function release(x: number, y: number) {
    fireEvent.pointerUp(window, { clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse' })
  }

  it('publishes and commits valid release slot B instead of stale move slot A', () => {
    const { hintSet } = beginPreFrameFilesDrag()

    release(1080, 22)

    const published = hintSet.mock.calls.map(([value]) => value).filter(value => value !== null)

    expect(published).toEqual([expect.objectContaining({ groupId: 'tools', stack: { before: null } })])
    expect(findGroup($layoutTree.get()!, 'tools')?.panes).toEqual(['notes', 'browser', 'files'])
  })

  it('does not publish or commit the stale valid slot when release is over a deny area', () => {
    const { hintSet } = beginPreFrameFilesDrag()

    release(1300, 700)

    const published = hintSet.mock.calls.map(([value]) => value).filter(value => value !== null)

    expect(published).toEqual([])
    expect(findGroup($layoutTree.get()!, 'tools')?.panes).toEqual(['files', 'notes', 'browser'])
  })
})

describe('full React pointer-up after a processed sub-threshold move', () => {
  it('engages and commits at the far release geometry', () => {
    mountTree(['files', 'notes', 'browser'])
    const hintSet = vi.spyOn($dropHint, 'set')
    const start = tab('tools', 'files')!
    const box = tabBox(TOOLS, 0)

    manualAnimationFrames = true
    fireEvent.pointerDown(start, {
      button: 0,
      clientX: box.left + 40,
      clientY: box.top + 14,
      pointerId: 1,
      pointerType: 'mouse'
    })
    fireEvent.pointerMove(window, { clientX: 850, clientY: 22, pointerId: 1, pointerType: 'mouse' })

    expect(animationFrames.size).toBe(1)
    const frame = [...animationFrames.keys()][0]
    const callback = animationFrames.get(frame)!
    animationFrames.delete(frame)
    act(() => callback(0))
    expect(start.hasAttribute('data-drag-moving')).toBe(false)

    fireEvent.pointerUp(window, { clientX: 1080, clientY: 22, pointerId: 1, pointerType: 'mouse' })

    const published = hintSet.mock.calls.map(([value]) => value).filter(value => value !== null)

    expect(published).toEqual([expect.objectContaining({ groupId: 'tools', stack: { before: null } })])
    expect(findGroup($layoutTree.get()!, 'tools')?.panes).toEqual(['notes', 'browser', 'files'])
  })
})
