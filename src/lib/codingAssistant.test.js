import assert from 'node:assert/strict'
import test from 'node:test'
import { CODING_LANGUAGES, CODING_MODES, tokenizeCode, validateCodingAssistantInput } from './codingAssistant.js'
import { createAuthenticatedFetch, GuestChatQuotaError, sendCodingAssistantRequest } from './api.js'
import { parseChatMarkdown } from './chatMarkdown.js'

test('all four coding modes validate their required inputs', () => {
  assert.deepEqual(CODING_MODES.map(({ id }) => id), ['generate_code', 'explain_code', 'debug_code', 'refactor_code'])
  assert.equal(validateCodingAssistantInput({ mode: 'generate_code', language: 'Python', instruction: 'Parse a CSV' }).valid, true)
  for (const mode of ['explain_code', 'refactor_code']) assert.equal(validateCodingAssistantInput({ mode, language: 'typescript', code: 'const x = 1' }).valid, true)
  assert.equal(validateCodingAssistantInput({ mode: 'debug_code', language: 'python', code: 'x=1', instruction: 'ValueError' }).valid, true)
  assert.ok(CODING_LANGUAGES.includes('rust'))
})

test('coding inputs enforce supported language and bounded fields before requests', () => {
  assert.match(validateCodingAssistantInput({ mode: 'generate_code', language: 'madeup', instruction: 'x' }).error, /supported/)
  assert.match(validateCodingAssistantInput({ mode: 'generate_code', language: 'python' }).error, /Describe/)
  assert.match(validateCodingAssistantInput({ mode: 'explain_code', language: 'python', code: ' ' }).error, /code/)
  assert.match(validateCodingAssistantInput({ mode: 'debug_code', language: 'python', code: 'x' }).error, /error/)
  assert.equal(validateCodingAssistantInput({ mode: 'explain_code', language: 'python', code: 'x'.repeat(24_001) }).valid, false)
  assert.equal(validateCodingAssistantInput({ mode: 'generate_code', language: 'python', instruction: 'x'.repeat(8_001) }).valid, false)
})

test('coding API sends bounded request payload and parses response', async () => {
  let call
  const result = await sendCodingAssistantRequest({ mode: 'debug_code', language: 'Python', code: 'print(x)', instruction: 'NameError' }, {
    modelId: 'google_gemini:test-model',
    request: async (url, options) => {
      call = { url, options }
      return new Response(JSON.stringify({ response: 'Likely undefined variable.\n\n```python\nprint(value)\n```', guest_messages_remaining: 8 }), { status: 200 })
    },
  })
  assert.match(call.url, /\/api\/coding\/assist$/)
  assert.equal(call.options.method, 'POST')
  assert.equal(call.options.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(call.options.body), { mode: 'debug_code', language: 'python', code: 'print(x)', instruction: 'NameError', model_id: 'google_gemini:test-model' })
  assert.match(result.response, /```python/)
  assert.equal(result.guestMessagesRemaining, 8)
})

test('coding API uses the centralized latest-session bearer token', async () => {
  let requestOptions
  const authenticatedRequest = createAuthenticatedFetch({ auth: { getSession: async () => ({
    data: { session: { user: { id: 'verified-user' }, access_token: 'latest-token' } }, error: null,
  }) } }, async (_url, options) => {
    requestOptions = options
    return new Response(JSON.stringify({ response: 'Generated.' }), { status: 200 })
  })
  await sendCodingAssistantRequest({ mode: 'generate_code', language: 'python', instruction: 'A function' }, { request: authenticatedRequest })
  assert.equal(requestOptions.headers.Authorization, 'Bearer latest-token')
})

test('coding API recognizes quota and provider errors and rejects malformed output', async () => {
  await assert.rejects(sendCodingAssistantRequest({ mode: 'generate_code', language: 'python', instruction: 'a' }, {
    request: async () => new Response(JSON.stringify({ detail: { code: 'guest_chat_quota_exhausted', limit: 10, message: 'Sign in to continue.' } }), { status: 429 }),
  }), (error) => error instanceof GuestChatQuotaError && error.limit === 10)
  await assert.rejects(sendCodingAssistantRequest({ mode: 'generate_code', language: 'python', instruction: 'a' }, {
    request: async () => new Response(JSON.stringify({ detail: { message: 'Provider temporarily unavailable.' } }), { status: 503 }),
  }), /Provider temporarily unavailable/)
  await assert.rejects(sendCodingAssistantRequest({ mode: 'generate_code', language: 'python', instruction: 'a' }, {
    request: async () => new Response(JSON.stringify({ response: '' }), { status: 200 }),
  }), /invalid response/)
})

test('code fences retain language and presentation-only syntax tokens', () => {
  assert.deepEqual(parseChatMarkdown('```python\nvalue = 42\n```'), [{ type: 'pre', language: 'python', value: 'value = 42' }])
  assert.deepEqual(tokenizeCode('def add(x): # note\n return "ok"', 'python').filter(({ type }) => type !== 'plain').map(({ type, value }) => [type, value]), [
    ['keyword', 'def'], ['identifier', 'add'], ['identifier', 'x'], ['comment', '# note'], ['keyword', 'return'], ['string', '"ok"'],
  ])
})
