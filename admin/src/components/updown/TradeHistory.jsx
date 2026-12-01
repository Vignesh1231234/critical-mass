import Button from '../ui/Button'
import { TOUCH_TARGET } from '../ui/touchTarget'
import { Fragment, useState, useEffect, useCallback, useId } from 'react'
import DestructiveConfirmation from '../DestructiveConfirmation'
import { plural } from '../../utils/plural.mjs'
import { History, Plus, Trash2, Edit3, Check, X, ArrowUp, ArrowDown, ChevronsDown } from '../icons'
import { useToast } from '../useToast'
import { runDashboardAction } from '../../utils/dashboardAction.mjs'
import { apiDelete, apiRequest } from '../../utils/apiClient'
import { completePagedItems } from '../../utils/pagedList.mjs'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import { parseTradeAmountExpression } from './tradeAmountExpression'
import { signedPrefix } from '../../utils/pnlFormat.mjs'
import { formatUsd } from '../../utils/format.mjs'

const fmt = (v) => formatUsd(v, { compact: true, decimals: 0 })

function fmtDate(d) {
  if (!d) return '---'
  // "Mar 9" instead of "2026-03-09"
  const dt = new Date(d + 'T00:00:00')
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

const kUsd = (v) => `${(v / 1000).toFixed(1)}k`
const EXIT_LABEL = { closed: 'closed', take_profit: 'TP', knocked_out: 'KO' }

function fmtTime(iso) {
  if (!iso) return '---'
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

// "63.6k–65.6k ×2 · TP" for app-imported trades; null for manual ones.
function contractLine(t) {
  const c = t.contract
  if (!c?.floor || !c?.ceiling) return null
  const parts = [`${kUsd(c.floor)}–${kUsd(c.ceiling)}`]
  if (t.contracts) parts[0] += ` ×${t.contracts}`
  if (t.exitType) parts.push(EXIT_LABEL[t.exitType] || t.exitType)
  return parts.join(' · ')
}

function isExpression(str) {
  return typeof str === 'string' && str.includes('+')
}

const INVALID_AMOUNT_MESSAGE = 'Enter a finite number or sum, such as 200+300.'

// "2026-01-02" in the browser's timezone, for the date input
function toLocalDate(dt) {
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

// "14:05" in the browser's timezone, for the time input
function toLocalTime(iso) {
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return ''
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`
}

export default function TradeHistory() {
  const dateId = useId()
  const costId = useId()
  const returnId = useId()
  const noteId = useId()
  const directionId = useId()
  const boughtId = useId()
  const costErrorId = useId()
  const returnErrorId = useId()
  const importedAmountsId = useId()
  const { addToast } = useToast()
  const [deleteTrade, setDeleteTrade] = useState(null)
  const [busy, setBusy] = useState(false)
  const [trades, setTrades] = useState([])
  const [summary, setSummary] = useState(null)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState(null)
  // The mount read and post-save/delete refreshes overlap; only the newest
  // read may commit, so an older list cannot replace a newer one.
  const [tradesOwner] = useState(createRequestOwner)
  const [showForm, setShowForm] = useState(false)
  const [editId, setEditId] = useState(null)
  const [editingImported, setEditingImported] = useState(false)
  const [form, setForm] = useState({ date: '', cost: '', returnAmount: '', note: '', direction: '', boughtTime: '' })
  const [validationErrors, setValidationErrors] = useState({})
  const [expandedId, setExpandedId] = useState(null)
  const parsedCost = parseTradeAmountExpression(form.cost)
  const parsedReturnAmount = parseTradeAmountExpression(form.returnAmount)

  // A failed read keeps the last good list and reports the failure, so an
  // outage is never shown as "No trades recorded yet".
  const fetchTrades = useCallback(async () => {
    const { token, signal, data } = await tradesOwner.read('/api/updown/trades')
    if (!tradesOwner.owns(token)) return
    if (data?.success && Array.isArray(data.items)) {
      let items
      try {
        items = await completePagedItems('/api/updown/trades', data, { signal })
      } catch {
        if (tradesOwner.owns(token)) setLoadError('Could not load trade history.')
        return
      }
      if (!tradesOwner.owns(token)) return
      setTrades(items)
      setSummary(data.summary ?? null)
      setLoaded(true)
      setLoadError(null)
    } else {
      setLoadError(data?.error || 'Could not load trade history.')
    }
  }, [tradesOwner])

  useEffect(() => {
    fetchTrades()
    return () => tradesOwner.invalidate()
  }, [fetchTrades, tradesOwner])

  const resetForm = () => {
    // Local calendar date: "Bought at" is a local time on this date, and the
    // UTC date is already tomorrow on a US evening.
    setForm({ date: toLocalDate(new Date()), cost: '', returnAmount: '', note: '', direction: '', boughtTime: '' })
    setShowForm(false)
    setEditId(null)
    setEditingImported(false)
    setValidationErrors({})
  }

  const updateAmount = (field, value) => {
    setForm(current => ({ ...current, [field]: value }))
    setValidationErrors(current => ({ ...current, [field]: undefined }))
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (busy) return
    const errors = {
      cost: Number.isNaN(parsedCost) ? INVALID_AMOUNT_MESSAGE : undefined,
      returnAmount: Number.isNaN(parsedReturnAmount) ? INVALID_AMOUNT_MESSAGE : undefined,
    }
    if (!editingImported && (errors.cost || errors.returnAmount)) {
      setValidationErrors(errors)
      return
    }
    const payload = {
      date: form.date,
      ...(!editingImported && { cost: parsedCost, returnAmount: parsedReturnAmount }),
      note: form.note,
      direction: form.direction || undefined,
      // Local date + time the option was bought; lets the server record the
      // chart price at the real entry instead of at log time.
      boughtAt: form.date && form.boughtTime ? new Date(`${form.date}T${form.boughtTime}`).toISOString() : undefined,
    }

    await runDashboardAction({
      setBusy,
      addToast,
      failureTitle: editId != null ? 'Update trade failed' : 'Save trade failed',
      failureMessage: 'Unable to save trade. Please try again.',
      request: () => (editId != null
        ? apiRequest('PUT', `/api/updown/trades/${editId}`, { body: payload, allowEmpty: true })
        : apiRequest('POST', '/api/updown/trades', { body: payload, allowEmpty: true })),
      onSuccess: () => {
        resetForm()
        return fetchTrades()
      },
    })
  }

  const handleEdit = (trade) => {
    if (busy) return
    setForm({
      date: trade.date || '',
      cost: trade.cost?.toString() || '',
      returnAmount: trade.returnAmount?.toString() || '',
      note: trade.note || '',
      direction: trade.direction || '',
      boughtTime: trade.entryTimeSource === 'operator' && trade.entryTime ? toLocalTime(trade.entryTime) : '',
    })
    setEditId(trade.id)
    setEditingImported(trade.source === 'app-order-history')
    setShowForm(true)
    setValidationErrors({})
  }

  const handleDelete = async (id) => {
    if (busy) return
    return runDashboardAction({
      setBusy,
      addToast,
      failureTitle: 'Delete trade failed',
      failureMessage: 'Unable to delete trade. Please try again.',
      request: () => apiDelete(`/api/updown/trades/${id}`, { allowEmpty: true }),
      onSuccess: fetchTrades,
    })
  }

  const pnlColor = (v) => v > 0 ? 'text-green-400' : v < 0 ? 'text-red-400' : 'text-gray-400'
  const winRate = summary?.count > 0 ? ((summary.wins / summary.count) * 100).toFixed(0) : 0

  return (
    <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
      {deleteTrade && (
        <DestructiveConfirmation title="Delete trade?" confirmLabel="Delete trade" onClose={() => setDeleteTrade(null)} onConfirm={async () => { if (!await handleDelete(deleteTrade.id)) throw new Error('Unable to delete trade. Please try again.') }}>
          Trade from {deleteTrade.date} ({deleteTrade.direction || 'unspecified direction'}, cost {new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(deleteTrade.cost)}) will be permanently deleted from UpDown history. This cannot be undone.
        </DestructiveConfirmation>
      )}
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <History size={16} className="text-emerald-400" />
          <h2 className="text-sm font-semibold">Trade History</h2>
          {summary && (
            <span className="text-xs text-gray-400">{plural(summary.count, "trade")}</span>
          )}
        </div>
        <Button
          disabled={busy}
          onClick={() => { resetForm(); setShowForm(!showForm || editId != null) }}
          variant="success" size="xs" touchTarget="always" className="gap-1"
        >
          <Plus size={12} /> Add Trade
        </Button>
      </div>

      {/* P&L Summary */}
      {summary && (<>
        <div className="grid grid-cols-2 gap-1.5 mb-2 text-xs">
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-2xs">P&L</div>
            <div className={`font-mono font-semibold ${pnlColor(summary.totalPnl)}`}>
              {signedPrefix(summary.totalPnl)}{fmt(summary.totalPnl)}
            </div>
          </div>
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-2xs">Win Rate</div>
            <div className="font-mono font-medium text-white">
              {winRate}% <span className="text-gray-400 text-2xs">{summary.wins}W/{summary.losses}L</span>
            </div>
          </div>
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-2xs">Cost</div>
            <div className="font-mono font-medium text-white">{fmt(summary.totalCost)}</div>
          </div>
          <div className="bg-gray-900 rounded-sm px-2 py-1">
            <div className="text-gray-400 text-2xs">Return</div>
            <div className="font-mono font-medium text-white">{fmt(summary.totalReturn)}</div>
          </div>
        </div>
        {summary.totalFees > 0 && (
          <div className="text-2xs text-gray-400 mb-2">
            Fees {formatUsd(summary.totalFees)} across {plural(summary.appSourcedCount, 'app-imported trade')}
          </div>
        )}
        {(summary.upCount > 0 || summary.downCount > 0) && (
          <div className="grid grid-cols-2 gap-2 mb-3 text-xs">
            <div className="bg-gray-900 rounded-sm px-2 py-1.5 flex items-center gap-1.5">
              <ArrowUp size={12} className="text-green-400" />
              <div>
                <span className="text-gray-400">Up: </span>
                <span className="font-mono text-white">{summary.upWinRate != null ? `${summary.upWinRate}%` : '---'}</span>
                <span className="text-gray-400 ml-1">({summary.upCount})</span>
              </div>
            </div>
            <div className="bg-gray-900 rounded-sm px-2 py-1.5 flex items-center gap-1.5">
              <ArrowDown size={12} className="text-red-400" />
              <div>
                <span className="text-gray-400">Down: </span>
                <span className="font-mono text-white">{summary.downWinRate != null ? `${summary.downWinRate}%` : '---'}</span>
                <span className="text-gray-400 ml-1">({summary.downCount})</span>
              </div>
            </div>
          </div>
        )}
      </>)}

      {/* Add/Edit Form */}
      {showForm && (
        <form onSubmit={handleSubmit} className="bg-gray-900 border border-gray-700 rounded-lg p-3 mb-3 space-y-2">
          <div className="text-xs font-medium text-emerald-400 mb-1">
            {editId != null ? 'Edit Trade' : 'New Trade'}
          </div>
          <div>
            <label htmlFor={dateId} className="text-2xs text-gray-400 block mb-0.5">Date</label>
            <input
              id={dateId}
              disabled={busy}
              type="date"
              value={form.date}
              onChange={e => setForm({ ...form, date: e.target.value })}
              className="w-full min-w-0 bg-gray-800 border border-gray-700 rounded-sm px-2 py-1 text-xs text-white focus:outline-hidden focus:border-emerald-500 focus-visible:ring-2 focus-visible:ring-emerald-400"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor={costId} className="text-2xs text-gray-400 block mb-0.5">Cost (Open)</label>
              <input
                id={costId}
                disabled={busy}
                readOnly={editingImported}
                type="text"
                inputMode="decimal"
                value={form.cost}
                onChange={e => updateAmount('cost', e.target.value)}
                placeholder={editingImported ? undefined : '200+300'}
                required={!editingImported}
                aria-invalid={Boolean(validationErrors.cost)}
                aria-describedby={editingImported ? importedAmountsId : validationErrors.cost ? costErrorId : undefined}
                className={`w-full bg-gray-800 border rounded-sm px-2 py-1 text-xs text-white placeholder-gray-400 focus:outline-hidden ${validationErrors.cost ? 'border-red-500 focus:border-red-500 focus-visible:ring-2 focus-visible:ring-red-400' : 'border-gray-700 focus:border-emerald-500 focus-visible:ring-2 focus-visible:ring-emerald-400'}`}
              />
              {validationErrors.cost && (
                <div id={costErrorId} role="alert" className="text-2xs text-red-400 mt-0.5">{validationErrors.cost}</div>
              )}
              {isExpression(form.cost) && !Number.isNaN(parsedCost) && (
                <div className="text-2xs text-emerald-400 mt-0.5">= {fmt(parsedCost)}</div>
              )}
            </div>
            <div>
              <label htmlFor={returnId} className="text-2xs text-gray-400 block mb-0.5">Return (Close)</label>
              <input
                id={returnId}
                disabled={busy}
                readOnly={editingImported}
                type="text"
                inputMode="decimal"
                value={form.returnAmount}
                onChange={e => updateAmount('returnAmount', e.target.value)}
                placeholder={editingImported ? undefined : '300+350'}
                required={!editingImported}
                aria-invalid={Boolean(validationErrors.returnAmount)}
                aria-describedby={editingImported ? importedAmountsId : validationErrors.returnAmount ? returnErrorId : undefined}
                className={`w-full bg-gray-800 border rounded-sm px-2 py-1 text-xs text-white placeholder-gray-400 focus:outline-hidden ${validationErrors.returnAmount ? 'border-red-500 focus:border-red-500 focus-visible:ring-2 focus-visible:ring-red-400' : 'border-gray-700 focus:border-emerald-500 focus-visible:ring-2 focus-visible:ring-emerald-400'}`}
              />
              {validationErrors.returnAmount && (
                <div id={returnErrorId} role="alert" className="text-2xs text-red-400 mt-0.5">{validationErrors.returnAmount}</div>
              )}
              {isExpression(form.returnAmount) && !Number.isNaN(parsedReturnAmount) && (
                <div className="text-2xs text-emerald-400 mt-0.5">= {fmt(parsedReturnAmount)}</div>
              )}
            </div>
          </div>
          {editingImported && (
            <p id={importedAmountsId} className="text-2xs text-gray-400">
              Amounts come from app fills. Re-import to change them.
            </p>
          )}
          <div>
            <label htmlFor={boughtId} className="text-2xs text-gray-400 block mb-0.5">Bought at (optional — teaches the dip-buy detector your entry)</label>
            <input
              id={boughtId}
              disabled={busy}
              type="time"
              value={form.boughtTime}
              onChange={e => setForm({ ...form, boughtTime: e.target.value })}
              className="w-full bg-gray-800 border border-gray-700 rounded-sm px-2 py-1 text-xs text-white focus:outline-hidden focus:border-emerald-500 focus-visible:ring-2 focus-visible:ring-emerald-400"
            />
          </div>
          <div>
            <span id={directionId} className="text-2xs text-gray-400 block mb-0.5">Direction</span>
            <div role="group" aria-labelledby={directionId} className="flex gap-1">
              {['', 'up', 'down'].map(d => (
                <Button
                  disabled={busy}
                  key={d}
                  type="button"
                  onClick={() => setForm({ ...form, direction: d })}
                  aria-pressed={form.direction === d}
                  variant={form.direction === d ? (d === 'up' ? 'success' : d === 'down' ? 'destructive' : 'secondary') : 'ghost'} size="xs" className="flex-1"
                >
                  {d === '' ? 'Auto' : d === 'up' ? 'Up' : 'Down'}
                </Button>
              ))}
            </div>
          </div>
          <div>
            <label htmlFor={noteId} className="text-2xs text-gray-400 block mb-0.5">Note (optional)</label>
            <input
              id={noteId}
              disabled={busy}
              type="text"
              value={form.note}
              onChange={e => setForm({ ...form, note: e.target.value })}
              placeholder="e.g. Up $500 range, hit target"
              className="w-full bg-gray-800 border border-gray-700 rounded-sm px-2 py-1 text-xs text-white placeholder-gray-400 focus:outline-hidden focus:border-emerald-500 focus-visible:ring-2 focus-visible:ring-emerald-400"
            />
          </div>
          {form.cost && form.returnAmount && !Number.isNaN(parsedCost) && !Number.isNaN(parsedReturnAmount) && (
            <div className="text-xs">
              <span className="text-gray-400">P&L: </span>
              <span className={pnlColor(parsedReturnAmount - parsedCost)}>
                {fmt(parsedReturnAmount - parsedCost)}
              </span>
            </div>
          )}
          <div className="flex gap-2">
            <Button
              disabled={busy}
              type="submit"
              variant="success" size="xs" touchTarget="always" className="flex-1 font-medium gap-1"
            >
              <Check size={12} /> {editId != null ? 'Update' : 'Save'}
            </Button>
            <Button
              disabled={busy}
              type="button"
              onClick={resetForm}
              variant="secondary" size="xs" touchTarget="always" className="flex-1 font-medium gap-1"
            >
              <X size={12} /> Cancel
            </Button>
          </div>
        </form>
      )}

      {loadError && (
        <div role="alert" className="flex items-center justify-between gap-2 mb-2 text-xs text-red-400">
          <span>{loaded ? `${loadError} Showing the last loaded trades.` : loadError}</span>
          <Button disabled={busy} onClick={fetchTrades} variant="secondary" size="xs" touchTarget="always" className="shrink-0">
            Retry
          </Button>
        </div>
      )}

      {/* Trade Table */}
      {!loaded ? (
        !loadError && <div className="text-gray-400 text-xs text-center py-4">Loading trades...</div>
      ) : trades.length > 0 ? (
        <div className="relative overflow-x-auto max-h-96">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-gray-400 border-b border-gray-700">
                <th scope="col" className="text-left py-1 pr-1">Date</th>
                <th scope="col" className="text-right py-1 px-1">Cost</th>
                <th scope="col" className="text-right py-1 px-1">Ret</th>
                <th scope="col" className="text-right py-1 px-1">P&L</th>
                <th scope="col" className="py-1 pl-1 w-10"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {[...trades].reverse().map(t => {
                const line = contractLine(t)
                const note = t.note || t.appNote
                const expanded = expandedId === t.id
                return (<Fragment key={t.id}>
                <tr className="border-b border-gray-700/50 hover:bg-gray-700/20">
                  <td className="py-1 pr-1 text-gray-300 whitespace-nowrap">
                    {t.fills?.length ? (
                      <button type="button" disabled={busy} onClick={() => setExpandedId(expanded ? null : t.id)} aria-expanded={expanded}
                        aria-label={`${expanded ? 'Hide' : 'Show'} fills for trade from ${fmtDate(t.date)}`}
                        className={`${TOUCH_TARGET} gap-1 text-left hover:text-white`}>
                        <ChevronsDown size={12} className={expanded ? 'shrink-0 rotate-180' : 'shrink-0'} />
                        <span>
                          {fmtDate(t.date)}
                          {line && <span className="block text-2xs text-gray-400">{line}</span>}
                        </span>
                      </button>
                    ) : fmtDate(t.date)}
                    {note && <div className="max-w-48 whitespace-normal wrap-anywhere text-2xs text-gray-400">Note: {note}</div>}
                  </td>
                  <td className="py-1 px-1 text-right font-mono text-gray-300">{fmt(t.cost)}</td>
                  <td className="py-1 px-1 text-right font-mono text-gray-300">{fmt(t.returnAmount)}</td>
                  <td className={`py-1 px-1 text-right font-mono font-medium whitespace-nowrap ${pnlColor(t.pnl)}`}>
                    {signedPrefix(t.pnl)}{fmt(t.pnl)}
                  </td>
                  <td className="py-1 pl-1">
                    <div className="flex gap-2">
                      <Button disabled={busy} onClick={() => handleEdit(t)} aria-label={`Edit trade from ${fmtDate(t.date)}`} variant="quiet-blue" size="icon" touchTarget="always" className="trade-history-touch-target">
                        <Edit3 size={14} />
                      </Button>
                      <Button disabled={busy} onClick={() => setDeleteTrade(t)} aria-label={`Delete trade from ${fmtDate(t.date)}`} variant="quiet-red" size="icon" touchTarget="always" className="trade-history-touch-target">
                        <Trash2 size={14} />
                      </Button>
                    </div>
                  </td>
                </tr>
                {expanded && (
                  <tr className="border-b border-gray-700/50 bg-gray-900/60">
                    <td colSpan={5} className="py-1.5 px-1 text-2xs text-gray-300">
                      <div className="mb-1 text-gray-400">
                        BTC {t.btcPriceAtEntry?.toLocaleString() ?? '---'} → {t.btcPriceAtExit?.toLocaleString() ?? '---'}
                        {t.holdMinutes != null && ` · ${Math.round(t.holdMinutes)} min`}
                        {t.fees != null && ` · fees ${formatUsd(t.fees)}`}
                        {t.contract?.expiryDate && ` · exp ${fmtDate(t.contract.expiryDate)}`}
                      </div>
                      {t.fills.map((f, i) => (
                        <div key={i} className="font-mono flex justify-between gap-2">
                          <span className={f.side === 'buy' ? 'text-emerald-400' : 'text-amber-400'}>
                            {f.side === 'buy' ? 'Buy' : `Sell${f.exitType ? ` (${EXIT_LABEL[f.exitType] || f.exitType})` : ''}`} ×{f.qty}
                          </span>
                          <span>@ {f.btcPrice.toLocaleString()}</span>
                          <span>{formatUsd(f.amount)}</span>
                          <span className="text-gray-400">{fmtTime(f.time)}</span>
                        </div>
                      ))}
                      {t.tpOrders?.length > 0 && (
                        <div className="mt-1 text-gray-400">
                          TP orders: {t.tpOrders.map(o => `${o.qty}@${o.btcPrice.toLocaleString()} ${o.status}`).join(', ')}
                        </div>
                      )}
                    </td>
                  </tr>
                )}
                </Fragment>)
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="text-gray-400 text-xs text-center py-4">No trades recorded yet</div>
      )}
    </div>
  )
}
