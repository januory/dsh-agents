import { test } from 'node:test'
import assert from 'node:assert/strict'
import { questionAnswerValues } from '../src/client/question-answers.js'

test('question answers normalize strings, arrays and missing entries', () => {
  assert.deepEqual(questionAnswerValues(['yes']), ['yes'])
  assert.deepEqual(questionAnswerValues('yes'), ['yes'])
  assert.deepEqual(questionAnswerValues([['a', 'b'], '']), ['a', 'b'])
  assert.deepEqual(questionAnswerValues(''), [])
  assert.deepEqual(questionAnswerValues(undefined), [])
  assert.deepEqual(questionAnswerValues(null), [])
})
