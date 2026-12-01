import { useCallback, useEffect, useState } from 'react'
import Button from '../ui/Button'
import { apiGet, apiPut, describeMutationFailure } from '../../utils/apiClient'
import { PRICE_SOURCE_LABELS } from '../../constants/priceSources'
import { formatCurrencyIntl as formatCurrency } from '../charts/chartUtils'

const labelOf = (source) => PRICE_SOURCE_LABELS[source] ?? source

const archiveLine = ({ from, predictions, hitRate, perpRealizedPnl }) => {
  const hit = hitRate?.['5m']
  const pnl = Number(perpRealizedPnl) || 0
  return `Previous scorecard (${labelOf(from)}): ${predictions} predictions, 5m hit ${Number.isFinite(hit) ? `${Math.round(hit)}%` : '—'}, perp ${pnl < 0 ? '-' : '+'}${formatCurrency(Math.abs(pnl))}`
}

/**
 * Chooses UpDown's price source and reports what the choice left behind: the
 * paper-history mismatch hold, candle seeding, substituted minutes and the last archive.
 * A switch always passes through an inline confirm because it archives the paper history.
 */
export default function PriceSourceControl({ status, onSwitched }) {
  const [lastArchive, setLastArchive] = useState(null)
  const [pending, setPending] = useState(null)
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState(null)

  const { priceSource, stateSource, settingError, pauseReason, substitutesLastHour } = status ?? {}

  // The stamp changes when a switch (here or elsewhere) archives, so re-read then.
  useEffect(() => {
    let live = true
    apiGet('/api/updown/config').then(res => {
      if (live && res.ok) setLastArchive(res.data.lastArchive ?? null)
    })
    return () => { live = false }
  }, [priceSource, stateSource])

  const confirmSwitch = useCallback(async () => {
    setSwitching(true)
    setError(null)
    const res = await apiPut('/api/updown/config', { priceSource: pending })
    setSwitching(false)
    if (!res.ok) {
      setError(describeMutationFailure(res, 'Price source switch failed'))
      return
    }
    setPending(null)
    if (res.data.summary) setLastArchive(res.data.summary)
    onSwitched?.()
  }, [pending, onSwitched])

  const openConfirmation = (source) => {
    setError(null)
    setPending(source)
  }
  const choose = (source) => {
    if (source !== priceSource) openConfirmation(source)
  }
  const mismatch = pauseReason === 'source-mismatch' && priceSource && stateSource
  const seedingCandles = pauseReason === 'candles-not-seeded' && priceSource === 'cryptocom'

  return (
    <div className="bg-gray-800 rounded-lg p-4 space-y-2 text-sm">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-gray-400">Price source:</span>
        {Object.entries(PRICE_SOURCE_LABELS).map(([source, label]) => (
          <Button
            key={source}
            onClick={() => choose(source)}
            disabled={switching}
            aria-pressed={source === priceSource}
            className="aria-pressed:hover:bg-blue-700"
            variant={source === priceSource ? 'primary' : 'secondary'} size="compact" touchTarget="always"
          >
            {label}
          </Button>
        ))}
      </div>

      <div className={mismatch ? 'flex items-center gap-2 flex-wrap text-yellow-400' : 'sr-only'}>
        <span role="status">{mismatch && `Paper history is on ${labelOf(stateSource)}; the setting says ${labelOf(priceSource)}`}</span>
        {mismatch && (
          <Button onClick={() => openConfirmation(priceSource)} disabled={switching} variant="caution" size="compact" touchTarget="always">
            {`Archive and switch to ${labelOf(priceSource)}`}
          </Button>
        )}
      </div>
      {pauseReason === 'setting-unreadable' && (
        <div role="alert" className="text-red-400">
          <div>UpDown price source setting can&apos;t be read</div>
          {settingError && <div className="text-xs font-mono break-words">{settingError}</div>}
        </div>
      )}
      <div role="status" className={seedingCandles ? 'text-yellow-400' : 'sr-only'}>
        {seedingCandles && 'Seeding Crypto.com candles'}
      </div>
      {substitutesLastHour > 0 && (
        <div className="text-gray-400">{`${substitutesLastHour} of the last 60 minutes used BTC_USD in place of the index`}</div>
      )}

      {pending && (
        <div className="space-y-2 border border-gray-700 rounded-sm p-3">
          <div>{pending === stateSource
            ? `Switching back to ${labelOf(pending)} resumes its existing paper history; nothing is archived.`
            : `Switching archives the scorecard, perp paper book and signal history, then starts them fresh on ${labelOf(pending)}. Your trades, position, contract and app quotes are kept.`}</div>
          <div className="flex gap-2">
            <Button onClick={confirmSwitch} disabled={switching} variant="destructive" size="compact" touchTarget="always">
              {`Switch to ${labelOf(pending)}`}
            </Button>
            <Button onClick={() => setPending(null)} disabled={switching} variant="cancel" size="compact" touchTarget="always">
              Cancel
            </Button>
          </div>
        </div>
      )}
      {error && <div role="alert" className="text-red-400">{error}</div>}

      {lastArchive && <div className="text-xs text-gray-400">{archiveLine(lastArchive)}</div>}
    </div>
  )
}
