import { Clock } from '../icons'
import { parseExpiry } from '../../utils/parseExpiry.mjs'
import { formatCountdown } from '../../utils/countdown.mjs'

// Warning zone thresholds (must match signal-engine.js)
const WARNING_ZONE_H = 8
const NO_TRADE_ZONE_H = 6

function getTimeColor(hoursLeft) {
  if (hoursLeft > WARNING_ZONE_H) return { bg: 'bg-green-500', border: 'border-green-500/30', text: 'text-green-400', label: 'Safe' }
  if (hoursLeft >= NO_TRADE_ZONE_H) return { bg: 'bg-yellow-500', border: 'border-yellow-500/30', text: 'text-yellow-400', label: 'Caution' }
  return { bg: 'bg-red-500', border: 'border-red-500/30', text: 'text-red-300', label: 'Critical', pulse: true }
}

export default function TimeWarningBanner({ timeRemaining, expiry }) {
  if (!timeRemaining && !expiry) return null

  const expiryMs = parseExpiry(expiry)
  const msLeft = timeRemaining ?? (Number.isFinite(expiryMs) ? expiryMs - Date.now() : NaN)
  if (!Number.isFinite(msLeft)) return null
  if (msLeft <= 0) {
    return (
      <div className="rounded-lg border border-gray-700 bg-gray-800/50 p-3 flex items-center gap-3">
        <Clock size={16} className="text-gray-500" />
        <span className="text-sm text-gray-400">Contract has expired — signals are not expiry-gated until you set the contract you are trading in Contract Setup</span>
      </div>
    )
  }

  const hoursLeft = msLeft / 3600000
  // Progress bar: show time remaining relative to the 8h warning zone reference
  const MAX_DISPLAY_MS = WARNING_ZONE_H * 3600000
  const progressPct = Math.max(0, Math.min(100, (msLeft / MAX_DISPLAY_MS) * 100))
  const colors = getTimeColor(hoursLeft)

  return (
    <div className={`rounded-lg border ${colors.border} bg-gray-800/50 p-3`}>
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          <Clock size={16} className={colors.text} />
          <span className="text-sm font-medium text-white">Time Remaining</span>
          <span className={`px-1.5 py-0.5 text-xs rounded-sm ${colors.text} bg-gray-700`}>{colors.label}</span>
          {colors.pulse && <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />}
        </div>
        <span className={`text-lg font-mono font-bold ${colors.text}`}>
          {formatCountdown(msLeft, 'clock')}
        </span>
      </div>
      <div className="w-full bg-gray-700 rounded-full h-2">
        <div
          className={`${colors.bg} h-2 rounded-full transition-all duration-1000`}
          style={{ width: `${progressPct}%` }}
        />
      </div>
    </div>
  )
}
