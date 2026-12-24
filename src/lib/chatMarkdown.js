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

const splitRow = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim())
const isSeparatorRow = (cells) => cells.length > 1 && cells.every((cell) => /^:?-{2,}:?$/.test(cell))

// Models sometimes emit a whole table on one line:
// "| Day | Task | |---|---| | Tomorrow | Recursion |" — expand it back
// into header/separator/row lines so it renders as a real table.
function expandInlineTable(line) {
  if (!line.includes('|') || !/\|\s*:?-{2,}:?\s*\|/.test(line)) return [line]
  const cells = splitRow(line).filter((cell) => cell !== '')
  const separatorAt = cells.findIndex((cell, index) => index > 0 && /^:?-{2,}:?$/.test(cell))
  if (separatorAt < 1) return [line]
  let header = cells.slice(0, separatorAt)
  let rest = cells.slice(separatorAt)
  while (rest.length && /^:?-{2,}:?$/.test(rest[0])) rest = rest.slice(1)
  // Header may itself be preceded by prose in the first cell.
  const prose = []
  if (header.length > 1 && /[.!?]\s+\S/.test(header[0])) {
    const cut = header[0].lastIndexOf('. ')
    prose.push(header[0].slice(0, cut + 1))
    header = [header[0].slice(cut + 2), ...header.slice(1)]
  }
  const width = header.length
  if (!width || rest.length < width) return [line]
  const rows = []
  for (let index = 0; index + width <= rest.length; index += width) {
    rows.push(`| ${rest.slice(index, index + width).join(' | ')} |`)
  }
  return [...prose, `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`, ...rows]
}

/** Parse the Markdown commonly used in assistant replies without interpreting HTML. */
export function parseChatMarkdown(value) {
  const source = typeof value === 'string' ? value : ''
  const lines = source.split(/\r?\n/).flatMap(expandInlineTable)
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

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]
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

    // Pipe table: header row, --- separator row, then body rows.
    if (normalizedLine.includes('|') && lineIndex + 1 < lines.length) {
      const header = splitRow(normalizedLine)
      const separator = splitRow(normalizeEscapedMarkdown(lines[lineIndex + 1]))
      if (header.length > 1 && isSeparatorRow(separator)) {
        flushParagraph()
        flushList()
        const rows = []
        lineIndex += 2
        while (lineIndex < lines.length && lines[lineIndex].includes('|')
          && lines[lineIndex].trim()) {
          const cells = splitRow(normalizeEscapedMarkdown(lines[lineIndex]))
          rows.push(Array.from({ length: header.length },
            (_, cellIndex) => parseInline(cells[cellIndex] ?? '')))
          lineIndex += 1
        }
        lineIndex -= 1
        blocks.push({
          type: 'table',
          header: header.map((cell) => parseInline(cell)),
          rows,
        })
        continue
      }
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
