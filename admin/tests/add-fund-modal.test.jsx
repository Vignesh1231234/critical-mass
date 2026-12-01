import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import AddFundModal from '../src/components/AddFundModal'

HTMLDialogElement.prototype.showModal = function () { this.open = true }

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('offers every supported exchange and selects the first exchange on a fresh install', () => {
  render(<AddFundModal open exchanges={[]} />)

  expect(screen.getAllByRole('option').map(option => option.value)).toEqual(['coinbase', 'gemini', 'cryptocom'])
  expect(screen.getByLabelText('Exchange').value).toBe('coinbase')
  expect(screen.getByLabelText('Pair').value).toBe('BTC-USDC')
})

it.each([
  ['coinbase', ['coinbase', 'gemini', 'cryptocom'], 'BTC-USDC'],
  ['cryptocom', ['cryptocom', 'coinbase', 'gemini'], 'BTC_USD'],
])('lists configured %s first and can create a fund on an unconfigured exchange', async (configured, order, defaultPair) => {
  const fetchMock = vi.fn(async () => ({ ok: true, status: 201, json: async () => ({ success: true }) }))
  vi.stubGlobal('fetch', fetchMock)
  const onCreated = vi.fn()
  render(<AddFundModal open exchanges={[{ name: configured }]} onCreated={onCreated} />)

  const exchange = screen.getByLabelText('Exchange')
  const pair = screen.getByLabelText('Pair')
  expect(screen.getAllByRole('option').map(option => option.value)).toEqual(order)
  expect(exchange.value).toBe(configured)
  expect(pair.value).toBe(defaultPair)

  fireEvent.change(exchange, { target: { value: 'gemini' } })
  expect(exchange.value).toBe('gemini')
  expect(pair.value).toBe('BTCUSD')

  const otherExchange = configured === 'coinbase' ? 'cryptocom' : 'coinbase'
  const otherPair = configured === 'coinbase' ? 'BTC_USD' : 'BTC-USDC'
  fireEvent.change(exchange, { target: { value: otherExchange } })
  expect(exchange.value).toBe(otherExchange)
  expect(pair.value).toBe(otherPair)

  fireEvent.click(screen.getByRole('button', { name: 'Create Fund' }))
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ exchange: otherExchange, pair: otherPair }))
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`/api/${otherExchange}/funds`, expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ pair: otherPair, productId: otherPair, totalAllocation: 5000, dryRun: true }),
  }))
})
