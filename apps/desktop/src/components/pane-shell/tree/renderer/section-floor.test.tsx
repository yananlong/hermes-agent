import { cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { CHAT_PANE_MIN_WIDTH } from '@/app/chat/pane-mirror'
import { registry } from '@/contrib/registry'
import { stubResizeObserver } from '@/test/jsdom'

import { group, split } from '../model'
import { $hiddenTreePanes, $layoutTree } from '../store'

import { TreeSplit } from './tree-split'

// A page split above or below the chat nests the chat in a column SECTION. The
// section had no floor of its own, so the pages beside it squeezed the chat
// to nothing. The section must carry its children's floors.
//
// jsdom lays nothing out and only reduces a min-width whose terms share a unit, so the
// observable here is the floor EXPRESSION the app writes: the largest of the section's
// children across its orientation, the sum along it — with the chat's own floor inside it.

beforeAll(() => {
  stubResizeObserver()
  vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (value: string) => value })
})

const disposers: (() => void)[] = []

beforeEach(() => {
  window.localStorage.clear()
  $hiddenTreePanes.set(new Set())

  for (const [id, data] of [
    ['workspace', { placement: 'main', minWidth: CHAT_PANE_MIN_WIDTH, uncloseable: true }],
    ['route-tile:/capabilities', { minWidth: '22rem' }],
    ['route-tile:/connections', { minWidth: '22rem' }],
    ['route-tile:/library', { minWidth: '22rem' }]
  ] as const) {
    disposers.push(
      registry.register({
        area: 'panes',
        data,
        id,
        render: () => null,
        title: id
      })
    )
  }
})

afterEach(() => {
  cleanup()
  $layoutTree.set(null)
  disposers.splice(0).forEach(dispose => dispose())
})

function mount(section: ReturnType<typeof split>) {
  const tree = split('row', [group(['route-tile:/connections'], { id: 'grp-connections' }), section], undefined, 'row')

  $layoutTree.set(tree)

  const { container } = render(
    <MemoryRouter>
      <TreeSplit node={tree} root rootRow />
    </MemoryRouter>
  )

  // The split-child wrapper the row sizes is the section's parent element.
  return (splitId: string) => container.querySelector<HTMLElement>(`[data-tree-split="${splitId}"]`)?.parentElement
}

describe('a section nested across the row', () => {
  it("floors the chat's column at the widest of its panes", () => {
    const sectionWrapper = mount(
      split(
        'column',
        [group(['route-tile:/capabilities'], { id: 'grp-top' }), group(['workspace'], { id: 'grp-main' })],
        undefined,
        'col'
      )
    )

    expect(sectionWrapper('col')?.style.minWidth).toBe(`max(22rem, ${CHAT_PANE_MIN_WIDTH})`)
  })

  it('floors a row nested in that column at the sum of its panes', () => {
    const sectionWrapper = mount(
      split(
        'column',
        [
          split(
            'row',
            [group(['workspace'], { id: 'grp-main' }), group(['route-tile:/library'], { id: 'grp-lib' })],
            undefined,
            'inner'
          ),
          group(['route-tile:/capabilities'], { id: 'grp-bottom' })
        ],
        undefined,
        'col'
      )
    )

    // The inner row's floor is the sum of its panes; the section then takes the largest of that
    // row and the page below it (22rem).
    expect(sectionWrapper('col')?.style.minWidth).toBe(`max(calc(${CHAT_PANE_MIN_WIDTH} + 22rem), 22rem)`)
  })

  it('counts a minimized zone as its strip, not its panes', () => {
    const sectionWrapper = mount(
      split(
        'column',
        [
          split(
            'row',
            [
              group(['route-tile:/library'], { id: 'grp-lib', minimized: true }),
              group(['route-tile:/capabilities'], { id: 'grp-cap', minimized: true })
            ],
            undefined,
            'inner'
          ),
          group(['workspace'], { id: 'grp-main' })
        ],
        undefined,
        'col'
      )
    )

    // Two collapsed zones are their 28px strips (1.75rem each), so the chat's floor leads.
    expect(sectionWrapper('col')?.style.minWidth).toBe(`max(calc(1.75rem + 1.75rem), ${CHAT_PANE_MIN_WIDTH})`)
  })
})
