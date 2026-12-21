import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { desktopHome, legacyProduct } from './user-data'

test('desktop home reuses only existing libraries and honors both profile overrides', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'profile-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const current = join(root, 'Widixo')
  const legacy = join(root, legacyProduct)
  assert.notEqual(current, legacy)
  assert.equal(desktopHome(root, {}), current)
  assert.deepEqual(await readdir(root), [])
  for (const profile of [current, legacy]) await mkdir(join(profile, 'projects'), { recursive: true })
  assert.equal(desktopHome(root, {}), current)
  await writeFile(join(legacy, 'projects', 'library.json'), '{}')
  assert.equal(desktopHome(root, {}), legacy)
  await writeFile(join(current, 'projects', 'library.json'), '{}')
  assert.equal(desktopHome(root, {}), current)
  const env = { CUTLINE_HOME: join(root, 'old'), WIDIXO_HOME: join(root, 'custom') }
  assert.equal(desktopHome(root, env), env.WIDIXO_HOME)
  assert.equal(desktopHome(root, { CUTLINE_HOME: env.CUTLINE_HOME }), env.CUTLINE_HOME)
})

test('Local has its own profile even when Standard and legacy libraries exist', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'widixo-editions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const name of ['Widixo', legacyProduct]) {
    const projects = join(root, name, 'projects')
    await mkdir(projects, { recursive: true })
    await writeFile(join(projects, 'library.json'), '{}')
    assert.equal(desktopHome(root, {}, true), join(root, 'Widixo Local'))
  }
  const custom = join(root, 'test')
  assert.equal(desktopHome(root, { WIDIXO_HOME: custom }, true), custom)
  assert.equal(desktopHome(root, { CUTLINE_HOME: custom }, true), custom)
})
