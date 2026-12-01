import React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// The fund-system card creates its WebGL canvas only once it has been seen, so a
// page of fund cards doesn't open a GPU context per card up front.
const state = vi.hoisted(() => ({ canvas: { active: false, everInView: false } }))

vi.mock('@react-three/fiber', () => ({
  useFrame: () => {},
  useThree: (selector) => selector({ camera: { fov: 45 }, size: { width: 800, height: 500 }, invalidate() {} }),
  Canvas: ({ children, frameloop }) => <div data-testid="canvas-host" data-frameloop={frameloop}>{children}</div>,
}))
vi.mock('../src/components/celestial/CelestialScene', () => ({ default: () => null }))
vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => state.canvas,
  useCanvasActive: () => state.canvas,
}))

import CelestialVisualization from '../src/components/celestial/CelestialVisualization'

const celestial = { enabled: true, bodies: [{ id: 'a', tier: 'sun', costBasis: 100 }, { id: 'b', tier: 'planet', costBasis: 50 }] }

beforeEach(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  window.localStorage.clear()
})
afterEach(() => { cleanup(); delete window.matchMedia })

it('mounts no canvas before the card has been seen, but keeps its legend', () => {
  state.canvas = { active: false, everInView: false }
  render(<CelestialVisualization celestial={celestial} />)
  expect(screen.queryByTestId('canvas-host')).toBeNull()
  expect(screen.getByText(/sun/)).toBeTruthy()
})

it('mounts the canvas once seen and renders on demand while off-screen', () => {
  state.canvas = { active: false, everInView: true }
  render(<CelestialVisualization celestial={celestial} />)
  expect(screen.getByTestId('canvas-host').dataset.frameloop).toBe('demand')
})
