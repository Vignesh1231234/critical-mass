import Button from './ui/Button'
import { TOUCH_TARGET } from './ui/touchTarget'
import { Fragment, useState, useCallback, useMemo, useRef, useEffect } from 'react'
import { formatCurrency, formatPrice, formatDateTime } from './charts/chartUtils'
import { pairQuery as buildPairQuery } from '../utils/api'
import { plural } from '../utils/plural.mjs'
import { apiGet, apiPost, describeMutationFailure as mutationError } from '../utils/apiClient'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'
import { runUnaccountedFillsScan, describeScanProgress } from '../utils/unaccountedFillsScan.mjs'
import { pnlColorClass, signedPrefix } from '../utils/pnlFormat.mjs'
import { useNotify } from './useToast'

const STATUS_COLORS = {
  sell_recorded: 'bg-blue-600/30 text-blue-400 border-blue-500/30',
  buy_pending: 'bg-yellow-600/30 text-yellow-400 border-yellow-500/30',
  buy_cancelled: 'bg-red-900/40 text-red-300 border-red-500/40',
  buy_recorded: 'bg-cyan-600/30 text-cyan-400 border-cyan-500/30',
  tp_pending: 'bg-orange-600/30 text-orange-400 border-orange-500/30',
  completed: 'bg-green-600/30 text-green-400 border-green-500/30',
  dismissed: 'bg-gray-600/30 text-gray-400 border-gray-500/30',
}

const STATUS_LABELS = {
  sell_recorded: 'Sell Recorded',
  buy_pending: 'Buy Pending',
  buy_cancelled: 'Recovery Cancelled',
  buy_recorded: 'Buy Recorded',
  tp_pending: 'TP Pending',
  buy_filled: 'Buy Filled',
  completed: 'Completed',
  dismissed: 'Dismissed',
}

// A sell-first recovery the operator still has to see through (issue #1034):
// its buy is live, or it left the book before covering the whole sell.
const isOutstandingRecovery = (trade) => trade.status === 'buy_pending' || trade.status === 'buy_cancelled'
const isPendingBodyImport = (trade) => trade.tradeType === 'buy_first' && trade.bodyIntent?.phase === 'pending'
const needsAttention = (trade) => isOutstandingRecovery(trade) || isPendingBodyImport(trade)
const canContinueRecovery = (trade) =>
  trade.tradeType === 'sell_first' && (trade.status === 'buy_cancelled' || trade.status === 'sell_recorded')

/** Quantity recovered by a sell-first trade's settled attempts. */
const recoveredSize = (trade) =>
  (trade.recoveryAttempts || []).filter(a => a.outcome).reduce((sum, a) => sum + (a.filledSize || 0), 0)

/**
 * Compute match suggestions for an order from the unaccounted list.
 * Returns opposite-side orders scored by match quality.
 */
const computeMatchSuggestions = (order, allOrders) => {
  const oppositeSide = order.side === 'buy' ? 'sell' : 'buy'
  const candidates = allOrders.filter(o => o.side === oppositeSide && o.orderId !== order.orderId)

  if (candidates.length === 0) return []

  const scored = candidates.map(c => {
    // Size similarity (40% weight)
    const maxSize = Math.max(order.totalBtc, c.totalBtc)
    const sizeSim = maxSize > 0 ? 1 - Math.abs(order.totalBtc - c.totalBtc) / maxSize : 0

    // Temporal proximity (30% weight) — closer in time is better
    const hoursDiff = Math.abs(new Date(order.time).getTime() - new Date(c.time).getTime()) / 3600000
    const timeSim = 1 / (1 + hoursDiff / 24)

    // Price relationship (20% weight) — buy < sell is preferred
    const buyPrice = order.side === 'buy' ? order.avgPrice : c.avgPrice
    const sellPrice = order.side === 'sell' ? order.avgPrice : c.avgPrice
    const priceScore = sellPrice > buyPrice ? 1 : 0.3

    // Spread (10% weight) — higher profit margin is better
    const spreadPct = buyPrice > 0 ? ((sellPrice - buyPrice) / buyPrice) * 100 : 0
    const spreadScore = Math.min(Math.max(spreadPct / 5, 0), 1) // 0-5% → 0-1

    const score = sizeSim * 0.4 + timeSim * 0.3 + priceScore * 0.2 + spreadScore * 0.1

    return { ...c, score, sizeSim, timeSim, spreadPct }
  })

  return scored.sort((a, b) => b.score - a.score).slice(0, 8)
}

function ManualTrades({ exchange = 'coinbase', pair }) {
  const [expanded, setExpanded] = useState(false)
  const [startDate, setStartDate] = useState('')
  const [unaccountedOrders, setUnaccountedOrders] = useState([])
  const [manualTrades, setManualTrades] = useState([])
  const [loading, setLoading] = useState(false)
  const [scanProgress, setScanProgress] = useState(null)
  const [tradesLoading, setTradesLoading] = useState(false)
  // Scan failures and form validation stay inline in the panel; import/dismiss results are toasts.
  const [error, setError] = useState(null)
  const notify = useNotify()

  // Import modal state
  const [importModal, setImportModal] = useState(null) // { order } or null
  const [importTab, setImportTab] = useState('orphan') // 'orphan' | 'pair'
  const [selectedMatch, setSelectedMatch] = useState(null) // paired order

  // Orphan sell fields (existing flow)
  const [importMode, setImportMode] = useState('place') // 'place' or 'link'
  const [recoveryBuyPrice, setRecoveryBuyPrice] = useState('')
  const [existingBuyOrderId, setExistingBuyOrderId] = useState('')

  // Orphan buy fields
  const [createBody, setCreateBody] = useState(true)

  // Shared
  const [importNote, setImportNote] = useState('')
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState(null)
  // Trade ids with a status check / recovery request in flight. Per trade, so
  // finishing one row's request never re-enables another row mid-request.
  const [checking, setChecking] = useState({})
  const [dismissing, setDismissing] = useState(null)
  const [tradesError, setTradesError] = useState(null)
  const [tradesLoaded, setTradesLoaded] = useState(false)
  // Per-trade outcome of the last check/retry this session: { [tradeId]: { error?, message? } }
  const [rowNotices, setRowNotices] = useState({})
  // Inline Retry recovery / Link replacement form: { tradeId, mode: 'retry'|'link', value } or null
  const [recoveryForm, setRecoveryForm] = useState(null)
  const [recovering, setRecovering] = useState({})
  const [resumingImport, setResumingImport] = useState(null)
  const resumeImportRef = useRef(null)
  const tradesGeneration = useRef(0)

  const pairQuery = buildPairQuery(pair)
  // Orders are labelled with this fund's own asset and quote currency, not a fixed BTC/USD.
  const baseCurrency = getBaseCurrency(pair)
  const quoteCurrency = getQuoteCurrency(pair)

  // Each fetch takes a generation; a newer fetch, a fund switch or unmount
  // supersedes it so a stale scan never commits its result (issue #966).
  const scanGeneration = useRef(0)
  useEffect(() => () => {
    scanGeneration.current += 1
    setLoading(false)
    setScanProgress(null)
  }, [exchange, pairQuery])

  const fetchUnaccounted = useCallback(async () => {
    if (!startDate) return
    const generation = ++scanGeneration.current
    const isCancelled = () => scanGeneration.current !== generation
    setLoading(true)
    setScanProgress(null)
    setError(null)
    // The engine runs the history scan as a job; this start/poll loop shows
    // progress and then the complete result or a genuine failure.
    const outcome = await runUnaccountedFillsScan({
      exchange,
      pairQuery,
      startDate,
      isCancelled,
      onProgress: (progress) => { if (!isCancelled()) setScanProgress(progress) },
    })
    if (outcome.status === 'cancelled' || isCancelled()) return
    if (outcome.status === 'complete') {
      setUnaccountedOrders(outcome.data.unaccountedOrders || [])
    } else {
      setError(outcome.error || 'Failed to fetch')
    }
    setScanProgress(null)
    setLoading(false)
  }, [exchange, pairQuery, startDate])

  const fetchManualTrades = useCallback(async () => {
    if (resumeImportRef.current) return null
    const generation = ++tradesGeneration.current
    const current = () => generation === tradesGeneration.current
    setTradesLoading(true)
    try {
      const result = await apiGet(`/api/${exchange}/regime/manual-trades${pairQuery}`)
      if (!current()) return null
      if (result.ok && Array.isArray(result.data.trades)) {
        setManualTrades(result.data.trades)
        setTradesLoaded(true)
        setTradesError(null)
        return result.data.trades
      }
      setTradesError(result.error || 'Failed to load manual trades')
    } finally {
      if (current()) setTradesLoading(false)
    }
    return null
  }, [exchange, pairQuery])

  // Load tracked trades with the page, not on first expand, so an outstanding
  // recovery is visible (and expanded) after a cold reload (issue #1034).
  useEffect(() => {
    let active = true
    fetchManualTrades().then((trades) => {
      if (active && (!trades || trades.some(needsAttention))) setExpanded(true)
    })
    return () => { active = false; tradesGeneration.current += 1 }
  }, [fetchManualTrades])

  const handleExpand = () => {
    const next = !expanded
    setExpanded(next)
    if (next) fetchManualTrades()
  }

  const openImportModal = (order) => {
    setImportError(null)
    setImportModal(order)
    setImportTab('orphan')
    setSelectedMatch(null)
    setImportNote('')
    setCreateBody(true)
    if (order.side === 'sell') {
      // Default to 3% below avg price, rounded to a precision appropriate for
      // the price magnitude. Math.floor() destroyed sub-dollar prices (CRO etc.)
      // to "0" → a $0 GTC limit buy, and even $2.50 → $2 (#111).
      const raw = order.avgPrice * 0.97
      const decimals = raw >= 100 ? 2 : raw >= 1 ? 4 : 6
      setRecoveryBuyPrice(raw > 0 ? raw.toFixed(decimals) : '')
      setImportMode('place')
    }
    setExistingBuyOrderId('')
  }

  // Match suggestions for the currently selected order
  const matchSuggestions = useMemo(() => {
    if (!importModal) return []
    return computeMatchSuggestions(importModal, unaccountedOrders)
  }, [importModal, unaccountedOrders])

  const toggleMatchSelection = (suggestion) => {
    setSelectedMatch(current => current?.orderId === suggestion.orderId ? null : suggestion)
  }

  // Handle orphan sell import (existing flow)
  const handleImportOrphanSell = async () => {
    if (!importModal) return
    const body = {
      sellOrderId: importModal.orderId,
      note: importNote,
    }
    if (importMode === 'place') {
      const price = parseFloat(recoveryBuyPrice)
      if (!Number.isFinite(price) || price <= 0) {
        setImportError('Recovery buy price must be a positive number')
        return
      }
      body.recoveryBuyPrice = price
    } else if (existingBuyOrderId) {
      body.existingBuyOrderId = existingBuyOrderId
    }

    setImporting(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/manual-trade${pairQuery}`, body)
      if (result.ok) {
        setImportModal(null)
        fetchManualTrades()
        setUnaccountedOrders(prev => prev.filter(o => o.orderId !== importModal.orderId))
      } else {
        notify('error', mutationError(result, 'Import failed'))
      }
    } finally {
      setImporting(false)
    }
  }

  // Handle orphan buy import
  const handleImportOrphanBuy = async () => {
    if (!importModal) return
    setImporting(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/manual-trade-buy${pairQuery}`, {
        buyOrderId: importModal.orderId,
        note: importNote,
        createBody,
      })
      if (result.ok) {
        setImportModal(null)
        fetchManualTrades()
        setUnaccountedOrders(prev => prev.filter(o => o.orderId !== importModal.orderId))
      } else {
        notify('error', mutationError(result, 'Import failed'))
      }
    } finally {
      setImporting(false)
    }
  }

  // Handle paired import
  const handleImportPaired = async () => {
    if (!importModal || !selectedMatch) return
    setImporting(true)
    try {
      const buyOrder = importModal.side === 'buy' ? importModal : selectedMatch
      const sellOrder = importModal.side === 'sell' ? importModal : selectedMatch

      const result = await apiPost(`/api/${exchange}/regime/manual-trade-pair${pairQuery}`, {
        buyOrderId: buyOrder.orderId,
        sellOrderId: sellOrder.orderId,
        note: importNote,
      })
      if (result.ok) {
        setImportModal(null)
        setSelectedMatch(null)
        fetchManualTrades()
        setUnaccountedOrders(prev =>
          prev.filter(o => o.orderId !== buyOrder.orderId && o.orderId !== sellOrder.orderId)
        )
      } else {
        notify('error', mutationError(result, 'Import failed'))
      }
    } finally {
      setImporting(false)
    }
  }

  const handleImport = () => {
    if (importTab === 'pair') return handleImportPaired()
    if (importModal?.side === 'buy') return handleImportOrphanBuy()
    return handleImportOrphanSell()
  }

  const setRowNotice = (tradeId, notice) => setRowNotices(prev => ({ ...prev, [tradeId]: notice }))

  const handleResumeImport = async (tradeId) => {
    if (resumeImportRef.current) return
    resumeImportRef.current = tradeId
    tradesGeneration.current += 1 // An older read must not resurrect a completed intent.
    setTradesLoading(false)
    setResumingImport(tradeId)
    setRowNotice(tradeId, null)
    let completed = false
    try {
      const result = await apiPost(`/api/${exchange}/regime/manual-trade/${encodeURIComponent(tradeId)}/resume${pairQuery}`)
      if (!result.ok || result.data.trade?.id !== tradeId) {
        throw new Error(result.ok ? 'Import recovery could not be confirmed' : mutationError(result, 'Import recovery could not be confirmed'))
      }
      const { trade: resumed } = result.data
      setManualTrades(prev => prev.map(trade => trade.id === tradeId ? resumed : trade))
      setRowNotice(tradeId, { message: 'Import completed. The recorded buy is linked to its body.' })
      completed = true
    } catch (err) {
      setRowNotice(tradeId, { error: `${err.message || 'Import recovery failed'}. Refresh status or retry this import.` })
    } finally {
      resumeImportRef.current = null
      setResumingImport(null)
    }
    // A status-read failure cannot turn an acknowledged import into a failed mutation.
    const trades = await fetchManualTrades()
    if (completed && !trades) {
      setRowNotice(tradeId, { message: 'Import completed, but status could not refresh. Reload to check the current state.' })
    }
  }

  const handleCheckStatus = async (tradeId) => {
    setChecking(prev => ({ ...prev, [tradeId]: true }))
    try {
      const result = await apiPost(`/api/${exchange}/regime/manual-trade/${tradeId}/check${pairQuery}`)
      setRowNotice(tradeId, result.ok
        ? { message: result.data.message || 'Status checked' }
        : { error: result.error || 'Status check failed' })
    } finally {
      setChecking(({ [tradeId]: _done, ...rest }) => rest)
    }
    fetchManualTrades()
  }

  const openRecoveryForm = (trade, mode) => {
    setRecoveryForm({ tradeId: trade.id, mode, value: '' })
    setRowNotice(trade.id, null)
  }

  const handleContinueRecovery = async () => {
    if (!recoveryForm) return
    const { tradeId, mode, value } = recoveryForm
    const body = mode === 'retry' ? { recoveryBuyPrice: parseFloat(value) } : { existingBuyOrderId: value.trim() }
    if (mode === 'retry' && !(body.recoveryBuyPrice > 0)) {
      setRowNotice(tradeId, { error: 'Recovery buy price must be a positive number' })
      return
    }
    setRecovering(prev => ({ ...prev, [tradeId]: true }))
    try {
      const result = await apiPost(`/api/${exchange}/regime/manual-trade/${tradeId}/retry${pairQuery}`, body)
      const data = result.data
      if (result.ok) {
        // Another row's form may have been opened while this request ran.
        setRecoveryForm(prev => (prev?.tradeId === tradeId ? null : prev))
        setRowNotice(tradeId, { message: data.placed
          ? `Placed recovery buy ${data.trade?.buyOrderId || ''}`.trim()
          : `Linked replacement buy ${data.trade?.buyOrderId || ''}`.trim() })
        fetchManualTrades()
      } else {
        setRowNotice(tradeId, { error: mutationError(result, 'Recovery failed') })
      }
    } finally {
      setRecovering(({ [tradeId]: _done, ...rest }) => rest)
    }
  }

  const handleDismiss = async (orderId) => {
    setDismissing(orderId)
    try {
      const result = await apiPost(`/api/${exchange}/regime/dismiss-fills${pairQuery}`, { orderIds: [orderId] })
      if (result.ok) {
        setUnaccountedOrders(prev => prev.filter(o => o.orderId !== orderId))
      } else {
        notify('error', `Could not dismiss order ${truncId(orderId)}: ${mutationError(result, 'request failed')}`)
      }
    } finally {
      setDismissing(null)
    }
  }

  const fmtDate = (ts) => ts ? formatDateTime(ts) : '-'
  const truncId = (id) => id ? id.slice(0, 8) + '...' : '-'

  // Determine import button disabled state and label
  const getImportButtonState = () => {
    if (importing) return { disabled: true, label: 'Importing...' }
    if (importTab === 'pair') {
      if (!selectedMatch) return { disabled: true, label: 'Select a match' }
      return { disabled: false, label: 'Import Pair' }
    }
    if (importModal?.side === 'buy') {
      return { disabled: false, label: createBody ? 'Import & Create Body' : 'Import Buy' }
    }
    // Sell orphan
    if (importMode === 'place' && !recoveryBuyPrice) return { disabled: true, label: 'Enter buy price' }
    if (importMode === 'link' && !existingBuyOrderId) return { disabled: true, label: 'Enter buy order ID' }
    return { disabled: false, label: importMode === 'place' ? 'Import & Place Buy' : 'Import & Link Buy' }
  }

  const importBtnState = importModal ? getImportButtonState() : { disabled: true, label: 'Import' }

  return (
    <div className="bg-gray-800 rounded-lg p-4">
      <h3 className="text-sm font-medium text-gray-300 mb-3 flex items-center gap-2">
        <button
          type="button"
          onClick={handleExpand}
          aria-expanded={expanded}
          aria-controls="manual-trades-content"
          className={`${TOUCH_TARGET} flex items-center gap-2 p-0 bg-transparent border-0 text-gray-300 hover:text-gray-100 transition-colors focus:outline-hidden focus:ring-2 focus:ring-purple-400 focus:ring-offset-2 focus:ring-offset-gray-800 rounded-sm`}
        >
          <span className={`transition-transform ${expanded ? 'rotate-90' : ''}`}>&#9654;</span>
          Manual Trades
        </button>
        {manualTrades.some(t => needsAttention(t) || t.status === 'tp_pending') && (
          <span className="w-2 h-2 bg-yellow-400 rounded-full animate-pulse" />
        )}
      </h3>

      {expanded && (
        <div id="manual-trades-content" className="space-y-4">
          {/* Unaccounted Fills Section */}
          <div className="bg-gray-900/40 rounded-lg p-3">
            <h4 className="text-xs font-medium text-purple-400 mb-2">Unaccounted Exchange Fills</h4>
            <div className="flex items-center gap-2 mb-3">
              <input
                aria-label="Start Date for Unaccounted Fills"
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="px-2 py-1 bg-gray-700 border border-gray-600 rounded-sm text-xs text-gray-300"
              />
              <Button
                onClick={fetchUnaccounted}
                disabled={loading || !startDate}
                variant="soft-purple" size="xs" className="font-medium"
              >
                {loading ? 'Fetching...' : 'Fetch'}
              </Button>
              {loading && (
                <span className="text-xs text-gray-400" role="status" aria-live="polite">{describeScanProgress(scanProgress)}</span>
              )}
              {unaccountedOrders.length > 0 && (
                <span className="text-xs text-gray-400">{plural(unaccountedOrders.length, 'unaccounted order')}</span>
              )}
            </div>

            {error && (
              <div className="mb-2 p-2 rounded-sm text-xs bg-red-900/30 border border-red-700/50 text-red-400">
                {error}
                <Button onClick={() => setError(null)} variant="quiet-danger" size="inline" className="ml-2">&times;</Button>
              </div>
            )}

            {unaccountedOrders.length > 0 && (
              <div className="overflow-x-auto max-h-64 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="sticky top-0 bg-gray-800">
                    <tr className="text-gray-400 text-left">
                      <th className="px-2 py-1">Order ID</th>
                      <th className="px-2 py-1">Side</th>
                      <th className="px-2 py-1 text-right">Size ({baseCurrency})</th>
                      <th className="px-2 py-1 text-right">Avg Price</th>
                      <th className="px-2 py-1 text-right">Total</th>
                      <th className="px-2 py-1">Time</th>
                      <th className="px-2 py-1">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {unaccountedOrders.map((order) => (
                      <tr key={order.orderId} className="border-t border-gray-700/50 hover:bg-gray-700/30">
                        <td className="px-2 py-1 font-mono text-gray-400">{truncId(order.orderId)}</td>
                        <td className={`px-2 py-1 font-medium ${order.side === 'sell' ? 'text-red-400' : 'text-green-400'}`}>
                          {order.side.toUpperCase()}
                        </td>
                        <td className="px-2 py-1 text-right text-gray-300">{order.totalBtc.toFixed(8)}</td>
                        <td className="px-2 py-1 text-right text-gray-300">{formatPrice(order.avgPrice)}</td>
                        <td className="px-2 py-1 text-right text-gray-300">{formatCurrency(order.totalUsdc)}</td>
                        <td className="px-2 py-1 text-gray-400">{fmtDate(order.time)}</td>
                        <td className="px-2 py-1 flex flex-wrap gap-2">
                          <Button
                            onClick={() => openImportModal(order)}
                            variant="soft-primary" size="xs" touchTarget="always" className="trade-history-touch-target"
                          >
                            Import
                          </Button>
                          <Button
                            onClick={() => handleDismiss(order.orderId)}
                            disabled={dismissing === order.orderId}
                            variant="soft-secondary" size="xs" touchTarget="always" className="trade-history-touch-target"
                          >
                            {dismissing === order.orderId ? '...' : 'Dismiss'}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Import Modal */}
          {importModal && (
            <div className="bg-gray-900/60 rounded-lg p-4 border border-purple-500/30">
              <h4 className="text-xs font-medium text-purple-400 mb-3">
                Import {importModal.side.toUpperCase()}: {truncId(importModal.orderId)}
              </h4>

              {/* Order summary */}
              <div className="grid grid-cols-3 gap-3 mb-3 text-xs">
                <div>
                  <span className="text-gray-400">Size:</span>
                  <span className="ml-1 text-gray-300">{importModal.totalBtc.toFixed(8)} {baseCurrency}</span>
                </div>
                <div>
                  <span className="text-gray-400">Price:</span>
                  <span className="ml-1 text-gray-300">{formatPrice(importModal.avgPrice)}</span>
                </div>
                <div>
                  <span className="text-gray-400">Total:</span>
                  <span className="ml-1 text-gray-300">{formatCurrency(importModal.totalUsdc)}</span>
                </div>
              </div>

              {/* Tab selector */}
              <div className="flex gap-2 mb-3">
                <Button
                  onClick={() => { setImportTab('orphan'); setSelectedMatch(null) }}
                  variant={importTab === 'orphan' ? 'soft-purple' : 'secondary'} size="xs"
                >
                  Import as Orphan
                </Button>
                <Button
                  onClick={() => setImportTab('pair')}
                  variant={importTab === 'pair' ? 'soft-purple' : 'secondary'} size="xs"
                >
                  Pair with Match
                  {matchSuggestions.length > 0 && (
                    <span className="ml-1 text-2xs opacity-60">({matchSuggestions.length})</span>
                  )}
                </Button>
              </div>

              {/* Orphan tab */}
              {importTab === 'orphan' && (
                <div>
                  {importModal.side === 'sell' ? (
                    <>
                      {/* Existing sell orphan flow */}
                      <div className="flex gap-2 mb-3">
                        <Button
                          onClick={() => setImportMode('place')}
                          variant={importMode === 'place' ? 'soft-purple' : 'secondary'} size="xs"
                        >
                          Place Recovery Buy
                        </Button>
                        <Button
                          onClick={() => setImportMode('link')}
                          variant={importMode === 'link' ? 'soft-purple' : 'secondary'} size="xs"
                        >
                          Link Existing Buy
                        </Button>
                      </div>

                      {importMode === 'place' ? (
                        <div className="mb-3">
                          <label htmlFor="recovery-buy-price" className="block text-2xs text-gray-400 mb-1">Recovery Buy Limit Price ({quoteCurrency})</label>
                          <input
                            id="recovery-buy-price"
                            type="number"
                            value={recoveryBuyPrice}
                            onChange={(e) => {
                              setRecoveryBuyPrice(e.target.value)
                              setImportError(null)
                            }}
                            aria-invalid={Boolean(importError)}
                            aria-describedby={importError ? 'manual-trade-import-error' : undefined}
                            placeholder={`Price per ${baseCurrency}`}
                            className="w-full px-2 py-1 bg-gray-700 border border-gray-600 rounded-sm text-xs text-gray-300"
                          />
                          <div className="text-2xs text-gray-400 mt-0.5">
                            Will place a good-till-cancelled limit buy for {importModal.totalBtc.toFixed(8)} {baseCurrency}
                          </div>
                        </div>
                      ) : (
                        <div className="mb-3">
                          <label htmlFor="existing-buy-order-id" className="block text-2xs text-gray-400 mb-1">Existing Buy Order ID</label>
                          <input
                            id="existing-buy-order-id"
                            type="text"
                            value={existingBuyOrderId}
                            onChange={(e) => setExistingBuyOrderId(e.target.value)}
                            placeholder="e.g. abc123-def456-..."
                            className="w-full px-2 py-1 bg-gray-700 border border-gray-600 rounded-sm text-xs text-gray-300 font-mono"
                          />
                        </div>
                      )}
                    </>
                  ) : (
                    /* Buy orphan flow */
                    <div className="mb-3">
                      <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={createBody}
                          onChange={(e) => setCreateBody(e.target.checked)}
                          className="rounded-sm border-gray-600 bg-gray-700"
                        />
                        Create celestial body for TP management
                      </label>
                      <div className="text-2xs text-gray-400 mt-1 ml-5">
                        {createBody
                          ? 'Engine will create a satellite body and place a take-profit sell order'
                          : 'Buy fills will be ingested into the ledger without TP management'}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Pair tab */}
              {importTab === 'pair' && (
                <div>
                  {matchSuggestions.length === 0 ? (
                    <p className="text-xs text-gray-400 mb-3">
                      No {importModal.side === 'buy' ? 'sell' : 'buy'} orders available to pair with.
                    </p>
                  ) : (
                    <div className="mb-3 max-h-48 overflow-y-auto overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead className="sticky top-0 bg-gray-800">
                          <tr className="text-gray-400 text-left">
                            <th scope="col" className="px-2 py-1"><span className="sr-only">Select</span></th>
                            <th scope="col" className="px-2 py-1">Order ID</th>
                            <th scope="col" className="px-2 py-1 text-right">Size ({baseCurrency})</th>
                            <th scope="col" className="px-2 py-1 text-right">Price</th>
                            <th scope="col" className="px-2 py-1 text-right">Total</th>
                            <th scope="col" className="px-2 py-1">Time</th>
                            <th scope="col" className="px-2 py-1 text-right">Match</th>
                          </tr>
                        </thead>
                        <tbody>
                          {matchSuggestions.map((s) => {
                            const isSelected = selectedMatch?.orderId === s.orderId
                            return (
                              <tr
                                key={s.orderId}
                                onClick={() => toggleMatchSelection(s)}
                                className={`border-t border-gray-700/50 cursor-pointer transition-colors ${
                                  isSelected
                                    ? 'bg-purple-600/20 border-l-2 border-l-purple-400'
                                    : 'hover:bg-gray-700/30'
                                }`}
                              >
                                <td className="px-2 py-1">
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="bare"
                                    touchTarget="always"
                                    aria-pressed={isSelected}
                                    aria-label={`${isSelected ? 'Deselect' : 'Select'} order ${s.orderId}`}
                                    onClick={(event) => {
                                      event.stopPropagation()
                                      toggleMatchSelection(s)
                                    }}
                                    className={`rounded-full focus:outline-hidden focus:ring-2 focus:ring-purple-400 focus:ring-offset-2 focus:ring-offset-gray-900 ${
                                      isSelected ? 'text-purple-400' : 'text-gray-400'
                                    }`}
                                  >
                                    <span aria-hidden="true" className={`w-3 h-3 rounded-full border inline-block ${
                                      isSelected ? 'bg-purple-400 border-purple-400' : 'border-gray-600'
                                    }`} />
                                  </Button>
                                </td>
                                <td className="px-2 py-1 font-mono text-gray-400">{truncId(s.orderId)}</td>
                                <td className="px-2 py-1 text-right text-gray-300">{s.totalBtc.toFixed(8)}</td>
                                <td className="px-2 py-1 text-right text-gray-300">{formatPrice(s.avgPrice)}</td>
                                <td className="px-2 py-1 text-right text-gray-300">{formatCurrency(s.totalUsdc)}</td>
                                <td className="px-2 py-1 text-gray-400">{fmtDate(s.time)}</td>
                                <td className="px-2 py-1 text-right">
                                  <div className="flex items-center justify-end gap-1">
                                    <div className="w-12 h-1.5 bg-gray-700 rounded-full overflow-hidden">
                                      <div
                                        className={`h-full rounded-full ${s.score > 0.7 ? 'bg-green-400' : s.score > 0.4 ? 'bg-yellow-400' : 'bg-red-400'}`}
                                        style={{ width: `${s.score * 100}%` }}
                                      />
                                    </div>
                                    <span className="text-2xs text-gray-400 w-8 text-right">
                                      {(s.score * 100).toFixed(0)}%
                                    </span>
                                  </div>
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {/* P&L preview when a match is selected */}
                  {selectedMatch && (
                    <div className="mb-3 p-2 rounded-sm bg-gray-800/50 border border-gray-700">
                      <div className="text-xs text-gray-400 flex items-center gap-3">
                        {(() => {
                          const buyPrice = importModal.side === 'buy' ? importModal.avgPrice : selectedMatch.avgPrice
                          const sellPrice = importModal.side === 'sell' ? importModal.avgPrice : selectedMatch.avgPrice
                          const size = Math.min(importModal.totalBtc, selectedMatch.totalBtc)
                          const pnl = (sellPrice - buyPrice) * size
                          return (
                            <>
                              <span>Buy @ {formatPrice(buyPrice)}</span>
                              <span className="text-gray-600">&rarr;</span>
                              <span>Sell @ {formatPrice(sellPrice)}</span>
                              <span className="text-gray-600">=</span>
                              <span className={`font-medium ${pnlColorClass(pnl)}`}>
                                {signedPrefix(pnl)}{formatCurrency(pnl)} P&L
                              </span>
                              {Math.abs(importModal.totalBtc - selectedMatch.totalBtc) > 0.000001 && (
                                <span className="text-2xs text-yellow-500">
                                  (size mismatch: {importModal.totalBtc.toFixed(8)} vs {selectedMatch.totalBtc.toFixed(8)})
                                </span>
                              )}
                            </>
                          )
                        })()}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Note field */}
              <div className="mb-3">
                <label htmlFor="import-note" className="block text-2xs text-gray-400 mb-1">Note (optional)</label>
                <input
                  id="import-note"
                  type="text"
                  maxLength={500}
                  value={importNote}
                  onChange={(e) => setImportNote(e.target.value)}
                  placeholder="e.g. Manual rebalancing"
                  className="w-full px-2 py-1 bg-gray-700 border border-gray-600 rounded-sm text-xs text-gray-300"
                />
              </div>

              {/* Action buttons */}
              {importError && importTab === 'orphan' && importMode === 'place' && (
                <p id="manual-trade-import-error" role="alert" className="mb-2 text-xs text-red-400">{importError}</p>
              )}
              <div className="flex gap-2">
                <Button
                  onClick={handleImport}
                  disabled={importBtnState.disabled}
                  variant="soft-purple" size="xs" className="font-medium"
                >
                  {importBtnState.label}
                </Button>
                <Button
                  onClick={() => setImportModal(null)}
                  variant="secondary" size="xs"
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}

          {/* Manual Trades List */}
          <div className="bg-gray-900/40 rounded-lg p-3">
            <h4 className="text-xs font-medium text-purple-400 mb-2 flex items-center gap-2">
              Tracked Manual Trades
              <Button
                onClick={fetchManualTrades}
                disabled={tradesLoading}
                variant="secondary" size="micro" className="ml-auto"
              >
                {tradesLoading ? '...' : 'Refresh'}
              </Button>
            </h4>

            {tradesError && (
              <p role="alert" className="mb-2 text-xs text-red-400">{tradesError}</p>
            )}
            {manualTrades.length === 0 ? (
              // Before a successful read the list is unknown, not empty.
              tradesLoaded
                ? <p className="text-xs text-gray-400">No manual trades tracked yet.</p>
                : !tradesError && <p className="text-xs text-gray-400">Loading manual trades...</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-gray-400 text-left">
                      <th className="px-2 py-1">Status</th>
                      <th className="px-2 py-1">Type</th>
                      <th className="px-2 py-1">Anchor</th>
                      <th className="px-2 py-1 text-right">Size ({baseCurrency})</th>
                      <th className="px-2 py-1 text-right">Buy Price</th>
                      <th className="px-2 py-1 text-right">Sell Price</th>
                      <th className="px-2 py-1 text-right">P&L</th>
                      <th className="px-2 py-1">Note</th>
                      <th className="px-2 py-1">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {manualTrades.map((trade) => {
                      const isBuyFirst = trade.tradeType === 'buy_first'
                      const isPaired = trade.tradeType === 'paired'
                      const anchorId = isBuyFirst ? trade.buyOrderId : trade.sellOrderId
                      const anchorSize = isBuyFirst ? trade.buySize : trade.sellSize
                      const note = typeof trade.note === 'string' ? trade.note : ''

                      const pnl = trade.status === 'completed' && trade.buyPrice && trade.sellPrice
                        ? (trade.sellPrice - trade.buyPrice) * (trade.sellSize || trade.buySize)
                        : null

                      const notice = rowNotices[trade.id] || (isOutstandingRecovery(trade) ? trade.lastCheck : null)
                      const formOpen = recoveryForm?.tradeId === trade.id
                      const showRecovery = trade.tradeType === 'sell_first' && (isOutstandingRecovery(trade) || formOpen)
                      const pendingImport = isPendingBodyImport(trade)
                      const recovered = recoveredSize(trade)

                      return (
                        <Fragment key={trade.id}>
                        <tr className="border-t border-gray-700/50 hover:bg-gray-700/30">
                          <td className="px-2 py-1">
                            <span className={`px-1.5 py-0.5 rounded-sm text-2xs border ${STATUS_COLORS[trade.status] || STATUS_COLORS.dismissed}`}>
                              {pendingImport ? 'Import unfinished' : STATUS_LABELS[trade.status] || trade.status}
                            </span>
                          </td>
                          <td className="px-2 py-1 text-2xs text-gray-400">
                            {isPaired ? 'Pair' : isBuyFirst ? 'Buy\u2192TP' : 'Sell\u2192Buy'}
                          </td>
                          <td className="px-2 py-1 font-mono text-gray-400">{truncId(anchorId)}</td>
                          <td className="px-2 py-1 text-right text-gray-300">{anchorSize?.toFixed(8)}</td>
                          <td className="px-2 py-1 text-right text-green-400">
                            {trade.buyPrice ? formatPrice(trade.buyPrice) : '-'}
                          </td>
                          <td className="px-2 py-1 text-right text-red-400">
                            {trade.sellPrice ? formatPrice(trade.sellPrice) : '-'}
                          </td>
                          <td className={`px-2 py-1 text-right font-medium ${pnl === null ? 'text-gray-400' : pnlColorClass(pnl)}`}>
                            {pnl !== null ? `${signedPrefix(pnl)}${formatCurrency(pnl)}` : '-'}
                          </td>
                          <td className="px-2 py-1 text-gray-400 max-w-[120px] truncate" title={note}>
                            {note || '-'}
                          </td>
                          <td className="px-2 py-1">
                            {pendingImport && (
                              <Button type="button" onClick={() => handleResumeImport(trade.id)}
                                disabled={Boolean(resumingImport)}
                                title={resumingImport && resumingImport !== trade.id ? 'Another import is being resumed' : 'Finish creating the body for this recorded buy'}
                                variant="soft-purple" size="xs" touchTarget="always">
                                {resumingImport === trade.id ? 'Resuming import...' : 'Resume import'}
                              </Button>
                            )}
                            {(trade.status === 'buy_pending' || trade.status === 'tp_pending') && (
                              <Button
                                onClick={() => handleCheckStatus(trade.id)}
                                disabled={checking[trade.id]}
                                variant="soft-warning" size="micro"
                              >
                                {checking[trade.id] ? 'Checking...' : 'Check Status'}
                              </Button>
                            )}
                            {canContinueRecovery(trade) && (
                              <span className="flex gap-1">
                                <Button
                                  type="button"
                                  onClick={() => openRecoveryForm(trade, 'retry')}
                                  variant="soft-purple" size="micro"
                                >
                                  Retry recovery
                                </Button>
                                <Button
                                  type="button"
                                  onClick={() => openRecoveryForm(trade, 'link')}
                                  variant="soft-primary" size="micro"
                                >
                                  Link replacement
                                </Button>
                              </span>
                            )}
                          </td>
                        </tr>
                        {(showRecovery || pendingImport || notice) && (
                          <tr className="bg-gray-900/30">
                            <td colSpan={9} className="px-2 pb-2 text-2xs text-gray-300">
                              {pendingImport && <p className="text-amber-300 break-all">
                                This buy was recorded, but its body import did not finish. Resume the existing import to finish linking or creating the body; this may place its take-profit sell.
                                {' '}Buy {trade.buyOrderId} &middot; body {trade.bodyIntent.bodyId}
                              </p>}
                              {showRecovery && (
                                <div>
                                  Recovered {recovered.toFixed(8)} of {(trade.sellSize || 0).toFixed(8)}
                                  {trade.buyOrderId && <> &middot; buy <span className="font-mono">{truncId(trade.buyOrderId)}</span></>}
                                  {(trade.recoveryAttempts?.length || 0) > 1 && <> &middot; {trade.recoveryAttempts.length} attempts</>}
                                </div>
                              )}
                              {notice?.error && <div role="alert" className="text-red-400">{notice.error}</div>}
                              {!notice?.error && notice?.message && <div role="status" className="text-gray-300">{notice.message}</div>}
                              {formOpen && (
                                <div className="mt-1 flex flex-wrap items-end gap-2">
                                  <div>
                                    <label htmlFor={`recovery-${trade.id}`} className="block text-gray-400 mb-0.5">
                                      {recoveryForm.mode === 'retry' ? `Recovery Buy Limit Price (${quoteCurrency})` : 'Replacement Buy Order ID'}
                                    </label>
                                    <input
                                      id={`recovery-${trade.id}`}
                                      type={recoveryForm.mode === 'retry' ? 'number' : 'text'}
                                      value={recoveryForm.value}
                                      onChange={(e) => setRecoveryForm(prev => ({ ...prev, value: e.target.value }))}
                                      className="px-2 py-1 bg-gray-700 border border-gray-600 rounded-sm text-xs text-gray-300 font-mono"
                                    />
                                  </div>
                                  <Button
                                    type="button"
                                    onClick={handleContinueRecovery}
                                    disabled={recovering[trade.id] || !recoveryForm.value.trim()}
                                    variant="soft-purple" size="xs" className="font-medium"
                                  >
                                    {recovering[trade.id] ? 'Submitting...' : recoveryForm.mode === 'retry' ? 'Place Recovery Buy' : 'Link Buy'}
                                  </Button>
                                  <Button
                                    type="button"
                                    onClick={() => setRecoveryForm(null)}
                                    variant="secondary" size="xs"
                                  >
                                    Cancel
                                  </Button>
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export default ManualTrades
