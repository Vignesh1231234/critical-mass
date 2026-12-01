import Button from './ui/Button'
import { useEffect, useRef, useState } from 'react'
import { apiGet, apiPost, apiPut, onUnauthorized } from '../utils/apiClient'
import { pauseRealtimeClient, reconnectRealtimeClient } from '../lib/realtime'

export default function OperatorLogin({ children }) {
  const [status, setStatus] = useState('loading')
  const [required, setRequired] = useState(false)
  const [bootstrapRequired, setBootstrapRequired] = useState(false)
  const [bootstrapSecretRequired, setBootstrapSecretRequired] = useState(false)
  const [bootstrapSecret, setBootstrapSecret] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const sessionProbeRef = useRef(null)
  // True while this component holds realtime paused. A probe that finds the
  // session still valid must resume it, or live updates stop until a reload.
  const realtimePausedRef = useRef(false)

  // Keep authentication as an application boundary after the initial session
  // check. If a session expires or a password change revokes it, the mounted
  // SPA must return to sign-in instead of merely showing API errors while
  // continuing to render privileged controls.
  useEffect(() => onUnauthorized(() => {
    realtimePausedRef.current = true
    pauseRealtimeClient()
    setError('')
    checkSession()
  }), [])

  const checkSession = async () => {
    if (sessionProbeRef.current) return sessionProbeRef.current
    setStatus('loading')
    setError('')
    const probeRequest = (async () => { try {
      const probe = await apiGet('/api/auth/session')
      if (!probe.ok) throw new Error(`Session probe failed (HTTP ${probe.status})`)
      const session = probe.data
      if (typeof session.required !== 'boolean' || typeof session.authenticated !== 'boolean') {
        throw new Error('Session probe returned an invalid response')
      }
      setRequired(session.required)
      setBootstrapRequired(Boolean(session.bootstrapRequired))
      setBootstrapSecretRequired(Boolean(session.bootstrapSecretRequired))
      if (session.required && !session.authenticated) {
        realtimePausedRef.current = true
        pauseRealtimeClient()
        setStatus('anonymous')
      } else {
        if (realtimePausedRef.current) {
          realtimePausedRef.current = false
          reconnectRealtimeClient()
        }
        setStatus('authenticated')
      }
    } catch {
      setStatus('unreachable')
    } finally {
      sessionProbeRef.current = null
    } })()
    sessionProbeRef.current = probeRequest
    return probeRequest
  }

  useEffect(() => {
    checkSession()
  }, [])

  const login = async (event) => {
    event.preventDefault()
    if (submittingRef.current) return
    setError('')
    if (bootstrapRequired && password !== confirm) {
      setError('Password and confirmation do not match.')
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    const headers = {}
    if (bootstrapRequired && bootstrapSecret) headers['X-Operator-Bootstrap'] = bootstrapSecret
    const send = bootstrapRequired ? apiPut : apiPost
    let result
    try {
      result = await send(bootstrapRequired ? '/api/auth/password' : '/api/auth/session', { password }, { headers, notifyUnauthorized: false })
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
    if (!result.ok) {
      if (result.status === 0) {
        setError('Could not reach the gateway. Your password was not checked — try again.')
        return
      }
      const fallback = bootstrapRequired
        ? 'Operator setup failed.'
        : result.status === 401
          ? 'That password was not accepted.'
          : `Sign-in failed (HTTP ${result.status}).`
      setError(result.data?.error || fallback)
      return
    }
    setPassword('')
    setConfirm('')
    setBootstrapSecret('')
    setRequired(true)
    setBootstrapRequired(false)
    realtimePausedRef.current = false
    reconnectRealtimeClient()
    setStatus('authenticated')
  }

  if (status === 'authenticated') return children
  if (status === 'loading') {
    return (
      <main className="min-h-dvh bg-gray-950 text-gray-100 flex items-center justify-center px-4">
        <div
          className="w-full max-w-sm rounded-xl border border-gray-700 bg-gray-900 p-8 text-center shadow-2xl"
          role="status"
          aria-live="polite"
        >
          <div className="text-3xl mb-3" aria-hidden="true">⚛</div>
          <h1 className="text-xl font-semibold">Critical Mass</h1>
          <div
            className="mx-auto mt-6 h-7 w-7 animate-spin rounded-full border-2 border-gray-700 border-t-blue-500"
            aria-hidden="true"
          />
          <p className="mt-4 text-sm text-gray-400">Checking operator session…</p>
        </div>
      </main>
    )
  }

  if (status === 'unreachable') {
    return (
      <main className="min-h-dvh bg-gray-950 text-gray-100 flex items-center justify-center px-4">
        <section className="w-full max-w-sm rounded-xl border border-gray-700 bg-gray-900 p-8 text-center shadow-2xl">
          <div className="text-3xl mb-3" aria-hidden="true">⚛</div>
          <h1 className="text-2xl font-semibold">Can&apos;t reach the gateway</h1>
          <p className="mt-2 text-sm text-gray-400">critical-mass did not respond. Check that it is running, then try again.</p>
          <Button type="button" onClick={checkSession} variant="primary" size="md" className="mt-6 w-full font-medium">
            Try again
          </Button>
        </section>
      </main>
    )
  }

  return (
    <main className="min-h-dvh bg-gray-950 text-gray-100 flex items-center justify-center px-4">
      <form onSubmit={login} className="w-full max-w-md rounded-xl border border-gray-700 bg-gray-900 p-8 shadow-2xl">
        <div className="text-3xl mb-3">⚛</div>
        <h1 className="text-2xl font-semibold">{bootstrapRequired ? 'Set up operator access' : 'Operator sign-in'}</h1>
        <p className="mt-2 text-sm text-gray-400">
          {bootstrapRequired
            ? bootstrapSecretRequired
              ? 'Enter a new operator password and the one-time bootstrap secret from the host operator (the data/operator-bootstrap-secret file on the gateway host).'
              : 'Create the first operator password from this local connection.'
            : required
            ? 'Enter the operator password set in Gateway → Gateway access.'
            : 'Could not reach the gateway. Check that critical-mass is running, then retry.'}
        </p>
        {required && !bootstrapRequired && (
          <p className="mt-2 text-xs text-gray-400">
            This browser stays signed in for 30 days after each visit.
          </p>
        )}
        {bootstrapRequired && bootstrapSecretRequired && (
          <>
            <label className="block mt-6 text-sm font-medium text-gray-300" htmlFor="operator-bootstrap-secret">Bootstrap secret</label>
            <input
              id="operator-bootstrap-secret"
              type="password"
              autoComplete="off"
              value={bootstrapSecret}
              onChange={(event) => setBootstrapSecret(event.target.value)}
              className="mt-2 w-full rounded-lg border border-gray-600 bg-gray-800 px-3 py-2 text-gray-100 focus:border-blue-500 focus:outline-hidden"
              required
              autoFocus
              disabled={submitting}
            />
          </>
        )}
        <label className={`block ${bootstrapRequired && bootstrapSecretRequired ? 'mt-4' : 'mt-6'} text-sm font-medium text-gray-300`} htmlFor="operator-password">
          {bootstrapRequired ? 'New password' : 'Password'}
        </label>
        <input
          id="operator-password"
          type="password"
          autoComplete={bootstrapRequired ? 'new-password' : 'current-password'}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          className="mt-2 w-full rounded-lg border border-gray-600 bg-gray-800 px-3 py-2 text-gray-100 focus:border-blue-500 focus:outline-hidden"
          minLength={bootstrapRequired ? 8 : undefined}
          required
          autoFocus={!bootstrapSecretRequired}
          disabled={submitting}
        />
        {bootstrapRequired && (
          <>
            <label className="block mt-4 text-sm font-medium text-gray-300" htmlFor="operator-password-confirm">Confirm password</label>
            <input
              id="operator-password-confirm"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              className="mt-2 w-full rounded-lg border border-gray-600 bg-gray-800 px-3 py-2 text-gray-100 focus:border-blue-500 focus:outline-hidden"
              minLength={8}
              required
              disabled={submitting}
            />
          </>
        )}
        {error && <p className="mt-3 text-sm text-red-400" role="alert">{error}</p>}
        <Button type="submit" variant="primary" size="md" className="mt-6 w-full font-medium" disabled={submitting}>
          {submitting ? (bootstrapRequired ? 'Creating password…' : 'Signing in…') : (bootstrapRequired ? 'Create operator password' : 'Sign in')}
        </Button>
      </form>
    </main>
  )
}
