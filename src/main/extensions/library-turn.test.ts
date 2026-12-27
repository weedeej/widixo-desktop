import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { candid } from '@widixo/core/shared/direction'
import { parseReferences, referenceOptions } from '@widixo/core/shared/composer'
import { ApiDesktopTools, ApiEdit } from '../accounts/api-edit'
import { DesktopProviders } from '../accounts/providers'
import { Store } from '../store'
import { Tools } from '../tools'
import { Engine } from '../workshop/engine'
import { Extensions } from './index'
import { LiveExtensions } from './updates'

const pin = { name: '@example/icons', version: '1.2.3' }
const library = { ...pin, enabled: true }

async function profile(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'widixo-libraries-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const store = new Store(join(root, 'projects'))
  const extensions = new Extensions(root)
  const installed = [{ ...library }, { name: 'unused-library', version: '1.0.0', enabled: false }]
  t.mock.method(extensions.libraries, 'list', async () => installed)
  return { root, store, extensions, installed }
}

test('a scoped library mention is resolved against enabled packages on initial and later messages', async (t) => {
  const { store, extensions, installed } = await profile(t)
  const prompt = 'Use @example/icons in the opener'
  const references = parseReferences(prompt, referenceOptions(store.project, await extensions.catalog()))
  assert.deepEqual(references, [{ id: pin.name, kind: 'library', label: 'example/icons' }])
  const first = await extensions.prepare(store.project, prompt, references, t.signal)
  assert.deepEqual(first?.references, references)
  await first?.mcp.close()
  const live = new LiveExtensions(extensions, () => store.project, t.signal)
  t.after(() => live.close())
  const update = await live.prepare(prompt, references)
  assert.deepEqual(update?.extensions, references)
  await update?.discard()
  installed[0].enabled = false
  await assert.rejects(extensions.prepare(store.project, prompt, references, t.signal), /mention/)
  await assert.rejects(live.prepare(prompt, references), /mention/)
})

test('named and selected templates require the exact enabled version before starting a draft', async (t) => {
  const { store } = await profile(t)
  const templateId = store.saveDirection({
    name: 'Icons',
    direction: candid.direction,
    requiredLibraries: [pin],
  })
  const command = {
    tool: 'draft_graphics',
    args: {
      templateId,
      story: 'Opening',
      titles: [{ text: 'Launch', role: 'Title', reason: 'Name', duration: 1 }],
    },
  }
  for (const turn of [
    new Tools(store),
    new ApiDesktopTools(store, { templateId, version: 1, mediaIds: [] }),
  ]) {
    for (const item of [
      { ...library, enabled: false },
      { ...library, version: '1.2.4' },
    ]) {
      turn.libraries = [item]
      await assert.rejects(
        turn.execute(command, t.signal),
        turn instanceof ApiDesktopTools
          ? /inspect_template.*Settings > Libraries/
          : /@example\/icons@1\.2\.3 in Settings > Libraries/,
      )
      assert.equal(store.story, undefined)
    }
    turn.libraries = [library]
    await turn.execute(command, t.signal)
    assert.deepEqual(store.requireStory().timeline.requiredLibraries, [pin])
    store.stage()
  }
})

test('Desktop API edits receive enabled versions and can update templates with no host commands', async (t) => {
  const { store, extensions, root } = await profile(t)
  const templateId = store.saveDirection({ name: 'Intro', direction: candid.direction })
  const provider = { apiId: crypto.randomUUID(), activeModel: 'demo', connected: true }
  const prompt = 'Update Intro to use @example/icons'
  const references = parseReferences(prompt, referenceOptions(store.project, await extensions.catalog()))
  const providers = new DesktopProviders(root, async (path, body) => {
    if (body.tool === 'cloud_context') return { output: 4096 }
    if (path === '/provider') return { provider, vision: false }
    assert.equal(path, '/completion')
    assert.match(JSON.stringify(body.messages), /@example\/icons/)
    assert.match(JSON.stringify(body.messages), /1\.2\.3/)
    assert.doesNotMatch(JSON.stringify(body.messages), /unused-library/)
    const tools = (body.tools as { function: { name: string } }[]).map((tool) => tool.function.name)
    assert.ok(tools.includes('render_composition'))
    assert.ok(tools.includes('update_template'))
    assert.ok(!tools.some((name) => ['write_script', 'run_script', 'install_packages'].includes(name)))
    const message =
      store.directions[0].version === 1
        ? {
            tool_calls: [
              {
                id: 'edit',
                type: 'function',
                function: {
                  name: 'update_template',
                  arguments: JSON.stringify({ templateId, version: 1, requiredLibraries: [pin] }),
                },
              },
            ],
          }
        : { content: 'Saved' }
    return { choices: [{ message }] }
  })
  t.after(() => providers.close())
  await providers.command('cloud_use', { id: provider.apiId }, false, () => {})
  const turn = new ApiEdit(store, extensions)
  await turn.run(
    providers,
    { prompt, references },
    t.signal,
    () => {},
    () => {},
    async () => false,
  )
  assert.deepEqual(store.directions[0].requiredLibraries, [pin])
  assert.equal(store.directions[0].version, 2)
})

test('a delegated Desktop API composition presents its full code for approval', async (t) => {
  const { store, extensions, root } = await profile(t)
  const provider = { apiId: crypto.randomUUID(), activeModel: 'demo', connected: true }
  const content = 'import React from "react"\n// Composition for approval'
  const approvals: string[] = []
  const call = (name: string, args: object) => ({
    choices: [
      {
        message: {
          tool_calls: [
            { id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
  })
  const providers = new DesktopProviders(root, async (path, body) => {
    if (body.tool === 'cloud_context') return { output: 4096 }
    if (path === '/provider') return { provider, vision: false }
    assert.equal(path, '/completion')
    const last = (body.messages as any[]).at(-1)
    if (last.tool_call_id === 'spawn_agent') return call('wait_agent', JSON.parse(last.content))
    if (last.tool_call_id === 'wait_agent') {
      assert.match(last.content, /User declined/)
      return { choices: [{ message: { content: 'No render.' } }] }
    }
    if (last.tool_call_id === 'render_composition') {
      assert.match(last.content, /not approved/)
      return { choices: [{ message: { content: 'User declined' } }] }
    }
    if (JSON.stringify(last.content).includes('Build the opener')) {
      const names = (body.tools as any[]).map((item) => item.function.name)
      assert.ok(names.includes('render_composition'))
      assert.ok(!names.includes('run_script'))
      return call('render_composition', { content, composition: 'Demo' })
    }
    return call('spawn_agent', { task: 'Build the opener' })
  })
  t.after(() => providers.close())
  await providers.command('cloud_use', { id: provider.apiId }, false, () => {})
  await new ApiEdit(store, extensions).run(
    providers,
    { prompt: 'Use spawn_agent and wait_agent for a render_composition preview.' },
    t.signal,
    () => {},
    () => {},
    async ({ detail }) => {
      approvals.push(detail)
      return false
    },
  )
  assert.deepEqual(approvals, [content])
  assert.deepEqual(store.project.media, [])
})

test('an API composition requires the whole TSX entry in Request approval mode', async (t) => {
  const { store } = await profile(t)
  const content = 'import React from "react"\n// Complete generated code for review'
  const command = { tool: 'render_composition', args: { content, composition: 'Demo' } }
  const turn = new ApiDesktopTools(store)
  turn.confirmHost = async ({ detail }) => {
    assert.equal(detail, content)
    return false
  }
  await assert.rejects(turn.execute(command, t.signal), /editing assistant/)
  const extract = new ApiDesktopTools(store, undefined, true)
  extract.startAgent()
  await assert.rejects(extract.execute(command, t.signal), /editing assistant/)
  turn.startAgent()
  await assert.rejects(
    turn.execute({ ...command, args: { ...command.args, entry: 'private.tsx' } }, t.signal),
  )
  await assert.rejects(turn.execute(command, t.signal), /not approved/)
  store.configure({ hostAccess: 'full' })
  await assert.rejects(turn.execute({ tool: 'run_script', args: {} }, t.signal), /available/)
  assert.deepEqual(store.project.media, [])
})

test('Full access sends API previews and compositions to the renderer without prompting', async (t) => {
  const { store } = await profile(t)
  store.configure({ hostAccess: 'full' })
  const turn = new ApiDesktopTools(store)
  turn.startAgent()
  turn.confirmHost = async () => assert.fail('Full access requested composition approval')
  // Use an offline renderer so this permission check needs no dependency downloads.
  t.mock.method(Engine.prototype, 'render', async () => {
    throw new Error('Renderer offline')
  })
  const content = 'import React from "react"'
  for (const preview of [true, false]) {
    await assert.rejects(
      turn.execute(
        { tool: 'render_composition', args: { content, composition: 'Demo', preview } },
        t.signal,
      ),
      /Renderer offline/,
    )
  }
  assert.deepEqual(store.project.media, [])
})

test('Full access applies a previously reviewed API cut without asking again only while current', async (t) => {
  const { store, extensions, root } = await profile(t)
  const draft = new ApiDesktopTools(store, {
    templateId: candid.id,
    version: candid.version,
    mediaIds: [],
  })
  draft.startAgent()
  await draft.execute(
    {
      tool: 'draft_graphics',
      args: {
        story: 'Announce a launch.',
        canvas: { width: 320, height: 240, fps: 24 },
        titles: [{ text: 'Launch', duration: 1, role: 'Title', reason: 'Introduce the launch.' }],
      },
    },
    t.signal,
  )
  await draft.execute({ tool: 'review_storyboard', args: {} }, t.signal)
  const provider = { apiId: crypto.randomUUID(), activeModel: 'demo', connected: true }
  let stale = false
  const providers = new DesktopProviders(root, async (path, body) => {
    if (body.tool === 'cloud_context') return { output: 4096 }
    if (path === '/provider') return { provider, vision: false }
    assert.equal(path, '/completion')
    const available = (body.tools as { function: { name: string } }[]).some(
      (tool) => tool.function.name === 'apply_storyboard',
    )
    if (available && stale) store.stage({ ...store.requireStory(), revision: crypto.randomUUID() })
    const call = {
      id: 'apply',
      type: 'function',
      function: { name: 'apply_storyboard', arguments: '{}' },
    }
    const message = available ? { tool_calls: [call] } : { content: 'Done' }
    return { choices: [{ message }] }
  })
  t.after(() => providers.close())
  await providers.command('cloud_use', { id: provider.apiId }, false, () => {})
  const prompts: string[] = []
  const apply = () =>
    new ApiEdit(store, extensions).run(
      providers,
      { prompt: 'Apply my reviewed cut.' },
      t.signal,
      () => {},
      () => {},
      async ({ title }) => {
        prompts.push(title)
        return false
      },
    )
  await apply()
  assert.deepEqual(prompts, ['Apply reviewed cut?'])
  assert.deepEqual(store.project.timeline.clips, [])

  store.configure({ hostAccess: 'full' })
  prompts.length = 0
  stale = true
  await apply()
  assert.deepEqual(prompts, [])
  assert.deepEqual(store.project.timeline.clips, [])
  stale = false
  await apply()
  assert.deepEqual(prompts, [])
  assert.equal(store.project.timeline.clips.length, 1)
  assert.equal(store.story, undefined)
})

test('Desktop API accepts many skill mentions on send and steering', async (t) => {
  const { store, extensions, root } = await profile(t)
  const names = Array.from({ length: 25 }, (_, i) => 'guide' + i)
  for (const name of names) await extensions.skills.save(name, 'Timing', 'Instructions for ' + name)
  const prompt = names.map((name) => '$' + name).join(' ')
  const references = parseReferences(prompt, referenceOptions(store.project, await extensions.catalog()))
  assert.equal(references.length, names.length)
  const provider = { apiId: crypto.randomUUID(), activeModel: 'demo', connected: true }
  const turn = new ApiEdit(store, extensions)
  let steered = false
  const providers = new DesktopProviders(root, async (path, body) => {
    if (body.tool === 'cloud_context') return { output: 4096 }
    if (path === '/provider') return { provider, vision: false }
    assert.equal(path, '/completion')
    assert.match(JSON.stringify(body.messages), /Instructions for guide24/)
    if (!steered)
      steered = await turn.steer({
        id: turn.steerId,
        requestId: crypto.randomUUID(),
        prompt,
        references,
      })
    return { choices: [{ message: { content: 'Done' } }] }
  })
  t.after(() => providers.close())
  await providers.command('cloud_use', { id: provider.apiId }, false, () => {})
  await turn.run(
    providers,
    { prompt, references },
    t.signal,
    () => {},
    () => {},
    async () => false,
  )
  assert.ok(steered)
})
