import Button from '../ui/Button'
import { useState, useEffect, useCallback, useId } from 'react'
import { Link } from '../../lib/router'
import { ArrowLeft, RefreshCw } from '../icons'
import { CartesianChart } from '../charts/primitives/CartesianChart'
import { AXIS_TICK, GRID } from '../charts/chartUtils'
import { INDICATORS, INDICATOR_LABELS } from '../../../../shared/indicator-config.mjs'
import StatCard from '../StatCard'
import { TF_ORDER } from '../../utils/timeframes.mjs'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import useRealtimeRefresh from '../../hooks/useRealtimeRefresh'

const RANGES = [
  { label: '1d', days: 1 },
  { label: '3d', days: 3 },
  { label: '7d', days: 7 },
  { label: '30d', days: 30 },
]
const INDICATOR_COLORS = {
  rsi: '#fdba74', stochastic: '#67e8f9', macd: '#d8b4fe',
  bollinger: '#fde047', vwap: '#86efac', momentum: '#f9a8d4',
  obv: '#5eead4', williamsR: '#fda4af', cci: '#bef264',
}
const DEFAULT_TF_ORDER = [...TF_ORDER].reverse()

const TOOLTIP_STYLE = { backgroundColor: '#1f2937', border: '1px solid #374151', borderRadius: 8, fontSize: 12 }
const PERCENT_AXES = [{ domain: [0, 100], tick: AXIS_TICK }]
const HOUR_X_AXIS = { dataKey: 'hour', tick: AXIS_TICK, tickFormatter: formatHour }
const COIN_FLIP_LINE = [{ y: 50, stroke: '#6b7280', strokeDasharray: '4 4' }]
const LEGEND_STYLE = { fontSize: 11 }

function heatmapColor(accuracy) {
  if (accuracy == null) return 'bg-gray-700/50 text-gray-400'
  if (accuracy >= 60) return 'bg-green-900/60 text-green-300'
  if (accuracy >= 50) return 'bg-yellow-900/50 text-yellow-300'
  if (accuracy >= 45) return 'bg-orange-900/50 text-orange-300'
  return 'bg-red-900/50 text-red-300'
}

function formatHour(hour) {
  if (!hour) return ''
  // hour = "YYYY-MM-DDTHH"
  const parts = hour.split('T')
  if (parts.length < 2) return hour
  return `${parts[0].slice(5)} ${parts[1]}:00`
}

export default function ScorecardAnalysis() {
  const heatmapHeadingId = useId()
  const rangeId = useId()
  const [range, setRange] = useState(7)
  // The snapshot remembers which range it answers, so a range switch never
  // shows the previous range's numbers under the new selection.
  const [snapshot, setSnapshot] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  // Range switches, the poll and manual refreshes overlap; only the newest
  // read may commit, so a slow response for an older range cannot win.
  const [owner] = useState(createRequestOwner)

  const fetchData = useCallback(async () => {
    setLoading(true)
    const to = new Date()
    const from = new Date(to.getTime() - range * 86400000)
    const params = new URLSearchParams({
      from: from.toISOString().slice(0, 10),
      to: to.toISOString().slice(0, 10),
    })
    const { owned, data: json } = await owner.read(`/api/updown/scorecard-analysis?${params}`)
    if (!owned) return
    if (json) {
      setSnapshot({ range, data: json })
      setError(null)
    } else {
      setError('Could not load scorecard analysis.')
    }
    setLoading(false)
  }, [range, owner])

  useEffect(() => {
    setError(null)
  }, [fetchData, owner])
  // One read per range, then re-read when the scorecard changes (a paper fill
  // or signal), at most every 30 s, instead of polling every minute (#1880).
  useEffect(() => {
    fetchData()
    return () => owner.invalidate()
  }, [fetchData, owner])
  useRealtimeRefresh({
    events: ['updown:signal', 'updown:scorecard'],
    rooms: ['updown'],
    minIntervalMs: 30000,
    onRefresh: fetchData,
  })

  const data = snapshot?.range === range ? snapshot.data : null
  const s = data?.summary
  const indicatorCatalog = data?.catalog?.indicators
  const indicators = indicatorCatalog?.map(item => item.key) || INDICATORS
  const indicatorLabels = indicatorCatalog
    ? Object.fromEntries(indicatorCatalog.map(item => [item.key, item.label]))
    : INDICATOR_LABELS
  const timeframes = data?.catalog?.timeframes || DEFAULT_TF_ORDER
  const indicatorSeries = indicators.map(ind => ({ dataKey: ind, stroke: INDICATOR_COLORS[ind], strokeWidth: 1.5, connectNulls: true }))

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-3">
            <Link
              to="/updown"
              aria-label="Back to UpDown dashboard"
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-sm text-gray-400 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400 transition-colors"
            >
              <ArrowLeft size={18} />
            </Link>
            <div>
              <h1 className="text-lg font-bold">Scorecard Analysis</h1>
              <div className="text-xs text-gray-400">Perp-long paper book + directional accuracy</div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <div role="group" aria-labelledby={rangeId} className="flex items-center gap-2">
              <span id={rangeId} className="sr-only">Analysis date range</span>
              {RANGES.map(r => (
                <Button
                  key={r.days}
                  onClick={() => setRange(r.days)}
                  aria-pressed={range === r.days}
                  variant={range === r.days ? 'primary' : 'secondary'} size="compact-xs" className="font-medium"
                >
                  {r.label}
                </Button>
              ))}
            </div>
            <Button
              onClick={fetchData}
              disabled={loading}
              aria-label="Refresh scorecard analysis"
              variant="secondary" size="icon"
            >
              <RefreshCw size={14} aria-hidden="true" className={loading ? 'animate-spin' : ''} />
            </Button>
          </div>
        </div>
      </div>

      {error && data && (
        <div role="alert" className="flex items-center justify-between gap-2 text-sm text-red-400">
          <span>{error} Showing the last loaded analysis.</span>
          <Button onClick={fetchData} disabled={loading} variant="secondary" size="compact-xs" className="shrink-0">Retry</Button>
        </div>
      )}

      {error && !data && !loading ? (
        <div role="alert" className="bg-gray-800 rounded-lg p-8 border border-gray-700 text-center">
          <p className="text-red-400">{error}</p>
          <Button onClick={fetchData} variant="primary" size="md" className="mt-3">Retry</Button>
        </div>
      ) : !data ? (
        <div className="flex items-center justify-center h-48 text-gray-400">Loading analysis...</div>
      ) : !data.summary ? (
        <div className="bg-gray-800 rounded-lg p-8 border border-gray-700 text-center text-gray-400">
          No scorecard data found for this date range.
        </div>
      ) : (
        <>
          {/* Summary Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <StatCard
              label="Perp P&L"
              value={s.perpRealizedPnl != null
                ? s.perpRealizedPnl.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
                : null}
              subtext={data.perpAnalysis?.hasLegacyRealizedPnl ? 'Includes pre-cost history'
                : s.perpRounds ? `${s.perpRounds} closed rounds` : '0.01 BTC / Open or Add'}
            />
            <StatCard
              label="Perp Win Rate"
              value={s.perpWinRate != null ? `${s.perpWinRate}%` : null}
              subtext={data.perpAnalysis ? `${data.perpAnalysis.wins}W / ${data.perpAnalysis.losses}L` : null}
            />
            <StatCard
              label="Directional Accuracy"
              value={s.perpDirectionalAccuracy != null ? `${s.perpDirectionalAccuracy}%` : null}
              subtext={`${s.outcomes} options-style outcomes`}
            />
            <StatCard label="Predictions" value={s.predictions} />
            <StatCard
              label="Best Indicator"
              value={s.bestIndicator ? indicatorLabels[s.bestIndicator] || s.bestIndicator : null}
            />
          </div>

          {/* Accuracy Over Time */}
          {data.accuracyOverTime?.length > 0 && (
            <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
              <h2 className="text-sm font-semibold mb-3">Accuracy Over Time</h2>
              <div className="h-48">
                <CartesianChart
                  ariaLabel="Accuracy Over Time chart"
                  data={data.accuracyOverTime}
                  height="100%"
                  grid={GRID}
                  xAxis={HOUR_X_AXIS}
                  yAxes={PERCENT_AXES}
                  tooltip={{ contentStyle: TOOLTIP_STYLE, labelFormatter: formatHour, formatter: (v) => [`${v}%`, 'Accuracy'] }}
                  referenceLines={COIN_FLIP_LINE}
                  series={[{ type: 'area', dataKey: 'accuracy', stroke: '#3b82f6', fill: '#3b82f680', strokeWidth: 2 }]}
                />
              </div>
            </div>
          )}

          {/* Indicator × Timeframe Heatmap */}
          {data.heatmap && (
            <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
              <h2 id={heatmapHeadingId} className="text-sm font-semibold mb-3">Indicator × Timeframe Accuracy</h2>
              <div className="relative overflow-x-auto">
                <table aria-labelledby={heatmapHeadingId} className="w-full min-w-[600px] table-fixed border-separate border-spacing-1 text-xs">
                  <thead>
                    <tr>
                      <th scope="col" className="w-20"><span className="sr-only">Indicator</span></th>
                      {timeframes.map(tf => (
                        <th key={tf} scope="col" className="text-center text-gray-400 font-medium py-1">{tf}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {indicators.map(ind => (
                      <tr key={ind}>
                        <th scope="row" className="text-left text-gray-400 font-normal">{indicatorLabels[ind]}</th>
                        {timeframes.map(tf => {
                          const cell = data.heatmap[ind]?.[tf]
                          const hasSamples = cell?.total > 0
                          return (
                            <td
                              key={tf}
                              className={`text-center p-1.5 rounded-sm font-mono ${heatmapColor(cell?.accuracy)}`}
                              title={hasSamples ? `${cell.correct}/${cell.total}` : 'No data'}
                            >
                              {cell?.accuracy != null ? `${cell.accuracy.toFixed(0)}%` : <span aria-hidden="true">---</span>}
                              <span className="sr-only">{hasSamples ? ` (${cell.correct} of ${cell.total})` : 'No data'}</span>
                            </td>
                          )
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Indicator Accuracy Over Time */}
          {data.indicatorAccuracyOverTime?.length > 0 && (
            <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
              <h2 className="text-sm font-semibold mb-3">Indicator Accuracy Trends</h2>
              <div className="h-56">
                <CartesianChart
                  ariaLabel="Indicator Accuracy Trends chart"
                  data={data.indicatorAccuracyOverTime}
                  height="100%"
                  grid={GRID}
                  xAxis={HOUR_X_AXIS}
                  yAxes={PERCENT_AXES}
                  tooltip={{
                    contentStyle: TOOLTIP_STYLE,
                    labelFormatter: formatHour,
                    formatter: (v, name) => [v != null ? `${v}%` : '---', indicatorLabels[name] || name],
                  }}
                  legend={{ formatter: (value) => indicatorLabels[value] || value, wrapperStyle: LEGEND_STYLE }}
                  referenceLines={COIN_FLIP_LINE}
                  series={indicatorSeries}
                />
              </div>
            </div>
          )}

          {/* Weight Evolution */}
          {data.weightEvolution?.length > 0 && (
            <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
              <h2 className="text-sm font-semibold mb-3">Weight Evolution</h2>
              <div className="h-48">
                <CartesianChart
                  ariaLabel="Weight Evolution chart"
                  data={data.weightEvolution}
                  height="100%"
                  grid={GRID}
                  xAxis={{ dataKey: 'ts', tick: AXIS_TICK, tickFormatter: (v) => v?.slice(11, 16) || '' }}
                  yAxes={[{ tick: AXIS_TICK, domain: [0, 'auto'] }]}
                  tooltip={{
                    contentStyle: TOOLTIP_STYLE,
                    labelFormatter: (v) => v?.slice(0, 16)?.replace('T', ' ') || '',
                    formatter: (v, name) => [(v * 100).toFixed(1) + '%', indicatorLabels[name] || name],
                  }}
                  legend={{ formatter: (value) => indicatorLabels[value] || value, wrapperStyle: LEGEND_STYLE }}
                  series={indicatorSeries}
                />
              </div>
            </div>
          )}

          {/* Failure Patterns */}
          {data.failurePatterns?.length > 0 && (
            <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
              <h2 className="text-sm font-semibold mb-3">Failure Patterns</h2>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-gray-400 border-b border-gray-700">
                      <th scope="col" className="text-left py-2 pr-4">Indicators</th>
                      <th scope="col" className="text-right py-2 px-2">Failure Rate</th>
                      <th scope="col" className="text-right py-2 px-2">Failures</th>
                      <th scope="col" className="text-right py-2 pl-2">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.failurePatterns.map((p, i) => (
                      <tr key={i} className="border-b border-gray-700/50">
                        <td className="py-2 pr-4">
                          <div className="flex flex-wrap gap-1">
                            {p.indicators.map(ind => (
                              <span
                                key={ind}
                                className="px-1.5 py-0.5 rounded-sm text-xs font-medium text-gray-300"
                                style={{ backgroundColor: INDICATOR_COLORS[ind] && `${INDICATOR_COLORS[ind]}1f`, color: INDICATOR_COLORS[ind] }}
                              >
                                {indicatorLabels[ind] || ind}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="text-right py-2 px-2 font-mono text-red-400">{p.failureRate}%</td>
                        <td className="text-right py-2 px-2 font-mono text-gray-300">{p.failures}</td>
                        <td className="text-right py-2 pl-2 font-mono text-gray-400">{p.total}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
