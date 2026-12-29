import { Fragment, createElement, useState } from 'react'
import { parseChatMarkdown } from '../../lib/chatMarkdown.js'
import { tokenizeCode } from '../../lib/codingAssistant.js'

function renderInline(nodes, keyPrefix) {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    if (node.type === 'text') return <Fragment key={key}>{node.value}</Fragment>
    if (node.type === 'code') return <code key={key} className="rounded border border-nexus-subtle bg-nexus-input px-1 py-0.5 font-mono text-[0.92em] text-nexus-cyan">{node.value}</code>
    if (node.type === 'link') return <a key={key} href={node.href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="text-nexus-cyan underline decoration-nexus-cyan/30 underline-offset-2 hover:decoration-nexus-cyan">{renderInline(node.children, key)}</a>
    return createElement(node.type === 'strong' ? 'strong' : 'em', { key, className: node.type === 'strong' ? 'font-semibold text-slate-100' : 'italic' }, renderInline(node.children, key))
  })
}

function CodeBlock({ block, codeActions, blockKey }) {
  const [copyState, setCopyState] = useState('Copy code')
  const copy = async () => {
    try {
      if (!globalThis.navigator?.clipboard?.writeText) throw new Error('Clipboard unavailable')
      await globalThis.navigator.clipboard.writeText(block.value)
      setCopyState('Copied')
    } catch {
      setCopyState('Copy unavailable')
    }
  }
  const tokenClasses = { keyword: 'text-slate-300', string: 'text-emerald-200', number: 'text-amber-200', comment: 'text-slate-500 italic', identifier: 'text-slate-200', plain: '' }
  return <div className="overflow-hidden rounded-lg border border-nexus-border bg-nexus-input shadow-[inset_0_1px_0_rgb(255_255_255/0.04)]">
    {codeActions && <div className="flex items-center justify-between border-b border-nexus-subtle px-3 py-2 text-[10px] text-slate-500"><span>{block.language || 'code'}</span><button type="button" aria-label="Copy code" className="rounded px-2 py-1 text-cyan-200 hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan/60" onClick={copy}>{copyState}</button></div>}
    <pre className="overflow-x-auto p-3 font-mono text-[0.9em] leading-5 text-slate-200"><code>{codeActions ? tokenizeCode(block.value, block.language).map((token, tokenIndex) => <span key={`${blockKey}-token-${tokenIndex}`} className={tokenClasses[token.type]}>{token.value}</span>) : block.value}</code></pre>
  </div>
}

export default function ChatMarkdown({ content, codeActions = false }) {
  const blocks = parseChatMarkdown(content)
  return <div className="nexus-markdown break-words">
    {blocks.map((block, index) => {
      const key = `block-${index}`
      if (block.type === 'pre') return codeActions
        ? <CodeBlock key={key} block={block} blockKey={key} codeActions />
        : <pre key={key} className="overflow-x-auto rounded-lg border border-nexus-border bg-nexus-input p-3 font-mono text-[0.9em] leading-5 text-slate-100"><code>{block.value}</code></pre>
      if (block.type === 'table') return (
        <div key={key} className="overflow-x-auto rounded-lg border border-nexus-subtle">
          <table className="w-full border-collapse text-left text-[0.95em]">
            <thead><tr className="bg-white/[0.04]">{block.header.map((cell, cellIndex) => (
              <th key={`${key}-h-${cellIndex}`} className="border-b border-nexus-subtle px-3 py-2 font-semibold text-slate-100">{renderInline(cell, `${key}-h-${cellIndex}`)}</th>
            ))}</tr></thead>
            <tbody>{block.rows.map((row, rowIndex) => (
              <tr key={`${key}-r-${rowIndex}`} className="border-b border-nexus-subtle/50 last:border-0">{row.map((cell, cellIndex) => (
                <td key={`${key}-r-${rowIndex}-${cellIndex}`} className="px-3 py-2 align-top">{renderInline(cell, `${key}-r-${rowIndex}-${cellIndex}`)}</td>
              ))}</tr>
            ))}</tbody>
          </table>
        </div>
      )
      if (block.type === 'heading') return createElement(`h${Math.min(block.depth + 2, 6)}`, { key, className: 'font-semibold text-slate-100' }, renderInline(block.children, key))
      if (block.type === 'unordered-list' || block.type === 'ordered-list') {
        const tag = block.type === 'unordered-list' ? 'ul' : 'ol'
        return createElement(tag, { key, className: `${tag === 'ul' ? 'list-disc' : 'list-decimal'} space-y-1 pl-5 marker:text-slate-500` }, block.items.map((item, itemIndex) => <li key={`${key}-${itemIndex}`} className="pl-1">{renderInline(item, `${key}-${itemIndex}`)}</li>))
      }
      return <p key={key}>{renderInline(block.children, key)}</p>
    })}
  </div>
}
