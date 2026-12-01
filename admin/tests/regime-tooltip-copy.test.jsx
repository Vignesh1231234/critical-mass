import React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MacroRegimeCard } from '../src/components/config/RegimeConfigCards'
import LongTermBiasPanel from '../src/components/regime/LongTermBiasPanel'
import { CONFIG_TOOLTIPS, LONG_TERM_BIAS_TOOLTIP, REGIME_TOOLTIPS } from '../src/components/regime/regimeTooltips'

afterEach(() => {
  cleanup()
  sessionStorage.clear()
})

it('distinguishes the manual preset switch from automatic entry sizing', () => {
  const { container } = render(LONG_TERM_BIAS_TOOLTIP)
  expect(container.textContent).toContain('Apply Suggested to switch to the recommended aggressiveness preset')
  expect(container.textContent).toMatch(/When enabled, Auto Aggressiveness .* scale reactive and ladder entry sizes automatically/)
  expect(container.textContent).toContain('capital governor reduces the sizing boost')
})

it('scopes the Macro Regime timeframes and describes the configurable defaults', () => {
  const { container } = render(REGIME_TOOLTIPS.macro)
  expect(container.textContent).toContain('200h hourly EMAs and a 20-day daily EMA')
  expect(container.textContent).toContain('Long-Term Bias compares the current price with months or years of daily candle history')
  for (const multiplier of ['1.3x', '0.7x', '0.4x']) {
    expect(container.textContent).toContain(`Defaults to ${multiplier} size`)
  }
  expect(container.textContent).toContain('Each fund can configure size, TP, and offset')
  expect(container.textContent).toContain('A size multiplier of 0 pauses new automatic entries')
})

it('explains how to enable volatility-based Ladder switching', () => {
  const { container } = render(REGIME_TOOLTIPS.entryMode)
  expect(container.textContent).toContain('only when Auto-Switch on Vol is enabled (off by default)')
  expect(container.textContent).toContain('baseline (default 2.0x)')
})

it('describes the total Celestial Body cap and how new fills merge at capacity', () => {
  const { container } = render(REGIME_TOOLTIPS.entryStatus)
  expect(container.textContent).toContain('Celestial bodies share one cap across all tiers')
  expect(container.textContent).toContain('At the cap, new buy fills merge into an existing body')
})

it('describes the inputs to the base size and take-profit optimizers', () => {
  expect(CONFIG_TOOLTIPS.baseSize).toContain('completed cycles and fund equity')
  expect(CONFIG_TOOLTIPS.tpRange).toContain('completed cycles and streaming volatility samples')
})

it('advises a manual preset switch even while Auto Aggressiveness is enabled', () => {
  const addToast = vi.fn()
  const config = { aggressiveness: 'moderate', autoAggressivenessEnabled: true }
  const presets = { moderate: { kFactor: 2 }, aggressive: { kFactor: 3 }, conservative: { kFactor: 4 } }
  const bias = {
    ready: true, score: 0.8, suggestedLevel: 'aggressive',
    advisory: { id: 'stable', currentLevel: 'moderate', suggestedLevel: 'aggressive', hours: 6 },
  }

  render(<LongTermBiasPanel exchange="gemini" config={config} presets={presets} bias={bias} addToast={addToast} />)

  expect(screen.getByText('Auto')).toBeTruthy()
  expect(addToast).toHaveBeenCalledWith(expect.objectContaining({
    message: expect.stringContaining('Apply the suggestion manually to switch presets.'),
  }))
})

it('explains that the suggestion delay controls advisories beside the Auto Aggressiveness setting', () => {
  const regimeConfig = { macroEnabled: true, autoAggressivenessEnabled: true }
  const defaults = {}
  render(<MacroRegimeCard
    regimeConfig={regimeConfig} defaults={defaults}
    handleRegimeChange={vi.fn()} disclosure={{ regimeConfig, baseline: {}, defaults }}
  />)

  expect(screen.getByText('Stable long-term bias divergence before an advisory (0.01–720). Advisories never switch presets automatically.')).toBeTruthy()
  expect(screen.getByText('Scale new reactive entries and ladder orders using fresh Long-Term Bias data.')).toBeTruthy()
})
