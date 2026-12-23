import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendTranscript,
  chunkSpeechText,
  createVoiceInput,
  createVoiceOutput,
  isVoiceInputSupported,
  speechTextFromMarkdown,
  voiceErrorMessage,
} from './voice.js'

class FakeRecognition {
  static instances = []
  constructor() { FakeRecognition.instances.push(this) }
  start() { this.started = true }
  stop() { this.onend?.() }
  abort() { this.onerror?.({ error: 'aborted' }); this.onend?.() }
  emitFinal(text) {
    this.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: text } }] })
  }
  emitInterim(text) {
    this.onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: text } }] })
  }
}

test('voice input unsupported without SpeechRecognition', () => {
  assert.equal(isVoiceInputSupported({}), false)
  const states = []
  const input = createVoiceInput({ scope: {}, onStateChange: (s, e) => states.push([s, e]) })
  assert.equal(input.supported, false)
  assert.equal(input.start(), false)
  assert.match(states.at(-1)[1], /not supported/)
})

test('webkit-prefixed recognition is detected (Chrome/Edge)', () => {
  assert.equal(isVoiceInputSupported({ webkitSpeechRecognition: FakeRecognition }), true)
})

test('push-to-talk: interim preview, final transcript delivered once, never auto-sends', () => {
  FakeRecognition.instances = []
  const finals = []
  const interims = []
  const states = []
  const input = createVoiceInput({
    scope: { SpeechRecognition: FakeRecognition },
    onTranscript: (t) => finals.push(t),
    onInterim: (t) => interims.push(t),
    onStateChange: (s) => states.push(s),
  })
  assert.equal(input.start(), true)
  assert.equal(input.state, 'listening')
  const recognition = FakeRecognition.instances[0]
  assert.equal(recognition.continuous, false)
  recognition.emitInterim('create a task')
  recognition.emitFinal('Create a task for tomorrow at 7 PM')
  input.stop()
  assert.deepEqual(interims, ['create a task'])
  assert.deepEqual(finals, ['Create a task for tomorrow at 7 PM'])
  assert.equal(input.state, 'idle')
  assert.ok(states.includes('processing'))
})

test('permission denied surfaces a clear error and no transcript', () => {
  FakeRecognition.instances = []
  const finals = []
  let error = null
  const input = createVoiceInput({
    scope: { SpeechRecognition: FakeRecognition },
    onTranscript: (t) => finals.push(t),
    onStateChange: (s, e) => { if (s === 'error') error = e },
  })
  input.start()
  FakeRecognition.instances[0].onerror({ error: 'not-allowed' })
  FakeRecognition.instances[0].onend()
  assert.match(error, /Microphone access was blocked/)
  assert.deepEqual(finals, [])
})

test('silence reports no-speech; user abort is not an error', () => {
  FakeRecognition.instances = []
  let error = null
  const input = createVoiceInput({
    scope: { SpeechRecognition: FakeRecognition },
    onStateChange: (s, e) => { if (s === 'error') error = e },
  })
  input.start()
  FakeRecognition.instances[0].onend()
  assert.match(error, /No speech was heard/)
  assert.equal(voiceErrorMessage('aborted'), null)
})

test('appendTranscript appends without clobbering typed text', () => {
  assert.equal(appendTranscript('', 'hello'), 'hello')
  assert.equal(appendTranscript('Note:', 'delete my task'), 'Note: delete my task')
  assert.equal(appendTranscript('keep  ', '  this '), 'keep this')
  assert.equal(appendTranscript('keep', '   '), 'keep')
})

test('speech text strips markdown and code blocks', () => {
  const text = speechTextFromMarkdown('# Plan\n\n**Bold** and `code`.\n\n```js\nsecret()\n```\n\n- item one\n- [link](https://x.test)')
  assert.equal(text, 'Plan Bold and code. Code block omitted. item one link')
})

test('long responses chunk on sentences within the limit', () => {
  const long = `${'Sentence one is here. '.repeat(30)}${'x'.repeat(500)}`
  const chunks = chunkSpeechText(long, 220)
  assert.ok(chunks.length > 2)
  assert.ok(chunks.every((chunk) => chunk.length <= 220))
})

function fakeSynthScope() {
  const spoken = []
  let cancels = 0
  class FakeUtterance { constructor(text) { this.text = text } }
  return {
    spoken,
    get cancels() { return cancels },
    scope: {
      SpeechSynthesisUtterance: FakeUtterance,
      speechSynthesis: {
        speak: (u) => spoken.push(u),
        cancel: () => { cancels += 1 },
      },
    },
  }
}

test('voice output speaks chunks and clears speaking state at the end', () => {
  const fake = fakeSynthScope()
  const changes = []
  const output = createVoiceOutput({ scope: fake.scope, onSpeakingChange: (id) => changes.push(id) })
  assert.equal(output.speak('msg-1', 'Hello there. How are you?'), true)
  assert.equal(output.speakingId, 'msg-1')
  for (const utterance of fake.spoken) utterance.onend()
  assert.equal(output.speakingId, null)
  assert.deepEqual(changes, ['msg-1', null])
})

test('starting new speech cancels previous playback (no overlap)', () => {
  const fake = fakeSynthScope()
  const output = createVoiceOutput({ scope: fake.scope })
  output.speak('msg-1', 'First message.')
  output.speak('msg-2', 'Second message.')
  assert.equal(output.speakingId, 'msg-2')
  assert.ok(fake.cancels >= 2)
  // Stale utterance ending must not clear the new speaker.
  fake.spoken[0].onend()
  assert.equal(output.speakingId, 'msg-2')
  output.stop()
  assert.equal(output.speakingId, null)
})

test('voice output unsupported is a safe no-op', () => {
  const output = createVoiceOutput({ scope: {} })
  assert.equal(output.supported, false)
  assert.equal(output.speak('msg-1', 'Hello'), false)
  output.stop()
})
