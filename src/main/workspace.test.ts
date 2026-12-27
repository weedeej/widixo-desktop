import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { BrowserWindow } from 'electron'
import type { Provider, Workspace } from '@widixo/core/shared/bridge'
import { Controller } from './controller'
import { localWorkspace } from './workspace'

test('Local saves guest edits across restarts and rejects account commands even with saved credentials', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'widixo-local-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }))
  const saved = join(home, 'account.dat')
  await writeFile(saved, 'existing session')
  const window = { isDestroyed: () => true } as BrowserWindow
  const open = () => localWorkspace(home, (store) => new Controller(store, window))
  const workspace = open()
  try {
    await workspace.command('rename', { name: 'Guest edit' })
    for (const tool of [
      'desktop_account',
      'desktop_guest',
      'desktop_signin',
      'desktop_check',
      'desktop_apply',
      'desktop_sync',
      'desktop_recover',
      'desktop_logout',
      'cloud_status',
      'cloud_connect',
      'cloud_update',
      'cloud_capabilities',
      'cloud_select_model',
      'use_codex',
    ])
      await assert.rejects(workspace.command(tool, {}), /unavailable in Local/)
    await workspace.command('link', { linked: false })
    const provider = (await workspace.command('provider', {})) as Provider
    assert.equal(provider.connected, false)
    assert.equal(provider.accountProviders, undefined)
  } finally {
    workspace.close()
  }
  const reopened = open()
  try {
    const state = (await reopened.command('state', {})) as Workspace
    assert.equal(state.project.name, 'Guest edit')
    assert.equal(await readFile(saved, 'utf8'), 'existing session')
  } finally {
    reopened.close()
  }
})
