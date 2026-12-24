import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { ApiConfigurationError, assertApiConfigured, createAuthenticatedFetch, createImageGenerationIdempotencyManager, createUserTask, deleteImageHistoryEntry, deleteUserTask, enhanceImagePrompt, fetchChatModelRegistry, fetchChatQuota, fetchConfiguredChatModel, fetchUserTasks, fetchWorkspaceProviderStatus, fetchImageContent, fetchOwnerProfile, saveOwnerProfile, generateImage, generateImageVariations, getImageHistory, getImageProviderRegistry, GuestChatQuotaError, resolveApiConfiguration, sendChatMessage, updateUserTask, uploadPdf } from './api.js'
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
  // Empty production value = same-origin deployment (frontend + API together).
  assert.deepEqual(resolveApiConfiguration({ mode: 'production' }), { baseUrl: '', error: null })
  assert.deepEqual(resolveApiConfiguration({ value: '  ', mode: 'production' }), { baseUrl: '', error: null })
  assert.throws(() => assertApiConfigured({ error: 'invalid' }), ApiConfigurationError)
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

test('owner profile loader uses authenticated endpoint and hides non-owner 404 responses', async () => {
  let requested
  const profile = {
    name: 'Neeraj Pandey', role: 'Creator & Owner',
    project: 'NEXUS AI Command Center', education: 'BTech CSE (AI/ML)', updated_at: '2026-11-14T00:00:00Z',
  }
  const loaded = await fetchOwnerProfile({ request: async (url, options) => {
    requested = { url, options }
    return new Response(JSON.stringify(profile), { status: 200 })
  } })
  assert.match(requested.url, /\/api\/owner\/profile$/)
  assert.deepEqual(loaded, {
    name: profile.name, role: profile.role, project: profile.project,
    education: profile.education, updatedAt: profile.updated_at,
  })
  assert.equal('owner_user_id' in requested.options, false)
  assert.equal(await fetchOwnerProfile({ request: async () => new Response('{}', { status: 404 }) }), null)
})

test('task API uses authenticated owner-scoped routes without sending a client owner ID', async () => {
  const task = {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'Plan day', description: '',
    due_at: null, timezone: 'UTC', status: 'pending', created_at: '2026-12-20T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z', completed_at: null,
  }
  const calls = []
  const request = async (url, options = {}) => {
    calls.push({ url, options })
    if (options.method === 'POST') return new Response(JSON.stringify(task), { status: 201 })
    return new Response(JSON.stringify({ tasks: [task] }), { status: 200 })
  }
  const listed = await fetchUserTasks({ request })
  assert.equal(listed[0].title, 'Plan day')
  const created = await createUserTask({ title: 'Plan day', description: '', dueAt: null, timezone: 'UTC' }, { request })
  assert.equal(created.id, task.id)
  assert.match(calls[0].url, /\/api\/tasks$/)
  assert.equal(calls[1].options.method, 'POST')
  assert.deepEqual(JSON.parse(calls[1].options.body), { title: 'Plan day', description: '', due_at: null, timezone: 'UTC' })
  assert.doesNotMatch(JSON.stringify(calls), /owner_user_id|user_id/)
})

test('owner profile update sends only editable profile fields and validates the response', async () => {
  let requested
  const fields = {
    name: 'Neeraj Pandey', role: 'Creator & Owner',
    project: 'NEXUS AI Command Center', education: 'BTech CSE (AI/ML)',
  }
  const saved = await saveOwnerProfile(fields, { request: async (url, options) => {
    requested = { url, options }
    return new Response(JSON.stringify({ ...fields, updated_at: '2026-11-14T00:00:00Z' }), { status: 200 })
  } })
  assert.equal(requested.options.method, 'PUT')
  assert.deepEqual(JSON.parse(requested.options.body), fields)
  assert.equal(JSON.stringify(requested.options.body).includes('owner_user_id'), false)
  assert.equal(saved.name, fields.name)
  await assert.rejects(saveOwnerProfile({ ...fields, name: ' ' }, { request: async () => assert.fail('request must not run') }), /Complete all owner profile fields/)
})

test('configured model loader rejects errors and malformed or unsupported model data safely', async () => {
  await assert.rejects(
    fetchConfiguredChatModel({ request: async () => new Response('{}', { status: 401 }) }),
    /Sign in or continue as a guest/,
  )
  await assert.rejects(
    fetchConfiguredChatModel({ request: async () => new Response(JSON.stringify({ provider: '', model_id: 'client-model', configuration_status: 'configured' })) }),
    /invalid model configuration/,
  )
})

test('configured model loader represents a missing server model honestly', async () => {
  const result = await fetchConfiguredChatModel({ request: async () => new Response(JSON.stringify({
    provider: 'Google Gemini', model_id: null, configuration_status: 'not_configured',
  })) })
  assert.deepEqual(result, { provider: 'Google Gemini', modelId: null, status: 'not_configured' })
})

test('configured current-model loader accepts a server-selected OpenRouter provider', async () => {
  const result = await fetchConfiguredChatModel({ request: async () => new Response(JSON.stringify({
    provider: 'OpenRouter (free models only)', model_id: 'vendor/model:free', configuration_status: 'configured',
  })) })
  assert.deepEqual(result, {
    provider: 'OpenRouter (free models only)', modelId: 'vendor/model:free', status: 'configured',
  })
})

test('workspace provider status accepts configuration state but never an unverified healthy status', async () => {
  let requestUrl
  const result = await fetchWorkspaceProviderStatus({ request: async (url) => {
    requestUrl = url
    return new Response(JSON.stringify({
      chat: { provider_id: 'google_gemini', model_id: 'server-chat-model', configuration_status: 'configured', availability_status: 'not_verified' },
      image: { provider_id: 'ovhcloud', model_id: 'stable-diffusion-xl-base-v10', configuration_status: 'configured', availability_status: 'not_verified' },
    }))
  } })
  assert.match(requestUrl, /\/api\/models\/status$/)
  assert.equal(result.chat.availability_status, 'not_verified')
  assert.equal(result.image.configuration_status, 'configured')
})

test('workspace provider status rejects fabricated healthy states and malformed provider data', async () => {
  await assert.rejects(fetchWorkspaceProviderStatus({ request: async () => new Response(JSON.stringify({
    chat: { provider_id: 'google_gemini', model_id: 'model', configuration_status: 'configured', availability_status: 'online' },
    image: { provider_id: 'ovhcloud', model_id: 'model', configuration_status: 'configured', availability_status: 'not_verified' },
  })) }), /invalid provider configuration/)
})

test('chat registry accepts the backend provider set and exposes only configured models as selectable', async () => {
  let requestedUrl
  const registry = await fetchChatModelRegistry({ request: async (url) => {
    requestedUrl = url
    return new Response(JSON.stringify({
      models: [
        { selection_id: 'google_gemini:gemini-model', provider_id: 'google_gemini', provider_name: 'Google Gemini', model_id: 'gemini-model', display_name: 'Gemini model', capabilities: ['chat', 'history', 'pdf_context', 'web_search'], configured: true },
        { selection_id: 'openai_compatible:configured-model', provider_id: 'openai_compatible', provider_name: 'OpenAI-compatible API', model_id: 'configured-model', display_name: 'Configured model', capabilities: ['chat'], configured: false },
        { selection_id: 'groq:openai/gpt-oss-20b', provider_id: 'groq', provider_name: 'Groq', model_id: 'openai/gpt-oss-20b', display_name: 'Groq model', capabilities: ['chat', 'history', 'pdf_context', 'web_search'], configured: false },
        { selection_id: 'openrouter:vendor/model:free', provider_id: 'openrouter', provider_name: 'OpenRouter (free models only)', model_id: 'vendor/model:free', display_name: 'OpenRouter free model', capabilities: ['chat', 'history', 'pdf_context', 'web_search'], configured: true },
      ],
      providers: [
        { provider_id: 'google_gemini', display_name: 'Google Gemini', configured: true, configuration_message: 'Configured on the server.' },
        { provider_id: 'openai_compatible', display_name: 'OpenAI-compatible API', configured: false, configuration_message: 'Provider is not configured.' },
        { provider_id: 'groq', display_name: 'Groq', configured: false, configuration_message: 'Free tier confirmation required.' },
        { provider_id: 'openrouter', display_name: 'OpenRouter (free models only)', configured: true, configuration_message: 'Configured with a free model ID.' },
      ],
      default_model_id: 'google_gemini:gemini-model',
    }))
  } })
  assert.match(requestedUrl, /\/api\/models\/registry$/)
  assert.equal(registry.models[0].configured, true)
  assert.equal(registry.models[1].configured, false)
  assert.equal(registry.models[2].providerId, 'groq')
  assert.equal(registry.models[3].configured, true)
  assert.equal(registry.providers[3].providerId, 'openrouter')
  assert.equal(registry.defaultModelId, 'google_gemini:gemini-model')
})

test('chat registry rejects invalid provider metadata and never accepts a live health claim', async () => {
  await assert.rejects(fetchChatModelRegistry({ request: async () => new Response(JSON.stringify({
    models: [{ selection_id: 'fake', provider_id: 'fake-provider', provider_name: 'Fake', model_id: 'fake', display_name: 'Fake', capabilities: [], configured: true }],
    providers: [], default_model_id: 'fake',
  })) }), /invalid chat model data/)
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

test('sendChatMessage sends timezone and validates an optional task proposal', async () => {
  let requestOptions
  globalThis.fetch = async (_url, options) => {
    requestOptions = options
    return new Response(JSON.stringify({
      response: 'Please review this task.',
      sources: [],
      task_proposal: {
        title: 'Practise DSA', description: '', due_at: '2030-04-05T12:30:00Z', timezone: 'UTC',
        confirmation_key: '11111111-1111-4111-8111-111111111111',
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const result = await sendChatMessage('Remind me to practise DSA tomorrow at 12:30.', { timezone: 'UTC' })
  assert.equal(JSON.parse(requestOptions.body).timezone, 'UTC')
  assert.deepEqual(result.taskProposal, {
    title: 'Practise DSA', description: '', dueAt: '2030-04-05T12:30:00Z', timezone: 'UTC',
    confirmationKey: '11111111-1111-4111-8111-111111111111',
  })
})

test('sendChatMessage validates and exposes a user-owned task edit proposal', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    response: 'Review the proposed task changes.',
    task_edit_proposal: {
      task_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      expected_updated_at: '2030-04-01T00:00:00Z',
      confirmation_key: '11111111-1111-4111-8111-111111111111',
      clear_due: false,
      existing: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'Practise DSA', description: '',
        due_at: '2030-04-05T12:30:00Z', timezone: 'UTC', status: 'pending',
        created_at: '2030-04-01T00:00:00Z', updated_at: '2030-04-01T00:00:00Z', completed_at: null,
      },
      updates: { due_at: '2030-04-05T19:00:00Z', timezone: 'UTC' },
    },
  }), { status: 200 })
  const reply = await sendChatMessage('Change my DSA practice task to 7 PM.', { timezone: 'UTC' })
  assert.equal(reply.taskEditProposal.taskId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
  assert.equal(reply.taskEditProposal.existing.title, 'Practise DSA')
  assert.deepEqual(reply.taskEditProposal.updates, { dueAt: '2030-04-05T19:00:00Z', timezone: 'UTC' })
})

test('task edit proposal accepts backend TaskResponse fields and local-offset due dates', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    response: 'Review the proposed task changes.',
    task_edit_proposal: {
      task_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      expected_updated_at: '2030-12-20T12:30:00Z',
      confirmation_key: '11111111-1111-4111-8111-111111111111',
      clear_due: false,
      existing: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'DSA practice', description: '',
        due_at: '2030-12-20T12:30:00Z', timezone: 'Asia/Kolkata', status: 'pending',
        created_at: '2030-12-01T00:00:00Z', updated_at: '2030-12-20T12:30:00Z', completed_at: null,
      },
      updates: { due_at: '2030-12-21T19:00:00+05:30', timezone: 'Asia/Kolkata' },
    },
  }), { status: 200 })

  const reply = await sendChatMessage('Dec 21', { timezone: 'Asia/Kolkata' })
  assert.equal(reply.taskEditProposal.existing.title, 'DSA practice')
  assert.deepEqual(reply.taskEditProposal.updates, {
    dueAt: '2030-12-21T19:00:00+05:30', timezone: 'Asia/Kolkata',
  })
})

test('invalid task edit existing fields report only the rejected field path', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    response: 'Review the proposed task changes.',
    task_edit_proposal: {
      task_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      expected_updated_at: '2030-12-20T12:30:00Z',
      confirmation_key: '11111111-1111-4111-8111-111111111111',
      clear_due: false,
      existing: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'DSA practice', description: '',
        due_at: '2030-12-20T12:30:00Z', timezone: 'Asia/Kolkata', status: 'pending',
        created_at: '2030-12-01T00:00:00Z', updated_at: '2030-12-20T12:30:00Z',
      },
      updates: { due_at: '2030-12-21T19:00:00+05:30', timezone: 'Asia/Kolkata' },
    },
  }), { status: 200 })

  await assert.rejects(sendChatMessage('Dec 21'), (error) => (
    error.message === 'The task service returned invalid task data (task_edit_proposal.existing.completed_at).'
  ))
})

test('sendChatMessage preserves the server-marked pending task-edit clarification', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    response: 'Which date should I use?', task_edit_pending: true,
  }), { status: 200 })

  const reply = await sendChatMessage('Change my DSA practice task to 7 PM.', { timezone: 'Asia/Kolkata' })
  assert.equal(reply.taskEditPending, true)
})

test('conversation context forwards a pending edit marker only on the assistant clarification turn', () => {
  const context = getConversationContext([
    { role: 'user', content: 'Change my DSA practice task to 7 PM.' },
    { role: 'assistant', content: 'Which date?', taskEditPending: true },
  ])
  assert.deepEqual(context, [
    { role: 'user', content: 'Change my DSA practice task to 7 PM.' },
    { role: 'assistant', content: 'Which date?', task_edit_pending: true },
  ])
})

test('createUserTask reuses an idempotency key and validates the saved response', async () => {
  let requestOptions
  const key = '11111111-1111-4111-8111-111111111111'
  const saved = {
    id: '81c1a84a-93a8-4e03-a709-d97746b0ab29', title: 'Practise DSA', description: '',
    due_at: null, timezone: 'UTC', status: 'pending', created_at: '2030-04-01T00:00:00Z',
    updated_at: '2030-04-01T00:00:00Z', completed_at: null,
  }
  const task = await createUserTask({ title: 'Practise DSA', description: '', dueAt: null, timezone: 'UTC' }, {
    idempotencyKey: key,
    request: async (_url, options) => { requestOptions = options; return new Response(JSON.stringify(saved), { status: 201 }) },
  })
  assert.equal(requestOptions.headers['Idempotency-Key'], key)
  assert.equal(task.title, 'Practise DSA')
})

test('updateUserTask sends an expected task version and edit idempotency key only when provided', async () => {
  let requestOptions
  const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const saved = {
    id: taskId, title: 'Practise DSA', description: '', due_at: '2030-04-05T19:00:00Z',
    timezone: 'UTC', status: 'pending', created_at: '2030-04-01T00:00:00Z',
    updated_at: '2030-04-01T00:01:00Z', completed_at: null,
  }
  await updateUserTask(taskId, { dueAt: '2030-04-05T19:00:00Z', timezone: 'UTC' }, {
    expectedUpdatedAt: '2030-04-01T00:00:00Z',
    idempotencyKey: '11111111-1111-4111-8111-111111111111',
    request: async (_url, options) => { requestOptions = options; return new Response(JSON.stringify(saved), { status: 200 }) },
  })
  assert.equal(requestOptions.headers['X-Task-Updated-At'], '2030-04-01T00:00:00Z')
  assert.equal(requestOptions.headers['Idempotency-Key'], '11111111-1111-4111-8111-111111111111')
  assert.deepEqual(JSON.parse(requestOptions.body), { due_at: '2030-04-05T19:00:00Z', timezone: 'UTC' })
})

test('task-list and task-edit network failures are reported as separate operations', async () => {
  await assert.rejects(fetchUserTasks({ request: async () => { throw new TypeError('network unavailable') } }), /Your task list could not be reached/)
  await assert.rejects(updateUserTask('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', { title: 'Updated title' }, {
    request: async () => { throw new TypeError('network unavailable') },
  }), /The task update could not be reached/)
})

test('chat response parses the backend guest remaining count', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    response: 'Welcome.', sources: [], guest_messages_remaining: 9,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })

  assert.deepEqual(await sendChatMessage('Hello'), {
    response: 'Welcome.', sources: [], guestMessagesRemaining: 9,
  })
})

test('authenticated guest quota status is validated and exposes no account identity', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    is_guest_limited: true, limit: 10, used: 4, remaining: 6,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })

  assert.deepEqual(await fetchChatQuota(), {
    isGuestLimited: true, limit: 10, used: 4, remaining: 6,
  })
})

test('permanent accounts are reported as not guest-limited', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    is_guest_limited: false,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })

  assert.deepEqual(await fetchChatQuota(), {
    isGuestLimited: false, limit: null, used: null, remaining: null,
  })
})

test('chat quota errors are recognized separately from rate limits', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    detail: {
      code: 'guest_chat_quota_exhausted',
      limit: 10,
      message: 'Create an account to continue chatting.',
    },
  }), { status: 429, headers: { 'Content-Type': 'application/json' } })

  await assert.rejects(sendChatMessage('Hello'), (error) => (
    error instanceof GuestChatQuotaError
    && error.code === 'guest_chat_quota_exhausted'
    && /Create an account/.test(error.message)
  ))
})

test('temporary quota reservation response retains Retry-After', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    detail: {
      code: 'guest_chat_quota_busy',
      message: 'Slots are processing.',
    },
  }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '12' } })

  await assert.rejects(sendChatMessage('Hello'), (error) => (
    error instanceof GuestChatQuotaError && error.retryAfter === 12
  ))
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

test('generateImage reuses an explicitly supplied idempotency key', async () => {
  let receivedKey
  globalThis.fetch = async (_url, options) => {
    receivedKey = options.headers['Idempotency-Key']
    return new Response(JSON.stringify({
      image_data_url: 'data:image/png;base64,iVBORw0KGgo=',
      image_id: '81c1a84a-93a8-4e03-a709-d97746b0ab29',
      image_url: '/api/images/history/81c1a84a-93a8-4e03-a709-d97746b0ab29/content',
      created_at: '2026-11-07T10:00:00Z', width: 1024, height: 1024,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const key = '99a58c58-c513-4e59-bab2-5bd8484ed0de'
  await generateImage('A safe retry', { idempotencyKey: key })
  assert.equal(receivedKey, key)
})

test('image-generation key manager reuses retries and rotates on new intent or completion', () => {
  const manager = createImageGenerationIdempotencyManager()
  const first = manager.keyFor('request-a')
  assert.equal(manager.keyFor('request-a'), first)
  const changed = manager.keyFor('request-b')
  assert.notEqual(changed, first)
  manager.complete(changed)
  const next = manager.keyFor('request-b')
  assert.notEqual(next, changed)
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

test('generateImage sends only an allowlisted selected provider ID', async () => {
  let requestedBody
  const imageId = '81c1a84a-93a8-4e03-a709-d97746b0ab29'
  globalThis.fetch = async (_url, options) => {
    requestedBody = JSON.parse(options.body)
    return new Response(JSON.stringify({
      image_data_url: 'data:image/png;base64,iVBORw0KGgo=',
      image_id: imageId,
      image_url: `/api/images/history/${imageId}/content`,
      created_at: '2026-11-07T10:00:00Z',
      width: 1024,
      height: 1024,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  await generateImage('A forest', { providerId: 'cloudflare_workers_ai' })
  assert.deepEqual(requestedBody, { prompt: 'A forest', provider_id: 'cloudflare_workers_ai' })
  await assert.rejects(generateImage('A forest', { providerId: 'unknown_provider' }), /provider is unavailable/i)
})

test('generateImage preserves an explicit server fallback notice', async () => {
  const imageId = '81c1a84a-93a8-4e03-a709-d97746b0ab29'
  globalThis.fetch = async () => new Response(JSON.stringify({
    image_data_url: 'data:image/png;base64,iVBORw0KGgo=',
    image_id: imageId,
    image_url: `/api/images/history/${imageId}/content`,
    created_at: '2026-11-07T10:00:00Z',
    width: 1024,
    height: 1024,
    fallback_used: true,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const result = await generateImage('A scene')
  assert.equal(result.fallback_used, true)
})

test('image provider registry validates safe metadata and never exposes credentials', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    default_provider_id: 'ovhcloud',
    providers: [
      { provider_id: 'ovhcloud', model_id: 'stable-diffusion-xl-base-v10', display_name: 'OVHcloud SDXL', configured: true, supports_negative_prompt: true, configuration_message: 'Configured on the server.' },
      { provider_id: 'google_gemini', model_id: 'gemini-image', display_name: 'Gemini Image', configured: false, supports_negative_prompt: false, configuration_message: 'Not configured.' },
      { provider_id: 'cloudflare_workers_ai', model_id: '@cf/black-forest-labs/flux-2-dev', display_name: 'Cloudflare FLUX.2-dev', configured: false, supports_negative_prompt: false, configuration_message: 'Not configured.' },
      { provider_id: 'pollinations', model_id: 'sana', display_name: 'Pollinations · Sana (free, no key)', configured: true, supports_negative_prompt: false, configuration_message: 'Free last-resort fallback.' },
    ],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const registry = await getImageProviderRegistry()
  assert.equal(registry.defaultProviderId, 'ovhcloud')
  assert.equal(registry.providers.length, 4)
  assert.equal(registry.providers.find((item) => item.providerId === 'cloudflare_workers_ai').supportsNegativePrompt, false)
  assert.equal(registry.providers.find((item) => item.providerId === 'cloudflare_workers_ai').configured, false)
  assert.equal(registry.providers.find((item) => item.providerId === 'pollinations').modelId, 'sana')
  assert.equal(registry.providers.find((item) => item.providerId === 'pollinations').configured, true)
})

test('image provider registry rejects unknown IDs and malformed metadata', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    default_provider_id: 'ovhcloud',
    providers: [{ provider_id: 'attacker', model_id: 'secret-model', display_name: 'Unknown', configured: true, supports_negative_prompt: true, configuration_message: '' }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  await assert.rejects(getImageProviderRegistry(), /invalid image provider data/i)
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

test('enhanceImagePrompt passes the optional negative prompt as separate context', async () => {
  let requestedOptions
  globalThis.fetch = async (_url, options) => {
    requestedOptions = options
    return new Response(JSON.stringify({ enhanced_prompt: 'A carefully composed scene.' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  }

  await enhanceImagePrompt('Two figures in a garden', { negativePrompt: 'no text, no blur' })

  assert.deepEqual(JSON.parse(requestedOptions.body), {
    prompt: 'Two figures in a garden',
    negative_prompt: 'no text, no blur',
  })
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

test('sendChatMessage includes only the selected registry model ID when provided', async () => {
  let submittedBody
  globalThis.fetch = async (_url, options) => {
    submittedBody = JSON.parse(options.body)
    return new Response(JSON.stringify({ response: 'Selected model answer', sources: [] }), { status: 200 })
  }
  await sendChatMessage('Choose this model', { modelId: 'openai_compatible:configured-model' })
  assert.equal(submittedBody.model_id, 'openai_compatible:configured-model')
  assert.equal('provider_id' in submittedBody, false)
  assert.equal('api_key' in submittedBody, false)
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
    (error) => error.category === 'provider_overloaded' && error.retryable === true && /overloaded right now/.test(error.message),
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
      processing_status: 'ready',
      pages: [{ page_number: 1, character_count: 12, extraction_method: 'ocr' }],
      chunks: [{ chunk_id: 'chunk-1', document_id: 'document-1', page_number: 1, extraction_method: 'ocr', text: 'PDF contents' }],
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
  assert.equal(result.processingStatus, 'ready')
  assert.deepEqual(result.pages, [{ pageNumber: 1, characterCount: 12, extractionMethod: 'ocr' }])
  assert.deepEqual(result.chunks, [{ chunkId: 'chunk-1', documentId: 'document-1', pageNumber: 1, extractionMethod: 'ocr', text: 'PDF contents' }])
  assert.deepEqual(progress, [50])
  assert.equal(MockXMLHttpRequest.lastInstance.method, 'POST')
  assert.equal(MockXMLHttpRequest.lastInstance.url.endsWith('/api/documents/extract'), true)
  assert.equal(MockXMLHttpRequest.lastInstance.body.has('file'), true)
  assert.equal(MockXMLHttpRequest.lastInstance.headers, undefined)
})

test('sendChatMessage validates and exposes a user-owned task delete proposal', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    response: 'Review the deletion proposal.',
    task_delete_proposal: {
      task_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      expected_updated_at: '2030-04-01T00:00:00Z',
      confirmation_key: '11111111-1111-4111-8111-111111111111',
      existing: {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'DSA practice', description: '',
        due_at: '2030-04-05T12:30:00Z', timezone: 'UTC', status: 'pending',
        created_at: '2030-04-01T00:00:00Z', updated_at: '2030-04-01T00:00:00Z', completed_at: null,
      },
    },
  }), { status: 200 })
  const reply = await sendChatMessage('Delete my DSA practice task', { timezone: 'UTC' })
  assert.equal(reply.taskDeleteProposal.taskId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
  assert.equal(reply.taskDeleteProposal.existing.title, 'DSA practice')
  assert.equal(reply.taskDeleteProposal.confirmationKey, '11111111-1111-4111-8111-111111111111')
})

test('sendChatMessage preserves the pending task-delete clarification marker and context forwards it', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    response: 'Which task did you mean?', task_delete_pending: true,
  }), { status: 200 })
  const reply = await sendChatMessage('Delete my DSA practice task', { timezone: 'UTC' })
  assert.equal(reply.taskDeletePending, true)
  const context = getConversationContext([
    { role: 'user', content: 'Delete my DSA practice task' },
    { role: 'assistant', content: 'Which one?', taskDeletePending: true },
  ])
  assert.deepEqual(context, [
    { role: 'user', content: 'Delete my DSA practice task' },
    { role: 'assistant', content: 'Which one?', task_delete_pending: true },
  ])
})

test('deleteUserTask sends expected version and idempotency key only when provided', async () => {
  let requestOptions
  const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  await deleteUserTask(taskId, {
    expectedUpdatedAt: '2030-04-01T00:00:00Z',
    idempotencyKey: '11111111-1111-4111-8111-111111111111',
    request: async (_url, options) => { requestOptions = options; return new Response(null, { status: 204 }) },
  })
  assert.equal(requestOptions.method, 'DELETE')
  assert.equal(requestOptions.headers['X-Task-Updated-At'], '2030-04-01T00:00:00Z')
  assert.equal(requestOptions.headers['Idempotency-Key'], '11111111-1111-4111-8111-111111111111')
  await deleteUserTask(taskId, {
    request: async (_url, options) => { requestOptions = options; return new Response(null, { status: 204 }) },
  })
  assert.equal(requestOptions.headers['X-Task-Updated-At'], undefined)
  assert.equal(requestOptions.headers['Idempotency-Key'], undefined)
})
