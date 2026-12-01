import Button from '../ui/Button'
import { describeConfigSaveError } from '../../utils/configSaveError.mjs'
import { apiPut } from '../../utils/apiClient'
import LongTermBiasDetails from './LongTermBiasDetails'
import React, { useEffect, useRef, useState } from 'react'
import { detectAggressivenessLevel, computeAggressivenessParams, AGGRESSIVENESS_LEVEL_META } from './aggressiveness'
import { SUGGESTED_LEVEL_STYLES, CACHE_HEALTH_STYLES } from './regimeStyles'
import { ConfigTooltip } from './RegimeHelp'
import { LONG_TERM_BIAS_TOOLTIP } from './regimeTooltips'

export default function LongTermBiasPanel({ bias, autoAggressiveness, config, presets, exchange, pairQuery, onConfigUpdate, addToast }) {
  const [applying, setApplying] = useState(false)
  const seenAdvisories = useRef(new Set())
  const advisory = bias?.ready ? bias.advisory : null
  useEffect(() => {
    if (!advisory || !addToast || !exchange) return
    const current = detectAggressivenessLevel(config, presets)
    if (current !== advisory.currentLevel || bias.suggestedLevel !== advisory.suggestedLevel) return
    const key = `aggressiveness-advisory:${exchange}:${pairQuery || ''}:${advisory.id}`
    if (seenAdvisories.current.has(key)) return
    try { if (sessionStorage.getItem(key)) return } catch { /* storage may be disabled */ }
    seenAdvisories.current.add(key)
    try { sessionStorage.setItem(key, '1') } catch { /* in-memory dedup still applies */ }
    addToast({ type: 'info', title: 'Aggressiveness suggestion',
      message: `${exchange}${pairQuery ? ` ${new URLSearchParams(pairQuery).get('pair') || ''}` : ''}: Long-term bias suggests ${AGGRESSIVENESS_LEVEL_META[advisory.suggestedLevel]?.label || advisory.suggestedLevel} (stable for ${advisory.hours}h). Apply the suggestion manually to switch presets.` })
  }, [advisory, addToast, exchange, pairQuery, config, presets, bias?.suggestedLevel])
  const autoEnabled = autoAggressiveness?.enabled ?? (config?.autoAggressivenessEnabled === true)
  if (!bias && !autoEnabled) return null

  const currentLevel = detectAggressivenessLevel(config, presets)
  const suggested = bias?.suggestedLevel || 'conservative'
  const suggestedStyle = SUGGESTED_LEVEL_STYLES[suggested] || SUGGESTED_LEVEL_STYLES.conservative
  const divergent = currentLevel && currentLevel !== 'custom' && suggested !== currentLevel
  const canApply = !!(exchange && presets?.[suggested] && onConfigUpdate)
  const suggestedLabel = SUGGESTED_LEVEL_STYLES[suggested]?.label || suggested
  const currentLabel = currentLevel === 'custom'
    ? 'Custom'
    : (AGGRESSIVENESS_LEVEL_META[currentLevel]?.label || currentLevel)

  const handleApplySuggested = async () => {
    if (applying || !canApply) return
    setApplying(true)
    try {
      const params = computeAggressivenessParams(suggested, presets)
      const updates = { aggressiveness: suggested, ...params }
      const result = await apiPut(`/api/${exchange}/regime/config${pairQuery || ''}`, updates)
      if (result.status === 0) throw new Error(result.error || 'Network error')
      if (result.ok) {
        addToast?.({
          type: 'success',
          title: 'Aggressiveness applied',
          message: `${currentLabel} → ${suggestedLabel} (suggested by long-term bias)`,
        })
        onConfigUpdate()
      } else {
        const err = result.data ?? {}
        // persisted: saved to disk but not applied live — refetch so the saved level shows.
        addToast?.({
          type: err.persisted === true ? 'warning' : 'error',
          title: err.persisted === true ? 'Suggested level saved, not applied' : 'Could not apply suggested level',
          message: describeConfigSaveError(result.status, err).message,
        })
        if (err.persisted === true) onConfigUpdate()
      }
    } catch (err) {
      addToast?.({ type: 'error', title: 'Could not apply suggested level', message: describeConfigSaveError(null, err).message })
    } finally {
      setApplying(false)
    }
  }

  const cacheHealth = bias?.cache?.health || 'empty'
  const healthStyle = CACHE_HEALTH_STYLES[cacheHealth] || CACHE_HEALTH_STYLES.empty
  const modeBadge = (
    <span className={`px-1.5 py-0.5 rounded-sm text-2xs border ${autoEnabled ? 'bg-cyan-900/30 text-cyan-300 border-cyan-800' : 'bg-gray-900 text-gray-400 border-gray-700'}`}>
      {autoEnabled ? (autoAggressiveness ? `Auto ×${autoAggressiveness.multiplier.toFixed(2)}` : 'Auto') : 'Advisory'}
    </span>
  )

  if (!bias?.ready) {
    return (
      <div className="bg-gray-800 rounded-lg p-3 border border-gray-700">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-xs font-medium text-gray-400">
            Long-Term Bias<ConfigTooltip tip={LONG_TERM_BIAS_TOOLTIP} align="left" width="w-80" />
          </h3>
          <div className="flex items-center gap-1">
            {bias && (
              <span className={`px-1.5 py-0.5 rounded-sm text-2xs ${healthStyle.bg} ${healthStyle.text}`}>
                {healthStyle.label}
              </span>
            )}
            {modeBadge}
          </div>
        </div>
        {bias && (
          <div className="text-2xs text-gray-400">
            Need ≥30 daily candles. Currently have {bias.sampleSize || 0}.
            {bias.cache?.lastRefresh ? ` Last refresh ${new Date(bias.cache.lastRefresh).toLocaleTimeString()}.` : ' Refreshing...'}
          </div>
        )}
        <LongTermBiasDetails bias={bias} autoEnabled={autoEnabled} autoAggressiveness={autoAggressiveness} />
      </div>
    )
  }

  const scorePct = (bias.score * 100).toFixed(0)

  return (
    <div className={`bg-gray-800 rounded-lg p-3 border ${suggestedStyle.border}`}>
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-xs font-medium text-gray-400">
          Long-Term Bias<ConfigTooltip tip={LONG_TERM_BIAS_TOOLTIP} align="left" width="w-80" />
        </h3>
        <div className="flex items-center gap-1">
          <span className={`px-1.5 py-0.5 rounded-sm text-2xs ${healthStyle.bg} ${healthStyle.text}`}>
            {healthStyle.label}
          </span>
          {modeBadge}
        </div>
      </div>

      {/* Score bar */}
      <div className="mb-2">
        <div className="flex items-center justify-between text-2xs text-gray-400 mb-0.5">
          <span>Depression Score</span>
          <span className={`font-mono ${suggestedStyle.text}`}>{scorePct}/100</span>
        </div>
        <div className="h-2 bg-gray-900 rounded-sm overflow-hidden">
          <div
            className={`h-full ${suggestedStyle.bar} transition-all`}
            style={{ width: `${scorePct}%` }}
          />
        </div>
      </div>

      {/* Suggested vs current level */}
      <div className={`p-2 rounded-sm mb-2 ${suggestedStyle.bg} border ${suggestedStyle.border}`}>
        <div className="flex items-center justify-between text-xs">
          <span className="text-gray-400">Suggested</span>
          <span className={`font-semibold ${suggestedStyle.text}`}>{suggestedStyle.label}</span>
        </div>
        {currentLevel && (
          <div className="flex items-center justify-between text-2xs text-gray-400 mt-0.5">
            <span>Current</span>
            <span>
              {currentLabel}
              {divergent && <span className="ml-1 text-yellow-400">⚠ diverges</span>}
            </span>
          </div>
        )}
        {divergent && canApply && (
          <Button
            type="button"
            onClick={handleApplySuggested}
            disabled={applying}
            title={`Apply ${suggestedLabel} preset to ${exchange}`}
            variant="outline" size="micro" className={`mt-2 w-full font-medium border ${suggestedStyle.border} ${suggestedStyle.text}`}
          >
            {applying ? 'Applying…' : `Apply Suggested (${suggestedLabel})`}
          </Button>
        )}
      </div>

      <LongTermBiasDetails bias={bias} autoEnabled={autoEnabled} autoAggressiveness={autoAggressiveness} />
    </div>
  )
}
