/**
 * Session circuit breaker.
 *
 * Without one, a backend outage costs every judgment a full timeout: the
 * 12-07 ledger shows 313 server skips and 24 network skips in a single day,
 * at p90 latency around 16 s. After five consecutive server/network failures
 * in one session the breaker opens for two minutes; judgments then skip
 * locally (skip=circuit) without spending budget, and one probe is let
 * through after the cooldown to test recovery.
 *
 * @module dsh-jev-tools/circuit
 */

/** Why an entry was refused. */
export type CircuitRefusal = 'circuit'

/** The result of asking to judge. */
export type CircuitEntry =
  | { readonly ok: true, readonly probe: boolean }
  | { readonly ok: false, readonly reason: CircuitRefusal }

/** A per-agent breaker over backend outcomes. */
export interface CircuitBreaker {
  /** Ask whether one judgment may proceed; claims the probe slot when half-open. */
  tryEnter (agentId: string): CircuitEntry
  /** Record a successful judgment: reset the count and close the circuit. */
  recordSuccess (agentId: string, probe: boolean): void
  /**
   * Record a failed judgment. Only `server`/`network` count; every other
   * problem (overloaded, unauthorized, aborted, …) is neutral — it neither
   * counts nor resets, and frees the probe slot if this was the probe.
   */
  recordFailure (agentId: string, problem: string | undefined, probe: boolean): void
  /** Give back a claimed probe slot without an outcome (budget refused). */
  abandon (agentId: string, probe: boolean): void
  /** Forget an agent's state. */
  forget (agentId: string): void
}

/** Options for {@link createCircuitBreaker}. */
export interface CircuitBreakerOptions {
  /** Consecutive counted failures that open the circuit. Default 5. */
  readonly threshold?: number
  /** How long the circuit stays open, in milliseconds. Default 120000. */
  readonly cooldownMs?: number
  /** Clock, injectable for tests. Default Date.now. */
  readonly now?: () => number
  /** Ceiling on tracked agents, so a long-lived host does not leak. Default 64. */
  readonly maxAgents?: number
}

/** A breaker that never refuses, for callers that inject none. */
export const NOOP_CIRCUIT_BREAKER: CircuitBreaker = {
  tryEnter: () => ({ ok: true, probe: false }),
  recordSuccess: () => undefined,
  recordFailure: () => undefined,
  abandon: () => undefined,
  forget: () => undefined,
}

const DEFAULT_THRESHOLD = 5
const DEFAULT_COOLDOWN_MS = 120_000

/** Only transport/server failures say anything about backend health. */
function isCounted (problem: string | undefined): boolean {
  return problem === 'server' || problem === 'network'
}

/**
 * Create a circuit breaker.
 *
 * @param options - threshold, cooldown, clock and tracking ceiling.
 * @returns the breaker.
 */
export function createCircuitBreaker (options: CircuitBreakerOptions = {}): CircuitBreaker {
  const threshold = Math.max(1, options.threshold ?? DEFAULT_THRESHOLD)
  const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_COOLDOWN_MS)
  const now = options.now ?? (() => Date.now())
  const maxAgents = Math.max(1, options.maxAgents ?? 64)

  interface State { failures: number, openUntil: number, probeInFlight: boolean }
  const byAgent = new Map<string, State>()

  const stateFor = (agentId: string): State => {
    const existing = byAgent.get(agentId)
    if (existing !== undefined) return existing
    const fresh: State = { failures: 0, openUntil: 0, probeInFlight: false }
    byAgent.set(agentId, fresh)
    while (byAgent.size > maxAgents) {
      const oldest = byAgent.keys().next()
      if (oldest.done === true) break
      byAgent.delete(oldest.value)
    }
    return fresh
  }

  return {
    tryEnter (agentId) {
      const state = stateFor(agentId)
      if (state.failures < threshold) return { ok: true, probe: false }
      if (now() < state.openUntil) return { ok: false, reason: 'circuit' }
      if (state.probeInFlight) return { ok: false, reason: 'circuit' }
      state.probeInFlight = true
      return { ok: true, probe: true }
    },
    recordSuccess (agentId) {
      const state = byAgent.get(agentId)
      if (state === undefined) return
      state.failures = 0
      state.openUntil = 0
      state.probeInFlight = false
    },
    recordFailure (agentId, problem, probe) {
      const state = stateFor(agentId)
      if (isCounted(problem)) {
        state.failures = probe ? threshold : state.failures + 1
        if (state.failures >= threshold) state.openUntil = now() + cooldownMs
      }
      if (probe) state.probeInFlight = false
    },
    abandon (agentId, probe) {
      if (!probe) return
      const state = byAgent.get(agentId)
      if (state !== undefined) state.probeInFlight = false
    },
    forget (agentId) {
      byAgent.delete(agentId)
    },
  }
}
