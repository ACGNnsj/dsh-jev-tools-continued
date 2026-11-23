import test from 'node:test'
import assert from 'node:assert/strict'
import { failureDetails } from '../lib/degrade.js'
import { JevError } from '../lib/backends/jev.js'

test('failureDetails keeps the HTTP status, attempt count and message', () => {
  const details = failureDetails(new JevError('server', 'HTTP 503：oops', undefined, 503, 4))
  assert.deepEqual(details, { errorStatus: 503, errorAttempts: 4, errorDetail: 'HTTP 503：oops' })
})

test('failureDetails redacts bearer credentials and bounds the detail', () => {
  const details = failureDetails(new Error(`HTTP 401：Bearer abc123 ${'x'.repeat(500)}`))
  assert.ok(details.errorDetail?.startsWith('HTTP 401：Bearer [redacted]'))
  assert.equal(details.errorDetail?.length, 400)
  assert.equal(details.errorStatus, undefined)
})

test('failureDetails ignores a non-Error throw', () => {
  assert.deepEqual(failureDetails('boom'), {})
})
