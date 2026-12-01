export const CONFIG_TOOLTIPS = {
  baseSize: 'Base quote-currency amount per buy order. In Auto mode, base size adjusts using completed cycles and fund equity.',
  kFactor: 'ATR multiplier controlling trigger sensitivity. Lower = more frequent trades on smaller moves. Higher = fewer trades, only on larger price swings',
  minInterval: 'Minimum wait time between consecutive buy orders to prevent over-trading during rapid price movement',
  maxInterval: 'Maximum time before placing another buy, even without a strong trigger signal',
  tpRange: 'Take-profit target range. Sell orders are placed within this band above cost basis. In Auto mode, the range adjusts using completed cycles and streaming volatility samples.',
  entryOffset: 'Basis points below mid-price for limit buy entry. Higher values target a deeper discount but may fill less often',
  cautionScale: 'Scales down order size during high-volatility regimes. Lower values = more cautious sizing when markets are volatile',
  trendScale: 'Size multiplier for buys while the micro regime is TREND (strong up or down moves). 0 = no buys in TREND.',
  maxCycleBuys: 'Maximum buy orders in a single accumulation cycle before the bot waits for corresponding sells to complete',
}

// Tooltip descriptions for the regime/entry status panels
export const REGIME_TOOLTIPS = {
  micro: (
    <>
      <div className="font-semibold text-gray-200 mb-1">Micro Regime</div>
      <div className="mb-1">Short-term market state derived from 1m ATR, realized volatility vs baseline, and VWAP distance.</div>
      <div><span className="text-green-400">HARVEST</span>: calm / mean-reverting → full sizing (1.0x). The <em>most aggressive</em> buy/sell cycling mode — &quot;harvest&quot; refers to harvesting micro cycles, NOT selling out.</div>
      <div><span className="text-yellow-400">CAUTION</span>: volatility expanding → sizing scaled by Caution Scale.</div>
      <div><span className="text-red-400">TREND</span>: strong directional move → entries blocked unless <code>Trend Scale &gt; 0</code>.</div>
    </>
  ),
  macro: (
    <>
      <div className="font-semibold text-gray-200 mb-1">Macro Regime</div>
      <div className="mb-1">Macro Regime uses 21h, 50h, and 200h hourly EMAs and a 20-day daily EMA. Long-Term Bias compares the current price with months or years of daily candle history.</div>
      <div><span className="text-blue-400">ACCUMULATION</span>: price stacked below EMAs. Defaults to 1.3x size, tighter TP, and a smaller offset.</div>
      <div><span className="text-gray-400">RANGING</span>: neutral → no modulation (1.0x / 1.0x / 1.0x).</div>
      <div><span className="text-green-400">MARKUP</span>: confirmed uptrend. Defaults to 0.7x size, wider TP, and a wider offset.</div>
      <div><span className="text-red-400">DECLINE</span>: confirmed downtrend. Defaults to 0.4x size, tighter TP, and a wider offset.</div>
      <div className="mt-1">Each fund can configure size, TP, and offset for Accumulation, Markup, and Decline. A size multiplier of 0 pauses new automatic entries.</div>
    </>
  ),
  entryStatus: (
    <>
      <div className="font-semibold text-gray-200 mb-1">Entry Status</div>
      <div>Gates that must pass for the bot to place a buy order:</div>
      <div className="mt-1">• <strong>Health</strong>: Ready / Safe / Paused / Stopped</div>
      <div>• <strong>Regime</strong>: in TREND, buys continue at Trend Scale × base size; a Trend Scale of 0 blocks them</div>
      <div>• <strong>Macro</strong>: applies the active mode’s sizing, take-profit, and entry-offset settings. A size multiplier of 0 pauses new automatic entries.</div>
      <div className="mt-1"><strong>Celestial bodies</strong> share one cap across all tiers. At the cap, new buy fills merge into an existing body, using the closest take-profit price when available.</div>
    </>
  ),
  entryMode: (
    <>
      <div className="font-semibold text-gray-200 mb-1">Entry Mode</div>
      <div><span className="text-gray-300">REACTIVE</span>: single buy order placed when the ATR trigger fires. Best for low-volatility / mean-reverting conditions.</div>
      <div className="mt-1"><span className="text-indigo-400">LADDER</span>: multiple pre-positioned buy orders descending from current price. Reactive mode can switch to Ladder only when Auto-Switch on Vol is enabled (off by default) and realized volatility reaches the configured multiple of its baseline (default 2.0x).</div>
    </>
  ),
}

export const LONG_TERM_BIAS_TOOLTIP = (
  <>
    <div className="font-semibold text-gray-200 mb-1">Long-Term Bias (Depression Score)</div>
    <div className="mb-1">Composite signal of how cheap an asset is relative to its trailing window.</div>
    <div>• <strong>Percentile of range</strong> (60% weight): position in trailing high/low. 1.0 = at the period low.</div>
    <div>• <strong>Drawdown</strong> (30%): % below trailing high. Maps 80% drawdown → 1.0.</div>
    <div>• <strong>Z-score</strong> (10%): standard deviations below the trailing mean.</div>
    <div className="mt-1">When a suggestion is available, click <em>Apply Suggested</em> to switch to the recommended aggressiveness preset.</div>
    <div className="mt-1">When enabled, <strong>Auto Aggressiveness</strong> uses fresh Long-Term Bias data to scale reactive and ladder entry sizes automatically. Its capital governor reduces the sizing boost as deployed capital approaches the limit.</div>
  </>
)
