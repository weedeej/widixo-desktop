import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { candid } from '@widixo/core/shared/direction'
import { storyboard } from '@widixo/core/shared/production'
import { ApiDesktopTools } from './accounts/api-edit'
import { Store } from './store'
import { dynamicTools, Tools } from './tools'

const icons = { name: '@example/icons', version: '1.0.0-beta.1' }
const motion = { name: 'motion', version: '12.0.0' }

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'widixo-templates-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return new Store(root)
}

for (const [provider, Assistant] of [
  ['Codex', Tools],
  ['API', ApiDesktopTools],
] as const) {
  test(
    provider + ' creates a template without media and updates it in place across projects',
    async (t) => {
      const store = await workspace(t)
      const execute = async (tool: string, args: Record<string, unknown>) =>
        (await new Assistant(store).execute({ tool, args }, t.signal)).data
      const create = { name: 'Launch', direction: candid.direction, requiredLibraries: [icons] }
      const result = await execute('save_template', create)
      const { id: templateId } = store.directions[0]
      assert.deepEqual(result, { id: templateId, name: create.name, version: 1 })
      store.create('Second project')
      const change = { templateId, version: 1, name: 'Reveal', direction: { text: 'Use bold titles.' } }
      assert.deepEqual(await execute('update_template', change), {
        id: templateId,
        name: change.name,
        version: 2,
      })
      const saved = {
        id: templateId,
        version: 2,
        name: change.name,
        direction: { ...create.direction, ...change.direction },
        requiredLibraries: [icons],
      }
      assert.deepEqual(await execute('inspect_template', { templateId }), saved)
      assert.deepEqual(new Store(store.root).directions, [saved, candid])
      assert.deepEqual(await execute('search_templates', { query: 'Reveal' }), [
        { id: templateId, version: 2, name: change.name, kind: 'creative', requiredLibraries: [icons] },
      ])
      await assert.rejects(execute('update_template', change), /latest/)
      await assert.rejects(execute('update_template', { ...change, templateId: candid.id }), /copy/)
      await assert.rejects(execute('update_template', { templateId, version: 2 }))
      assert.deepEqual(store.directions, [saved, candid])
      await execute('update_template', { templateId, version: 2, requiredLibraries: [motion] })
      assert.deepEqual(store.directions[0].requiredLibraries, [motion])
      await execute('update_template', { templateId, version: 3, requiredLibraries: [] })
      assert.equal(store.directions[0].requiredLibraries, undefined)
      assert.equal(store.directions[0].version, 4)
    },
  )
}

test('template edits reject invalid pins and stay unavailable during read-only extraction', async (t) => {
  const store = await workspace(t)
  const templateId = store.saveDirection({ name: 'Initial', direction: candid.direction })
  const tools = new Tools(store)
  for (const requiredLibraries of [
    [{ ...icons, version: 'latest' }],
    [{ ...icons, version: '^1.2.3' }],
    [{ ...icons, name: 'file:local' }],
    [{ ...icons, enabled: true }],
    [motion, { ...motion, version: '11.0.0' }],
  ]) {
    await assert.rejects(
      tools.execute(
        { tool: 'update_template', args: { templateId, version: 1, requiredLibraries } },
        t.signal,
      ),
    )
  }
  assert.equal(store.directions[0].version, 1)
  assert.equal(
    dynamicTools(true).some((entry) => entry.name === 'update_template'),
    false,
  )
  await assert.rejects(
    new Tools(store, undefined, true).execute(
      { tool: 'update_template', args: { templateId, version: 1, name: 'Changed' } },
      t.signal,
    ),
    /Unknown tool/,
  )
})

test('saving a cut captures inherited pins and libraries used in its rendered sources only', async (t) => {
  const store = await workspace(t)
  const source = {
    id: 'composition',
    kind: 'video' as const,
    name: 'Motion graphics',
    path: 'intro.mp4',
    width: 1920,
    height: 1080,
    duration: 5,
    fps: 30,
    hasAudio: false,
    context: 'Notes about this project',
    requiredLibraries: [icons, motion],
  }
  store.putMedia([
    source,
    { ...source, id: 'unused', requiredLibraries: [{ name: 'unused', version: '1.0.0' }] },
  ])
  const shot = { mediaId: source.id, duration: 1, role: 'Opening', reason: 'An animated reveal' }
  const template = { ...candid, requiredLibraries: [icons] }
  store.commit(storyboard(store.project, { shots: [shot] }, template).timeline)
  const tools = new Tools(store)
  await tools.execute({ tool: 'save_template', args: { name: 'Captions' } }, t.signal)
  const saved = store.directions[0]
  assert.deepEqual(saved.requiredLibraries, [icons, motion])
  await assert.rejects(
    tools.execute(
      {
        tool: 'update_template',
        args: { templateId: saved.id, version: 1, direction: { story: source.context } },
      },
      t.signal,
    ),
    /Remove copied/,
  )
  assert.deepEqual(store.directions[0], saved)
})
