import Button from './ui/Button'
import { useRef, useState } from 'react'
import ConfirmDialog from './ui/ConfirmDialog'
import { pairQuery } from '../utils/api'
import { apiPost } from '../utils/apiClient'

// An unknown placement outcome blocks every subsequent DCA interval. This
// panel is independent of failed sells: the stranded placement may be a buy.
function DcaPlacementRecovery({ intents = [], exchange, pair, onResolved }) {
  const [confirmation, setConfirmation] = useState(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const pendingRef = useRef(false)
  const blocking = (intents || []).filter(intent => intent?.needsAttention)

  const open = (intent) => {
    setError(null)
    setNotice(null)
    setConfirmation({ intent })
  }

  const reconcile = async () => {
    if (!confirmation || pendingRef.current) return
    pendingRef.current = true
    setPending(true)
    setError(null)
    const { intent } = confirmation
    try {
      const result = await apiPost(`/api/${exchange}/reconcile-placement-intent${pairQuery(pair)}`, {
        intentId: intent.id,
        action: 'discard',
      })
      const data = result.data ?? {}
      if (!result.ok || !data.success) throw new Error(data.error || data.message || result.error || 'Reconciliation was rejected')
      setConfirmation(null)
      setNotice(data.message || 'Placement intent discarded. This fund can place orders again.')
      try {
        await onResolved?.(data)
      } catch {
        // The mutation succeeded. A failed follow-up read must not invite the
        // user to repeat it under a misleading "reconciliation failed" error.
        setError('Placement reconciled, but the dashboard could not refresh. Reload to read the current status.')
      }
    } catch (err) {
      setError(`${err.message || 'Could not reconcile the placement'}. The outcome may still be unresolved; check status before retrying.`)
    } finally {
      pendingRef.current = false
      setPending(false)
    }
  }

  if (!blocking.length && !notice && !error) return null

  return (
    <section id="dca-placement-recovery" aria-label="DCA placement recovery" className="bg-amber-900/30 border border-amber-600 rounded-lg p-4">
      {blocking.length > 0 && <>
        <h3 className="text-sm font-semibold text-amber-300 mb-2">Unresolved Placements ({blocking.length})</h3>
        <p className="text-sm text-gray-200 mb-3">
          Automation is blocked because an earlier order may already exist on the exchange. Reconcile it here before this fund places another order.
        </p>
        <div className="space-y-3">
          {blocking.map(intent => {
            const unreadable = intent.id === 'unreadable-intent-file'
            return (
              <div key={intent.id} className="bg-gray-900/60 rounded-sm p-3 text-xs space-y-2">
                <div className="font-mono break-all">{intent.action || 'order'} · {intent.side || '?'} · intent {intent.id}</div>
                <div className="text-gray-300 break-words">
                  {intent.productId || pair} · {intent.size != null ? `Amount ${intent.size}` : `Quote amount ${intent.sizeUsdc ?? 'unknown'}`}
                  {intent.price != null ? ` · Price ${intent.price}` : ''}
                  {intent.createdAt ? ` · Placed ${new Date(intent.createdAt).toLocaleString()}` : ''}
                </div>
                {intent.clientOrderId && <div className="font-mono break-all">Client order {intent.clientOrderId}</div>}
                {intent.orderId && <div className="font-mono break-all">Exchange order {intent.orderId}</div>}
                {intent.reason && <p className="text-amber-200 break-words">{intent.reason}</p>}
                <p className="text-gray-300 break-words">
                  {unreadable ? intent.recoveryHint
                    : 'Check open orders and recent fills on the exchange. Cancel any live order from this placement and reconcile any executions in the fund records before discarding the intent.'}
                </p>
                {!unreadable && <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" onClick={() => open(intent)} disabled={pending}
                    variant="caution" size="md" touchTarget="always">
                    Discard
                  </Button>
                  {!intent.clientOrderId && !intent.orderId && <span className="text-gray-300">No client order id was recorded; check the placement time, side and amount on the exchange.</span>}
                </div>}
              </div>
            )
          })}
        </div>
      </>}
      {notice && <p role="status" className="mt-3 text-sm text-green-300">{notice}</p>}
      {!confirmation && error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
      {confirmation && (
        <ConfirmDialog
          id="dca-reconcile"
          title="Discard the placement intent"
          description="Only discard after checking the exchange and confirming this placement has no live order and any fills have been accounted for. Clearing it allows new orders against this capital. This does not cancel an exchange order or book its fills."
          confirmLabel="Discard intent"
          busyLabel="Working…"
          confirmVariant="caution"
          cancelVariant="secondary"
          touchTarget="always"
          busy={pending}
          error={error}
          titleClassName="text-lg font-medium mb-3"
          descriptionClassName="text-sm text-gray-300 mb-3"
          errorClassName="text-sm text-red-300 mb-3"
          actionsClassName="flex flex-wrap justify-end gap-3"
          onClose={() => { if (!pendingRef.current) setConfirmation(null) }}
          onConfirm={reconcile}
        >
          <p className="font-mono text-xs break-all mb-3">Intent {confirmation.intent.id}</p>
        </ConfirmDialog>
      )}
    </section>
  )
}

export default DcaPlacementRecovery
