import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

test('a completed delete request stays visible until the user closes the dialog', () => {
  const start = source.indexOf('async function confirm()')
  const end = source.indexOf('\n      function retry()', start)
  assert.ok(start >= 0 && end > start)
  const confirm = source.slice(start, end)

  assert.match(confirm, /setCompletion\(\{ \.\.\.result, warnings \}\)/)
  assert.match(confirm, /setBusy\(false\)/)
  assert.doesNotMatch(confirm, /\bonClose\s*\(/)
  assert.ok(confirm.indexOf('setCompletion') < confirm.indexOf('setBusy(false)'))

  const completionActions = source.slice(
    source.indexOf('completion !== undefined\n              ? h(\'button\''),
    source.indexOf('\n              : error !== undefined', source.indexOf('completion !== undefined\n              ? h(\'button\'')),
  )
  assert.match(completionActions, /onClick: onClose/)
  assert.match(source, /completion === undefined \? T\.title : T\.resultTitle/)
})
