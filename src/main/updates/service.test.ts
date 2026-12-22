import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { standalonePackage, UpdateService } from './service'
import { signedHostName } from './manifests'

test('standalone Windows updates follow the running edition and distribution', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'Widixo distributions '))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const local of [false, true]) {
    const edition = local ? 'Local' : 'Standard'
    const name = local ? 'Widixo Local' : 'Widixo'
    const portable = join(root, name)
    const installed = join(portable, 'app')
    await mkdir(installed, { recursive: true })
    const executable = join(installed, name + '.exe')
    // Extracting a ZIP into a folder named app doesn't make it a Setup install.
    assert.deepEqual(standalonePackage(executable, local), { edition, kind: 'Portable' })
    await writeFile(join(installed, 'Uninstall.exe'), 'Setup uninstaller')
    assert.deepEqual(standalonePackage(executable, local), { edition, kind: 'Setup' })
    assert.deepEqual(standalonePackage(join(portable, name + '.exe'), local), {
      edition,
      kind: 'Portable',
    })
    assert.equal(standalonePackage(executable, !local), undefined)
    assert.equal(standalonePackage(join(installed, signedHostName), local), undefined)
  }
})

test('development sessions cannot check or apply standalone updates', async (t) => {
  const updates = new UpdateService()
  const status = await updates.check({} as BrowserWindow, false, true)
  assert.equal(status.state, 'unmanaged')
  await assert.rejects(
    updates.apply(
      '1.0.0',
      t.signal,
      () => {},
      () => assert.fail('unexpected restart'),
    ),
    /desktop launcher/,
  )
})
