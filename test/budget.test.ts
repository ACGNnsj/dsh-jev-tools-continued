/**
 * Per-turn budget split: the total ceiling is unchanged, but the last
 * slot of every turn is reserved for pruning so an earlier suggest or
 * screen judgment cannot take it.
 *
 * @module dsh-jev-tools/test/budget
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createBudget } from '../lib/budget.js'

test('non-prune capabilities share all but the last per-turn slot', () => {
  const budget = createBudget(3, 100)
  assert.equal(budget.tryConsume('agent-1', 1, 'suggest').ok, true)
  assert.equal(budget.tryConsume('agent-1', 1, 'screen').ok, true)
  assert.deepEqual(budget.tryConsume('agent-1', 1, 'suggest'), { ok: false, reason: 'budget-turn' })
  assert.equal(budget.tryConsume('agent-1', 1, 'prune').ok, true)
  assert.deepEqual(budget.tryConsume('agent-1', 1, 'prune'), { ok: false, reason: 'budget-turn' })
  assert.equal(budget.turnUsage('agent-1', 1), 3)
})

test('prune alone may use the full per-turn allowance, and a new turn resets it', () => {
  const budget = createBudget(3, 100)
  for (let i = 0; i < 3; i += 1) assert.equal(budget.tryConsume('agent-1', 1, 'prune').ok, true)
  assert.deepEqual(budget.tryConsume('agent-1', 1, 'prune'), { ok: false, reason: 'budget-turn' })
  assert.equal(budget.tryConsume('agent-1', 2, 'prune').ok, true)
})

test('a per-turn limit of one leaves the only slot to prune', () => {
  const budget = createBudget(1, 100)
  assert.deepEqual(budget.tryConsume('agent-1', 1, 'suggest'), { ok: false, reason: 'budget-turn' })
  assert.deepEqual(budget.tryConsume('agent-1', 1, 'screen'), { ok: false, reason: 'budget-turn' })
  assert.equal(budget.tryConsume('agent-1', 1, 'prune').ok, true)
  assert.deepEqual(budget.tryConsume('agent-1', 1, 'prune'), { ok: false, reason: 'budget-turn' })
})

test('a per-turn limit of zero refuses every automatic capability', () => {
  const budget = createBudget(0, 100)
  for (const capability of ['prune', 'screen', 'suggest'] as const) {
    assert.deepEqual(budget.tryConsume('agent-1', 1, capability), { ok: false, reason: 'budget-turn' })
  }
})

test('the session ceiling still applies across capabilities, turns and explicit calls', () => {
  const budget = createBudget(3, 2)
  assert.equal(budget.tryConsume('agent-1', 1, 'prune').ok, true)
  assert.equal(budget.tryConsume('agent-1', 2, 'suggest').ok, true)
  assert.deepEqual(budget.tryConsume('agent-1', 3, 'prune'), { ok: false, reason: 'budget-session' })
  assert.deepEqual(budget.tryConsumeSession('agent-1'), { ok: false, reason: 'budget-session' })
})
