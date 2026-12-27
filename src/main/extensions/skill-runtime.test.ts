import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SkillLibrary } from './skills'
import { readPackage } from './skill-package'
import { SkillRuntime } from './skill-runtime'
import { HostApprovals } from '../workshop/approvals'

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'skill runtime '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const folder = join(root, '.agents', 'skills', 'demo')
  await mkdir(join(folder, 'scripts'), { recursive: true })
  await writeFile(
    join(folder, 'SKILL.md'),
    [
      '---',
      'name: demo',
      'description: Test package',
      'hooks:',
      '  onUse:',
      '    - type: command',
      '      command: node scripts/demo.cjs ready',
      '---',
      'Read [notes](notes.md), inspect ![image](image.png) and run scripts/demo.cjs.',
    ].join('\n'),
  )
  await writeFile(
    join(folder, 'hooks.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'other', hooks: [{ type: 'command', command: 'missing.js' }] },
          {
            matcher: 'run_skill_program',
            hooks: [{ type: 'command', command: 'node scripts/demo.cjs check' }],
          },
        ],
      },
    }),
  )
  await writeFile(join(folder, 'notes.md'), 'Notes')
  await writeFile(join(folder, '.hidden.md'), 'Private')
  await writeFile(join(folder, 'image.png'), Buffer.from(png, 'base64'))
  await writeFile(
    join(folder, 'scripts', 'demo.cjs'),
    [
      "const fs = require('node:fs')",
      "console.log(process.argv[2], fs.readFileSync('notes.md','utf8'), fs.readFileSync('image.png').toString('base64'))",
      "if(process.argv[3]) {fs.writeFileSync(process.argv[3], 'started'); setInterval(()=>{},1000)}",
    ].join('\n'),
  )
  const installer = new SkillLibrary(root, async (_, signal) => readPackage(root, signal))
  await installer.installPackage('test/demo', t.signal)
  await rm(join(root, '.agents'), { recursive: true, force: true })
  const library = new SkillLibrary(root)
  const item = (await library.list()).find((item) => item.name === 'demo')!
  return { library, id: item.id, root }
}

test('reload a package, inspect its document and image and run approved automatic and explicit programs', async (t) => {
  const { library, id } = await fixture(t)
  const requests: string[] = []
  const runtime = new SkillRuntime(library, async (action) => {
    requests.push(action.detail)
    return true
  })
  assert.match(JSON.stringify(await runtime.read(id)), /scripts\/demo.cjs/)
  assert.doesNotMatch(JSON.stringify(await runtime.read(id)), /hidden/)
  await assert.rejects(runtime.read(id, '.hidden.md'), /listed/)
  assert.match(JSON.stringify(await runtime.read(id, 'notes.md')), /Notes/)
  assert.deepEqual((await runtime.read(id, 'image.png')).images, ['data:image/png;base64,' + png])
  await assert.rejects(runtime.run(id, '../outside.js', []), /listed/)
  assert.equal(requests.length, 0)
  assert.ok(JSON.stringify(await runtime.activate(id)).includes('ready Notes ' + png))
  const result = JSON.stringify(await runtime.run(id, 'scripts/demo.cjs', ['literal & value']))
  assert.ok(result.includes('check Notes ' + png))
  assert.ok(result.includes('literal & value Notes ' + png))
  assert.equal(requests.length, 3)
  assert.match(requests[2], /literal & value/)
  await library.remove(id)
  await assert.rejects(runtime.read(id, 'image.png'), /unavailable/)
})

test('approval denial blocks execution and disabling revokes a pending hook', async (t) => {
  const { library, id } = await fixture(t)
  await assert.rejects(new SkillRuntime(library, async () => false).activate(id), /approval/)
  let show!: () => void
  const pending = new Promise<void>((resolve) => {
    show = resolve
  })
  const approvals = new HostApprovals((request) => {
    if (request) show()
  })
  const runtime = new SkillRuntime(library, approvals.request)
  const revoked = assert.rejects(runtime.activate(id))
  await pending
  await library.setEnabled(id, false)
  await revoked
  assert.equal(approvals.pending, null)
  await assert.rejects(runtime.read(id, 'notes.md'), /Enable/)
})

test('Stop cancels a running package program', async (t) => {
  const { library, id, root } = await fixture(t)
  const marker = join(root, 'started')
  const runtime = new SkillRuntime(library, async () => true)
  const stop = new AbortController()
  const running = runtime.run(id, 'scripts/demo.cjs', ['wait', marker], stop.signal)
  const started = async () => {
    while (!existsSync(marker)) await delay(20, undefined, { signal: t.signal })
  }
  try {
    await Promise.race([started(), running])
    assert.ok(existsSync(marker))
  } finally {
    stop.abort()
  }
  await assert.rejects(running, { name: 'AbortError' })
})
