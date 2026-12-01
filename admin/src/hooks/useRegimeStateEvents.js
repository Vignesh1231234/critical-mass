import { useEffect, useEffectEvent } from 'react'
import { getRealtimeClient } from '../lib/realtime'

/**
 * Listen for compact header-level state changes for all funds.
 *
 * The gateway sends a compact `regime:state` event ({ exchange, pair,
 * isRunning, isDryRun, lifecycle, engineDown }) to every socket, so the
 * shell needs neither the full status stream nor a timer.
 * Events carry no replay, so `onReconcile` runs for the
 * transitions that can hide a change: the socket reconnecting and the tab
 * becoming visible again.
 */
export function useRegimeStateEvents({ onState, onReconcile }) {
  const receiveState = useEffectEvent(onState)
  const reconcileState = useEffectEvent(onReconcile)

  useEffect(() => {
    const socket = getRealtimeClient()
    const handleState = (data) => receiveState(data)
    const reconcile = () => reconcileState()
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') reconcile()
    }
    socket.on('regime:state', handleState)
    socket.on('connect', reconcile)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      socket.off('regime:state', handleState)
      socket.off('connect', reconcile)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [])
}

export default useRegimeStateEvents
