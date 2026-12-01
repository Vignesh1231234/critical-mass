import React from 'react'
import { act, cleanup, fireEvent, render as renderComponent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ContractSetup from '../src/components/updown/ContractSetup'
import { BrowserRouter } from '../src/lib/router'

const render = (component) => renderComponent(component, { wrapper: BrowserRouter })

const deferred = () => {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

describe('ContractSetup screenshot request ownership', () => {
  beforeEach(() => {
    const values = new Map([['updown-screenshot-provider', 'provider-a'], ['updown-screenshot-model', 'model-a']])
    vi.stubGlobal('localStorage', { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) })
  })
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('links to AI Providers when no providers are enabled', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, providers: [] }),
    })))
    render(<ContractSetup />)
    const link = await screen.findByRole('link', { name: 'AI Providers' })
    expect(link.getAttribute('href')).toBe('/ai')
  })

  it('delegates native keyboard activation of the upload button to the hidden file input', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, providers: [{ id: 'provider-a', models: ['model-a'] }] }),
    })))
    render(<ContractSetup />)
    const model = screen.getByRole('combobox', { name: 'AI Model' })
    await within(model).findByRole('option', { name: 'model-a' })
    const upload = screen.getByRole('button', { name: 'Drop, paste, or click to upload screenshot' })
    const input = document.querySelector('input[type="file"]')
    const click = vi.spyOn(input, 'click')

    expect(upload.tagName).toBe('BUTTON')
    expect(upload.type).toBe('button')
    expect(model.compareDocumentPosition(upload) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    upload.focus()
    expect(document.activeElement).toBe(upload)
    expect(input.tabIndex).toBe(-1)
    expect(input.getAttribute('aria-hidden')).toBe('true')

    // jsdom does not synthesize the native click from Enter or Space.
    fireEvent.click(upload, { detail: 0 })
    expect(click).toHaveBeenCalledOnce()
  })

  it('announces screenshot validation errors as alerts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, providers: [{ id: 'provider-a', models: ['model-a'] }] }),
    })))
    render(<ContractSetup />)
    await screen.findByRole('option', { name: 'model-a' })
    fireEvent.change(document.querySelector('input[type="file"]'), {
      target: { files: [new File(['text'], 'screenshot.txt', { type: 'text/plain' })] },
    })
    expect(screen.getByRole('alert').textContent).toBe('File must be an image')
  })

  it('lets only the latest overlapping analysis set preview and busy state', async () => {
    const requests = []
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      if (url === '/api/updown/providers') return Promise.resolve({ ok: true, json: async () => ({ success: true, providers: [{ id: 'provider-a', models: ['model-a', 'model-b'] }] }) })
      const pending = deferred()
      requests.push({ ...pending, signal: options.signal })
      return pending.promise
    }))
    render(<ContractSetup />)
    const upload = screen.getByRole('button', { name: 'Drop, paste, or click to upload screenshot' })
    const [status] = screen.getAllByRole('status')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.textContent).toBe('')
    const file = (name) => new File([name], `${name}.png`, { type: 'image/png' })
    fireEvent.drop(upload, { dataTransfer: { files: [file('first')] } })
    expect(upload.disabled).toBe(true)
    fireEvent.paste(screen.getByRole('combobox', { name: 'AI Provider' }), {
      clipboardData: { items: [{ type: 'image/png', getAsFile: () => file('second') }] },
    })
    expect(requests).toHaveLength(2)
    expect(requests[0].signal.aborted).toBe(true)

    requests[0].resolve({ ok: true, json: async () => ({ success: true, extracted: { target: 111 } }) })
    expect(status.textContent).toBe('Analyzing screenshot...')
    expect(screen.queryByText('$111')).toBeNull()
    requests[1].resolve({ ok: true, json: async () => ({ success: true, extracted: { target: 222 } }) })
    await screen.findByText('$222')
    await waitFor(() => expect(screen.getByText('$222')).toBeTruthy())
    expect(screen.queryByText('$111')).toBeNull()
    expect(status.textContent).toBe('Extracted screenshot values are ready')
    expect(upload.disabled).toBe(false)
  })

  it('keeps the newer preview when its older predecessor resolves late', async () => {
    const requests = []
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      if (url === '/api/updown/providers') return Promise.resolve({ ok: true, json: async () => ({ success: true, providers: [{ id: 'provider-a', models: ['model-a', 'model-b'] }] }) })
      const pending = deferred()
      requests.push({ ...pending, signal: options.signal })
      return pending.promise
    }))
    render(<ContractSetup />)
    const input = document.querySelector('input[type="file"]')
    const file = name => new File([name], `${name}.png`, { type: 'image/png' })
    fireEvent.change(input, { target: { files: [file('first')] } })
    fireEvent.change(input, { target: { files: [file('second')] } })

    requests[1].resolve({ ok: true, json: async () => ({ success: true, extracted: { target: 222 } }) })
    await screen.findByText('$222')
    await act(async () => {
      requests[0].resolve({ ok: true, json: async () => ({ success: true, extracted: { target: 111 } }) })
      await requests[0].promise
    })
    await waitFor(() => expect(screen.getByText('$222')).toBeTruthy())
    expect(screen.queryByText('$111')).toBeNull()
  })

  it('uploads a canvas encoding in the bitmap’s EXIF orientation', async () => {
    const file = new File(['original'], 'sideways.jpeg', { type: 'image/jpeg' })
    const encoded = new Blob(['encoded'], { type: 'image/jpeg' })
    const bitmap = { width: 8, height: 12, close: vi.fn() }
    const drawImage = vi.fn()
    const createImageBitmap = vi.fn().mockResolvedValue(bitmap)
    const fetch = vi.fn(async (url) => ({
      ok: true,
      json: async () => url.endsWith('/providers') ? { success: true, providers: [] } : { success: true, extracted: { target: 222 } },
    }))
    vi.stubGlobal('fetch', fetch)
    vi.stubGlobal('createImageBitmap', createImageBitmap)
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage })
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback, type) {
      expect([this.width, this.height]).toEqual([8, 12])
      expect(type).toBe('image/jpeg')
      callback(encoded)
    })
    try {
      render(<ContractSetup />)
      fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [file] } })
      await screen.findByText('$222')
      expect(createImageBitmap).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' })
      expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0)
      expect(toBlob).toHaveBeenCalledTimes(1)
      expect(bitmap.close).toHaveBeenCalledTimes(1)
      expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/api/updown/screenshot?'), expect.objectContaining({ body: encoded }))
    } finally {
      getContext.mockRestore()
      toBlob.mockRestore()
    }
  })

  it('uploads the original file for server-side stripping if bitmap decoding fails', async () => {
    const file = new File(['fallback'], 'image.png', { type: 'image/png' })
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('unavailable')))
    const fetch = vi.fn(async (url) => ({
      ok: true,
      json: async () => url.endsWith('/providers') ? { success: true, providers: [] } : { success: true, extracted: { target: 222 } },
    }))
    vi.stubGlobal('fetch', fetch)
    render(<ContractSetup />)
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [file] } })
    await screen.findByText('$222')
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/api/updown/screenshot?'), expect.objectContaining({ body: file }))
  })

  it('aborts a pending analysis when provider context changes', async () => {
    const pending = deferred()
    let requestSignal
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      if (url === '/api/updown/providers') return Promise.resolve({ ok: true, json: async () => ({ success: true, providers: [{ id: 'provider-a', models: ['model-a'] }, { id: 'provider-b', models: ['model-b'] }] }) })
      requestSignal = options.signal
      return pending.promise
    }))
    render(<ContractSetup />)
    const input = document.querySelector('input[type="file"]')
    fireEvent.change(input, { target: { files: [new File(['x'], 'x.png', { type: 'image/png' })] } })
    await waitFor(() => expect(requestSignal).toBeTruthy())
    fireEvent.change(screen.getByLabelText('AI Provider'), { target: { value: 'provider-b' } })
    await waitFor(() => expect(requestSignal.aborted).toBe(true))
    await act(async () => {
      pending.resolve({ ok: true, json: async () => ({ success: true, extracted: { target: 111 } }) })
      await pending.promise
    })
    expect(screen.queryByText('$111')).toBeNull()
  })

  it('aborts a pending analysis when the component unmounts', async () => {
    let requestSignal
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      if (url === '/api/updown/providers') return Promise.resolve({ ok: true, json: async () => ({ success: true, providers: [{ id: 'provider-a', models: ['model-a'] }] }) })
      requestSignal = options.signal
      return new Promise(() => {})
    }))
    const { unmount } = render(<ContractSetup />)
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [new File(['x'], 'x.png', { type: 'image/png' })] } })
    await waitFor(() => expect(requestSignal).toBeTruthy())
    unmount()
    expect(requestSignal.aborted).toBe(true)
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function mockFetchForSave(saveResponse) {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
  vi.stubGlobal('fetch', vi.fn((url, options) => {
    if (url === '/api/updown/providers') {
      return Promise.resolve({ ok: true, json: async () => ({ success: true, providers: [] }) })
    }
    return saveResponse(url, options)
  }))
}

describe('ContractSetup save feedback', () => {
  it('keeps a second save\'s "Saved" for its full two seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      mockFetchForSave(() => Promise.resolve({ ok: true, json: async () => ({ success: true }) }))
      render(<ContractSetup />)
      const save = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /Save Contract|Saved/ })) })

      await save()
      await act(async () => { vi.advanceTimersByTime(1500) })
      await save()
      await act(async () => { vi.advanceTimersByTime(1000) })
      expect(screen.getByRole('button', { name: 'Saved' })).toBeTruthy()
      await act(async () => { vi.advanceTimersByTime(1000) })
      expect(screen.getByRole('button', { name: 'Save Contract' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the server validation error and re-enables Save', async () => {
    mockFetchForSave(() => Promise.resolve({
      ok: false,
      json: async () => ({ error: 'stop must be a positive number' }),
    }))
    render(<ContractSetup />)

    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))

    expect((await screen.findByRole('alert')).textContent).toContain('stop must be a positive number')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Contract' }).disabled).toBe(false))
  })

  it('shows a network error and re-enables Save when fetch rejects', async () => {
    mockFetchForSave(() => Promise.reject(new Error('gateway unavailable')))
    render(<ContractSetup />)

    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))

    expect((await screen.findByRole('alert')).textContent).toContain('gateway unavailable')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Contract' }).disabled).toBe(false))
  })

  it('keeps the Saved confirmation on success', async () => {
    mockFetchForSave(() => Promise.resolve({ ok: true, json: async () => ({ success: true }) }))
    render(<ContractSetup />)
    const [, status] = screen.getAllByRole('status')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.textContent).toBe('')

    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))

    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()
    expect(status.textContent).toBe('Contract saved')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('ContractSetup failure recovery', () => {
  it('reports a failed AI provider list with Retry instead of an empty dropdown', async () => {
    let down = true
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url !== '/api/updown/providers') throw new Error(`unexpected ${url}`)
      if (down) return { ok: false, status: 502, json: async () => { throw new Error('not json') } }
      return { ok: true, json: async () => ({ success: true, providers: [{ id: 'provider-a', name: 'Provider A', models: ['model-a'] }] }) }
    }))
    render(<ContractSetup />)

    expect((await screen.findByRole('alert')).textContent).toContain('Could not load AI providers (The server rejected the request (HTTP 502)')
    down = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('option', { name: 'Provider A' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('re-enables Save and explains the unsaved form when Apply cannot reach the server', async () => {
    const values = new Map([['updown-screenshot-provider', 'provider-a']])
    vi.stubGlobal('localStorage', { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) })
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [{ id: 'provider-a', models: ['model-a'] }] }) }
      if (url.startsWith('/api/updown/screenshot')) return { ok: true, json: async () => ({ success: true, extracted: { screenType: 'select', target: 70000, stop: 65000, range: 500, direction: 'Up' } }) }
      if (url === '/api/updown/contract') throw new Error('gateway unavailable')
      throw new Error(`unexpected ${url}`)
    }))
    render(<ContractSetup />)
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [new File(['x'], 'x.png', { type: 'image/png' })] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }))

    const alerts = await screen.findAllByRole('alert')
    expect(alerts.map(alert => alert.textContent)).toEqual([
      expect.stringContaining('applied to the form but not saved'),
      expect.stringContaining('gateway unavailable'),
    ])
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save Contract' }).disabled).toBe(false))
    expect(screen.getByLabelText(/Target/).value).toBe('70000')
  })
})

describe('ContractSetup draft revision and server readback transitions', () => {
  it('preserves newer edits when a held save resolves and its readback is delivered', async () => {
    const put = deferred()
    mockFetchForSave((url) => {
      if (url === '/api/updown/contract') return put.promise
      throw new Error(`unexpected ${url}`)
    })

    const initial = {
      expiry: '2026-02-21T00:00:00.000Z',
      target: 100000,
      stop: 95000,
      range: 500,
      direction: 'up',
    }

    const { rerender } = render(<ContractSetup initialContract={initial} />)
    expect(screen.getByLabelText(/Target/).value).toBe('100000')

    // Edit target to 110000 and initiate save
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))

    // Save is now held (pending)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Saving...' })).toBeTruthy())

    // Edit target/stop/expiry/direction while save is held
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '120000' } })
    fireEvent.change(screen.getByLabelText(/Stop/), { target: { value: '96000' } })
    fireEvent.change(screen.getByLabelText(/Expiry/), { target: { value: '2026-02-22T00:00:00.000Z' } })
    fireEvent.click(screen.getByRole('button', { name: 'Down' }))

    // Resolve the held save
    await act(async () => {
      put.resolve({ ok: true, json: async () => ({ success: true }) })
      await put.promise
    })

    // Saved should NOT be shown because newer edits exist
    expect(screen.queryByRole('button', { name: 'Saved' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Save Contract' })).toBeTruthy()

    // Deliver status readback matching what was saved on the server
    const readback = {
      expiry: '2026-02-21T00:00:00.000Z',
      target: 110000,
      stop: 95000,
      range: 500,
      direction: 'up',
    }
    rerender(<ContractSetup initialContract={readback} />)

    // The newer edits made during the save must survive
    expect(screen.getByLabelText(/Target/).value).toBe('120000')
    expect(screen.getByLabelText(/Stop/).value).toBe('96000')
    expect(screen.getByLabelText(/Expiry/).value).toBe('2026-02-22T00:00:00.000Z')
    expect(screen.getByRole('button', { name: 'Down' }).className).toContain('bg-')
  })

  it('preserves edits made after successful save but before the next status poll', async () => {
    mockFetchForSave((url) => {
      if (url === '/api/updown/contract') return Promise.resolve({ ok: true, json: async () => ({ success: true }) })
      throw new Error(`unexpected ${url}`)
    })

    const initial = { target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '' }
    const { rerender } = render(<ContractSetup initialContract={initial} />)

    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))
    })

    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()

    // Make an edit after PUT settled, before poll arrives
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '130000' } })
    // Saved confirmation disappears immediately
    expect(screen.queryByRole('button', { name: 'Saved' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Save Contract' })).toBeTruthy()

    // Status poll arrives with the saved contract
    rerender(<ContractSetup initialContract={{ target: 110000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)

    // Newer edit survives
    expect(screen.getByLabelText(/Target/).value).toBe('130000')
  })

  it('never shows Saved for an unsent or modified draft', async () => {
    const put = deferred()
    mockFetchForSave((url) => {
      if (url === '/api/updown/contract') return put.promise
      throw new Error(`unexpected ${url}`)
    })

    render(<ContractSetup initialContract={{ target: 100000 }} />)

    // Edit target and save
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))

    // While saving, modify target again
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '115000' } })

    // Resolve PUT
    await act(async () => {
      put.resolve({ ok: true, json: async () => ({ success: true }) })
      await put.promise
    })

    // Button must present unsaved state ("Save Contract"), not "Saved"
    expect(screen.queryByRole('button', { name: 'Saved' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Save Contract' })).toBeTruthy()
  })

  it('adopts a genuinely changed server contract on a pristine form, and ignores polls when dirty', async () => {
    const initial = { target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '' }
    const { rerender } = render(<ContractSetup initialContract={initial} />)

    expect(screen.getByLabelText(/Target/).value).toBe('100000')

    // Pristine form adopts genuinely changed server contract
    const changed = { target: 200000, stop: 190000, range: 2000, direction: 'down', expiry: '' }
    rerender(<ContractSetup initialContract={changed} />)
    expect(screen.getByLabelText(/Target/).value).toBe('200000')
    expect(screen.getByLabelText(/Stop/).value).toBe('190000')
    expect(screen.getByLabelText(/Range/).value).toBe('2000')

    // Make an edit -> form is dirty
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '250000' } })
    expect(screen.getByLabelText(/Target/).value).toBe('250000')

    // Repeated identical poll does not disturb edit
    rerender(<ContractSetup initialContract={changed} />)
    expect(screen.getByLabelText(/Target/).value).toBe('250000')

    // Another poll with different contract does not overwrite unsaved dirty draft
    rerender(<ContractSetup initialContract={{ target: 300000, stop: 190000, range: 2000, direction: 'down', expiry: '' }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('250000')
  })

  it('serializes Save and screenshot Apply through a synchronous write guard, and preserves retry payload on failure', async () => {
    const put = deferred()
    const putCalls = []
    mockFetchForSave((url, options) => {
      if (url === '/api/updown/contract') {
        putCalls.push(options)
        return put.promise
      }
      throw new Error(`unexpected ${url}`)
    })

    render(<ContractSetup initialContract={{ target: 100000 }} />)

    // Start Save
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))

    expect(putCalls).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Saving...' })).toBeTruthy()

    // Attempt second Save while first is pending -> write guard blocks overlap
    fireEvent.click(screen.getByRole('button', { name: 'Saving...' }))
    expect(putCalls).toHaveLength(1)

    // Save fails
    await act(async () => {
      put.resolve({ ok: false, status: 500, json: async () => ({ error: 'database down' }) })
      await put.promise
    })

    // Error is shown, Save is re-enabled, draft is preserved for retry
    expect((await screen.findByRole('alert')).textContent).toContain('database down')
    expect(screen.getByLabelText(/Target/).value).toBe('110000')
    expect(screen.getByRole('button', { name: 'Save Contract' }).disabled).toBe(false)
  })

  it('disables screenshot Apply and blocks write overlap while a save is in progress', async () => {
    const values = new Map([
      ['updown-screenshot-provider', 'provider-a'],
      ['updown-screenshot-model', 'model-a'],
    ])
    vi.stubGlobal('localStorage', { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) })

    const put = deferred()
    const putCalls = []
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [{ id: 'provider-a', models: ['model-a'] }] }) }
      if (url.startsWith('/api/updown/screenshot')) return { ok: true, json: async () => ({ success: true, extracted: { screenType: 'select', target: 80000, stop: 75000, range: 500, direction: 'Up' } }) }
      if (url === '/api/updown/contract') {
        putCalls.push(options)
        return put.promise
      }
      throw new Error(`unexpected ${url}`)
    }))

    render(<ContractSetup initialContract={{ target: 100000 }} />)

    // Upload screenshot to get preview
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [new File(['x'], 'x.png', { type: 'image/png' })] } })
    const applyButton = await screen.findByRole('button', { name: 'Apply' })
    expect(applyButton).toBeTruthy()

    // Start Save Contract
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Saving...' })).toBeTruthy())
    expect(putCalls).toHaveLength(1)
    // Apply button is disabled while saving
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply' }).disabled).toBe(true))

    // Attempting to click Apply does not fire a second PUT
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    expect(putCalls).toHaveLength(1)

    // Resolve Save
    await act(async () => {
      put.resolve({ ok: true, json: async () => ({ success: true }) })
      await put.promise
    })
  })

  it('ignores a stale pre-save status readback after save succeeds on a pristine form', async () => {
    mockFetchForSave((url) => {
      if (url === '/api/updown/contract') return Promise.resolve({ ok: true, json: async () => ({ success: true }) })
      throw new Error(`unexpected ${url}`)
    })

    const initial = { target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '' }
    const { rerender } = render(<ContractSetup initialContract={initial} />)

    // Save target 110000
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))
    })

    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()
    expect(screen.getByLabelText(/Target/).value).toBe('110000')

    // An in-flight or older poll delivers pre-save contract (target 100000)
    rerender(<ContractSetup initialContract={initial} />)

    // Stale pre-save response must NOT overwrite saved 110000
    expect(screen.getByLabelText(/Target/).value).toBe('110000')

    // Status poll acknowledges saved contract (target 110000)
    rerender(<ContractSetup initialContract={{ target: 110000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('110000')

    // Later genuinely changed contract from another client (target 200000) is adopted on pristine form
    rerender(<ContractSetup initialContract={{ target: 200000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('200000')
  })

  it('updates both form display and draft when screenshot extracted values contain zero', async () => {
    const values = new Map([
      ['updown-screenshot-provider', 'provider-a'],
      ['updown-screenshot-model', 'model-a'],
    ])
    vi.stubGlobal('localStorage', { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) })

    let submittedBody = null
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [{ id: 'provider-a', models: ['model-a'] }] }) }
      if (url.startsWith('/api/updown/screenshot')) return { ok: true, json: async () => ({ success: true, extracted: { screenType: 'select', target: 0, stop: 0, range: 500, direction: 'Down' } }) }
      if (url === '/api/updown/contract') {
        submittedBody = JSON.parse(options.body)
        return { ok: true, json: async () => ({ success: true }) }
      }
      throw new Error(`unexpected ${url}`)
    }))

    render(<ContractSetup initialContract={{ target: 100000, stop: 95000 }} />)

    // Upload screenshot and Apply preview with target: 0 and stop: 0
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [new File(['x'], 'x.png', { type: 'image/png' })] } })
    const applyButton = await screen.findByRole('button', { name: 'Apply' })
    await act(async () => {
      fireEvent.click(applyButton)
    })

    // Displayed input values must synchronize with zero
    expect(screen.getByLabelText(/Target/).value).toBe('0')
    expect(screen.getByLabelText(/Stop/).value).toBe('0')
    expect(submittedBody).toEqual(expect.objectContaining({ target: 0, stop: 0, direction: 'down' }))
  })

  it('matches canonical numeric representation between form draft and server readback', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [] }) }
      if (url === '/api/updown/contract') return { ok: true, json: async () => ({ success: true }) }
      throw new Error(`unexpected ${url}`)
    }))

    const initial = { target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '' }
    const { rerender } = render(<ContractSetup initialContract={initial} />)

    // User inputs decimal notation '110000.0'
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000.0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))

    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()

    // Status poll delivers integer 110000
    rerender(<ContractSetup initialContract={{ target: 110000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)

    // Form value remains intact and ack gate is cleared
    expect(screen.getByLabelText(/Target/).value).toBe('110000.0')

    // Subsequent genuine change on pristine form is adopted
    rerender(<ContractSetup initialContract={{ target: 130000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('130000')
  })

  it('reconciles superseding server update before polling observes the saved value', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [] }) }
      if (url === '/api/updown/contract') return { ok: true, json: async () => ({ success: true }) }
      throw new Error(`unexpected ${url}`)
    }))

    const initial = { target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '' }
    const { rerender } = render(<ContractSetup initialContract={initial} />)

    // User saves 110000
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))

    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()

    // Server was updated out-of-band to 150000 without polling ever seeing 110000
    rerender(<ContractSetup initialContract={{ target: 150000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)

    // Pristine form adopts superseding update immediately
    expect(screen.getByLabelText(/Target/).value).toBe('150000')
  })

  it('rejects delayed poll containing intervening server value observed while dirty', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [] }) }
      if (url === '/api/updown/contract') return { ok: true, json: async () => ({ success: true }) }
      throw new Error(`unexpected ${url}`)
    }))

    const initial = { target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '' }
    const { rerender } = render(<ContractSetup initialContract={initial} />)

    // User edits draft to 110000 (dirty)
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })

    // Intervening server poll arrives with contract C (target 120000) while draft is dirty
    rerender(<ContractSetup initialContract={{ target: 120000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)

    // Dirty draft remains 110000
    expect(screen.getByLabelText(/Target/).value).toBe('110000')

    // User saves 110000
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))
    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()

    // Delayed pre-save poll delivering contract C (120000) arrives after save resolves
    rerender(<ContractSetup initialContract={{ target: 120000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)

    // Delayed poll with C must NOT overwrite saved 110000
    expect(screen.getByLabelText(/Target/).value).toBe('110000')

    // Polled status arrives with saved contract B (110000)
    rerender(<ContractSetup initialContract={{ target: 110000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('110000')

    // Later genuinely changed contract from another client (target 200000) is adopted on pristine form
    rerender(<ContractSetup initialContract={{ target: 200000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('200000')
  })

  it('rejects multiple stale readbacks of old value after a successful save until acknowledgement', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [] }) }
      if (url === '/api/updown/contract') return { ok: true, json: async () => ({ success: true }) }
      throw new Error(`unexpected ${url}`)
    }))

    const initial = { target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '' }
    const { rerender } = render(<ContractSetup initialContract={initial} />)

    // User saves 110000
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))
    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()

    // First stale readback of pre-save contract 100000 arrives
    rerender(<ContractSetup initialContract={{ ...initial }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('110000')

    // Second delayed readback of pre-save contract 100000 arrives — must NOT overwrite saved draft
    rerender(<ContractSetup initialContract={{ ...initial }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('110000')

    // Authoritative status poll arrives acknowledging saved contract 110000
    rerender(<ContractSetup initialContract={{ target: 110000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('110000')

    // Subsequent genuine change on pristine form is adopted
    rerender(<ContractSetup initialContract={{ target: 200000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('200000')
  })

  it('adopts an external restoration of the pre-save value immediately when revision metadata is present', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [] }) }
      if (url === '/api/updown/contract') return { ok: true, json: async () => ({ success: true }) }
      throw new Error(`unexpected ${url}`)
    }))

    const initial = { target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '', version: 1 }
    const { rerender } = render(<ContractSetup initialContract={initial} />)

    // User saves 110000
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))
    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()

    // External client restored 100000 with a newer server version (version 2)
    rerender(<ContractSetup initialContract={{ target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '', version: 2 }} />)

    // Immediately adopted on the pristine form because version 2 > version 1
    expect(screen.getByLabelText(/Target/).value).toBe('100000')
  })

  it('advances confirmed revision on unchanged values so older delayed responses are rejected', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [] }) }
      throw new Error(`unexpected ${url}`)
    }))

    // Value A / revision 1
    const { rerender } = render(<ContractSetup initialContract={{ target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '', version: 1 }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('100000')

    // Value A / revision 3 (unchanged values, higher revision)
    rerender(<ContractSetup initialContract={{ target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '', version: 3 }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('100000')

    // Delayed value B / revision 2 arrives — must be rejected because 2 <= 3
    rerender(<ContractSetup initialContract={{ target: 110000, stop: 95000, range: 500, direction: 'up', expiry: '', version: 2 }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('100000')
  })

  it('adopts an external restoration of pre-save value after save is acknowledged', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [] }) }
      if (url === '/api/updown/contract') return { ok: true, json: async () => ({ success: true }) }
      throw new Error(`unexpected ${url}`)
    }))

    const initial = { target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '' }
    const { rerender } = render(<ContractSetup initialContract={initial} />)

    // User saves 110000 over 100000
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))
    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()

    // Status poll acknowledges 110000
    rerender(<ContractSetup initialContract={{ target: 110000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('110000')

    // Later, external client legitimately restores 100000 on server
    rerender(<ContractSetup initialContract={{ target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '' }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('100000')
  })

  it('preserves stale-response protection across subsequent server updates using revisions', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (url === '/api/updown/providers') return { ok: true, json: async () => ({ success: true, providers: [] }) }
      if (url === '/api/updown/contract') return { ok: true, json: async () => ({ success: true }) }
      throw new Error(`unexpected ${url}`)
    }))

    // Start with 100000 / revision 1
    const { rerender } = render(<ContractSetup initialContract={{ target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '', version: 1 }} />)

    // User saves 110000
    fireEvent.change(screen.getByLabelText(/Target/), { target: { value: '110000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Contract' }))
    expect(await screen.findByRole('button', { name: 'Saved' })).toBeTruthy()

    // Superseding server update 200000 / revision 3 arrives and is adopted on pristine form
    rerender(<ContractSetup initialContract={{ target: 200000, stop: 95000, range: 500, direction: 'up', expiry: '', version: 3 }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('200000')

    // Delayed pre-save poll with 100000 / revision 1 arrives — must NOT overwrite pristine form
    rerender(<ContractSetup initialContract={{ target: 100000, stop: 95000, range: 500, direction: 'up', expiry: '', version: 1 }} />)
    expect(screen.getByLabelText(/Target/).value).toBe('200000')
  })
})

describe('ContractSetup app quote', () => {
  beforeEach(() => {
    const values = new Map([['updown-screenshot-provider', 'provider-a'], ['updown-screenshot-model', 'model-a']])
    vi.stubGlobal('localStorage', { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) })
  })
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  const upload = async (extracted) => {
    const posts = []
    vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
      if (url === '/api/updown/providers') return { ok: true, status: 200, json: async () => ({ success: true, providers: [{ id: 'provider-a', models: ['model-a'] }] }) }
      if (url === '/api/updown/app-quotes') { posts.push(JSON.parse(options.body)); return { ok: true, status: 200, json: async () => ({ success: true, quote: { halfSpread: 49 } }) } }
      return { ok: true, status: 200, json: async () => ({ success: true, extracted }) }
    }))
    render(<ContractSetup />)
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [new File(['x'], 'x.png', { type: 'image/png' })] } })
    await screen.findByText('Extracted Values')
    return posts
  }
  const select = { screenType: 'select', direction: 'Up', range: 2000, currentPrice: 61118.69, upPrice: 61172, downPrice: 61074, target: 62200, stop: 60200, maxLoss: '-$486.00' }

  it('offers to record a quote from an Up select screen, without recording it', async () => {
    const posts = await upload(select)
    expect(await screen.findByText(/spread \$49 a side/i)).toBeTruthy()
    expect(posts).toHaveLength(1)
    expect(posts[0].preview).toBe(true)
  })

  it('asks for an Up screen when Down is selected', async () => {
    const posts = await upload({ ...select, direction: 'Down' })
    expect(screen.getByText(/select Up in the app and take the screenshot again/i)).toBeTruthy()
    expect(posts).toHaveLength(0)
  })

  it.each([['a position screen', { screenType: 'position', entryPrice: 5 }], ['an order screen', { screenType: 'order', contractPrice: 5 }]])('does not offer it from %s', async (_name, extracted) => {
    const posts = await upload(extracted)
    expect(screen.queryByRole('button', { name: /record quote/i })).toBeNull()
    expect(posts).toHaveLength(0)
  })
})
