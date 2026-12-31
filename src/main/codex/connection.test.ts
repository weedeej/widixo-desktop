import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { BrowserWindow } from 'electron'
import type { Provider } from '@widixo/core/shared/bridge'
import { Controller } from '../controller'
import { Store } from '../store'
import { CodexClient } from './client'

const window = { isDestroyed: () => true } as BrowserWindow

async function profile(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'widixo-sign-in-'))
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 3 }))
  for (const key of ['PATH', 'LOCALAPPDATA', 'APPDATA', 'CODEX_INSTALL_DIR', 'CUTLINE_CODEX']) {
    const previous = process.env[key]
    process.env[key] = folder
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  return folder
}

// A local app-server fixture persists a completed browser login across CLI launches.
async function installFixture(root: string) {
  await writeFile(
    join(root, 'app-server'),
    `
    const fs = require('node:fs')
    const send = value => console.log(JSON.stringify(value))
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line)
      if (id === undefined) return
      const account = fs.existsSync('session') ? { type: 'chatgpt', planType: 'plus' } : null
      if (method === 'complete-browser-login') {
        fs.writeFileSync('session', 'signed in')
        send({ method: 'account/login/completed', params: { loginId: 'old', success: false } })
        send({ method: 'account/login/completed', params: { loginId: 'current', success: true } })
      }
      const results = {
        'account/read': { account, requiresOpenaiAuth: true },
        'account/login/start': { loginId: 'current', authUrl: 'https://example.invalid/authorize' },
        'model/list': { data: [{ model: 'saved-model', inputModalities: ['text'] }] },
        'app/installed': { apps: [] },
      }
      send({ id, result: results[method] ?? {} })
    })
    `,
  )
  process.env.CUTLINE_CODEX = process.execPath
}

test('an upgraded profile can install or reconnect without losing project settings or signing in again', async (t) => {
  const folder = await profile(t)
  const root = join(folder, 'projects')
  const original = new Store(root)
  original.configure({ linked: false, model: 'saved-model' })
  const controller = new Controller(new Store(root), window)
  t.after(() => controller.dispose())
  const run = (tool: string) => controller.command(tool, {}) as Promise<Provider>
  assert.equal((await run('provider')).codexStatus, 'missing')
  assert.equal(controller.store.settings.linked, false)
  await assert.rejects(run('login'), /not installed/)
  assert.equal(controller.store.settings.linked, false)
  // The user installs separately while Widixo is open. A stale Install click
  // should pick up that CLI immediately and leave it in place.
  await installFixture(root)
  assert.equal((await run('install_codex')).codexStatus, 'signedOut')
  const client = new CodexClient(root)
  try {
    await client.connect()
    await client.signIn(async (url) => {
      assert.equal(url, 'https://example.invalid/authorize')
      await client.request('complete-browser-login')
    })
    assert.equal((await client.info()).codexChatGPT, true)
  } finally {
    client.stop()
  }
  assert.equal((await run('provider')).codexStatus, 'connected')
  await controller.command('link', { linked: false })
  assert.equal((await run('provider')).codexStatus, 'unlinked')
  const resumed = await run('login')
  assert.equal(resumed.connected, true)
  assert.equal(resumed.codexChatGPT, true)
  assert.deepEqual(resumed.models, ['saved-model'])
  const reopened = new Store(root)
  assert.equal(reopened.project.id, original.project.id)
  assert.equal(reopened.settings.model, 'saved-model')
  assert.equal(reopened.settings.linked, true)
})

test('a missing CLI never takes over a saved API selection or installs on a failed sign-in', async (t) => {
  const folder = await profile(t)
  const id = crypto.randomUUID()
  await writeFile(join(folder, 'api-provider.json'), JSON.stringify(id))
  const provider = { apiId: id, connected: true, models: [], label: 'Saved' }
  const controller = new Controller(new Store(join(folder, 'projects')), window, {
    account: { providers: true },
    request: async () => ({ provider }),
  })
  t.after(() => controller.dispose())
  const run = (tool: string) => controller.command(tool, {}) as Promise<Provider>
  await assert.rejects(run('login'), /Switch to Codex/)
  await assert.rejects(run('install_codex'), /Switch to Codex/)
  assert.equal((await run('provider')).apiId, id)
  assert.equal((await run('use_codex')).codexStatus, 'missing')
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Offline')
  })
  await assert.rejects(run('install_codex'), /Could not install Codex/)
  assert.equal((await run('provider')).codexStatus, 'missing')
  await controller.command('rename', { name: 'Still editing' })
  assert.equal(controller.store.project.name, 'Still editing')
})
