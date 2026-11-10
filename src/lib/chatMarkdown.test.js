import assert from 'node:assert/strict'
import test from 'node:test'
import { parseChatMarkdown } from './chatMarkdown.js'

test('renders escaped bold markers as Markdown formatting', () => {
  const blocks = parseChatMarkdown('A \\*\\*bold phrase\\*\\* in a reply.')

  assert.deepEqual(blocks, [{
    type: 'paragraph',
    children: [
      { type: 'text', value: 'A ' },
      { type: 'strong', children: [{ type: 'text', value: 'bold phrase' }] },
      { type: 'text', value: ' in a reply.' },
    ],
  }])
})

test('renders escaped and ordinary unordered and ordered lists', () => {
  const blocks = parseChatMarkdown('\\* First\n\\* Second\n\n1. Third\n2. Fourth')

  assert.deepEqual(blocks.map(({ type, items }) => ({ type, items: items?.map((item) => item[0].value) })), [
    { type: 'unordered-list', items: ['First', 'Second'] },
    { type: 'ordered-list', items: ['Third', 'Fourth'] },
  ])
})

test('renders raw HTML as text and rejects unsafe Markdown links', () => {
  const blocks = parseChatMarkdown('<svg>hello</svg> [unsafe](javascript:alert(1))')

  assert.equal(blocks[0].children[0].type, 'text')
  assert.equal(blocks[0].children[0].value, '<svg>hello</svg> ')
  assert.equal(blocks[0].children[1].type, 'text')
})
