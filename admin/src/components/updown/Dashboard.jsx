import Button from '../ui/Button'
import ConfirmDialog from '../ui/ConfirmDialog'
import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { Link } from '../../lib/router'
import { Play, Square, RotateCcw, Volume2, VolumeX, BarChart3 } from '../icons'
import { useUpDownSocket } from '../../hooks/useUpDownSocket'

import PriceChart from './PriceChart'
import SecondChart from './SecondChart'
import ContractSetup from './ContractSetup'
import PositionTracker from './PositionTracker'
import SignalPanel from './SignalPanel'
import SignalBanner from './SignalBanner'
import TimeframeGrid from './TimeframeGrid'
import TradeHistory from './TradeHistory'
import useUpDip from '../../hooks/useUpDip'
import UpDipPanel from './UpDipPanel'
import ScorecardPanel from './ScorecardPanel'
import TimeWarningBanner from './TimeWarningBanner'
import PriceSourceControl from './PriceSourceControl'
import { parseExpiry } from '../../utils/parseExpiry.mjs'
import { isFreshTick } from './position-tracker-math'
import { labelHistoryActions } from '../../constants/signals'
import { PRICE_SOURCE_LABELS } from '../../constants/priceSources'
import { formatCurrencyIntl as formatCurrency } from '../charts/chartUtils'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import { apiPost, describeMutationFailure } from '../../utils/apiClient'
import useRealtimeRefresh from '../../hooks/useRealtimeRefresh'
import { useNotify } from '../useToast'

export default function UpDownDashboard() {
  const { connected, tick, subscribeTicks, indicators: rawIndicators, signal, scorecard: socketScorecard } = useUpDownSocket()
  // Flatten indicators.timeframes[tf].indicators into indicators[tf] for child components
  const indicators = useMemo(() => {
    if (!rawIndicators?.timeframes) return null
    const flat = {}
    for (const [tf, data] of Object.entries(rawIndicators.timeframes)) {
      flat[tf] = { ...data.indicators, score: data.score, scores: data.scores, candleCount: data.candleCount }
    }
    return flat
  }, [rawIndicators])
  const [status, setStatus] = useState(null)
  const upDip = useUpDip(Boolean(status))
  const [loading, setLoading] = useState(true)
  const [starting, setStarting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [restartError, setRestartError] = useState('')
  const [audioEnabled, setAudioEnabled] = useState(false)
  const notify = useNotify()
  const [statusError, setStatusError] = useState(null)
  const prevSignalRef = useRef(null)
  const [signalAnnotations, setSignalAnnotations] = useState([])
  const [fillAnnouncement, setFillAnnouncement] = useState(null)

  const seededRef = useRef(false)
  // Per-mount ownership fence for status reads (#508). The 10s poll overlaps the
  // initial load and the post-Start/Stop refresh; without sequencing a pre-action
  // poll could land last and restore Running after a successful Stop.
  const [statusOwner] = useState(createRequestOwner)

  const fetchStatus = useCallback(async () => {
    const { owned, data } = await statusOwner.read('/api/updown/status')
    // A superseded read commits nothing — not even the loading reset, so it can
    // never clear state belonging to a newer request.
    if (!owned) return
    if (!data) {
      setStatusError('Could not load UpDown status.')
    } else {
      setStatusError(null)
      setStatus(data)
      // Seed signal annotations from backend history on first load
      if (!seededRef.current && data.signalHistory?.length) {
        seededRef.current = true
        const history = labelHistoryActions(data.signalHistory)
          .filter(s => s.filled !== false && ['OPEN', 'ADD', 'CLOSE'].includes(s.action))
          .map(s => ({
            timestamp: s.timestamp,
            type: s.action,
            score: s.score ?? 0,
          }))
        setSignalAnnotations(prev => {
          const entries = new Map([...history, ...prev].map(entry => [`${entry.timestamp}:${entry.type}`, entry]))
          return [...entries.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-100)
        })
      }
    }
    setLoading(false)
  }, [statusOwner])

  // One read, then re-read on signals, paper fills, service changes, and saved
  // contract/position changes instead of every 10 s (#1880).
  useEffect(() => {
    fetchStatus()
    return () => statusOwner.invalidate()
  }, [fetchStatus, statusOwner])
  useRealtimeRefresh({
    events: ['updown:signal', 'updown:scorecard', 'updown:state', 'updown:changed'],
    rooms: ['updown'],
    minIntervalMs: 2000,
    onRefresh: fetchStatus,
  })

  // Track signal changes for chart annotations and fill alerts
  useEffect(() => {
    if (!signal?.type) return
    const eventKey = `${signal.timestamp}:${signal.type}:${signal.action}:${signal.filled}`
    if (eventKey === prevSignalRef.current) return
    prevSignalRef.current = eventKey

    const action = signal.action
    const isFillAction = signal.filled === true && ['OPEN', 'ADD', 'CLOSE'].includes(action)
    const isLegacyDirectional = !action && signal.type !== 'NEUTRAL' && signal.type !== 'NO_TRADE_ZONE'
    if (isFillAction || isLegacyDirectional) {
      setSignalAnnotations(prev => {
        const entry = { timestamp: signal.timestamp ?? Date.now(), type: action || signal.type, score: signal.score ?? 0 }
        if (prev.some(s => s.timestamp === entry.timestamp && s.type === entry.type)) return prev
        return [...prev, entry].slice(-100)
      })
    }

    if (isFillAction) setFillAnnouncement({ eventKey, action })

    // Audio alert for Open / Add / Close
    if (audioEnabled && isFillAction) {
      const ctx = new (window.AudioContext || window.webkitAudioContext)()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.frequency.value = action === 'CLOSE' ? 440 : 880
      gain.gain.value = 0.1
      osc.start()
      osc.stop(ctx.currentTime + 0.2)
      osc.onended = () => ctx.close()
    }
  }, [signal, audioEnabled])

  const handleStart = async () => {
    setStarting(true)
    // Any status read started before this action describes the pre-action
    // service; drop it so only the post-action refresh may commit (#508).
    statusOwner.invalidate()
    try {
      const res = await apiPost('/api/updown/start')
      if (!res.ok) throw new Error(describeMutationFailure(res, 'Failed to start'))
      await fetchStatus()
    } catch (err) {
      notify('error', err.message || 'Failed to start')
    } finally {
      setStarting(false)
    }
  }

  const handleStop = async () => {
    setStopping(true)
    statusOwner.invalidate()
    try {
      const res = await apiPost('/api/updown/stop')
      if (!res.ok) throw new Error(describeMutationFailure(res, 'Failed to stop'))
      await fetchStatus()
    } catch (err) {
      notify('error', err.message || 'Failed to stop')
    } finally {
      setStopping(false)
    }
  }

  const handleRestart = async () => {
    setRestartError('')
    setRestarting(true)
    try {
      const res = await apiPost('/api/updown/restart')
      if (!res.ok || res.data?.success !== true) {
        setRestartError(describeMutationFailure(res, 'Restart request failed'))
        return
      }
      setConfirmRestart(false)
      notify('info', 'Gateway restart requested — reconnecting shortly.')
    } catch (err) {
      setRestartError(err.message || 'Restart request failed')
    } finally {
      setRestarting(false)
    }
  }

  const isRunning = status?.running || false

  // Price freshness is derived at render time, and a stalled feed sends no
  // events, so re-render while running to flip the header to "Price stale".
  // Local clock only: no network traffic (#1880).
  const [, setClock] = useState(0)
  useEffect(() => {
    if (!isRunning) return undefined
    const timer = setInterval(() => setClock(n => n + 1), 2000)
    return () => clearInterval(timer)
  }, [isRunning])

  // Merge tick data with status for current price
  const now = Date.now()
  const tickFresh = isFreshTick(tick, now)
  const statusPriceFresh = status?.priceFresh === true && isFreshTick({
    price: status.lastPrice,
    timestamp: status.lastTickAt,
  }, now)
  const priceFresh = tickFresh || statusPriceFresh
  const currentPrice = tickFresh ? tick.price : (statusPriceFresh ? status.lastPrice : null)
  // The venue that priced currentPrice, and the other venue's gap to it (other − selected).
  const priceSourceLabel = PRICE_SOURCE_LABELS[tickFresh ? tick.priceSource : status?.priceSource]
  const otherVenue = tickFresh ? tick.overlay : status?.overlay
  const otherVenueGap = currentPrice && isFreshTick({ price: otherVenue?.price, timestamp: otherVenue?.at }, now)
    ? otherVenue.price - currentPrice : null
  // The charts wait for status to name the venue, and a switch remounts them so
  // their history reloads on the new one.
  const chartSource = Object.hasOwn(PRICE_SOURCE_LABELS, status?.priceSource ?? '') ? status.priceSource : null
  // A source hold keeps UpDown from cycling however fresh the price is.
  const sourceHeld = status?.pauseReason === 'source-mismatch' || status?.pauseReason === 'setting-unreadable'
  const dataLive = connected && isRunning && priceFresh && !sourceHeld
  const liveIndicators = isRunning && priceFresh ? rawIndicators : null
  // A tick can predate a saved contract or position, even when its price is
  // still fresh. Do not let its old countdown or P&L override the new status.
  const timeRemaining = tickFresh && tick?.contract?.expiry === status?.contract?.expiry
    ? tick?.timeRemaining : null

  // Time remaining for signal banner
  const expiryMs = parseExpiry(status?.contract?.expiry)
  const msLeft = timeRemaining ?? (Number.isFinite(expiryMs) ? expiryMs - Date.now() : NaN)

  // Keep this region mounted before status loads. A keyed child also lets
  // consecutive fills with the same action update the announcement.
  const fillLiveRegion = (
    <div aria-live="polite" aria-atomic="true" className="sr-only">
      {fillAnnouncement && <span key={fillAnnouncement.eventKey}>UpDown paper fill: {fillAnnouncement.action}</span>}
    </div>
  )

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        {fillLiveRegion}
        <h1 className="sr-only">UpDown BTC Perp Longs</h1>
        <div className="text-gray-400">Loading UpDown dashboard...</div>
      </div>
    )
  }

  // Without a status snapshot the engine state, contract and position are
  // unknown: never render them as a stopped engine with empty forms.
  if (!status) {
    return (
      <div className="bg-gray-800 rounded-lg p-8 text-center space-y-3">
        {fillLiveRegion}
        <h1 className="text-lg font-bold">UpDown BTC Perp Longs</h1>
        <div role="alert" className="text-red-400">{statusError || 'Could not load UpDown status.'}</div>
        <Button onClick={fetchStatus} variant="secondary" size="md" touchTarget="always">
          Retry
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {fillLiveRegion}
      {statusError && (
        <div role="alert" className="flex items-center justify-between gap-2 text-sm text-red-400">
          <span>{statusError} Showing the last loaded status.</span>
          <Button onClick={fetchStatus} variant="secondary" size="md" touchTarget="always" className="shrink-0">
            Retry
          </Button>
        </div>
      )}

      {/* Top Bar */}
      <div className="bg-gray-800 rounded-lg p-4">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div className="flex items-center gap-3">
            <div>
              <h1 className="text-lg font-bold">UpDown BTC Perp Longs</h1>
              <div className="text-xs text-gray-400">
                Open / Add / Hold / Close — 0.01 BTC perpetual contract per Open or Add
              </div>
            </div>
            <Link
              to="/updown/analysis"
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 px-2.5 py-1.5 bg-gray-700 hover:bg-gray-600 rounded-sm text-xs text-gray-300 hover:text-white transition-colors"
              title="Scorecard Analysis"
            >
              <BarChart3 size={14} />
              <span className="sr-only sm:not-sr-only">Analysis</span>
            </Link>
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            {/* BTC Price */}
            {currentPrice && (
              <span className="text-sm font-mono font-medium text-white">
                {`BTC ${formatCurrency(currentPrice)}${priceSourceLabel ? ` · ${priceSourceLabel}` : ''}`}
              </span>
            )}
            {otherVenueGap != null && PRICE_SOURCE_LABELS[otherVenue.source] && (
              <span className="text-xs font-mono text-gray-400" title="The other venue's price minus the selected venue's">
                {`${PRICE_SOURCE_LABELS[otherVenue.source]} ${otherVenueGap < 0 ? '−' : '+'}${formatCurrency(Math.abs(otherVenueGap))}`}
              </span>
            )}

            {/* Data health indicator */}
            <div className="flex items-center gap-1.5 text-xs">
              <span className={`w-2 h-2 rounded-full ${dataLive ? 'bg-green-500 animate-pulse' : 'bg-red-500'}`} />
              <span className={dataLive ? 'text-green-400' : 'text-red-400'}>
                {!connected ? 'Socket offline' : !isRunning ? 'Engine stopped' : sourceHeld ? 'Paused: price source' : !priceFresh ? 'Price stale' : 'Data live'}
              </span>
            </div>

            {/* Audio toggle */}
            <Button
              onClick={() => setAudioEnabled(!audioEnabled)}
              variant={audioEnabled ? 'primary' : 'secondary'} size="icon" touchTarget="always" className="shrink-0"
              title={audioEnabled ? 'Disable audio alerts' : 'Enable audio alerts'}
              aria-label={audioEnabled ? 'Disable audio alerts' : 'Enable audio alerts'}
            >
              {audioEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
            </Button>

            {/* Restart server */}
            <Button
              onClick={() => {
                setRestartError('')
                setConfirmRestart(true)
              }}
              variant="secondary" size="icon" touchTarget="always" className="shrink-0"
              title="Restart server (pm2)"
              aria-label="Restart server"
            >
              <RotateCcw size={14} />
            </Button>

            {/* Start/Stop */}
            {isRunning ? (
              <Button
                onClick={handleStop}
                disabled={stopping}
                variant="destructive" size="compact" touchTarget="always" className="shrink-0 font-medium gap-1.5"
              >
                <Square size={14} />
                {stopping ? '...' : 'Stop'}
              </Button>
            ) : (
              <Button
                onClick={handleStart}
                disabled={starting}
                variant="success" size="compact" touchTarget="always" className="shrink-0 font-medium gap-1.5"
              >
                <Play size={14} />
                {starting ? '...' : 'Start'}
              </Button>
            )}
          </div>
        </div>
      </div>

      {confirmRestart && (
        <ConfirmDialog
          title="Restart the gateway?"
          description="This restarts the Critical Mass gateway server (critical-mass) via PM2. Active dashboards will briefly disconnect."
          variant="danger"
          confirmLabel="Restart gateway"
          busyLabel="Restarting..."
          touchTarget="always"
          busy={restarting}
          error={restartError}
          onConfirm={handleRestart}
          onClose={() => setConfirmRestart(false)}
        />
      )}

      <PriceSourceControl status={status} onSwitched={fetchStatus} />

      <TimeWarningBanner timeRemaining={timeRemaining} expiry={status?.contract?.expiry} />

      {/* 3-column layout: TimeframeGrid/Signal/History + Price Chart + Scorecard/Setup/Position */}
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
        <div className="flex flex-col gap-4">
          <TimeframeGrid indicators={rawIndicators} tickMomentum={tick?.tickMomentum} />
          <SignalPanel signal={signal || status?.latestSignal} indicators={liveIndicators} position={status?.position} />
          <TradeHistory />
        </div>
        <div className="lg:col-span-2 flex flex-col gap-4">
          <SecondChart contract={status?.contract} held={upDip.data ? upDip.data.held ?? null : undefined} />
          {chartSource ? (
            <PriceChart
              key={chartSource}
              priceSource={chartSource}
              subscribeTicks={subscribeTicks}
              indicators={indicators}
              weeklyTrend={rawIndicators?.weeklyTrend}
              dailySMA={rawIndicators?.dailySMA}
              contract={status?.contract}
              signalAnnotations={signalAnnotations}
            />
          ) : (
            <div className="bg-gray-800 rounded-lg p-8 text-center text-sm text-gray-400">Charts load once the price source setting can be read.</div>
          )}
        </div>
        <div className="flex flex-col gap-4">
          <SignalBanner
            signal={signal || status?.latestSignal}
            indicators={liveIndicators}
            timeRemaining={msLeft}
            position={status?.position}
          />
          <ContractSetup initialContract={status?.contract} />
          <PositionTracker
            initialPosition={status?.position}
            currentPrice={currentPrice}
            priceFresh={priceFresh}
          />
          <UpDipPanel data={upDip.data} error={upDip.error} load={upDip.load} />
          <details className="bg-gray-800 rounded-lg border border-gray-700">
            <summary className="min-h-11 px-4 py-3 cursor-pointer text-sm font-semibold">Scorecard &amp; perp paper book</summary>
            <ScorecardPanel
              scorecard={socketScorecard || status?.scorecard}
              perp={rawIndicators?.perp || tick?.perp || status?.perp}
            />
          </details>
        </div>
      </div>

    </div>
  )
}
