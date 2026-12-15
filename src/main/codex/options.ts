import { optionsFor, type Choice, type Inference, type Provider } from '@widixo/core/shared/bridge'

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
  model_reasoning_effort?: string
  service_tier?: string
}

const title = (id: string) => (id === 'xhigh' ? 'Extra high' : id.charAt(0).toUpperCase() + id.slice(1))
const tierId = (id: string) => (id === 'fast' ? 'priority' : id)
const has = (choices: Choice[] | undefined, id?: string) => choices?.some((c) => c.id === id)

// Only pass the picker metadata to the renderer and paired phone. The CLI's
// configuration can contain unrelated local paths and provider settings.
export function modelCatalog(models: Model[], config?: Config) {
  const options = models
    .filter((m) => !m.hidden && m.inputModalities?.includes('image'))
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
    // If config/read failed, a default in the catalog may be overridden locally.
    defaultModel: config && (config.model || models.find((m) => m.isDefault)?.model),
    options,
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
