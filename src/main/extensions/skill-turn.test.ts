import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { availableTools } from '@widixo/core/assistant/api/assistant-tools'
import { ApiDesktopTools, ApiEdit } from '../accounts/api-edit'
import { DesktopProviders } from '../accounts/providers'
import { Store } from '../store'
import { Extensions } from './index'
import { skillTools } from './skill-reference'
import { SkillLibrary } from './skills'
import { LiveExtensions } from './updates'

test('selected package hooks, programs and images reach Desktop assistant turns', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'widixo-guide-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const store = new Store(join(root, 'projects'))
  const text = '---\nname: layout\ndescription: Layout\n---\nUse helper.cjs.'
  const files = new Map([
    ['SKILL.md', Buffer.from(text)],
    [
      'hooks.json',
      Buffer.from(
        JSON.stringify({
          hooks: { onUse: [{ type: 'command', command: 'node helper.cjs activated' }] },
        }),
      ),
    ],
    ['helper.cjs', Buffer.from('console.log(process.argv[2])')],
    ['sample.jpg', Buffer.from('ffd8ffe0ffd9', 'hex')],
  ])
  const installer = new SkillLibrary(root, async () => [
    { folder: 'layout', text, files, references: {} },
  ])
  await installer.installPackage('offline/layout', t.signal)
  const ext = new Extensions(root, async () => true)
  const { id } = (await ext.skills.list()).find((item) => item.name === 'layout')!
  const refs = [{ kind: 'skill' as const, id, label: 'layout' }]
  const initial = await ext.load(refs, t.signal)
  t.after(() => initial.mcp.close())
  assert.match(initial.guides[0].content, /activated/)
  const live = new LiveExtensions(ext, () => store.project, t.signal)
  t.after(() => live.close())
  await live.directory([])
  assert.match(JSON.stringify((await live.open({ name: '$layout' })).data), /activated/)
  const steer = await live.prepare('Use $layout', refs)
  assert.match(JSON.stringify(steer?.input), /activated/)
  steer?.accept()

  const menu = (extract: boolean) =>
    availableTools(true, extract, false, false, false, false, undefined, false, false, false, skillTools)
  for (const key of Object.keys(skillTools)) {
    assert.ok(!menu(true).some((item) => item.function.name === key))
  }
  let approvals = 0
  const edit = new ApiEdit(
    store,
    new Extensions(root, async () => {
      approvals++
      return true
    }),
  )
  await writeFile(join(root, 'api-provider.json'), JSON.stringify('legacy'))
  let step = 0
  const provider = new DesktopProviders(root, async (path, body) => {
    if (path === '/provider')
      return { provider: { apiId: 'legacy', activeModel: 'fixture' }, vision: true }
    assert.equal(path, '/completion')
    step++
    if (step === 1) {
      const update = {
        id: edit.steerId,
        requestId: crypto.randomUUID(),
        prompt: 'Use $layout',
        references: refs,
      }
      await assert.rejects(edit.steer({ ...update, id: crypto.randomUUID() }))
      await Promise.all([edit.steer(update), edit.steer(update)])
      await edit.steer(update)
    } else if (step === 2) {
      assert.equal(approvals, 1)
      assert.match(JSON.stringify(body.messages), /activated/)
      for (const key of Object.keys(skillTools)) assert.ok(JSON.stringify(body.tools).includes(key))
      return {
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: 'sample',
                  type: 'function',
                  function: {
                    name: 'read_skill_reference',
                    arguments: JSON.stringify({ skill: 'layout', path: 'sample.jpg' }),
                  },
                },
              ],
            },
          },
        ],
      }
    } else assert.match(JSON.stringify(body.messages), /data:image\/jpeg;base64,/)
    return { choices: [{ message: { content: 'Done.' } }] }
  })
  await edit.run(
    provider,
    { prompt: 'Start' },
    t.signal,
    () => {},
    () => {},
    async () => true,
  )
  assert.equal(step, 3)
  const tools = new ApiDesktopTools(store)
  tools.selectedSkills = { runtime: ext.runtime, guides: new Map([[id, initial.guides[0]]]) }
  const run = (skill: string) =>
    tools.execute(
      { tool: 'run_skill_program', args: { skill, path: 'helper.cjs', args: ['example-output'] } },
      t.signal,
    )
  await assert.rejects(run('other'), /Select/)
  assert.match(JSON.stringify((await run('layout')).data), /example-output/)
  await ext.skills.setEnabled(id, false)
  await assert.rejects(run('layout'), /Enable/)
})
