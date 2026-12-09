/**
 * dsh-jev-tools-continued — host entry.
 *
 * Two capabilities that need no change to how you use the harness:
 *   1. semantic pruning of oversized tool results  (tools/post-execute)
 *   2. skill suggestion when the catalog is large   (agent/pre-step, advisory only)
 *
 * Both are inert until a `TYPESAFE_API_KEY` resolves. With no key the plugin
 * still mounts, makes no network request, and every entry point reports why.
 *
 * Stage status: S0–S12 all done. The judgment ledger persists through
 * `storageDomain` when the profile has it (see `src/ledger-domain.ts`) and
 * stays in memory, visibly, when it does not.
 *
 * @module dsh-jev-tools-continued
 */

import { Config, TYPESAFE_KEYS_URL, resolveSettings, type JevSettings } from './config.js'
import { createBudget } from './budget.js'
import { createCircuitBreaker } from './circuit.js'
import { createContextCache, textOfContent } from './context-cache.js'
import { createGatedLedger, createLazyLedger } from './ledger.js'
import { createDomainLedger, ledgerDomainSpec } from './ledger-domain.js'
import { createMemo } from './memo.js'
import { createDegradeNotices, createDegradeNoticeListener } from './notify.js'
import { createJevBackend, JevError, type JevProblem } from './backends/jev.js'
import { createKeyPool, keyRefs } from './keys.js'
import { dispatcherFor } from './proxy.js'
import type { DecisionBackend } from './backends/types.js'
import { createPruneListener } from './features/prune.js'
import { createSkillSuggestListener } from './features/skill-suggest.js'
import { registerStatusCommand } from './status.js'
import { createJevAskTool } from './tools/jev-ask.js'
import { createJevGateTool } from './tools/jev-gate.js'
import type {
  CredentialsService, PluginContext, ServiceScope, SkillsService, ToolResultPrunerService,
} from './host.js'

/** Plugin name as the bundle patch mounts it. */
export const name = 'dsh-jev-tools-continued'

/**
 * Hard service dependencies.
 *
 * Empty on purpose: every service is soft-injected, so a profile missing one
 * still mounts the plugin and degrades visibly instead of failing to load.
 */
export const inject: readonly string[] = []

/** Re-export the schema so a composition entry validates against it. */
export { Config }

/** Current resolved settings, refreshed on every committed change. */
let current: JevSettings | undefined

/**
 * Problems another key can actually fix.
 *
 * `unauthorized` is a dead or revoked key; `rate-limited` is the quota answer a
 * free tier gives. A bad body, a region block or a network failure is the same
 * on every key, so switching there would only multiply the failures.
 */
const SWITCHABLE: ReadonlySet<JevProblem> = new Set<JevProblem>(['unauthorized', 'rate-limited'])

/**
 * Read the settings in force.
 *
 * @returns the resolved settings, or `undefined` before {@link apply} ran.
 */
export function settings (): JevSettings | undefined {
  return current
}

/**
 * Host plugin entry point.
 *
 * @param ctx - the Cordis plugin context.
 * @param entry - the composition entry config, possibly `undefined` when the
 *   bundle row declares no `config:`.
 */
export function apply (ctx: PluginContext, entry?: unknown): void {
  current = resolveSettings(entry)

  // Per-agent state. All of these bound their own growth, because the host is
  // long-lived and every session creates an agent.
  const cache = createContextCache()
  const budget = createBudget(current.prune.perTurnLimit, current.sessionCallLimit)
  const circuit = createCircuitBreaker()
  const memo = createMemo<readonly unknown[]>(256)

  // Where a capability that cannot judge at all — no key, or a key the endpoint
  // refuses — leaves a mark the session can see. Fail-open hides those two
  // otherwise, and "the plugin does nothing" is the report that follows.
  const notices = createDegradeNotices()

  // The ledger starts in memory and is upgraded to the storage domain as soon
  // as that domain opens. Every caller holds this one stable handle, so the
  // swap — and the replay of whatever was judged during the async open — is
  // invisible above here. With no storage domain the ledger simply stays in
  // memory and `/jev-status` says so.
  //
  // The gate in front of it is `ledger.enabled`: the switch is user-facing, so
  // it has to do something, and a read of the live settings is what keeps it
  // from needing a restart to take effect.
  const lazyLedger = createLazyLedger()
  const ledger = createGatedLedger(
    lazyLedger.ledger,
    () => (current ?? resolveSettings(entry)).ledger.enabled
  )

  // Services are captured, never assumed: any of them may be absent.
  let credentials: CredentialsService | undefined
  let pruner: ToolResultPrunerService | undefined
  let skills: SkillsService | undefined
  ctx.inject(['credentials'], scope => { credentials = scope.credentials })
  ctx.inject(['toolResultPruner'], scope => { pruner = scope.toolResultPruner })
  ctx.inject(['skills'], scope => { skills = scope.skills })

  /**
   * The key pool. `apiKeyEnv` may name several variables; the pool pins one per
   * session and only moves on when that key is spent. Both inputs are closures
   * so a settings edit reaches the next judgment without a restart.
   */
  const keys = createKeyPool(
    () => credentials,
    () => keyRefs((current ?? resolveSettings(entry)).apiKeyEnv)
  )

  /**
   * Build a backend for one operation.
   *
   * The endpoint travels with the key, and both are re-read per operation for
   * the same reason: a settings change has to reach the next judgment without a
   * restart. A key issued by a self-hosted or third-party System One host earns
   * a 401 against the default host, and because every capability here is
   * fail-open, that 401 would look like a plugin doing nothing.
   *
   * The returned backend is also where **key failover** lives: a 401 or a 429
   * (the two problems a different key can fix) marks the key spent for this
   * session and the judgment is retried on the next configured key. Everything
   * else — a bad body, a region block, a network failure — is identical on every
   * key, so it is rethrown rather than multiplied.
   */
  const backendFor = (apiKey: string, model: string, agentId = ''): DecisionBackend => {
    const build = async (key: string): Promise<DecisionBackend> => {
      const live = current ?? resolveSettings(entry)
      const dispatcher = await dispatcherFor(live.proxy)
      return createJevBackend({
        apiKey: key,
        model,
        baseUrl: live.baseUrl,
        ...(dispatcher === undefined ? {} : { dispatcher }),
      })
    }
    return {
      id: 'jev',
      async judge (request, signal) {
        const tried: string[] = []
        let key = apiKey
        for (;;) {
          tried.push(key)
          try {
            return await (await build(key)).judge(request, signal)
          } catch (error) {
            if (!(error instanceof JevError) || !SWITCHABLE.has(error.problem)) throw error
            keys.exhaust(agentId, key)
            const next = await keys.next(agentId, tried)
            if (next === undefined) throw error
            key = next
          }
        }
      },
    }
  }

  ctx.inject(['storageDomain'], (scope: ServiceScope) => {
    const facility = scope.storageDomain
    if (facility === undefined) return
    void (async () => {
      try {
        const domain = await facility.open(ledgerDomainSpec())
        // The caller owns the handle; closing it is this plugin's job.
        ctx.effect(() => () => { void domain.close() })
        lazyLedger.attach(createDomainLedger({
          domain,
          log: message => { ctx.logger?.warn(`[dsh-jev-tools-continued] ${message}`) },
        }))
        ctx.logger?.info(`[dsh-jev-tools-continued] judgment ledger persisted (domain ${domain.name})`)
      } catch (error) {
        // Bookkeeping is never worth a failed mount: judging continues, and
        // the status report shows that the counters are memory-only.
        ctx.logger?.warn(
          '[dsh-jev-tools-continued] ledger persistence unavailable; counters stay in memory:', error
        )
      }
    })()
  })

  // Nothing is registered on the settings service here, and that is the DSH
  // 0.2.0-rc.2 contract rather than an omission. `SettingsForms.describe()`
  // generates a page for every active entry that exports a volatile Config
  // schema, and the namespace it publishes is that entry's **row id**. A write
  // lands in the profile patch, the include reconciles, and this entry's fiber is
  // restarted — re-running `apply` above with the new entry, so `current` is
  // re-resolved and a toggle takes effect without a restart. The row id in
  // `cordis.patch.yml` therefore has to equal this package's name, which is the
  // address the settings card uses.

  // The current request and turn. Needed because neither `tools/post-execute`
  // nor `AssembleContext` exposes the conversation, and `ToolExecution` carries
  // no turn number for the per-turn quota to read.
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    cache.remember(agent.id, textOfContent(message.content))
    cache.rememberTurn(agent.id, turn)
  })

  ctx.on('tools/post-execute', createPruneListener({
    settings: () => current ?? resolveSettings(entry),
    keys,
    backendFor,
    pruner: () => pruner,
    cache,
    budget,
    circuit,
    memo,
    ledger,
    notices,
    now: () => Date.now(),
    newMessageId: () => `jev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  }))

  // Registered before the suggestion listener on purpose: each listener appends
  // to the messages its continuation returned, so the first one registered ends
  // up last. A broken plugin's warning belongs after a suggestion, where it is
  // the final thing the step says.
  ctx.on('agent/pre-step', createDegradeNoticeListener({
    notices,
    settings: () => current ?? resolveSettings(entry),
    cache,
    newMessageId: () => `jev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  }))

  // Advisory only: this listener appends a notice to the step's messages and
  // never rejects, so a wrong suggestion costs a line of prompt, not a step.
  ctx.on('agent/pre-step', createSkillSuggestListener({
    settings: () => current ?? resolveSettings(entry),
    keys,
    backendFor,
    skills: () => skills,
    cache,
    budget,
    circuit,
    ledger,
    notices,
    now: () => Date.now(),
    newMessageId: () => `jev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    log: message => { ctx.logger?.warn(`[dsh-jev-tools-continued] ${message}`) },
  }))

  // The model-facing tools. Their registration is also the plugin's one
  // inspectable surface: `Tool.listTools` shows them, which is how a host-side
  // change is proven to have actually loaded.
  ctx.inject(['tools'], (scope: ServiceScope) => {
    const tools = scope.tools
    if (tools === undefined) return
    const shared = {
      settings: () => current ?? resolveSettings(entry),
      keys,
      backendFor,
      cache,
      budget,
      circuit,
      ledger,
      now: () => Date.now(),
    }
    for (const [label, create] of [
      ['jev_ask', createJevAskTool],
      ['jev_gate', createJevGateTool],
    ] as const) {
      try {
        tools.register(create(shared))
      } catch (error) {
        // One tool failing to register must not take the other down with it.
        ctx.logger?.warn(`[dsh-jev-tools-continued] ${label} unavailable:`, error)
      }
    }
  })

  registerStatusCommand(ctx, {
    settings: () => current ?? resolveSettings(entry),
    credentials: () => credentials,
    keys,
    cache,
    budget,
    ledger,
  })

  ctx.logger?.info(
    `[dsh-jev-tools-continued] mounted (key ref=${current.apiKeyEnv}, model=${current.model}). `
    + `Configure a key at ${TYPESAFE_KEYS_URL}`
  )
}
