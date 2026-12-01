import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { renderWithToasts } from './renderWithToasts'

vi.mock('../src/lib/realtime', () => ({
  getRealtimeClient: () => ({ on() {}, off() {}, subscribe() {}, unsubscribe() {} }),
}))
const socket = vi.hoisted(() => ({ signal: null, tick: null }))
vi.mock('../src/hooks/useUpDownSocket', () => ({
  useUpDownSocket: () => ({ connected: true, tick: socket.tick, indicators: null, signal: socket.signal, scorecard: null }),
}))
const panel = vi.hoisted(() => (name) => ({ default: () => <div data-testid="panel">{name}</div> }))
vi.mock('../src/components/updown/TimeframeGrid', () => panel('TimeframeGrid'))
vi.mock('../src/components/updown/SignalPanel', () => panel('SignalPanel'))
vi.mock('../src/components/updown/TradeHistory', () => panel('TradeHistory'))
vi.mock('../src/components/updown/PriceChart', () => ({
  default: ({ signalAnnotations, priceSource }) => <div data-testid="panel" data-source={priceSource}>PriceChart<output aria-label="Chart annotations">{signalAnnotations.map(s => `${s.type}:${s.timestamp}`).join(',')}</output></div>,
}))
vi.mock('../src/components/updown/SecondChart', () => ({
  default: ({ held }) => <div data-testid="panel" data-floor={held?.contract?.floor}>SecondChart</div>,
}))
vi.mock('../src/components/updown/SignalBanner', () => panel('SignalBanner'))
vi.mock('../src/components/updown/ScorecardPanel', () => panel('ScorecardPanel'))
vi.mock('../src/components/updown/ContractSetup', () => panel('ContractSetup'))
vi.mock('../src/components/updown/PositionTracker', () => panel('PositionTracker'))
vi.mock('../src/components/updown/UpDipPanel', () => ({
  default: ({ data }) => <div data-testid="panel" data-floor={data?.held?.contract?.floor}>UpDipPanel</div>,
}))

afterEach(() => { cleanup(); vi.unstubAllGlobals(); socket.signal = null; socket.tick = null })

it('mounts every dashboard panel once, in column order, and links to the analysis page', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ running: false, priceSource: 'coinbase' }) })))
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('link', { name: 'Analysis' })
  expect(screen.getAllByRole('heading', { level: 1 }).map(el => el.textContent)).toEqual(['UpDown BTC Perp Longs'])
  const order = screen.getAllByTestId('panel').map(el => el.textContent)
  expect(order).toEqual(['TimeframeGrid', 'SignalPanel', 'TradeHistory', 'SecondChart', 'PriceChart', 'SignalBanner', 'ContractSetup', 'PositionTracker', 'UpDipPanel', 'ScorecardPanel'])
  expect(screen.getByText('Scorecard & perp paper book').closest('details').open).toBe(false)
  expect(screen.getByRole('link', { name: /Analysis/ }).getAttribute('href')).toBe('/updown/analysis')
})

it('announces only new fills, including successive ADDs, with audio disabled', async () => {
  let resolveStatus
  vi.stubGlobal('fetch', vi.fn(async url => url === '/api/updown/status'
    ? new Promise(resolve => { resolveStatus = resolve })
    : { ok: true, json: async () => ({}) }))
  const dashboard = () => <BrowserRouter><UpDownDashboard /></BrowserRouter>
  const { container, rerender } = render(dashboard())
  const region = container.querySelector('[aria-live="polite"][aria-atomic="true"]')
  expect(region.textContent).toBe('')
  const emit = (action, timestamp, filled = true) => {
    socket.signal = { type: 'BUY', action, timestamp, filled }
    rerender(dashboard())
  }
  emit('OPEN', 100)
  expect(region.textContent).toBe('UpDown paper fill: OPEN')
  resolveStatus({
    ok: true, json: async () => ({ running: true, priceSource: 'coinbase', latestSignal: { action: 'CLOSE', filled: true } }),
  })
  await screen.findByRole('link', { name: 'Analysis' })
  expect(container.querySelector('[aria-live="polite"][aria-atomic="true"]')).toBe(region)
  emit('ADD', 200, false)
  expect(region.textContent).toBe('UpDown paper fill: OPEN')
  emit('ADD', 200)
  const firstAdd = region.firstChild
  expect(firstAdd.textContent).toBe('UpDown paper fill: ADD')
  emit('ADD', 300)
  expect(region.firstChild).not.toBe(firstAdd)
  const secondAdd = region.firstChild
  emit('ADD', 300)
  expect(region.firstChild).toBe(secondAdd)
  emit('CLOSE', 400)
  expect(region.textContent).toBe('UpDown paper fill: CLOSE')
})

it('SignalBanner shows the action and strength label for a live signal', async () => {
  const { default: SignalBanner } = await vi.importActual('../src/components/updown/SignalBanner.jsx')
  render(<SignalBanner signal={null} indicators={{ type: 'BUY', action: 'OPEN', score: 42, confidence: 0.64, horizonPrediction: { bestHorizon: '5m' } }} />)
  expect(screen.getByText('OPEN')).toBeTruthy()
  expect(screen.getByText('Strength 64%')).toBeTruthy()
  expect(screen.getByTitle(/Heuristic signal strength: 64%/)).toBeTruthy()
  expect(screen.getByText('Best: 5m')).toBeTruthy()
})

it('annotates and plays audio for consecutive ADD fills once per event', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ running: true, priceSource: 'coinbase' }) })))
  const start = vi.fn()
  vi.stubGlobal('AudioContext', class {
    createOscillator() { return { start, stop() {}, connect() {}, frequency: {} } }
    createGain() { return { gain: {}, connect() {} } }
  })
  const dashboard = () => <BrowserRouter><UpDownDashboard /></BrowserRouter>
  const { rerender } = render(dashboard())
  await screen.findByRole('link', { name: 'Analysis' })
  fireEvent.click(screen.getByRole('button', { name: /enable audio/i }))
  for (const timestamp of [100, 200, 200]) {
    socket.signal = { type: 'BUY', action: 'ADD', filled: true, timestamp }
    rerender(dashboard())
  }
  expect(screen.getByLabelText('Chart annotations').textContent).toBe('ADD:100,ADD:200')
  expect(start).toHaveBeenCalledTimes(2)
})

it('uses one Up Dip read for both the dashboard chart and panel', async () => {
  const held = { contract: { floor: 59800, ceiling: 61800 } }
  vi.stubGlobal('fetch', vi.fn(async url => ({
    ok: true, status: 200,
    json: async () => url === '/api/updown/up-dip' ? { success: true, held } : { running: false },
  })))
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('link', { name: 'Analysis' })
  await waitFor(() => {
    for (const text of ['SecondChart', 'UpDipPanel']) {
      expect(screen.getByText(text).getAttribute('data-floor')).toBe('59800')
    }
  })
  expect(fetch.mock.calls.filter(([url]) => url === '/api/updown/up-dip')).toHaveLength(1)
})

it('mounts no chart before status names the price source', async () => {
  let answer
  vi.stubGlobal('fetch', vi.fn((url) => (url === '/api/updown/status'
    ? new Promise((resolve) => { answer = resolve })
    : Promise.resolve({ ok: true, status: 200, json: async () => ({}) }))))
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  expect(screen.getByText('Loading UpDown dashboard...')).toBeTruthy()
  expect(screen.queryByText('PriceChart')).toBeNull()
  answer({ ok: true, status: 200, json: async () => ({ running: true, priceSource: null, stateSource: 'coinbase', pauseReason: 'setting-unreadable' }) })
  await screen.findByRole('link', { name: 'Analysis' })
  expect(screen.queryByText('PriceChart')).toBeNull()
  expect(screen.getByText('Charts load once the price source setting can be read.')).toBeTruthy()
})

it('the live dot says paused while a price source hold is in place', async () => {
  const now = Date.now()
  socket.tick = { price: 90_000, timestamp: now, priceSource: 'cryptocom', overlay: null }
  for (const pauseReason of ['source-mismatch', 'setting-unreadable']) {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ running: true, priceSource: 'cryptocom', stateSource: 'coinbase', pauseReason }) })))
    render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
    await screen.findByRole('link', { name: 'Analysis' })
    expect(screen.getByText('Paused: price source')).toBeTruthy()
    expect(screen.queryByText('Data live')).toBeNull()
    cleanup()
  }
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ running: true, priceSource: 'cryptocom', stateSource: 'cryptocom', pauseReason: null }) })))
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('link', { name: 'Analysis' })
  expect(screen.getByText('Data live')).toBeTruthy()
})

it('header shows source and gap', async () => {
  const now = Date.now()
  socket.tick = { price: 90_000, timestamp: now, priceSource: 'cryptocom', overlay: { source: 'coinbase', price: 89_994.4, at: now } }
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ running: true, priceSource: 'cryptocom', stateSource: 'cryptocom' }) })))
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('link', { name: 'Analysis' })
  expect(screen.getByText('BTC $90,000.00 · Crypto.com index')).toBeTruthy()
  expect(screen.getByText('Coinbase −$5.60')).toBeTruthy()
  expect(screen.getByText('PriceChart').getAttribute('data-source')).toBe('cryptocom')
  cleanup()

  // A stale other venue shows no gap; a higher one is signed plus.
  socket.tick = { ...socket.tick, priceSource: 'coinbase', overlay: { source: 'cryptocom', price: 90_010, at: now - 120_000 } }
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('link', { name: 'Analysis' })
  expect(screen.getByText('BTC $90,000.00 · Coinbase')).toBeTruthy()
  expect(screen.queryByText(/Crypto\.com index [+−]/)).toBeNull()
  cleanup()
  socket.tick = { ...socket.tick, overlay: { source: 'cryptocom', price: 90_010, at: now } }
  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('link', { name: 'Analysis' })
  expect(screen.getByText('Crypto.com index +$10.00')).toBeTruthy()
})

describe('gateway restart confirmation', () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true }
    HTMLDialogElement.prototype.close = function () {
      this.open = false
      this.dispatchEvent(new Event('close'))
    }
  })

  afterEach(() => {
    delete HTMLDialogElement.prototype.showModal
    delete HTMLDialogElement.prototype.close
  })

  async function openRestartDialog(requestRestart) {
    vi.stubGlobal('fetch', vi.fn(async (url, init) => url === '/api/updown/restart'
      ? requestRestart(init)
      : { ok: true, status: 200, json: async () => ({ running: false, priceSource: 'coinbase' }) }))
    renderWithToasts(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
    fireEvent.click(await screen.findByRole('button', { name: 'Restart server' }))
    return screen.getByRole('dialog', { name: 'Restart the gateway?' })
  }

  it.each(['Cancel', 'backdrop'])('dismisses via %s without requesting a restart', async (dismissal) => {
    const requestRestart = vi.fn()
    const dialog = await openRestartDialog(requestRestart)
    expect(requestRestart).not.toHaveBeenCalled()

    fireEvent.click(dismissal === 'Cancel' ? within(dialog).getByRole('button', { name: 'Cancel' }) : dialog)

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(requestRestart).not.toHaveBeenCalled()
  })

  it('sends one POST on confirmation and reports acceptance after the pending state', async () => {
    let acceptRestart
    const requestRestart = vi.fn(() => new Promise(resolve => { acceptRestart = resolve }))
    const dialog = await openRestartDialog(requestRestart)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart gateway' }))

    expect(requestRestart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: 'POST' }))
    const pending = within(dialog).getByRole('button', { name: 'Restarting...' })
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' })
    expect(pending.disabled).toBe(true)
    expect(cancel.disabled).toBe(true)
    fireEvent.click(pending)
    fireEvent.click(dialog)
    expect(requestRestart).toHaveBeenCalledTimes(1)
    expect(dialog.open).toBe(true)

    acceptRestart({ ok: true, status: 202, json: async () => ({ success: true }) })

    expect(await screen.findByText('Gateway restart requested — reconnecting shortly.')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows the failure in the dialog and allows a retry', async () => {
    const requestRestart = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ success: false, error: 'PM2 did not respond' }) })
      .mockResolvedValueOnce({ ok: true, status: 202, json: async () => ({ success: true }) })
    const dialog = await openRestartDialog(requestRestart)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart gateway' }))

    expect((await within(dialog).findByRole('alert')).textContent).toBe('PM2 did not respond')
    expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart gateway' }))

    expect(await screen.findByText('Gateway restart requested — reconnecting shortly.')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(requestRestart).toHaveBeenCalledTimes(2)
  })
})
