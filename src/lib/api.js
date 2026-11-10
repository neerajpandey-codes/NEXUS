import { normalizeSources } from './sources.js'
import { isPngDataUrl, validateImagePrompt, validateNegativeImagePrompt } from './imageGeneration.js'
import { supabase } from './supabase.js'

const fallbackApiBaseUrl = 'http://127.0.0.1:8000'

export class ApiConfigurationError extends Error {
  constructor() {
    super('NEXUS API configuration is missing or invalid. Set VITE_API_BASE_URL to a valid API URL; production requires HTTPS.')
    this.name = 'ApiConfigurationError'
  }
}

/** Resolve public Vite API configuration without ever echoing its value in errors. */
export function resolveApiConfiguration({ value, mode = 'development' } = {}) {
  const production = mode === 'production'
  const configured = typeof value === 'string' ? value.trim() : ''
  if (!configured) {
    return production
      ? { baseUrl: '', error: 'missing' }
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
    || typeof result.model_id !== 'string'
    || !result.model_id.trim()
    || result.provider !== 'Google Gemini'
    || result.configuration_status !== 'configured'
  ) {
    throw new Error('The NEXUS backend returned invalid model configuration.')
  }
  return { provider: result.provider, modelId: result.model_id, status: result.configuration_status }
}

export async function sendChatMessage(
  message,
  { history = [], documentContext = [], webSearch = false, signal, timeoutMs = 70_000 } = {},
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
        body: JSON.stringify({ message, history, document_context: documentContext, web_search: webSearch }),
        signal: controller.signal,
      })
    } catch (error) {
      if (timedOut) throw new Error('NEXUS took too long to respond. Please try again.')
      if (signal?.aborted || error instanceof ApiConfigurationError) throw error
      throw new Error('Could not reach the NEXUS backend. Check that it is running and try again.')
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
      if (detail && typeof detail === 'object') {
        const message = typeof detail.message === 'string' ? detail.message : ''
        const category = typeof detail.category === 'string' ? detail.category.replaceAll('_', ' ') : ''
        const providerStatus = Number.isInteger(detail.provider_status) ? ` (HTTP ${detail.provider_status})` : ''
        if (message) throw new Error(`${category ? `${category}${providerStatus}: ` : ''}${message}`)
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
    return { response: result.response.trim(), sources: normalizeSources(result.sources) }
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

export async function generateImage(
  prompt,
  { signal, timeoutMs = 130_000, variation = null, negativePrompt = '' } = {},
) {
  assertApiConfigured()
  const validation = validateImagePrompt(prompt)
  if (!validation.valid) throw new Error(validation.error)
  const negativeValidation = validateNegativeImagePrompt(negativePrompt)
  if (!negativeValidation.valid) throw new Error(negativeValidation.error)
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
          ...(negativeValidation.value ? { negative_prompt: negativeValidation.value } : {}),
        }
        : {
          prompt: validation.value,
          ...(negativeValidation.value ? { negative_prompt: negativeValidation.value } : {}),
        }
      response = await authenticatedFetch(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Idempotency-Key': createIdempotencyKey(),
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
        const error = new Error(detail || 'Image generation is temporarily rate-limited. Please try again shortly.')
        const retryHeader = response.headers.get('Retry-After')
        const retryAfter = retryHeader === null ? Number.NaN : Number(retryHeader)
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
    }
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

export async function generateImageVariations(sourceImageId, { signal, timeoutMs = 70_000 } = {}) {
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

export async function enhanceImagePrompt(prompt, { signal, timeoutMs = 70_000 } = {}) {
  assertApiConfigured()
  const validation = validateImagePrompt(prompt)
  if (!validation.valid) throw new Error(validation.error)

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
        body: JSON.stringify({ prompt: validation.value }),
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
      resolve(result)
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
