import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import PriceSourceControl from '../src/components/updown/PriceSourceControl.jsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const archive = { from: 'coinbase', to: 'cryptocom', archivedAt: 1, predictions: 120, outcomes: 100, hitRate: { '1m': 50, '5m': 54.17, '15m': null, '1h': null }, perpRealizedPnl: -12.5 }
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body })

/** Stub fetch: GET config answers `config`, PUT answers `put`. */
const stubApi = ({ config = { success: true, priceSource: 'coinbase', stateSource: 'coinbase', lastArchive: null }, put } = {}) => {
  const fetchMock = vi.fn(async (url, init) => (
    init?.method === 'PUT' ? reply(put.status, put.body) : reply(200, config)
  ))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const puts = (fetchMock) => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')
const coinbase = { priceSource: 'coinbase', stateSource: 'coinbase', pauseReason: null, substitutesLastHour: 0 }

it('the selected source is focusable and activating it does not request a switch', async () => {
  const fetchMock = stubApi()
  render(<PriceSourceControl status={coinbase} />)
  const selected = await screen.findByRole('button', { name: 'Coinbase', pressed: true })
  expect(selected.disabled).toBe(false)
  expect(selected.tabIndex).toBe(0)
  selected.focus()
  expect(document.activeElement).toBe(selected)
  fireEvent.click(selected)
  expect(screen.queryByRole('button', { name: /^Switch to/ })).toBeNull()
  expect(puts(fetchMock)).toHaveLength(0)
})

it('switch asks to confirm and PUTs priceSource', async () => {
  const fetchMock = stubApi({ put: { status: 200, body: { success: true, priceSource: 'cryptocom', summary: archive } } })
  const onSwitched = vi.fn()
  render(<PriceSourceControl status={coinbase} onSwitched={onSwitched} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Crypto.com index' }))
  expect(screen.getByText('Switching archives the scorecard, perp paper book and signal history, then starts them fresh on Crypto.com index. Your trades, position, contract and app quotes are kept.')).toBeTruthy()
  expect(puts(fetchMock)).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: 'Switch to Crypto.com index' }))
  await waitFor(() => expect(onSwitched).toHaveBeenCalled())
  const [url, init] = puts(fetchMock)[0]
  expect(url).toBe('/api/updown/config')
  expect(JSON.parse(init.body)).toEqual({ priceSource: 'cryptocom' })
  expect(screen.getByText('Previous scorecard (Coinbase): 120 predictions, 5m hit 54%, perp -$12.50')).toBeTruthy()
})

it('cancel leaves the source alone', async () => {
  const fetchMock = stubApi({ put: { status: 200, body: {} } })
  render(<PriceSourceControl status={coinbase} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Crypto.com index' }))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByText(/Switching archives/)).toBeNull()
  expect(puts(fetchMock)).toHaveLength(0)
})

it('409 message is shown', async () => {
  stubApi({ put: { status: 409, body: { success: false, error: 'Scorecard is busy; try again', code: 'SCORECARD_LOCK_BUSY' } } })
  const onSwitched = vi.fn()
  render(<PriceSourceControl status={coinbase} onSwitched={onSwitched} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Crypto.com index' }))
  fireEvent.click(screen.getByRole('button', { name: 'Switch to Crypto.com index' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Scorecard is busy; try again')
  expect(onSwitched).not.toHaveBeenCalled()
})

it('mismatch badge offers archive and switch', async () => {
  const fetchMock = stubApi({ put: { status: 200, body: { success: true, summary: archive } } })
  render(<PriceSourceControl status={{ ...coinbase, priceSource: 'cryptocom', pauseReason: 'source-mismatch' }} />)
  expect(await screen.findByText('Paper history is on Coinbase; the setting says Crypto.com index')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Archive and switch to Crypto.com index' }))
  fireEvent.click(screen.getByRole('button', { name: 'Switch to Crypto.com index' }))
  await waitFor(() => expect(puts(fetchMock)).toHaveLength(1))
  expect(JSON.parse(puts(fetchMock)[0][1].body)).toEqual({ priceSource: 'cryptocom' })
})

it('seeding and unreadable states render', async () => {
  stubApi()
  const { rerender } = render(<PriceSourceControl status={{ ...coinbase, priceSource: 'cryptocom', pauseReason: 'candles-not-seeded' }} />)
  expect(await screen.findByText('Seeding Crypto.com candles')).toBeTruthy()
  rerender(<PriceSourceControl status={{ ...coinbase, priceSource: 'coinbase', pauseReason: 'candles-not-seeded' }} />)
  expect(screen.queryByText('Seeding Crypto.com candles')).toBeNull()
  rerender(<PriceSourceControl status={{ ...coinbase, priceSource: null, pauseReason: 'setting-unreadable' }} />)
  expect(screen.getByText("UpDown price source setting can't be read")).toBeTruthy()
})

it('the unreadable badge shows why', async () => {
  stubApi()
  render(<PriceSourceControl status={{ ...coinbase, priceSource: null, pauseReason: 'setting-unreadable', settingError: 'Invalid global.updown.priceSource "kraken"; expected one of coinbase, cryptocom' }} />)
  expect(await screen.findByText("UpDown price source setting can't be read")).toBeTruthy()
  expect(screen.getByText('Invalid global.updown.priceSource "kraken"; expected one of coinbase, cryptocom')).toBeTruthy()
})

it('switching back to the stamped source says nothing is archived', async () => {
  stubApi({ put: { status: 200, body: { success: true, summary: null } } })
  render(<PriceSourceControl status={{ ...coinbase, priceSource: 'cryptocom', stateSource: 'coinbase', pauseReason: 'source-mismatch' }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Coinbase' }))
  expect(screen.getByText('Switching back to Coinbase resumes its existing paper history; nothing is archived.')).toBeTruthy()
  expect(screen.queryByText(/Switching archives/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(screen.getByRole('button', { name: 'Archive and switch to Crypto.com index' }))
  expect(screen.getByText(/^Switching archives the scorecard/)).toBeTruthy()
})

it('archive line renders from lastArchive', async () => {
  stubApi({ config: { success: true, priceSource: 'cryptocom', stateSource: 'cryptocom', lastArchive: { ...archive, from: 'cryptocom', hitRate: { '5m': null }, perpRealizedPnl: 3 } } })
  render(<PriceSourceControl status={{ ...coinbase, priceSource: 'cryptocom', stateSource: 'cryptocom' }} />)
  expect(await screen.findByText('Previous scorecard (Crypto.com index): 120 predictions, 5m hit —, perp +$3.00')).toBeTruthy()
})

it('substitute note renders', async () => {
  stubApi()
  render(<PriceSourceControl status={{ ...coinbase, priceSource: 'cryptocom', substitutesLastHour: 7 }} />)
  expect(await screen.findByText('7 of the last 60 minutes used BTC_USD in place of the index')).toBeTruthy()
})
