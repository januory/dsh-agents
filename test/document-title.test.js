import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browserTitle, productTitleOf } from '../src/client/document-title.js'

test('the product title is the tail dsh appended to its own session title', () => {
  assert.equal(productTitleOf('DeepSeek Harness'), 'DeepSeek Harness')
  assert.equal(productTitleOf('目标测试 — DeepSeek Harness'), 'DeepSeek Harness')
  assert.equal(productTitleOf('修复 — 第二步 — DeepSeek Harness'), 'DeepSeek Harness')
})

test('a foreign session leads the tab title and a titleless one leaves the product title', () => {
  assert.equal(browserTitle({ source: 'claude', title: '通信测试', base: 'DeepSeek Harness' }), '通信测试 — DeepSeek Harness')
  assert.equal(browserTitle({ source: 'codex', title: '', base: 'DeepSeek Harness' }), 'DeepSeek Harness')
  assert.equal(browserTitle({ source: 'claude', title: undefined, base: 'DeepSeek Harness' }), 'DeepSeek Harness')
})

test('dsh keeps the tab title to itself', () => {
  assert.equal(browserTitle({ source: 'dsh', title: '目标测试', base: 'DeepSeek Harness' }), null)
  assert.equal(browserTitle({ source: 'dsh', title: undefined, base: 'DeepSeek Harness' }), null)
})