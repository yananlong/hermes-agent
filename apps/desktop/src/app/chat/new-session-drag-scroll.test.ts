// @vitest-environment jsdom
import type { PointerEvent as ReactPointerEvent } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { group } from '@/components/pane-shell/tree/model'
import { $dropHint, $layoutTree, $treeDragging } from '@/components/pane-shell/tree/store'

import { startNewProjectDrag, startNewSessionDrag } from './new-session-drag'

interface Box {
  bottom: number
  left: number
  right: number
  top: number
}

const ZONE: Box = { bottom: 800, left: 0, right: 1200, top: 0 }
const STRIP: Box = { bottom: 36, left: 800, right: 1100, top: 0 }
const TAB_BOXES = {
  files: { bottom: 36, left: 808, right: 888, top: 8 },
  notes: { bottom: 36, left: 892, right: 972, top: 8 },
  'session-tile:dragged': { bottom: 36, left: 976, right: 1056, top: 8 }
}

function stubRect(element: Element, box: Box) {
  element.getBoundingClientRect = () =>
    ({
      ...box,
      height: box.bottom - box.top,
      width: box.right - box.left,
      x: box.left,
      y: box.top,
      toJSON: () => ({})
    }) as DOMRect
}

function mountStrip() {
  document.body.innerHTML = `
    <div data-tree-group="g1">
      <div data-zone-tabstrip="g1">
        <div data-tree-tab="files"></div>
        <div data-tree-tab="notes"></div>
        <div data-tree-tab="session-tile:dragged"></div>
      </div>
    </div>
    <button id="drag-source"></button>
  `

  const zone = document.querySelector<HTMLElement>('[data-tree-group="g1"]')!
  const strip = document.querySelector<HTMLElement>('[data-zone-tabstrip="g1"]')!
  stubRect(zone, ZONE)
  stubRect(strip, STRIP)

  for (const [id, box] of Object.entries(TAB_BOXES)) {
    stubRect(document.querySelector(`[data-tree-tab="${id}"]`)!, box)
  }

  $layoutTree.set(group(['workspace'], { id: 'g1' }))

  return {
    source: document.getElementById('drag-source')!,
    strip,
    shiftTabsRight(distance: number) {
      for (const [id, box] of Object.entries(TAB_BOXES)) {
        stubRect(document.querySelector(`[data-tree-tab="${id}"]`)!, {
          ...box,
          left: box.left + distance,
          right: box.right + distance
        })
      }
    }
  }
}

function pointerEvent(source: HTMLElement) {
  return {
    button: 0,
    clientX: 0,
    clientY: 300,
    currentTarget: source,
    pointerId: 1
  } as unknown as ReactPointerEvent<HTMLElement>
}

let nextFrameId = 0
let frames = new Map<number, FrameRequestCallback>()

function runNextFrame() {
  const next = frames.entries().next().value as [number, FrameRequestCallback] | undefined

  if (!next) {
    throw new Error('No animation frame scheduled')
  }

  frames.delete(next[0])
  next[1](0)
}

function move(x: number, y: number) {
  window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: y }))
}

function release(x: number, y: number) {
  window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: x, clientY: y }))
}

beforeEach(() => {
  nextFrameId = 0
  frames = new Map()
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++nextFrameId

    frames.set(id, callback)

    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  $dropHint.set(null)
  $treeDragging.set(null)
})

afterEach(async () => {
  window.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }))
  document.body.innerHTML = ''
  $layoutTree.set(null)
  $dropHint.set(null)
  $treeDragging.set(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await new Promise(resolve => setTimeout(resolve, 0))
})

describe('new session and project strip geometry after scroll', () => {
  it('publishes and creates a new session at the live slot without another pointermove', () => {
    const { source, strip, shiftTabsRight } = mountStrip()
    const onCreate = vi.fn()

    startNewSessionDrag(onCreate, pointerEvent(source))
    move(1080, 20)
    runNextFrame()
    expect($dropHint.get()).toMatchObject({ stack: { before: null } })

    shiftTabsRight(200)
    strip.dispatchEvent(new Event('scroll'))
    const hintAfterScroll = $dropHint.get()

    release(1080, 20)

    expect(onCreate).toHaveBeenCalledOnce()
    expect({ hint: hintAfterScroll, placement: onCreate.mock.calls[0]?.[0] }).toEqual({
      hint: expect.objectContaining({ stack: { before: 'notes' } }),
      placement: {
        anchor: 'workspace',
        before: 'notes',
        cwd: undefined,
        dir: 'center',
        profile: undefined,
        route: undefined
      }
    })
  })

  it('publishes and arms a new project at the live slot without another pointermove', () => {
    const { source, strip, shiftTabsRight } = mountStrip()
    const onArm = vi.fn()
    const onTap = vi.fn()

    startNewProjectDrag(onArm, pointerEvent(source), { onTap })
    move(1080, 20)
    runNextFrame()
    expect($dropHint.get()).toMatchObject({ stack: { before: null } })

    shiftTabsRight(200)
    strip.dispatchEvent(new Event('scroll'))
    const hintAfterScroll = $dropHint.get()

    release(1080, 20)

    expect(onArm).toHaveBeenCalledOnce()
    expect(onTap).toHaveBeenCalledOnce()
    expect({ hint: hintAfterScroll, placement: onArm.mock.calls[0]?.[0] }).toEqual({
      hint: expect.objectContaining({ stack: { before: 'notes' } }),
      placement: { anchor: 'workspace', before: 'notes', dir: 'center' }
    })
  })
})
