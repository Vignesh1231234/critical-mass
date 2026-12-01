import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import OperatorLogin from '../src/components/OperatorLogin'
import { pauseRealtimeClient, reconnectRealtimeClient } from '../src/lib/realtime'

vi.mock('../src/lib/realtime', () => ({
  pauseRealtimeClient: vi.fn(),
  reconnectRealtimeClient: vi.fn(),
}))

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks() })

function sessionResponse(session = { required: true, authenticated: false }) {
  return { ok: true, status: 200, json: async () => session }
}

describe('OperatorLogin recovery', () => {
  it('treats a non-OK JSON session response as unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502, json: async () => ({ error: 'proxy error' }) })))
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(screen.queryByText('Private controls')).toBeNull()
    expect(screen.queryByLabelText('Password')).toBeNull()
  })

  it('offers a session retry without exposing the password form when the gateway is unreachable', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce(sessionResponse())
    vi.stubGlobal('fetch', fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    const retry = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByRole('heading', { name: "Can't reach the gateway" })).toBeTruthy()
    expect(screen.queryByLabelText('Password')).toBeNull()
    fireEvent.click(retry)

    await screen.findByLabelText('Password')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('shows a clear error and keeps the form available when sign-in fetch rejects', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse())
      .mockRejectedValueOnce(new Error('connection reset'))
    vi.stubGlobal('fetch', fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    const password = await screen.findByLabelText('Password')
    fireEvent.change(password, { target: { value: 'correct horse battery staple' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect((await screen.findByRole('alert')).textContent).toContain('Your password was not checked')
    expect(screen.getByRole('button', { name: 'Sign in' }).disabled).toBe(false)
  })

  it.each([429, 502])('does not call HTTP %s a bad password when the response has no error body', async (status) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse())
      .mockResolvedValueOnce({ ok: false, status, json: async () => { throw new Error('not JSON') } })
    vi.stubGlobal('fetch', fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect((await screen.findByRole('alert')).textContent).toBe(`Sign-in failed (HTTP ${status}).`)
  })

  it('identifies an empty 401 response as a rejected password', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse())
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => { throw new Error('not JSON') } })
    vi.stubGlobal('fetch', fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect((await screen.findByRole('alert')).textContent).toBe('That password was not accepted.')
  })

  it('preserves the first-password bootstrap screen after a successful retry', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('gateway restarting'))
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false, bootstrapRequired: true, bootstrapSecretRequired: true }))
    vi.stubGlobal('fetch', fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('heading', { name: 'Set up operator access' })).toBeTruthy()
    expect(screen.getByLabelText('Bootstrap secret')).toBeTruthy()
    expect(screen.getByLabelText('New password')).toBeTruthy()
  })
})

describe('OperatorLogin session expiry', () => {
  it('pauses realtime on an API 401 and reconnects as soon as sign-in succeeds', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: true }))
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: 'Sign in required' }) })
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false }))
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ authenticated: true }) })
    vi.stubGlobal('fetch', fetchMock)
    const { apiGet } = await import('../src/utils/apiClient')
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    await screen.findByText('Private controls')
    await apiGet('/api/anything')
    expect(await screen.findByLabelText('Password')).toBeTruthy()
    expect(screen.queryByText('Private controls')).toBeNull()
    expect(pauseRealtimeClient).toHaveBeenCalledTimes(2)
    expect(reconnectRealtimeClient).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await screen.findByText('Private controls')
    expect(reconnectRealtimeClient).toHaveBeenCalledTimes(1)
  })

  it('resumes realtime when the post-401 session probe finds the session still valid', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: true }))
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: 'Sign in required' }) })
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: true }))
    vi.stubGlobal('fetch', fetchMock)
    const { apiGet } = await import('../src/utils/apiClient')
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    await screen.findByText('Private controls')
    expect(reconnectRealtimeClient).not.toHaveBeenCalled()
    await apiGet('/api/anything')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    await screen.findByText('Private controls')
    expect(pauseRealtimeClient).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(reconnectRealtimeClient).toHaveBeenCalledTimes(1))
  })

  it('re-probes session after unauthorized and displays the current bootstrap requirements', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: true }))
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: 'Sign in required' }) })
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false, bootstrapRequired: true, bootstrapSecretRequired: true }))
    vi.stubGlobal('fetch', fetchMock)
    const { apiGet } = await import('../src/utils/apiClient')
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    await screen.findByText('Private controls')
    await apiGet('/api/anything')
    expect(await screen.findByRole('heading', { name: 'Set up operator access' })).toBeTruthy()
    expect(screen.getByLabelText('Bootstrap secret')).toBeTruthy()
    expect(screen.getByLabelText('Confirm password')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('coalesces overlapping unauthorized responses into one session probe', async () => {
    let resolveProbe
    const probe = new Promise((resolve) => { resolveProbe = resolve })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: true }))
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) })
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) })
      .mockReturnValueOnce(probe)
    vi.stubGlobal('fetch', fetchMock)
    const { apiGet } = await import('../src/utils/apiClient')
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    await screen.findByText('Private controls')
    await Promise.all([apiGet('/api/one'), apiGet('/api/two')])
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))
    resolveProbe(sessionResponse({ required: true, authenticated: false }))
    await screen.findByLabelText('Password')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it.each(['sign-in', 'bootstrap'])('ignores repeated %s submits while credentials are in flight', async (mode) => {
    let resolveSubmit
    const pending = new Promise((resolve) => { resolveSubmit = resolve })
    const bootstrap = mode === 'bootstrap'
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false, bootstrapRequired: bootstrap, bootstrapSecretRequired: bootstrap }))
      .mockReturnValueOnce(pending)
    vi.stubGlobal('fetch', fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    const password = await screen.findByLabelText(bootstrap ? 'New password' : 'Password')
    if (bootstrap) {
      fireEvent.change(screen.getByLabelText('Bootstrap secret'), { target: { value: 'one-time' } })
      fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'longpassword' } })
    }
    fireEvent.change(password, { target: { value: bootstrap ? 'longpassword' : 'secret' } })
    const button = screen.getByRole('button', { name: bootstrap ? 'Create operator password' : 'Sign in' })
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(button.disabled).toBe(true))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(password.disabled).toBe(true)
    resolveSubmit({ ok: false, status: 401, json: async () => ({}) })
    await screen.findByRole('alert')
    expect(screen.getByRole('button', { name: bootstrap ? 'Create operator password' : 'Sign in' }).disabled).toBe(false)
  })

  it('does not patch window.fetch', async () => {
    const stub = vi.fn().mockResolvedValue(sessionResponse({ required: false, authenticated: false }))
    vi.stubGlobal('fetch', stub)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    await screen.findByText('Private controls')
    expect(window.fetch).toBe(stub)
  })
})
