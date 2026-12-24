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

test('renders pipe tables, including collapsed one-line tables', () => {
  const blocks = parseChatMarkdown(
    '| Day | Task | Time | |---|---|---| | Tomorrow | Recursion | 7:00 PM | | Next day | Sorting | 7:00 PM |')
  const table = blocks.find((block) => block.type === 'table')
  assert.ok(table)
  assert.deepEqual(table.header.map((cell) => cell[0].value), ['Day', 'Task', 'Time'])
  assert.equal(table.rows.length, 2)
  assert.equal(table.rows[0][1][0].value, 'Recursion')

  const multiline = parseChatMarkdown('| A | B |\n|---|---|\n| 1 | 2 |')
  assert.equal(multiline[0].type, 'table')
  assert.equal(multiline[0].rows[0][0][0].value, '1')
})
