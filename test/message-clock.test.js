import { test } from 'node:test'
import assert from 'node:assert/strict'
import { messageClock } from '../src/client/labels.js'
import { EN, ZH } from '../src/client/locales.js'

const translator = dictionary => (key, params = {}) => {
  const value = dictionary[key]
  assert.notEqual(value, undefined, key)
  return value.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''))
}
const zh = translator(ZH)
const en = translator(EN)

test('message clock keeps HH:mm on the same local day', () => {
  const now = new Date(2026, 6, 29, 10, 0).getTime()
  assert.equal(messageClock(new Date(2026, 6, 29, 14, 24).getTime(), zh, now), '14:24')
  assert.equal(messageClock(new Date(2026, 6, 29, 9, 5).getTime(), en, now), '09:05')
})

test('message clock prefixes month and day across days in the same year', () => {
  const now = new Date(2026, 6, 29, 10, 0).getTime()
  assert.equal(messageClock(new Date(2026, 0, 1, 14, 24).getTime(), zh, now), '1月1日 14:24')
  assert.equal(messageClock(new Date(2026, 0, 1, 14, 24).getTime(), en, now), '1/1 14:24')
})

test('message clock prefixes year, month and day across years', () => {
  const now = new Date(2026, 6, 29, 10, 0).getTime()
  assert.equal(messageClock(new Date(2025, 11, 31, 9, 5).getTime(), zh, now), '2025年12月31日 09:05')
  assert.equal(messageClock(new Date(2025, 11, 31, 9, 5).getTime(), en, now), '2025-12-31 09:05')
})
