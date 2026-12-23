import { optionsFor, type Choice, type Inference, type Provider } from '@widixo/core/shared/bridge'
import { createHash } from 'node:crypto'
import { CapabilityCache, unsupportedFeature } from '@widixo/core/shared/capabilities'

interface Model {
  model: string
  hidden?: boolean
  isDefault?: boolean
  inputModalities?: string[]
  supportedReasoningEfforts?: { reasoningEffort: string; description?: string }[]
  serviceTiers?: Choice[]
  additionalSpeedTiers?: string[]
  defaultReasoningEffort?: string
  defaultServiceTier?: string
}
interface Config {
  model?: string
  model_provider?: string
  model_providers?: Record<string, { base_url?: string }>
  model_reasoning_effort?: string
  service_tier?: string
}

const title = (id: string) => (id === 'xhigh' ? 'Extra high' : id.charAt(0).toUpperCase() + id.slice(1))
const tierId = (id: string) => (id === 'fast' ? 'priority' : id)
const has = (choices: Choice[] | undefined, id?: string) => choices?.some((c) => c.id === id)

// Only pass the picker metadata to the renderer and paired phone. The CLI's
// configuration can contain unrelated local paths and provider settings.
export function modelCatalog(
  models: Model[],
  config?: Config,
  videoPlugin?: boolean,
  cache = new CapabilityCache(),
) {
  const options = models
    .filter((m) => !m.hidden && m.inputModalities?.some((v) => v === 'image' || v === 'text'))
    .map((m) => {
      const efforts = (m.supportedReasoningEfforts ?? []).map(
        ({ reasoningEffort: id, description }) => ({ id, name: title(id), description }),
      )
      const tiers: Choice[] = [{ id: 'default', name: 'Standard' }]
      const extra = m.serviceTiers?.length
        ? m.serviceTiers
        : (m.additionalSpeedTiers ?? []).map((name) => ({ id: tierId(name), name: title(name) }))
      for (const tier of extra) {
        if (!has(tiers, tier.id)) tiers.push(tier)
      }
      const configuredTier = tierId(config?.service_tier || m.defaultServiceTier || 'default')
      return {
        model: m.model,
        efforts,
        tiers,
        defaultEffort: !config
          ? undefined
          : has(efforts, config.model_reasoning_effort)
            ? config.model_reasoning_effort
            : m.defaultReasoningEffort,
        defaultTier: config && has(tiers, configuredTier) ? configuredTier : undefined,
      }
    })
  return {
    models: options.map((m) => m.model),
    capabilities: Object.fromEntries(
      models.map((metadata) => [
        metadata.model,
        cache.get({ model: metadata.model, codex: true, metadata, videoPlugin }),
      ]),
    ),
    // If config/read failed, a default in the catalog may be overridden locally.
    defaultModel: config && (config.model || models.find((m) => m.isDefault)?.model),
    options,
  }
}

// Keep observations in the host process, scoped to a single account and
// provider. A model alias on a different endpoint may have different inputs.
export class CodexCatalog {
  private cache = new CapabilityCache()
  private readonly windows = new Map<string, number>()
  private scope?: string
  private plugin?: boolean

  update(account: unknown, models: Model[], config?: Config, videoPlugin?: boolean) {
    const id = config?.model_provider
    const url = id && config?.model_providers?.[id]?.base_url
    const scope = createHash('sha256')
      .update(JSON.stringify([account, id, url]))
      .digest('hex')
    if (scope !== this.scope) {
      this.cache = new CapabilityCache()
      this.windows.clear()
    }
    this.scope = scope
    this.plugin = videoPlugin
    return modelCatalog(models, config, videoPlugin, this.cache)
  }

  // The CLI reports its effective window with usage. Reuse that observation
  // on this route without making a separate model request before each turn.
  contextWindow(model: string) {
    return this.windows.get(model)
  }
  observeWindow(model: string, tokens: number) {
    if (model && Number.isSafeInteger(tokens) && tokens > 0) this.windows.set(model, tokens)
  }

  // A failed turn may already have made edits. Learn for the next turn and
  // never rerun a model turn or replay an editing tool to test an input type.
  observe(model: string, error: { codexErrorInfo?: unknown; message?: string }) {
    const info = error.codexErrorInfo
    const status =
      info === 'badRequest'
        ? 400
        : info && typeof info === 'object'
          ? Object.values(info).find((item) => typeof item?.httpStatusCode === 'number')?.httpStatusCode
          : undefined
    const feature = unsupportedFeature(status, error)
    if (feature === 'vision' || feature === 'audioInput')
      this.cache.learn({ model, codex: true, videoPlugin: this.plugin }, { [feature]: 'unsupported' })
  }
}

export function turnOptions(provider: Provider, prefs: Inference) {
  const choices = optionsFor(provider, prefs.model)
  if (prefs.model && !provider.models.includes(prefs.model))
    throw new Error('Model unavailable. Refresh Codex in Settings or choose another model.')
  if (prefs.effort && !has(choices?.efforts, prefs.effort))
    throw new Error('Reasoning level unavailable. Refresh Codex or choose another level.')
  if (prefs.serviceTier && prefs.serviceTier !== 'default' && !has(choices?.tiers, prefs.serviceTier))
    throw new Error('Speed tier unavailable. Refresh Codex or choose another tier.')
  // Omission inherits CLI settings. Explicit "default" overrides a faster CLI tier.
  return {
    ...(prefs.effort && { effort: prefs.effort }),
    ...(prefs.serviceTier && { serviceTierForTurn: prefs.serviceTier }),
  }
}
