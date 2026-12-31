import { normalizeSources } from './sources.js'
import { isPngDataUrl, validateImagePrompt, validateNegativeImagePrompt } from './imageGeneration.js'
import { supabase } from './supabase.js'
import { validateCodingAssistantInput } from './codingAssistant.js'
import { decodePresentationBase64, validatePresentationInput } from './presentationGenerator.js'

const fallbackApiBaseUrl = 'http://127.0.0.1:8000'

export class ApiConfigurationError extends Error {
  constructor() {
    super('NEXUS API configuration is missing or invalid. Set VITE_API_BASE_URL to a valid API URL; production requires HTTPS.')
    this.name = 'ApiConfigurationError'
  }
}

export class ChatRequestError extends Error {
  constructor(message, { category = 'unavailable', retryable = true } = {}) {
    super(message)
    this.name = 'ChatRequestError'
    this.category = category
    this.retryable = retryable
  }
}

const CHAT_ERROR_MESSAGES = {
  timeout: 'The AI took too long to respond. Your message is kept \u2014 tap Retry.',
  provider_timeout: 'The AI took too long to respond. Your message is kept \u2014 tap Retry.',
  rate_limited: 'The AI provider is rate-limited right now. Wait a few seconds, then tap Retry.',
  quota_exhausted: 'The AI provider quota is exhausted right now. Try another model, or retry later.',
  provider_overloaded: 'The AI provider is overloaded right now. Wait a few seconds, then tap Retry.',
  provider_unavailable: 'The AI provider is unavailable right now. Your message is kept \u2014 tap Retry.',
  unavailable: 'The AI provider is unavailable right now. Your message is kept \u2014 tap Retry.',
  network_error: 'Could not reach the AI provider. Check your connection, then tap Retry.',
  invalid_structured_output: 'The AI returned an invalid response. Tap Retry to ask again.',
  empty_response: 'The AI returned an empty response. Tap Retry to ask again.',
}

export function friendlyChatError(category, fallbackMessage) {
  return CHAT_ERROR_MESSAGES[category] || fallbackMessage
    || 'NEXUS could not get a response right now. Your message is kept \u2014 tap Retry.'
}

/** Resolve public Vite API configuration without ever echoing its value in errors. */
export function resolveApiConfiguration({ value, mode = 'development' } = {}) {
  const production = mode === 'production'
  const configured = typeof value === 'string' ? value.trim() : ''
  if (!configured) {
    // Production staging serves the frontend and API from one origin, so an
    // empty base URL means same-origin relative requests (e.g. /api/health).
    return production
      ? { baseUrl: '', error: null }
      : { baseUrl: fallbackApiBaseUrl, error: null }
  }

  try {
    const url = new URL(configured)
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    const loopback = host === 'localhost' || host.endsWith('.localhost')
      || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)
    if (
      !['http:', 'https:'].includes(url.protocol)
      || !url.hostname
      || url.username
      || url.password
      || url.search
      || url.hash
      || (production && (url.protocol !== 'https:' || loopback))
      || (url.protocol === 'http:' && !loopback)
    ) return { baseUrl: '', error: 'invalid' }
    return { baseUrl: configured.replace(/\/+$/, ''), error: null }
  } catch {
    return { baseUrl: '', error: 'invalid' }
  }
}

const apiConfiguration = resolveApiConfiguration({
  value: import.meta.env?.VITE_API_BASE_URL,
  mode: import.meta.env?.MODE || (import.meta.env?.PROD ? 'production' : 'development'),
})
export const apiBaseUrl = apiConfiguration.baseUrl

export function assertApiConfigured(configuration = apiConfiguration) {
  if (configuration.error) throw new ApiConfigurationError()
}

async function apiFetch(input, init) {
  assertApiConfigured()
  return authenticatedFetch(input, init)
}

export async function getSupabaseAccessToken(client = supabase) {
  if (!client?.auth?.getSession) return null
  try {
    const { data, error } = await client.auth.getSession()
    const session = data?.session
    const token = session?.access_token
    if (error || !session?.user || typeof token !== 'string' || !token.trim()) return null
    return token
  } catch {
    // Authentication lookup failures must not expose provider details or break
    // endpoints that are currently public.
    return null
  }
}

function mergeBearerHeader(headers, token) {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    const merged = new Headers(headers)
    merged.set('Authorization', `Bearer ${token}`)
    return merged
  }
  if (Array.isArray(headers)) {
    const merged = headers.filter(([name]) => String(name).toLowerCase() !== 'authorization')
    merged.push(['Authorization', `Bearer ${token}`])
    return merged
  }
  const merged = { ...(headers ?? {}) }
  for (const key of Object.keys(merged)) {
    if (key.toLowerCase() === 'authorization') delete merged[key]
  }
  merged.Authorization = `Bearer ${token}`
  return merged
}

/** Fetch wrapper that resolves the current Supabase session for each request. */
export function createAuthenticatedFetch(client, fetchImplementation) {
  return async (input, init = {}) => {
    let tokenPromise = getSupabaseAccessToken(client)
    let token
    const signal = init.signal
    let abortListener
    if (signal) {
      if (signal.aborted) tokenPromise = Promise.resolve(null)
      else {
        const aborted = new Promise((resolve) => {
          abortListener = () => resolve(null)
          signal.addEventListener('abort', abortListener, { once: true })
        })
        tokenPromise = Promise.race([tokenPromise, aborted])
      }
    }
    try {
      token = await tokenPromise
    } finally {
      if (abortListener) signal.removeEventListener('abort', abortListener)
    }

    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The request was cancelled.', 'AbortError')
    }

    const requestInit = token
      ? { ...init, headers: mergeBearerHeader(init.headers, token) }
      : init
    const requestFetch = fetchImplementation ?? globalThis.fetch
    return requestFetch(input, requestInit)
  }
}

const authenticatedFetch = createAuthenticatedFetch(supabase)

const imageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const imageProviderIds = new Set(['ovhcloud', 'google_gemini', 'cloudflare_workers_ai', 'pollinations'])
const MAX_IMAGE_CONTENT_BYTES = 20 * 1024 * 1024
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]

function safeHistoryImageUrl(imageId, imageUrl) {
  if (!imageIdPattern.test(imageId) || imageUrl !== `/api/images/history/${imageId}/content`) {
    throw new Error('The NEXUS backend returned an invalid image reference.')
  }
  return `${apiBaseUrl}${imageUrl}`
}

/** Fetch private image bytes with the same latest-session Bearer token as JSON API calls. */
export async function fetchImageContent(imageId, { signal, request = authenticatedFetch } = {}) {
  assertApiConfigured()
  if (!imageIdPattern.test(imageId)) throw new Error('Invalid image identifier.')
  const response = await request(`${apiBaseUrl}/api/images/history/${imageId}/content`, {
    headers: { Accept: 'image/png' },
    signal,
  })
  if (!response.ok) {
    let detail = ''
    try {
      const body = await response.json()
      detail = typeof body?.detail === 'string' ? body.detail : ''
    } catch {
      // Keep malformed or non-JSON responses from leaking transport details.
    }
    throw new Error(detail || (response.status === 401
      ? 'Sign in again to view this saved image.'
      : 'The saved image could not be loaded. Please try again.'))
  }

  const contentType = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'image/png') throw new Error('The saved image service returned an unsupported file.')
  const blob = await response.blob()
  if (!(blob instanceof Blob) || blob.size < PNG_SIGNATURE.length || blob.size > MAX_IMAGE_CONTENT_BYTES) {
    throw new Error('The saved image service returned invalid image data.')
  }
  const signature = new Uint8Array(await blob.slice(0, PNG_SIGNATURE.length).arrayBuffer())
  if (PNG_SIGNATURE.some((byte, index) => signature[index] !== byte)) {
    throw new Error('The saved image service returned invalid image data.')
  }
  return blob
}

function createIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
    const random = Math.random() * 16 | 0
    return (character === 'x' ? random : (random & 0x3 | 0x8)).toString(16)
  })
}

export function createImageGenerationIdempotencyManager() {
  let pending = null
  return {
    keyFor(requestIdentity) {
      if (!pending || pending.requestIdentity !== requestIdentity) {
        pending = { requestIdentity, key: createIdempotencyKey() }
      }
      return pending.key
    },
    complete(key) {
      if (pending?.key === key) pending = null
    },
  }
}

export async function fetchBackendHealth({ signal } = {}) {
  const response = await apiFetch(`${apiBaseUrl}/api/health`, {
    headers: { Accept: 'application/json' },
    signal,
  })

  if (!response.ok) {
    throw new Error(`Backend returned HTTP ${response.status}`)
  }

  const health = await response.json()
  if (health.status !== 'ok') {
    throw new Error('Backend returned an unexpected health status')
  }

  return health
}

/** Return the chat model selected by backend configuration, never client input. */
export async function fetchConfiguredChatModel({ signal, request = authenticatedFetch } = {}) {
  assertApiConfigured()
  let response
  try {
    response = await request(`${apiBaseUrl}/api/models/current`, {
      headers: { Accept: 'application/json' },
      signal,
    })
  } catch (error) {
    if (signal?.aborted || error instanceof ApiConfigurationError) throw error
    throw new Error('Could not load the configured NEXUS chat model.')
  }

  if (!response.ok) {
    throw new Error(response.status === 401
      ? 'Sign in or continue as a guest to view the configured chat model.'
      : 'The configured NEXUS chat model could not be loaded.')
  }

  let result
  try {
    result = await response.json()
  } catch {
    throw new Error('The NEXUS backend returned invalid model configuration.')
  }
  if (
    !result
    || (result.model_id !== null && typeof result.model_id !== 'string')
    || typeof result.provider !== 'string'
    || !result.provider.trim()
    || !['configured', 'not_configured'].includes(result.configuration_status)
    || result.configuration_status === 'configured' && !result.model_id?.trim()
  ) {
    throw new Error('The NEXUS backend returned invalid model configuration.')
  }
  return { provider: result.provider, modelId: result.model_id?.trim() || null, status: result.configuration_status }
}

export async function fetchWorkspaceProviderStatus({ signal, request = authenticatedFetch } = {}) {
  assertApiConfigured()
  let response
  try {
    response = await request(`${apiBaseUrl}/api/models/status`, {
      headers: { Accept: 'application/json' },
      signal,
    })
  } catch (error) {
    if (signal?.aborted || error instanceof ApiConfigurationError) throw error
    throw new Error('Provider configuration could not be loaded.')
  }
  if (!response.ok) throw new Error('Provider configuration could not be loaded.')
  let result
  try { result = await response.json() } catch { throw new Error('Provider configuration could not be loaded.') }
  const validStatus = (item) => item
    && [null, 'string'].includes(item.provider_id === null ? null : typeof item.provider_id)
    && [null, 'string'].includes(item.model_id === null ? null : typeof item.model_id)
    && ['configured', 'not_configured', 'unsupported_configuration'].includes(item.configuration_status)
    && item.availability_status === 'not_verified'
  if (!result || !validStatus(result.chat) || !validStatus(result.image)) {
    throw new Error('The backend returned invalid provider configuration.')
  }
  return result
}

export async function fetchChatModelRegistry({ signal, request = authenticatedFetch } = {}) {
  assertApiConfigured()
  let response
  try {
    response = await request(`${apiBaseUrl}/api/models/registry`, { headers: { Accept: 'application/json' }, signal })
  } catch (error) {
    if (signal?.aborted || error instanceof ApiConfigurationError) throw error
    throw new Error('Configured chat models could not be loaded.')
  }
  if (!response.ok) throw new Error(response.status === 401
    ? 'Sign in or continue as a guest to view chat models.'
    : 'Configured chat models could not be loaded.')
  let result
  try { result = await response.json() } catch { throw new Error('The backend returned invalid chat model data.') }
  // Keep this allowlist aligned with the backend's server-owned registry.
  // Providers can be listed even when unconfigured (for accurate setup status).
  const supportedProviders = new Set(['google_gemini', 'openai_compatible', 'groq', 'openrouter'])
  const modelValid = (model) => model
    && typeof model.selection_id === 'string'
    && supportedProviders.has(model.provider_id)
    && typeof model.provider_name === 'string'
    && typeof model.model_id === 'string'
    && typeof model.display_name === 'string'
    && Array.isArray(model.capabilities)
    && model.capabilities.every((capability) => ['chat', 'history', 'pdf_context', 'web_search'].includes(capability))
    && typeof model.configured === 'boolean'
  const providerValid = (provider) => provider
    && supportedProviders.has(provider.provider_id)
    && typeof provider.display_name === 'string'
    && typeof provider.configured === 'boolean'
    && typeof provider.configuration_message === 'string'
  if (!result || !Array.isArray(result.models) || !result.models.every(modelValid)
    || !Array.isArray(result.providers) || !result.providers.every(providerValid)
    || !(result.default_model_id === null || typeof result.default_model_id === 'string')) {
    throw new Error('The backend returned invalid chat model data.')
  }
  return {
    models: result.models.map((model) => ({
      selectionId: model.selection_id, providerId: model.provider_id,
      providerName: model.provider_name, modelId: model.model_id,
      displayName: model.display_name, capabilities: model.capabilities,
      configured: model.configured,
    })),
    providers: result.providers.map((provider) => ({
      providerId: provider.provider_id, displayName: provider.display_name,
      configured: provider.configured, configurationMessage: provider.configuration_message,
      lastStatus: provider.last_status ?? null,
      lastCategory: provider.last_category ?? null,
      lastLatencyMs: provider.last_latency_ms ?? null,
      lastFallbackUsed: provider.last_fallback_used === true,
      lastCheckedAt: provider.last_checked_at ?? null,
    })),
    defaultModelId: result.default_model_id,
  }
}

export async function fetchChatQuota({ signal, request = authenticatedFetch } = {}) {
  assertApiConfigured()
  let response
  try {
    response = await request(`${apiBaseUrl}/api/chat/quota`, {
      headers: { Accept: 'application/json' },
      signal,
    })
  } catch (error) {
    if (signal?.aborted || error instanceof ApiConfigurationError) throw error
    throw new Error('Could not load guest message availability.')
  }
  if (!response.ok) throw new Error('Guest message availability could not be loaded.')
  const result = await response.json()
  if (!result || typeof result.is_guest_limited !== 'boolean') {
    throw new Error('The NEXUS backend returned invalid chat quota information.')
  }
  if (!result.is_guest_limited) return { isGuestLimited: false, limit: null, used: null, remaining: null }
  if (![result.limit, result.used, result.remaining].every(Number.isInteger)
    || result.limit < 1 || result.used < 0 || result.remaining < 0) {
    throw new Error('The NEXUS backend returned invalid chat quota information.')
  }
  return {
    isGuestLimited: true,
    limit: result.limit,
    used: result.used,
    remaining: result.remaining,
  }
}

function normalizeOwnerProfile(value) {
  if (!value || typeof value !== 'object'
    || !['name', 'role', 'project', 'education', 'updated_at'].every((key) => typeof value[key] === 'string' && value[key].trim())) {
    throw new Error('The backend returned invalid owner profile data.')
  }
  return {
    name: value.name.trim(), role: value.role.trim(), project: value.project.trim(),
    education: value.education.trim(), updatedAt: value.updated_at,
  }
}

export async function fetchOwnerProfile({ signal, request = authenticatedFetch } = {}) {
  assertApiConfigured()
  const response = await request(`${apiBaseUrl}/api/owner/profile`, {
    headers: { Accept: 'application/json' }, signal,
  })
  if (response.status === 404) return null
  if (!response.ok) {
    throw new Error(response.status === 401
      ? 'Sign in with the configured owner account to manage owner information.'
      : 'Owner information could not be loaded right now.')
  }
  let value
  try { value = await response.json() } catch { throw new Error('The backend returned invalid owner profile data.') }
  return normalizeOwnerProfile(value)
}

export async function saveOwnerProfile(profile, { signal, request = authenticatedFetch } = {}) {
  assertApiConfigured()
  const payload = {}
  for (const key of ['name', 'role', 'project', 'education']) {
    if (typeof profile?.[key] !== 'string' || !profile[key].trim()) {
      throw new Error('Complete all owner profile fields before saving.')
    }
    payload[key] = profile[key].trim()
  }
  const response = await request(`${apiBaseUrl}/api/owner/profile`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal,
  })
  if (!response.ok) {
    throw new Error(response.status === 404
      ? 'Owner profile is unavailable for this account.'
      : 'Owner information could not be saved right now.')
  }
  let value
  try { value = await response.json() } catch { throw new Error('The backend returned invalid owner profile data.') }
  return normalizeOwnerProfile(value)
}

const resourceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function normalizeTask(value, path = 'task') {
  const invalid = (field) => { throw new Error(`The task service returned invalid task data (${path}.${field}).`) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('object')
  if (!resourceIdPattern.test(value.id)) invalid('id')
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 160) invalid('title')
  if (typeof value.description !== 'string' || value.description.length > 2_000) invalid('description')
  if (!(value.due_at === null || typeof value.due_at === 'string' && Number.isFinite(Date.parse(value.due_at)))) invalid('due_at')
  if (typeof value.timezone !== 'string' || !value.timezone.trim()) invalid('timezone')
  if (!['pending', 'completed'].includes(value.status)) invalid('status')
  if (typeof value.created_at !== 'string') invalid('created_at')
  if (typeof value.updated_at !== 'string') invalid('updated_at')
  if (!(value.completed_at === null || typeof value.completed_at === 'string')) invalid('completed_at')
  return {
    id: value.id,
    title: value.title,
    description: value.description,
    dueAt: value.due_at,
    timezone: value.timezone,
    status: value.status,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
    completedAt: value.completed_at,
  }
}

function normalizeStudyProposal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.topic !== 'string' || !value.topic.trim() || value.topic.length > 200
    || !Number.isInteger(value.duration_minutes)
    || value.duration_minutes < 5 || value.duration_minutes > 180
    || typeof value.confirmation_key !== 'string'
    || !resourceIdPattern.test(value.confirmation_key)) {
    throw new Error('The study assistant returned an invalid study proposal.')
  }
  return {
    topic: value.topic.trim(),
    durationMinutes: value.duration_minutes,
    confirmationKey: value.confirmation_key,
  }
}

function normalizeTaskProposal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.title !== 'string' || !value.title.trim() || value.title.length > 160
    || typeof value.description !== 'string' || value.description.length > 2_000
    || !(value.due_at === null || typeof value.due_at === 'string' && Number.isFinite(Date.parse(value.due_at)))
    || typeof value.timezone !== 'string' || !value.timezone.trim() || value.timezone.length > 64
    || typeof value.confirmation_key !== 'string' || !resourceIdPattern.test(value.confirmation_key)) {
    throw new Error('The task assistant returned an invalid task proposal.')
  }
  return {
    title: value.title.trim(),
    description: value.description,
    dueAt: value.due_at,
    timezone: value.timezone,
    confirmationKey: value.confirmation_key,
  }
}

function normalizeTaskEditProposal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !resourceIdPattern.test(value.task_id)
    || !resourceIdPattern.test(value.confirmation_key)
    || typeof value.expected_updated_at !== 'string' || !Number.isFinite(Date.parse(value.expected_updated_at))) {
    throw new Error('The task assistant returned an invalid edit proposal.')
  }
  const existing = normalizeTask(value.existing, 'task_edit_proposal.existing')
  if (existing.id !== value.task_id || typeof value.clear_due !== 'boolean'
    || !value.updates || typeof value.updates !== 'object' || Array.isArray(value.updates)) {
    throw new Error('The task assistant returned an invalid edit proposal.')
  }
  const updates = {}
  if (Object.hasOwn(value.updates, 'title')) {
    if (typeof value.updates.title !== 'string' || !value.updates.title.trim() || value.updates.title.length > 160) throw new Error('The task assistant returned an invalid edit proposal.')
    updates.title = value.updates.title.trim()
  }
  if (Object.hasOwn(value.updates, 'description')) {
    if (typeof value.updates.description !== 'string' || value.updates.description.length > 2_000) throw new Error('The task assistant returned an invalid edit proposal.')
    updates.description = value.updates.description
  }
  if (Object.hasOwn(value.updates, 'due_at')) {
    if (!(value.updates.due_at === null || typeof value.updates.due_at === 'string' && Number.isFinite(Date.parse(value.updates.due_at)))) throw new Error('The task assistant returned an invalid edit proposal.')
    updates.dueAt = value.updates.due_at
  }
  if (value.clear_due) updates.dueAt = null
  if (Object.hasOwn(value.updates, 'timezone')) {
    if (typeof value.updates.timezone !== 'string' || !value.updates.timezone.trim() || value.updates.timezone.length > 64) throw new Error('The task assistant returned an invalid edit proposal.')
    updates.timezone = value.updates.timezone
  }
  if (!Object.keys(updates).length) throw new Error('The task assistant returned an empty edit proposal.')
  return {
    taskId: value.task_id,
    expectedUpdatedAt: value.expected_updated_at,
    existing,
    updates,
    clearDue: value.clear_due,
    confirmationKey: value.confirmation_key,
  }
}

function normalizeTaskDeleteProposal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !resourceIdPattern.test(value.task_id)
    || !resourceIdPattern.test(value.confirmation_key)
    || typeof value.expected_updated_at !== 'string' || !Number.isFinite(Date.parse(value.expected_updated_at))) {
    throw new Error('The task assistant returned an invalid delete proposal.')
  }
  const existing = normalizeTask(value.existing, 'task_delete_proposal.existing')
  if (existing.id !== value.task_id) {
    throw new Error('The task assistant returned an invalid delete proposal.')
  }
  return {
    taskId: value.task_id,
    expectedUpdatedAt: value.expected_updated_at,
    existing,
    confirmationKey: value.confirmation_key,
  }
}

function normalizeActionProposal(value) {
  const invalid = () => { throw new Error('The action assistant returned an invalid action proposal.') }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !['task_status', 'task_plan', 'memory_save'].includes(value.kind)
    || typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > 300
    || typeof value.confirmation_key !== 'string' || !resourceIdPattern.test(value.confirmation_key)) invalid()
  const proposal = {
    kind: value.kind,
    summary: value.summary.trim(),
    confirmationKey: value.confirmation_key,
  }
  if (value.kind === 'task_status') {
    if (!resourceIdPattern.test(value.task_id)
      || typeof value.expected_updated_at !== 'string' || !Number.isFinite(Date.parse(value.expected_updated_at))
      || !['pending', 'completed'].includes(value.target_status)) invalid()
    const existing = normalizeTask(value.existing, 'action_proposal.existing')
    if (existing.id !== value.task_id) invalid()
    return {
      ...proposal, taskId: value.task_id, expectedUpdatedAt: value.expected_updated_at,
      existing, targetStatus: value.target_status,
    }
  }
  if (value.kind === 'task_plan') {
    if (!Array.isArray(value.tasks) || value.tasks.length < 2 || value.tasks.length > 10) invalid()
    const tasks = value.tasks.map((task) => {
      if (!task || typeof task !== 'object' || Array.isArray(task)
        || typeof task.title !== 'string' || !task.title.trim() || task.title.length > 160
        || typeof task.description !== 'string' || task.description.length > 2_000
        || !(task.due_at === null || typeof task.due_at === 'string' && Number.isFinite(Date.parse(task.due_at)))
        || typeof task.timezone !== 'string' || !task.timezone.trim() || task.timezone.length > 64) invalid()
      return {
        title: task.title.trim(), description: task.description,
        dueAt: task.due_at, timezone: task.timezone,
      }
    })
    return {
      ...proposal,
      planTitle: typeof value.plan_title === 'string' && value.plan_title.trim() ? value.plan_title.trim() : null,
      tasks,
    }
  }
  if (typeof value.memory_content !== 'string' || !value.memory_content.trim()
    || value.memory_content.length > 500) invalid()
  return { ...proposal, memoryContent: value.memory_content.trim() }
}

function normalizeMemory(value) {
  if (!value || typeof value !== 'object' || !resourceIdPattern.test(value.id)
    || typeof value.content !== 'string' || !value.content.trim() || value.content.length > 500
    || typeof value.created_at !== 'string' || typeof value.updated_at !== 'string') {
    throw new Error('The personal memory service returned invalid data.')
  }
  return { id: value.id, content: value.content, createdAt: value.created_at, updatedAt: value.updated_at }
}

async function requestUserResource(path, { method = 'GET', body, signal, request = authenticatedFetch, type = 'task', extraHeaders = {} } = {}) {
  assertApiConfigured()
  let response
  try {
    response = await request(`${apiBaseUrl}/api/${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted || error instanceof ApiConfigurationError) throw error
    throw new Error(type === 'memory'
      ? 'Saved personal information could not be reached. Please try again.'
      : type === 'task-edit'
        ? 'The task update could not be reached. Please try again.'
        : type === 'task-delete'
          ? 'The task deletion could not be reached. Please try again.'
        : 'Your task list could not be reached. Please try again.')
  }
  if (response.status === 204 && response.ok) return null
  let result = null
  try { result = await response.json() } catch {
    if (response.ok) throw new Error(type === 'memory'
      ? 'The personal memory service returned an unreadable response.'
      : 'The task service returned an unreadable response.')
  }
  if (!response.ok) {
    if (response.status === 401) throw new Error('Sign in again to manage your personal workspace.')
    if (response.status === 404) throw new Error(type === 'memory' ? 'Saved information not found.' : 'Task not found.')
    if (response.status === 409 && type === 'memory') throw new Error('You have reached the saved-memory limit. Remove an item before adding another.')
    if (response.status === 409 && type === 'task-edit') throw new Error('This task changed or the confirmation was already used. Review the latest task before trying again.')
    if (response.status === 409 && type === 'task-delete') throw new Error('This task changed or the confirmation was already used. Review the latest task before trying again.')
    if (response.status === 409 && type === 'action') throw new Error('This action changed or the confirmation was already used. Review it before trying again.')
    if (response.status === 422) throw new Error(type === 'memory'
      ? 'Check the saved information and try again.'
      : 'Check the task details and try again.')
    throw new Error(type === 'memory'
      ? 'Saved personal information is temporarily unavailable. Please try again.'
      : 'Your task list is temporarily unavailable. Please try again.')
  }
  return result
}

export async function fetchUserTasks({ signal, request = authenticatedFetch } = {}) {
  const result = await requestUserResource('tasks', { signal, request })
  if (!Array.isArray(result?.tasks)) throw new Error('The task service returned invalid task data.')
  return result.tasks.map((task, index) => normalizeTask(task, `tasks[${index}]`))
}

export async function createUserTask(task, { signal, request = authenticatedFetch, idempotencyKey = null } = {}) {
  if (!task || typeof task.title !== 'string' || !task.title.trim() || task.title.trim().length > 160
    || typeof task.description !== 'string' || task.description.length > 2_000
    || !(task.dueAt === null || task.dueAt === undefined || typeof task.dueAt === 'string' && Number.isFinite(Date.parse(task.dueAt)))
    || typeof task.timezone !== 'string' || !task.timezone.trim()) {
    throw new Error('Enter a task title and valid due-date details.')
  }
  if (idempotencyKey !== null && !resourceIdPattern.test(idempotencyKey)) {
    throw new Error('The task confirmation could not be safely identified. Please cancel and review the proposal again.')
  }
  const value = await requestUserResource('tasks', {
    method: 'POST', body: { title: task.title.trim(), description: task.description.trim(), due_at: task.dueAt || null, timezone: task.timezone }, signal, request,
    ...(idempotencyKey ? { extraHeaders: { 'Idempotency-Key': idempotencyKey } } : {}),
  })
  return normalizeTask(value)
}

export async function updateUserTask(taskId, updates, {
  signal, request = authenticatedFetch, expectedUpdatedAt = null, idempotencyKey = null,
} = {}) {
  if (!resourceIdPattern.test(taskId)) throw new Error('Invalid task identifier.')
  const payload = {}
  for (const [source, target] of [['title', 'title'], ['description', 'description'], ['dueAt', 'due_at'], ['timezone', 'timezone'], ['status', 'status']]) {
    if (Object.hasOwn(updates ?? {}, source)) payload[target] = updates[source]
  }
  if (!Object.keys(payload).length) throw new Error('Provide a task change before saving.')
  if (expectedUpdatedAt !== null && (typeof expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(expectedUpdatedAt)))) throw new Error('The task proposal version is invalid. Please review it again.')
  if (idempotencyKey !== null && !resourceIdPattern.test(idempotencyKey)) throw new Error('The task confirmation could not be safely identified. Please review the proposal again.')
  const extraHeaders = {
    ...(expectedUpdatedAt ? { 'X-Task-Updated-At': expectedUpdatedAt } : {}),
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
  }
  return normalizeTask(await requestUserResource(`tasks/${taskId}`, {
    method: 'PATCH', body: payload, signal, request, type: 'task-edit',
    ...(Object.keys(extraHeaders).length ? { extraHeaders } : {}),
  }))
}

export async function completeUserTask(taskId, { signal, request = authenticatedFetch } = {}) {
  if (!resourceIdPattern.test(taskId)) throw new Error('Invalid task identifier.')
  return normalizeTask(await requestUserResource(`tasks/${taskId}/complete`, { method: 'POST', signal, request }))
}

export async function deleteUserTask(taskId, {
  signal, request = authenticatedFetch, expectedUpdatedAt = null, idempotencyKey = null,
} = {}) {
  if (!resourceIdPattern.test(taskId)) throw new Error('Invalid task identifier.')
  if (expectedUpdatedAt !== null && (typeof expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(expectedUpdatedAt)))) throw new Error('The task proposal version is invalid. Please review it again.')
  if (idempotencyKey !== null && !resourceIdPattern.test(idempotencyKey)) throw new Error('The task confirmation could not be safely identified. Please review the proposal again.')
  const extraHeaders = {
    ...(expectedUpdatedAt ? { 'X-Task-Updated-At': expectedUpdatedAt } : {}),
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
  }
  await requestUserResource(`tasks/${taskId}`, {
    method: 'DELETE', signal, request, type: 'task-delete',
    ...(Object.keys(extraHeaders).length ? { extraHeaders } : {}),
  })
}

export async function executeActionProposal(proposal, { signal, request = authenticatedFetch } = {}) {
  if (!proposal || !resourceIdPattern.test(proposal.confirmationKey ?? '')) {
    throw new Error('The action confirmation could not be safely identified. Please review the proposal again.')
  }
  const body = {
    proposal: {
      kind: proposal.kind,
      summary: proposal.summary,
      confirmation_key: proposal.confirmationKey,
      task_id: proposal.taskId ?? null,
      expected_updated_at: proposal.expectedUpdatedAt ?? null,
      existing: proposal.existing ? {
        id: proposal.existing.id,
        title: proposal.existing.title,
        description: proposal.existing.description,
        due_at: proposal.existing.dueAt,
        timezone: proposal.existing.timezone,
        status: proposal.existing.status,
        created_at: proposal.existing.createdAt,
        updated_at: proposal.existing.updatedAt,
        completed_at: proposal.existing.completedAt,
      } : null,
      target_status: proposal.targetStatus ?? null,
      plan_title: proposal.planTitle ?? null,
      tasks: (proposal.tasks ?? []).map((task) => ({
        title: task.title, description: task.description,
        due_at: task.dueAt, timezone: task.timezone,
      })),
      memory_content: proposal.memoryContent ?? null,
    },
  }
  const result = await requestUserResource('actions/execute', {
    method: 'POST', body, signal, request, type: 'action',
  })
  if (!result || result.status !== 'executed' || result.kind !== proposal.kind) {
    throw new Error('The action service returned an invalid result.')
  }
  return result
}

export async function fetchPersonalMemories({ signal, request = authenticatedFetch } = {}) {
  const result = await requestUserResource('personal-memory', { signal, request, type: 'memory' })
  if (!Array.isArray(result?.memories)) throw new Error('The personal memory service returned invalid data.')
  return result.memories.map(normalizeMemory)
}

export async function createPersonalMemory(content, { signal, request = authenticatedFetch } = {}) {
  if (typeof content !== 'string' || !content.trim() || content.trim().length > 500) {
    throw new Error('Saved information must contain 1 to 500 characters.')
  }
  return normalizeMemory(await requestUserResource('personal-memory', {
    method: 'POST', body: { content: content.trim() }, signal, request, type: 'memory',
  }))
}

export async function updatePersonalMemory(memoryId, content, { signal, request = authenticatedFetch } = {}) {
  if (!resourceIdPattern.test(memoryId)) throw new Error('Invalid saved-information identifier.')
  if (typeof content !== 'string' || !content.trim() || content.trim().length > 500) {
    throw new Error('Saved information must contain 1 to 500 characters.')
  }
  return normalizeMemory(await requestUserResource(`personal-memory/${memoryId}`, {
    method: 'PUT', body: { content: content.trim() }, signal, request, type: 'memory',
  }))
}

export async function deletePersonalMemory(memoryId, { signal, request = authenticatedFetch } = {}) {
  if (!resourceIdPattern.test(memoryId)) throw new Error('Invalid saved-information identifier.')
  await requestUserResource(`personal-memory/${memoryId}`, { method: 'DELETE', signal, request, type: 'memory' })
}


const studyStatuses = ['pack_failed', 'ready', 'studying', 'paused', 'quiz', 'grading_failed', 'completed']

function normalizeStudySession(value) {
  const invalid = () => { throw new Error('The study service returned invalid session data.') }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !resourceIdPattern.test(value.id)
    || !(value.task_id === null || resourceIdPattern.test(value.task_id))
    || typeof value.topic !== 'string' || !value.topic.trim()
    || !Number.isInteger(value.duration_minutes)
    || !studyStatuses.includes(value.status)
    || !Array.isArray(value.notes) || !Array.isArray(value.questions)
    || !Array.isArray(value.answers) || !Array.isArray(value.results)) invalid()
  return {
    id: value.id,
    taskId: value.task_id,
    topic: value.topic,
    durationMinutes: value.duration_minutes,
    status: value.status,
    notes: value.notes,
    questions: value.questions,
    answers: value.answers,
    results: value.results.map((result) => ({
      question: result.question,
      subtopic: result.subtopic,
      yourAnswer: result.your_answer,
      correct: result.correct,
      feedback: result.feedback,
      correctAnswer: result.correct_answer,
    })),
    report: value.report ? {
      score: value.report.score,
      totalQuestions: value.report.total_questions,
      weakTopics: value.report.weak_topics,
      revise: value.report.revise,
      summary: value.report.summary,
      nextStep: value.report.next_step,
      plannedMinutes: value.report.planned_minutes,
      studiedSeconds: value.report.studied_seconds,
    } : null,
    score: value.score,
    totalQuestions: value.total_questions,
    startedAt: value.started_at,
    endsAt: value.ends_at,
    remainingSeconds: value.remaining_seconds,
    studiedSeconds: value.studied_seconds,
    revisionTaskId: value.revision_task_id,
    memoryId: value.memory_id,
    createdAt: value.created_at,
    updatedAt: value.updated_at,
    completedAt: value.completed_at,
    guestMessagesRemaining: value.guest_messages_remaining ?? null,
  }
}

async function requestStudy(path, { method = 'GET', body, signal, request = authenticatedFetch, extraHeaders = {} } = {}) {
  assertApiConfigured()
  let response
  try {
    response = await request(`${apiBaseUrl}/api/${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted || error instanceof ApiConfigurationError) throw error
    throw new Error('Study Sessions could not be reached. Your session is saved — please try again.')
  }
  let result = null
  try { result = await response.json() } catch {
    if (response.ok) throw new Error('The study service returned an unreadable response.')
  }
  if (!response.ok) {
    const detail = result?.detail
    const message = typeof detail === 'string' ? detail
      : typeof detail?.message === 'string' ? detail.message : null
    if (response.status === 401) throw new Error('Sign in again to use Study Sessions.')
    throw new Error(message || 'Study Sessions are temporarily unavailable. Please try again.')
  }
  return result
}

export async function fetchStudySessions({ signal, request = authenticatedFetch } = {}) {
  const result = await requestStudy('study/sessions', { signal, request })
  if (!Array.isArray(result?.sessions)) throw new Error('The study service returned invalid session data.')
  return result.sessions.map(normalizeStudySession)
}

export async function createStudySession({ topic, taskId = null, durationMinutes }, { signal, request = authenticatedFetch, idempotencyKey = null } = {}) {
  return normalizeStudySession(await requestStudy('study/sessions', {
    method: 'POST',
    body: { topic, task_id: taskId, duration_minutes: durationMinutes },
    signal, request,
    ...(idempotencyKey ? { extraHeaders: { 'Idempotency-Key': idempotencyKey } } : {}),
  }))
}

export async function retryStudyPack(sessionId, { signal, request = authenticatedFetch } = {}) {
  if (!resourceIdPattern.test(sessionId)) throw new Error('Invalid study session identifier.')
  return normalizeStudySession(await requestStudy(`study/sessions/${sessionId}/pack`, {
    method: 'POST', signal, request,
  }))
}

export async function studyTimerAction(sessionId, action, { signal, request = authenticatedFetch } = {}) {
  if (!resourceIdPattern.test(sessionId)) throw new Error('Invalid study session identifier.')
  return normalizeStudySession(await requestStudy(`study/sessions/${sessionId}/timer`, {
    method: 'POST', body: { action }, signal, request,
  }))
}

export async function submitStudyAnswers(sessionId, answers, { signal, request = authenticatedFetch } = {}) {
  if (!resourceIdPattern.test(sessionId)) throw new Error('Invalid study session identifier.')
  return normalizeStudySession(await requestStudy(`study/sessions/${sessionId}/answers`, {
    method: 'POST', body: { answers }, signal, request,
  }))
}

export async function retryStudyGrading(sessionId, { signal, request = authenticatedFetch } = {}) {
  if (!resourceIdPattern.test(sessionId)) throw new Error('Invalid study session identifier.')
  return normalizeStudySession(await requestStudy(`study/sessions/${sessionId}/grade`, {
    method: 'POST', signal, request,
  }))
}

export async function confirmStudyRevisionTask(sessionId, timezone, { signal, request = authenticatedFetch } = {}) {
  if (!resourceIdPattern.test(sessionId)) throw new Error('Invalid study session identifier.')
  return normalizeStudySession(await requestStudy(`study/sessions/${sessionId}/confirm-revision-task`, {
    method: 'POST', body: { timezone }, signal, request,
  }))
}

export async function confirmStudyMemory(sessionId, timezone, { signal, request = authenticatedFetch } = {}) {
  if (!resourceIdPattern.test(sessionId)) throw new Error('Invalid study session identifier.')
  return normalizeStudySession(await requestStudy(`study/sessions/${sessionId}/confirm-memory`, {
    method: 'POST', body: { timezone }, signal, request,
  }))
}

function normalizeWeeklySummary(value) {
  const invalid = () => { throw new Error('The study service returned invalid weekly report data.') }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.has_data !== 'boolean'
    || !Number.isInteger(value.total_sessions)
    || !Number.isInteger(value.completed_sessions)
    || !Number.isInteger(value.total_studied_seconds)
    || !Number.isInteger(value.streak_days)
    || !Array.isArray(value.trend) || !Array.isArray(value.weak_topics)
    || !Array.isArray(value.strong_topics) || !Array.isArray(value.revision_tasks)
    || !Array.isArray(value.tips)) invalid()
  const topicCounts = (items) => items
    .filter((item) => item && typeof item.topic === 'string' && Number.isInteger(item.count))
    .map((item) => ({ topic: item.topic, count: item.count }))
  return {
    windowStart: value.window_start,
    windowEnd: value.window_end,
    hasData: value.has_data,
    totalSessions: value.total_sessions,
    completedSessions: value.completed_sessions,
    totalStudiedSeconds: value.total_studied_seconds,
    averageScore: value.average_score,
    averagePercent: value.average_percent,
    streakDays: value.streak_days,
    trend: value.trend.map((day) => ({
      date: day.date,
      sessions: day.sessions,
      completedSessions: day.completed_sessions,
      studiedSeconds: day.studied_seconds,
      averageScore: day.average_score,
    })),
    weakTopics: topicCounts(value.weak_topics),
    strongTopics: topicCounts(value.strong_topics),
    revisionTasks: value.revision_tasks.map((task) => ({
      id: task.id, title: task.title, dueAt: task.due_at, state: task.state,
    })),
    revisionDueTodayCount: value.revision_due_today_count,
    revisionOverdueCount: value.revision_overdue_count,
    unfinishedTopic: value.unfinished_topic,
    suggestedNextTopic: value.suggested_next_topic,
    tips: value.tips.filter((tip) => typeof tip === 'string' && tip.trim()),
    tipsSource: value.tips_source,
  }
}

export async function fetchWeeklyStudySummary({ timezone, includeAiTips = false, signal, request = authenticatedFetch } = {}) {
  const params = new URLSearchParams()
  if (timezone) params.set('timezone', timezone)
  if (includeAiTips) params.set('include_ai_tips', 'true')
  const query = params.toString()
  return normalizeWeeklySummary(await requestStudy(
    `study/weekly-summary${query ? `?${query}` : ''}`, { signal, request },
  ))
}

export async function deleteStudySession(sessionId, { signal, request = authenticatedFetch } = {}) {
  if (!resourceIdPattern.test(sessionId)) throw new Error('Invalid study session identifier.')
  await requestStudy(`study/sessions/${sessionId}`, { method: 'DELETE', signal, request })
}

export class GuestChatQuotaError extends Error {
  constructor(code, message, retryAfter = null, limit = null) {
    super(message)
    this.name = 'GuestChatQuotaError'
    this.code = code
    this.retryAfter = retryAfter
    this.limit = limit
  }
}

export async function sendChatMessage(
  message,
  { history = [], documentContext = [], webSearch = false, modelId = null, timezone = null, preferences = null, signal, timeoutMs = 95_000 } = {},
) {
  assertApiConfigured()
  const controller = new AbortController()
  let timedOut = false
  const abortFromCaller = () => controller.abort(signal?.reason)
  if (signal?.aborted) abortFromCaller()
  else signal?.addEventListener('abort', abortFromCaller, { once: true })
  const timeoutId = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    let response
    try {
      response = await authenticatedFetch(`${apiBaseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message,
          history,
          document_context: documentContext,
          web_search: webSearch,
          ...(typeof modelId === 'string' && modelId.trim() ? { model_id: modelId.trim() } : {}),
          ...(typeof timezone === 'string' && timezone.trim() ? { timezone: timezone.trim() } : {}),
          ...(preferences && typeof preferences === 'object' ? { preferences: {
            response_style: preferences.responseStyle,
            language: preferences.language,
            focus_start_hour: preferences.focusStartHour,
            focus_end_hour: preferences.focusEndHour,
          } } : {}),
        }),
        signal: controller.signal,
      })
    } catch (error) {
      if (timedOut) throw new ChatRequestError(friendlyChatError('timeout'), { category: 'timeout' })
      if (signal?.aborted || error instanceof ApiConfigurationError) throw error
      throw new ChatRequestError(friendlyChatError('network_error'), { category: 'network_error' })
    }

    let result
    try {
      result = await response.json()
    } catch {
      if (timedOut) throw new Error('NEXUS took too long to respond. Please try again.')
      throw new Error('The NEXUS backend returned an unreadable response. Please try again.')
    }

    if (!response.ok) {
      const detail = result.detail
      if (typeof detail === 'string' && detail.trim()) throw new Error(detail)
      if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
        if (detail.code === 'guest_chat_quota_exhausted' || detail.code === 'guest_chat_quota_busy') {
          const retryAfter = Number.parseInt(response.headers.get('Retry-After') || '', 10) || null
          const baseMessage = typeof detail.message === 'string'
            ? detail.message
            : 'Guest chat is temporarily unavailable.'
          throw new GuestChatQuotaError(
            detail.code,
            detail.code === 'guest_chat_quota_busy' && retryAfter
              ? `${baseMessage} Try again in about ${retryAfter} seconds.`
              : baseMessage,
            retryAfter,
            Number.isInteger(detail.limit) && detail.limit > 0 ? detail.limit : null,
          )
        }
        const category = typeof detail.category === 'string' ? detail.category : 'unavailable'
        const backendMessage = typeof detail.message === 'string' ? detail.message : ''
        throw new ChatRequestError(
          CHAT_ERROR_MESSAGES[category] || backendMessage || friendlyChatError(category),
          { category, retryable: detail.retryable !== false },
        )
      }
      if (Array.isArray(detail)) {
        const messages = detail
          .map((item) => typeof item?.msg === 'string' ? item.msg.replace(/^Value error, /, '') : '')
          .filter(Boolean)
        if (messages.length) throw new Error(messages.join(' '))
      }
      if (response.status === 422) throw new Error('Please enter a message of 8,000 characters or fewer.')
      throw new Error('NEXUS could not get a response right now. Please try again.')
    }

    if (typeof result.response !== 'string' || !result.response.trim()) {
      throw new Error('NEXUS returned an empty response. Please try again.')
    }
    const taskProposal = result.task_proposal == null ? null : normalizeTaskProposal(result.task_proposal)
    const taskEditProposal = result.task_edit_proposal == null ? null : normalizeTaskEditProposal(result.task_edit_proposal)
    const taskDeleteProposal = result.task_delete_proposal == null ? null : normalizeTaskDeleteProposal(result.task_delete_proposal)
    const actionProposal = result.action_proposal == null ? null : normalizeActionProposal(result.action_proposal)
    const studyProposal = result.study_proposal == null ? null : normalizeStudyProposal(result.study_proposal)
    return {
      response: result.response.trim(),
      sources: normalizeSources(result.sources),
      ...(taskProposal ? { taskProposal } : {}),
      ...(taskEditProposal ? { taskEditProposal } : {}),
      ...(result.task_edit_pending === true ? { taskEditPending: true } : {}),
      ...(taskDeleteProposal ? { taskDeleteProposal } : {}),
      ...(result.task_delete_pending === true ? { taskDeletePending: true } : {}),
      ...(actionProposal ? { actionProposal } : {}),
      ...(result.action_pending === true ? { actionPending: true } : {}),
      ...(studyProposal ? { studyProposal } : {}),
      ...(Number.isInteger(result.guest_messages_remaining) && result.guest_messages_remaining >= 0
        ? { guestMessagesRemaining: result.guest_messages_remaining }
        : {}),
    }
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

export async function sendCodingAssistantRequest(
  input,
  { modelId = null, signal, timeoutMs = 95_000, request = authenticatedFetch } = {},
) {
  assertApiConfigured()
  const validated = validateCodingAssistantInput(input)
  if (!validated.valid) throw new Error(validated.error)
  const controller = new AbortController()
  let timedOut = false
  const abortFromCaller = () => controller.abort(signal?.reason)
  if (signal?.aborted) abortFromCaller()
  else signal?.addEventListener('abort', abortFromCaller, { once: true })
  const timeoutId = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  try {
    let response
    try {
      response = await request(`${apiBaseUrl}/api/coding/assist`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...validated.value, ...(modelId?.trim() ? { model_id: modelId.trim() } : {}) }),
        signal: controller.signal,
      })
    } catch (error) {
      if (timedOut) throw new Error('The Coding Assistant took too long to respond. Please try again.')
      if (signal?.aborted || error instanceof ApiConfigurationError) throw error
      throw new Error('Could not reach the NEXUS Coding Assistant. Please try again.')
    }
    let result
    try { result = await response.json() } catch { throw new Error('The Coding Assistant returned an unreadable response.') }
    if (!response.ok) {
      const detail = result?.detail
      if (detail && typeof detail === 'object'
        && ['guest_chat_quota_exhausted', 'guest_chat_quota_busy'].includes(detail.code)) {
        const retryAfter = Number.parseInt(response.headers.get('Retry-After') || '', 10) || null
        throw new GuestChatQuotaError(detail.code, typeof detail.message === 'string' ? detail.message : 'Guest AI response availability is limited.', retryAfter, detail.limit ?? null)
      }
      if (detail && typeof detail === 'object' && typeof detail.message === 'string') throw new Error(detail.message)
      if (typeof detail === 'string' && detail) throw new Error(detail)
      if (response.status === 422) throw new Error('Check the selected coding mode and its required fields.')
      throw new Error('The Coding Assistant could not complete this request. Please try again.')
    }
    if (!result || typeof result.response !== 'string' || !result.response.trim() || result.response.length > 30_000) {
      throw new Error('The Coding Assistant returned an invalid response.')
    }
    return {
      response: result.response.trim(),
      ...(Number.isInteger(result.guest_messages_remaining) && result.guest_messages_remaining >= 0
        ? { guestMessagesRemaining: result.guest_messages_remaining } : {}),
    }
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

export async function generatePresentation(
  input,
  { modelId = null, signal, timeoutMs = 90_000, request = authenticatedFetch } = {},
) {
  assertApiConfigured()
  const validated = validatePresentationInput(input)
  if (!validated.valid) throw new Error(validated.error)
  const controller = new AbortController()
  let timedOut = false
  const abortFromCaller = () => controller.abort(signal?.reason)
  if (signal?.aborted) abortFromCaller()
  else signal?.addEventListener('abort', abortFromCaller, { once: true })
  const timeoutId = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  try {
    let response
    try {
      const value = validated.value
      response = await request(`${apiBaseUrl}/api/presentations/generate`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(value.topic ? { topic: value.topic } : { source_text: value.sourceText }),
          slide_count: value.slideCount,
          ...(typeof modelId === 'string' && modelId.trim() ? { model_id: modelId.trim() } : {}),
        }),
        signal: controller.signal,
      })
    } catch (error) {
      if (timedOut) throw new Error('Presentation generation took too long. Please try again.')
      if (signal?.aborted || error instanceof ApiConfigurationError) throw error
      throw new Error('Could not reach the NEXUS Presentation Generator. Please try again.')
    }
    let result
    try { result = await response.json() } catch { throw new Error('The Presentation Generator returned an unreadable response.') }
    if (!response.ok) {
      const detail = result?.detail
      if (detail && typeof detail === 'object' && ['guest_chat_quota_exhausted', 'guest_chat_quota_busy'].includes(detail.code)) {
        const retryAfter = Number.parseInt(response.headers.get('Retry-After') || '', 10) || null
        throw new GuestChatQuotaError(detail.code, typeof detail.message === 'string' ? detail.message : 'Guest AI response availability is limited.', retryAfter, detail.limit ?? null)
      }
      if (detail && typeof detail === 'object' && typeof detail.message === 'string') throw new Error(detail.message)
      if (typeof detail === 'string' && detail) throw new Error(detail)
      if (response.status === 422) throw new Error('Check the topic or PDF text and choose between 3 and 20 slides.')
      throw new Error('NEXUS could not generate the presentation. Please try again.')
    }
    const slides = result?.slides
    if (!result || typeof result.title !== 'string' || !result.title.trim() || result.title.length > 140
      || !Array.isArray(slides) || slides.length !== validated.value.slideCount
      || (typeof result.subtitle !== 'string' || result.subtitle.length > 140)
      || slides.some((slide) => !slide || typeof slide.title !== 'string' || !slide.title.trim() || slide.title.length > 100
        || !Array.isArray(slide.bullets) || slide.bullets.length < 1 || slide.bullets.length > 5
        || slide.bullets.some((bullet) => typeof bullet !== 'string' || !bullet.trim() || bullet.length > 140)
        || typeof slide.speaker_notes !== 'string' || slide.speaker_notes.length > 1_200)) {
      throw new Error('NEXUS returned an invalid slide outline.')
    }
    return {
      title: result.title.trim(),
      subtitle: typeof result.subtitle === 'string' ? result.subtitle : '',
      slides,
      pptx: decodePresentationBase64(result.pptx_base64),
      ...(Number.isInteger(result.guest_messages_remaining) && result.guest_messages_remaining >= 0
        ? { guestMessagesRemaining: result.guest_messages_remaining } : {}),
    }
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

export async function generateImage(
  prompt,
  { signal, timeoutMs = 130_000, variation = null, negativePrompt = '', providerId = null, idempotencyKey = null } = {},
) {
  assertApiConfigured()
  const validation = validateImagePrompt(prompt)
  if (!validation.valid) throw new Error(validation.error)
  const negativeValidation = validateNegativeImagePrompt(negativePrompt)
  if (!negativeValidation.valid) throw new Error(negativeValidation.error)
  if (providerId !== null && !imageProviderIds.has(providerId)) throw new Error('The selected image provider is unavailable.')
  if (variation && (
    !imageIdPattern.test(variation.sourceImageId)
    || !imageIdPattern.test(variation.variationId)
    || typeof variation.title !== 'string'
    || !variation.title.trim()
  )) throw new Error('The selected image variation is invalid.')

  const controller = new AbortController()
  let timedOut = false
  const abortFromCaller = () => controller.abort(signal?.reason)
  if (signal?.aborted) abortFromCaller()
  else signal?.addEventListener('abort', abortFromCaller, { once: true })
  const timeoutId = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    let response
    try {
      const endpoint = variation
        ? `${apiBaseUrl}/api/images/history/${variation.sourceImageId}/variations/generate`
        : `${apiBaseUrl}/api/images/generate`
      const body = variation
        ? {
          variation_id: variation.variationId,
          title: variation.title.trim(),
          prompt: validation.value,
          ...(providerId ? { provider_id: providerId } : {}),
          ...(negativeValidation.value ? { negative_prompt: negativeValidation.value } : {}),
        }
        : {
          prompt: validation.value,
          ...(providerId ? { provider_id: providerId } : {}),
          ...(negativeValidation.value ? { negative_prompt: negativeValidation.value } : {}),
        }
      response = await authenticatedFetch(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey || createIdempotencyKey(),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      if (timedOut) throw new Error('Image generation took too long. Please try again.')
      if (signal?.aborted || error instanceof ApiConfigurationError) throw error
      throw new Error('Could not reach the NEXUS image service. Check that the backend is running and try again.')
    }

    let result
    try {
      result = await response.json()
    } catch {
      throw new Error('The NEXUS backend returned an unreadable image response. Please try again.')
    }

    if (!response.ok) {
      const detail = typeof result.detail === 'string' ? result.detail : ''
      if (response.status === 429) {
        const retryHeader = response.headers.get('Retry-After')
        const retryAfter = retryHeader === null ? Number.NaN : Number(retryHeader)
        const wait = Number.isFinite(retryAfter) && retryAfter > 0
          ? ` Try again ${retryAfter >= 72000 ? 'tomorrow (daily free limit)' : retryAfter >= 5400 ? `in about ${Math.round(retryAfter / 3600)} hours` : retryAfter >= 90 ? `in about ${Math.ceil(retryAfter / 60)} minutes` : `in ${Math.ceil(retryAfter)} seconds`}.`
          : ''
        const error = new Error(detail || ('All configured image providers have hit their free limit — your prompt is kept.' + wait))
        if (Number.isFinite(retryAfter) && retryAfter >= 0) error.retryAfterSeconds = Math.min(86_400, Math.floor(retryAfter))
        throw error
      }
      if (response.status === 422) {
        throw new Error(detail || 'Check your image prompt and try again.')
      }
      throw new Error(detail || 'NEXUS could not generate that image right now. Please try again.')
    }

    if (!isPngDataUrl(result.image_data_url)) {
      throw new Error('NEXUS returned an invalid image. Please try again.')
    }
    const imageUrl = safeHistoryImageUrl(result.image_id, result.image_url)
    return {
      image_data_url: result.image_data_url,
      image_id: result.image_id,
      image_url: imageUrl,
      created_at: result.created_at,
      negative_prompt: typeof result.negative_prompt === 'string' && result.negative_prompt.trim()
        ? result.negative_prompt.trim()
        : negativeValidation.value || null,
      mime_type: 'image/png',
      width: Number.isInteger(result.width) ? result.width : 1024,
      height: Number.isInteger(result.height) ? result.height : 1024,
      ...(result.fallback_used === true ? { fallback_used: true } : {}),
    }
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

export async function getImageProviderRegistry({ signal } = {}) {
  assertApiConfigured()
  const response = await authenticatedFetch(`${apiBaseUrl}/api/images/providers`, {
    headers: { Accept: 'application/json' },
    signal,
  })
  let result
  try {
    result = await response.json()
  } catch {
    throw new Error('The NEXUS backend returned unreadable image provider data.')
  }
  if (!response.ok) {
    const detail = typeof result?.detail === 'string' ? result.detail : ''
    throw new Error(detail || 'Image provider options are temporarily unavailable.')
  }
  const validOption = (provider) => provider
    && imageProviderIds.has(provider.provider_id)
    && typeof provider.model_id === 'string'
    && provider.model_id.length > 0
    && typeof provider.display_name === 'string'
    && typeof provider.configured === 'boolean'
    && typeof provider.supports_negative_prompt === 'boolean'
    && typeof provider.configuration_message === 'string'
  const providerIds = Array.isArray(result?.providers)
    ? result.providers.map((provider) => provider?.provider_id)
    : []
  if (!Array.isArray(result?.providers)
    || result.providers.length < 1
    || result.providers.length > imageProviderIds.size
    || new Set(providerIds).size !== providerIds.length
    || !result.providers.every(validOption)
    || !imageProviderIds.has(result.default_provider_id)
    || !providerIds.includes(result.default_provider_id)) {
    throw new Error('The NEXUS backend returned invalid image provider data.')
  }
  return {
    defaultProviderId: result.default_provider_id,
    providers: result.providers.map((provider) => ({
      providerId: provider.provider_id,
      modelId: provider.model_id,
      displayName: provider.display_name,
      configured: provider.configured,
      supportsNegativePrompt: provider.supports_negative_prompt,
      configurationMessage: provider.configuration_message,
    })),
  }
}

export async function generateImageVariations(sourceImageId, { signal, timeoutMs = 95_000 } = {}) {
  assertApiConfigured()
  if (!imageIdPattern.test(sourceImageId)) throw new Error('Invalid source image identifier.')
  const controller = new AbortController()
  let timedOut = false
  const abortFromCaller = () => controller.abort(signal?.reason)
  if (signal?.aborted) abortFromCaller()
  else signal?.addEventListener('abort', abortFromCaller, { once: true })
  const timeoutId = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    let response
    try {
      response = await authenticatedFetch(`${apiBaseUrl}/api/images/history/${sourceImageId}/variations`, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      })
    } catch (error) {
      if (timedOut) throw new Error('Creating prompt variations took too long. Please try again.')
      if (signal?.aborted || error instanceof ApiConfigurationError) throw error
      throw new Error('Could not reach the NEXUS prompt variation service. Please try again.')
    }

    let result
    try {
      result = await response.json()
    } catch {
      throw new Error('The NEXUS backend returned an unreadable prompt variation response.')
    }
    if (!response.ok) {
      const detail = typeof result.detail === 'string' ? result.detail : ''
      if (response.status === 404) throw new Error(detail || 'The source image is no longer available.')
      if (response.status === 503 || response.status === 504) {
        throw new Error(detail || 'Image prompt variations are temporarily unavailable. Please try again.')
      }
      throw new Error(detail || 'NEXUS could not create prompt variations. Please try again.')
    }
    if (!Array.isArray(result.variations) || result.variations.length !== 3) {
      throw new Error('NEXUS returned an invalid set of prompt variations.')
    }
    const variations = result.variations.map((item) => {
      const validation = validateImagePrompt(item?.prompt)
      if (!imageIdPattern.test(item?.variation_id) || typeof item?.title !== 'string' || !item.title.trim() || !validation.valid) {
        throw new Error('NEXUS returned an invalid prompt variation.')
      }
      return { variation_id: item.variation_id, title: item.title.trim(), prompt: validation.value }
    })
    return variations
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

export async function enhanceImagePrompt(prompt, { signal, timeoutMs = 95_000, negativePrompt = '' } = {}) {
  assertApiConfigured()
  const validation = validateImagePrompt(prompt)
  if (!validation.valid) throw new Error(validation.error)
  const negativeValidation = validateNegativeImagePrompt(negativePrompt)
  if (!negativeValidation.valid) throw new Error(negativeValidation.error)

  const controller = new AbortController()
  let timedOut = false
  const abortFromCaller = () => controller.abort(signal?.reason)
  if (signal?.aborted) abortFromCaller()
  else signal?.addEventListener('abort', abortFromCaller, { once: true })
  const timeoutId = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    let response
    try {
      response = await authenticatedFetch(`${apiBaseUrl}/api/images/enhance-prompt`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: validation.value,
          ...(negativeValidation.value ? { negative_prompt: negativeValidation.value } : {}),
        }),
        signal: controller.signal,
      })
    } catch (error) {
      if (timedOut) throw new Error('Prompt enhancement took too long. Please try again.')
      if (signal?.aborted || error instanceof ApiConfigurationError) throw error
      throw new Error('Could not reach the NEXUS prompt enhancement service. Please try again.')
    }

    let result
    try {
      result = await response.json()
    } catch {
      throw new Error('The NEXUS backend returned an unreadable prompt enhancement response.')
    }
    if (!response.ok) {
      const detail = typeof result.detail === 'string' ? result.detail : ''
      if (response.status === 422) throw new Error(detail || 'Enter a valid image prompt and try again.')
      if (response.status === 503 || response.status === 504) {
        throw new Error(detail || 'Prompt enhancement is temporarily unavailable. Please try again.')
      }
      throw new Error(detail || 'NEXUS could not enhance this prompt right now. Please try again.')
    }

    const enhanced = validateImagePrompt(result.enhanced_prompt)
    if (!enhanced.valid) throw new Error('NEXUS returned an invalid enhanced prompt. Please try again.')
    return enhanced.value
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

export async function getImageHistory({ limit = 20, offset = 0, signal } = {}) {
  assertApiConfigured()
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) })
  const response = await authenticatedFetch(`${apiBaseUrl}/api/images/history?${query}`, {
    headers: { Accept: 'application/json' },
    signal,
  })
  let result
  try {
    result = await response.json()
  } catch {
    throw new Error('The NEXUS backend returned an unreadable image history response.')
  }
  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : 'Image history could not be loaded.')
  if (!Array.isArray(result.items) || !Number.isInteger(result.total)) {
    throw new Error('The NEXUS backend returned invalid image history data.')
  }
  return {
    items: result.items.map((item) => ({
      ...item,
      image_url: safeHistoryImageUrl(item.image_id, item.image_url),
    })),
    total: result.total,
    limit: result.limit,
    offset: result.offset,
  }
}

export async function getImageHistoryEntry(imageId, { signal } = {}) {
  assertApiConfigured()
  if (!imageIdPattern.test(imageId)) throw new Error('Invalid image identifier.')
  const response = await authenticatedFetch(`${apiBaseUrl}/api/images/history/${imageId}`, {
    headers: { Accept: 'application/json' },
    signal,
  })
  let result
  try {
    result = await response.json()
  } catch {
    throw new Error('The NEXUS backend returned an unreadable image history response.')
  }
  if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : 'Image history entry could not be loaded.')
  return { ...result, image_url: safeHistoryImageUrl(result.image_id, result.image_url) }
}

export async function deleteImageHistoryEntry(imageId, { signal } = {}) {
  assertApiConfigured()
  if (!imageIdPattern.test(imageId)) throw new Error('Invalid image identifier.')
  const response = await authenticatedFetch(`${apiBaseUrl}/api/images/history/${imageId}`, {
    method: 'DELETE',
    headers: { Accept: 'application/json' },
    signal,
  })
  let result
  try {
    result = await response.json()
  } catch {
    throw new Error('The NEXUS backend returned an unreadable delete response.')
  }
  if (!response.ok || result.deleted !== true) {
    throw new Error(typeof result.detail === 'string' ? result.detail : 'The image could not be deleted.')
  }
  return true
}

export function uploadPdf(file, { signal, onProgress, timeoutMs = 120_000 } = {}) {
  try {
    assertApiConfigured()
  } catch (error) {
    return Promise.reject(error)
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('The upload was cancelled.', 'AbortError'))
      return
    }

    const request = new XMLHttpRequest()
    const formData = new FormData()
    formData.append('file', file)
    request.open('POST', `${apiBaseUrl}/api/documents/extract`)
    request.timeout = timeoutMs
    let requestSent = false
    let settled = false
    let timeoutId

    const cleanup = () => {
      clearTimeout(timeoutId)
      signal?.removeEventListener('abort', abortRequest)
    }
    const abortRequest = () => {
      if (settled) return
      settled = true
      cleanup()
      if (requestSent) request.abort()
      reject(new DOMException('The upload was cancelled.', 'AbortError'))
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    timeoutId = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      if (requestSent) request.abort()
      reject(new Error('PDF extraction took too long. Please try again.'))
    }, timeoutMs)

    request.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(Math.min(100, Math.round((event.loaded / event.total) * 100)))
    }
    request.onload = () => {
      if (settled) return
      settled = true
      cleanup()
      let result
      try {
        result = JSON.parse(request.responseText)
      } catch {
        reject(new Error('The NEXUS backend returned an unreadable upload response.'))
        return
      }
      if (request.status < 200 || request.status >= 300) {
        const detail = typeof result.detail === 'string' ? result.detail : ''
        reject(new Error(detail || 'NEXUS could not process this PDF. Please try another file.'))
        return
      }
      if (
        typeof result.document_id !== 'string'
        || typeof result.extracted_text !== 'string'
        || !Number.isInteger(result.page_count)
      ) {
        reject(new Error('The NEXUS backend returned incomplete PDF information.'))
        return
      }
      const validMethods = new Set(['selectable_text', 'ocr', 'mixed', 'none'])
      const validPage = (page) => page && Number.isInteger(page.page_number)
        && page.page_number >= 1 && page.page_number <= result.page_count
        && Number.isInteger(page.character_count) && page.character_count >= 0
        && validMethods.has(page.extraction_method)
      const validChunk = (chunk) => chunk && typeof chunk.chunk_id === 'string'
        && chunk.document_id === result.document_id
        && Number.isInteger(chunk.page_number) && chunk.page_number >= 1 && chunk.page_number <= result.page_count
        && ['selectable_text', 'ocr', 'mixed'].includes(chunk.extraction_method)
        && typeof chunk.text === 'string' && chunk.text.trim().length > 0 && chunk.text.length <= 6000
      if (
        (result.pages !== undefined && (!Array.isArray(result.pages) || !result.pages.every(validPage)))
        || (result.chunks !== undefined && (!Array.isArray(result.chunks) || !result.chunks.every(validChunk)))
        || (result.processing_status !== undefined && result.processing_status !== 'ready')
      ) {
        reject(new Error('The NEXUS backend returned invalid PDF page or chunk information.'))
        return
      }
      const pages = Array.isArray(result.pages) ? result.pages.map((page) => ({
        pageNumber: page.page_number,
        characterCount: page.character_count,
        extractionMethod: page.extraction_method,
      })) : []
      const chunks = Array.isArray(result.chunks) ? result.chunks.map((chunk) => ({
        chunkId: chunk.chunk_id,
        documentId: chunk.document_id,
        pageNumber: chunk.page_number,
        extractionMethod: chunk.extraction_method,
        text: chunk.text,
      })) : []
      resolve({ ...result, pages, chunks, processingStatus: result.processing_status ?? 'ready' })
    }
    request.onerror = () => {
      fail(new Error('Could not reach the NEXUS backend to upload this PDF.'))
    }
    request.ontimeout = () => {
      fail(new Error('PDF extraction took too long. Please try again.'))
    }
    request.onabort = () => {
      fail(new DOMException('The upload was cancelled.', 'AbortError'))
    }
    signal?.addEventListener('abort', abortRequest, { once: true })
    getSupabaseAccessToken().then((token) => {
      if (settled) return
      try {
        if (token) request.setRequestHeader('Authorization', `Bearer ${token}`)
        requestSent = true
        request.send(formData)
      } catch {
        fail(new Error('The PDF upload could not be started.'))
      }
    })
  })
}

// ---------------------------------------------------------------------------
// Phase 4B reminder preferences + Web Push. Ownership is the verified
// bearer token only; the VAPID private key never reaches the frontend.
// ---------------------------------------------------------------------------

async function requestReminderResource(path, { method = 'GET', body, signal, request = authenticatedFetch } = {}) {
  assertApiConfigured()
  let response
  try {
    response = await request(`${apiBaseUrl}/api/${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted || error instanceof ApiConfigurationError) throw error
    throw new Error('Reminder settings could not be reached. Please try again.')
  }
  if (response.status === 204 && response.ok) return null
  let result = null
  try { result = await response.json() } catch {
    if (response.ok) throw new Error('Reminder settings returned an unreadable response.')
  }
  if (!response.ok) {
    if (response.status === 401) throw new Error('Sign in again to manage reminder settings.')
    // 409 carries an honest, user-safe explanation (push not configured /
    // no subscription yet); surface it instead of a generic failure.
    if (response.status === 409 && typeof result?.detail === 'string') throw new Error(result.detail)
    throw new Error('Reminder settings are temporarily unavailable. Please try again.')
  }
  return result
}

function normalizeReminderPreferences(value) {
  if (!value || typeof value !== 'object'
    || typeof value.reminders_enabled !== 'boolean'
    || ![15, 60, 1440].includes(value.lead_minutes)
    || typeof value.timezone !== 'string' || !value.timezone
    || typeof value.synced !== 'boolean') {
    throw new Error('The backend returned invalid reminder preferences.')
  }
  return {
    enabled: value.reminders_enabled,
    leadMinutes: value.lead_minutes,
    timezone: value.timezone,
    synced: value.synced,
  }
}

export async function fetchReminderPreferences({ signal, request = authenticatedFetch } = {}) {
  return normalizeReminderPreferences(
    await requestReminderResource('reminders/preferences', { signal, request }),
  )
}

export async function saveReminderPreferences(preferences, { signal, request = authenticatedFetch } = {}) {
  if (!preferences || typeof preferences.enabled !== 'boolean'
    || ![15, 60, 1440].includes(preferences.leadMinutes)
    || typeof preferences.timezone !== 'string' || !preferences.timezone) {
    throw new Error('Choose valid reminder settings before saving.')
  }
  return normalizeReminderPreferences(await requestReminderResource('reminders/preferences', {
    method: 'PUT',
    body: {
      reminders_enabled: preferences.enabled,
      lead_minutes: preferences.leadMinutes,
      timezone: preferences.timezone,
    },
    signal,
    request,
  }))
}

export async function fetchPushStatus({ signal, request = authenticatedFetch } = {}) {
  const value = await requestReminderResource('push/status', { signal, request })
  if (!value || typeof value !== 'object'
    || typeof value.configured !== 'boolean'
    || !(value.public_key === null || typeof value.public_key === 'string')
    || !Number.isInteger(value.subscription_count) || value.subscription_count < 0) {
    throw new Error('The backend returned invalid push status.')
  }
  return {
    configured: value.configured,
    publicKey: value.public_key,
    subscriptionCount: value.subscription_count,
    lastDeliveryStatus: typeof value.last_delivery_status === 'string' ? value.last_delivery_status : null,
    lastDeliveryAt: typeof value.last_delivery_at === 'string' ? value.last_delivery_at : null,
    lastDeliveryError: typeof value.last_delivery_error === 'string' ? value.last_delivery_error : null,
  }
}

export async function savePushSubscription(subscription, { signal, request = authenticatedFetch, userAgent = '' } = {}) {
  if (!subscription || typeof subscription.endpoint !== 'string'
    || typeof subscription.keys?.p256dh !== 'string'
    || typeof subscription.keys?.auth !== 'string') {
    throw new Error('The browser returned an invalid push subscription.')
  }
  const value = await requestReminderResource('push/subscriptions', {
    method: 'POST',
    body: {
      endpoint: subscription.endpoint,
      keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
      user_agent: typeof userAgent === 'string' ? userAgent.slice(0, 300) : '',
    },
    signal,
    request,
  })
  if (!value || value.subscribed !== true || !Number.isInteger(value.subscription_count)) {
    throw new Error('The backend returned invalid push subscription data.')
  }
  return { subscribed: true, subscriptionCount: value.subscription_count }
}

export async function deletePushSubscription(endpoint, { signal, request = authenticatedFetch } = {}) {
  if (typeof endpoint !== 'string' || !endpoint) throw new Error('Invalid push subscription.')
  await requestReminderResource('push/subscriptions', {
    method: 'DELETE', body: { endpoint }, signal, request,
  })
}

export async function sendTestPushNotification({ signal, request = authenticatedFetch } = {}) {
  const value = await requestReminderResource('push/test', { method: 'POST', signal, request })
  if (!value || ![value.sent, value.failed, value.removed, value.subscription_count]
    .every((count) => Number.isInteger(count) && count >= 0)) {
    throw new Error('The backend returned an invalid test notification result.')
  }
  return {
    sent: value.sent,
    failed: value.failed,
    removed: value.removed,
    subscriptionCount: value.subscription_count,
  }
}
