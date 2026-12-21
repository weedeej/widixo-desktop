import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import type { Provider } from '@widixo/core/shared/bridge'
import { Controller } from '../controller'
import { Store } from '../store'
import { DesktopProviders } from './providers'
import type { BrokerRequest } from '@widixo/core/assistant/api/session'

test('provider choices survive restart, saving just an identifier and never silently falling back after removal', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'widixo-choice-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  let shown: Provider | undefined
  const update = (value: Provider) => {
    shown = value
  }
  const id = crypto.randomUUID()
  const active = { apiId: id, connected: true, label: 'openrouter.ai', models: ['one'] }
  const disconnected = { connected: false, label: 'Disconnected', models: [] }
  const request: BrokerRequest = async (_, data) => ({
    provider: data.tool === 'cloud_disconnect' ? disconnected : active,
  })
  const first = new DesktopProviders(profile, request)
  assert.equal(first.id, undefined)
  await first.command('cloud_connect', { apiKey: 'synthetic-only' }, false, update)
  assert.equal(shown?.apiId, id)
  const files = await readdir(profile)
  assert.equal(files.length, 1)
  assert.equal(JSON.parse(await readFile(join(profile, files[0]), 'utf8')), id)
  first.close()
  const next = new DesktopProviders(profile, request)
  assert.equal((await next.current()).apiId, id)
  await next.command('cloud_disconnect', { id }, false, update)
  assert.equal(shown?.connected, false)
  assert.equal(next.id, id)
  next.useCodex()
  assert.equal(new DesktopProviders(profile, request).id, undefined)
  next.close()
})

test('a guest or an older projects-only grant cannot access saved keys or direct billable requests', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'widixo-grant-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  let sent = false
  for (const account of [
    undefined,
    {
      account: { providers: false },
      request: async () => {
        sent = true
      },
    },
  ]) {
    const controller = new Controller(
      new Store(join(profile, 'projects')),
      { isDestroyed: () => true } as BrowserWindow,
      account,
    )
    try {
      for (const tool of ['cloud_status', 'cloud_use', 'cloud_connect', 'cloud_active_models']) {
        await assert.rejects(controller.command(tool, {}), /Sign in/)
      }
    } finally {
      controller.dispose()
    }
  }
  assert.equal(sent, false)
})

test('closing a profile while connecting cannot change its selected provider', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'widixo-change-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((finish) => {
    resolve = finish
  })
  const selection = new DesktopProviders(profile, () => promise)
  const choose = selection.command('cloud_use', { id: 'legacy' }, false, () => assert.fail())
  assert.throws(() => selection.useCodex(), /Wait/)
  selection.close()
  resolve({ provider: { apiId: 'legacy', connected: true } })
  await assert.rejects(choose)
  assert.equal(selection.id, undefined)
  assert.deepEqual(await readdir(profile), [])
})

test('an unreadable selection lets the user choose a provider again without activating Codex or billing a key', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'widixo-choice-error-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const id = crypto.randomUUID()
  const request: BrokerRequest = async (_, data) => ({
    provider: { apiId: id, connected: true, label: 'test', models: [] },
    saved: [],
  })
  const choice = new DesktopProviders(profile, request)
  await choice.command('cloud_use', { id }, false, () => {})
  choice.close()
  await writeFile(join(profile, (await readdir(profile))[0]), 'invalid')
  const reopened = new DesktopProviders(profile, request)
  assert.equal(reopened.usesApi, true)
  await assert.rejects(reopened.current(), /Choose/)
  await reopened.command('cloud_use', { id }, false, () => {})
  assert.equal((await reopened.current()).apiId, id)
  reopened.close()
})
