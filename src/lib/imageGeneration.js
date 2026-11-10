export const MAX_IMAGE_PROMPT_CHARACTERS = 2000
export const MAX_IMAGE_NEGATIVE_PROMPT_CHARACTERS = 2000

export function validateImagePrompt(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return { valid: false, value: '', error: 'Enter a description for the image.' }
  }

  const prompt = value.trim()
  if (prompt.length > MAX_IMAGE_PROMPT_CHARACTERS) {
    return {
      valid: false,
      value: prompt,
      error: `Keep the prompt to ${MAX_IMAGE_PROMPT_CHARACTERS.toLocaleString()} characters or fewer.`,
    }
  }

  return { valid: true, value: prompt, error: '' }
}

export function validateNegativeImagePrompt(value) {
  if (value === undefined || value === null) return { valid: true, value: '', error: '' }
  if (typeof value !== 'string') {
    return { valid: false, value: '', error: 'Enter a valid negative prompt.' }
  }

  const prompt = value.trim()
  if (prompt.length > MAX_IMAGE_NEGATIVE_PROMPT_CHARACTERS) {
    return {
      valid: false,
      value: prompt,
      error: `Keep the negative prompt to ${MAX_IMAGE_NEGATIVE_PROMPT_CHARACTERS.toLocaleString()} characters or fewer.`,
    }
  }

  return { valid: true, value: prompt, error: '' }
}

export function applyEnhancedPromptToImageStudioState(state, enhancedPrompt) {
  return {
    ...state,
    prompt: enhancedPrompt,
    originalPrompt: state.originalPrompt ?? state.prompt,
  }
}

export function isPngDataUrl(value) {
  return typeof value === 'string'
    && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
}
