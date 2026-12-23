export const CODING_MODES = [
  { id: 'generate_code', label: 'Generate Code', description: 'Create code from a requirement.' },
  { id: 'explain_code', label: 'Explain Code', description: 'Understand logic and execution flow.' },
  { id: 'debug_code', label: 'Debug Code', description: 'Investigate an error or unexpected behavior.' },
  { id: 'refactor_code', label: 'Refactor Code', description: 'Improve structure while preserving intent.' },
]

export const CODING_LANGUAGES = [
  'python', 'javascript', 'typescript', 'java', 'c', 'c++', 'c#', 'go', 'rust',
  'php', 'ruby', 'swift', 'kotlin', 'sql', 'html', 'css', 'bash',
]

export const MAX_CODE_CHARACTERS = 24_000
export const MAX_INSTRUCTION_CHARACTERS = 8_000
export const MAX_CODING_INPUT_CHARACTERS = 30_000

export function validateCodingAssistantInput({ mode, language, code = '', instruction = '' } = {}) {
  const normalizedLanguage = typeof language === 'string' ? language.trim().toLowerCase() : ''
  if (!CODING_MODES.some((item) => item.id === mode)) return { valid: false, error: 'Choose a coding task.' }
  if (!CODING_LANGUAGES.includes(normalizedLanguage)) return { valid: false, error: 'Choose a supported programming language.' }
  if (typeof code !== 'string' || code.length > MAX_CODE_CHARACTERS) return { valid: false, error: 'Code is limited to 24,000 characters.' }
  if (typeof instruction !== 'string' || instruction.length > MAX_INSTRUCTION_CHARACTERS) return { valid: false, error: 'Requirements and error descriptions are limited to 8,000 characters.' }
  if (code.length + instruction.length > MAX_CODING_INPUT_CHARACTERS) return { valid: false, error: 'Combined code and instructions are limited to 30,000 characters.' }
  if (mode === 'generate_code' && !instruction.trim()) return { valid: false, error: 'Describe the code you want generated.' }
  if (mode !== 'generate_code' && !code.trim()) return { valid: false, error: 'Add code to analyze.' }
  if (mode === 'debug_code' && !instruction.trim()) return { valid: false, error: 'Describe the error or unexpected behavior.' }
  return { valid: true, value: { mode, language: normalizedLanguage, code, instruction } }
}

const KEYWORDS = new Set(('and as assert async await break case catch class const continue def del elif else enum except export extends false finally for from function if implements import in interface let match new nil null of or package pass private protected public raise return self static struct super switch this throw true try type typeof undefined use var void while with yield').split(' '))

/** Small presentation-only lexer. It never evaluates code and leaves unknown syntax as text. */
export function tokenizeCode(code, language = '') {
  const tokens = []
  const pattern = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b/g
  let offset = 0
  const sqlKeywords = new Set('select from where join left right inner outer on as group by order limit insert into values update set delete create table null is not and or count distinct having'.split(' '))
  for (const match of code.matchAll(pattern)) {
    if (match.index > offset) tokens.push({ type: 'plain', value: code.slice(offset, match.index) })
    const value = match[0]
    const type = /^(\/\/|#|\/\*)/.test(value) ? 'comment'
      : /^("|'|`)/.test(value) ? 'string'
        : /^\d/.test(value) ? 'number'
          : (language === 'sql' ? sqlKeywords : KEYWORDS).has(value.toLowerCase()) ? 'keyword'
            : 'identifier'
    tokens.push({ type, value })
    offset = match.index + value.length
  }
  if (offset < code.length) tokens.push({ type: 'plain', value: code.slice(offset) })
  return tokens
}
