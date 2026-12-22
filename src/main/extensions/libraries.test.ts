import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { LibraryRegistry } from './libraries'
import { Store } from '../store'
import { Tools } from '../tools'
import { Workshop } from '../workshop/tools'

async function profile(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'widixo libraries '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  return root
}

test('UI libraries accept only public package names and exact versions, and protect the renderer', async (t) => {
  const registry = new LibraryRegistry(await profile(t))
  for (const name of [
    '../local',
    '--registry=x',
    'git+https://example.org',
    '@scope/../file',
    'react',
    'remotion',
    '@remotion/renderer',
  ])
    await assert.rejects(registry.install(name, '1.0.0', t.signal))
  for (const version of ['latest', '*', '^1.2.3', '1.0.0\n--force', 'file:local'])
    await assert.rejects(registry.install('motion', version, t.signal))
  await assert.rejects(registry.install('motion', '12.23.24', AbortSignal.abort()), {
    name: 'AbortError',
  })
  assert.deepEqual(await registry.list(), [])
})

test('registry search recovers after an error and exact names work without the search index', async (t) => {
  const registry = new LibraryRegistry(await profile(t))
  let online = false
  const item = { name: '@example/kit', version: '1.0.0' }
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (decodeURIComponent(url.pathname) === '/' + item.name + '/latest') return Response.json(item)
    if (!online) return new Response(null, { status: 503 })
    return Response.json({
      objects: [
        { package: { ...item, publisher: 'private' } },
        { package: { name: '../invalid', version: '1.0.0' } },
      ],
    })
  })
  await assert.rejects(registry.search('animated charts', t.signal), /try again/)
  assert.deepEqual(await registry.search(item.name, t.signal), [item])
  online = true
  assert.deepEqual(await registry.search('animated charts', t.signal), [item])
})

test('UI library versions list only published exact releases, latest first, without installing', async (t) => {
  const registry = new LibraryRegistry(await profile(t))
  const name = '@example/kit'
  const release = (version: string) => ({ name, version })
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (decodeURIComponent(url.pathname) !== '/' + name)
      return new Response('private diagnostics', { status: 404 })
    return Response.json({
      name,
      'dist-tags': { latest: '1.1.0', next: '2.0.0-beta.1' },
      versions: {
        '2.0.0-beta.1': release('2.0.0-beta.1'),
        '1.1.0': release('1.1.0'),
        '1.0.0': release('1.0.0'),
        '1.0.1': release('1.0.2'),
        '3.0.0': { name: 'unrelated', version: '3.0.0' },
        latest: release('latest'),
      },
      time: { '2.0.0-beta.1': '2026-03-01', '1.1.0': '2026-02-01', '1.0.0': '2026-01-01' },
    })
  })
  assert.deepEqual(await registry.versions(name, t.signal), ['1.1.0', '2.0.0-beta.1', '1.0.0'])
  await assert.rejects(registry.versions('unpublished', t.signal), /Could not load versions/)
  await assert.rejects(registry.versions('../local', t.signal), /npm package name/)
  await assert.rejects(registry.versions(name, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(await registry.list(), [])
})

test('registry packages persist across projects and only imports used by a Remotion composition are carried forward', async (t) => {
  if (!process.env.WORKSHOP_INTEGRATION)
    return t.skip('Set WORKSHOP_INTEGRATION=1 to install npm packages and render a composition.')
  const root = await profile(t)
  const store = new Store(join(root, 'projects'))
  const registry = new LibraryRegistry(root)
  const name = '@radix-ui/react-slot'
  const slot = { name, version: '1.2.3' }
  const motion = { name: 'motion', version: '12.23.24' }
  const results = await registry.search(name + '@' + slot.version, t.signal)
  assert.equal(results[0]?.name, name)
  assert.equal(results[0]?.version, slot.version)
  await registry.install(name, '1.2.2', t.signal)
  await registry.toggle(name, false, t.signal)
  await registry.install(name, slot.version, t.signal)
  await assert.rejects(registry.install(name, '0.0.0-unpublished-widixo', t.signal), /Could not install/)
  store.create('New project')
  assert.deepEqual(await new LibraryRegistry(root).list(), [{ ...slot, enabled: false }])
  assert.deepEqual(await new LibraryRegistry(join(root, 'another-profile')).list(), [])
  await registry.install(motion.name, motion.version, t.signal)
  const edit = new Tools(store)
  edit.startAgent()
  edit.workshop = new Workshop(edit, async () => true)
  t.after(() => edit.workshop!.close())
  const call = (tool: string, args: Record<string, unknown>) => edit.execute({ tool, args }, t.signal)
  const write = (component: string, replace = false) =>
    call('write_script', {
      path: 'src/Scene.tsx',
      replace,
      content: `import React from 'react'
import { Composition, registerRoot, useCurrentFrame } from 'remotion'
${component}
registerRoot(() => <Composition id="Demo" width={320} height={180} fps={24} durationInFrames={12} component={Demo}/>)`,
    })
  const render = (preview: boolean) =>
    call('render_composition', { entry: 'src/Scene.tsx', composition: 'Demo', preview })
  await write(`import { Slot } from '@radix-ui/react-slot'
const Demo = () => <Slot><div>Demo</div></Slot>`)
  await assert.rejects(render(true), /react-slot/)
  await registry.toggle(name, true, t.signal)
  const preview = await render(true)
  assert.deepEqual((preview.data as Record<string, unknown>).requiredLibraries, [slot])
  assert.equal(store.project.media.length, 0)
  await write(
    `import { motion } from 'motion/react'
const Demo = () => <motion.div style={{opacity: useCurrentFrame() / 12}}>Hello</motion.div>`,
    true,
  )
  const published = await render(false)
  published.delivered?.()
  assert.deepEqual(store.project.media[0].requiredLibraries, [motion])
  await registry.remove(motion.name, t.signal)
  await assert.rejects(render(true), /motion/)
  assert.deepEqual(await new LibraryRegistry(root).list(), [{ ...slot, enabled: true }])
})
