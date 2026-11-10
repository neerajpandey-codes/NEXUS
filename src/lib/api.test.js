import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { ApiConfigurationError, assertApiConfigured, createAuthenticatedFetch, deleteImageHistoryEntry, enhanceImagePrompt, fetchConfiguredChatModel, fetchImageContent, generateImage, generateImageVariations, getImageHistory, resolveApiConfiguration, sendChatMessage, uploadPdf } from './api.js'
import { createImageObjectUrlCache } from '../hooks/useAuthenticatedImage.js'
import { getConversationContext, initialConversations } from '../data/chatData.js'

const originalFetch = globalThis.fetch
const originalXMLHttpRequest = globalThis.XMLHttpRequest

afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.XMLHttpRequest = originalXMLHttpRequest
})

test('API configuration keeps the development localhost fallback only in development', () => {
  assert.deepEqual(resolveApiConfiguration({ mode: 'development' }), {
    baseUrl: 'http://127.0.0.1:8000', error: null,
  })
  assert.deepEqual(resolveApiConfiguration({ mode: 'production' }), { baseUrl: '', error: 'missing' })
  assert.throws(() => assertApiConfigured({ error: 'missing' }), ApiConfigurationError)
})

test('API configuration accepts valid HTTPS production URLs and trims trailing slashes', () => {
  assert.deepEqual(resolveApiConfiguration({ value: 'https://api.example.com/v1///', mode: 'production' }), {
    baseUrl: 'https://api.example.com/v1', error: null,
  })
})

test('API configuration rejects unsafe URLs without echoing configured values', () => {
  for (const value of [
    'not a URL',
    'http://api.example.com',
    'http://localhost:8000',
    'https://[::1]:8000',
    'https://user:password@api.example.com',
    'https://api.example.com?token=secret-value',
    'javascript:alert(1)',
  ]) {
    const result = resolveApiConfiguration({ value, mode: 'production' })
    assert.deepEqual(result, { baseUrl: '', error: 'invalid' })
    assert.equal(JSON.stringify(result).includes('secret-value'), false)
  }
})

test('explicit development URLs must be valid and use HTTPS unless loopback', () => {
  assert.equal(resolveApiConfiguration({ value: 'http://127.0.0.1:8000', mode: 'development' }).error, null)
  assert.equal(resolveApiConfiguration({ value: 'http://[::1]:8000', mode: 'development' }).error, null)
  assert.equal(resolveApiConfiguration({ value: 'https://api.example.com', mode: 'development' }).error, null)
  assert.equal(resolveApiConfiguration({ value: 'http://api.example.com', mode: 'development' }).error, 'invalid')
})

test('authenticated fetch reads the current session and attaches its bearer token', async () => {
  let requested
  const client = { auth: { getSession: async () => ({
    data: { session: { user: { id: 'user-1' }, access_token: 'current-access-token' } },
    error: null,
  }) } }
  const request = createAuthenticatedFetch(client, async (url, options) => {
    requested = { url, options }
    return new Response('{}')
  })
  const options = { headers: { Accept: 'application/json', 'X-Request-Id': 'request-1' } }

  await request('/api/protected', options)

  assert.equal(requested.options.headers.Authorization, 'Bearer current-access-token')
  assert.equal(requested.options.headers.Accept, 'application/json')
  assert.equal(requested.options.headers['X-Request-Id'], 'request-1')
  assert.equal(options.headers.Authorization, undefined)
})

test('configured chat model comes from the server endpoint, not a client selection', async () => {
  let requestDetails
  const result = await fetchConfiguredChatModel({ request: async (url, options) => {
    requestDetails = { url, options }
    return new Response(JSON.stringify({
      provider: 'Google Gemini',
      model_id: 'server-configured-model',
      configuration_status: 'configured',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  } })

  assert.match(requestDetails.url, /\/api\/models\/current$/)
  assert.equal(requestDetails.options.method, undefined)
  assert.deepEqual(result, { provider: 'Google Gemini', modelId: 'server-configured-model', status: 'configured' })
})

test('configured model loader rejects errors and malformed or unsupported model data safely', async () => {
  await assert.rejects(
    fetchConfiguredChatModel({ request: async () => new Response('{}', { status: 401 }) }),
    /Sign in or continue as a guest/,
  )
  await assert.rejects(
    fetchConfiguredChatModel({ request: async () => new Response(JSON.stringify({ provider: 'OpenAI', model_id: 'client-model', configuration_status: 'configured' })) }),
    /invalid model configuration/,
  )
})

test('requests without a session preserve their original options and headers', async () => {
  let requestedOptions
  const client = { auth: { getSession: async () => ({ data: { session: null }, error: null }) } }
  const request = createAuthenticatedFetch(client, async (_url, options) => {
    requestedOptions = options
    return new Response('{}')
  })
  const options = { headers: { Accept: 'application/json' }, body: 'unchanged' }

  await request('/api/public', options)

  assert.equal(requestedOptions, options)
  assert.deepEqual(requestedOptions.headers, { Accept: 'application/json' })
})

test('a refreshed session token is read for each request', async () => {
  let token = 'first-token'
  let getSessionCalls = 0
  const client = { auth: { getSession: async () => {
    getSessionCalls += 1
    return { data: { session: { user: { id: 'user-1' }, access_token: token } }, error: null }
  } } }
  const seenTokens = []
  const request = createAuthenticatedFetch(client, async (_url, options) => {
    seenTokens.push(options.headers.Authorization)
    return new Response('{}')
  })

  await request('/api/one')
  token = 'refreshed-token'
  await request('/api/two')

  assert.deepEqual(seenTokens, ['Bearer first-token', 'Bearer refreshed-token'])
  assert.equal(getSessionCalls, 2)
})

test('session lookup failures do not expose errors or block public requests', async () => {
  let requestedOptions
  const client = { auth: { getSession: async () => { throw new Error('sensitive session detail') } } }
  const request = createAuthenticatedFetch(client, async (_url, options) => {
    requestedOptions = options
    return new Response('{}')
  })
  const options = { headers: { Accept: 'application/json' } }

  await request('/api/health', options)

  assert.equal(requestedOptions, options)
  assert.equal(JSON.stringify(requestedOptions).includes('sensitive'), false)
})

test('saved image content uses the authenticated API request and validates PNG bytes', async () => {
  let requested
  const client = { auth: { getSession: async () => ({
    data: { session: { user: { id: 'user-1' }, access_token: 'image-access-token' } },
    error: null,
  }) } }
  const request = createAuthenticatedFetch(client, async (url, options) => {
    requested = { url, options }
    return new Response(new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1])], { type: 'image/png' }), {
      status: 200,
      headers: { 'Content-Type': 'image/png' },
    })
  })

  const blob = await fetchImageContent('81c1a84a-93a8-4e03-a709-d97746b0ab29', { request })

  assert.match(requested.url, /\/api\/images\/history\/81c1a84a-93a8-4e03-a709-d97746b0ab29\/content$/)
  assert.equal(requested.options.headers.Authorization, 'Bearer image-access-token')
  assert.equal(requested.options.headers.Accept, 'image/png')
  assert.equal(blob.type, 'image/png')
  assert.equal(blob.size, 9)
})

test('saved image content reports auth errors without exposing response internals', async () => {
  const request = async () => new Response(JSON.stringify({ detail: 'Authentication required.' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  })
  await assert.rejects(
    fetchImageContent('81c1a84a-93a8-4e03-a709-d97746b0ab29', { request }),
    /Authentication required\./,
  )
  await assert.rejects(
    fetchImageContent('../private', { request }),
    /Invalid image identifier/,
  )
})

test('shared image object URLs deduplicate consumers and revoke after final release', async () => {
  let loadCalls = 0
  let resolveLoad
  const revoked = []
  const scheduled = []
  const cache = createImageObjectUrlCache({
    loadBlob: () => { loadCalls += 1; return new Promise((resolve) => { resolveLoad = resolve }) },
    urlApi: { createObjectURL: () => 'blob:nexus-image-1', revokeObjectURL: (url) => revoked.push(url) },
    schedule: (callback) => { scheduled.push(callback); return callback },
    cancel: (callback) => { const index = scheduled.indexOf(callback); if (index >= 0) scheduled.splice(index, 1) },
  })
  const thumbnail = cache.acquire('image-1')
  const preview = cache.acquire('image-1')
  await Promise.resolve()
  assert.equal(loadCalls, 1)
  resolveLoad(new Blob(['png']))
  assert.deepEqual(await Promise.all([thumbnail.promise, preview.promise]), ['blob:nexus-image-1', 'blob:nexus-image-1'])

  thumbnail.release()
  assert.deepEqual(revoked, [])
  preview.release()
  scheduled.shift()()
  assert.deepEqual(revoked, ['blob:nexus-image-1'])
  assert.equal(cache.size, 0)
})

test('image object URL cache cancels stale loads and reuses immediate reacquisition', async () => {
  let loadCalls = 0
  let resolveLoad
  let requestSignal
  const created = []
  const scheduled = []
  const cache = createImageObjectUrlCache({
    loadBlob: (_imageId, { signal }) => {
      loadCalls += 1
      requestSignal = signal
      return new Promise((resolve) => { resolveLoad = resolve })
    },
    urlApi: { createObjectURL: () => { const url = `blob:image-${created.length + 1}`; created.push(url); return url }, revokeObjectURL() {} },
    schedule: (callback) => { scheduled.push(callback); return callback },
    cancel: (callback) => { const index = scheduled.indexOf(callback); if (index >= 0) scheduled.splice(index, 1) },
  })
  const first = cache.acquire('image-2')
  await Promise.resolve()
  first.release()
  const strictModeReacquire = cache.acquire('image-2')
  assert.equal(scheduled.length, 0)
  assert.equal(loadCalls, 1)
  resolveLoad(new Blob(['png']))
  assert.equal(await strictModeReacquire.promise, 'blob:image-1')
  strictModeReacquire.release()
  scheduled.shift()()

  const stale = cache.acquire('image-3')
  await Promise.resolve()
  stale.release()
  scheduled.shift()()
  assert.equal(requestSignal.aborted, true)
  resolveLoad(new Blob(['stale']))
  await assert.rejects(stale.promise, { name: 'AbortError' })
  assert.deepEqual(created, ['blob:image-1'])
})

test('sendChatMessage parses the backend response field', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ response: '  Hello from Gemini.  ' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

  assert.deepEqual(await sendChatMessage('Hello'), { response: 'Hello from Gemini.', sources: [] })
})

test('generateImage validates the prompt and sends only the prompt to the backend', async () => {
  let requestedUrl
  let requestedOptions
  const imageDataUrl = 'data:image/png;base64,iVBORw0KGgo='
  const imageId = '81c1a84a-93a8-4e03-a709-d97746b0ab29'
  globalThis.fetch = async (url, options) => {
    requestedUrl = url
    requestedOptions = options
    return new Response(JSON.stringify({
      image_data_url: imageDataUrl,
      image_id: imageId,
      image_url: `/api/images/history/${imageId}/content`,
      created_at: '2026-11-07T10:00:00Z',
      width: 1024,
      height: 1024,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const result = await generateImage('  A futuristic city  ')

  assert.equal(requestedUrl, 'http://127.0.0.1:8000/api/images/generate')
  assert.deepEqual(JSON.parse(requestedOptions.body), { prompt: 'A futuristic city' })
  assert.equal(requestedOptions.headers.Authorization, undefined)
  assert.match(requestedOptions.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/i)
  assert.deepEqual(result, {
    image_data_url: imageDataUrl,
    image_id: imageId,
    image_url: `http://127.0.0.1:8000/api/images/history/${imageId}/content`,
    created_at: '2026-11-07T10:00:00Z',
    mime_type: 'image/png',
    negative_prompt: null,
    width: 1024,
    height: 1024,
  })
})

test('generateImage includes a non-empty optional negative prompt', async () => {
  let requestedBody
  const imageId = '81c1a84a-93a8-4e03-a709-d97746b0ab29'
  globalThis.fetch = async (_url, options) => {
    requestedBody = JSON.parse(options.body)
    return new Response(JSON.stringify({
      image_data_url: 'data:image/png;base64,iVBORw0KGgo=',
      image_id: imageId,
      image_url: `/api/images/history/${imageId}/content`,
      created_at: '2026-11-07T10:00:00Z',
      negative_prompt: 'watermark',
      width: 1024,
      height: 1024,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  const result = await generateImage('A clean product image', { negativePrompt: ' watermark ' })

  assert.deepEqual(requestedBody, { prompt: 'A clean product image', negative_prompt: 'watermark' })
  assert.equal(result.negative_prompt, 'watermark')
})

test('image history API validates storage URLs and returns newest metadata', async () => {
  const imageId = '81c1a84a-93a8-4e03-a709-d97746b0ab29'
  globalThis.fetch = async () => new Response(JSON.stringify({
    items: [{
      image_id: imageId,
      prompt: 'A saved image',
      image_url: `/api/images/history/${imageId}/content`,
      created_at: '2026-11-07T10:00:00Z',
      width: 1024,
      height: 1024,
      status: 'ready',
    }],
    total: 1,
    limit: 20,
    offset: 0,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })

  const history = await getImageHistory()

  assert.equal(history.total, 1)
  assert.equal(history.items[0].image_url, `http://127.0.0.1:8000/api/images/history/${imageId}/content`)
})

test('image history rejects unsafe content paths and supports deletion', async () => {
  const imageId = '81c1a84a-93a8-4e03-a709-d97746b0ab29'
  globalThis.fetch = async () => new Response(JSON.stringify({
    items: [{ image_id: imageId, image_url: 'http://attacker.test/image.png' }], total: 1,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  await assert.rejects(getImageHistory(), /invalid image reference/)

  let requestedOptions
  globalThis.fetch = async (_url, options) => {
    requestedOptions = options
    return new Response(JSON.stringify({ deleted: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  assert.equal(await deleteImageHistoryEntry(imageId), true)
  assert.equal(requestedOptions.method, 'DELETE')
  await assert.rejects(deleteImageHistoryEntry('../unsafe'), /Invalid image identifier/)
})

test('enhanceImagePrompt sends the original description and returns the enhanced text', async () => {
  let requestedUrl
  let requestedOptions
  globalThis.fetch = async (url, options) => {
    requestedUrl = url
    requestedOptions = options
    return new Response(JSON.stringify({
      enhanced_prompt: 'A cinematic forest at dawn, soft mist between towering trees.',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  const result = await enhanceImagePrompt('  A forest  ')

  assert.equal(requestedUrl, 'http://127.0.0.1:8000/api/images/enhance-prompt')
  assert.deepEqual(JSON.parse(requestedOptions.body), { prompt: 'A forest' })
  assert.equal(requestedOptions.headers.Authorization, undefined)
  assert.equal(result, 'A cinematic forest at dawn, soft mist between towering trees.')
})

test('enhanceImagePrompt reports validation, provider and malformed output errors', async () => {
  let requestCount = 0
  globalThis.fetch = async () => {
    requestCount += 1
    return new Response(JSON.stringify({ detail: 'Prompt enhancement is temporarily unavailable.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  await assert.rejects(enhanceImagePrompt('   '), /Enter a description/)
  assert.equal(requestCount, 0)
  await assert.rejects(enhanceImagePrompt('A forest'), /temporarily unavailable/)

  globalThis.fetch = async () => new Response(JSON.stringify({ enhanced_prompt: '' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
  await assert.rejects(enhanceImagePrompt('A forest'), /invalid enhanced prompt/)
})

test('generateImage shows backend rate limit and provider errors clearly', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    detail: 'Image generation is temporarily rate-limited. Please try again shortly.',
  }), { status: 429, headers: { 'Content-Type': 'application/json' } })
  await assert.rejects(generateImage('A test'), /temporarily rate-limited/)

  globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'The image service is temporarily unavailable.' }), {
    status: 502,
    headers: { 'Content-Type': 'application/json' },
  })
  await assert.rejects(generateImage('A test'), /temporarily unavailable/)
})

test('generateImage preserves a valid Retry-After delay from a rate limit response', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    detail: 'Image generation is temporarily rate-limited. Please try again shortly.',
  }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': '19' },
  })

  await assert.rejects(generateImage('A test'), (error) => {
    assert.match(error.message, /temporarily rate-limited/)
    assert.equal(error.retryAfterSeconds, 19)
    return true
  })
})

test('generateImage rejects malformed successful response data', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ image_data_url: 'data:image/svg+xml,<svg/>' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

  await assert.rejects(generateImage('A test'), /invalid image/)
})

test('generateImageVariations requests exactly three text alternatives without sending image bytes', async () => {
  const sourceImageId = '81c1a84a-93a8-4e03-a709-d97746b0ab29'
  let requestedUrl
  let requestedOptions
  globalThis.fetch = async (url, options) => {
    requestedUrl = url
    requestedOptions = options
    return new Response(JSON.stringify({ variations: [1, 2, 3].map((number) => ({
      variation_id: `81c1a84a-93a8-4e03-a709-d97746b0ab2${number}`,
      title: `Direction ${number}`,
      prompt: `A fox in a forest, visual direction ${number}, detailed cinematic light.`,
    })) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  const result = await generateImageVariations(sourceImageId)

  assert.equal(requestedUrl.endsWith(`/api/images/history/${sourceImageId}/variations`), true)
  assert.equal(requestedOptions.method, 'POST')
  assert.equal('body' in requestedOptions, false)
  assert.equal(result.length, 3)
  assert.equal(JSON.stringify(requestedOptions).includes('image_data'), false)
})

test('generateImage variation submits only the selected edited prompt', async () => {
  let requestedUrl
  let requestedBody
  const sourceImageId = '81c1a84a-93a8-4e03-a709-d97746b0ab29'
  const variationId = '81c1a84a-93a8-4e03-a709-d97746b0ab28'
  globalThis.fetch = async (url, options) => {
    requestedUrl = url
    requestedBody = JSON.parse(options.body)
    return new Response(JSON.stringify({
      image_data_url: 'data:image/png;base64,iVBORw0KGgo=',
      image_id: '81c1a84a-93a8-4e03-a709-d97746b0ab27',
      image_url: '/api/images/history/81c1a84a-93a8-4e03-a709-d97746b0ab27/content',
      created_at: '2026-11-07T10:00:00Z',
      width: 1024,
      height: 1024,
      generation_mode: 'prompt_variation',
      source_image_id: sourceImageId,
      variation_title: 'Edited direction',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  await generateImage('An edited selected prompt', {
    negativePrompt: 'watermark, text',
    variation: { sourceImageId, variationId, title: 'Edited direction' },
  })

  assert.equal(requestedUrl.endsWith(`/api/images/history/${sourceImageId}/variations/generate`), true)
  assert.deepEqual(requestedBody, {
    variation_id: variationId,
    title: 'Edited direction',
    prompt: 'An edited selected prompt',
    negative_prompt: 'watermark, text',
  })
  assert.equal(JSON.stringify(requestedBody).includes('image_data'), false)
})

test('generateImage reports a timeout and handles caller cancellation', async () => {
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
  })
  await assert.rejects(generateImage('A test', { timeoutMs: 5 }), /took too long/)

  const caller = new AbortController()
  const pending = generateImage('A test', { signal: caller.signal, timeoutMs: 1000 })
  caller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})

test('sendChatMessage sends prior turns once and leaves the current message separate', async () => {
  let submittedBody
  globalThis.fetch = async (_url, options) => {
    submittedBody = JSON.parse(options.body)
    return new Response(JSON.stringify({ response: 'Context understood.' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  const history = [
    { role: 'user', content: 'First turn' },
    { role: 'assistant', content: 'First answer' },
  ]

  await sendChatMessage('Current turn', { history })

  assert.deepEqual(submittedBody, { message: 'Current turn', history, document_context: [], web_search: false })
})

test('sendChatMessage opts into web search and normalizes source citations', async () => {
  let submittedBody
  globalThis.fetch = async (_url, options) => {
    submittedBody = JSON.parse(options.body)
    return new Response(JSON.stringify({
      response: 'Grounded answer',
      sources: [
        { title: 'Official source', url: 'https://example.com/page' },
        { title: 'Unsafe', url: 'javascript:alert(1)' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }

  const result = await sendChatMessage('What changed?', { webSearch: true })

  assert.equal(submittedBody.web_search, true)
  assert.deepEqual(result, {
    response: 'Grounded answer',
    sources: [{ title: 'Official source', url: 'https://example.com/page' }],
  })
})

test('sendChatMessage includes all active conversation PDFs on follow-up requests', async () => {
  const bodies = []
  globalThis.fetch = async (_url, options) => {
    bodies.push(JSON.parse(options.body))
    return new Response(JSON.stringify({ response: 'Answer' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  const documentContext = [
    { document_id: 'doc-a', filename: 'a.pdf', extracted_text: 'Text A' },
    { document_id: 'doc-b', filename: 'b.pdf', extracted_text: 'Text B' },
  ]

  await sendChatMessage('Summarize', { documentContext })
  await sendChatMessage('What was the second point?', {
    history: [{ role: 'user', content: 'Summarize' }, { role: 'assistant', content: 'Answer' }],
    documentContext,
  })

  assert.equal(bodies.length, 2)
  assert.deepEqual(bodies[0].document_context, documentContext)
  assert.deepEqual(bodies[1].document_context, documentContext)
})

test('conversation context omits demo messages and caps history at 20 turns', () => {
  const demo = initialConversations[0].messages
  const messages = [
    ...demo,
    { role: 'user', content: 'Failed turn', isError: true },
    ...Array.from({ length: 22 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: `Real turn ${index}`,
    })),
  ]

  const context = getConversationContext(messages)

  assert.equal(context.length, 20)
  assert.deepEqual(context[0], { role: 'user', content: 'Real turn 2' })
  assert.deepEqual(context.at(-1), { role: 'assistant', content: 'Real turn 21' })
  assert.equal(context.some((turn) => turn.content.includes('research')), false)
})

test('sendChatMessage presents structured backend errors readably', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    detail: {
      code: 'gemini_provider_error',
      category: 'provider_overloaded',
      provider_status: 503,
      message: 'Temporary high demand. Please retry.',
    },
  }), { status: 503, headers: { 'Content-Type': 'application/json' } })

  await assert.rejects(
    sendChatMessage('Hello'),
    /provider overloaded \(HTTP 503\): Temporary high demand\. Please retry\./,
  )
})

test('sendChatMessage displays backend document-context validation errors', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    detail: [{ msg: 'Value error, Combined document context is limited to 150000 characters.' }],
  }), { status: 422, headers: { 'Content-Type': 'application/json' } })

  await assert.rejects(
    sendChatMessage('Summarize', { documentContext: [{ document_id: 'x' }] }),
    /Combined document context is limited to 150000 characters/,
  )
})

test('sendChatMessage reports a request timeout', async () => {
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
  })

  await assert.rejects(sendChatMessage('Hello', { timeoutMs: 5 }), /took too long to respond/)
})

test('sendChatMessage preserves caller cancellation', async () => {
  const caller = new AbortController()
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
  })
  const pending = sendChatMessage('Hello', { signal: caller.signal, timeoutMs: 1000 })
  caller.abort()

  await assert.rejects(pending, (error) => error.name === 'AbortError')
})

test('uploadPdf reports byte progress and parses extracted document data', async () => {
  class MockXMLHttpRequest {
    static lastInstance
    upload = {}
    status = 200
    responseText = JSON.stringify({
      document_id: 'document-1',
      filename: 'notes.pdf',
      page_count: 2,
      extracted_text: 'PDF contents',
      character_count: 12,
    })

    constructor() { MockXMLHttpRequest.lastInstance = this }

    open(method, url) { this.method = method; this.url = url }
    setRequestHeader(name, value) {
      this.headers ??= {}
      this.headers[name] = value
    }
    send(body) {
      this.body = body
      this.upload.onprogress({ lengthComputable: true, loaded: 50, total: 100 })
      queueMicrotask(() => this.onload())
    }
    abort() { this.onabort?.() }
  }
  globalThis.XMLHttpRequest = MockXMLHttpRequest
  const progress = []
  const result = await uploadPdf(new Blob(['pdf data']), { onProgress: (percent) => progress.push(percent) })

  assert.equal(result.document_id, 'document-1')
  assert.deepEqual(progress, [50])
  assert.equal(MockXMLHttpRequest.lastInstance.method, 'POST')
  assert.equal(MockXMLHttpRequest.lastInstance.url.endsWith('/api/documents/extract'), true)
  assert.equal(MockXMLHttpRequest.lastInstance.body.has('file'), true)
  assert.equal(MockXMLHttpRequest.lastInstance.headers, undefined)
})
