import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { Provider } from '@widixo/core/shared/bridge'
import type { CloudModelCatalog, ProviderDirectory } from '@widixo/core/shared/cloud-provider'
import type { BrokerRequest } from '@widixo/core/assistant/api/session'

const providerId = z.union([z.uuid(), z.literal('legacy')])
const changes = new Set([
  'cloud_use',
  'cloud_connect',
  'cloud_update',
  'cloud_disconnect',
  'cloud_default_model',
  'cloud_select_model',
])
const queries = new Set(['cloud_status', 'cloud_models', 'cloud_active_models'])

// The signed-in profile stores only an opaque choice. Codex keeps its own
// login, model and reasoning preferences even while an API provider is active.
export class DesktopProviders {
  private readonly file: string
  private readonly lifetime = new AbortController()
  // undefined is Codex. A damaged choice must require reselection, even offline.
  private selected?: string | null
  private changing = false
  constructor(
    profile: string,
    readonly request: BrokerRequest,
  ) {
    this.file = join(profile, 'api-provider.json')
    if (existsSync(this.file)) {
      try {
        this.selected = providerId.parse(JSON.parse(readFileSync(this.file, 'utf8')))
      } catch {
        this.selected = null
      }
    }
  }
  get usesApi() {
    return this.selected !== undefined
  }
  get id() {
    return this.selected
  }
  get busy() {
    return this.changing
  }
  private save(id?: string) {
    if (id === this.selected) return
    if (!id) rmSync(this.file, { force: true })
    else {
      const temp = this.file + '.tmp'
      writeFileSync(temp, JSON.stringify(providerId.parse(id)), { mode: 0o600, flush: true })
      renameSync(temp, this.file)
    }
    this.selected = id
  }
  useCodex() {
    if (this.changing) throw new Error('Wait for the provider change to finish.')
    this.save()
  }
  private call(tool: string, args: Record<string, unknown> = {}) {
    return this.request(
      '/provider',
      { providerId: this.selected ?? null, tool, args },
      this.lifetime.signal,
    )
  }
  async current(): Promise<Provider> {
    const id = this.selected
    if (!id) throw new Error('Choose an API provider first.')
    const { provider } = await this.call('cloud_current')
    this.lifetime.signal.throwIfAborted()
    if (id !== this.selected || provider.apiId !== id || !provider.connected)
      throw new Error('Choose a saved provider in Settings.')
    return provider
  }
  async command(
    tool: string,
    args: Record<string, unknown>,
    paired: boolean,
    update: (provider: Provider) => void,
  ): Promise<Provider | ProviderDirectory | CloudModelCatalog | string[]> {
    // A paired editor can pick a model for the active provider. Account
    // credentials and provider management stay on Web and the trusted desktop.
    if (
      paired &&
      (!this.selected ||
        !['cloud_active_models', 'cloud_select_model'].includes(tool) ||
        Object.hasOwn(args, 'id'))
    )
      throw new Error('Manage API providers on the paired desktop.')
    if (queries.has(tool)) {
      const id = this.selected
      const result = await this.call(tool, args)
      this.lifetime.signal.throwIfAborted()
      if (tool !== 'cloud_status') return result
      const { provider, ...directory } = result
      if (id && id === this.selected && provider)
        update(provider.apiId === id && provider.connected ? provider : this.unavailable())
      return directory
    }
    if (!changes.has(tool)) throw new Error('Unknown provider action.')
    if (this.changing) throw new Error('Wait for the provider change to finish.')
    this.changing = true
    try {
      const { provider } = await this.call(tool, args)
      this.lifetime.signal.throwIfAborted()
      if (tool === 'cloud_connect' || tool === 'cloud_use') this.save(providerId.parse(provider.apiId))
      if (this.selected) {
        // Removing or losing a connection must never switch the billing
        // source to Codex or to another saved key without an explicit choice.
        if (provider.apiId === this.selected && provider.connected) update(provider)
        else update(this.unavailable())
      }
      return provider
    } finally {
      this.changing = false
    }
  }
  unavailable(): Provider {
    return {
      connected: false,
      label: 'Provider unavailable',
      models: [],
      apiId: this.selected ?? 'unavailable',
    }
  }
  close() {
    this.lifetime.abort()
  }
}
