// @vitest-environment jsdom
import type { PointerEvent as ReactPointerEvent } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { $dropHint, $treeDragging, type DropHint } from '@/components/pane-shell/tree/store'

import { startDragSession } from './drag-session'

const hint: DropHint = {
  groupId: 'g1',
  groupIds: ['g1'],
  kind: 'group',
  pos: 'center',
  stack: { before: null }
}

let nextFrameId = 0
let activeFrames = new Map<number, FrameRequestCallback>()
let scheduledFrames = new Map<number, FrameRequestCallback>()
let cancelFrame = vi.fn()

function runFrame(id: number) {
  const callback = scheduledFrames.get(id)

  if (!callback) {
    throw new Error(`Animation frame ${id} was not scheduled`)
  }

  activeFrames.delete(id)
  scheduledFrames.delete(id)
  callback(0)
}

function move(x: number, y: number) {
  window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: y }))
}

function scroll() {
  window.dispatchEvent(new Event('scroll'))
}

function pointerEvent(handle: HTMLElement) {
  return {
    button: 0,
    clientX: 0,
    clientY: 0,
    currentTarget: handle,
    pointerId: 1
  } as unknown as ReactPointerEvent<HTMLElement>
}

function beginDrag() {
  const handle = document.createElement('button')

  document.body.appendChild(handle)
  const resolveMove = vi.fn(() => hint)
  const onCommit = vi.fn()
  const onEnd = vi.fn()

  startDragSession(pointerEvent(handle), {
    onCommit,
    onEnd,
    onEngage: vi.fn(),
    resolveMove
  })

  move(10, 10)
  runFrame(nextFrameId)
  expect(resolveMove).toHaveBeenCalledTimes(1)

  return { onCommit, onEnd, resolveMove }
}

beforeEach(() => {
  nextFrameId = 0
  activeFrames = new Map()
  scheduledFrames = new Map()
  cancelFrame = vi.fn((id: number) => activeFrames.delete(id))
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++nextFrameId

    activeFrames.set(id, callback)
    scheduledFrames.set(id, callback)

    return id
  })
  vi.stubGlobal('cancelAnimationFrame', cancelFrame)
  $dropHint.set(null)
  $treeDragging.set(null)
})

afterEach(async () => {
  window.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }))
  window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
  document.body.innerHTML = ''
  $dropHint.set(null)
  $treeDragging.set(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await new Promise(resolve => setTimeout(resolve, 0))
})

describe('drag session animation-frame teardown', () => {
  it('cancels the already scheduled frame when scroll manually flushes a move', () => {
    beginDrag()
    move(20, 20)
    const orphaned = nextFrameId

    scroll()

    expect(cancelFrame).toHaveBeenCalledWith(orphaned)
    expect(activeFrames.has(orphaned)).toBe(false)
  })

  it('Escape invalidates orphaned and newer frames without post-abort resolver or hint effects', () => {
    const { onCommit, onEnd, resolveMove } = beginDrag()

    move(20, 20)
    const orphaned = nextFrameId
    scroll()
    move(30, 30)
    const newer = nextFrameId

    window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }))
    const resolveCount = resolveMove.mock.calls.length
    const hintSet = vi.spyOn($dropHint, 'set')

    // Invoke both captured callbacks, including one cancelled after dequeue.
    // A stale callback must be harmless even if cancellation loses the race.
    runFrame(orphaned)
    runFrame(newer)

    expect(resolveMove).toHaveBeenCalledTimes(resolveCount)
    expect(hintSet).not.toHaveBeenCalled()
    expect($dropHint.get()).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()
    expect(onEnd).toHaveBeenCalledOnce()
  })

  it('pointercancel invalidates orphaned and newer frames without post-abort resolver or hint effects', () => {
    const { onCommit, onEnd, resolveMove } = beginDrag()

    move(20, 20)
    const orphaned = nextFrameId
    scroll()
    move(30, 30)
    const newer = nextFrameId

    window.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }))
    const resolveCount = resolveMove.mock.calls.length
    const hintSet = vi.spyOn($dropHint, 'set')

    runFrame(orphaned)
    runFrame(newer)

    expect(resolveMove).toHaveBeenCalledTimes(resolveCount)
    expect(hintSet).not.toHaveBeenCalled()
    expect($dropHint.get()).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()
    expect(onEnd).toHaveBeenCalledOnce()
  })

  it('control: final pointer-up resolves and commits exactly once at the release geometry', () => {
    const { onCommit, resolveMove } = beginDrag()

    move(20, 20)
    const orphaned = nextFrameId
    scroll()
    move(30, 30)
    const newer = nextFrameId
    const resolveCount = resolveMove.mock.calls.length

    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 50, clientY: 50 }))

    expect(resolveMove).toHaveBeenCalledTimes(resolveCount + 1)
    expect(resolveMove).toHaveBeenLastCalledWith(50, 50, false)
    expect(onCommit).toHaveBeenCalledOnce()

    runFrame(orphaned)
    runFrame(newer)

    expect(resolveMove).toHaveBeenCalledTimes(resolveCount + 1)
    expect(onCommit).toHaveBeenCalledOnce()
  })
})
