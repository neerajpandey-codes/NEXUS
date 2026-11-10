import { Fragment, createElement } from 'react'
import { parseChatMarkdown } from '../../lib/chatMarkdown.js'

function renderInline(nodes, keyPrefix) {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    if (node.type === 'text') return <Fragment key={key}>{node.value}</Fragment>
    if (node.type === 'code') return <code key={key} className="rounded bg-black/25 px-1 py-0.5 font-mono text-[0.92em] text-cyan-100">{node.value}</code>
    if (node.type === 'link') return <a key={key} href={node.href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="text-nexus-cyan underline decoration-nexus-cyan/30 underline-offset-2 hover:decoration-nexus-cyan">{renderInline(node.children, key)}</a>
    return createElement(node.type === 'strong' ? 'strong' : 'em', { key, className: node.type === 'strong' ? 'font-semibold text-slate-100' : 'italic' }, renderInline(node.children, key))
  })
}

export default function ChatMarkdown({ content }) {
  const blocks = parseChatMarkdown(content)
  return <div className="space-y-2.5 break-words">
    {blocks.map((block, index) => {
      const key = `block-${index}`
      if (block.type === 'pre') return <pre key={key} className="overflow-x-auto rounded-lg bg-black/25 p-3 font-mono text-[0.9em] leading-5 text-cyan-100"><code>{block.value}</code></pre>
      if (block.type === 'heading') return createElement(`h${Math.min(block.depth + 2, 6)}`, { key, className: 'font-semibold text-slate-100' }, renderInline(block.children, key))
      if (block.type === 'unordered-list' || block.type === 'ordered-list') {
        const tag = block.type === 'unordered-list' ? 'ul' : 'ol'
        return createElement(tag, { key, className: `${tag === 'ul' ? 'list-disc' : 'list-decimal'} space-y-1 pl-5 marker:text-nexus-cyan/70` }, block.items.map((item, itemIndex) => <li key={`${key}-${itemIndex}`} className="pl-1">{renderInline(item, `${key}-${itemIndex}`)}</li>))
      }
      return <p key={key}>{renderInline(block.children, key)}</p>
    })}
  </div>
}
