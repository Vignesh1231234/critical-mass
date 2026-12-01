import React from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Each Body Types card on /systems animates its own body again, but only once
// seen, only while visible, and never under reduced motion.
const state = vi.hoisted(() => ({ canvas: { active: true, everInView: true }, reducedMotion: false }))

vi.mock('@react-three/fiber', () => ({
  useFrame: () => {},
  useThree: (selector) => selector({ camera: { position: { set() {} }, lookAt() {} }, invalidate() {} }),
  Canvas: ({ children, frameloop, dpr, gl }) => (
    <div data-testid="canvas-host" data-frameloop={frameloop} data-dpr={JSON.stringify(dpr)} data-power={gl?.powerPreference ?? ''}>
      {children}
    </div>
  ),
}))
vi.mock('../src/hooks/useCanvasActive', () => ({
  default: () => state.canvas,
  useCanvasActive: () => state.canvas,
}))
vi.mock('../src/hooks/useReducedMotion', () => ({ default: () => state.reducedMotion }))
const empty = vi.hoisted(() => () => ({ default: () => null }))
vi.mock('../src/components/celestial/CelestialScene', empty)
vi.mock('../src/components/celestial/CelestialBody', empty)
vi.mock('../src/components/celestial/BlackHole', empty)
vi.mock('../src/components/celestial/GalaxyBody', empty)
vi.mock('../src/components/celestial/NebulaBody', empty)
vi.mock('../src/components/celestial/BloomEffect', empty)
vi.mock('../src/components/celestial/OrbitControlsLite', () => ({ default: React.forwardRef(() => null) }))

import Systems from '../src/components/Systems'
import { TIER_ORDER } from '../src/components/celestial/celestialConstants'

const tierPreviews = () => TIER_ORDER.map((tier) => screen.getByRole('img', { name: `${tier.replace('_', ' ')} body preview` }))

beforeEach(() => {
  state.canvas = { active: true, everInView: true }
  state.reducedMotion = false
})
afterEach(() => cleanup())

it('animates each body type in its own card once seen, at low power', () => {
  render(<Systems />)
  const previews = tierPreviews()
  expect(previews).toHaveLength(TIER_ORDER.length)
  for (const preview of previews) {
    const canvas = within(preview).getByTestId('canvas-host')
    expect(canvas.dataset.frameloop).toBe('always')
    expect(canvas.dataset.dpr).toBe('[1,1]')
    expect(canvas.dataset.power).toBe('low-power')
  }
})

it('mounts no card canvas before the card has been seen', () => {
  state.canvas = { active: false, everInView: false }
  render(<Systems />)
  for (const preview of tierPreviews()) expect(within(preview).queryByTestId('canvas-host')).toBeNull()
})

it('renders cards on demand only while off-screen or in a hidden tab', () => {
  state.canvas = { active: false, everInView: true }
  render(<Systems />)
  for (const preview of tierPreviews()) expect(within(preview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
})

it('keeps cards still when the OS asks for reduced motion', () => {
  state.reducedMotion = true
  render(<Systems />)
  for (const preview of tierPreviews()) expect(within(preview).getByTestId('canvas-host').dataset.frameloop).toBe('demand')
})

it('keeps the Preview button that shows the body in the showcase', () => {
  render(<Systems />)
  for (const tier of TIER_ORDER) expect(screen.getByRole('button', { name: `Preview ${tier.replace('_', ' ')}` })).toBeTruthy()
})
