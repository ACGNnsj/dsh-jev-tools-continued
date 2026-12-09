/**
 * Session circuit breaker: opens after repeated backend failures so an
 * outage window stops costing a full timeout on every judgment.
 *
 * @module dsh-jev-tools/test/circuit
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createCircuitBreaker } from '../lib/circuit.js'
import { reasonFromFailure, skipMessage } from '../lib/degrade.js'

/** A breaker on a fake clock the test advances by hand. */
function rig (options: { maxAgents?: number } = {}) {
  let now = 0
  const breaker = createCircuitBreaker({ now: () => now, maxAgents: options.maxAgents })
  return {
    breaker,
    advance: (ms: number) => { now += ms },
  }
}

/** Enter and record one counted failure, asserting the entry was allowed. */
function fail (breaker: ReturnType<typeof createCircuitBreaker>, agentId = 'agent-1', problem = 'server'): void {
  const entry = breaker.tryEnter(agentId)
  assert.ok(entry.ok, 'expected the judgment to be let through')
  breaker.recordFailure(agentId, problem, entry.ok ? entry.probe : false)
}

/** Open the breaker with five counted failures. */
function open (breaker: ReturnType<typeof createCircuitBreaker>, agentId = 'agent-1'): void {
  for (let i = 0; i < 5; i += 1) fail(breaker, agentId)
}

test('four failures still pass, the fifth opens the circuit for two minutes', () => {
  const { breaker, advance } = rig()
  for (let i = 0; i < 4; i += 1) fail(breaker)
  const fifth = breaker.tryEnter('agent-1')
  assert.deepEqual(fifth, { ok: true, probe: false })
  breaker.recordFailure('agent-1', 'network', fifth.ok ? fifth.probe : false)
  assert.deepEqual(breaker.tryEnter('agent-1'), { ok: false, reason: 'circuit' })
  advance(119_999)
  assert.equal(breaker.tryEnter('agent-1').ok, false)
  advance(1)
  assert.deepEqual(breaker.tryEnter('agent-1'), { ok: true, probe: true })
})

test('only one probe is let through at a time, and its success closes the circuit', () => {
  const { breaker, advance } = rig()
  open(breaker)
  advance(120_000)
  const probe = breaker.tryEnter('agent-1')
  assert.deepEqual(probe, { ok: true, probe: true })
  assert.deepEqual(breaker.tryEnter('agent-1'), { ok: false, reason: 'circuit' })
  breaker.recordSuccess('agent-1', true)
  assert.deepEqual(breaker.tryEnter('agent-1'), { ok: true, probe: false })
  for (let i = 0; i < 4; i += 1) fail(breaker)
  assert.equal(breaker.tryEnter('agent-1').ok, true)
})

test('a failed probe re-opens the circuit for another full cooldown', () => {
  const { breaker, advance } = rig()
  open(breaker)
  advance(120_000)
  const probe = breaker.tryEnter('agent-1')
  assert.ok(probe.ok)
  breaker.recordFailure('agent-1', 'server', probe.ok ? probe.probe : false)
  assert.equal(breaker.tryEnter('agent-1').ok, false)
  advance(119_999)
  assert.equal(breaker.tryEnter('agent-1').ok, false)
  advance(1)
  assert.deepEqual(breaker.tryEnter('agent-1'), { ok: true, probe: true })
})

test('non-backend failures neither count toward the threshold nor reset it', () => {
  const { breaker } = rig()
  for (const problem of ['overloaded', 'unauthorized', 'rate-limited', 'bad-request', 'aborted', 'malformed-response', 'unknown']) {
    fail(breaker, 'agent-1', problem)
  }
  assert.equal(breaker.tryEnter('agent-1').ok, true)
  for (let i = 0; i < 4; i += 1) fail(breaker)
  fail(breaker, 'agent-1', 'aborted')
  fail(breaker)
  assert.equal(breaker.tryEnter('agent-1').ok, false)
})

test('a neutral probe outcome frees the probe slot without closing the circuit', () => {
  const { breaker, advance } = rig()
  open(breaker)
  advance(120_000)
  const probe = breaker.tryEnter('agent-1')
  assert.ok(probe.ok)
  breaker.recordFailure('agent-1', 'overloaded', probe.ok ? probe.probe : false)
  assert.deepEqual(breaker.tryEnter('agent-1'), { ok: true, probe: true })
})

test('abandoning a probe (budget refused) frees the slot for the next caller', () => {
  const { breaker, advance } = rig()
  open(breaker)
  advance(120_000)
  const probe = breaker.tryEnter('agent-1')
  assert.ok(probe.ok)
  breaker.abandon('agent-1', probe.ok ? probe.probe : false)
  assert.deepEqual(breaker.tryEnter('agent-1'), { ok: true, probe: true })
})

test('one agent opening does not block another agent', () => {
  const { breaker } = rig()
  open(breaker, 'agent-1')
  assert.equal(breaker.tryEnter('agent-1').ok, false)
  assert.deepEqual(breaker.tryEnter('agent-2'), { ok: true, probe: false })
})

test('tracked agents are bounded: the oldest state is evicted', () => {
  const { breaker } = rig({ maxAgents: 1 })
  for (let i = 0; i < 4; i += 1) fail(breaker, 'agent-1')
  fail(breaker, 'agent-2')
  for (let i = 0; i < 4; i += 1) fail(breaker, 'agent-1')
  assert.equal(breaker.tryEnter('agent-1').ok, true)
})

test('circuit is part of the skip vocabulary in both languages', () => {
  assert.equal(reasonFromFailure('circuit'), 'circuit')
  for (const lang of ['zh', 'en'] as const) {
    const message = skipMessage('circuit', lang)
    assert.ok(message.length > 0 && message !== 'skip.circuit', lang + ' message rendered: ' + message)
  }
})
