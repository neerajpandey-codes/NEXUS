const escapedMarkdownPunctuation = /\\([*_`{}\[\]()#+.!>~-])/g

function normalizeEscapedMarkdown(source) {
  return source.replace(escapedMarkdownPunctuation, '$1')
}

function parseInline(source) {
  const nodes = []
  const pattern = /(\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\))/g
  let lastIndex = 0

  for (const match of source.matchAll(pattern)) {
    if (match.index > lastIndex) nodes.push({ type: 'text', value: source.slice(lastIndex, match.index) })
    const token = match[0]
    if (token.startsWith('**') || token.startsWith('__')) {
      nodes.push({ type: 'strong', children: parseInline(token.slice(2, -2)) })
    } else if (token.startsWith('*') || token.startsWith('_')) {
      nodes.push({ type: 'emphasis', children: parseInline(token.slice(1, -1)) })
    } else if (token.startsWith('`')) {
      nodes.push({ type: 'code', value: token.slice(1, -1) })
    } else {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
      let safeUrl = null
      try {
        const parsed = new URL(link[2], 'https://nexus.invalid')
        if (['http:', 'https:'].includes(parsed.protocol)) safeUrl = link[2]
      } catch {
        // Invalid links remain visible as plain text.
      }
      nodes.push(safeUrl
        ? { type: 'link', href: safeUrl, children: parseInline(link[1]) }
        : { type: 'text', value: token })
    }
    lastIndex = match.index + token.length
  }

  if (lastIndex < source.length) nodes.push({ type: 'text', value: source.slice(lastIndex) })
  return nodes
}

const listMatch = (line) => line.match(/^\s*([-+*]|\d+[.)])\s+(.+)$/)

/** Parse the Markdown commonly used in assistant replies without interpreting HTML. */
export function parseChatMarkdown(value) {
  const source = typeof value === 'string' ? value : ''
  const lines = source.split(/\r?\n/)
  const blocks = []
  let paragraph = []
  let list = null
  let codeLines = null
  let codeLanguage = ''

  const flushParagraph = () => {
    if (!paragraph.length) return
    blocks.push({ type: 'paragraph', children: parseInline(normalizeEscapedMarkdown(paragraph.join(' '))) })
    paragraph = []
  }
  const flushList = () => {
    if (!list) return
    blocks.push(list)
    list = null
  }

  for (const line of lines) {
    if (codeLines) {
      if (/^\s*```/.test(line)) {
        blocks.push({ type: 'pre', value: codeLines.join('\n'), language: codeLanguage })
        codeLines = null
        codeLanguage = ''
      } else codeLines.push(line)
      continue
    }
    if (/^\s*```/.test(line)) {
      flushParagraph()
      flushList()
      codeLines = []
      codeLanguage = line.match(/^\s*```([a-zA-Z0-9_+#.-]*)/)?.[1]?.toLowerCase() ?? ''
      continue
    }

    const normalizedLine = normalizeEscapedMarkdown(line)
    if (!normalizedLine.trim()) {
      flushParagraph()
      flushList()
      continue
    }

    const heading = normalizedLine.match(/^\s*(#{1,6})\s+(.+)$/)
    if (heading) {
      flushParagraph()
      flushList()
      blocks.push({ type: 'heading', depth: heading[1].length, children: parseInline(heading[2]) })
      continue
    }

    const item = listMatch(normalizedLine)
    if (item) {
      flushParagraph()
      const ordered = /^\d/.test(item[1])
      const type = ordered ? 'ordered-list' : 'unordered-list'
      if (list?.type !== type) {
        flushList()
        list = { type, items: [] }
      }
      list.items.push(parseInline(item[2]))
      continue
    }

    flushList()
    paragraph.push(normalizedLine.trim())
  }

  if (codeLines) blocks.push({ type: 'pre', value: codeLines.join('\n'), language: codeLanguage })
  flushParagraph()
  flushList()
  return blocks
}
