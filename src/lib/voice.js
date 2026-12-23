// Voice input/output (Phase 5). Browser-native Web Speech API only:
// SpeechRecognition (Chrome/Edge, webkit-prefixed) for speech-to-text and
// speechSynthesis for text-to-speech. No paid API, no keys in the frontend,
// no audio leaves through NEXUS code. Note: Chrome's SpeechRecognition
// sends audio to the browser vendor's speech service; that is a browser
// behaviour the user opts into by pressing the mic button, and the UI
// says so. Push-to-talk only — never continuous/always-on listening.
// Transcription lands in the editable composer; it is never auto-sent,
// so every existing confirmation flow (task create/edit/delete) is
// unchanged for voice-originated messages.

export const VOICE_ERROR_MESSAGES = {
  unsupported: 'Voice input is not supported in this browser. Try Chrome or Edge, or type your message.',
  'not-allowed': 'Microphone access was blocked. Allow microphone permission for this site in your browser settings, or type your message.',
  'service-not-allowed': 'Microphone access was blocked. Allow microphone permission for this site in your browser settings, or type your message.',
  'audio-capture': 'No microphone was found. Connect a microphone or type your message.',
  'no-speech': 'No speech was heard. Tap the microphone and try again.',
  network: 'Speech recognition could not reach the browser speech service. Check your connection or type your message.',
  aborted: null, // user stopped; not an error
  unknown: 'Voice input stopped unexpectedly. Please try again or type your message.',
}

export function voiceErrorMessage(code) {
  if (code in VOICE_ERROR_MESSAGES) return VOICE_ERROR_MESSAGES[code]
  return VOICE_ERROR_MESSAGES.unknown
}

export function getSpeechRecognitionCtor(scope = globalThis) {
  if (!scope || typeof scope !== 'object') return null
  const ctor = scope.SpeechRecognition ?? scope.webkitSpeechRecognition
  return typeof ctor === 'function' ? ctor : null
}

export function isVoiceInputSupported(scope = globalThis) {
  return getSpeechRecognitionCtor(scope) !== null
}

export function isVoiceOutputSupported(scope = globalThis) {
  return Boolean(scope && typeof scope === 'object'
    && scope.speechSynthesis
    && typeof scope.speechSynthesis.speak === 'function'
    && typeof scope.SpeechSynthesisUtterance === 'function')
}

// Join a finalized transcript onto existing composer text with one space,
// so dictating appends instead of clobbering what the user typed.
export function appendTranscript(existing, transcript) {
  const base = typeof existing === 'string' ? existing : ''
  const addition = typeof transcript === 'string' ? transcript.trim() : ''
  if (!addition) return base
  if (!base.trim()) return addition
  return `${base.replace(/\s+$/, '')} ${addition}`
}

// Strip markdown/code so TTS reads prose, not symbols. Long responses are
// chunked on sentence boundaries; synthesis queues chunks in order.
export function speechTextFromMarkdown(content) {
  if (typeof content !== 'string') return ''
  return content
    .replace(/```[\s\S]*?```/g, ' Code block omitted. ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function chunkSpeechText(text, maxLength = 220) {
  const clean = typeof text === 'string' ? text.trim() : ''
  if (!clean) return []
  const sentences = clean.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [clean]
  const chunks = []
  let current = ''
  const push = () => { if (current.trim()) chunks.push(current.trim()); current = '' }
  for (const sentence of sentences) {
    let rest = sentence.trim()
    while (rest.length > maxLength) {
      const cut = rest.lastIndexOf(' ', maxLength)
      const at = cut > 40 ? cut : maxLength
      if (current) push()
      chunks.push(rest.slice(0, at).trim())
      rest = rest.slice(at).trim()
    }
    if ((current + ' ' + rest).trim().length > maxLength) push()
    current = current ? `${current} ${rest}` : rest
  }
  push()
  return chunks
}

// Push-to-talk recognition controller. States: idle | listening |
// processing | error. onTranscript(finalText) fires once per session with
// the finalized transcript; onInterim(text) streams partial results for
// preview. Nothing here sends a message.
export function createVoiceInput({ scope = globalThis, lang = 'en-IN', onTranscript, onInterim, onStateChange } = {}) {
  const Ctor = getSpeechRecognitionCtor(scope)
  let recognition = null
  let state = Ctor ? 'idle' : 'unsupported'
  let finalTranscript = ''
  let stopRequested = false

  const setState = (next, error = null) => {
    state = next
    onStateChange?.(next, error)
  }

  return {
    get state() { return state },
    get supported() { return Ctor !== null },
    start() {
      if (!Ctor) { setState('unsupported', voiceErrorMessage('unsupported')); return false }
      if (state === 'listening' || state === 'processing') return false
      finalTranscript = ''
      stopRequested = false
      recognition = new Ctor()
      recognition.lang = lang
      recognition.interimResults = true
      recognition.continuous = false
      recognition.maxAlternatives = 1
      recognition.onresult = (event) => {
        let interim = ''
        for (let i = event.resultIndex ?? 0; i < event.results.length; i += 1) {
          const result = event.results[i]
          const text = result?.[0]?.transcript ?? ''
          if (result?.isFinal) finalTranscript += text
          else interim += text
        }
        if (interim) onInterim?.(interim.trim())
      }
      recognition.onerror = (event) => {
        const message = voiceErrorMessage(event?.error ?? 'unknown')
        if (message === null) { setState('idle'); return }
        setState('error', message)
      }
      recognition.onend = () => {
        recognition = null
        if (state === 'error') return
        const text = finalTranscript.trim()
        finalTranscript = ''
        setState('idle')
        if (text) onTranscript?.(text)
        else if (!stopRequested) onStateChange?.('error', voiceErrorMessage('no-speech'))
      }
      try {
        recognition.start()
      } catch {
        setState('error', voiceErrorMessage('unknown'))
        return false
      }
      setState('listening')
      return true
    },
    stop() {
      if (!recognition) return
      stopRequested = true
      setState('processing')
      try { recognition.stop() } catch { /* onend still fires */ }
    },
    cancel() {
      if (!recognition) return
      stopRequested = true
      finalTranscript = ''
      try { recognition.abort() } catch { /* ignore */ }
    },
  }
}

// Single-speaker TTS controller: starting a new message cancels any
// current speech, so playback never overlaps. onSpeakingChange(id|null)
// drives the per-message play/stop button.
export function createVoiceOutput({ scope = globalThis, lang = 'en-IN', onSpeakingChange } = {}) {
  const supported = isVoiceOutputSupported(scope)
  let speakingId = null
  let generation = 0

  const setSpeaking = (id) => {
    speakingId = id
    onSpeakingChange?.(id)
  }

  return {
    get supported() { return supported },
    get speakingId() { return speakingId },
    speak(id, content) {
      if (!supported) return false
      const chunks = chunkSpeechText(speechTextFromMarkdown(content))
      if (!chunks.length) return false
      generation += 1
      const mine = generation
      scope.speechSynthesis.cancel()
      setSpeaking(id)
      let remaining = chunks.length
      for (const chunk of chunks) {
        const utterance = new scope.SpeechSynthesisUtterance(chunk)
        utterance.lang = lang
        const done = () => {
          if (mine !== generation) return
          remaining -= 1
          if (remaining <= 0) setSpeaking(null)
        }
        utterance.onend = done
        utterance.onerror = done
        scope.speechSynthesis.speak(utterance)
      }
      return true
    },
    stop() {
      if (!supported) return
      generation += 1
      scope.speechSynthesis.cancel()
      if (speakingId !== null) setSpeaking(null)
    },
  }
}
