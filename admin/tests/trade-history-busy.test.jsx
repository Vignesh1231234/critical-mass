import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import TradeHistory from '../src/components/updown/TradeHistory'

// Replaces the 'binds every form and row control to mutation busy state'
// source-text test in tests/updown-trade-actions.test.js.
afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const ok = data => ({ ok: true, status: 200, json: async () => data })
const trade = { id: 7, date: '2026-09-09', cost: 500, returnAmount: 650, note: 'test', direction: 'up' }

it('every form and row control is disabled while a trade mutation is pending, and re-enabled afterwards', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => options.method === 'POST'
    ? gate
    : ok({ success: true, items: [trade], total: 1, summary: { count: 1, wins: 1 } })))
  const { container } = render(<TradeHistory />)
  await screen.findByRole('button', { name: /Edit trade/ })
  fireEvent.click(screen.getByRole('button', { name: /Add Trade/ }))
  fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '10' } })
  fireEvent.change(screen.getByLabelText('Return (Close)'), { target: { value: '20' } })
  const controls = () => [...container.querySelectorAll('button, input, select, textarea')]
  expect(controls().some(c => !c.disabled)).toBe(true)

  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(controls().every(c => c.disabled)).toBe(true))
  expect(controls().length).toBeGreaterThan(8)

  await act(async () => release(ok({ success: true })))
  await waitFor(() => expect(controls().some(c => !c.disabled)).toBe(true))
})

it('saves app-imported trade metadata without sending the read-only amounts', async () => {
  const fetchTrade = vi.fn(async (_url, options = {}) => options.method === 'PUT'
    ? ok({ success: true })
    : ok({ success: true, items: [{ ...trade, source: 'app-order-history' }], total: 1 }))
  vi.stubGlobal('fetch', fetchTrade)
  render(<TradeHistory />)

  fireEvent.click(await screen.findByRole('button', { name: /Edit trade/ }))
  expect(screen.getByLabelText('Cost (Open)')).toMatchObject({ value: '500', readOnly: true })
  expect(screen.getByLabelText('Return (Close)')).toMatchObject({ value: '650', readOnly: true })
  expect(screen.getByText('Amounts come from app fills. Re-import to change them.')).toBeTruthy()

  fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-09-08' } })
  fireEvent.change(screen.getByLabelText(/Bought at/), { target: { value: '12:30' } })
  fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: 'Updated note' } })
  fireEvent.click(screen.getByRole('button', { name: 'Down' }))
  fireEvent.click(screen.getByRole('button', { name: 'Update' }))

  await waitFor(() => expect(screen.queryByText('Edit Trade')).toBeNull())
  const [url, request] = fetchTrade.mock.calls.find(([, options]) => options?.method === 'PUT')
  expect(url).toBe('/api/updown/trades/7')
  expect(JSON.parse(request.body)).toEqual({
    date: '2026-09-08',
    boughtAt: new Date('2026-09-08T12:30').toISOString(),
    note: 'Updated note',
    direction: 'down',
  })
})

it('keeps manual amounts editable and switches from edit to a blank new trade', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ok({ success: true, items: [trade], total: 1 })))
  render(<TradeHistory />)

  fireEvent.click(await screen.findByRole('button', { name: /Edit trade/ }))
  expect(screen.getByLabelText('Cost (Open)').readOnly).toBe(false)
  expect(screen.getByLabelText('Return (Close)').readOnly).toBe(false)
  fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '200+300' } })
  expect(screen.getByLabelText('Cost (Open)').value).toBe('200+300')

  const addTrade = screen.getByRole('button', { name: 'Add Trade' })
  fireEvent.click(addTrade)
  expect(screen.getByText('New Trade')).toBeTruthy()
  expect(screen.getByLabelText('Cost (Open)').value).toBe('')
  expect(screen.getByLabelText('Return (Close)').value).toBe('')
  expect(screen.getByLabelText('Note (optional)').value).toBe('')

  fireEvent.click(addTrade)
  expect(screen.queryByText('New Trade')).toBeNull()
})
