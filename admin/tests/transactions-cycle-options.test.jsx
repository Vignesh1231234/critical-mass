import React from 'react'
import { createRequire } from 'node:module'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import TransactionsRegime from '../src/components/TransactionsRegime'

// The page re-reads on `regime:changed`; tests push it through this fake client.
const socket = vi.hoisted(() => {
  const handlers = new Map()
  return {
    on: (event, handler) => { handlers.set(event, [...(handlers.get(event) || []), handler]) },
    off: (event, handler) => { handlers.set(event, (handlers.get(event) || []).filter(h => h !== handler)) },
    subscribe: () => {},
    unsubscribe: () => {},
    fire: (event, payload) => (handlers.get(event) || []).forEach(h => h(payload)),
  }
})
vi.mock('../src/lib/realtime', () => ({ getRealtimeClient: () => socket }))
// Changes are throttled to one read per 2 s, counting the mount-time read.
const pushChange = async () => {
  vi.setSystemTime(Date.now() + 2000)
  await act(async () => { socket.fire('regime:changed', { exchange: 'coinbase', pair: 'BTC-USDC' }) })
}

const require = createRequire(import.meta.url)
const { createTransactionsReadView } = require('../../src/transactions-regime-query.js')
const response = (body, status = 200) => ({ ok: status === 200, status, json: async () => body })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

it('coalesces a burst of cycle-search edits into one ledger read', async () => {
  const view = createTransactionsReadView(() => [], () => 'r1')
  const searches = []
  vi.stubGlobal('fetch', vi.fn(async url => {
    url = String(url)
    if (url.includes('/regime/fills?')) {
      const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      searches.push(query.cycleSearch)
      return response(view.query(query))
    }
    if (url.includes('/regime/status')) return response({ status: { isDryRun: false } })
    if (url.includes('/regime/open-orders')) return response({ orders: [] })
    if (url.includes('/manual-trades')) return response({ success: true, trades: [] })
    return response({ config: { productId: 'BTC-USDC' } })
  }))
  render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)
  const input = await screen.findByLabelText('Cycle ID')
  const before = searches.length
  for (const value of ['c', 'cy', 'cycle']) fireEvent.change(input, { target: { value } })
  expect(searches.length).toBe(before)
  await waitFor(() => expect(searches).toEqual(['', 'cycle']))
})

it('does not carry a pending cycle search to a newly selected fund', async () => {
  const view = createTransactionsReadView(() => [], () => 'r1')
  const searches = []
  vi.stubGlobal('fetch', vi.fn(async url => {
    url = String(url)
    if (url.includes('/regime/fills?')) {
      const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      searches.push({ pair: query.pair, search: query.cycleSearch })
      return response(view.query(query))
    }
    if (url.includes('/regime/status')) return response({ status: { isDryRun: false } })
    if (url.includes('/regime/open-orders')) return response({ orders: [] })
    if (url.includes('/manual-trades')) return response({ success: true, trades: [] })
    return response({ config: { productId: 'BTC-USDC' } })
  }))
  const page = render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)
  const input = await screen.findByLabelText('Cycle ID')
  fireEvent.change(input, { target: { value: 'old-fund' } })
  page.rerender(<TransactionsRegime exchange="coinbase" pair="ETH-USDC" />)
  await waitFor(() => expect(searches.some(entry => entry.pair === 'ETH-USDC')).toBe(true))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
  expect(searches.filter(entry => entry.pair === 'ETH-USDC').every(entry => entry.search === '')).toBe(true)

  fireEvent.change(screen.getByLabelText('Cycle ID'), { target: { value: 'eth-search' } })
  await waitFor(() => expect(searches.some(entry => entry.pair === 'ETH-USDC' && entry.search === 'eth-search')).toBe(true))
  page.rerender(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)
  await waitFor(() => expect(searches.at(-1)).toEqual({ pair: 'BTC-USDC', search: '' }))
  const beforeReturn = searches.length
  page.rerender(<TransactionsRegime exchange="coinbase" pair="ETH-USDC" />)
  await waitFor(() => expect(searches.slice(beforeReturn).some(entry => entry.pair === 'ETH-USDC')).toBe(true))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
  expect(searches.slice(beforeReturn).filter(entry => entry.pair === 'ETH-USDC').every(entry => entry.search === '')).toBe(true)
})

for (const cycles of [3000, 15000]) it(`keeps 30,000-fill requests and rendered options bounded at ${cycles} cycles, including refreshes and historical selection`, async () => {
  // Keep Testing Library's polling timers real while moving the socket throttle.
  vi.useFakeTimers({ toFake: ['Date'] })
  const history = Array.from({ length: 30000 }, (_, i) => ({ tradeId: `trade-${i}`, orderId: `order-${i}`, timestamp: i + 1000,
    cycleId: `cycle-${i % cycles}`, side: 'buy', size: 0.01, price: i + 1, quoteAmount: (i + 1) / 100, fee: 0 }))
  let revision = 'r1'
  const view = createTransactionsReadView(() => history, () => revision)
  const reads = []
  vi.stubGlobal('fetch', vi.fn(async url => {
    url = String(url)
    if (url.includes('/regime/fills?')) {
      const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams)
      const body = view.query(query)
      reads.push({ query, body, bytes: Buffer.byteLength(JSON.stringify(body)) })
      return response(body, body.statusCode || 200)
    }
    if (url.includes('/regime/status')) return response({ status: { isDryRun: false } })
    if (url.includes('/regime/open-orders')) return response({ orders: [] })
    if (url.includes('/manual-trades')) return response({ success: true, trades: [] })
    return response({ config: { productId: 'BTC-USDC' } })
  }))
  render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)
  const input = await screen.findByLabelText('Cycle ID')
  const suggestions = () => [...document.getElementById(input.getAttribute('list')).options].map(option => option.value)
  expect(suggestions()).toHaveLength(101)
  expect(reads[0].body.cycleIds.length).toBe(100)
  expect(reads[0].query.cycleOptionsPaged).toBe('true')
  const initialBytes = reads[0].bytes
  const beforePoll = reads.length
  await pushChange()
  await waitFor(() => expect(reads.length).toBe(beforePoll + 1))
  expect(reads.at(-1).query.revision).toBe('r1')
  expect(reads.at(-1).bytes).toBe(initialBytes)
  expect(suggestions()).toHaveLength(101)
  console.log(JSON.stringify({ cycles, fills: history.length, initialBytes, pollBytes: reads.at(-1).bytes, renderedCycleOptions: suggestions().length }))

  expect(suggestions()).not.toContain('cycle-0')
  fireEvent.change(input, { target: { value: 'cycle-0' } })
  fireEvent.click(screen.getByRole('button', { name: 'Go to cycle' }))
  await waitFor(() => expect(reads.at(-1).query.cycle).toBe('cycle-0'))
  await waitFor(() => expect(screen.getByText(new RegExp(`Showing 1–${30000 / cycles} of ${30000 / cycles}`))).toBeTruthy())
  expect(reads.at(-1).body.fills.every(fill => fill.cycleId === 'cycle-0')).toBe(true)
  expect(reads.at(-1).body.summary.totalBuys).toBe(30000 / cycles)
  const summary = reads.at(-1).body.summary
  const priceSort = screen.getByRole('button', { name: 'Price' })
  fireEvent.click(priceSort)
  expect(priceSort.closest('th').getAttribute('aria-sort')).toBe('descending')
  await waitFor(() => expect(reads.at(-1).query.sortField).toBe('price'))
  expect(reads.at(-1).body.summary).toEqual(summary)
  const prices = reads.at(-1).body.fills.map(fill => fill.price)
  expect(prices).toEqual([...prices].sort((a, b) => b - a))

  // Search/browse never clears a selected historical filter; keep it visible
  // even while the current option page does not contain that selected cycle.
  await waitFor(() => expect(suggestions()).toEqual(['current', 'cycle-0']))
  fireEvent.change(screen.getByLabelText('Cycle ID'), { target: { value: '' } })
  await waitFor(() => expect(suggestions()).toHaveLength(101))
  expect(screen.getByText('Showing cycle cycle-0')).toBeTruthy()
  expect(reads.at(-1).query.cycle).toBe('cycle-0')
  revision = 'r2'
  const beforeRevision = reads.length
  await pushChange()
  await waitFor(() => expect(reads.length).toBe(beforeRevision + 2))
  expect(reads.at(-2).body.code).toBe('STALE_FILL_REVISION')
  expect(reads.at(-1).query.page).toBe('0')
  expect(reads.at(-1).body.revision).toBe('r2')
  expect(reads.at(-1).body.summary).toEqual(summary)
  expect(screen.getByText('Showing cycle cycle-0')).toBeTruthy()
  expect(suggestions()).toHaveLength(101)
  expect(reads.filter(read => !read.body.statusCode).every(read => read.body.cycleIds.length <= 100 && read.bytes < 45000)).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'All cycles' }))
  await waitFor(() => expect(reads.at(-1).query.cycle).toBe('all'))
})
