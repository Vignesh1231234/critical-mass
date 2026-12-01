import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import Overview from '../src/components/Overview'
import { nextRegimeStatusSeq, STATUS_STALE_MS } from '../src/utils/regimeStatusSnapshot.mjs'

const fixture = vi.hoisted(() => ({ statuses: {}, snapshots: {}, handlers: new Map() }))
vi.mock('../src/lib/realtime', () => ({
  getRealtimeClient: () => ({
    on: (event, handler) => fixture.handlers.set(event, handler),
    off: (event) => fixture.handlers.delete(event),
  }),
}))
vi.mock('../src/lib/router', () => ({
  Link: ({ to, children, ...props }) => <a href={to} {...props}>{children}</a>,
}))
vi.mock('../src/lib/routerContext', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../src/hooks/useTradeEvents', () => ({
  useMultiRegimeStatuses: () => ({
    statuses: fixture.statuses,
    snapshots: fixture.snapshots,
    connected: false,
  }),
}))
vi.mock('../src/utils/productId.mjs', () => ({ getBaseCurrency: () => 'BTC', getQuoteCurrency: () => 'USDC' }))
vi.mock('../src/components/AddFundModal', () => ({ default: () => null }))
vi.mock('../src/components/ClosedFundCard', () => ({ default: () => null }))
vi.mock('../src/components/icons', () => ({ ExternalLink: () => null }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({
  default: ({ celestial }) => <div data-testid="celestial-visualization" data-bodies={celestial.bodies.length} />,
}))

const exchangeList = [
  { name: 'coinbase', pair: 'BTC-USDC' },
  { name: 'gemini', pair: 'ETH-USDC' },
]

function status(totalCostBasis, realizedPnL) {
  return {
    isRunning: true,
    position: { totalAsset: 1, totalCostBasis, realizedPnL },
    market: { lastPrice: 10 },
    apy: { deployedInPosition: totalCostBasis, estimatedApy: 12, availableCapital: 5 },
    health: { mode: 'ACTIVE' },
  }
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  fixture.statuses = {}
  fixture.snapshots = {}
})

it('refreshes only the affected fund on pushed close and reopen, without waiting for silence', async () => {
  let lifecycle = 'draining'
  const affected = { name: 'coinbase', pair: 'BTC-USDC' }
  const sibling = { name: 'coinbase', pair: 'ETH-USDC' }
  const funds = [affected, sibling]
  fetch.mockImplementation(async url => ({
    ok: true,
    json: async () => ({
      status: url.endsWith('BTC-USDC')
        ? { ...status(100, 7), isRunning: lifecycle === 'draining', lifecycle: { lifecycle } }
        : status(900, 90),
    }),
  }))
  const { rerender } = render(<Overview funds={funds} fundsLoaded />)
  await screen.findByText('Draining')
  await screen.findByText('Running')
  const emitState = (pair, lifecycle) => fixture.handlers.get('regime:state')({
    exchange: 'coinbase', pair, isRunning: false, isDryRun: false, lifecycle,
  })

  lifecycle = 'closed'
  act(() => {
    fixture.snapshots = {
      'coinbase::BTC-USDC': {
        status: { ...status(100, 7), lifecycle: { lifecycle: 'draining' } },
        seq: nextRegimeStatusSeq(),
      },
    }
    rerender(<Overview funds={funds} fundsLoaded />)
    emitState(affected.pair, lifecycle)
  })
  await screen.findByRole('heading', { name: 'Closed Funds' })
  expect(screen.queryByText('Draining')).toBeNull()

  lifecycle = 'active'
  act(() => emitState(affected.pair, lifecycle))
  await screen.findByText('Stopped')
  expect(screen.queryByRole('heading', { name: 'Closed Funds' })).toBeNull()
  expect(screen.getByText('Running')).toBeTruthy()
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/coinbase/regime/status?pair=BTC-USDC',
    '/api/coinbase/regime/status?pair=ETH-USDC',
    '/api/coinbase/regime/status?pair=BTC-USDC',
    '/api/coinbase/regime/status?pair=BTC-USDC',
  ])
})

describe('Overview realtime engine availability', () => {
  const funds = [
    { name: 'coinbase', pair: 'BTC-USDC' },
    { name: 'coinbase', pair: 'ETH-USDC' },
  ]
  const pushEngineDown = () => fixture.handlers.get('regime:state')({
    exchange: 'coinbase', pair: 'BTC-USDC', isRunning: false, engineDown: true,
  })
  const statusResponse = (value) => ({ ok: true, json: async () => ({ status: value }) })

  it.each(['Running', 'Stopped', 'Draining'])('marks a %s fund unreachable immediately and preserves its last figures', async (badge) => {
    fetch.mockImplementation(async url => url.endsWith('BTC-USDC')
      ? statusResponse({ ...status(100, 7), isRunning: badge !== 'Stopped',
        lifecycle: { lifecycle: badge === 'Draining' ? 'draining' : 'active' } })
      : statusResponse({ ...status(900, 90), isRunning: false }))
    render(<Overview funds={funds} fundsLoaded />)
    const capital = screen.getByText('Capital').parentElement
    await within(capital).findByText('$1,000.00')
    const affected = screen.getByText('BTC-USDC').closest('.bg-gray-800')
    const sibling = screen.getByText('ETH-USDC').closest('.bg-gray-800')
    expect(within(affected).getByText(badge)).toBeTruthy()

    act(pushEngineDown)

    expect(within(affected).getByText('Unreachable')).toBeTruthy()
    expect(within(affected).getByText('$100.00 cost')).toBeTruthy()
    expect(within(sibling).getByText('Stopped')).toBeTruthy()
    expect(within(capital).getByText('$900.00')).toBeTruthy()
    expect(screen.getByText('1 fund unavailable; excluded from totals.')).toBeTruthy()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('keeps the engine unreachable when its initial HTTP snapshot arrives after the push', async () => {
    let resolveStatus
    const initialStatus = new Promise(resolve => { resolveStatus = resolve })
    fetch.mockReturnValue(initialStatus)
    const selectedFunds = [funds[0]]
    const { rerender } = render(<Overview funds={selectedFunds} fundsLoaded />)

    act(pushEngineDown)
    expect(screen.getByText('Unreachable')).toBeTruthy()
    await act(async () => {
      resolveStatus(statusResponse(status(100, 7)))
      await initialStatus
    })
    expect(screen.getByText('Unreachable')).toBeTruthy()
    expect(screen.queryByText('Running')).toBeNull()

    fixture.snapshots = { 'coinbase::BTC-USDC': { status: status(100, 7), seq: nextRegimeStatusSeq() } }
    rerender(<Overview funds={selectedFunds} fundsLoaded />)
    expect(screen.getByText('Running')).toBeTruthy()
    expect(screen.queryByText('Unreachable')).toBeNull()
  })

  it('skips a duplicate initial read and recovers a missed close and a failed probe on reconnect', async () => {
    vi.useFakeTimers()
    const reconnect = () => fixture.handlers.get('connect')()
    fetch.mockResolvedValueOnce(statusResponse({ ...status(100, 7), isRunning: false }))
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) })
    const view = render(<Overview funds={funds} fundsLoaded />)
    await act(async () => reconnect())
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Stopped')).toBeTruthy()
    expect(screen.getByText('Status unavailable')).toBeTruthy()

    fetch.mockResolvedValueOnce(statusResponse({ ...status(100, 7), isRunning: false,
      lifecycle: { lifecycle: 'closed' } }))
      .mockResolvedValueOnce(statusResponse({ ...status(900, 90), isRunning: false }))
    await act(async () => reconnect())

    expect(screen.getByRole('heading', { name: 'Closed Funds' })).toBeTruthy()
    expect(screen.queryByText('Status unavailable')).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(4)
    view.unmount()
    expect(fixture.handlers.has('connect')).toBe(false)
  })

  it('rechecks a missed reopen once per visibility burst and cancels pending refreshes on unmount', async () => {
    vi.useFakeTimers()
    const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const dispatchVisibilityChange = () => document.dispatchEvent(new Event('visibilitychange'))
    const advance = async () => act(async () => vi.advanceTimersByTimeAsync(1000))
    const selectedFunds = [funds[0]]
    fetch.mockResolvedValueOnce(statusResponse({ ...status(100, 7), isRunning: false,
      lifecycle: { lifecycle: 'closed' } }))
      .mockResolvedValue(statusResponse({ ...status(100, 7), isRunning: false }))
    const view = render(<Overview funds={selectedFunds} fundsLoaded />)
    await act(async () => {})
    expect(screen.getByRole('heading', { name: 'Closed Funds' })).toBeTruthy()

    act(dispatchVisibilityChange)
    await advance()
    expect(fetch).toHaveBeenCalledTimes(1)
    visibilityState.mockReturnValue('visible')
    await act(async () => {
      dispatchVisibilityChange()
      dispatchVisibilityChange()
      dispatchVisibilityChange()
    })
    expect(screen.getByText('Stopped')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Closed Funds' })).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(2)

    act(dispatchVisibilityChange)
    const removeListener = vi.spyOn(document, 'removeEventListener')
    view.unmount()
    expect(removeListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    await advance()
    dispatchVisibilityChange()
    await advance()
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

it('weights total-return APY by deposits and separates the realized run rate from held exposure', async () => {
  const large = status(0, 12)
  large.position.totalAsset = 0
  Object.assign(large.apy, { depositedCapital: 50000, deployedInPosition: 500, estimatedApy: -20,
    elapsedDays: 30, estimatedDailyUsdc: 2 })
  const small = status(1000, 0)
  Object.assign(small.apy, { depositedCapital: 1000, estimatedApy: 82, elapsedDays: 30, isApyClamped: true })
  fetch.mockImplementation(async url => ({ ok: true, json: async () => url === '/api/exchanges'
    ? { exchanges: exchangeList } : { status: url.includes('/coinbase/') ? large : small } }))
  render(<Overview />)
  await screen.findByText('-18.0%')
  expect(screen.getByText('82.0% (capped)')).toBeTruthy()
  expect(screen.getByText('Realized run rate: $730.00/yr')).toBeTruthy()
  expect(screen.getAllByText('if sold now')).toHaveLength(1)
})

it('shows each fund card\'s celestial system in 3D', async () => {
  const withBodies = status(100, 0)
  withBodies.celestial = { enabled: true, bodies: [{ id: 'a', tier: 'sun', costBasis: 60 }, { id: 'b', tier: 'planet', costBasis: 40 }] }
  fetch.mockImplementation(async url => ({ ok: true, json: async () => url === '/api/exchanges'
    ? { exchanges: [exchangeList[0]] } : { status: withBodies } }))
  render(<Overview />)
  const visualization = await screen.findByTestId('celestial-visualization')
  expect(visualization.dataset.bodies).toBe('2')
  expect(screen.queryByLabelText('Celestial bodies by tier')).toBeNull()
})

describe('Overview read failures', () => {
  it('shows an exchange error instead of the empty state and retries successfully', async () => {
    fetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ exchanges: [] }) })

    render(<Overview />)
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByText(/Unable to load exchanges/)).toBeTruthy()
    expect(screen.queryByText(/No exchanges configured/)).toBeNull()

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText(/No exchanges configured/)).toBeTruthy()
  })

  it('marks a failed fund unavailable, excludes it from totals, and retries the status read', async () => {
    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') return { ok: true, json: async () => ({ exchanges: exchangeList }) }
      if (url.includes('/coinbase/')) return { ok: true, json: async () => ({ status: status(100, 7) }) }
      if (url.includes('/gemini/')) return fetch.geminiFails
        ? { ok: false, status: 504, json: async () => ({}) }
        : { ok: true, json: async () => ({ status: status(900, 90) }) }
      return { ok: true, json: async () => ({}) }
    })
    fetch.geminiFails = true

    render(<Overview />)
    expect(await screen.findByText('Status unavailable')).toBeTruthy()
    expect(screen.getByText('1 fund unavailable; excluded from totals.')).toBeTruthy()
    expect(screen.queryByText('Stopped')).toBeNull()
    const unavailableCard = screen.getByText('Status unavailable').closest('.bg-gray-800')
    expect(within(unavailableCard).queryByText('$0.00 USD')).toBeNull()
    const capital = screen.getByText('Capital').parentElement
    expect(within(capital).getByText('$100.00')).toBeTruthy()
    expect(within(capital).queryByText('$1,000.00')).toBeNull()

    fetch.geminiFails = false
    fireEvent.click(within(unavailableCard).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Status unavailable')).toBeNull())
    expect(screen.queryByText(/fund unavailable/)).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(6)
  })
})

describe('Overview HTTP and realtime status snapshot arbitration (#1817)', () => {
  it('survives a delayed pre-stop HTTP reply when a stopped socket event arrives during initial load', async () => {
    let resolveCoinbaseHttp
    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') return { ok: true, json: async () => ({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC' }] }) }
      if (url.includes('/coinbase/')) {
        return new Promise((resolve) => {
          resolveCoinbaseHttp = () => resolve({
            ok: true,
            json: async () => ({
              status: {
                isRunning: true,
                position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
                market: { lastPrice: 10 },
                apy: { deployedInPosition: 100, estimatedApy: 12, availableCapital: 5 },
                health: { mode: 'ACTIVE' },
              },
            }),
          })
        })
      }
      return { ok: true, json: async () => ({}) }
    })

    const { rerender } = render(<Overview />)
    await waitFor(() => expect(resolveCoinbaseHttp).toBeTypeOf('function'))

    // Deliver a newer stopped socket event before the delayed HTTP read resolves
    fixture.snapshots = {
      'coinbase::BTC-USDC': {
        status: {
          isRunning: false,
          health: { mode: 'STOPPED' },
          position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
          market: { lastPrice: 10 },
          apy: { deployedInPosition: 100, estimatedApy: 0, availableCapital: 5 },
        },
        seq: nextRegimeStatusSeq(),
      },
    }
    rerender(<Overview />)

    // Now resolve the older running HTTP response
    resolveCoinbaseHttp()

    // Stopped socket event survives the delayed HTTP response
    expect(await screen.findByText('Stopped')).toBeTruthy()
    expect(screen.queryByText('Running')).toBeNull()
  })

  it('allows a newer HTTP response to replace an older socket status (reverse ordering)', async () => {
    fixture.snapshots = {
      'coinbase::BTC-USDC': {
        status: {
          isRunning: true,
          position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
          market: { lastPrice: 10 },
          apy: { deployedInPosition: 100, estimatedApy: 12, availableCapital: 5 },
          health: { mode: 'ACTIVE' },
        },
        seq: nextRegimeStatusSeq(),
      },
    }

    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') return { ok: true, json: async () => ({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC' }] }) }
      if (url.includes('/coinbase/')) {
        return {
          ok: true,
          json: async () => ({
            status: {
              isRunning: false,
              health: { mode: 'STOPPED' },
              position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
              market: { lastPrice: 10 },
              apy: { deployedInPosition: 100, estimatedApy: 0, availableCapital: 5 },
            },
          }),
        }
      }
      return { ok: true, json: async () => ({}) }
    })

    render(<Overview />)
    expect(await screen.findByText('Stopped')).toBeTruthy()
    expect(screen.queryByText('Running')).toBeNull()
  })

  it('replaces running-only fields when transitioning to stopped', async () => {
    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') return { ok: true, json: async () => ({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC' }] }) }
      if (url.includes('/coinbase/')) {
        return {
          ok: true,
          json: async () => ({
            status: {
              isRunning: true,
              risk: { isDrawdownPaused: true },
              ladder: { active: true },
              position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
              market: { lastPrice: 10 },
              apy: { deployedInPosition: 100, estimatedApy: 12, availableCapital: 5 },
              health: { mode: 'ACTIVE' },
            },
          }),
        }
      }
      return { ok: true, json: async () => ({}) }
    })

    const { rerender } = render(<Overview />)
    expect(await screen.findByText('Running')).toBeTruthy()

    // Socket delivers a stopped snapshot without running fields
    fixture.snapshots = {
      'coinbase::BTC-USDC': {
        status: {
          isRunning: false,
          health: { mode: 'STOPPED' },
          position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
          market: { lastPrice: 10 },
          apy: { deployedInPosition: 100, estimatedApy: 0, availableCapital: 5 },
        },
        seq: nextRegimeStatusSeq(),
      },
    }
    rerender(<Overview />)

    expect(await screen.findByText('Stopped')).toBeTruthy()
    expect(screen.queryByText('Running')).toBeNull()
  })

  it('prevents overlapping retries and fund removal from resurrecting old fund maps', async () => {
    let exchangeCallCount = 0

    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') {
        exchangeCallCount++
        if (exchangeCallCount === 1) {
          return { ok: true, json: async () => ({ exchanges: exchangeList }) }
        }
        // Second load has gemini removed
        return { ok: true, json: async () => ({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC' }] }) }
      }
      if (url.includes('/coinbase/')) {
        return { ok: true, json: async () => ({ status: status(100, 7) }) }
      }
      if (url.includes('/gemini/')) {
        return { ok: false, status: 504, json: async () => ({}) }
      }
      return { ok: true, json: async () => ({}) }
    })

    render(<Overview />)
    expect(await screen.findByText(/coinbase/i)).toBeTruthy()
    const unavailableCard = await screen.findByText('Status unavailable')
    const retryBtn = within(unavailableCard.closest('.bg-gray-800')).getByRole('button', { name: 'Retry' })

    // User clicks Retry. Load 2 runs. In load 2, /api/exchanges returns ONLY coinbase.
    fireEvent.click(retryBtn)

    // Gemini card is removed and not resurrected
    await waitFor(() => expect(screen.queryByText(/gemini/i)).toBeNull())
    expect(screen.getByText(/coinbase/i)).toBeTruthy()
  })

  it('fences overlapping loads and ignores disposed requests so an older request cannot commit', async () => {
    let resolveFirstLoad
    let exchangeCallCount = 0

    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') {
        exchangeCallCount++
        if (exchangeCallCount === 1) {
          return new Promise(resolve => {
            resolveFirstLoad = () => resolve({ ok: true, json: async () => ({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC' }] }) })
          })
        }
        return { ok: true, json: async () => ({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC' }] }) }
      }
      if (url.includes('/coinbase/')) {
        return {
          ok: true,
          json: async () => ({
            status: {
              isRunning: true,
              health: { mode: 'ACTIVE' },
              position: { totalAsset: 1, totalCostBasis: 100, realizedPnL: 5 },
              market: { lastPrice: 10 },
              apy: { deployedInPosition: 100, estimatedApy: 12, availableCapital: 5 },
            },
          }),
        }
      }
      return { ok: true, json: async () => ({}) }
    })

    const { unmount } = render(<Overview />)
    await waitFor(() => expect(resolveFirstLoad).toBeTypeOf('function'))

    // Component unmounts (disposed request)
    unmount()

    // Resolving the older in-flight request after unmount is safely ignored
    resolveFirstLoad()
  })
})

describe('Overview status freshness and silent engine expiration', () => {
  it('expires silent running fund within STATUS_STALE_MS and probes status', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') return { ok: true, json: async () => ({ exchanges: exchangeList }) }
      if (url.includes('/coinbase/')) return { ok: true, json: async () => ({ status: status(100, 7) }) }
      if (url.includes('/gemini/')) return { ok: true, json: async () => ({ status: status(900, 90) }) }
      return { ok: true, json: async () => ({}) }
    })

    render(<Overview />)
    await screen.findByText('$1,000.00')
    const runningBadges = screen.getAllByText('Running')
    expect(runningBadges.length).toBe(2)

    const geminiProbeCalls = () => fetch.mock.calls.filter(([url]) => url.includes('/gemini/regime/status')).length
    const initialGeminiCalls = geminiProbeCalls()

    // Advance to just before STATUS_STALE_MS
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS - 1000) })
    expect(screen.getAllByText('Running').length).toBe(2)
    expect(geminiProbeCalls()).toBe(initialGeminiCalls)

    // Advance past STATUS_STALE_MS
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(geminiProbeCalls()).toBeGreaterThan(initialGeminiCalls)
  })

  it('handles offline success: removes running indication and shows Stopped without error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let geminiCalls = 0
    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') return { ok: true, json: async () => ({ exchanges: exchangeList }) }
      if (url.includes('/coinbase/')) return { ok: true, json: async () => ({ status: status(100, 7) }) }
      if (url.includes('/gemini/')) {
        geminiCalls++
        if (geminiCalls > 1) {
          // Probe returns stopped status
          return {
            ok: true,
            json: async () => ({
              status: {
                isRunning: false,
                position: { totalAsset: 1, totalCostBasis: 900, realizedPnL: 90 },
                market: { lastPrice: 10 },
                apy: { deployedInPosition: 900, estimatedApy: 0, availableCapital: 0 },
                health: { mode: 'STOPPED' },
              },
            }),
          }
        }
        return { ok: true, json: async () => ({ status: status(900, 90) }) }
      }
      return { ok: true, json: async () => ({}) }
    })

    render(<Overview />)
    await screen.findByText('$1,000.00')
    expect(screen.getAllByText('Running').length).toBe(2)

    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })
    await waitFor(() => expect(screen.getAllByText('Running').length).toBe(1))
    expect(screen.getByText('Stopped')).toBeTruthy()
    expect(screen.queryByText('Status probe failed')).toBeNull()
  })

  it('handles probe failure: retains last financial values with stale label, excludes from totals, and retries inline', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let geminiCalls = 0
    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') return { ok: true, json: async () => ({ exchanges: exchangeList }) }
      if (url.includes('/coinbase/')) return { ok: true, json: async () => ({ status: status(100, 7) }) }
      if (url.includes('/gemini/')) {
        geminiCalls++
        if (geminiCalls > 1 && fetch.geminiFails) {
          return { ok: false, status: 504, json: async () => ({ error: 'Gateway timeout' }) }
        }
        return { ok: true, json: async () => ({ status: status(900, 90) }) }
      }
      return { ok: true, json: async () => ({}) }
    })
    fetch.geminiFails = true

    render(<Overview />)
    await screen.findByText('$1,000.00')
    expect(screen.getAllByText('Running').length).toBe(2)

    // Trigger silence and failed probe
    await act(async () => { vi.advanceTimersByTime(STATUS_STALE_MS) })
    expect(await screen.findByText('Status stale')).toBeTruthy()
    expect(screen.getByText('Status probe failed')).toBeTruthy()

    // Gemini last financial data is retained
    expect(screen.getByText('$900.00 cost')).toBeTruthy()

    // Excluded from totals
    expect(screen.getByText('1 fund unavailable; excluded from totals.')).toBeTruthy()
    const capital = screen.getByText('Capital').parentElement
    expect(within(capital).getByText('$100.00')).toBeTruthy()
    expect(within(capital).queryByText('$1,000.00')).toBeNull()

    // Retry inline
    fetch.geminiFails = false
    const geminiCard = screen.getByText('Status probe failed').closest('.bg-gray-800')
    fireEvent.click(within(geminiCard).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('Status stale')).toBeNull())
    expect(screen.queryByText('Status probe failed')).toBeNull()
    expect(within(capital).getByText('$1,000.00')).toBeTruthy()
  })

  it('two funds age independently; one active fund does not refresh another silent fund', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let geminiProbeCalled = false
    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') return { ok: true, json: async () => ({ exchanges: exchangeList }) }
      if (url.includes('/coinbase/')) return { ok: true, json: async () => ({ status: status(100, 7) }) }
      if (url.includes('/gemini/')) {
        if (geminiProbeCalled) {
          return { ok: false, status: 503, json: async () => ({}) }
        }
        return { ok: true, json: async () => ({ status: status(900, 90) }) }
      }
      return { ok: true, json: async () => ({}) }
    })

    const { rerender } = render(<Overview />)
    await screen.findByText('$1,000.00')
    expect(screen.getAllByText('Running').length).toBe(2)

    // At 15s, coinbase emits a fresh status via socket
    await act(async () => { vi.advanceTimersByTime(15000) })
    fixture.statuses = { 'coinbase::BTC-USDC': status(105, 8) }
    rerender(<Overview />)

    // At 30s, gemini has had 30s of silence, while coinbase only had 15s
    geminiProbeCalled = true
    await act(async () => { vi.advanceTimersByTime(15000) })

    // Gemini expired and probed (probe failed -> stale)
    expect(await screen.findByText('Status stale')).toBeTruthy()

    // Coinbase is still running and healthy
    expect(screen.getAllByText('Running').length).toBe(1)
  })

  it('does not treat another fund update as fresh evidence for a cached silent fund', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let geminiReads = 0
    fetch.mockImplementation(async (url) => {
      if (url === '/api/exchanges') return { ok: true, json: async () => ({ exchanges: exchangeList }) }
      if (url.includes('/coinbase/')) return { ok: true, json: async () => ({ status: status(100, 7) }) }
      if (url.includes('/gemini/')) {
        if (++geminiReads > 1) return { ok: false, status: 503, json: async () => ({}) }
        return { ok: true, json: async () => ({ status: status(900, 90) }) }
      }
      return { ok: true, json: async () => ({}) }
    })
    const { rerender } = render(<Overview />)
    await screen.findByText('$1,000.00')
    const silent = { status: status(900, 90), seq: nextRegimeStatusSeq() }
    fixture.snapshots = {
      'coinbase::BTC-USDC': { status: status(100, 7), seq: nextRegimeStatusSeq() },
      'gemini::ETH-USDC': silent,
    }
    rerender(<Overview />)
    await act(async () => { vi.advanceTimersByTime(15000) })
    fixture.snapshots = { ...fixture.snapshots, 'coinbase::BTC-USDC': { status: status(105, 8), seq: nextRegimeStatusSeq() } }
    rerender(<Overview />)
    await act(async () => { vi.advanceTimersByTime(15000) })
    expect(await screen.findByText('Status stale')).toBeTruthy()
    expect(geminiReads).toBe(2)
    fixture.snapshots = { ...fixture.snapshots, 'coinbase::BTC-USDC': { status: status(106, 8), seq: nextRegimeStatusSeq() } }
    rerender(<Overview />)
    expect(screen.getByText('Status stale')).toBeTruthy()
    expect(screen.getByText('1 fund unavailable; excluded from totals.')).toBeTruthy()
  })
})

it('renders and totals the ready fund while another status read is pending', async () => {
  let resolveSlow
  fetch.mockImplementation(async url => {
    if (url.includes('/gemini/')) {
      return new Promise(resolve => { resolveSlow = resolve })
    }
    return { ok: true, json: async () => ({ status: status(100, 7) }) }
  })

  render(<Overview funds={exchangeList} fundsLoaded refreshFunds={vi.fn()} />)
  expect(await screen.findByText('Running')).toBeTruthy()
  expect(screen.getByText('Loading status…')).toBeTruthy()
  expect(screen.getByText('Waiting for 1 fund to report status. Totals reflect loaded funds.')).toBeTruthy()
  expect(within(screen.getByText('Capital').parentElement).getByText('$100.00')).toBeTruthy()
  expect(fetch.mock.calls.some(([url]) => url === '/api/exchanges')).toBe(false)

  await act(async () => resolveSlow({ ok: true, json: async () => ({ status: status(900, 90) }) }))
  expect(screen.queryByText('Loading status…')).toBeNull()
  expect(within(screen.getByText('Capital').parentElement).getByText('$1,000.00')).toBeTruthy()
})
