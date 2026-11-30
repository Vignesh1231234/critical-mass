import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import PriceChart from '../src/components/updown/PriceChart'

const captured = vi.hoisted(() => ({ charts: [], cartesian: null, candleData: null }))

vi.mock('../src/components/charts/BTCPriceChart', () => ({
  default: (props) => {
    captured.charts.push(props)
    return <div data-testid={`chart-${props.defaultInterval}`} />
  },
}))
vi.mock('../src/hooks/useCandleData', () => ({
  DEFAULT_VIEWS: {},
  default: () => captured.candleData,
}))
vi.mock('../src/components/charts/primitives/CartesianChart', () => ({
  CartesianChart: (props) => {
    captured.cartesian = props
    return null
  },
}))

afterEach(() => {
  cleanup()
  captured.charts = []
  captured.cartesian = null
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const memoryStorage = () => {
  const values = new Map()
  return { values, getItem: key => (values.has(key) ? values.get(key) : null), setItem: (key, value) => values.set(key, String(value)) }
}

/** Latest props of each mounted chart, by interval. */
const latestCharts = () => {
  const byInterval = new Map()
  for (const props of captured.charts) byInterval.set(props.defaultInterval, props)
  return [...byInterval.values()]
}

describe('BTCPriceChart overlay', () => {
  it('overlay line uses last close per bucket and live price', async () => {
    const { default: BTCPriceChart } = await vi.importActual('../src/components/charts/BTCPriceChart')
    const bucket = (time, price) => ({ time, label: String(time), open: price, high: price, low: price, price, haOpen: price, haHigh: price, haLow: price, haClose: price })
    captured.candleData = {
      chartData: [bucket(0, 201), bucket(300_000, 202), bucket(600_000, 203)],
      overlayCloses: [
        { timestamp: 0, close: 101 }, { timestamp: 60_000, close: 102 }, { timestamp: 240_000, close: 103 },
        { timestamp: 300_000, close: 104 },
      ],
      view: '5m', setView: () => {}, isLoading: false, error: null, retry: () => {},
      viewConfig: { bucketMs: 300_000, indicatorTf: '5m', candleTf: '5m' }, views: {},
      interval: '5m', setInterval: () => {}, timeRange: '6h', setTimeRange: () => {}, availableRanges: [],
    }
    const overlay = { label: 'Coinbase', stroke: '#94a3b8', closes: [{ timestamp: 360_000, close: 105 }, { timestamp: 620_000, close: 108 }], livePrice: 109 }
    const { rerender } = render(<BTCPriceChart exchange="coinbase" chartType="heikinAshi" defaultInterval="5m" defaultRange="6h" overlay={overlay} />)

    expect(captured.cartesian.data.map(d => d.overlayPrice)).toEqual([103, 105, 109])
    const line = captured.cartesian.series.find(s => s.dataKey === 'overlayPrice')
    expect(line).toMatchObject({ stroke: '#94a3b8', connectNulls: true })
    expect(line.strokeWidth).toBeLessThanOrEqual(1)
    expect(captured.cartesian.tooltip.formatter(105, 'overlayPrice')[1]).toBe('Coinbase')

    // Without a live price the forming bucket takes its last close.
    rerender(<BTCPriceChart exchange="coinbase" chartType="heikinAshi" defaultInterval="5m" defaultRange="6h" overlay={{ ...overlay, livePrice: undefined }} />)
    expect(captured.cartesian.data.map(d => d.overlayPrice)).toEqual([103, 105, 108])

    rerender(<BTCPriceChart exchange="coinbase" chartType="heikinAshi" defaultInterval="5m" defaultRange="6h" />)
    expect(captured.cartesian.series.some(s => s.dataKey === 'overlayPrice')).toBe(false)
    expect(captured.cartesian.data.every(d => d.overlayPrice === undefined)).toBe(true)
  })
})

describe('PriceChart overlay toggle', () => {
  it('toggle hides overlay and persists', () => {
    const storage = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    let emit = null
    const subscribeTicks = (listener) => { emit = listener; return () => { emit = null } }
    render(<PriceChart priceSource="cryptocom" subscribeTicks={subscribeTicks} />)

    const toggle = screen.getByRole('button', { name: 'Show Coinbase' })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    const charts = latestCharts()
    expect(charts).toHaveLength(11)
    for (const props of charts) expect(props.overlay).toMatchObject({ label: 'Coinbase' })

    // The other venue's live tick reaches the forming bucket.
    act(() => emit({ price: 90_000, timestamp: Date.now(), priceSource: 'cryptocom', overlay: { source: 'coinbase', price: 89_994.4, at: Date.now() } }))
    for (const props of latestCharts()) expect(props.overlay.livePrice).toBe(89_994.4)

    fireEvent.click(toggle)
    for (const props of latestCharts()) expect(props.overlay).toBeUndefined()
    expect(storage.values.get('updown.showOverlay')).toBe('false')

    cleanup()
    captured.charts = []
    render(<PriceChart priceSource="cryptocom" subscribeTicks={subscribeTicks} />)
    expect(screen.getByRole('button', { name: 'Show Coinbase' }).getAttribute('aria-pressed')).toBe('false')
    for (const props of latestCharts()) expect(props.overlay).toBeUndefined()

    fireEvent.click(screen.getByRole('button', { name: 'Show Coinbase' }))
    expect(storage.values.get('updown.showOverlay')).toBe('true')
    for (const props of latestCharts()) expect(props.overlay).toMatchObject({ label: 'Coinbase' })
  })

  it('localStorage failure leaves overlay on', () => {
    const fail = () => { throw new Error('storage blocked') }
    vi.stubGlobal('localStorage', { getItem: fail, setItem: fail })
    render(<PriceChart priceSource="coinbase" />)

    const toggle = screen.getByRole('button', { name: 'Show Crypto.com index' })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    for (const props of latestCharts()) expect(props.overlay).toMatchObject({ label: 'Crypto.com index' })

    // A failed write still toggles for this session.
    fireEvent.click(toggle)
    for (const props of latestCharts()) expect(props.overlay).toBeUndefined()
  })
})
