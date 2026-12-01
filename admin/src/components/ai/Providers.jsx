import Button from '../ui/Button'
import { useState, useEffect, useRef, useId } from 'react'
import ModalDialog from '../ModalDialog'
import DestructiveConfirmation from '../DestructiveConfirmation'
import { apiGet, apiPost, apiPut, apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { createRunLifecycle, RUN_NOTICE } from '../../utils/runLifecycle.mjs'
import { useNotify } from '../useToast'

const PROVIDER_TYPES = { cli: 'CLI (unavailable)', api: 'API' }

// A run record without endTime is either live or was interrupted; only the
// per-run metadata (isActive) can tell them apart, so each is looked up.
async function classifyRun(run) {
  if (run.endTime) return 'done'
  const result = await apiGet(`/api/runs/${run.id}`)
  // The run record carries its own `success` flag, so a failed run is `ok: false` to the client but its metadata is still readable.
  const readable = result.status >= 200 && result.status < 300 && result.data && typeof result.data === 'object'
  const meta = readable ? result.data : null
  if (!meta) return 'unavailable'
  if (meta.endTime) return 'done'
  return meta.isActive === false ? 'interrupted' : 'active'
}

const RUN_STATUS_LABELS = {
  active: 'Running...',
  interrupted: 'Interrupted',
  unavailable: 'Status unavailable',
  done: 'Finished',
}

// Distinguishes a failed read from a legitimately empty one: resolves to
// { data } on success, or { error } for a network failure, non-OK status or an
// unreadable body, so callers never render a failure as "nothing configured".
async function readJson(url, label) {
  const result = await apiGet(url)
  if (result.ok) return { data: result.data }
  if (result.status === 0) return { error: `Could not load ${label}: the server is unreachable.` }
  if (result.data === null) {
    return { error: result.status < 400 ? `Could not load ${label}: the response was unreadable.` : `Could not load ${label} (HTTP ${result.status}).` }
  }
  const reason = typeof result.data.error === 'string' && result.data.error.trim() ? `: ${result.data.error}` : ` (HTTP ${result.status}).`
  return { error: `Could not load ${label}${reason}` }
}

// Throws the operator-facing reason when a provider write was not accepted.
// The gateway may answer `{ errors: [...] }` (validation) instead of `{ error }`.
function requireAccepted(result) {
  if (result.ok) return
  const body = result.data
  const hasReason = typeof body?.error === 'string' && body.error.trim()
  if (!hasReason && Array.isArray(body?.errors) && body.errors.length) throw new Error(body.errors.join(', '))
  throw new Error(describeMutationFailure(result))
}

export default function AIProviders() {
  const providerSelectId = useId()
  const promptTextareaId = useId()
  const [providers, setProviders] = useState([])
  const [activeProviderId, setActiveProviderId] = useState(null)
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [editingProvider, setEditingProvider] = useState(null)
  const [deleteProvider, setDeleteProvider] = useState(null)
  const [testResults, setTestResults] = useState({})
  const [runs, setRuns] = useState([])
  const [confirmClearHistory, setConfirmClearHistory] = useState(false)
  const [showRunner, setShowRunner] = useState(false)
  const [runPrompt, setRunPrompt] = useState('')
  const [runningId, setRunningId] = useState(null)
  const [runOutput, setRunOutput] = useState('')
  const [runNotice, setRunNotice] = useState(null)
  const [stopPending, setStopPending] = useState(false)
  const [runStatuses, setRunStatuses] = useState({})
  const notify = useNotify()
  const [providersLoaded, setProvidersLoaded] = useState(false)
  const [providersError, setProvidersError] = useState('')
  const [runsError, setRunsError] = useState('')
  const [sampleProviders, setSampleProviders] = useState([])
  const [samplesError, setSamplesError] = useState('')
  const [showSamples, setShowSamples] = useState(false)
  const [loadingSamples, setLoadingSamples] = useState(false)
  const [runPending, setRunPending] = useState(false)
  const [mutationPending, setMutationPending] = useState({})
  const mutationLocks = useRef(new Set())
  const loadDataRef = useRef(null)
  const loadGenerationRef = useRef(0)
  const samplesGenerationRef = useRef(0)
  const reconciledRef = useRef(false)
  const mountedRef = useRef(false)
  const operatorRunActionRef = useRef(false)
  const lifecycleRef = useRef(null)
  if (!lifecycleRef.current) {
    lifecycleRef.current = createRunLifecycle({
      setRunningId,
      setRunOutput,
      setPending: setRunPending,
      setStopPending,
      setRunNotice,
      refreshRuns: () => loadDataRef.current?.(),
    })
  }

  // The lifecycle owner holds every runner timer and in-flight read; unmounting
  // invalidates its generation so no pending continuation can revive polling on
  // a detached view. Server-side work is only cancelled by an explicit Stop.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      lifecycleRef.current.dispose()
    }
  }, [])

  // Reloads overlap (mount, post-mutation, run-lifecycle refresh); only the
  // newest may commit. A failed read keeps the last good list and reports the
  // failure instead of replacing it with an empty one.
  const loadData = async () => {
    const generation = ++loadGenerationRef.current
    const [providersRes, runsRes] = await Promise.all([
      readJson('/api/providers', 'providers'),
      readJson('/api/runs?limit=20', 'recent runs'),
    ])
    if (generation !== loadGenerationRef.current || !mountedRef.current) return
    if (providersRes.data) {
      const loadedProviders = Array.isArray(providersRes.data.providers) ? providersRes.data.providers : []
      setProviders(loadedProviders)
      setActiveProviderId(loadedProviders.some(provider => provider.id === providersRes.data.activeProvider && provider.type === 'api')
        ? providersRes.data.activeProvider
        : null)
      setProvidersLoaded(true)
      setProvidersError('')
    } else {
      setProvidersError(providersRes.error)
    }
    setLoading(false)
    if (!runsRes.data) {
      setRunsError(runsRes.error)
      return
    }
    const loadedRuns = Array.isArray(runsRes.data.runs) ? runsRes.data.runs : []
    setRuns(loadedRuns)
    setRunsError('')
    await reconcileRuns(loadedRuns, generation)
  }

  // Server-side runs outlive the page. Classify every unfinished record, and on
  // the first load re-attach to the newest live (else interrupted) one so its
  // progress, output and Stop are visible again without creating a second run.
  const reconcileRuns = async (loadedRuns, generation) => {
    const unfinished = loadedRuns.filter(run => !run.endTime)
    const entries = await Promise.all(unfinished.map(async run => [run.id, await classifyRun(run)]))
    if (generation !== loadGenerationRef.current || !mountedRef.current) return
    setRunStatuses(Object.fromEntries(entries))
    if (reconciledRef.current) return
    reconciledRef.current = true
    // An explicit operator choice made while classification was pending wins.
    if (operatorRunActionRef.current) return
    const outstanding = entries.find(([, status]) => status === 'active')
      || entries.find(([, status]) => status === 'interrupted')
    if (!outstanding) return
    setShowRunner(true)
    lifecycleRef.current.attach(outstanding[0])
  }

  // Keep the lifecycle owner's run-list refresh pointed at the current closure
  // without rebuilding the owner (and losing its generation) on every render.
  useEffect(() => { loadDataRef.current = loadData })
  useEffect(() => { loadDataRef.current() }, [])

  const handleSetActive = async (id) => {
    await runMutation('active', () => apiPut('/api/providers/active', { id }, { allowEmpty: true }), () => setActiveProviderId(id))
  }

  const runMutation = async (key, request, onSuccess, onFailure) => {
    if (mutationLocks.current.has(key)) return
    mutationLocks.current.add(key)
    setMutationPending(prev => ({ ...prev, [key]: true }))
    try {
      requireAccepted(await request())
      onSuccess?.()
    } catch (error) {
      notify('error', error.message || 'The change could not be saved. Please try again.')
      onFailure?.(error)
    } finally {
      mutationLocks.current.delete(key)
      setMutationPending(prev => ({ ...prev, [key]: false }))
    }
  }

  const handleTest = async (id) => {
    setTestResults(prev => ({ ...prev, [id]: { testing: true } }))
    const result = await apiPost(`/api/providers/${id}/test`)
    setTestResults(prev => ({ ...prev, [id]: result.data && typeof result.data === 'object' ? result.data : { success: false, error: result.error } }))
  }

  const handleDelete = async (provider) => {
    const key = `delete:${provider.id}`
    if (mutationLocks.current.has(key)) throw new Error('This provider is already being deleted.')
    mutationLocks.current.add(key)
    setMutationPending(prev => ({ ...prev, [key]: true }))
    try {
      requireAccepted(await apiDelete(`/api/providers/${provider.id}`, { allowEmpty: true }))
      await loadData()
    } finally {
      mutationLocks.current.delete(key)
      setMutationPending(prev => ({ ...prev, [key]: false }))
    }
  }

  const handleToggleEnabled = async (provider) => {
    await runMutation(`enabled:${provider.id}`, () => apiPut(`/api/providers/${provider.id}`, { ...provider, enabled: !provider.enabled }, { allowEmpty: true }), loadData)
  }

  const handleRefreshModels = async (id) => {
    await runMutation(`refresh:${id}`, () => apiPost(`/api/providers/${id}/refresh-models`, undefined, { allowEmpty: true }), loadData)
  }

  const handleExecuteRun = () => {
    if (!runPrompt.trim() || !activeProviderId) return
    operatorRunActionRef.current = true
    lifecycleRef.current.execute({ providerId: activeProviderId, prompt: runPrompt })
  }

  const handleStopRun = (runId) => {
    operatorRunActionRef.current = true
    lifecycleRef.current.stop(runId)
  }

  const handleAttachRun = (runId) => {
    operatorRunActionRef.current = true
    setShowRunner(true)
    lifecycleRef.current.attach(runId)
  }

  // Loads the persisted full prompt into the editor. Nothing runs until the
  // operator presses Execute, so a rerun is always an explicit new run.
  const handleRerun = async (runId) => {
    const result = await apiGet(`/api/runs/${runId}/prompt`, { asText: true })
    if (!result.ok) {
      notify('error', `Could not load the original prompt${result.status ? ` (HTTP ${result.status})` : ''}.`)
      return
    }
    setRunPrompt(result.data)
    setShowRunner(true)
  }

  const handleDeleteRun = (runId) => runMutation(
    `delete-run:${runId}`,
    () => apiDelete(`/api/runs/${runId}`, { allowEmpty: true }),
    loadData,
    loadData,
  )

  const handleClearHistory = async () => {
    requireAccepted(await apiDelete('/api/runs?filter=all'))
    await loadData()
  }

  const handleLoadSamples = async () => {
    setLoadingSamples(true)
    setShowSamples(true)
    setSamplesError('')
    // Repeated clicks overlap; only the newest read may commit.
    const generation = ++samplesGenerationRef.current
    const { data, error } = await readJson('/api/providers/samples', 'sample providers')
    if (generation !== samplesGenerationRef.current || !mountedRef.current) return
    if (data) setSampleProviders((Array.isArray(data.providers) ? data.providers : []).filter(provider => provider.type === 'api'))
    else setSamplesError(error)
    setLoadingSamples(false)
  }

  const handleAddSample = async (provider) => {
    if (provider.type !== 'api') return
    if (mutationLocks.current.has('sample-all')) return
    await runMutation(`sample:${provider.id}`, () => apiPost('/api/providers', provider, { allowEmpty: true }), () => { setSampleProviders(prev => prev.filter(p => p.id !== provider.id)); loadData() })
  }

  const handleAddAllSamples = async () => {
    if ([...mutationLocks.current].some(key => key.startsWith('sample:'))) return
    let addedAny = false
    await runMutation('sample-all', async () => {
      for (const provider of sampleProviders.filter(sample => sample.type === 'api')) {
        requireAccepted(await apiPost('/api/providers', provider, { allowEmpty: true }))
        addedAny = true
        setSampleProviders(prev => prev.filter(sample => sample.id !== provider.id))
      }
      return { ok: true }
    }, () => { setSampleProviders([]); loadData() }, () => { if (addedAny) loadData() })
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-gray-400">Loading providers...</div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {deleteProvider && (
        <DestructiveConfirmation
          title={`Delete provider "${deleteProvider.name}"?`}
          confirmLabel="Delete provider"
          onClose={() => setDeleteProvider(null)}
          onConfirm={() => handleDelete(deleteProvider)}
        >
          {deleteProvider.id === activeProviderId ? 'This is your default provider. ' : ''}
          {`This removes ${deleteProvider.name} and its saved API key from Critical Mass. Features that use it (Sentinel AI classification, prompt runs) stop until another provider is set up. This can't be undone.`}
        </DestructiveConfirmation>
      )}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <h1 className="text-2xl font-bold text-white">AI Providers</h1>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={handleLoadSamples}>
            {loadingSamples ? 'Loading...' : 'Load Samples'}
          </Button>
          <Button onClick={() => setShowRunner(!showRunner)}>
            {showRunner ? 'Hide Runner' : 'Run Prompt'}
          </Button>
          <Button variant="secondary" onClick={() => { setEditingProvider(null); setShowForm(true) }}>
            Add Provider
          </Button>
        </div>
      </div>


      {/* Prompt Runner */}
      {showRunner && (
        <div className="bg-gray-800 border border-gray-700 rounded-xl p-4 space-y-4">
          <div className="flex flex-col sm:flex-row gap-2 sm:gap-4">
            <select
              id={providerSelectId}
              aria-label="Select Provider"
              value={activeProviderId || ''}
              disabled={Boolean(mutationPending.active)}
              onChange={(e) => handleSetActive(e.target.value)}
              className="px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-white w-full sm:w-auto"
            >
              <option value="">Select Provider</option>
              {providers.filter(p => p.enabled && p.type === 'api').map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>

          <textarea
            id={promptTextareaId}
            aria-label="Prompt"
            value={runPrompt}
            onChange={(e) => setRunPrompt(e.target.value)}
            placeholder="Enter your prompt..."
            rows={3}
            className="w-full px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-white resize-none focus:border-indigo-500 focus:outline-hidden"
          />

          <div className="flex justify-between items-center">
            <Button
              variant="success"
              onClick={handleExecuteRun}
              disabled={!runPrompt.trim() || !activeProviderId || !!runningId || runPending}
            >
              {runningId || runPending ? 'Running...' : 'Execute'}
            </Button>
            {runningId && (
              <Button
                variant="destructive"
                onClick={() => handleStopRun()}
                disabled={stopPending}
              >
                {stopPending ? 'Stopping...' : runNotice?.kind === RUN_NOTICE.STOP ? 'Retry Stop' : 'Stop'}
              </Button>
            )}
          </div>

          {runningId && (
            <p className="text-xs text-gray-400 font-mono truncate">
              <span className="inline-block w-2 h-2 rounded-full bg-yellow-500 animate-pulse mr-2" />
              Run {runningId} is in progress on the server
            </p>
          )}

          {runNotice && (
            <div role="alert" className="flex flex-col sm:flex-row sm:items-center gap-2 text-sm text-red-400">
              <span>{runNotice.message}</span>
              {runNotice.kind === RUN_NOTICE.READ && (
                <Button
                  variant="secondary"
                  size="compact"
                  className="shrink-0"
                  onClick={() => lifecycleRef.current.refresh()}
                >
                  Retry
                </Button>
              )}
            </div>
          )}

          {runOutput && (
            <div className="bg-gray-900 border border-gray-700 rounded-lg p-3 max-h-64 overflow-auto">
              <pre className="text-sm text-gray-300 font-mono whitespace-pre-wrap">{runOutput}</pre>
            </div>
          )}
        </div>
      )}

      {/* Sample Providers */}
      {showSamples && sampleProviders.length > 0 && (
        <div className="bg-gray-800 border border-gray-700 rounded-xl p-4 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h2 className="text-lg font-semibold text-white">Available Sample Providers</h2>
            <div className="flex gap-2">
              <Button
                variant="success"
                onClick={handleAddAllSamples}
                disabled={Boolean(mutationPending['sample-all'] || Object.keys(mutationPending).some(key => key.startsWith('sample:') && mutationPending[key]))}
              >
                {mutationPending['sample-all'] ? 'Adding...' : `Add All (${sampleProviders.length})`}
              </Button>
              <Button variant="quiet" size="compact" onClick={() => setShowSamples(false)}>
                Close
              </Button>
            </div>
          </div>
          <div className="grid gap-3">
            {sampleProviders.map(sp => (
              <div key={sp.id} className="bg-gray-900 border border-gray-700 rounded-lg p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-white font-medium">{sp.name}</span>
                    <span className={`text-xs px-2 py-0.5 rounded ${
                      sp.type === 'cli' ? 'bg-blue-500/20 text-blue-400' : 'bg-purple-500/20 text-purple-400'
                    }`}>
                      {PROVIDER_TYPES[sp.type] || sp.type}
                    </span>
                  </div>
                  <div className="text-sm text-gray-400 mt-1 space-y-0.5">
                    {sp.type === 'cli' && (
                      <p className="wrap-break-word">Command: <code className="text-gray-300 break-all">{sp.command} {sp.args?.join(' ')}</code></p>
                    )}
                    {sp.type === 'api' && (
                      <p className="wrap-break-word">Endpoint: <code className="text-gray-300 break-all">{sp.endpoint}</code></p>
                    )}
                    {sp.models?.length > 0 && (
                      <p className="text-xs">Models: {sp.models.join(', ')}</p>
                    )}
                    {sp.envVars && Object.keys(sp.envVars).length > 0 && (
                      <p className="text-xs">Env: {Object.keys(sp.envVars).join(', ')}</p>
                    )}
                  </div>
                </div>
                <Button
                  className="shrink-0"
                  onClick={() => handleAddSample(sp)}
                  disabled={Boolean(mutationPending[`sample:${sp.id}`] || mutationPending['sample-all'])}
                >
                  {mutationPending[`sample:${sp.id}`] ? 'Adding...' : 'Add'}
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      {showSamples && samplesError && !loadingSamples && (
        <div role="alert" className="bg-gray-800 border border-gray-700 rounded-xl p-4 text-center">
          <p className="text-red-400">{samplesError}</p>
          <div className="mt-2 flex justify-center gap-4">
            <Button variant="link" size="compact" onClick={handleLoadSamples}>Retry</Button>
            <Button variant="quiet" size="compact" onClick={() => setShowSamples(false)}>Close</Button>
          </div>
        </div>
      )}

      {showSamples && !samplesError && sampleProviders.length === 0 && !loadingSamples && (
        <div className="bg-gray-800 border border-gray-700 rounded-xl p-4 text-center">
          <p className="text-gray-400">No supported API sample providers are available.</p>
          <Button variant="link" size="compact" className="mt-2" onClick={() => setShowSamples(false)}>Close</Button>
        </div>
      )}

      {providersError && (
        <div role="alert" className="flex flex-col sm:flex-row sm:items-center gap-2 text-sm text-red-400">
          <span>{providersLoaded ? `${providersError} Showing the last loaded providers.` : providersError}</span>
          <Button variant="secondary" size="compact" className="shrink-0" onClick={loadData}>
            Retry
          </Button>
        </div>
      )}

      {/* Provider List */}
      <div className="grid gap-4">
        {providers.map(provider => (
          <div
            key={provider.id}
            className={`bg-gray-800 border rounded-xl p-4 ${
              provider.id === activeProviderId ? 'border-indigo-500' : 'border-gray-700'
            }`}
          >
            <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
              <div className="flex-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-lg font-semibold text-white">{provider.name}</h3>
                  <span className={`text-xs px-2 py-0.5 rounded ${
                    provider.type === 'cli' ? 'bg-blue-500/20 text-blue-400' : 'bg-purple-500/20 text-purple-400'
                  }`}>
                    {PROVIDER_TYPES[provider.type] || provider.type}
                  </span>
                  {provider.id === activeProviderId && (
                    <span className="text-xs px-2 py-0.5 rounded-sm bg-indigo-500/20 text-indigo-400">DEFAULT</span>
                  )}
                  {provider.type === 'cli' && (
                    <span className="text-xs px-2 py-0.5 rounded-sm bg-yellow-500/20 text-yellow-300">UNAVAILABLE</span>
                  )}
                  {provider.type === 'api' && !provider.enabled && (
                    <span className="text-xs px-2 py-0.5 rounded-sm bg-gray-500/20 text-gray-400">DISABLED</span>
                  )}
                </div>

                <div className="mt-2 text-sm text-gray-400 space-y-1">
                  {provider.type === 'cli' && (
                    <p role="status">CLI providers are unsupported and cannot be tested, enabled, or used to run prompts. Edit this provider to convert it to an API configuration, or delete it.</p>
                  )}
                  {provider.type === 'api' && (
                    <p className="wrap-break-word">Endpoint: <code className="text-gray-300 break-all">{provider.endpoint}</code></p>
                  )}
                  {provider.models?.length > 0 && (
                    <p>Models: {provider.models.slice(0, 3).join(', ')}{provider.models.length > 3 ? ` +${provider.models.length - 3}` : ''}</p>
                  )}
                  {provider.defaultModel && (
                    <p className="wrap-break-word">Default: <code className="text-gray-300 break-all">{provider.defaultModel}</code></p>
                  )}
                  {(provider.lightModel || provider.mediumModel || provider.heavyModel) && (
                    <p className="text-xs">
                      Tiers:
                      {provider.lightModel && <span className="ml-1 text-green-400">{provider.lightModel}</span>}
                      {provider.mediumModel && <span className="ml-1 text-yellow-400">{provider.mediumModel}</span>}
                      {provider.heavyModel && <span className="ml-1 text-red-400">{provider.heavyModel}</span>}
                    </p>
                  )}
                </div>

                {testResults[provider.id] && !testResults[provider.id].testing && (
                  <div className={`mt-2 text-sm ${testResults[provider.id].success ? 'text-green-400' : 'text-red-400'}`}>
                    {testResults[provider.id].success
                      ? `Available${testResults[provider.id].version ? ` (${testResults[provider.id].version})` : ''}`
                      : `${testResults[provider.id].error}`
                    }
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {provider.type === 'api' && (
                  <Button
                    variant="secondary"
                    size="compact"
                    onClick={() => handleTest(provider.id)}
                    disabled={testResults[provider.id]?.testing}
                  >
                    {testResults[provider.id]?.testing ? 'Testing...' : 'Test'}
                  </Button>
                )}

                {provider.type === 'api' && (
                  <Button
                    variant="secondary"
                    size="compact"
                    onClick={() => handleRefreshModels(provider.id)}
                    disabled={Boolean(mutationPending[`refresh:${provider.id}`])}
                  >
                    Refresh
                  </Button>
                )}

                {provider.type === 'api' && (
                  <Button
                    variant={provider.enabled ? 'soft-warning' : 'soft-success'}
                    size="compact"
                    onClick={() => handleToggleEnabled(provider)}
                    disabled={Boolean(mutationPending[`enabled:${provider.id}`])}
                  >
                    {provider.enabled ? 'Disable' : 'Enable'}
                  </Button>
                )}

                {provider.type === 'api' && provider.id !== activeProviderId && provider.enabled && (
                  <Button
                    variant="soft-info"
                    size="compact"
                    onClick={() => handleSetActive(provider.id)}
                    disabled={Boolean(mutationPending.active)}
                  >
                    Set Default
                  </Button>
                )}

                <Button
                  variant="secondary"
                  size="compact"
                  onClick={() => { setEditingProvider(provider); setShowForm(true) }}
                >
                  Edit
                </Button>

                <Button
                  variant="soft-danger"
                  size="compact"
                  onClick={() => setDeleteProvider(provider)}
                  disabled={Boolean(mutationPending[`delete:${provider.id}`])}
                >
                  Delete
                </Button>
              </div>
            </div>
          </div>
        ))}

        {providersLoaded && providers.length === 0 && (
          <div className="text-center py-12 text-gray-400">
            <p>No providers configured.</p>
            <Button className="mt-3" onClick={handleLoadSamples}>
              Load Sample Providers
            </Button>
          </div>
        )}
      </div>

      {/* Recent Runs */}
      {confirmClearHistory && (
        <DestructiveConfirmation
          title="Clear run history?"
          confirmLabel="Clear history"
          onConfirm={handleClearHistory}
          onClose={() => setConfirmClearHistory(false)}
        >
          This permanently deletes saved prompts and responses for all finished and interrupted runs. Active runs will continue.
        </DestructiveConfirmation>
      )}
      {runsError && (
        <div role="alert" className="mt-8 flex flex-col sm:flex-row sm:items-center gap-2 text-sm text-red-400">
          <span>{runs.length > 0 ? `${runsError} Showing the last loaded runs.` : runsError}</span>
          <Button variant="secondary" size="compact" className="shrink-0" onClick={loadData}>
            Retry
          </Button>
        </div>
      )}
      <div className="mt-8">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <h2 className="text-xl font-bold text-white">Recent Runs</h2>
          <Button variant="soft-danger" size="compact" onClick={() => setConfirmClearHistory(true)}>
            Clear History
          </Button>
        </div>
        {runs.length > 0 && (
          <div className="space-y-2">
            {runs.map(run => {
              const status = run.endTime ? 'done' : runStatuses[run.id]
              const attached = runningId === run.id
              return (
                <div
                  key={run.id}
                  className="bg-gray-800 border border-gray-700 rounded-lg p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="flex items-start sm:items-center gap-3 min-w-0">
                    <span className={`w-2 h-2 rounded-full shrink-0 mt-1.5 sm:mt-0 ${
                      run.success === true ? 'bg-green-500' :
                      run.success === false || status === 'interrupted' ? 'bg-red-500' :
                      status === 'unavailable' ? 'bg-gray-500' :
                      'bg-yellow-500 animate-pulse'
                    }`} />
                    <div className="min-w-0">
                      <p className="text-sm text-white truncate">{run.prompt}</p>
                      <p className="text-xs text-gray-400">
                        {run.providerName} &middot; {new Date(run.startTime).toLocaleString()}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0 pl-5 sm:pl-0">
                    <span className={`text-sm ${status === 'interrupted' ? 'text-red-400' : 'text-gray-400'}`}>
                      {run.duration ? `${(run.duration / 1000).toFixed(1)}s` : (RUN_STATUS_LABELS[status] || 'Checking...')}
                    </span>
                    <Button
                      variant="secondary"
                      size="compact"
                      onClick={() => handleAttachRun(run.id)}
                      disabled={attached}
                    >
                      {status === 'active' ? (attached ? 'Attached' : 'Attach') : 'View'}
                    </Button>
                    {status === 'active' && (
                      <Button
                        variant="soft-danger"
                        size="compact"
                        onClick={() => handleStopRun(run.id)}
                        disabled={stopPending}
                      >
                        Stop
                      </Button>
                    )}
                    {status !== 'active' && status !== undefined && (
                      <Button
                        variant="secondary"
                        size="compact"
                        onClick={() => handleRerun(run.id)}
                        title="Load the full original prompt into the runner; nothing runs until Execute"
                      >
                        Rerun
                      </Button>
                    )}
                    {(status === 'done' || status === 'interrupted') && (
                      <Button
                        variant="soft-danger"
                        size="compact"
                        aria-label="Delete run"
                        onClick={() => handleDeleteRun(run.id)}
                        disabled={mutationPending[`delete-run:${run.id}`]}
                      >
                        Delete
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Provider Form Modal */}
      {showForm && (
        <ProviderForm
          provider={editingProvider}
          onClose={() => { setShowForm(false); setEditingProvider(null) }}
          onSave={() => { setShowForm(false); setEditingProvider(null); loadData() }}
        />
      )}
    </div>
  )
  }

// Module scope on purpose: declared inside ProviderForm it would be a new
// component type on every render, remounting the input after each keystroke.
function ModelSelect({ label, color, value, field, availableModels, setFormData }) {
  const fieldId = useId()
  return (
    <div>
      <label htmlFor={fieldId} className="block text-xs text-gray-400 mb-1">
        <span className={`inline-block w-2 h-2 rounded-full ${color} mr-1`}></span>
        {label}
      </label>
      {availableModels.length > 0 ? (
        <select
          id={fieldId}
          value={value}
          onChange={(e) => setFormData(prev => ({ ...prev, [field]: e.target.value }))}
          className="w-full px-2 py-1.5 bg-gray-900 border border-gray-700 rounded-lg text-white text-sm focus:border-indigo-500 focus:outline-hidden"
        >
          <option value="">None</option>
          {availableModels.map(m => <option key={m} value={m}>{m}</option>)}
        </select>
      ) : (
        <input
          id={fieldId}
          type="text"
          value={value}
          onChange={(e) => setFormData(prev => ({ ...prev, [field]: e.target.value }))}
          className="w-full px-2 py-1.5 bg-gray-900 border border-gray-700 rounded-lg text-white text-sm focus:border-indigo-500 focus:outline-hidden"
        />
      )}
    </div>
  )
}

function ProviderForm({ provider, onClose, onSave }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const pendingLock = useRef(false)
  const [formData, setFormData] = useState({
    name: provider?.name || '',
    type: 'api',
    endpoint: provider?.endpoint || '',
    apiKey: provider?.apiKey || '',
    models: provider?.models || [],
    defaultModel: provider?.defaultModel || '',
    lightModel: provider?.lightModel || '',
    mediumModel: provider?.mediumModel || '',
    heavyModel: provider?.heavyModel || '',
    timeout: provider?.timeout || 300000,
    enabled: provider?.enabled !== false
  })

  // Local state for textarea input to avoid premature parsing on each keystroke
  const [modelsText, setModelsText] = useState((provider?.models || []).join(', '))

  // Sync modelsText when provider changes (e.g., switching between providers in modal)
  useEffect(() => {
    setModelsText((provider?.models || []).join(', '))
  }, [provider?.id, provider?.models])

  const availableModels = formData.models || []

  const parseModelsText = (text) => {
    return text.split(',').map(m => m.trim()).filter(Boolean)
  }

  const handleModelsBlur = () => {
    const models = parseModelsText(modelsText)
    setFormData(prev => ({ ...prev, models }))
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (pendingLock.current) return
    pendingLock.current = true
    setPending(true)
    setError('')
    // Parse modelsText in case the user hasn't blurred from the textarea yet
    const models = parseModelsText(modelsText)
    const data = {
      ...formData,
      models,
      timeout: parseInt(formData.timeout)
    }

    try {
      requireAccepted(provider
        ? await apiPut(`/api/providers/${provider.id}`, data, { allowEmpty: true })
        : await apiPost('/api/providers', data, { allowEmpty: true }))
      onSave()
    } catch (submitError) {
      setError(submitError.message || 'The provider could not be saved. Please try again.')
    } finally {
      pendingLock.current = false
      setPending(false)
    }
  }

  const nameInputId = useId()
  const headingId = useId()
  const endpointInputId = useId()
  const apiKeyInputId = useId()
  const availableModelsId = useId()
  const defaultModelId = useId()
  const timeoutInputId = useId()
  const enabledCheckboxId = useId()

  return (
    <ModalDialog onClose={onClose} labelledBy={headingId} maxWidthClassName="max-w-lg">
      <div>
        <h2 id={headingId} className="text-xl font-bold text-white mb-4">
          {provider ? 'Edit Provider' : 'Add Provider'}
        </h2>
        {provider?.type === 'cli' && (
          <p role="status" className="mb-4 text-sm text-yellow-300">
            This legacy CLI provider is unavailable. Enter an API endpoint and save to convert it, or cancel and delete it.
          </p>
        )}
        <form onSubmit={handleSubmit} className="space-y-4">
          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
          <div>
            <label htmlFor={nameInputId} className="block text-sm text-gray-400 mb-1">Name *</label>
            <input
              id={nameInputId}
              autoFocus
              type="text"
              value={formData.name}
              onChange={(e) => setFormData(prev => ({ ...prev, name: e.target.value }))}
              required
              className="w-full px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-white focus:border-indigo-500 focus:outline-hidden"
            />
          </div>

          <div>
            <span className="block text-sm text-gray-400 mb-1">Type</span>
            <span className="text-sm text-white">API</span>
          </div>

          <>
              <div>
                <label htmlFor={endpointInputId} className="block text-sm text-gray-400 mb-1">Endpoint *</label>
                <input
                  id={endpointInputId}
                  type="url"
                  value={formData.endpoint}
                  onChange={(e) => setFormData(prev => ({ ...prev, endpoint: e.target.value }))}
                  placeholder="http://localhost:1234/v1"
                  required={formData.type === 'api'}
                  className="w-full px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-white focus:border-indigo-500 focus:outline-hidden"
                />
              </div>
              <div>
                <label htmlFor={apiKeyInputId} className="block text-sm text-gray-400 mb-1">API Key</label>
                <input
                  id={apiKeyInputId}
                  type="password"
                  value={formData.apiKey}
                  onChange={(e) => setFormData(prev => ({ ...prev, apiKey: e.target.value }))}
                  className="w-full px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-white focus:border-indigo-500 focus:outline-hidden"
                />
              </div>
          </>

          <div>
            <label htmlFor={availableModelsId} className="block text-sm text-gray-400 mb-1">
              Available Models
              {formData.type === 'api' && <span className="text-xs text-gray-400 ml-2">(Use Refresh after saving)</span>}
            </label>
            <textarea
              id={availableModelsId}
              value={modelsText}
              onChange={(e) => setModelsText(e.target.value)}
              onBlur={handleModelsBlur}
              placeholder="model-1, model-2, model-3"
              rows={2}
              className="w-full px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-white resize-none focus:border-indigo-500 focus:outline-hidden"
            />
          </div>

          <div>
            <label htmlFor={defaultModelId} className="block text-sm text-gray-400 mb-1">Default Model</label>
            {availableModels.length > 0 ? (
              <select
                id={defaultModelId}
                value={formData.defaultModel}
                onChange={(e) => setFormData(prev => ({ ...prev, defaultModel: e.target.value }))}
                className="w-full px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-white focus:border-indigo-500 focus:outline-hidden"
              >
                <option value="">None</option>
                {availableModels.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            ) : (
              <input
                id={defaultModelId}
                type="text"
                value={formData.defaultModel}
                onChange={(e) => setFormData(prev => ({ ...prev, defaultModel: e.target.value }))}
                placeholder="claude-sonnet-4-6"
                className="w-full px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-white focus:border-indigo-500 focus:outline-hidden"
              />
            )}
          </div>

          {/* Model Tiers */}
          <div className="border-t border-gray-700 pt-4 mt-4">
            <h4 className="text-sm font-medium text-gray-300 mb-3">Model Tiers</h4>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <ModelSelect label="Light (fast)" color="bg-green-500" value={formData.lightModel} field="lightModel" availableModels={availableModels} setFormData={setFormData} />
              <ModelSelect label="Medium (balanced)" color="bg-yellow-500" value={formData.mediumModel} field="mediumModel" availableModels={availableModels} setFormData={setFormData} />
              <ModelSelect label="Heavy (powerful)" color="bg-red-500" value={formData.heavyModel} field="heavyModel" availableModels={availableModels} setFormData={setFormData} />
            </div>
          </div>

          <div>
            <label htmlFor={timeoutInputId} className="block text-sm text-gray-400 mb-1">Timeout (ms)</label>
            <input
              id={timeoutInputId}
              type="number"
              value={formData.timeout}
              onChange={(e) => setFormData(prev => ({ ...prev, timeout: e.target.value }))}
              className="w-full px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-white focus:border-indigo-500 focus:outline-hidden"
            />
          </div>

          <label htmlFor={enabledCheckboxId} className="flex items-center gap-2">
            <input
              id={enabledCheckboxId}
              type="checkbox"
              checked={formData.enabled}
              onChange={(e) => setFormData(prev => ({ ...prev, enabled: e.target.checked }))}
              className="w-4 h-4 rounded-sm border-gray-700 bg-gray-900"
            />
            <span className="text-sm text-gray-400">Enabled</span>
          </label>

          <div className="flex justify-end gap-3 pt-4">
            <Button variant="quiet" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? 'Saving...' : provider ? 'Save' : 'Create'}
            </Button>
          </div>
        </form>
      </div>
    </ModalDialog>
  )
}
