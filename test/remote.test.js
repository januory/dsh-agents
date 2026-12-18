import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { INVOCATIONS } from '../src/remote.js'

const source = readFileSync(new URL('../src/client/controller.js', import.meta.url), 'utf8')

function callsIn(text) {
  const out = []
  const marker = 'this.call('
  let at = 0
  while ((at = text.indexOf(marker, at)) !== -1) {
    const start = at + marker.length
    const line = text.slice(0, at).split('\n').length
    let i = start
    let depth = 0
    let args = 0
    let started = false
    for (; i < text.length; i++) {
      const ch = text[i]
      if (ch === "'" || ch === '"' || ch === '`') {
        started = true
        for (i++; i < text.length && text[i] !== ch; i++) {
          if (text[i] === '\\') i++
        }
        continue
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        depth++
        started = true
      } else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0 && ch === ')') {
          if (started) args++
          break
        }
        depth--
      } else if (ch === ',' && depth === 0) {
        args++
        started = false
      } else if (!/\s/.test(ch)) {
        started = true
      }
    }
    const method = text.slice(start, i).trim().match(/^['"`]([^'"`]+)['"`]/)?.[1]
    out.push({ method, args, line })
    at = i + 1
  }
  return out
}

test('every controller remote call supplies all declared parameters', () => {
  const expected = new Map(INVOCATIONS.map(item => [item.method, item.parameters.length]))
  const calls = callsIn(source)
  assert.ok(calls.length > 0)
  for (const call of calls) {
    const count = expected.get(call.method)
    assert.notEqual(count, undefined, `unknown invocation ${String(call.method)} at line ${call.line}`)
    assert.equal(call.args - 1, count, `${call.method} at controller.js:${call.line} passes ${call.args - 1} argument(s), expected ${count}`)
  }
})
