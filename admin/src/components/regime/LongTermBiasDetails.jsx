import React from 'react'

function AutoSizingDetails({ evaluation }) {
  let detail = 'Live Auto sizing status is unavailable.'
  if (evaluation) {
    detail = evaluation.active
      ? `Raw ×${evaluation.raw.toFixed(2)} · ${(evaluation.deployedRatio * 100).toFixed(1)}% of capital limit deployed`
      : 'Sizing stays neutral while Long-Term Bias is disabled or fresh data is unavailable.'
  }
  return (
    <div className="my-2 rounded-sm border border-gray-700 bg-gray-900/40 p-2 text-2xs text-gray-400">
      <div>{detail}</div>
      {evaluation?.active && evaluation.raw > 1 && (
        <div>Capital governor retains {(evaluation.governor * 100).toFixed(0)}% of the boost.</div>
      )}
    </div>
  )
}

export default function LongTermBiasDetails({ bias, autoEnabled, autoAggressiveness }) {
  const sizing = autoEnabled && <AutoSizingDetails evaluation={autoAggressiveness} />
  if (!bias?.ready) return sizing || null
  const c = bias.components || {}
  const coveragePct = bias.cache?.coveragePct || 0
  return (
    <>
      {sizing}
      {/* Component breakdown */}
      <div className="space-y-1 text-2xs">
        <div className="flex items-center justify-between">
          <span className="text-gray-400">Percentile of range ({(c.percentile?.weight * 100 || 0).toFixed(0)}%)</span>
          <span className="font-mono text-gray-300">{((c.percentile?.score || 0) * 100).toFixed(0)}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-gray-400">Drawdown from high ({(c.drawdown?.weight * 100 || 0).toFixed(0)}%)</span>
          <span className="font-mono text-gray-300">
            {((c.drawdown?.score || 0) * 100).toFixed(0)}
            <span className="text-gray-400 ml-1">(-{(c.drawdown?.drawdownPct || 0).toFixed(1)}%)</span>
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-gray-400">Z-score vs mean ({(c.zscore?.weight * 100 || 0).toFixed(0)}%)</span>
          <span className="font-mono text-gray-300">
            {((c.zscore?.score || 0) * 100).toFixed(0)}
            <span className="text-gray-400 ml-1">(σ {(c.zscore?.zscore || 0).toFixed(2)})</span>
          </span>
        </div>
      </div>

      <div className="text-2xs text-gray-400 mt-2 pt-2 border-t border-gray-700 flex items-center justify-between">
        <span>
          {bias.sampleSize || 0} / {bias.cache?.lookbackDays || 0}d
          <span className="text-gray-400 ml-1">({coveragePct.toFixed(0)}%)</span>
        </span>
        {bias.cache?.lastRefresh && (
          <span>refreshed {new Date(bias.cache.lastRefresh).toLocaleTimeString()}</span>
        )}
      </div>
    </>
  )
}
