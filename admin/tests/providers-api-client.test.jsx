import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import AIProviders from '../src/components/ai/Providers'


afterEach(() => { cleanup(); vi.unstubAllGlobals() })

// jsdom does not implement opening native modal dialogs.
HTMLDialogElement.prototype.showModal = function () { this.open = true }

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const providers = { providers: [{ id: 'p1', name: 'Example API', type: 'api', enabled: true, endpoint: 'https://api.example.com' }], activeProvider: 'p1' }

const stubProviders = (write) => vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
  if (init.method && init.method !== 'GET') return write(url, init)
  if (url === '/api/providers') return reply(200, providers)
  if (url === '/api/runs?limit=20') return reply(200, { runs: [] })
  return reply(200, {})
}))

it('joins validation errors when a provider write is rejected', async () => {
  stubProviders(() => reply(400, { errors: ['endpoint is required', 'timeout must be positive'] }))
  render(<AIProviders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Disable' }))
  expect((await screen.findByRole('alert')).textContent).toBe('endpoint is required, timeout must be positive')
})

it('says a provider write may have been applied when the reply never arrived', async () => {
  stubProviders(() => { throw new TypeError('Failed to fetch') })
  render(<AIProviders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Disable' }))
  expect((await screen.findByRole('alert')).textContent).toMatch(/Failed to fetch.*may have reached the server/)
})

it('accepts a provider write that answers without a body', async () => {
  stubProviders(() => ({ ok: true, status: 204, json: async () => { throw new SyntaxError('Unexpected end of JSON input') } }))
  render(<AIProviders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Disable' }))
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/providers/p1', expect.objectContaining({ method: 'PUT' })))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('reads a finished run that recorded success:false as done, not unavailable', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    if (url === '/api/providers') return reply(200, providers)
    if (url === '/api/runs?limit=20') return reply(200, { runs: [{ id: 'r1', providerId: 'p1', prompt: 'x', startTime: '2026-10-10T00:00:00.000Z' }] })
    if (url === '/api/runs/r1') return reply(200, { id: 'r1', success: false, endTime: '2026-10-10T00:01:00.000Z' })
    return reply(200, {})
  }))
  render(<AIProviders />)
  await screen.findByText('Example API')
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/runs/r1', expect.anything()))
  expect(screen.queryByText('Status unavailable')).toBeNull()
})

it('deletes individual finished runs and confirms clearing history while leaving active runs', async () => {
  const now = '2026-10-10T00:00:00.000Z'
  const finished = { id: 'finished', prompt: 'First saved prompt', startTime: now, endTime: now, success: true }
  const older = { ...finished, id: 'older', prompt: 'Another saved prompt' }
  const active = { id: 'live', prompt: 'Live prompt', startTime: now, isActive: true }
  let runs = [finished, older, active]
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    if (url === '/api/providers') return reply(200, providers)
    if (url === '/api/runs?limit=20') return reply(200, { runs })
    if (url === '/api/runs/live') return reply(200, active)
    if (url === '/api/runs/finished' && init.method === 'DELETE') {
      runs = runs.filter(run => run.id !== finished.id)
      return reply(204)
    }
    if (url === '/api/runs?filter=all' && init.method === 'DELETE') {
      runs = runs.filter(run => run.isActive)
      return reply(200, { deletedCount: 1 })
    }
    return reply(404, { error: 'Not found' })
  }))

  render(<AIProviders />)
  await screen.findByText('First saved prompt')
  await screen.findByText('Run live is in progress on the server')
  expect(screen.getAllByRole('button', { name: 'Delete run', exact: true })).toHaveLength(2)

  fireEvent.click(screen.getAllByRole('button', { name: 'Delete run', exact: true })[0])
  await vi.waitFor(() => expect(screen.queryByText('First saved prompt')).toBeNull())
  expect(fetch).toHaveBeenCalledWith('/api/runs/finished', expect.objectContaining({ method: 'DELETE' }))

  fireEvent.click(screen.getByRole('button', { name: 'Clear History', exact: true }))
  await screen.findByRole('heading', { name: 'Clear run history?' })
  expect(fetch.mock.calls.some(([url]) => url === '/api/runs?filter=all')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }))
  expect(screen.queryByRole('heading', { name: 'Clear run history?' })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Clear History', exact: true }))
  const dialog = await screen.findByRole('dialog', { name: 'Clear run history?' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Clear history' }))
  await vi.waitFor(() => expect(screen.queryByText('Another saved prompt')).toBeNull())
  expect(fetch).toHaveBeenCalledWith('/api/runs?filter=all', expect.objectContaining({ method: 'DELETE' }))
  expect(screen.getByText('Live prompt')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Delete run', exact: true })).toBeNull()
})
